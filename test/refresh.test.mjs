/** Token refreshes that go wrong (SPEC section 7): no answer, an ended sign-in, and two processes sharing the store. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { ApiError } from '../dist/api/peloton-api.js';
import { AuthError } from '../dist/auth/peloton-auth.js';
import { AccountStore, LOCK_STALE_MS, REFRESH_RETRY_MS } from '../dist/store/account-store.js';

const NOW = 1_789_000_000_000;
const HOUR = 60 * 60 * 1000;
const use = async (token) => token;

let storagePath;
let now;

beforeEach(() => {
  storagePath = mkdtempSync(join(tmpdir(), 'peloton-refresh-'));
  now = NOW;
});

afterEach(() => {
  rmSync(storagePath, { recursive: true, force: true });
});

function connected(overrides = {}) {
  return {
    userId: 'u-owner-0001', accessToken: 'access-1', accessTokenExpiresAt: NOW + HOUR, refreshToken: 'refresh-1', state: 'connected', ...overrides,
  };
}

function storeWith(refresh, extra = {}) {
  return new AccountStore({ storagePath, now: () => now, refresh, ...extra });
}

function onDisk(store) {
  return JSON.parse(readFileSync(join(store.directory, 'a1.json'), 'utf8'));
}

function failing(error) {
  const calls = [];
  const fn = async (token) => {
    calls.push(token);
    throw error;
  };
  fn.calls = calls;
  return fn;
}

const isEnd = (error) => error instanceof AuthError && error.code === 'invalid_grant' && error.status === 403;

describe('an early refresh that fails', () => {
  it('goes on with the access token and asks again after five minutes', async () => {
    const refresh = failing(new AuthError('refresh'));
    const store = storeWith(refresh);
    await store.save('a1', connected());
    assert.equal(await store.withValidToken('a1', use), 'access-1');
    assert.equal(await store.withValidToken('a1', use), 'access-1');
    assert.equal(refresh.calls.length, 1);
    now += REFRESH_RETRY_MS;
    assert.equal(await store.withValidToken('a1', use), 'access-1');
    assert.equal(refresh.calls.length, 2);
    assert.equal(onDisk(store).state, 'connected');
  });

  it('fails once the access token has expired, and on the daily check-in', async () => {
    const store = storeWith(failing(new AuthError('refresh', 503)));
    await store.save('a1', connected());
    await assert.rejects(store.withValidToken('a1', use, { forceRefresh: true }), (error) => error.status === 503);
    now = NOW + HOUR;
    await assert.rejects(store.withValidToken('a1', use), (error) => error.status === 503);
    assert.equal(onDisk(store).state, 'connected');
  });

  it('rethrows a rate limit, so the household pauses', async () => {
    const store = storeWith(failing(new AuthError('refresh', 429, undefined, { rateLimited: true })));
    await store.save('a1', connected());
    await assert.rejects(store.withValidToken('a1', use), (error) => error.rateLimited);
  });
});

describe('a sign-in Peloton has ended', () => {
  function ended() {
    const record = connected({ state: 'reconnect_needed', lastError: { stage: 'refresh', status: 403, at: NOW } });
    delete record.refreshToken;
    return record;
  }

  it('keeps its access token only for a caller with grace, and only until it expires', async () => {
    const store = storeWith(failing(new Error('never called')));
    await store.save('a1', ended());
    await assert.rejects(store.withValidToken('a1', use), isEnd);
    assert.equal(await store.withValidToken('a1', use, { grace: true }), 'access-1');
    now = NOW + HOUR;
    await assert.rejects(store.withValidToken('a1', use, { grace: true }), isEnd);
  });

  it('drops the access token once Peloton refuses it as well', async () => {
    const store = storeWith(failing(new Error('never called')));
    await store.save('a1', ended());
    await assert.rejects(store.withValidToken('a1', async () => {
      throw new ApiError(401, '/api/me');
    }, { grace: true }), isEnd);
    assert.equal(onDisk(store).accessToken, undefined);
  });
});

describe('the platform and the settings page', () => {
  /** Auth0 with rotation: a token works once, and the refusal is slower than the answer, the order that used to lose the sign-in. */
  function rotating() {
    let live = 1;
    const calls = [];
    const fn = async (token) => {
      calls.push(token);
      const good = token === `refresh-${live}`;
      live += good ? 1 : 0;
      const next = live;
      await new Promise((resolve) => {
        setTimeout(resolve, good ? 30 : 90);
      });
      if (!good) {
        throw new AuthError('refresh', 403, 'invalid_grant');
      }
      return { accessToken: `access-${next}`, refreshToken: `refresh-${next}`, expiresAt: NOW + 48 * HOUR };
    };
    fn.calls = calls;
    return fn;
  }

  it('refresh once between them', async () => {
    const refresh = rotating();
    const stores = [storeWith(refresh), storeWith(refresh)];
    await stores[0].save('a1', connected());
    assert.deepEqual(await Promise.all(stores.map((store) => store.withValidToken('a1', use))), ['access-2', 'access-2']);
    assert.deepEqual(refresh.calls, ['refresh-1']);
    assert.deepEqual(readdirSync(stores[0].directory), ['a1.json'], 'the lock is gone');
  });

  it('take over a lock left behind by a process that died', async () => {
    const store = storeWith(rotating());
    await store.save('a1', connected());
    const lock = join(store.directory, 'a1.json.lock');
    writeFileSync(lock, 'gone');
    const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
    utimesSync(lock, old, old);
    assert.equal(await store.withValidToken('a1', use), 'access-2');
    assert.deepEqual(readdirSync(store.directory), ['a1.json']);
  });

  it('keep a sign-in saved while an older token was being refused', async () => {
    const other = storeWith(rotating());
    const store = storeWith(async () => {
      await other.save('a1', connected({ accessToken: 'access-new', refreshToken: 'refresh-new' }));
      throw new AuthError('refresh', 403, 'invalid_grant');
    });
    await store.save('a1', connected());
    assert.equal(await store.withValidToken('a1', use), 'access-new');
    assert.equal(onDisk(store).state, 'connected');
  });

  it('do not bring back an account removed during its refresh', async () => {
    const other = storeWith(rotating());
    const store = storeWith(async () => {
      await other.remove('a1');
      return { accessToken: 'access-2', refreshToken: 'refresh-2', expiresAt: NOW + 48 * HOUR };
    });
    await store.save('a1', connected());
    await store.withValidToken('a1', use);
    assert.deepEqual(readdirSync(store.directory), []);
  });

  it('never write an old token over a rotated one: update makes its change again', async () => {
    const store = storeWith(rotating());
    await store.save('a1', connected());
    let runs = 0;
    await store.update('a1', (record) => {
      runs += 1;
      if (runs === 1) {
        writeFileSync(join(store.directory, 'a1.json'), JSON.stringify(connected({ accessToken: 'access-2', refreshToken: 'refresh-2' })));
      }
      return { ...record, lastCheckedAt: 5 };
    });
    const record = onDisk(store);
    assert.deepEqual([runs, record.refreshToken, record.lastCheckedAt], [2, 'refresh-2', 5]);
    assert.deepEqual(readdirSync(store.directory), ['a1.json']);
  });
});

describe('loadAll', () => {
  it('skips a file it cannot read with one warn line and loads the others', async () => {
    const warnings = [];
    const store = storeWith(undefined, { warn: (line) => warnings.push(line) });
    await store.save('a1', connected());
    mkdirSync(join(store.directory, 'a2.json'));
    assert.deepEqual([...(await store.loadAll()).keys()], ['a1']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^The stored sign-in a2\.json cannot be read \(EISDIR\), skipping it\./);
  });
});
