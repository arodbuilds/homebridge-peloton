/**
 * Request handlers behind the settings page (SPEC section 10). They run in the plugin's UI server
 * process, read and write the account store directly through the same module the platform uses,
 * and never return tokens to the page. Every failure resolves to { ok: false, stage } where stage
 * is an auth stage from SPEC section 5.1, or "api" for a Peloton API or network failure, with the
 * HTTP status when there was one; the page maps the stage to its message. Passwords and callback
 * URLs are used for the one request that carries them and are never logged or stored here.
 */

import { Buffer } from 'node:buffer';

import { disciplineName } from '../activities.js';
import type { Me, Subscription, Workout } from '../api/peloton-api.js';
import { API_TIMEOUT_MS, ApiError } from '../api/peloton-api.js';
import { AuthError, type AuthStage, type BrowserStart, type Tokens } from '../auth/peloton-auth.js';
import { deviceDisplayName, isKnownDevice } from '../devices.js';
import { isDetectable } from '../poller/rules.js';
import { type ConnectStore, type LoginFn, applyHousehold, applyProfile, connectAccount, connectWithTokens } from '../store/account-connect.js';
import type { AccountRecord, AccountState } from '../store/account-store.js';

/** An auth stage (SPEC section 5.1), or "api" for a Peloton API or network failure. */
export type UiStage = AuthStage | 'api';

export interface UiApi {
  getMe(accessToken: string): Promise<Me>;
  getSubscriptions(userId: string, accessToken: string): Promise<Subscription[]>;
  getLatestWorkout(userId: string, accessToken: string): Promise<Workout | null>;
}

export interface UiAuth {
  login: LoginFn;
  browserStart(): BrowserStart;
  browserFinish(callbackUrl: string, verifier: string, state: string): Promise<Tokens>;
  /** Revokes a refresh token with Auth0 (/remove); best effort, a failure never fails the removal. */
  revoke(refreshToken: string): Promise<void>;
}

export interface UiHandlerOptions {
  store: ConnectStore;
  api: UiApi;
  auth: UiAuth;
  /** Used for the avatar proxy only. */
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The installed package version, for the page footer. */
  version: string;
  /**
   * The one debug line the UI server writes: a failed revoke on /remove, with stage revoke and the HTTP
   * status only (SPEC section 11). Nothing else is logged here.
   */
  debug?: (line: string) => void;
}

/** One account as the page shows it. Never carries tokens. */
export interface AccountSummary {
  id: string;
  userId?: string;
  displayName?: string;
  username?: string;
  /** True when /avatar has a photo for this account; false means initials on a disc. */
  avatar: boolean;
  isOwner: boolean;
  state: AccountState;
  /** Epoch milliseconds. */
  lastCheckedAt?: number;
  /** created_at of the latest Peloton workout in the workouts list, epoch milliseconds; null when unknown or the list is empty. */
  lastWorkoutAt: number | null;
}

/** One device on the membership for the Devices line: the page shows name, or the capitalised group when name is null. */
export interface DeviceSummary {
  id: string;
  name: string | null;
  /** "bike", "tread", or "guide"; empty for a record written before device_group was stored. */
  group: string;
}

export interface StatusResponse {
  ok: true;
  accounts: AccountSummary[];
  devices: DeviceSummary[];
  version: string;
}

/** One device_type and platform pair the poller has seen, for the Devices seen block (SPEC section 10). */
export interface DeviceSeenSummary {
  deviceType: string;
  platform: string;
  /** The fitness discipline of the workout the pair was first seen on, the raw Peloton slug. */
  discipline: string;
  /** The discipline's readable name from src/activities.ts ("Rowing" for caesar), or the raw slug when it is unknown. */
  disciplineName: string;
  /** The display name from src/devices.ts, or the raw device_type when it has none. */
  name: string;
  /** True when device_type has a display name; an unknown pair is the one to report. */
  known: boolean;
}

export interface DevicesSeenResponse {
  ok: true;
  devices: DeviceSeenSummary[];
}

export interface AccountResponse {
  ok: true;
  account: AccountSummary;
}

export interface ErrorResponse {
  ok: false;
  stage: UiStage;
  status?: number;
}

export type AvatarResponse =
  | { ok: true; status: 204 }
  | { ok: true; status: 200; contentType: string; /** Base64 image bytes. */ data: string };

