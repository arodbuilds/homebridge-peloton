/**
 * Per-account persistence (SPEC section 7).
 *
 * Path: {storagePath}/homebridge-peloton/accounts/{account id}.json, files 0600, directory 0700.
 * Writes are atomic: temp file in the same directory, then rename. A refresh is not complete
 * until the rotated refresh token is on disk.
 */

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ApiError } from '../api/peloton-api.js';
import { AuthError, refresh as refreshTokens, type Tokens } from '../auth/peloton-auth.js';

export type AccountState = 'connected' | 'reconnect_needed' | 'not_connected';

export interface StoredZone {
  zone: number;
  min: number;
  max: number;
}

export interface LastError {
  stage: string;
  status?: number;
  at: number;
}

/**
 * An attached device from the owner's subscriptions (SPEC section 7): device_id, device_name (null
 * for a device the membership has not named, such as the Guide), and device_group (bike, tread, guide).
 */
export interface StoredDevice {
  id: string;
  name: string | null;
  group: string;
}

/**
 * A device_type and platform pair the poller has seen on the membership (SPEC section 7), with the
 * fitness discipline of the workout it was first seen on. Never a workout id, title, date, or
 * account detail: this is what the Devices seen block shows and what a device report carries.
 */
export interface SeenDevice {
  deviceType: string;
  platform: string;
  discipline: string;
}

export interface AccountRecord {
  userId?: string;
  username?: string;
  displayName?: string;
  imageUrl?: string;
  isProfileImageDefault?: boolean;
  accessToken?: string;
  /** Epoch milliseconds. */
  accessTokenExpiresAt?: number;
  refreshToken?: string;
  hrZones?: StoredZone[];
  maxHr?: number;
  /** True once a subscriptions call showed this account owns the household. */
  isOwner?: boolean;
  /** Household devices, present on the owner's record only. */
  devices?: StoredDevice[];
  /** Epoch milliseconds of the subscriptions read that last wrote devices and the household profiles; owner only. */
  householdFetchedAt?: number;
  /** Every device_type and platform pair seen on the membership, on the owner's record (SPEC sections 7 and 8.2). */
  devicesSeen?: SeenDevice[];
  state: AccountState;
  lastCheckedAt?: number;
  lastError?: LastError;
}

export type RefreshFn = (refreshToken: string, fetchImpl?: typeof fetch) => Promise<Tokens>;

export interface AccountStoreOptions {
  /** Homebridge storagePath. The store lives under homebridge-peloton/accounts inside it. */
  storagePath: string;
  /** Injectable clock, epoch milliseconds. */
  now?: () => number;
  /** Injectable refresh, defaults to the auth module. */
  refresh?: RefreshFn;
  /** Fetch passed through to refresh. */
  fetchImpl?: typeof fetch;
  /** Receives one line per account file that cannot be read; the file is skipped. */
  warn?: (line: string) => void;
}

export interface ValidTokenOptions {
  /** Refresh first whatever the expiry, as the daily check-in does. */
  forceRefresh?: boolean;
  /**
   * Accept an access token whose sign-in Peloton has already ended, until it expires (SPEC section 7). Without it
   * such an account is reported as ended, so the poller raises the attention event before it goes on.
   */
  grace?: boolean;
}

/** Refresh when the access token is within this many milliseconds of expiry. */
export const REFRESH_AHEAD_MS = 6 * 60 * 60 * 1000;

