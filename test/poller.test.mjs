import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { getLatestWorkout, getMe, getPerformanceGraph, getSubscriptions, getWorkout } from '../dist/api/peloton-api.js';
import { AuthError } from '../dist/auth/peloton-auth.js';
import { parseConfig } from '../dist/config.js';
import { MAX_TIMER_MS, Poller, backoffInterval, nextLocalTime, rateLimitWait, workoutLabel } from '../dist/poller/poller.js';
import { AccountStore } from '../dist/store/account-store.js';
import { createFakeClock } from './helpers/fake-clock.mjs';
import { apiFixture, apiResponse, jsonResponse } from './helpers/fixtures.mjs';
import { createRoutedFetch } from './helpers/routed-fetch.mjs';

const HOUR = 60 * 60 * 1000;
const OWNER = { id: 'a1', userId: 'u-owner-0001', displayName: 'Owner' };
const MEMBER = { id: 'a2', userId: 'u-member-0003', displayName: 'Lifter' };

const LIST_OWNER = '/api/user/u-owner-0001/workouts';
const LIST_MEMBER = '/api/user/u-member-0003/workouts';
const WORKOUT_CYC = /\/api\/workout\/w-cyc-0001$/;
const WORKOUT_STR = /\/api\/workout\/w-str-0002$/;
const GRAPH_CYC = '/api/workout/w-cyc-0001/performance_graph';

let storagePath;

beforeEach(() => {
  storagePath = mkdtempSync(join(tmpdir(), 'peloton-poller-'));
});

afterEach(() => {
  rmSync(storagePath, { recursive: true, force: true });
});

function workoutTrigger(overrides = {}) {
  return { id: 't-workout', type: 'workout', name: 'Workout', who: 'anyone', ...overrides };
}

function hrTrigger(overrides = {}) {
  return { id: 't-zone', type: 'hrZone', name: 'Zone 4 or higher', who: OWNER.userId, zone: 4, holdTime: 20, ...overrides };
}

/** A workouts-list body with the given id and status, based on the cycling fixture. */
function listBody(id, status, extra = {}) {
  const body = apiFixture('workout-in-progress-cycling');
  body.data[0] = { ...body.data[0], id, status, ...extra };
  return jsonResponse(200, body);
}

/** A single-workout body with the given id and status. */
function workoutBody(id, status) {
  const body = apiFixture('workout-single-in-progress-cycling');
  return jsonResponse(200, { ...body, id, status });
}

/** A performance graph whose latest heart-rate sample is bpm at the given offset. */
function graphBody(bpm, offset) {
  const body = apiFixture('performance-graph-heart-rate');
  const count = Math.max(1, Math.floor(offset / 5) + 1);
  body.seconds_since_pedaling_start = Array.from({ length: count }, (_, index) => index * 5);
  for (const metric of body.metrics) {
    metric.values = Array.from({ length: count }, () => 100);
  }
  const heartRate = body.metrics.find((metric) => metric.slug === 'heart_rate');
  heartRate.values[count - 1] = bpm;
  return jsonResponse(200, body);
}

async function harness({ config: rawConfig = {}, accounts = [OWNER, MEMBER], refresh, records = {}, reconnect } = {}) {
  const clock = createFakeClock();
  const fetch = createRoutedFetch();
  const lines = { info: [], warn: [], debug: [] };
  const log = {
    info: (line) => lines.info.push(line),
    warn: (line) => lines.warn.push(line),
    debug: (line) => lines.debug.push(line),
  };
  const refreshCalls = [];
  const store = new AccountStore({
    storagePath,
    now: clock.now,
    fetchImpl: fetch,
    refresh: async (token) => {
      refreshCalls.push(token);
      if (refresh !== undefined) {
        return refresh(token);
      }
      return { accessToken: `access-${refreshCalls.length + 1}`, refreshToken: `refresh-${refreshCalls.length + 1}`, expiresAt: clock.now() + 48 * HOUR };
    },
  });
  for (const account of accounts) {
    await store.save(account.id, {
      userId: account.userId,
      username: account.userId,
      displayName: account.displayName,
      accessToken: 'access-1',
      accessTokenExpiresAt: clock.now() + 40 * HOUR,
      refreshToken: 'refresh-1',
      state: 'connected',
      ...(records[account.id] ?? {}),
    });
  }
  const api = {
    getLatestWorkout: (userId, token) => getLatestWorkout(userId, token, fetch),
    getWorkout: (workoutId, token) => getWorkout(workoutId, token, fetch),
    getPerformanceGraph: (workoutId, everyN, token) => getPerformanceGraph(workoutId, everyN, token, fetch),
    getMe: (token) => getMe(token, fetch),
    getSubscriptions: (userId, token) => getSubscriptions(userId, token, fetch),
  };
  const config = parseConfig({ triggers: [workoutTrigger()], ...rawConfig }, { warn: log.warn });
  const poller = new Poller({ config, accounts, api, store, log, now: clock.now, scheduler: clock, reconnect });
  clock.idle = () => poller.whenIdle();
  const events = [];
  const eventNames = [
    'workoutStarted', 'workoutEnded', 'sampleReceived', 'accountStateChanged', 'switchChanged', 'switchAutoOff', 'triggerChanged', 'stateChanged',
    'checkInComplete',
  ];
  for (const name of eventNames) {
    poller.on(name, (event) => events.push({ event: name, ...event }));
  }
  const named = (name) => events.filter((entry) => entry.event === name);
  return { clock, fetch, store, poller, events, named, lines, refreshCalls, config };
}

function readRecord(store, id) {
  return JSON.parse(readFileSync(join(store.directory, `${id}.json`), 'utf8'));
}

describe('standby', () => {
  it('polls every account at standbyInterval staggered evenly and never touches the single-workout call', async () => {
    const h = await harness();
    h.fetch.route(LIST_OWNER, apiResponse('workout-complete-cycling')).route(LIST_MEMBER, apiResponse('workouts-empty'));
    h.poller.start();
    assert.equal(h.poller.state, 'standby');
    await h.clock.advance(0);
    assert.equal(h.fetch.count(LIST_OWNER), 1);
    assert.equal(h.fetch.count(LIST_MEMBER), 0);
    await h.clock.advance(59_000);
    assert.equal(h.fetch.count(LIST_MEMBER), 0);
    await h.clock.advance(1_000);
    assert.equal(h.fetch.count(LIST_MEMBER), 1);
    await h.clock.advance(60_000);
    assert.equal(h.fetch.count(LIST_OWNER), 2);
    await h.clock.advance(240_000);
    assert.equal(h.fetch.count(LIST_OWNER), 4);
    assert.equal(h.fetch.count(LIST_MEMBER), 3);
    assert.equal(h.fetch.count('/api/workout/'), 0);
    assert.deepEqual(h.named('workoutStarted'), []);
    assert.deepEqual(h.lines.info, []);
    assert.match(h.lines.debug[0], /^Owner: poll workout w-cyc-0001 COMPLETE cycling device_type=home_bike_plus platform=home_bike$/);
  });

  it('never polls when standbyInterval is 0 and the switch is off', async () => {
    const h = await harness({ config: { polling: { standbyInterval: 0 } } });
    h.fetch.route('/api/', apiResponse('workout-in-progress-cycling'));
    h.poller.start();
    await h.clock.advance(HOUR);
    assert.equal(h.fetch.requests.length, 0);
    assert.equal(h.poller.state, 'standby');
  });

  it('logs the readable discipline with the ride title when there is one, else the workout title or name, else the discipline alone', async () => {
    const cycling = apiFixture('workout-in-progress-cycling').data[0];
    const parsed = (extra) => ({ fitnessDiscipline: 'strength', title: '', name: '', ride: null, ...extra });
    const ride = { id: 'r', title: cycling.ride.title, duration: 1800 };
    assert.equal(workoutLabel(parsed({ fitnessDiscipline: 'cycling', title: cycling.title, name: cycling.name, ride })), 'Cycling, 30 min Power Zone Ride');
    assert.equal(workoutLabel(parsed({ title: 'Just Work Out', name: 'Strength Workout', ride: { id: 'r', title: 'Bodyweight Strength', duration: 600 } })),
      'Strength, Bodyweight Strength');
    assert.equal(workoutLabel(parsed({ title: 'Just Work Out', name: 'Strength Workout' })), 'Strength, Just Work Out');
    assert.equal(workoutLabel(parsed({ name: 'Strength Workout', ride: { id: 'r', title: '', duration: null } })), 'Strength, Strength Workout');
    assert.equal(workoutLabel(parsed({ title: '  ' })), 'Strength');
    // The readable name from the activity table, and the raw value for a discipline outside it.
    assert.equal(workoutLabel(parsed({ fitnessDiscipline: 'caesar', title: '20 min Full Body Row' })), 'Rowing, 20 min Full Body Row');
    assert.equal(workoutLabel(parsed({ fitnessDiscipline: 'circuit' })), 'Tread bootcamp');
    assert.equal(workoutLabel(parsed({ fitnessDiscipline: 'caesar_bootcamp' })), 'Row bootcamp');
    assert.equal(workoutLabel(parsed({ fitnessDiscipline: 'boxing', title: 'Shadowboxing' })), 'boxing, Shadowboxing');

    // An app class with no ride title and empty title and name no longer logs "(strength, )".
    const h = await harness({ accounts: [OWNER] });
    const appClass = { fitness_discipline: 'strength', device_type: 'iPhone', platform: 'iOS_app', title: '', name: '', ride: null };
    h.fetch.route(LIST_OWNER, listBody('w-str-0002', 'IN_PROGRESS', appClass)).route(WORKOUT_STR, workoutBody('w-str-0002', 'IN_PROGRESS'));
    h.poller.start();
    await h.clock.advance(0);
    assert.deepEqual(h.lines.info, ['Owner: workout started (Strength)', 'Workout: on']);
  });

  it('counts a workout already in progress at startup as started on the first poll', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    h.poller.start();
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    assert.equal(h.named('workoutStarted').length, 1);
    assert.deepEqual(h.lines.info, ['Owner: workout started (Cycling, 30 min Power Zone Ride)', 'Workout: on']);
  });
});