export type UiHandler = (payload: unknown) => Promise<unknown>;

/** Verifier and state from /browser/start are kept in memory this long. */
export const BROWSER_SESSION_TTL_MS = 10 * 60 * 1000;
/** Avatar bytes are served from memory this long before Peloton's CDN is asked again. */
export const AVATAR_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** The last workout time is asked from Peloton at most this often per account. */
export const LAST_WORKOUT_CACHE_TTL_MS = 60 * 1000;
/** /status re-reads the owner's subscriptions when the stored household is older than this. */
export const HOUSEHOLD_REFRESH_MS = 60 * 60 * 1000;
const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

interface BrowserSession {
  verifier: string;
  state: string;
  startedAt: number;
}

interface CachedAvatar {
  url: string;
  contentType: string;
  data: string;
  fetchedAt: number;
}

interface CachedLastWorkout {
  at: number;
  value: number | null;
}

export class UiHandlers {
  private readonly browserSessions = new Map<string, BrowserSession>();
  private readonly avatars = new Map<string, CachedAvatar>();
  private readonly lastWorkouts = new Map<string, CachedLastWorkout>();
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: UiHandlerOptions) {
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** The request paths of SPEC section 10 and their handlers, for HomebridgePluginUiServer.onRequest. */
  routes(): Record<string, UiHandler> {
    return {
      '/status': () => this.status(),
      '/connect': (payload) => this.connect(payload),
      '/browser/start': (payload) => this.browserStart(payload),
      '/browser/finish': (payload) => this.browserFinish(payload),
      '/test': (payload) => this.test(payload),
      '/household': () => this.household(),
      '/remove': (payload) => this.remove(payload),
      '/avatar': (payload) => this.avatar(payload),
      '/devices-seen': () => this.devicesSeen(),
    };
  }

  /** Every device_type and platform pair the poller has recorded, across the stored records, with its display name. */
  async devicesSeen(): Promise<DevicesSeenResponse> {
    return { ok: true, devices: devicesSeenOf(await this.options.store.loadAll()) };
  }

  /**
   * Every stored account, connected or not, with the household devices and the plugin version. An
   * owner whose stored household is older than an hour has it re-read first, so a page opened after
   * an upgrade shows current names and devices without waiting for the daily check-in; a failure
   * there leaves the stored household as it was.
   */
  async status(): Promise<StatusResponse> {
    await this.refreshStaleHousehold();
    const records = await this.options.store.loadAll();
    const accounts = await Promise.all([...records.entries()].map(([id, record]) => this.summarizeFresh(id, record)));
    return { ok: true, accounts, devices: devicesOf(await this.options.store.loadAll()), version: this.options.version };
  }

  /** Email and password sign-in through the shared connect flow. The password is used once and dropped. */
  async connect(payload: unknown): Promise<AccountResponse | ErrorResponse> {
    const id = accountId(payload);
    const email = requiredText(payload, 'email');
    const password = requiredText(payload, 'password');
    try {
      const result = await connectAccount(this.connectDependencies(), id, email, password);
      this.forget(id);
      return { ok: true, account: await this.summarizeFresh(id, result.record) };
    } catch (error) {
      return errorResponse(error);
    }
  }

  /** Starts the browser sign-in: the authorize URL for the page, verifier and state kept here for ten minutes. */
  async browserStart(payload: unknown): Promise<{ ok: true; authorizeUrl: string }> {
    const id = accountId(payload);
    this.pruneBrowserSessions();
    const start = this.options.auth.browserStart();
    this.browserSessions.set(id, { verifier: start.verifier, state: start.state, startedAt: this.now() });
    return { ok: true, authorizeUrl: start.authorizeUrl };
  }

  /**
   * Finishes the browser sign-in from the pasted callback URL. Without a live session the link has
   * expired (stage expired_code). A link from an earlier attempt or a malformed one leaves the
   * session in place so the right link can still be pasted; a used or expired code ends it.
   */
  async browserFinish(payload: unknown): Promise<AccountResponse | ErrorResponse> {
    const id = accountId(payload);
    const callbackUrl = requiredText(payload, 'callbackUrl');
    this.pruneBrowserSessions();
    const session = this.browserSessions.get(id);
    if (session === undefined) {
      return { ok: false, stage: 'expired_code' };
    }
    let tokens: Tokens;
    try {
      tokens = await this.options.auth.browserFinish(callbackUrl, session.verifier, session.state);
    } catch (error) {
      if (error instanceof AuthError && error.stage === 'expired_code') {
        this.browserSessions.delete(id);
      }
      return errorResponse(error);
    }
    this.browserSessions.delete(id);
    try {
      const result = await connectWithTokens(this.connectDependencies(), id, tokens);
      this.forget(id);
      return { ok: true, account: await this.summarizeFresh(id, result.record) };
    } catch (error) {
      return errorResponse(error);
    }
  }

  /** Checks the stored session by fetching /api/me with it, and refreshes the profile on the way. */
  async test(payload: unknown): Promise<{ ok: true; lastCheckedAt: number } | ErrorResponse> {
    const id = accountId(payload);
    const record = await this.options.store.load(id);
    if (record === undefined || record.accessToken === undefined || record.refreshToken === undefined) {
      return { ok: false, stage: 'refresh' };
    }
    try {
      const me = await this.options.store.withValidToken(id, (token) => this.options.api.getMe(token));
      const current = (await this.options.store.load(id)) ?? record;
      const updated = applyProfile(current, me, this.now());
      await this.options.store.save(id, updated);
      return { ok: true, lastCheckedAt: updated.lastCheckedAt as number };
    } catch (error) {
      return errorResponse(error);
    }
  }

  /** Re-reads the owner's subscriptions so new household profiles and devices show up, then answers like /status. */
  async household(): Promise<StatusResponse | ErrorResponse> {
    const records = await this.options.store.loadAll();
    let attempts = 0;
    let firstError: unknown;
    for (const [id, record] of records) {
      if (!UiHandlers.mayOwn(record)) {
        continue;
      }
      attempts += 1;
      try {
        await this.readHousehold(id, record);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (attempts > 0 && firstError !== undefined && attempts === 1) {
      return errorResponse(firstError);
    }
    return this.status();
  }

  /**
   * Revokes the account's refresh token with Auth0 when it has one, then deletes the account file and
   * everything this process remembers about the account. The revoke is best effort: a failure logs one
   * debug line with stage revoke and the HTTP status, and the file is deleted regardless.
   */
  async remove(payload: unknown): Promise<{ ok: true }> {
    const id = accountId(payload);
    let refreshToken: string | undefined;
    try {
      refreshToken = (await this.options.store.load(id))?.refreshToken;
    } catch {
      refreshToken = undefined;
    }
    if (refreshToken !== undefined && refreshToken.length > 0) {
      try {
        await this.options.auth.revoke(refreshToken);
      } catch (error) {
        const status = error instanceof AuthError ? error.status : undefined;
        this.options.debug?.(`Account removed; session revoke failed at stage revoke, HTTP ${status ?? 'none'}`);
      }
    }
    this.forget(id);
    this.browserSessions.delete(id);
    this.avatars.delete(id);
    await this.options.store.remove(id);
    return { ok: true };
  }

  /**
   * The profile photo proxied from image_url and cached for 24 hours; status 204 when the profile
   * uses Peloton's default image, so the page draws initials instead.
   */
  async avatar(payload: unknown): Promise<AvatarResponse | ErrorResponse> {
    const id = accountId(payload);
    const record = await this.options.store.load(id);
    const url = record?.imageUrl ?? '';
    if (record === undefined || record.isProfileImageDefault === true || !/^https?:\/\//i.test(url)) {
      return { ok: true, status: 204 };
    }
    const cached = this.avatars.get(id);
    if (cached !== undefined && cached.url === url && this.now() - cached.fetchedAt < AVATAR_CACHE_TTL_MS) {
      return { ok: true, status: 200, contentType: cached.contentType, data: cached.data };
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'GET', headers: { accept: 'image/*' }, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    } catch {
      return { ok: false, stage: 'api' };
    }
    if (response.status < 200 || response.status >= 300) {
      await response.text().catch(() => undefined);
      return { ok: false, stage: 'api', status: response.status };
    }
    // The CDN behind image_url does not always say image/*: S3 answers binary/octet-stream for an
    // object stored without a content type. The bytes decide when the header does not.
    const headerType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await response.arrayBuffer());
    } catch {
      return { ok: false, stage: 'api' };
    }
    const contentType = headerType.startsWith('image/') ? headerType : imageTypeOf(bytes);
    if (contentType === undefined || bytes.length === 0 || bytes.length > AVATAR_MAX_BYTES) {
      return { ok: false, stage: 'api', status: response.status };
    }
    const data = bytes.toString('base64');
    this.avatars.set(id, { url, contentType, data, fetchedAt: this.now() });
    return { ok: true, status: 200, contentType, data };
  }

  /* ----------------------------------------------------------------------------------------------
   * Helpers
   * -------------------------------------------------------------------------------------------- */

  private connectDependencies(): Parameters<typeof connectWithTokens>[0] & { login: LoginFn } {
    return {
      store: this.options.store,
      api: { getMe: this.options.api.getMe, getSubscriptions: this.options.api.getSubscriptions },
      login: this.options.auth.login,
      now: this.now,
    };
  }

  /** True for a connected account that may own a membership: tokens, a userId, and no subscriptions read that said otherwise. */
  private static mayOwn(record: AccountRecord): record is AccountRecord & { userId: string } {
    return record.state === 'connected' && record.accessToken !== undefined && record.userId !== undefined && record.isOwner !== false;
  }

  /** Reads the account's subscriptions and applies the household (SPEC section 7) to its current record. */
  private async readHousehold(id: string, record: AccountRecord & { userId: string }): Promise<void> {
    const subscriptions = await this.options.store.withValidToken(id, (token) => this.options.api.getSubscriptions(record.userId, token));
    const current = (await this.options.store.load(id)) ?? record;
    await applyHousehold(this.options.store, current, subscriptions, this.now());
    await this.options.store.save(id, current);
  }

  /**
   * Re-reads the membership for every possible owner whose householdFetchedAt is missing or older
   * than HOUSEHOLD_REFRESH_MS. Failures are swallowed: /status answers from the store either way,
   * and a dead session is already marked reconnect_needed by the store.
   */
  private async refreshStaleHousehold(): Promise<void> {
    for (const [id, record] of await this.options.store.loadAll()) {
      if (!UiHandlers.mayOwn(record) || this.now() - (record.householdFetchedAt ?? 0) < HOUSEHOLD_REFRESH_MS) {
        continue;
      }
      try {
        await this.readHousehold(id, record);
      } catch {
        // The stored household stands until the next /status, /household, or check-in.
      }
    }
  }

  /** Summarises the account after its last workout time is known, re-reading the record so a refresh on the way is reflected. */
  private async summarizeFresh(id: string, record: AccountRecord): Promise<AccountSummary> {
    const lastWorkoutAt = await this.lastWorkoutAt(id, record);
    const current = (await this.options.store.load(id)) ?? record;
    return summarize(id, current, lastWorkoutAt);
  }

  /**
   * created_at of the latest Peloton workout in the account's workouts list (SPEC section 4.2), in
   * epoch milliseconds, asked at most once a minute. An import at the top of the list, an empty
   * list, an unconnected account, or a failed call gives null and the page omits the line.
   */
  private async lastWorkoutAt(id: string, record: AccountRecord): Promise<number | null> {
    if (record.state !== 'connected' || record.accessToken === undefined || record.userId === undefined || record.userId.length === 0) {
      return null;
    }
    const cached = this.lastWorkouts.get(id);
    if (cached !== undefined && this.now() - cached.at < LAST_WORKOUT_CACHE_TTL_MS) {
      return cached.value;
    }
    const userId = record.userId;
    let value: number | null = null;
    try {
      const workout = await this.options.store.withValidToken(id, (token) => this.options.api.getLatestWorkout(userId, token));
      if (isDetectable(workout) && workout.createdAt !== null) {
        value = workout.createdAt * 1000;
      }
    } catch {
      return null;
    }
    this.lastWorkouts.set(id, { at: this.now(), value });
    return value;
  }

  private forget(id: string): void {
    this.lastWorkouts.delete(id);
  }

  private pruneBrowserSessions(): void {
    for (const [id, session] of this.browserSessions) {
      if (this.now() - session.startedAt >= BROWSER_SESSION_TTL_MS) {
        this.browserSessions.delete(id);
      }
    }
  }
}