/** After a failed refresh with an access token that still works, the next early refresh waits this long. */
export const REFRESH_RETRY_MS = 5 * 60 * 1000;
/** A refresh lock older than this belongs to a process that is gone; longer than the token endpoint's timeout. */
export const LOCK_STALE_MS = 60 * 1000;
/** How long a refresh waits for the other process to finish its own. */
export const LOCK_WAIT_MS = 45 * 1000;
const LOCK_POLL_MS = 100;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export class AccountStore {
  public readonly directory: string;
  private readonly now: () => number;
  private readonly refresh: RefreshFn;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly warn: (line: string) => void;
  /** When the next early refresh may be tried, by account id, after one failed (REFRESH_RETRY_MS). */
  private readonly refreshRetryAt = new Map<string, number>();
  private readonly inFlightRefresh = new Map<string, Promise<AccountRecord>>();

  constructor(options: AccountStoreOptions) {
    this.directory = join(options.storagePath, 'homebridge-peloton', 'accounts');
    this.now = options.now ?? Date.now;
    this.refresh = options.refresh ?? refreshTokens;
    this.fetchImpl = options.fetchImpl;
    this.warn = options.warn ?? (() => undefined);
  }

  /** Creates the directory with mode 0700. Safe to call repeatedly. */
  async ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: DIR_MODE });
    await chmod(this.directory, DIR_MODE);
  }

  /** Loads every account file. Unreadable or malformed files are skipped. */
  async loadAll(): Promise<Map<string, AccountRecord>> {
    await this.ensureDirectory();
    const result = new Map<string, AccountRecord>();
    for (const entry of await readdir(this.directory)) {
      if (!entry.endsWith('.json')) {
        continue;
      }
      const id = entry.slice(0, -'.json'.length);
      if (!ID_PATTERN.test(id)) {
        continue;
      }
      let record: AccountRecord | undefined;
      try {
        record = await this.load(id);
      } catch (error) {
        // One file that cannot be read must not take the other accounts down with it.
        this.warn(`The stored sign-in ${entry} cannot be read (${errnoCode(error)}), skipping it. `
          + 'Check who owns the homebridge-peloton folder in the Homebridge storage folder');
        continue;
      }
      if (record !== undefined) {
        result.set(id, record);
      }
    }
    return result;
  }

  /** Loads one account, or undefined when it has no file or the file is malformed. */
  async load(accountId: string): Promise<AccountRecord | undefined> {
    assertId(accountId);
    let text: string;
    try {
      text = await readFile(this.filePath(accountId), 'utf8');
    } catch (error) {
      if (isErrno(error, 'ENOENT')) {
        return undefined;
      }
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as AccountRecord;
        if (record.state === 'connected' || record.state === 'reconnect_needed' || record.state === 'not_connected') {
          return record;
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Changes one account from its current file. The other process (the settings page or the platform) may rotate
   * the tokens at any moment, so the file is read again just before it is replaced and the change is made anew
   * when the refresh token moved: a rotated token is never overwritten with the one it replaced. mutate returns
   * undefined to leave the file as it is.
   */
  async update(accountId: string, mutate: (record: AccountRecord) => AccountRecord | undefined): Promise<void> {
    for (;;) {
      const before = await this.load(accountId);
      const after = before === undefined ? undefined : mutate(before);
      if (before === undefined || after === undefined) {
        return;
      }
      const saved = await this.write(accountId, after, async () => {
        const current = await this.load(accountId);
        return current !== undefined && current.refreshToken === before.refreshToken && current.accessToken === before.accessToken;
      });
      if (saved) {
        return;
      }
    }
  }

  /** Saves one account atomically with mode 0600. */
  async save(accountId: string, record: AccountRecord): Promise<void> {
    await this.write(accountId, record);
  }

  /** The atomic write; stillCurrent is asked right before the rename, and false drops the write. */
  private async write(accountId: string, record: AccountRecord, stillCurrent?: () => Promise<boolean>): Promise<boolean> {
    assertId(accountId);
    await this.ensureDirectory();
    const target = this.filePath(accountId);
    const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    const data = JSON.stringify(record, null, 2) + '\n';
    try {
      await writeFile(temp, data, { mode: FILE_MODE, flag: 'wx' });
      await chmod(temp, FILE_MODE);
      if (stillCurrent !== undefined && !(await stillCurrent())) {
        await rm(temp, { force: true });
        return false;
      }
      await rename(temp, target);
      return true;
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Removes one account file. Missing files are not an error. */
  async remove(accountId: string): Promise<void> {
    assertId(accountId);
    await rm(this.filePath(accountId), { force: true });
  }

  /**
   * Runs fn with a valid access token. Refreshes first when the token is within 6 hours of expiry
   * (or always, with forceRefresh, as the daily check-in does), and once more when fn throws
   * ApiError 401. A rotated refresh token is on disk before fn runs.
   * An early refresh that fails while the access token still works does not stop fn: it is tried again after
   * REFRESH_RETRY_MS. A rate limit is rethrown, since the household pauses for it.
   * On invalid_grant the account is marked reconnect_needed and AuthError stage refresh is rethrown.
   */
  async withValidToken<T>(accountId: string, fn: (accessToken: string) => Promise<T>, options: ValidTokenOptions = {}): Promise<T> {
    let record = await this.load(accountId);
    if (record?.state === 'reconnect_needed' && record.refreshToken === undefined) {
      return this.withEndedSignIn(accountId, record, fn, options.grace === true);
    }
    if (record === undefined || record.accessToken === undefined || record.refreshToken === undefined) {
      throw new Error(`Account ${accountId} has no tokens`);
    }
    const expiresAt = record.accessTokenExpiresAt ?? 0;
    const due = expiresAt - this.now() <= REFRESH_AHEAD_MS;
    const stillValid = expiresAt > this.now();
    const waiting = stillValid && (this.refreshRetryAt.get(accountId) ?? 0) > this.now();
    if (options.forceRefresh === true || (due && !waiting)) {
      try {
        record = await this.refreshAccount(accountId, record);
        this.refreshRetryAt.delete(accountId);
      } catch (error) {
        if (options.forceRefresh === true || !stillValid || !isTransientRefreshFailure(error)) {
          throw error;
        }
        this.refreshRetryAt.set(accountId, this.now() + REFRESH_RETRY_MS);
      }
    }
    try {
      return await fn(record.accessToken as string);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) {
        throw error;
      }
    }
    try {
      record = await this.refreshAccount(accountId, record);
    } catch (error) {
      if (error instanceof AuthError && error.code === 'invalid_grant') {
        // Peloton refused both tokens, so there is nothing left to go on with until the expiry.
        await this.dropAccessToken(accountId);
      }
      throw error;
    }
    return fn(record.accessToken as string);
  }

  private dropAccessToken(accountId: string): Promise<void> {
    return this.update(accountId, (current) => (current.refreshToken === undefined ? withoutAccessToken(current) : undefined));
  }

  /**
   * An account whose refresh token Peloton has ended: the access token it still holds works until it expires.
   * Anything else, a 401 included, is the end of it, reported as invalid_grant like the refusal itself.
   */
  private async withEndedSignIn<T>(accountId: string, record: AccountRecord, fn: (accessToken: string) => Promise<T>, grace: boolean): Promise<T> {
    if (grace && hasUsableAccessToken(record, this.now())) {
      try {
        return await fn(record.accessToken as string);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) {
          throw error;
        }
        await this.dropAccessToken(accountId);
      }
    }
    throw new AuthError('refresh', record.lastError?.status, 'invalid_grant');
  }

  private async refreshAccount(accountId: string, record: AccountRecord): Promise<AccountRecord> {
    const pending = this.inFlightRefresh.get(accountId);
    if (pending !== undefined) {
      return pending;
    }
    const task = this.withRefreshLock(accountId, () => this.doRefresh(accountId, record)).finally(() => {
      this.inFlightRefresh.delete(accountId);
    });
    this.inFlightRefresh.set(accountId, task);
    return task;
  }

  /**
   * Runs one refresh at a time across the two processes that share the store, the platform and the settings page:
   * with rotating tokens the second of two refreshes with one token is refused. The lock is a file next to the
   * account's; one left behind by a process that died is taken over after LOCK_STALE_MS.
   */
  private async withRefreshLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const lock = `${this.filePath(accountId)}.lock`;
    const owner = randomBytes(8).toString('hex');
    const giveUpAt = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await writeFile(lock, owner, { mode: FILE_MODE, flag: 'wx' });
        break;
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) {
          throw error;
        }
      }
      const age = await stat(lock).then((info) => Date.now() - info.mtimeMs, () => undefined);
      if (age !== undefined && age > LOCK_STALE_MS) {
        await rm(lock, { force: true });
        continue;
      }
      if (Date.now() >= giveUpAt) {
        throw new AuthError('refresh');
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
    try {
      return await fn();
    } finally {
      if (await readFile(lock, 'utf8').catch(() => '') === owner) {
        await rm(lock, { force: true }).catch(() => undefined);
      }
    }
  }

  private async doRefresh(accountId: string, record: AccountRecord): Promise<AccountRecord> {
    // Another caller may have rotated the tokens between this caller's load and now. Re-read the
    // file and reuse a fresh rotation rather than refreshing with a token Auth0 has already retired.
    const current = await this.load(accountId);
    if (current !== undefined && isOtherRotation(current, record.refreshToken) && (current.accessTokenExpiresAt ?? 0) - this.now() > REFRESH_AHEAD_MS) {
      return current;
    }
    const refreshToken = (current?.refreshToken ?? record.refreshToken) as string;
    let tokens: Tokens;
    try {
      tokens = await this.refresh(refreshToken, this.fetchImpl);
    } catch (error) {
      if (error instanceof AuthError && error.code === 'invalid_grant') {
        // The refusal is only about the token that was sent. A sign-in or rotation saved meanwhile stands.
        const latest = await this.load(accountId);
        if (latest !== undefined && isOtherRotation(latest, refreshToken)) {
          if (hasUsableAccessToken(latest, this.now())) {
            return latest;
          }
          throw new AuthError('refresh', error.status);
        }
        if (latest === undefined) {
          // The account was removed on the settings page meanwhile; nothing is written back.
          throw error;
        }
        const failed: AccountRecord = {
          ...latest,
          state: 'reconnect_needed',
          lastError: { stage: error.stage, status: error.status, at: this.now() },
        };
        delete failed.refreshToken;
        await this.save(accountId, hasUsableAccessToken(failed, this.now()) ? failed : withoutAccessToken(failed));
        throw new AuthError('refresh', error.status, error.code);
      }
      throw error;
    }
    const latest = await this.load(accountId);
    const updated: AccountRecord = {
      ...(latest ?? record),
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.expiresAt,
      refreshToken: tokens.refreshToken,
      state: 'connected',
      lastCheckedAt: this.now(),
    };
    delete updated.lastError;
    if (latest !== undefined) {
      await this.save(accountId, updated);
    }
    return updated;
  }

  private filePath(accountId: string): string {
    return join(this.directory, `${accountId}.json`);
  }
}