describe('scanning', () => {
  it('polls all accounts at once when the switch turns on, then at fastInterval staggered', async () => {
    const h = await harness();
    h.fetch.route('/workouts', apiResponse('workouts-empty'));
    h.poller.start();
    await h.clock.advance(0);
    assert.equal(h.fetch.requests.length, 1);
    h.poller.setSwitch(true);
    assert.equal(h.poller.state, 'scanning');
    await h.clock.advance(0);
    assert.equal(h.fetch.count(LIST_OWNER), 2);
    assert.equal(h.fetch.count(LIST_MEMBER), 1);
    assert.deepEqual(h.lines.info, ['Fast polling switch on: scanning 2 accounts every 10s']);
    assert.deepEqual(h.named('switchChanged'), [{ event: 'switchChanged', on: true, reason: 'user' }]);
    await h.clock.advance(5_000);
    assert.equal(h.fetch.count(LIST_OWNER), 3);
    assert.equal(h.fetch.count(LIST_MEMBER), 1);
    await h.clock.advance(5_000);
    assert.equal(h.fetch.count(LIST_MEMBER), 2);
    await h.clock.advance(10_000);
    assert.equal(h.fetch.count(LIST_OWNER), 4);
    assert.equal(h.fetch.count(LIST_MEMBER), 3);
  });

  it('returns to standby with an immediate cycle when the switch turns off', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route('/workouts', apiResponse('workouts-empty'));
    h.poller.start();
    h.poller.setSwitch(true);
    await h.clock.advance(20_000);
    const before = h.fetch.count(LIST_OWNER);
    h.poller.setSwitch(false);
    assert.equal(h.poller.state, 'standby');
    await h.clock.advance(0);
    assert.equal(h.fetch.count(LIST_OWNER), before + 1);
    await h.clock.advance(119_000);
    assert.equal(h.fetch.count(LIST_OWNER), before + 1);
    await h.clock.advance(1_000);
    assert.equal(h.fetch.count(LIST_OWNER), before + 2);
    assert.equal(h.lines.info.at(-1), 'Fast polling switch off');
  });

  it('ignores the switch when it is disabled in config', async () => {
    const h = await harness({ config: { polling: { fastSwitch: false } } });
    h.fetch.route('/workouts', apiResponse('workouts-empty'));
    h.poller.start();
    h.poller.setSwitch(true);
    assert.equal(h.poller.switchOn, false);
    assert.equal(h.poller.state, 'standby');
    assert.deepEqual(h.named('switchChanged'), []);
  });
});

describe('lock-on', () => {
  it('locks on the first IN_PROGRESS workout, stops polling other accounts, and follows it by id', async () => {
    const h = await harness();
    h.fetch.route(LIST_OWNER, apiResponse('workouts-empty'))
      .route(LIST_MEMBER, apiResponse('workout-in-progress-strength'))
      .route(WORKOUT_STR, jsonResponse(200, { ...apiFixture('workout-in-progress-strength').data[0] }));
    h.poller.start();
    h.poller.setSwitch(true);
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    assert.deepEqual(h.named('workoutStarted').map((event) => [event.accountId, event.workout.id]), [['a2', 'w-str-0002']]);
    const listsBefore = h.fetch.count('/workouts');
    await h.clock.advance(30_000);
    assert.equal(h.fetch.count('/workouts'), listsBefore);
    assert.equal(h.fetch.count(WORKOUT_STR), 3);
    assert.equal(h.fetch.count(GRAPH_CYC), 0);
    assert.deepEqual(h.named('triggerChanged'), [{ event: 'triggerChanged', triggerId: 't-workout', name: 'Workout', on: true }]);
  });

  it('never starts on a third-party import and keeps following a locked workout while an import tops the list', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, apiResponse('workout-3p-fit-feed-running'));
    h.poller.start();
    h.poller.setSwitch(true);
    await h.clock.advance(30_000);
    assert.equal(h.poller.state, 'scanning');
    assert.deepEqual(h.named('workoutStarted'), []);
    assert.match(h.lines.debug[0], /third-party import$/);

    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.poller.state, 'locked');
    h.fetch.route(LIST_OWNER, apiResponse('workout-3p-fit-feed-running'));
    const lists = h.fetch.count(LIST_OWNER);
    await h.clock.advance(60_000);
    assert.equal(h.poller.state, 'locked');
    assert.equal(h.fetch.count(LIST_OWNER), lists);
    assert.deepEqual(h.named('workoutEnded'), []);
  });

  it('applies who, activities, and device filters at lock-on, matching the device by the workout platform', async () => {
    const triggers = [
      workoutTrigger({ id: 't-any' }),
      workoutTrigger({ id: 't-member', who: MEMBER.userId }),
      workoutTrigger({ id: 't-run', activities: ['running'] }),
      workoutTrigger({ id: 't-bike', device: 'bike' }),
      workoutTrigger({ id: 't-tread', device: 'tread' }),
      workoutTrigger({ id: 't-tv', device: 'appletv' }),
      workoutTrigger({ id: 't-app', device: 'app' }),
    ];
    const states = (h) => Object.fromEntries(h.poller.triggerStates);
    // A Bike+ ride: device_type home_bike_plus, platform home_bike.
    const bike = await harness({ accounts: [OWNER], config: { triggers } });
    bike.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    bike.poller.start();
    await bike.clock.advance(0);
    assert.deepEqual(states(bike), { 't-any': true, 't-member': false, 't-run': false, 't-bike': true, 't-tread': false, 't-tv': false, 't-app': false });
    assert.match(bike.lines.debug[0], /device_type=home_bike_plus platform=home_bike$/);
    bike.poller.stop();

    // A Tread run: device_type prism, platform home_tread.
    const tread = await harness({ accounts: [OWNER], config: { triggers } });
    tread.fetch.route(LIST_OWNER, listBody('w-str-0002', 'IN_PROGRESS', { fitness_discipline: 'running', device_type: 'prism', platform: 'home_tread' }))
      .route(WORKOUT_STR, workoutBody('w-str-0002', 'IN_PROGRESS'));
    tread.poller.start();
    await tread.clock.advance(0);
    assert.deepEqual(states(tread), { 't-any': true, 't-member': false, 't-run': true, 't-bike': false, 't-tread': true, 't-tv': false, 't-app': false });
    assert.match(tread.lines.debug[0], /device_type=prism platform=home_tread$/);
    tread.poller.stop();

    // A class in the iPhone app (device_type iPhone, platform iOS_app) matches the app filter, not the hardware ones or Apple TV.
    const app = await harness({ accounts: [OWNER], config: { triggers } });
    app.fetch.route(LIST_OWNER, listBody('w-str-0002', 'IN_PROGRESS', { fitness_discipline: 'strength', device_type: 'iPhone', platform: 'iOS_app' }))
      .route(WORKOUT_STR, workoutBody('w-str-0002', 'IN_PROGRESS'));
    app.poller.start();
    await app.clock.advance(0);
    assert.deepEqual(states(app), { 't-any': true, 't-member': false, 't-run': false, 't-bike': false, 't-tread': false, 't-tv': false, 't-app': true });
    assert.match(app.lines.debug[0], /device_type=iPhone platform=iOS_app$/);
    app.poller.stop();

    // A class on the Apple TV app (device_type apple_tv, platform apple_tv) matches the Apple TV filter only.
    const tv = await harness({ accounts: [OWNER], config: { triggers } });
    tv.fetch.route(LIST_OWNER, listBody('w-str-0002', 'IN_PROGRESS', { fitness_discipline: 'yoga', device_type: 'apple_tv', platform: 'apple_tv' }))
      .route(WORKOUT_STR, workoutBody('w-str-0002', 'IN_PROGRESS'));
    tv.poller.start();
    await tv.clock.advance(0);
    assert.deepEqual(states(tv), { 't-any': true, 't-member': false, 't-run': false, 't-bike': false, 't-tread': false, 't-tv': true, 't-app': false });
    assert.equal(tv.lines.info.some((line) => line.includes('device')), false);
  });
});

describe('activities', () => {
  const states = (h) => Object.fromEntries(h.poller.triggerStates);
  const triggers = [
    workoutTrigger({ id: 't-all' }),
    workoutTrigger({ id: 't-row', name: 'Row', activities: ['rowing'] }),
    workoutTrigger({ id: 't-row-bootcamp', name: 'Row bootcamp', activities: ['row_bootcamp'] }),
    workoutTrigger({ id: 't-tread-bootcamp', name: 'Tread bootcamp', activities: ['tread_bootcamp'] }),
    workoutTrigger({ id: 't-slug', name: 'Hand written', activities: ['caesar'] }),
    workoutTrigger({ id: 't-ride', name: 'Ride', activities: ['cycling'] }),
  ];

  it('turns on a sensor limited to Rowing, Tread bootcamp, or Row bootcamp for the slugs Peloton sends', async () => {
    const cases = [
      ['caesar', { 't-row': true, 't-row-bootcamp': false, 't-tread-bootcamp': false, 't-slug': true }],
      ['caesar_bootcamp', { 't-row': false, 't-row-bootcamp': true, 't-tread-bootcamp': false, 't-slug': false }],
      ['circuit', { 't-row': false, 't-row-bootcamp': false, 't-tread-bootcamp': true, 't-slug': false }],
    ];
    for (const [discipline, expected] of cases) {
      const h = await harness({ accounts: [OWNER], config: { triggers } });
      h.fetch.route(LIST_OWNER, listBody('w-str-0002', 'IN_PROGRESS', { fitness_discipline: discipline }))
        .route(WORKOUT_STR, workoutBody('w-str-0002', 'IN_PROGRESS'));
      h.poller.start();
      await h.clock.advance(0);
      assert.deepEqual(states(h), { 't-all': true, ...expected, 't-ride': false }, discipline);
      assert.match(h.lines.debug[0], new RegExp(`^Owner: poll workout w-str-0002 IN_PROGRESS ${discipline} `), 'debug keeps the raw slug');
      assert.deepEqual(h.lines.debug.filter((line) => line.startsWith('Unknown fitness discipline')), [], `${discipline} is known`);
      h.poller.stop();
    }
  });

  it('logs an unknown discipline once at debug with its raw value and matches it for all activities, not for the known ones', async () => {
    const h = await harness({ accounts: [OWNER], config: { triggers } });
    h.fetch.route(LIST_OWNER, listBody('w-str-0002', 'IN_PROGRESS', { fitness_discipline: 'boxing' }))
      .route(WORKOUT_STR, jsonResponse(200, { ...apiFixture('workout-single-in-progress-cycling'), id: 'w-str-0002', fitness_discipline: 'boxing' }));
    h.poller.start();
    await h.clock.advance(0);
    assert.deepEqual(states(h), { 't-all': true, 't-row': false, 't-row-bootcamp': false, 't-tread-bootcamp': false, 't-slug': false, 't-ride': false });
    await h.clock.advance(60_000);
    assert.ok(h.fetch.count(WORKOUT_STR) >= 2, 'the locked workout was polled again');
    assert.deepEqual(h.lines.debug.filter((line) => line.startsWith('Unknown fitness discipline')), [
      'Unknown fitness discipline boxing: it matches all activities, or an activity written in config as the same value',
    ]);
    h.poller.stop();
  });
});

