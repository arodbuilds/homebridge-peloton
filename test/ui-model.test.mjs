import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';

import { FIELD_LABELS, STAGE_MESSAGES, stageMessage } from '../homebridge-ui/public/copy.js';
import {
  ACTIVITIES, activityId, backupBlock, blockWithoutPasswords, configProblems, defaultTriggerName, deviceLabel, deviceReport, devicesText, duplicateTrigger,
  exportConfig, findForbiddenKey, isFreshConfig, mergeConnectedAccount, newId, newTrigger, readConfig, removeAccountEntry, unknownActivities,
  validate,
} from '../homebridge-ui/public/model.js';
import { required } from '../homebridge-ui/public/shell-copy.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('account write-back', () => {
  it('keeps a stored password out of the form and writes it back unchanged when none was entered', () => {
    const config = readConfig({ accounts: [{ id: 'a1', email: 'owner@example.com', password: 'stored', displayName: 'Alex' }] });
    assert.equal(config.accounts[0].storedPassword, 'stored');
    assert.equal(config.accounts[0].newPassword, undefined);
    assert.deepEqual(exportConfig(config).accounts, [{ id: 'a1', email: 'owner@example.com', displayName: 'Alex', password: 'stored' }]);
  });

  it('writes the password entered on this page instead of the stored one, and none for a browser sign-in', () => {
    const config = readConfig({ accounts: [{ id: 'a1', email: 'owner@example.com', password: 'stored' }] });
    mergeConnectedAccount(config, 'a1', { id: 'a1', userId: 'u-owner-0001', displayName: 'Owner Example' }, { email: 'owner@example.com', password: 'typed' });
    assert.deepEqual(exportConfig(config).accounts, [
      { id: 'a1', email: 'owner@example.com', displayName: 'Owner Example', userId: 'u-owner-0001', password: 'typed' },
    ]);
    mergeConnectedAccount(config, 'a2', { id: 'a2', userId: 'u-member-0002', displayName: 'Member Example', username: 'member_runner' }, {});
    assert.deepEqual(exportConfig(config).accounts[1], { id: 'a2', email: '', displayName: 'Member Example', userId: 'u-member-0002' });
  });

  it('fills userId and display name from the store on save when config lacks them, and never overrides a configured name', () => {
    const config = readConfig({
      accounts: [{ id: 'a1', email: 'owner@example.com', password: 'stored' }, { id: 'a2', email: 'm@example.com', displayName: 'Sam' }],
    });
    const summaries = [
      { id: 'a1', userId: 'u-owner-0001', displayName: 'Owner Example' },
      { id: 'a2', userId: 'u-member-0003', displayName: 'Lifter Example' },
    ];
    assert.deepEqual(exportConfig(config, summaries).accounts, [
      { id: 'a1', email: 'owner@example.com', displayName: 'Owner Example', userId: 'u-owner-0001', password: 'stored' },
      { id: 'a2', email: 'm@example.com', displayName: 'Sam', userId: 'u-member-0003' },
    ]);
    assert.deepEqual(exportConfig(config).accounts[1], { id: 'a2', email: 'm@example.com', displayName: 'Sam' });
  });

  it('drops the config entry on remove', () => {
    const config = readConfig({ accounts: [{ id: 'a1', email: 'a@example.com' }, { id: 'a2', email: 'b@example.com' }] });
    assert.equal(removeAccountEntry(config, 'a1'), true);
    assert.equal(removeAccountEntry(config, 'nobody'), false);
    assert.deepEqual(config.accounts.map((account) => account.id), ['a2']);
  });

  it('generates ids for entries that have none or duplicate another', () => {
    const config = readConfig({ accounts: [{ email: 'a@example.com' }], triggers: [{ id: 't1', type: 'workout' }, { id: 't1', type: 'workout' }] });
    assert.match(config.accounts[0].id, UUID);
    assert.equal(config.triggers[0].id, 't1');
    assert.match(config.triggers[1].id, UUID);
    assert.match(newTrigger('workout').id, UUID);
  });
});