/** The account summary the page shows; tokens never leave the server. */
export function summarize(id: string, record: AccountRecord, lastWorkoutAt: number | null): AccountSummary {
  const summary: AccountSummary = {
    id,
    avatar: typeof record.imageUrl === 'string' && record.imageUrl.length > 0 && record.isProfileImageDefault !== true,
    isOwner: record.isOwner === true,
    state: record.state,
    lastWorkoutAt,
  };
  if (record.userId !== undefined) {
    summary.userId = record.userId;
  }
  if (record.displayName !== undefined) {
    summary.displayName = record.displayName;
  }
  if (record.username !== undefined) {
    summary.username = record.username;
  }
  if (record.lastCheckedAt !== undefined) {
    summary.lastCheckedAt = record.lastCheckedAt;
  }
  return summary;
}

/** The image type from the first bytes: JPEG, PNG, GIF, or WebP; undefined for anything else. */
export function imageTypeOf(bytes: Uint8Array): string | undefined {
  const starts = (prefix: number[], offset = 0): boolean => prefix.every((byte, index) => bytes[offset + index] === byte);
  if (starts([0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  if (starts([0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif';
  }
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) {
    return 'image/webp';
  }
  return undefined;
}

/**
 * The membership's devices from the owner's record, for the read-only Devices line, keyed by id, else
 * name, else group so no two devices collapse into one. A record written by an earlier build carries
 * no group; it reads as empty until the next subscriptions read. A device with neither a name nor a
 * group is nothing the page could show and is left out.
 */
export function devicesOf(records: Map<string, AccountRecord>): DeviceSummary[] {
  const devices: DeviceSummary[] = [];
  for (const record of records.values()) {
    for (const stored of record.devices ?? []) {
      const device: DeviceSummary = {
        id: typeof stored.id === 'string' ? stored.id : '',
        name: typeof stored.name === 'string' && stored.name.length > 0 ? stored.name : null,
        group: typeof stored.group === 'string' ? stored.group : '',
      };
      const key = device.id || device.name || device.group;
      if ((device.name !== null || device.group.length > 0) && !devices.some((known) => (known.id || known.name || known.group) === key)) {
        devices.push(device);
      }
    }
  }
  return devices;
}

/**
 * The device_type and platform pairs across every record (the poller writes them on the owner's record,
 * or on the polled account's when no owner is known), in order of first appearance and without
 * duplicates. An entry without a string device_type and platform is left out.
 */
export function devicesSeenOf(records: Map<string, AccountRecord>): DeviceSeenSummary[] {
  const devices: DeviceSeenSummary[] = [];
  const keys = new Set<string>();
  for (const record of records.values()) {
    for (const entry of record.devicesSeen ?? []) {
      if (typeof entry?.deviceType !== 'string' || typeof entry.platform !== 'string') {
        continue;
      }
      const key = `${entry.deviceType}\n${entry.platform}`;
      if (keys.has(key)) {
        continue;
      }
      keys.add(key);
      const discipline = typeof entry.discipline === 'string' ? entry.discipline : '';
      devices.push({
        deviceType: entry.deviceType,
        platform: entry.platform,
        discipline,
        disciplineName: disciplineName(discipline),
        name: deviceDisplayName(entry.deviceType),
        known: isKnownDevice(entry.deviceType),
      });
    }
  }
  return devices;
}

/** Maps a thrown error to the page's error shape: the auth stage, or "api" with the HTTP status. */
export function errorResponse(error: unknown): ErrorResponse {
  if (error instanceof AuthError) {
    const response: ErrorResponse = { ok: false, stage: error.stage };
    if (error.status !== undefined) {
      response.status = error.status;
    }
    return response;
  }
  if (error instanceof ApiError) {
    return { ok: false, stage: 'api', status: error.status };
  }
  return { ok: false, stage: 'api' };
}

function accountId(payload: unknown): string {
  const id = field(payload, 'id');
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw new Error('Invalid account id');
  }
  return id;
}

function requiredText(payload: unknown, key: string): string {
  const value = field(payload, key);
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Missing ${key}`);
  }
  return value;
}

function field(payload: unknown, key: string): unknown {
  return payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>)[key] : undefined;
}