describe('workout end', () => {
  async function lockedOnCycling(options = {}) {
    const h = await harness({ accounts: [OWNER], ...options });
    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    h.poller.start();
    h.poller.setSwitch(true);
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    return h;
  }

  it('ends on COMPLETE from the single-workout call, holds the sensor for holdAfterEnd, then scans', async () => {
    const h = await lockedOnCycling();
    h.fetch.route(WORKOUT_CYC, apiResponse('workout-single-complete-cycling')).route(LIST_OWNER, apiResponse('workout-complete-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.poller.state, 'released');
    assert.equal(h.named('workoutEnded').length, 1);
    assert.equal(h.poller.triggerStates.get('t-workout'), true);
    await h.clock.advance(89_000);
    assert.equal(h.poller.triggerStates.get('t-workout'), true);
    assert.equal(h.poller.state, 'released');
    await h.clock.advance(1_000);
    assert.equal(h.poller.triggerStates.get('t-workout'), false);
    assert.equal(h.poller.state, 'scanning');
    assert.deepEqual(h.lines.info.slice(-2), ['Owner: workout ended', 'Workout: off']);
    assert.equal(h.fetch.count(WORKOUT_CYC), 1);
  });

  it('keeps the sensor on without a gap through stacked classes', async () => {
    const h = await lockedOnCycling();
    h.fetch.route(WORKOUT_CYC, apiResponse('workout-single-complete-cycling')).route(LIST_OWNER, apiResponse('workout-complete-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.poller.state, 'released');
    h.fetch.route(LIST_OWNER, listBody('w-cyc-0009', 'IN_PROGRESS')).route(/\/api\/workout\/w-cyc-0009$/, workoutBody('w-cyc-0009', 'IN_PROGRESS'));
    await h.clock.advance(10_000);
    assert.equal(h.poller.state, 'locked');
    assert.deepEqual(h.named('workoutStarted').map((event) => event.workout.id), ['w-cyc-0001', 'w-cyc-0009']);
    assert.deepEqual(h.named('triggerChanged').map((event) => event.on), [true]);
    h.fetch.route(/\/api\/workout\/w-cyc-0009$/, workoutBody('w-cyc-0009', 'COMPLETE')).route(LIST_OWNER, listBody('w-cyc-0009', 'COMPLETE'));
    await h.clock.advance(10_000);
    assert.equal(h.named('workoutEnded').length, 2);
    await h.clock.advance(90_000);
    assert.deepEqual(h.named('triggerChanged').map((event) => event.on), [true, false]);
    assert.equal(h.poller.state, 'scanning');
  });

  it('stays locked when the switch turns off and goes to standby after the hold', async () => {
    const h = await lockedOnCycling();
    h.poller.setSwitch(false);
    assert.equal(h.poller.state, 'locked');
    await h.clock.advance(0);
    assert.equal(h.fetch.count(WORKOUT_CYC), 1);
    await h.clock.advance(30_000);
    assert.equal(h.poller.state, 'locked');
    h.fetch.route(WORKOUT_CYC, apiResponse('workout-single-complete-cycling')).route(LIST_OWNER, apiResponse('workout-complete-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.poller.state, 'released');
    await h.clock.advance(90_000);
    assert.equal(h.poller.state, 'standby');
    assert.deepEqual(h.named('stateChanged').map((event) => event.state), ['scanning', 'locked', 'released', 'standby']);
  });

  it('turns off at once with holdAfterEnd 0 and leaves released immediately', async () => {
    const h = await lockedOnCycling({ config: { triggers: [workoutTrigger({ holdAfterEnd: 0 })] } });
    h.fetch.route(WORKOUT_CYC, apiResponse('workout-single-complete-cycling')).route(LIST_OWNER, apiResponse('workout-complete-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.poller.triggerStates.get('t-workout'), false);
    assert.equal(h.poller.state, 'scanning');
  });
});

describe('heart-rate zones', () => {
  async function lockedWithZones(config = {}) {
    const h = await harness({ accounts: [OWNER], config: { triggers: [workoutTrigger(), hrTrigger()], ...config } });
    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    return h;
  }

  it('polls the performance graph only while locked on an account with a zone trigger', async () => {
    const h = await lockedWithZones();
    h.fetch.route(GRAPH_CYC, graphBody(100, 0));
    h.poller.start();
    await h.clock.advance(0);
    assert.equal(h.fetch.count(GRAPH_CYC), 0);
    await h.clock.advance(10_000);
    assert.equal(h.fetch.count(GRAPH_CYC), 1);
    assert.equal(h.fetch.calls(GRAPH_CYC)[0].url.endsWith('?every_n=5'), true);
    assert.deepEqual(h.named('sampleReceived'), [{ event: 'sampleReceived', accountId: 'a1', workoutId: 'w-cyc-0001', bpm: 100, zone: 1, fresh: true }]);
  });

  it('turns on after the zone condition has held for holdTime and off after it has been false for holdTime', async () => {
    const h = await lockedWithZones();
    let offset = 0;
    let bpm = 100;
    h.fetch.route(GRAPH_CYC, () => {
      offset += 10;
      return graphBody(bpm, offset);
    });
    h.poller.start();
    await h.clock.advance(0);
    bpm = 150;
    await h.clock.advance(10_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), false);
    await h.clock.advance(19_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), false);
    await h.clock.advance(1_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), true);
    assert.equal(h.lines.info.at(-1), 'Zone 4 or higher: on');
    bpm = 120;
    await h.clock.advance(10_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), true);
    await h.clock.advance(19_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), true);
    await h.clock.advance(1_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), false);
    assert.equal(h.lines.info.at(-1), 'Zone 4 or higher: off');
    assert.match(h.lines.debug.find((line) => line.includes('heart rate 150')), /^Owner: heart rate 150 zone 4$/);
  });

  it('treats the condition as false when no new sample arrives within two polls', async () => {
    const h = await lockedWithZones();
    h.fetch.route(GRAPH_CYC, graphBody(150, 10));
    h.poller.start();
    await h.clock.advance(20_000);
    assert.deepEqual(h.named('sampleReceived').map((event) => event.fresh), [true, true]);
    assert.equal(h.poller.triggerStates.get('t-zone'), false);
    await h.clock.advance(10_000);
    // The hold elapsed at 30 s, just as the second poll without a new sample marked the condition false.
    assert.deepEqual(h.named('sampleReceived').map((event) => event.fresh), [true, true, false]);
    assert.equal(h.poller.triggerStates.get('t-zone'), true);
    await h.clock.advance(19_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), true);
    await h.clock.advance(1_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), false);
    assert.match(h.lines.debug.at(-1), /zone 4 \(stale\)$/);
  });

  it('turns the zone sensor off when the workout ends, whatever the hold', async () => {
    const h = await lockedWithZones();
    let offset = 0;
    h.fetch.route(GRAPH_CYC, () => {
      offset += 10;
      return graphBody(160, offset);
    });
    h.poller.start();
    await h.clock.advance(30_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), true);
    h.fetch.route(WORKOUT_CYC, apiResponse('workout-single-complete-cycling')).route(LIST_OWNER, apiResponse('workout-complete-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), false);
    assert.equal(h.poller.triggerStates.get('t-workout'), true);
    assert.deepEqual(h.lines.info.slice(-2), ['Owner: workout ended', 'Zone 4 or higher: off']);
  });

  it('logs once per workout and keeps the sensor off when the graph has no heart-rate metric', async () => {
    const h = await lockedWithZones();
    h.fetch.route(GRAPH_CYC, apiResponse('performance-graph-no-heart-rate'));
    h.poller.start();
    await h.clock.advance(40_000);
    assert.equal(h.poller.triggerStates.get('t-zone'), false);
    assert.equal(h.lines.info.filter((line) => line === 'Owner: no heart-rate data for this workout').length, 1);
    assert.equal(h.named('sampleReceived').at(-1).bpm, null);
  });

  it('falls back to the profile zones when the graph carries none', async () => {
    const h = await lockedWithZones();
    const stored = { hrZones: [], maxHr: 200 };
    h.poller.stop();
    const accounts = [{ ...OWNER, profile: stored }];
    const h2 = await harness({ accounts, config: { triggers: [workoutTrigger(), hrTrigger()] } });
    const body = apiFixture('performance-graph-heart-rate');
    delete body.metrics.find((metric) => metric.slug === 'heart_rate').zones;
    h2.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling'))
      .route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'))
      .route(GRAPH_CYC, jsonResponse(200, body));
    h2.poller.start();
    await h2.clock.advance(10_000);
    // 152 bpm on a 200 max is zone 3 (150 to 169), not zone 4 as the 168-max graph zones would say.
    assert.equal(h2.named('sampleReceived').at(-1).zone, 3);
    assert.equal(h.fetch.requests.length, 0);
  });
});

describe('failures', () => {
  it('refreshes once on 401 and retries with the new token', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, [jsonResponse(401, { error: 'unauthorized' }), apiResponse('workouts-empty')]);
    h.poller.start();
    await h.clock.advance(0);
    assert.equal(h.fetch.count(LIST_OWNER), 2);
    assert.deepEqual(h.refreshCalls, ['refresh-1']);
    assert.equal(h.fetch.calls(LIST_OWNER)[1].headers.authorization, 'Bearer access-2');
    assert.equal(readRecord(h.store, 'a1').refreshToken, 'refresh-2');
    assert.deepEqual(h.lines.warn, []);
    assert.equal(h.poller.state, 'standby');
  });

  it('marks the account reconnect_needed on invalid_grant, drops it, and raises the attention event', async () => {
    const h = await harness({
      refresh: async () => {
        throw new AuthError('refresh', 403, 'invalid_grant');
      },
    });
    h.fetch.route(LIST_OWNER, jsonResponse(401, {})).route(LIST_MEMBER, apiResponse('workouts-empty'));
    h.poller.start();
    await h.clock.advance(0);
    assert.deepEqual(h.named('accountStateChanged'), [
      { event: 'accountStateChanged', accountId: 'a1', displayName: 'Owner', state: 'reconnect_needed', stage: 'refresh', status: 403 },
    ]);
    assert.deepEqual(h.lines.info, ['Owner: sign-in expired, reconnect needed (stage refresh, HTTP 403)']);
    assert.equal(readRecord(h.store, 'a1').state, 'reconnect_needed');
    assert.equal(readRecord(h.store, 'a1').refreshToken, undefined);
    assert.deepEqual(h.poller.activeAccountIds, ['a2']);
    await h.clock.advance(10 * 60_000);
    assert.equal(h.fetch.count(LIST_OWNER), 1);
    assert.ok(h.fetch.count(LIST_MEMBER) > 1);
  });

  it('calls reconnect once after invalid_grant and resumes polling when it returns an account', async () => {
    const reconnectCalls = [];
    const h = await harness({
      accounts: [OWNER],
      refresh: async () => {
        throw new AuthError('refresh', 403, 'invalid_grant');
      },
      reconnect: async (accountId) => {
        reconnectCalls.push(accountId);
        await h.store.save('a1', {
          ...(await h.store.load('a1')),
          state: 'connected',
          accessToken: 'access-new',
          accessTokenExpiresAt: h.clock.now() + 48 * HOUR,
          refreshToken: 'refresh-new',
        });
        return OWNER;
      },
    });
    h.fetch.route(LIST_OWNER, [jsonResponse(401, {}), apiResponse('workouts-empty')]);
    h.poller.start();
    await h.clock.advance(0);
    assert.deepEqual(reconnectCalls, ['a1']);
    assert.deepEqual(h.named('accountStateChanged').map((event) => event.state), ['reconnect_needed', 'connected']);
    assert.deepEqual(h.poller.activeAccountIds, ['a1']);
    await h.clock.advance(120_000);
    assert.equal(h.fetch.calls(LIST_OWNER).at(-1).headers.authorization, 'Bearer access-new');
    assert.deepEqual(reconnectCalls, ['a1']);
  });

  it('leaves the account dropped when reconnect returns nothing, without retrying', async () => {
    const reconnectCalls = [];
    const h = await harness({
      accounts: [OWNER],
      refresh: async () => {
        throw new AuthError('refresh', 403, 'invalid_grant');
      },
      reconnect: async (accountId) => {
        reconnectCalls.push(accountId);
        return undefined;
      },
    });
    h.fetch.route(LIST_OWNER, jsonResponse(401, {}));
    h.poller.start();
    await h.clock.advance(10 * 60_000);
    assert.deepEqual(reconnectCalls, ['a1']);
    assert.deepEqual(h.named('accountStateChanged').map((event) => event.state), ['reconnect_needed']);
    assert.deepEqual(h.poller.activeAccountIds, []);
    assert.equal(h.fetch.count(LIST_OWNER), 1);
  });

  it('ends a locked workout when the locked account loses its sign-in', async () => {
    const h = await harness({
      accounts: [OWNER],
      refresh: async () => {
        throw new AuthError('refresh', 403, 'invalid_grant');
      },
    });
    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling'))
      .route(WORKOUT_CYC, [apiResponse('workout-single-in-progress-cycling'), jsonResponse(401, {})]);
    h.poller.start();
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    await h.clock.advance(20_000);
    assert.equal(h.named('workoutEnded').length, 1);
    assert.equal(h.poller.state, 'standby');
    await h.clock.advance(90_000);
    assert.equal(h.poller.triggerStates.get('t-workout'), false);
    assert.deepEqual(h.poller.activeAccountIds, []);
  });

  it('keeps the last state and backs off after three consecutive failures, then recovers', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, jsonResponse(503, {}));
    h.poller.start();
    h.poller.setSwitch(true);
    await h.clock.advance(0);
    assert.equal(h.fetch.count(LIST_OWNER), 1);
    await h.clock.advance(10_000);
    await h.clock.advance(10_000);
    assert.equal(h.fetch.count(LIST_OWNER), 3);
    assert.deepEqual(h.lines.warn, ['Owner: 3 consecutive poll failures (HTTP 503), backing off to 20s']);
    await h.clock.advance(10_000);
    assert.equal(h.fetch.count(LIST_OWNER), 3);
    await h.clock.advance(10_000);
    assert.equal(h.fetch.count(LIST_OWNER), 4);
    await h.clock.advance(40_000);
    assert.equal(h.fetch.count(LIST_OWNER), 5);
    await h.clock.advance(60_000);
    assert.equal(h.fetch.count(LIST_OWNER), 6);
    await h.clock.advance(60_000);
    assert.equal(h.fetch.count(LIST_OWNER), 7);
    h.fetch.route(LIST_OWNER, apiResponse('workouts-empty'));
    await h.clock.advance(60_000);
    assert.equal(h.fetch.count(LIST_OWNER), 8);
    await h.clock.advance(10_000);
    assert.equal(h.fetch.count(LIST_OWNER), 9);
    assert.equal(h.poller.state, 'scanning');
    assert.deepEqual(h.named('accountStateChanged'), []);
  });

  it('treats a network error as transient and never logs at info', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, [new Error('ECONNRESET'), apiResponse('workouts-empty')]);
    h.poller.start();
    await h.clock.advance(120_000);
    assert.equal(h.fetch.count(LIST_OWNER), 2);
    assert.deepEqual(h.lines.info, []);
    assert.equal(h.lines.debug.filter((line) => line.includes('poll failed (network)')).length, 1);
  });

  it('computes backoff from the third failure, doubling up to 60 s or the base interval', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((failures) => backoffInterval(10, failures)), [10, 10, 10, 20, 40, 60, 60]);
    assert.deepEqual([2, 3, 4].map((failures) => backoffInterval(120, failures)), [120, 120, 120]);
    assert.deepEqual([3, 4].map((failures) => backoffInterval(40, failures)), [60, 60]);
  });
});