describe('ids', () => {
  it('uses crypto.randomUUID when the context has it', () => {
    const fake = {
      randomUUID: () => 'from-random-uuid',
      getRandomValues: () => {
        throw new Error('not used when randomUUID exists');
      },
    };
    assert.equal(newId(fake), 'from-random-uuid');
    assert.match(newId(), UUID, 'the global crypto object is the default');
  });

  it('builds a version 4 UUID from getRandomValues when randomUUID is missing, as over plain http', () => {
    const fake = { getRandomValues: (bytes) => webcrypto.getRandomValues(bytes) };
    const first = newId(fake);
    assert.match(first, UUID);
    assert.notEqual(newId(fake), first);
    // Sixteen random bytes with the version and variant bits forced.
    assert.equal(newId({ getRandomValues: (bytes) => bytes.fill(0) }), '00000000-0000-4000-8000-000000000000');
    assert.equal(newId({ getRandomValues: (bytes) => bytes.fill(0xff) }), 'ffffffff-ffff-4fff-bfff-ffffffffffff');
  });
});

describe('triggers', () => {
  it('starts a new card with the defaults and the Name prefilled, and preselects the first connected member for a zone trigger', () => {
    const workout = newTrigger('workout');
    assert.deepEqual(workout, {
      id: workout.id, type: 'workout', name: 'Workout', accessory: 'occupancy', who: 'anyone', activities: [...ACTIVITIES], device: 'any', holdAfterEnd: 90,
    });
    const zone = newTrigger('hrZone', 'u-owner-0001');
    assert.deepEqual(zone, {
      id: zone.id, type: 'hrZone', name: 'Zone 4 or higher', accessory: 'occupancy', who: 'u-owner-0001', zone: 4, holdTime: 20, nameFollowsZone: true,
    });
    assert.equal(newTrigger('hrZone').who, '');
    assert.equal(defaultTriggerName('hrZone', 2), 'Zone 2 or higher');
    assert.equal(defaultTriggerName('workout'), 'Workout');
  });

  it('never writes the page-side nameFollowsZone flag to config.json', () => {
    const config = readConfig({});
    config.triggers.push(newTrigger('hrZone', 'u-owner-0001'));
    assert.equal('nameFollowsZone' in exportConfig(config).triggers[0], false);
  });

  it('duplicates a zone trigger with a name of its own that no longer follows the zone', () => {
    const copy = duplicateTrigger(newTrigger('hrZone', 'u-owner-0001'), ['Zone 4 or higher'], ' copy');
    assert.equal(copy.name, 'Zone 4 or higher copy');
    assert.equal('nameFollowsZone' in copy, false);
  });

  it('reads unset or empty activities as every activity selected, writes an all-selected set as an empty list, and a subset as given', () => {
    const config = readConfig({
      triggers: [
        { id: 't1', type: 'workout', name: 'Workout' },
        { id: 't2', type: 'workout', name: 'Rides', activities: ['cycling'], device: 'bike' },
        { id: 't3', type: 'workout', name: 'Empty list', activities: [] },
      ],
    });
    assert.deepEqual(config.triggers[0].activities, [...ACTIVITIES]);
    assert.deepEqual(config.triggers[2].activities, [...ACTIVITIES]);
    const exported = exportConfig(config).triggers;
    assert.deepEqual(exported[0], {
      id: 't1', type: 'workout', name: 'Workout', accessory: 'occupancy', who: 'anyone', activities: [], device: 'any', holdAfterEnd: 90,
    });
    assert.deepEqual(exported[1].activities, ['cycling']);
    assert.equal(exported[1].device, 'bike');
    assert.deepEqual(exported[2].activities, []);
    // Deselecting one chip writes the other eleven, so the plugin restricts the trigger.
    config.triggers[0].activities = ACTIVITIES.filter((activity) => activity !== 'cycling');
    assert.equal(exportConfig(config).triggers[0].activities.length, 11);
  });

  it('reads the Peloton slugs caesar, circuit, and caesar_bootcamp as the plugin ids, so saving the page keeps the restriction', () => {
    const config = readConfig({
      triggers: [
        { id: 't1', type: 'workout', name: 'Rows', activities: ['caesar'] },
        { id: 't2', type: 'workout', name: 'Bootcamps', activities: ['circuit', 'caesar_bootcamp', 'tread_bootcamp'] },
        { id: 't3', type: 'workout', name: 'Legacy', activities: ['rowing', 'tread_bootcamp', 'row_bootcamp'] },
      ],
    });
    const exported = exportConfig(config).triggers;
    assert.deepEqual(exported[0].activities, ['rowing']);
    assert.deepEqual(exported[1].activities, ['tread_bootcamp', 'row_bootcamp']);
    assert.deepEqual(exported[2].activities, ['rowing', 'tread_bootcamp', 'row_bootcamp']);
    assert.equal(activityId('toString'), undefined);
    assert.equal(activityId(3), undefined);
  });

  it('duplicates with a new id and a copy name that dodges existing names', () => {
    const trigger = readConfig({ triggers: [{ id: 't1', type: 'workout', name: 'Workout', activities: ['cycling'] }] }).triggers[0];
    const copy = duplicateTrigger(trigger, ['Workout', 'Workout copy'], ' copy');
    assert.notEqual(copy.id, 't1');
    assert.equal(copy.name, 'Workout copy 2');
    assert.deepEqual(copy.activities, ['cycling']);
    assert.notEqual(copy.activities, trigger.activities);
  });
});