/** True while the record holds an access token that has not expired. */
export function hasUsableAccessToken(record: AccountRecord, now: number): boolean {
  return record.accessToken !== undefined && (record.accessTokenExpiresAt ?? 0) > now;
}

function withoutAccessToken(record: AccountRecord): AccountRecord {
  const copy = { ...record };
  delete copy.accessToken;
  delete copy.accessTokenExpiresAt;
  return copy;
}

/** True when the record holds tokens other than the ones that go with refreshToken. */
function isOtherRotation(record: AccountRecord | undefined, refreshToken: string | undefined): boolean {
  return record?.refreshToken !== undefined && record.accessToken !== undefined && record.refreshToken !== refreshToken;
}

/** A refresh that says nothing about the sign-in itself: no answer, an outage, a lock not freed in time, a full disk. */
function isTransientRefreshFailure(error: unknown): boolean {
  return !(error instanceof AuthError) || (error.code !== 'invalid_grant' && !error.rateLimited);
}

function errnoCode(error: unknown): string {
  return error !== null && typeof error === 'object' && typeof (error as NodeJS.ErrnoException).code === 'string'
    ? (error as NodeJS.ErrnoException).code as string : 'unknown error';
}

function assertId(accountId: string): void {
  if (!ID_PATTERN.test(accountId)) {
    throw new Error('Invalid account id');
  }
}

function isErrno(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && (error as NodeJS.ErrnoException).code === code;
}