describe('fast polling switch auto-off', () => {
  const MINUTE = 60_000;

  it('turns the switch off after fastSwitchAutoOffMinutes with no workout, logs it, and raises the event', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, apiResponse('workouts-empty'));
    h.poller.start();
    h.poller.setSwitch(true);
    assert.equal(h.poller.autoOffAt, h.clock.now() + 120 * MINUTE);
    await h.clock.advance(120 * MINUTE - 1);
    assert.equal(h.poller.switchOn, true);
    await h.clock.advance(1);
    assert.equal(h.poller.switchOn, false);
    assert.equal(h.poller.state, 'standby');
    assert.equal(h.poller.autoOffAt, undefined);
    assert.deepEqual(h.named('switchAutoOff'), [{ event: 'switchAutoOff', minutes: 120 }]);
    assert.deepEqual(h.named('switchChanged').map((event) => [event.on, event.reason]), [[true, 'user'], [false, 'auto']]);
    assert.equal(h.lines.info.at(-1), 'Fast polling switch turned off automatically after 120 minutes');
    // Back in standby: the immediate cycle ran, then the standby interval applies.
    const scans = h.fetch.count(LIST_OWNER);
    await h.clock.advance(119_000);
    assert.equal(h.fetch.count(LIST_OWNER), scans);
    await h.clock.advance(1_000);
    assert.equal(h.fetch.count(LIST_OWNER), scans + 1);
  });

  it('anchors the timer to the later of switch-on and the last workout end', async () => {
    const h = await harness({ accounts: [OWNER], config: { advanced: { fastSwitchAutoOffMinutes: 30 } } });
    h.fetch.route(LIST_OWNER, apiResponse('workouts-empty'));
    h.poller.start();
    h.poller.setSwitch(true);
    const switchOnAt = h.clock.now();
    await h.clock.advance(10 * MINUTE);
    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.poller.state, 'locked');
    await h.clock.advance(15 * MINUTE);
    h.fetch.route(WORKOUT_CYC, apiResponse('workout-single-complete-cycling')).route(LIST_OWNER, apiResponse('workout-complete-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.named('workoutEnded').length, 1);
    const endedAt = h.clock.now();
    assert.equal(h.poller.autoOffAt, endedAt + 30 * MINUTE);
    await h.clock.advance(switchOnAt + 30 * MINUTE - h.clock.now());
    assert.equal(h.poller.switchOn, true, 'the original 30 minutes from switch-on must not turn it off');
    await h.clock.advance(endedAt + 30 * MINUTE - h.clock.now() - 1);
    assert.equal(h.poller.switchOn, true);
    await h.clock.advance(1);
    assert.equal(h.poller.switchOn, false);
    assert.equal(h.poller.state, 'standby');
  });

  it('counts from switch-on when the last workout ended earlier', async () => {
    const h = await harness({ accounts: [OWNER], config: { advanced: { fastSwitchAutoOffMinutes: 30 } } });
    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    h.poller.start();
    await h.clock.advance(0);
    h.fetch.route(WORKOUT_CYC, apiResponse('workout-single-complete-cycling')).route(LIST_OWNER, apiResponse('workout-complete-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.named('workoutEnded').length, 1);
    await h.clock.advance(10 * MINUTE);
    h.poller.setSwitch(true);
    assert.equal(h.poller.autoOffAt, h.clock.now() + 30 * MINUTE);
  });

  it('keeps following a locked workout when the timer fires, then goes to standby after the end', async () => {
    const h = await harness({ accounts: [OWNER], config: { advanced: { fastSwitchAutoOffMinutes: 1 } } });
    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    h.poller.start();
    h.poller.setSwitch(true);
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    await h.clock.advance(MINUTE);
    assert.equal(h.poller.switchOn, false);
    assert.equal(h.poller.state, 'locked');
    h.fetch.route(WORKOUT_CYC, apiResponse('workout-single-complete-cycling')).route(LIST_OWNER, apiResponse('workout-complete-cycling'));
    await h.clock.advance(10_000);
    await h.clock.advance(90_000);
    assert.equal(h.poller.state, 'standby');
  });

  it('cancels the timer when the switch is turned off by hand or the poller stops', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, apiResponse('workouts-empty'));
    h.poller.start();
    h.poller.setSwitch(true);
    h.poller.setSwitch(false);
    await h.clock.advance(121 * MINUTE);
    assert.deepEqual(h.named('switchAutoOff'), []);
    h.poller.setSwitch(true);
    h.poller.stop();
    assert.deepEqual(h.clock.pending(), []);
  });
});

