/**
 * The Peloton platform: loads config, opens the account store, constructs the poller with the real
 * clock, reconciles the accessories with config, and connects poller events to them.
 * Info log lines are the ones SPEC section 11 lists and nothing more.
 *
 * Reconciliation by id (SPEC sections 6 and 9), on every start and so after every config change,
 * since Homebridge restarts the plugin when config.json is saved:
 * - triggers: a trigger id with no cached accessory gets one registered; a cached accessory whose id
 *   left a sound config is unregistered, while one a config mistake left out is kept and shows No
 *   Response; a cached one whose accessory kind changed has its service swapped
 *   in place (TriggerSensor), keeping the UUID and therefore the HomeKit automations; every kept
 *   accessory is renamed from its trigger and passed to updatePlatformAccessories.
 * - accounts: the account store is keyed by config account id. An account with email and password
 *   but no usable stored sign-in is signed in at startup (the build 2 path); a household profile the
 *   owner's subscriptions created for the same member is removed once that sign-in names its userId
 *   (connectWithTokens), so the page shows one card per member. Records the settings page removed
 *   are gone already (/remove); records whose id left config by hand edit are left in place and
 *   ignored. Connected accounts with a userId are polled, the rest are skipped with one info line.
 */

import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { AttentionSensor } from './accessories/attention-sensor.js';
import { attentionSensorUuid, fastPollingSwitchUuid, markUnavailable, triggerUuid } from './accessories/common.js';
import { FastPollingSwitch } from './accessories/fast-polling-switch.js';
import { TriggerSensor } from './accessories/trigger-sensor.js';
import { ApiError, getLatestWorkout, getMe, getPerformanceGraph, getSubscriptions, getWorkout } from './api/peloton-api.js';
import { AuthError, login } from './auth/peloton-auth.js';
import { type AccountConfig, type PelotonConfig, parseConfig } from './config.js';
import { Poller, type PollerAccount, type PollerLog, type Scheduler } from './poller/poller.js';
import { PLATFORM_NAME, PLUGIN_NAME, PLUGIN_VERSION } from './settings.js';
import { type ConnectDependencies, type LoginFn, connectAccount } from './store/account-connect.js';
import { type AccountRecord, AccountStore, hasUsableAccessToken } from './store/account-store.js';

/** Injection points for tests; Homebridge never passes these. */
export interface PlatformDependencies {
  now?: () => number;
  scheduler?: Scheduler;
  fetchImpl?: typeof fetch;
  /** Headless login, defaults to the auth module over fetchImpl. */
  login?: LoginFn;
}

export class PelotonPlatform implements DynamicPlatformPlugin {
  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  public readonly pelotonConfig: PelotonConfig;
  /** Resolves once didFinishLaunching has been handled, the startup sign-ins included, for tests. */
  public readonly launched: Promise<void>;