describe('validation', () => {
  function issuesFor(raw) {
    return validate(readConfig(raw)).map((issue) => `${issue.label}: ${issue.message}`);
  }

  it('finds the design README cases', () => {
    // An empty required field names itself from the label table (shell rule W4): "Name is required."
    assert.deepEqual(issuesFor({ triggers: [{ id: 't1', type: 'workout', name: '' }] }), ['New trigger: Name is required.']);
    assert.deepEqual(issuesFor({ triggers: [{ id: 't1', type: 'workout', name: 'Ride' }, { id: 't2', type: 'workout', name: 'ride ' }] }), [
      'Ride: Another trigger already uses this name.',
      'ride: Another trigger already uses this name.',
    ]);
    assert.deepEqual(issuesFor({ triggers: [{ id: 't1', type: 'hrZone', name: 'Zone 4' }] }), [
      'Zone 4: Choose the member whose heart rate this sensor follows.',
    ]);
    assert.deepEqual(issuesFor({ polling: { fastInterval: 4 } }), ['Polling: Fast polling cannot go below 5 seconds.']);
    assert.deepEqual(issuesFor({ polling: { standbyInterval: 29 } }), ['Polling: Use 0 to stop polling, or a number of seconds from 30 to 86400.']);
    assert.deepEqual(issuesFor({ polling: { standbyInterval: 0 } }), []);
    assert.deepEqual(issuesFor({ polling: { fastSwitch: false, standbyInterval: 0 } }), [
      'Polling: With no fast polling switch and standby at 0 the plugin would never poll. Turn one of them back on.',
    ]);
    assert.deepEqual(issuesFor({ name: ' ' }), ['Settings: Name is required.']);
    assert.deepEqual(issuesFor({ advanced: { fastSwitchAutoOffMinutes: 0 } }), ['Settings: Enter a number of minutes from 1 to 1440.']);
    assert.deepEqual(issuesFor({ advanced: { keepFastAfterEndMinutes: -1 } }), ['Settings: Enter a number of minutes from 0 to 1440.']);
    assert.deepEqual(issuesFor({ advanced: { keepFastAfterEndMinutes: 0 } }), []);
    assert.equal(exportConfig(readConfig({})).advanced.keepFastAfterEndMinutes, 5);
    assert.equal(exportConfig(readConfig({ advanced: { keepFastAfterEndMinutes: 15 } })).advanced.keepFastAfterEndMinutes, 15);
  });

  it('checks the open workout limit from 30 to 720 minutes and writes 180 by default', () => {
    assert.deepEqual(issuesFor({ advanced: { openWorkoutLimitMinutes: 29 } }), ['Settings: Enter a number of minutes from 30 to 720.']);
    assert.deepEqual(issuesFor({ advanced: { openWorkoutLimitMinutes: 721 } }), ['Settings: Enter a number of minutes from 30 to 720.']);
    assert.deepEqual(issuesFor({ advanced: { openWorkoutLimitMinutes: 30 } }), []);
    assert.deepEqual(issuesFor({ advanced: { openWorkoutLimitMinutes: 720 } }), []);
    assert.equal(exportConfig(readConfig({})).advanced.openWorkoutLimitMinutes, 180);
    assert.equal(exportConfig(readConfig({ advanced: { openWorkoutLimitMinutes: 240 } })).advanced.openWorkoutLimitMinutes, 240);
    assert.deepEqual(issuesFor({}), []);
  });

  it('builds every "is required." message from the label table', () => {
    assert.equal(required(FIELD_LABELS.name), 'Name is required.');
    assert.equal(required(FIELD_LABELS.autoOff), 'Fast polling switch turns off after (minutes) is required.');
    assert.deepEqual(issuesFor({ name: '', triggers: [{ id: 't1', type: 'workout', name: ' ' }] }), [
      'New trigger: Name is required.',
      'Settings: Name is required.',
    ]);
  });

  it('knows a fresh install from a configured one', () => {
    assert.equal(isFreshConfig(readConfig({})), true);
    assert.equal(isFreshConfig(readConfig({ polling: { standbyInterval: 60 } })), false);
    assert.equal(isFreshConfig(readConfig({ triggers: [{ id: 't1', type: 'workout', name: 'Workout' }] })), false);
  });
});