describe('keep fast polling after a workout ends', () => {
  const MINUTE = 60_000;

  /** Locks on the cycling ride with the switch off, then ends it. Returns the harness with the end time. */
  async function ended(config = {}, switchOn = false) {
    const h = await harness({ accounts: [OWNER], config });
    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    h.poller.start();
    if (switchOn) {
      h.poller.setSwitch(true);
    }
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    assert.equal(h.poller.keepFastUntil, undefined);
    h.fetch.route(WORKOUT_CYC, apiResponse('workout-single-complete-cycling')).route(LIST_OWNER, apiResponse('workout-complete-cycling'));
    await h.clock.advance(10_000);
    assert.equal(h.named('workoutEnded').length, 1);
    h.endedAt = h.clock.now();
    return h;
  }

  it('keeps the fast interval for keepFastAfterEndMinutes after the end with the switch off, then goes back to standby polling', async () => {
    const h = await ended();
    assert.equal(h.poller.switchOn, false);
    assert.equal(h.poller.keepFastUntil, h.endedAt + 5 * MINUTE);
    await h.clock.advance(90_000);
    assert.equal(h.poller.state, 'standby', 'the hold ran out and the switch is off');
    const afterHold = h.fetch.count(LIST_OWNER);
    await h.clock.advance(MINUTE);
    const fastPolls = h.fetch.count(LIST_OWNER) - afterHold;
    assert.ok(fastPolls >= 5 && fastPolls <= 7, `polls at the fast interval while the window is open: ${fastPolls}`);
    await h.clock.advance(h.endedAt + 5 * MINUTE - h.clock.now());
    assert.equal(h.poller.keepFastUntil, undefined);
    const atClose = h.fetch.count(LIST_OWNER);
    await h.clock.advance(119_000);
    assert.equal(h.fetch.count(LIST_OWNER), atClose, 'the standby interval applies once the window closes');
    await h.clock.advance(1_000);
    assert.equal(h.fetch.count(LIST_OWNER), atClose + 1);
    assert.equal(h.poller.state, 'standby');
    assert.deepEqual(h.named('stateChanged').map((event) => event.state), ['locked', 'released', 'standby']);
  });

  it('catches a second workout within one fast interval during the window, and the window restarts from its end', async () => {
    const h = await ended();
    await h.clock.advance(2 * MINUTE);
    assert.equal(h.poller.state, 'standby');
    h.fetch.route(LIST_OWNER, listBody('w-cyc-0009', 'IN_PROGRESS')).route(/\/api\/workout\/w-cyc-0009$/, workoutBody('w-cyc-0009', 'IN_PROGRESS'));
    await h.clock.advance(10_000);
    assert.equal(h.poller.state, 'locked');
    assert.deepEqual(h.named('workoutStarted').map((event) => event.workout.id), ['w-cyc-0001', 'w-cyc-0009']);
    await h.clock.advance(4 * MINUTE);
    assert.equal(h.poller.state, 'locked', 'the first window closing does not touch a locked workout');
    h.fetch.route(/\/api\/workout\/w-cyc-0009$/, workoutBody('w-cyc-0009', 'COMPLETE')).route(LIST_OWNER, listBody('w-cyc-0009', 'COMPLETE'));
    await h.clock.advance(10_000);
    assert.equal(h.named('workoutEnded').length, 2);
    assert.equal(h.poller.keepFastUntil, h.clock.now() + 5 * MINUTE);
  });

  it('polls at the standby interval at once with keepFastAfterEndMinutes 0', async () => {
    const h = await ended({ advanced: { keepFastAfterEndMinutes: 0 } });
    assert.equal(h.poller.keepFastUntil, undefined);
    await h.clock.advance(90_000);
    assert.equal(h.poller.state, 'standby');
    const afterHold = h.fetch.count(LIST_OWNER);
    await h.clock.advance(119_000);
    assert.equal(h.fetch.count(LIST_OWNER), afterHold);
    await h.clock.advance(1_000);
    assert.equal(h.fetch.count(LIST_OWNER), afterHold + 1);
  });

  it('changes nothing while the switch is on, and a switch turned off during the window keeps the fast interval until it closes', async () => {
    const h = await ended({}, true);
    await h.clock.advance(90_000);
    assert.equal(h.poller.state, 'scanning');
    await h.clock.advance(h.endedAt + 5 * MINUTE - h.clock.now());
    assert.equal(h.poller.keepFastUntil, undefined);
    const atClose = h.fetch.count(LIST_OWNER);
    await h.clock.advance(MINUTE);
    assert.ok(h.fetch.count(LIST_OWNER) - atClose >= 5, 'still scanning at the fast interval');

    const off = await ended({ advanced: { keepFastAfterEndMinutes: 10 } }, true);
    await off.clock.advance(90_000);
    off.poller.setSwitch(false);
    assert.equal(off.poller.state, 'standby');
    await off.clock.advance(0);
    const afterOff = off.fetch.count(LIST_OWNER);
    await off.clock.advance(MINUTE);
    assert.ok(off.fetch.count(LIST_OWNER) - afterOff >= 5, 'the fast interval survives the switch turning off while the window is open');
    await off.clock.advance(off.endedAt + 10 * MINUTE - off.clock.now());
    const closed = off.fetch.count(LIST_OWNER);
    await off.clock.advance(119_000);
    assert.equal(off.fetch.count(LIST_OWNER), closed);
  });

  it('never polls after the window closes when standby is 0, and stop cancels the window timer', async () => {
    // With standby 0 the ride is found with the switch on; the switch goes off as soon as the ride ends.
    const h = await ended({ polling: { standbyInterval: 0 } }, true);
    h.poller.setSwitch(false);
    await h.clock.advance(90_000);
    assert.equal(h.poller.state, 'standby');
    const afterHold = h.fetch.count(LIST_OWNER);
    await h.clock.advance(MINUTE);
    assert.ok(h.fetch.count(LIST_OWNER) > afterHold, 'fast polling runs during the window even with standby 0');
    await h.clock.advance(h.endedAt + 5 * MINUTE - h.clock.now());
    const closed = h.fetch.count(LIST_OWNER);
    await h.clock.advance(HOUR);
    assert.equal(h.fetch.count(LIST_OWNER), closed);
    const again = await ended();
    again.poller.stop();
    assert.deepEqual(again.clock.pending(), []);
  });
});

describe('daily check-in', () => {
  function expectedCheckIn(now, time = '03:00') {
    const [hours, minutes] = time.split(':').map(Number);
    const next = new Date(now);
    next.setHours(hours, minutes, 0, 0);
    if (next.getTime() <= now) {
      next.setDate(next.getDate() + 1);
      next.setHours(hours, minutes, 0, 0);
    }
    return next.getTime();
  }

  it('computes the next local occurrence strictly after now', () => {
    const now = Date.UTC(2026, 8, 11, 12, 0, 0);
    assert.equal(nextLocalTime(now, '03:00'), expectedCheckIn(now, '03:00'));
    assert.ok(nextLocalTime(now, '03:00') > now);
    assert.ok(nextLocalTime(now, '03:00') - now <= 24 * HOUR);
    const at = nextLocalTime(now, '23:30');
    assert.equal(nextLocalTime(at, '23:30') - at, 24 * HOUR);
    assert.equal(nextLocalTime(now, 'nonsense'), expectedCheckIn(now, '03:00'));
  });

  it('runs at dailyCheckIn even with standby 0, refreshing tokens and updating zones, household, and devices', async () => {
    const h = await harness({ config: { polling: { standbyInterval: 0 }, triggers: [workoutTrigger({ device: 'bike' })] } });
    h.fetch.route('/api/me', [apiResponse('me-owner'), apiResponse('me-member')]).route('/subscriptions', apiResponse('subscriptions'));
    h.poller.start();
    const due = expectedCheckIn(h.clock.now());
    await h.clock.advance(due - h.clock.now() - 1);
    assert.equal(h.fetch.requests.length, 0);
    await h.clock.advance(1);
    assert.deepEqual(h.fetch.requests.map((request) => request.url.replace('https://api.onepeloton.com', '')), [
      '/api/me',
      '/api/user/u-owner-0001/subscriptions',
      '/api/me',
      '/api/user/u-member-0003/subscriptions',
    ]);
    assert.deepEqual(h.refreshCalls, ['refresh-1', 'refresh-1']);
    assert.equal(h.fetch.calls('/api/me')[0].headers.authorization, 'Bearer access-2');
    assert.deepEqual(h.lines.info, ['Daily check-in complete for 2 accounts']);
    assert.deepEqual(h.named('checkInComplete'), [{ event: 'checkInComplete', count: 2 }]);

    const owner = readRecord(h.store, 'a1');
    assert.equal(owner.isOwner, true);
    assert.equal(owner.maxHr, 168);
    assert.equal(owner.hrZones.length, 5);
    assert.deepEqual(owner.hrZones[3], { zone: 4, min: 143, max: 159 });
    assert.deepEqual(owner.devices, [
      { id: 'dev-bike-0001', name: 'Bike+', group: 'bike' },
      { id: 'dev-tread-0001', name: 'Tread', group: 'tread' },
      { id: 'dev-guide-0001', name: null, group: 'guide' },
    ]);
    assert.equal(owner.householdFetchedAt, h.clock.now());
    assert.equal(owner.username, 'owner_rider');
    assert.equal(owner.displayName, 'Owner');
    assert.equal(owner.imageUrl, 'https://cdn.example.invalid/avatars/u-owner-0001.jpg');
    assert.equal(owner.lastCheckedAt, h.clock.now());
    assert.equal(owner.refreshToken, 'refresh-2');
    const member = readRecord(h.store, 'a2');
    assert.equal(member.isOwner, false);
    assert.equal(member.devices, undefined);
    assert.equal(member.maxHr, 190);
    assert.deepEqual(member.hrZones, []);
    const household = await h.store.loadAll();
    assert.deepEqual([...household.keys()].sort(), ['a1', 'a2', 'u-member-0002']);
    assert.deepEqual(household.get('u-member-0002'), {
      userId: 'u-member-0002',
      username: 'member_runner',
      displayName: 'Member Example',
      imageUrl: 'https://cdn.example.invalid/avatars/default.png',
      isProfileImageDefault: false,
      state: 'not_connected',
    });

    // The next check-in is a day later, and polling resumes on the switch with the bike trigger matching by platform.
    assert.equal(h.clock.pending().at(-1).at, due + 24 * HOUR);
    h.poller.setSwitch(true);
    h.fetch.route(LIST_OWNER, apiResponse('workout-in-progress-cycling')).route(LIST_MEMBER, apiResponse('workouts-empty'))
      .route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    assert.equal(h.poller.triggerStates.get('t-workout'), true);
  });

  it('skips an account whose check-in fails and drops one whose refresh returns invalid_grant', async () => {
    const h = await harness({
      config: { polling: { standbyInterval: 0 } },
      refresh: async (token) => {
        if (token === 'refresh-1') {
          return { accessToken: 'access-2', refreshToken: 'refresh-2', expiresAt: Date.now() + 48 * HOUR };
        }
        throw new AuthError('refresh', 403, 'invalid_grant');
      },
      records: { a2: { refreshToken: 'refresh-dead' } },
    });
    h.fetch.route('/api/me', jsonResponse(503, {}));
    h.poller.start();
    await h.poller.checkInNow();
    assert.deepEqual(h.lines.info, [
      'Lifter: sign-in expired, reconnect needed (stage refresh, HTTP 403)',
      'Daily check-in complete for 0 accounts',
    ]);
    assert.deepEqual(h.poller.activeAccountIds, ['a1']);
    assert.equal(readRecord(h.store, 'a1').state, 'connected');
    assert.equal(readRecord(h.store, 'a2').state, 'reconnect_needed');
    assert.equal(h.lines.debug.filter((line) => line === 'Owner: daily check-in failed (HTTP 503)').length, 1);
  });

  it('brings a stale household profile up to date and re-stores the owner devices at check-in', async () => {
    const h = await harness({ config: { polling: { standbyInterval: 0 } }, accounts: [OWNER] });
    await h.store.save('u-member-0002', {
      userId: 'u-member-0002', username: 'member_runner', displayName: 'member_runner', imageUrl: 'https://cdn.example.invalid/avatars/old.png',
      isProfileImageDefault: false, state: 'not_connected',
    });
    h.fetch.route('/api/me', apiResponse('me-owner')).route('/subscriptions', apiResponse('subscriptions'));
    h.poller.start();
    await h.poller.checkInNow();
    const profile = await h.store.load('u-member-0002');
    assert.equal(profile.displayName, 'Member Example');
    assert.equal(profile.imageUrl, 'https://cdn.example.invalid/avatars/default.png');
    assert.equal(profile.isProfileImageDefault, false);
    assert.equal(profile.state, 'not_connected');
    assert.deepEqual(readRecord(h.store, 'a1').devices, [
      { id: 'dev-bike-0001', name: 'Bike+', group: 'bike' },
      { id: 'dev-tread-0001', name: 'Tread', group: 'tread' },
      { id: 'dev-guide-0001', name: null, group: 'guide' },
    ]);
    assert.equal(readRecord(h.store, 'a1').householdFetchedAt, h.clock.now());
    assert.equal(readRecord(h.store, 'a1').lastCheckedAt, h.clock.now());
  });

  it('uses the profile zones learned at check-in for later heart-rate samples', async () => {
    const h = await harness({ accounts: [MEMBER], config: { triggers: [workoutTrigger(), hrTrigger({ who: MEMBER.userId })] } });
    h.fetch.route('/api/me', apiResponse('me-member')).route('/subscriptions', apiResponse('subscriptions'));
    h.poller.start();
    await h.poller.checkInNow();
    const body = apiFixture('performance-graph-heart-rate');
    delete body.metrics.find((metric) => metric.slug === 'heart_rate').zones;
    h.fetch.route(LIST_MEMBER, apiResponse('workout-in-progress-cycling'))
      .route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'))
      .route(GRAPH_CYC, jsonResponse(200, body));
    await h.clock.advance(120_000);
    await h.clock.advance(10_000);
    // 152 bpm on the member's 190 max: zone 4 starts at 161, so this is zone 3.
    assert.equal(h.named('sampleReceived').at(-1).zone, 3);
  });
});