  private readonly deps: PlatformDependencies;
  private readonly sensors = new Map<string, TriggerSensor>();
  private fastSwitch: FastPollingSwitch | undefined;
  private attention: AttentionSensor | undefined;
  private store: AccountStore | undefined;
  private poller: Poller | undefined;
  /** Set when a startup sign-in was rate limited; the remaining startup sign-ins are skipped for this run (SPEC section 10). */
  private signInRateLimited = false;
  private stopped = false;
  private resolveLaunched: () => void = () => undefined;

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
    deps: PlatformDependencies = {},
  ) {
    this.deps = deps;
    this.pelotonConfig = parseConfig(config, { warn: (line) => this.log.warn(line), error: (line) => this.log.error(line) });
    this.launched = new Promise((resolve) => {
      this.resolveLaunched = resolve;
    });
    this.api.on('didFinishLaunching', () => {
      this.launch().catch((error: unknown) => {
        this.log.error(`Peloton platform failed to start: ${error instanceof Error ? error.message : String(error)}. `
          + 'Its accessories show No Response until this is fixed and Homebridge restarts');
        this.poller?.stop();
        for (const accessory of this.accessories.values()) {
          markUnavailable(this.api.hap, accessory);
        }
      }).finally(() => this.resolveLaunched());
    });
    this.api.on('shutdown', () => this.shutdown());
  }

  /** Called by Homebridge for each cached accessory at startup. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
  }

  /** The running poller, once launched. */
  get activePoller(): Poller | undefined {
    return this.poller;
  }

  /**
   * The accessories come first, before anything that waits on a disk or a network, so nothing in HomeKit is ever
   * left without a handler. Accounts with a stored sign-in are polled next, and only then are the others signed
   * in, so one account Peloton does not answer for never holds up the rest.
   */
  private async launch(): Promise<void> {
    const config = this.pelotonConfig;
    this.reconcileAccessories();

    const fetchImpl = this.deps.fetchImpl;
    this.store = new AccountStore({
      storagePath: this.api.user.storagePath(), now: this.deps.now, fetchImpl, warn: (line) => this.log.warn(line),
    });
    const records = await this.store.loadAll();
    if (this.stopped) {
      return;
    }
    const waiting = config.accounts.filter((account) => !hasSignIn(records.get(account.id)));
    const pollerLog: PollerLog = {
      info: (message) => this.log.info(message),
      warn: (message) => this.log.warn(message),
      debug: (message) => (config.debug ? this.log.info(message) : this.log.debug(message)),
    };
    const poller = new Poller({
      config,
      accounts: this.selectAccounts(config.accounts.filter((account) => !waiting.includes(account)), records),
      api: {
        getLatestWorkout: (userId, token) => getLatestWorkout(userId, token, fetchImpl),
        getWorkout: (workoutId, token) => getWorkout(workoutId, token, fetchImpl),
        getPerformanceGraph: (workoutId, everyN, token) => getPerformanceGraph(workoutId, everyN, token, fetchImpl),
        getMe: (token) => getMe(token, fetchImpl),
        getSubscriptions: (userId, token) => getSubscriptions(userId, token, fetchImpl),
      },
      store: this.store,
      log: pollerLog,
      now: this.deps.now,
      scheduler: this.deps.scheduler,
      reconnect: (accountId) => this.reconnect(accountId),
    });
    this.poller = poller;
    this.wireEvents(records);
    poller.expectAccounts(waiting.length > 0);
    poller.start();
    await this.signInAtStartup(waiting, records, poller);
    poller.expectAccounts(false);
  }

  /**
   * Signs in every configured account that has email and password but no usable stored sign-in, one after another,
   * and puts each on the polling schedule as it connects. The ones left without a sign-in log one line each.
   */
  private async signInAtStartup(waiting: AccountConfig[], records: Map<string, AccountRecord>, poller: Poller): Promise<void> {
    const left: AccountConfig[] = [];
    for (const account of waiting) {
      const record = records.get(account.id);
      let connected: AccountRecord | undefined;
      if (this.signInRateLimited && account.email !== undefined && account.password !== undefined) {
        // Every account signs in from the same IP address: another attempt now would only add to the limit.
        const displayName = account.displayName ?? record?.displayName ?? record?.username ?? account.id;
        this.log.info(`${displayName}: sign-in skipped while Peloton is rate limiting; use the settings page to connect`);
      } else {
        connected = await this.signIn(account, record);
      }
      if (this.stopped) {
        return;
      }
      if (connected === undefined) {
        left.push(account);
        continue;
      }
      this.attention?.setAccountNeedsAttention(account.id, false);
      for (const selected of this.selectAccounts([account], new Map([[account.id, connected]]))) {
        poller.addAccount(selected, true);
      }
    }
    if (left.length === 0 || this.store === undefined) {
      return;
    }
    const current = await this.store.loadAll();
    if (this.stopped) {
      return;
    }
    for (const selected of this.selectAccounts(left, current)) {
      poller.addAccount(selected, true);
    }
  }

  /** One login attempt for an account with credentials. Returns the record on success, undefined otherwise. */
  private async signIn(account: AccountConfig, record: AccountRecord | undefined): Promise<AccountRecord | undefined> {
    if (account.email === undefined || account.password === undefined || this.store === undefined) {
      return undefined;
    }
    const displayName = account.displayName ?? record?.displayName ?? record?.username ?? account.id;
    const fetchImpl = this.deps.fetchImpl;
    const deps: ConnectDependencies = {
      store: this.store,
      api: {
        getMe: (token) => getMe(token, fetchImpl),
        getSubscriptions: (userId, token) => getSubscriptions(userId, token, fetchImpl),
      },
      login: this.deps.login ?? ((email, password) => login(email, password, fetchImpl, { now: this.deps.now })),
      now: this.deps.now ?? Date.now,
    };
    try {
      const result = await connectAccount(deps, account.id, account.email, account.password);
      this.log.info(`Connected ${account.displayName ?? result.record.displayName ?? displayName} (@${result.record.username ?? ''})`);
      return result.record;
    } catch (error) {
      if (error instanceof AuthError && error.rateLimited) {
        // One attempt, never a loop: the startup sign-ins after this one are skipped, and the re-login is one-shot anyway.
        this.signInRateLimited = true;
        const status = error.status ?? 'none';
        this.log.info(`${displayName}: sign-in rate limited by Peloton at stage ${error.stage}, HTTP ${status}; use the settings page to connect`);
      } else if (error instanceof AuthError) {
        this.log.info(`${displayName}: sign-in failed at stage ${error.stage}, HTTP ${error.status ?? 'none'}; use the settings page to connect`);
      } else {
        const status = error instanceof ApiError ? `HTTP ${error.status}` : error instanceof Error ? error.message : String(error);
        this.log.warn(`${displayName}: profile fetch after sign-in failed (${status}); the daily check-in will retry`);
      }
      return undefined;
    }
  }

  /** The poller's one re-login attempt after invalid_grant, for accounts with a password in config. */
  private async reconnect(accountId: string): Promise<PollerAccount | undefined> {
    const account = this.pelotonConfig.accounts.find((entry) => entry.id === accountId);
    if (account === undefined || this.store === undefined) {
      return undefined;
    }
    const record = await this.signIn(account, await this.store.load(accountId)) ?? await this.store.load(accountId);
    // The poller has already logged the end of the sign-in; only an account that can go on is worth another line.
    return record !== undefined && (hasSignIn(record) || this.onGrace(record))
      ? this.selectAccounts([account], new Map([[accountId, record]]))[0] : undefined;
  }

  private shutdown(): void {
    this.stopped = true;
    this.poller?.stop();
  }

  /** True when Peloton has ended the sign-in but the access token on file still works for a while. */
  private onGrace(record: AccountRecord): boolean {
    return record.state === 'reconnect_needed' && hasUsableAccessToken(record, (this.deps.now ?? Date.now)());
  }

  /**
   * Connected accounts with a userId start polling, and so does one whose sign-in has ended while its access token
   * still works (SPEC section 8.2); the rest are skipped with one info line each.
   */
  private selectAccounts(configured: AccountConfig[], records: Map<string, AccountRecord>): PollerAccount[] {
    const accounts: PollerAccount[] = [];
    for (const account of configured) {
      const record = records.get(account.id);
      const displayName = account.displayName ?? record?.displayName ?? record?.username ?? account.id;
      if (record === undefined || record.state === 'not_connected') {
        this.log.info(`${displayName}: not connected, not polling`);
        continue;
      }
      const grace = this.onGrace(record);
      if (record.state === 'reconnect_needed' && !grace) {
        this.log.info(`${displayName}: reconnect needed, not polling until the account is connected again`);
        continue;
      }
      if (record.userId === undefined || record.userId.length === 0) {
        this.log.warn(`${displayName}: connected but has no user id; connect it again from the settings page`);
        continue;
      }
      const profile: PollerAccount['profile'] = {};
      if (record.hrZones !== undefined) {
        profile.hrZones = record.hrZones;
      }
      if (record.maxHr !== undefined) {
        profile.maxHr = record.maxHr;
      }
      if (grace) {
        const hours = Math.max(1, Math.round(((record.accessTokenExpiresAt ?? 0) - (this.deps.now ?? Date.now)()) / 3_600_000));
        this.log.warn(`${displayName}: Peloton ended the stored sign-in. Polling goes on for about ${hours} more hour${hours === 1 ? '' : 's'}; `
          + 'reconnect the account on the settings page before then');
        accounts.push({ id: account.id, userId: record.userId, displayName, profile, grace });
        continue;
      }
      accounts.push({ id: account.id, userId: record.userId, displayName, profile });
    }
    return accounts;
  }

  /**
   * Creates or refreshes every accessory the config wants, by trigger id, and unregisters the rest, unless a config
   * mistake is why one is not wanted: that one stays registered and shows No Response, since removing it would lose
   * its room and automations for good (SPEC section 9).
   */
  private reconcileAccessories(): void {
    const config = this.pelotonConfig;
    const { hap } = this.api;
    const wanted = new Set<string>();
    const created: PlatformAccessory[] = [];
    const existing: PlatformAccessory[] = [];

    const take = (uuid: string, name: string): PlatformAccessory => {
      wanted.add(uuid);
      const cached = this.accessories.get(uuid);
      if (cached !== undefined) {
        existing.push(cached);
        return cached;
      }
      const accessory = new this.api.platformAccessory(name, uuid);
      this.accessories.set(uuid, accessory);
      created.push(accessory);
      return accessory;
    };

    for (const trigger of config.triggers) {
      const accessory = take(triggerUuid(hap, trigger.id), trigger.name);
      this.sensors.set(trigger.id, new TriggerSensor(
        hap, accessory, trigger, PLUGIN_VERSION, () => this.poller?.isTriggerKnown(trigger.id) ?? false,
      ));
    }
    if (config.polling.fastSwitch) {
      const accessory = take(fastPollingSwitchUuid(hap), config.polling.fastSwitchName);
      this.fastSwitch = new FastPollingSwitch(hap, accessory, config.polling.fastSwitchName, PLUGIN_VERSION, (on) => {
        if (this.poller === undefined) {
          throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        this.poller.setSwitch(on);
      });
    }
    if (config.advanced.attentionSensor) {
      const accessory = take(attentionSensorUuid(hap), 'Peloton attention needed');
      this.attention = new AttentionSensor(hap, accessory, PLUGIN_VERSION);
    }

    const unwanted = [...this.accessories.values()].filter((accessory) => !wanted.has(accessory.UUID));
    const kept = unwanted.filter((accessory) => this.keptByMistake(accessory));
    const orphans = unwanted.filter((accessory) => !kept.includes(accessory));
    for (const accessory of kept) {
      markUnavailable(hap, accessory);
    }
    if (kept.length > 0) {
      const names = kept.map((accessory) => accessory.displayName).join(', ');
      const reason = config.problems.triggers === 'missing' ? 'the configuration has no triggers list' : 'of a mistake in the configuration';
      this.log.error(`Not running because ${reason}: ${names}. They stay in HomeKit with their rooms and automations and show No Response `
        + 'until it is fixed. To remove triggers, delete them on the settings page');
    }
    for (const orphan of orphans) {
      this.accessories.delete(orphan.UUID);
    }
    if (orphans.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, orphans);
    }
    if (created.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, created);
    }
    if (existing.length > 0) {
      this.api.updatePlatformAccessories(existing);
    }
  }

  /** True when a config mistake, not the user's choice, is why no trigger or setting claims this cached accessory. */
  private keptByMistake(accessory: PlatformAccessory): boolean {
    const { hap } = this.api;
    const { problems } = this.pelotonConfig;
    if (accessory.UUID === fastPollingSwitchUuid(hap)) {
      return false;
    }
    return accessory.UUID === attentionSensorUuid(hap) ? problems.attentionSensor : problems.triggers !== undefined;
  }

  private wireEvents(records: Map<string, AccountRecord>): void {
    const poller = this.poller as Poller;
    poller.on('triggerChanged', (event) => {
      this.sensors.get(event.triggerId)?.update(event.on);
    });
    poller.on('switchChanged', (event) => {
      this.fastSwitch?.update(event.on);
    });
    if (this.attention !== undefined) {
      const attention = this.attention;
      for (const account of this.pelotonConfig.accounts) {
        attention.setAccountNeedsAttention(account.id, records.get(account.id)?.state === 'reconnect_needed');
      }
      poller.on('accountStateChanged', (event) => {
        attention.setAccountNeedsAttention(event.accountId, event.state === 'reconnect_needed');
      });
    }
  }
}

/** True when the record holds a sign-in the plugin can use and renew. */
function hasSignIn(record: AccountRecord | undefined): boolean {
  return record?.state === 'connected' && record.accessToken !== undefined && record.refreshToken !== undefined;
}