describe('restore from backup', () => {
  it('strips passwords from a block without touching it, and finds a key that could reach a prototype', () => {
    const block = { platform: 'Peloton', accounts: [{ id: 'a1', email: 'a@example.com', password: 'x' }, { id: 'a2', email: 'b@example.com' }] };
    assert.deepEqual(blockWithoutPasswords(block).accounts, [{ id: 'a1', email: 'a@example.com' }, { id: 'a2', email: 'b@example.com' }]);
    assert.equal(block.accounts[0].password, 'x');
    assert.equal(findForbiddenKey({ a: [{ b: { __proto__: null, constructor: 1 } }] }), 'constructor');
    assert.equal(findForbiddenKey(JSON.parse('{"triggers":[{"__proto__":{}}]}')), '__proto__');
    assert.equal(findForbiddenKey({ platform: 'Peloton', accounts: [] }), undefined);
  });

  it('finds the platform block on its own, in a config.json, or in a draft', () => {
    const block = { platform: 'Peloton', name: 'Peloton' };
    assert.deepEqual(backupBlock(block), block);
    assert.deepEqual(backupBlock({ platforms: [{ platform: 'config' }, block] }), block);
    assert.deepEqual(backupBlock({ savedAt: 1, config: block }), block);
    assert.equal(backupBlock({ platform: 'NotifySwitch' }), undefined);
    assert.equal(backupBlock([block]), undefined);
  });
});

describe('copy', () => {
  it('maps every SPEC section 10 stage to the design README message and falls back for API failures', () => {
    assert.equal(stageMessage('credentials'), 'Peloton did not accept that email and password.');
    assert.equal(stageMessage('authorize'), 'Peloton sign-in did not complete. You can connect using your browser instead.');
    assert.equal(stageMessage('callback'), STAGE_MESSAGES.authorize);
    assert.equal(stageMessage('exchange'), STAGE_MESSAGES.authorize);
    assert.equal(stageMessage('verification_required'), 'This account has extra verification turned on. Use Sign in with browser.');
    assert.equal(stageMessage('malformed_callback'), STAGE_MESSAGES.malformed_callback);
    assert.equal(STAGE_MESSAGES.malformed_callback,
      'That does not look like the Peloton callback address. It should start with members.onepeloton.com/callback.');
    assert.equal(stageMessage('state_mismatch'), 'This link was from an earlier attempt. Click Open Peloton sign-in again and use the new one.');
    assert.equal(stageMessage('expired_code'), 'The sign-in link expired. Click Open Peloton sign-in and try again.');
    assert.equal(stageMessage('api', 503), 'Peloton did not answer (HTTP 503). Try again in a moment.');
    assert.equal(stageMessage('api'), 'Peloton did not answer. Try again in a moment.');
  });

  it('uses no em dashes or double-dash punctuation anywhere on the page', () => {
    const dir = new URL('../homebridge-ui/public/', import.meta.url);
    for (const name of readdirSync(dir).filter((file) => /\.(js|css|html)$/.test(file))) {
      const text = readFileSync(new URL(name, dir), 'utf8');
      assert.equal(text.includes('—'), false, `${name} has an em dash`);
      assert.equal(/\s--\s/.test(text), false, `${name} has a double dash`);
    }
  });
});

describe('devices line', () => {
  it('labels a device by name with the group after it, by the capitalised group without a name, and without a suffix when they match', () => {
    assert.equal(deviceLabel({ id: 'dev-bike-0001', name: 'Blue Door+', group: 'bike' }), 'Blue Door+ (bike)');
    assert.equal(deviceLabel({ id: 'dev-tread-0001', name: 'Tread', group: 'tread' }), 'Tread (tread)');
    assert.equal(deviceLabel({ id: 'dev-guide-0001', name: null, group: 'guide' }), 'Guide');
    assert.equal(deviceLabel({ id: 'dev-x', name: 'tread', group: 'tread' }), 'tread');
    assert.equal(deviceLabel({ id: 'dev-old', name: 'Bike+', group: '' }), 'Bike+', 'a record from an earlier build has no group');
    assert.equal(deviceLabel({ id: 'dev-old', name: 'Bike+' }), 'Bike+');
    assert.equal(devicesText([
      { id: 'dev-bike-0001', name: 'Blue Door+', group: 'bike' },
      { id: 'dev-tread-0001', name: 'Tread', group: 'tread' },
      { id: 'dev-guide-0001', name: null, group: 'guide' },
    ]), 'Blue Door+ (bike), Tread (tread), Guide');
  });
});