describe('last checked', () => {
  it('persists lastCheckedAt on every successful poll of the account, list and locked alike, and leaves it on a failure', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, [
      apiResponse('workouts-empty'), apiResponse('workouts-empty'), jsonResponse(503, {}), apiResponse('workout-in-progress-cycling'),
    ]).route(WORKOUT_CYC, apiResponse('workout-single-in-progress-cycling'));
    assert.equal(readRecord(h.store, 'a1').lastCheckedAt, undefined);
    h.poller.start();
    await h.clock.advance(0);
    const first = h.clock.now();
    assert.equal(readRecord(h.store, 'a1').lastCheckedAt, first);
    await h.clock.advance(120_000);
    assert.equal(readRecord(h.store, 'a1').lastCheckedAt, first + 120_000);
    await h.clock.advance(120_000);
    assert.equal(h.fetch.count(LIST_OWNER), 3);
    assert.equal(readRecord(h.store, 'a1').lastCheckedAt, first + 120_000, 'a failed poll leaves the last successful time');
    await h.clock.advance(120_000);
    assert.equal(h.poller.state, 'locked');
    assert.equal(readRecord(h.store, 'a1').lastCheckedAt, first + 360_000);
    await h.clock.advance(10_000);
    assert.equal(h.fetch.count(WORKOUT_CYC), 1);
    assert.equal(readRecord(h.store, 'a1').lastCheckedAt, first + 370_000, 'the locked poll through getWorkout counts too');
    const record = readRecord(h.store, 'a1');
    assert.equal(record.refreshToken, 'refresh-1', 'the write keeps the rest of the record');
    assert.equal(record.state, 'connected');
    assert.deepEqual(h.lines.warn, []);
  });
});

describe('devices seen', () => {
  const seen = (h, id) => readRecord(h.store, id).devicesSeen;
  const newDeviceLines = (h) => h.lines.info.filter((line) => line.startsWith('New Peloton device seen'));

  it('records every device_type and platform pair once on the owner record, imports included, and logs nothing for known codes', async () => {
    const h = await harness({ records: { a1: { isOwner: true } } });
    h.fetch.route(LIST_OWNER, apiResponse('workout-complete-cycling')).route(LIST_MEMBER, apiResponse('workout-in-progress-strength'))
      .route(WORKOUT_STR, workoutBody('w-str-0002', 'IN_PROGRESS'));
    h.poller.start();
    await h.clock.advance(0);
    assert.deepEqual(seen(h, 'a1'), [{ deviceType: 'home_bike_plus', platform: 'home_bike', discipline: 'cycling' }]);
    await h.clock.advance(60_000);
    assert.equal(h.poller.state, 'locked');
    assert.deepEqual(seen(h, 'a1'), [
      { deviceType: 'home_bike_plus', platform: 'home_bike', discipline: 'cycling' },
      { deviceType: 'iPhone', platform: 'iOS_app', discipline: 'strength' },
    ], 'the member workout lands on the owner record');
    assert.equal(seen(h, 'a2'), undefined);
    await h.clock.advance(30_000);
    assert.equal(seen(h, 'a1').length, 2, 'the locked polls of the same workout add nothing');
    const record = readRecord(h.store, 'a1');
    assert.equal(JSON.stringify(record).includes('w-str-0002'), false, 'no workout id');
    assert.equal(JSON.stringify(record).includes('Strength Workout'), false, 'no title');
    assert.deepEqual(newDeviceLines(h), [], 'every code here has a display name');

    // An Apple Health import is recorded too, though detection ignores it.
    h.fetch.route(WORKOUT_STR, workoutBody('w-str-0002', 'COMPLETE')).route(LIST_MEMBER, listBody('w-str-0002', 'COMPLETE'));
    await h.clock.advance(100_000);
    h.fetch.route(LIST_OWNER, apiResponse('workout-3p-fit-feed-running'));
    await h.clock.advance(240_000);
    assert.deepEqual(seen(h, 'a1').at(-1), { deviceType: 'apple_health', platform: 'iOS_app', discipline: 'running' });
    assert.equal(seen(h, 'a1').length, 3);
    assert.deepEqual(newDeviceLines(h), []);
  });

  it('logs one info line the first time an unknown code appears, on the polled account when no owner is known, and never again', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, listBody('w-row-0001', 'COMPLETE', { fitness_discipline: 'caesar', device_type: 'row_v1', platform: 'home_row' }));
    h.poller.start();
    await h.clock.advance(0);
    assert.deepEqual(newDeviceLines(h), [
      'New Peloton device seen: device_type=row_v1, platform=home_row. Open the settings page, Advanced, Devices seen, to report it.',
    ]);
    assert.deepEqual(seen(h, 'a1'), [{ deviceType: 'row_v1', platform: 'home_row', discipline: 'caesar' }]);
    await h.clock.advance(600_000);
    assert.equal(newDeviceLines(h).length, 1);
    assert.equal(seen(h, 'a1').length, 1);
    assert.equal(readRecord(h.store, 'a1').refreshToken, 'refresh-1', 'the write keeps the rest of the record');
    h.poller.stop();

    // After a restart the pair is read back from the store, so it is not reported a second time.
    const again = await harness({ accounts: [OWNER], records: { a1: { devicesSeen: seen(h, 'a1') } } });
    again.fetch.route(LIST_OWNER, listBody('w-row-0002', 'COMPLETE', { fitness_discipline: 'caesar', device_type: 'row_v1', platform: 'home_row' }));
    again.poller.start();
    await again.clock.advance(120_000);
    assert.deepEqual(newDeviceLines(again), []);
    assert.equal(seen(again, 'a1').length, 1);
  });
});

describe('open workout limit', () => {
  const MINUTE = 60_000;
  const START = 1_789_000_000_000;
  /** The cycling workout, started at the fake clock's start, as the list and the single call return it. */
  const times = (extra = {}) => ({ start_time: START / 1000, created_at: START / 1000 - 10, ...extra });
  const single = (status, extra = {}) => jsonResponse(200, { ...apiFixture('workout-single-in-progress-cycling'), status, ...times(extra) });

  it('treats a class still IN_PROGRESS 20 minutes after its length as ended, like a normal end, at the limit itself and without a request', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, listBody('w-cyc-0001', 'IN_PROGRESS', times())).route(WORKOUT_CYC, single('IN_PROGRESS'));
    h.poller.start();
    h.poller.setSwitch(true);
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    // The 30 minute class has a 50 minute limit; at the deadline itself the workout is still open.
    await h.clock.advance(50 * MINUTE);
    assert.equal(h.poller.state, 'locked');
    const fetchesBefore = h.fetch.count(WORKOUT_CYC);
    // The limit has its own timer: it does not wait for the next tick, ten seconds away.
    await h.clock.advance(1);
    const endedAt = h.clock.now();
    assert.equal(h.fetch.count(WORKOUT_CYC), fetchesBefore, 'the end makes no request');
    assert.equal(h.poller.state, 'released');
    assert.deepEqual(h.named('workoutEnded').map((event) => [event.accountId, event.workoutId]), [['a1', 'w-cyc-0001']]);
    assert.ok(h.lines.info.includes('Owner: workout still open after 50 minutes, treated as ended'));
    assert.equal(h.lines.info.includes('Owner: workout ended'), false, 'one line for the end, not two');
    assert.equal(h.poller.triggerStates.get('t-workout'), true, 'the hold runs as after any end');
    assert.equal(h.poller.keepFastUntil, endedAt + 5 * MINUTE, 'the keep-fast window starts');
    assert.equal(h.poller.autoOffAt, endedAt + 120 * MINUTE, 'the auto-off timer is re-armed');
    await h.clock.advance(90_000);
    assert.equal(h.poller.triggerStates.get('t-workout'), false);
    assert.equal(h.poller.state, 'scanning');

    // The list still shows the same IN_PROGRESS id: it is the last seen active id, so no new lock.
    await h.clock.advance(10 * MINUTE);
    assert.equal(h.named('workoutStarted').length, 1);
    assert.equal(h.poller.state, 'scanning');
    // Peloton marking it COMPLETE later changes nothing.
    h.fetch.route(LIST_OWNER, listBody('w-cyc-0001', 'COMPLETE', times()));
    await h.clock.advance(MINUTE);
    assert.equal(h.named('workoutEnded').length, 1);
    assert.equal(h.named('triggerChanged').length, 2);
  });

  it('ends a workout without a class length after advanced.openWorkoutLimitMinutes even while every fetch fails', async () => {
    const h = await harness({ accounts: [OWNER], config: { advanced: { openWorkoutLimitMinutes: 30 } } });
    h.fetch.route(LIST_OWNER, listBody('w-cyc-0001', 'IN_PROGRESS', times({ ride: null })))
      .route(WORKOUT_CYC, single('IN_PROGRESS', { ride: null }));
    h.poller.start();
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    h.fetch.route(WORKOUT_CYC, new TypeError('fetch failed'));
    await h.clock.advance(29 * MINUTE);
    assert.equal(h.poller.state, 'locked', 'an outage alone keeps the last known state');
    assert.equal(h.poller.triggerStates.get('t-workout'), true);
    await h.clock.advance(2 * MINUTE);
    assert.equal(h.poller.state === 'released' || h.poller.state === 'standby', true);
    assert.ok(h.lines.info.includes('Owner: workout still open after 30 minutes, treated as ended'));
    assert.equal(h.named('workoutEnded').length, 1);
    await h.clock.advance(90_000);
    assert.equal(h.poller.triggerStates.get('t-workout'), false, 'no sensor stays on through the outage');
  });

  it('never starts on an IN_PROGRESS workout already past its limit, at startup or later', async () => {
    const old = await harness({ accounts: [OWNER] });
    // A Just Ride left open four hours ago, past the 180 minute default.
    old.fetch.route(LIST_OWNER, listBody('w-cyc-0001', 'IN_PROGRESS', { start_time: START / 1000 - 4 * 3600, ride: null }));
    old.poller.start();
    await old.clock.advance(0);
    assert.equal(old.poller.state, 'standby');
    assert.deepEqual(old.named('workoutStarted'), []);
    assert.deepEqual(old.lines.info, []);
    assert.ok(old.lines.debug.includes('Owner: workout w-cyc-0001 has been open past its limit, not a start'));
    old.poller.stop();

    // A 30 minute class started 51 minutes ago is past its 50 minute limit; one started 49 minutes ago is not.
    const late = await harness({ accounts: [OWNER] });
    late.fetch.route(LIST_OWNER, listBody('w-cyc-0001', 'IN_PROGRESS', { start_time: START / 1000 - 51 * 60 }));
    late.poller.start();
    late.poller.setSwitch(true);
    await late.clock.advance(30_000);
    assert.deepEqual(late.named('workoutStarted'), []);
    late.fetch.route(LIST_OWNER, listBody('w-str-0002', 'IN_PROGRESS', { start_time: START / 1000 - 49 * 60 }))
      .route(WORKOUT_STR, workoutBody('w-str-0002', 'IN_PROGRESS'));
    await late.clock.advance(10_000);
    assert.equal(late.poller.state, 'locked');
    assert.deepEqual(late.named('workoutStarted').map((event) => event.workout.id), ['w-str-0002']);
  });

  it('never ends a workout with no start time on the limit', async () => {
    const h = await harness({ accounts: [OWNER], config: { advanced: { openWorkoutLimitMinutes: 30 } } });
    h.fetch.route(LIST_OWNER, listBody('w-cyc-0001', 'IN_PROGRESS', { start_time: null, created_at: null, ride: null }))
      .route(WORKOUT_CYC, jsonResponse(200, { ...apiFixture('workout-single-in-progress-cycling'), start_time: null, created_at: null, ride: null }));
    h.poller.start();
    await h.clock.advance(0);
    await h.clock.advance(12 * 60 * MINUTE);
    assert.equal(h.poller.state, 'locked');
    assert.deepEqual(h.named('workoutEnded'), []);
  });
});

describe('rate limits', () => {
  const MINUTE = 60_000;
  const limited = (retryAfter) => ({
    status: 429,
    headers: { 'content-type': 'application/json', ...(retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }) },
    body: '{"message":"Too many requests"}',
  });
  const cdnPage = { status: 403, headers: { 'content-type': 'text/plain' }, body: 'error code: 1015' };
  const pauseLines = (h) => h.lines.warn.filter((line) => line.startsWith('Peloton is rate limiting'));

  it('waits Retry-After clamped to the current interval and 30 minutes, else 2 minutes doubling up to 30', () => {
    assert.equal(rateLimitWait(300, 1, 10), 300);
    assert.equal(rateLimitWait(5, 1, 10), 10, 'never shorter than the interval');
    assert.equal(rateLimitWait(0, 4, 120), 120);
    assert.equal(rateLimitWait(7200, 1, 10), 1800, 'never longer than 30 minutes');
    assert.deepEqual([1, 2, 3, 4, 5, 6, 40].map((streak) => rateLimitWait(undefined, streak, 10)), [120, 240, 480, 960, 1800, 1800, 1800]);
    assert.equal(rateLimitWait(undefined, 1, 600), 600, 'a standby interval longer than 2 minutes is the floor');
    assert.equal(rateLimitWait(undefined, 1, 3600), 1800);
  });

  it('pauses polling for every account on a 429 for Retry-After, with one warn line, then resumes the staggered schedule', async () => {
    const h = await harness();
    h.fetch.route(LIST_OWNER, [limited(300), apiResponse('workouts-empty')]).route(LIST_MEMBER, apiResponse('workouts-empty'));
    h.poller.start();
    h.poller.setSwitch(true);
    await h.clock.advance(0);
    // The immediate cycle polled both accounts; the owner's answer was rate limited.
    assert.equal(h.poller.pausedUntil, h.clock.now() + 300_000);
    assert.deepEqual(pauseLines(h), ['Peloton is rate limiting this network (HTTP 429); pausing polling for every account for 300s']);
    const owner = h.fetch.count(LIST_OWNER);
    const member = h.fetch.count(LIST_MEMBER);
    await h.clock.advance(299_000);
    assert.equal(h.fetch.count(LIST_OWNER), owner, 'the owner waits');
    assert.equal(h.fetch.count(LIST_MEMBER), member, 'and so does everyone on the same IP address');
    await h.clock.advance(1_000);
    assert.equal(h.poller.pausedUntil, undefined);
    assert.equal(h.fetch.count(LIST_OWNER), owner + 1, 'the first account polls when the pause ends');
    await h.clock.advance(5_000);
    assert.equal(h.fetch.count(LIST_MEMBER), member + 1, 'the next one a stagger step later');
    await h.clock.advance(20_000);
    assert.equal(h.fetch.count(LIST_OWNER), owner + 3, 'back on the fast interval');
    assert.equal(pauseLines(h).length, 1);
    assert.deepEqual(h.lines.warn.filter((line) => line.includes('consecutive poll failures')), [], 'a rate limit is not a backoff failure');
  });

  it('logs one pause when several polls of one cycle are rate limited, and doubles the wait only once per pause', async () => {
    const h = await harness();
    h.fetch.route('/workouts', limited());
    h.poller.start();
    h.poller.setSwitch(true);
    await h.clock.advance(0);
    assert.deepEqual(pauseLines(h), ['Peloton is rate limiting this network (HTTP 429); pausing polling for every account for 120s']);
    await h.clock.advance(120_000);
    assert.equal(pauseLines(h).at(-1), 'Peloton is rate limiting this network (HTTP 429); pausing polling for every account for 240s');
    assert.equal(pauseLines(h).length, 2);
  });

  it('doubles the wait without Retry-After on each consecutive rate limited poll up to 30 minutes and resets on the next success', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, limited());
    h.poller.start();
    await h.clock.advance(0);
    const waits = () => pauseLines(h).map((line) => Number(/for (\d+)s$/.exec(line)[1]));
    for (const wait of [120, 240, 480, 960, 1800]) {
      assert.equal(waits().at(-1), wait);
      await h.clock.advance(wait * 1000);
    }
    assert.deepEqual(waits(), [120, 240, 480, 960, 1800, 1800]);
    h.fetch.route(LIST_OWNER, [apiResponse('workouts-empty'), limited()]);
    await h.clock.advance(1800 * 1000);
    assert.equal(h.poller.pausedUntil, undefined, 'the success after the last pause resumed polling');
    await h.clock.advance(120_000);
    assert.equal(waits().at(-1), 120, 'and the next rate limit starts again from 2 minutes');
  });

  it('treats the CDN rate limit page as a rate limit and keeps other failures on the backoff', async () => {
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, cdnPage);
    h.poller.start();
    await h.clock.advance(0);
    assert.deepEqual(pauseLines(h), ['Peloton is rate limiting this network (HTTP 403); pausing polling for every account for 120s']);
    h.poller.stop();

    const outage = await harness({ accounts: [OWNER] });
    outage.fetch.route(LIST_OWNER, { status: 503, headers: {}, body: 'down' });
    outage.poller.start();
    await outage.clock.advance(10 * MINUTE);
    assert.deepEqual(pauseLines(outage), []);
    assert.equal(outage.poller.pausedUntil, undefined);
    assert.match(outage.lines.warn[0], /^Owner: 3 consecutive poll failures \(HTTP 503\), backing off to/);
  });

  it('pauses on a rate limited token refresh without dropping the account', async () => {
    let calls = 0;
    const h = await harness({
      accounts: [OWNER],
      records: { a1: { accessTokenExpiresAt: 1_789_000_000_000 + 60_000 } },
      refresh: async () => {
        calls += 1;
        if (calls === 1) {
          throw new AuthError('refresh', 429, undefined, { rateLimited: true, retryAfter: 600 });
        }
        return { accessToken: 'access-2', refreshToken: 'refresh-2', expiresAt: 1_789_000_000_000 + 48 * HOUR };
      },
    });
    h.fetch.route(LIST_OWNER, apiResponse('workouts-empty'));
    h.poller.start();
    await h.clock.advance(0);
    assert.deepEqual(pauseLines(h), ['Peloton is rate limiting this network (HTTP 429); pausing polling for every account for 600s']);
    assert.equal(h.fetch.count(LIST_OWNER), 0);
    assert.deepEqual(h.named('accountStateChanged'), []);
    assert.equal(readRecord(h.store, 'a1').refreshToken, 'refresh-1', 'the session is kept');
    await h.clock.advance(600_000);
    assert.equal(h.fetch.count(LIST_OWNER), 1);
    assert.equal(readRecord(h.store, 'a1').refreshToken, 'refresh-2');
  });

  it('lets the fast polling switch change state during a pause but polls only when the pause ends', async () => {
    const h = await harness();
    h.fetch.route(LIST_OWNER, [limited(600), apiResponse('workouts-empty')]).route(LIST_MEMBER, apiResponse('workouts-empty'));
    h.poller.start();
    await h.clock.advance(0);
    assert.notEqual(h.poller.pausedUntil, undefined);
    const before = h.fetch.requests.length;
    h.poller.setSwitch(true);
    assert.equal(h.poller.state, 'scanning');
    assert.equal(h.poller.switchOn, true);
    assert.ok(h.lines.info.includes('Fast polling switch on: scanning 2 accounts every 10s'));
    await h.clock.advance(0);
    assert.equal(h.fetch.requests.length, before, 'no immediate poll during the pause');
    await h.clock.advance(599_000);
    assert.equal(h.fetch.requests.length, before);
    await h.clock.advance(1_000);
    assert.equal(h.fetch.count(LIST_OWNER), 2, 'the switch takes effect when the pause ends');
    await h.clock.advance(5_000);
    assert.equal(h.fetch.count(LIST_MEMBER), 1, 'at the fast interval, staggered');
    await h.clock.advance(5_000);
    assert.equal(h.fetch.count(LIST_OWNER), 3);
  });

  it('ends a workout at its open limit during a pause', async () => {
    const START = 1_789_000_000_000;
    const h = await harness({ accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, listBody('w-cyc-0001', 'IN_PROGRESS', { start_time: START / 1000 }))
      .route(WORKOUT_CYC, [jsonResponse(200, { ...apiFixture('workout-single-in-progress-cycling'), start_time: START / 1000 }), limited(3600)]);
    h.poller.start();
    await h.clock.advance(0);
    assert.equal(h.poller.state, 'locked');
    await h.clock.advance(20_000);
    assert.match(pauseLines(h)[0], /for 1800s$/, 'Retry-After of an hour waits 30 minutes');
    // At 30 minutes 20 seconds the class is inside its 50 minute limit: the poll runs and is rate limited again.
    await h.clock.advance(30 * MINUTE);
    assert.equal(pauseLines(h).length, 2);
    assert.equal(h.poller.state, 'locked');
    const byId = h.fetch.count(WORKOUT_CYC);
    await h.clock.advance(22 * MINUTE);
    // The limit passed during the second pause: the end does not wait for it, and makes no request.
    assert.ok(h.poller.pausedUntil !== undefined);
    assert.equal(h.fetch.count(WORKOUT_CYC), byId);
    assert.ok(h.lines.info.includes('Owner: workout still open after 50 minutes, treated as ended'));
    assert.equal(h.poller.triggerStates.get('t-workout'), false, 'the hold ran through the pause');
  });

  it('skips the daily check-in during a pause, and a rate limited check-in pauses and stops there', async () => {
    const h = await harness();
    h.fetch.route('/workouts', limited(900)).route('/api/me', apiResponse('me-owner'));
    h.poller.start();
    await h.clock.advance(0);
    assert.notEqual(h.poller.pausedUntil, undefined);
    await h.poller.checkInNow();
    assert.equal(h.fetch.count('/api/me'), 0);
    assert.deepEqual(h.named('checkInComplete'), []);
    assert.ok(h.lines.debug.includes('Daily check-in skipped while polling is paused for a rate limit'));
    h.poller.stop();

    const c = await harness();
    c.fetch.route('/api/me', limited(60)).route('/workouts', apiResponse('workouts-empty'));
    await c.poller.checkInNow();
    assert.equal(c.fetch.count('/api/me'), 1, 'the member is not asked after the owner was rate limited');
    assert.deepEqual(pauseLines(c), ['Peloton is rate limiting this network (HTTP 429); pausing polling for every account for 120s']);
    assert.deepEqual(c.named('checkInComplete').map((event) => event.count), [0]);
  });
});