describe('device report', () => {
  it('is exactly the two codes, the discipline, and the plugin version, one per line', () => {
    assert.equal(
      deviceReport({ deviceType: 'row_v1', platform: 'home_row', discipline: 'caesar', disciplineName: 'Rowing', name: 'row_v1', known: false }, '1.0.5'),
      'Unknown Peloton device\ndevice_type: row_v1\nplatform: home_row\ndiscipline: caesar (Rowing)\nplugin: homebridge-peloton 1.0.5',
    );
  });

  it('carries the raw discipline alone when its readable name is the same, unknown, or missing', () => {
    const device = { deviceType: 'android', platform: 'android_app', name: 'android', known: false };
    const line = (extra) => deviceReport({ ...device, ...extra }, '1.0.5').split('\n')[3];
    assert.equal(line({ discipline: 'boxing', disciplineName: 'boxing' }), 'discipline: boxing');
    assert.equal(line({ discipline: 'cycling' }), 'discipline: cycling', 'an answer from an earlier server has no readable name');
    assert.equal(line({ discipline: '', disciplineName: '' }), 'discipline: ');
  });
});

describe('mistakes that used to pass', () => {
  const messages = (raw) => validate(readConfig(raw)).map((issue) => `${issue.label}: ${issue.message}`);

  it('refuses values above each maximum, the ones that would overflow a timer among them', () => {
    assert.deepEqual(messages({
      triggers: [{ id: 't1', type: 'workout', name: 'Ride', holdAfterEnd: 86401 }],
      polling: { fastInterval: 3601, standbyInterval: 2592000 },
      advanced: { fastSwitchAutoOffMinutes: 40000, keepFastAfterEndMinutes: 1441 },
    }), [
      'Ride: Enter a number of seconds from 0 to 86400.',
      'Polling: Enter a number of seconds from 5 to 3600.',
      'Polling: Use 0 to stop polling, or a number of seconds from 30 to 86400.',
      'Settings: Enter a number of minutes from 1 to 1440.',
      'Settings: Enter a number of minutes from 0 to 1440.',
    ]);
  });

  it('refuses a Workout trigger with no activity selected, since an empty list means all of them', () => {
    const config = readConfig({ triggers: [{ id: 't1', type: 'workout', name: 'Ride' }] });
    assert.deepEqual(validate(config), []);
    config.triggers[0].activities = [];
    assert.deepEqual(validate(config).map((issue) => [issue.path, issue.message]), [['triggers[0].activities', 'Choose at least one activity.']]);
  });

  it('keeps an activity it does not know as written, so a typing mistake never widens to all activities', () => {
    const config = readConfig({ triggers: [{ id: 't1', type: 'workout', name: 'Ride', activities: ['cyling', 'caesar'] }] });
    assert.deepEqual(unknownActivities(config.triggers[0]), ['cyling']);
    assert.deepEqual(exportConfig(config).triggers[0].activities, ['cyling', 'rowing']);
  });

  it('finds what in the saved block would cost an accessory on save', () => {
    const sound = { id: 't1', type: 'workout', name: 'Ride' };
    const accounts = [{ id: 'a1', email: 'a@example.com' }];
    assert.deepEqual(configProblems({ accounts, triggers: [sound] }), []);
    assert.deepEqual(configProblems({ name: 'Peloton' }), [], 'a block with nothing set up yet');
    assert.deepEqual(configProblems({ accounts, triggers: [] }), []);
    for (const id of [undefined, 't 1', 'a1']) {
      assert.deepEqual(configProblems({ accounts, triggers: [{ ...sound, id }] }), ['triggerId'], String(id));
    }
    assert.deepEqual(configProblems({ accounts, triggers: [sound, sound] }), ['triggerId']);
    assert.deepEqual(configProblems({ accounts }), ['triggers']);
    assert.deepEqual(configProblems({ triggers: { 0: sound } }), ['triggers']);
    assert.deepEqual(configProblems({ advanced: { attentionSensor: 'true' } }), ['attentionSensor']);
  });
});