describe('stop', () => {
  it('cancels every timer', async () => {
    const h = await harness();
    h.fetch.route('/workouts', apiResponse('workouts-empty'));
    h.poller.start();
    await h.clock.advance(0);
    h.poller.stop();
    assert.deepEqual(h.clock.pending(), []);
    await h.clock.advance(HOUR);
    assert.equal(h.fetch.requests.length, 1);
  });
});

describe('requests that never answer', () => {
  it('ends a workout at its limit while the poll for it is still waiting, and ignores the late answer', async () => {
    const START = 1_789_000_000_000;
    const h = await harness({ accounts: [OWNER] });
    let answer;
    h.clock.idle = async () => undefined;
    h.fetch.route(LIST_OWNER, listBody('w-cyc-0001', 'IN_PROGRESS', { start_time: START / 1000 }))
      .route(WORKOUT_CYC, () => new Promise((resolve) => {
        answer = resolve;
      }));
    h.poller.start();
    await h.clock.advance(0);
    while (h.poller.state !== 'locked') {
      await h.clock.settle();
    }
    while (!h.clock.pending().some((timer) => timer.ms <= 10_000)) {
      await h.clock.settle();
    }
    await h.clock.advance(10_000);
    while (answer === undefined) {
      await h.clock.settle();
    }
    await h.clock.advance(50 * 60_000);
    assert.equal(h.named('workoutEnded').length, 1);
    answer(jsonResponse(200, { ...apiFixture('workout-single-complete-cycling'), start_time: START / 1000 }));
    await h.poller.whenIdle();
    assert.equal(h.named('workoutEnded').length, 1, 'the answer does not end it a second time');
    h.poller.stop();
    assert.deepEqual(h.clock.pending(), []);
  });
});

describe('whether a trigger is known', () => {
  const triggers = [
    workoutTrigger(),
    workoutTrigger({ id: 't-owner', name: 'Owner', who: OWNER.userId }),
    workoutTrigger({ id: 't-member', name: 'Lifter', who: MEMBER.userId }),
  ];
  const known = (h) => triggers.map((trigger) => h.poller.isTriggerKnown(trigger.id));

  it('is not known before the first answer, and follows the accounts the trigger watches', async () => {
    const h = await harness({ config: { triggers } });
    h.fetch.route(LIST_OWNER, apiResponse('workouts-empty')).route(LIST_MEMBER, apiResponse('workouts-empty'));
    h.poller.start();
    assert.deepEqual(known(h), [false, false, false]);
    await h.clock.advance(0);
    assert.deepEqual(known(h), [true, true, false], 'the second account has its turn half an interval later');
    await h.clock.advance(60_000);
    assert.deepEqual(known(h), [true, true, true]);
    assert.equal(h.poller.isTriggerKnown('no-such-trigger'), false);
    h.poller.stop();
  });

  it('is not known from the third failure in a row until the next answer', async () => {
    const h = await harness({ config: { triggers, polling: { standbyInterval: 60 } }, accounts: [OWNER] });
    const down = jsonResponse(503, {});
    h.fetch.route(LIST_OWNER, [apiResponse('workouts-empty'), down, down, down, apiResponse('workouts-empty')]);
    h.poller.start();
    await h.clock.advance(0);
    await h.clock.advance(120_000);
    assert.equal(h.poller.isTriggerKnown('t-owner'), true, 'two failures');
    await h.clock.advance(60_000);
    assert.equal(h.poller.isTriggerKnown('t-owner'), false, 'three');
    await h.clock.advance(120_000);
    assert.equal(h.poller.isTriggerKnown('t-owner'), true);
    h.poller.stop();
  });

  it('stays known through an outage while the trigger is on', async () => {
    const h = await harness({ config: { triggers }, accounts: [OWNER] });
    h.fetch.route(LIST_OWNER, listBody('w-cyc-0001', 'IN_PROGRESS')).route(WORKOUT_CYC, jsonResponse(503, {}));
    h.poller.start();
    await h.clock.advance(0);
    await h.clock.advance(120_000);
    assert.equal(h.poller.triggerStates.get('t-owner'), true);
    assert.equal(h.poller.isTriggerKnown('t-owner'), true);
    h.poller.stop();
  });

  it('is not known once the only account it watches is signed out', async () => {
    const h = await harness({
      config: { triggers },
      refresh: async () => {
        throw new AuthError('refresh', 403, 'invalid_grant');
      },
    });
    h.fetch.route(LIST_OWNER, [apiResponse('workouts-empty'), jsonResponse(401, {})]).route(LIST_MEMBER, apiResponse('workouts-empty'));
    h.poller.start();
    await h.clock.advance(0);
    await h.clock.advance(180_000);
    assert.deepEqual(h.poller.activeAccountIds, ['a2']);
    assert.deepEqual(known(h), [true, false, true], 'anyone still has an account that answers');
    h.poller.stop();
  });

  it('reads off, not unknown, while a standby interval of 0 keeps polling off', async () => {
    const h = await harness({ config: { triggers, polling: { standbyInterval: 0 } } });
    h.poller.start();
    await h.clock.advance(0);
    assert.deepEqual(known(h), [true, true, true]);
    h.poller.stop();
    const none = await harness({ config: { triggers, polling: { standbyInterval: 0 } }, accounts: [] });
    none.poller.start();
    assert.deepEqual(known(none), [false, false, false], 'no account at all');
    none.poller.stop();
  });
});

describe('Fast polling switch without accounts', () => {
  const LINE = 'Fast polling switch turned back off: no Peloton account is connected. Connect one on the settings page';

  it('turns back off at once and says why', async () => {
    const h = await harness({ accounts: [] });
    h.poller.start();
    h.poller.setSwitch(true);
    assert.equal(h.poller.switchOn, false);
    assert.deepEqual(h.named('switchChanged').map((event) => event.on), [false]);
    assert.deepEqual(h.lines.info, [LINE]);
  });

  it('stays on while startup sign-ins are running and turns off when none of them connects', async () => {
    const h = await harness({ accounts: [] });
    h.poller.expectAccounts(true);
    h.poller.start();
    h.poller.setSwitch(true);
    assert.equal(h.poller.switchOn, true);
    h.poller.expectAccounts(false);
    assert.equal(h.poller.switchOn, false);
    assert.equal(h.lines.info.at(-1), LINE);
  });
});

describe('timers', () => {
  it('never hands Node a delay it cannot take, which would fire at once', () => {
    const delays = [];
    const real = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => {
      delays.push(ms);
      return real(() => undefined, 0);
    };
    try {
      const config = parseConfig({ triggers: [] });
      config.polling.standbyInterval = 9_999_999;
      const log = { info: () => undefined, warn: () => undefined, debug: () => undefined };
      const poller = new Poller({ config, accounts: [OWNER, MEMBER], api: {}, store: {}, log });
      poller.start();
      poller.stop();
    } finally {
      globalThis.setTimeout = real;
    }
    assert.equal(Math.max(...delays), MAX_TIMER_MS);
  });
});
