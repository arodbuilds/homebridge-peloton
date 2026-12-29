import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CONFIG_DEFAULTS, parseConfig } from '../dist/config.js';

function parse(raw, generateId) {
  const warnings = [];
  let counter = 0;
  const config = parseConfig(raw, {
    warn: (line) => warnings.push(line),
    generateId: generateId ?? (() => `generated-${++counter}`),
  });
  return { config, warnings };
}

describe('defaults', () => {
  it('fills every default from SPEC section 2 for an empty block', () => {
    const { config, warnings } = parse({ platform: 'Peloton' });
    assert.deepEqual(config, {
      name: 'Peloton',
      accounts: [],
      triggers: [],
      polling: {
        fastSwitch: true,
        fastSwitchName: 'Peloton fast polling',
        fastInterval: 10,
        standbyInterval: 120,
        calloutDismissed: false,
      },
      advanced: { fastSwitchAutoOffMinutes: 120, keepFastAfterEndMinutes: 5, openWorkoutLimitMinutes: 180, attentionSensor: false, dailyCheckIn: '03:00' },
      debug: false,
      problems: { triggers: 'missing', attentionSensor: false },
    });
    assert.deepEqual(warnings, []);
  });

  it('parses the SPEC section 6 example as written', () => {
    const { config, warnings } = parse({
      platform: 'Peloton',
      name: 'Peloton',
      accounts: [{ id: 'a1', email: 'owner@example.com', password: 'secret', userId: 'u-owner-0001', displayName: 'Alex' }],
      triggers: [
        {
          id: 't1', type: 'workout', name: 'Workout', accessory: 'occupancy', who: 'anyone',
          activities: ['cycling', 'running'], device: 'any', holdAfterEnd: 90,
        },
        { id: 't2', type: 'hrZone', name: 'Zone 4 or higher', accessory: 'occupancy', who: 'u-owner-0001', zone: 4, holdTime: 20 },
      ],
      polling: { fastSwitch: true, fastSwitchName: 'Peloton fast polling', fastInterval: 10, standbyInterval: 120, calloutDismissed: false },
      advanced: { fastSwitchAutoOffMinutes: 120, keepFastAfterEndMinutes: 5, openWorkoutLimitMinutes: 180, attentionSensor: false, dailyCheckIn: '03:00' },
      debug: false,
    });
    assert.deepEqual(warnings, []);
    assert.deepEqual(config.accounts, [{ id: 'a1', email: 'owner@example.com', password: 'secret', userId: 'u-owner-0001', displayName: 'Alex' }]);
    assert.deepEqual(config.triggers, [
      {
        id: 't1', type: 'workout', name: 'Workout', accessory: 'occupancy', who: 'anyone',
        activities: ['cycling', 'running'], device: 'any', holdAfterEnd: 90,
      },
      { id: 't2', type: 'hrZone', name: 'Zone 4 or higher', accessory: 'occupancy', who: 'u-owner-0001', zone: 4, holdTime: 20 },
    ]);
  });

  it('fills trigger defaults when only type and id are given', () => {
    const { config, warnings } = parse({ triggers: [{ id: 't1', type: 'workout' }, { id: 't2', type: 'hrZone', who: 'u-owner-0001' }] });
    assert.deepEqual(warnings, []);
    assert.deepEqual(config.triggers[0], {
      id: 't1', type: 'workout', name: CONFIG_DEFAULTS.workoutTriggerName, accessory: 'occupancy', who: 'anyone',
      activities: [], device: 'any', holdAfterEnd: 90,
    });
    assert.deepEqual(config.triggers[1], {
      id: 't2', type: 'hrZone', name: CONFIG_DEFAULTS.hrZoneTriggerName, accessory: 'occupancy', who: 'u-owner-0001', zone: 4, holdTime: 20,
    });
  });
});

describe('clamping and defaulting', () => {
  it('clamps fastInterval to the floor of 5 with one warn line', () => {
    const { config, warnings } = parse({ polling: { fastInterval: 2 } });
    assert.equal(config.polling.fastInterval, 5);
    assert.deepEqual(warnings, ['polling.fastInterval is below 5, using 5']);
  });

  it('allows standbyInterval 0 without a warning and clamps negatives to 0', () => {
    assert.equal(parse({ polling: { standbyInterval: 0 } }).config.polling.standbyInterval, 0);
    assert.deepEqual(parse({ polling: { standbyInterval: 0 } }).warnings, []);
    const negative = parse({ polling: { standbyInterval: -5 } });
    assert.equal(negative.config.polling.standbyInterval, 0);
    assert.deepEqual(negative.warnings, ['polling.standbyInterval is below 0, using 0']);
  });

  it('defaults non-numeric values with one warn line each and accepts numeric strings', () => {
    const { config, warnings } = parse({
      polling: { fastInterval: 'fast', standbyInterval: '30' },
      advanced: { fastSwitchAutoOffMinutes: null },
      triggers: [{ id: 't1', type: 'workout', holdAfterEnd: {} }, { id: 't2', type: 'hrZone', who: 'u1', zone: 9, holdTime: -1 }],
    });
    assert.equal(config.polling.fastInterval, 10);
    assert.equal(config.polling.standbyInterval, 30);
    assert.equal(config.advanced.fastSwitchAutoOffMinutes, 120);
    assert.equal(config.triggers[0].holdAfterEnd, 90);
    assert.equal(config.triggers[1].zone, 5);
    assert.equal(config.triggers[1].holdTime, 0);
    assert.deepEqual(warnings, [
      'triggers[0].holdAfterEnd is not a number, using 90',
      'triggers[1].zone is above 5, using 5',
      'triggers[1].holdTime is below 0, using 0',
      'polling.fastInterval is not a number, using 10',
      'advanced.fastSwitchAutoOffMinutes is not a number, using 120',
    ]);
  });

  it('accepts keepFastAfterEndMinutes 0, clamps a negative to 0, and defaults a non-number to 5', () => {
    assert.equal(parse({ advanced: { keepFastAfterEndMinutes: 0 } }).config.advanced.keepFastAfterEndMinutes, 0);
    assert.deepEqual(parse({ advanced: { keepFastAfterEndMinutes: 0 } }).warnings, []);
    assert.equal(parse({ advanced: { keepFastAfterEndMinutes: 15 } }).config.advanced.keepFastAfterEndMinutes, 15);
    const negative = parse({ advanced: { keepFastAfterEndMinutes: -3 } });
    assert.equal(negative.config.advanced.keepFastAfterEndMinutes, 0);
    assert.deepEqual(negative.warnings, ['advanced.keepFastAfterEndMinutes is below 0, using 0']);
    const text = parse({ advanced: { keepFastAfterEndMinutes: 'soon' } });
    assert.equal(text.config.advanced.keepFastAfterEndMinutes, 5);
    assert.deepEqual(text.warnings, ['advanced.keepFastAfterEndMinutes is not a number, using 5']);
  });

  it('accepts openWorkoutLimitMinutes from 30 to 720, clamps outside the range with one warn line, and defaults a non-number to 180', () => {
    assert.equal(CONFIG_DEFAULTS.openWorkoutLimitMinutes, 180);
    for (const minutes of [30, 90, 720]) {
      const parsed = parse({ advanced: { openWorkoutLimitMinutes: minutes } });
      assert.equal(parsed.config.advanced.openWorkoutLimitMinutes, minutes);
      assert.deepEqual(parsed.warnings, []);
    }
    assert.equal(parse({ advanced: { openWorkoutLimitMinutes: '240' } }).config.advanced.openWorkoutLimitMinutes, 240);
    const low = parse({ advanced: { openWorkoutLimitMinutes: 10 } });
    assert.equal(low.config.advanced.openWorkoutLimitMinutes, 30);
    assert.deepEqual(low.warnings, ['advanced.openWorkoutLimitMinutes is below 30, using 30']);
    const high = parse({ advanced: { openWorkoutLimitMinutes: 1440 } });
    assert.equal(high.config.advanced.openWorkoutLimitMinutes, 720);
    assert.deepEqual(high.warnings, ['advanced.openWorkoutLimitMinutes is above 720, using 720']);
    const text = parse({ advanced: { openWorkoutLimitMinutes: 'all day' } });
    assert.equal(text.config.advanced.openWorkoutLimitMinutes, 180);
    assert.deepEqual(text.warnings, ['advanced.openWorkoutLimitMinutes is not a number, using 180']);
  });

  it('defaults booleans, the check-in time, and unknown trigger type or accessory kind', () => {
    const { config, warnings } = parse({
      polling: { fastSwitch: 'yes' },
      advanced: { attentionSensor: 1, dailyCheckIn: '25:00' },
      debug: 'true',
      triggers: [{ id: 't1', type: 'motion', accessory: 'contact' }],
    });
    assert.equal(config.polling.fastSwitch, true);
    assert.equal(config.advanced.attentionSensor, false);
    assert.equal(config.advanced.dailyCheckIn, '03:00');
    assert.equal(config.debug, false);
    assert.equal(config.triggers[0].type, 'workout');
    assert.equal(config.triggers[0].accessory, 'occupancy');
    assert.deepEqual(warnings, [
      'triggers[0].type is not "workout" or "hrZone", using "workout"',
      'triggers[0].accessory is not "occupancy" or "switch", using "occupancy"',
      'polling.fastSwitch is not true or false, using true',
      'advanced.attentionSensor is not true or false, using false',
      'advanced.dailyCheckIn is not a time in HH:MM form, using 03:00',
      'debug is not true or false, using false',
    ]);
  });

  it('ignores lists that are not lists and activity entries that are not names', () => {
    const { config, warnings } = parse({
      accounts: 'none',
      triggers: [{ id: 't1', type: 'workout', activities: 'cycling' }, { id: 't2', type: 'workout', activities: ['cycling', 3, 'cycling'] }],
    });
    assert.deepEqual(config.accounts, []);
    assert.deepEqual(config.triggers[0].activities, []);
    assert.deepEqual(config.triggers[1].activities, ['cycling']);
    assert.deepEqual(warnings, [
      'accounts is not a list, ignoring it',
      'triggers[0].activities is not a list, matching all activities',
      'triggers[1].activities contains a value that is not a name, ignoring it',
    ]);
  });

  it('keeps the plugin activity ids as they are, the legacy rowing and bootcamp ids included, with no warn line', () => {
    const ids = [
      'cycling', 'running', 'walking', 'rowing', 'strength', 'yoga', 'stretching', 'meditation', 'cardio', 'bike_bootcamp', 'tread_bootcamp', 'row_bootcamp',
    ];
    const { config, warnings } = parse({ triggers: [{ id: 't1', type: 'workout', activities: ids }] });
    assert.deepEqual(config.triggers[0].activities, ids);
    assert.deepEqual(warnings, []);
  });

  it('normalises the Peloton slugs caesar, circuit, and caesar_bootcamp to the plugin ids with no warn line', () => {
    const { config, warnings } = parse({
      triggers: [
        { id: 't1', type: 'workout', activities: ['caesar'] },
        { id: 't2', type: 'workout', activities: ['circuit', 'caesar_bootcamp', 'cycling'] },
        { id: 't3', type: 'workout', activities: ['rowing', 'caesar', 'tread_bootcamp', 'circuit'] },
      ],
    });
    assert.deepEqual(config.triggers[0].activities, ['rowing']);
    assert.deepEqual(config.triggers[1].activities, ['tread_bootcamp', 'row_bootcamp', 'cycling']);
    assert.deepEqual(config.triggers[2].activities, ['rowing', 'tread_bootcamp'], 'a slug next to its own id is one entry');
    assert.deepEqual(warnings, []);
  });

  it('keeps an unknown activity as written with one warn line, so a restricted list never widens to all activities', () => {
    const { config, warnings } = parse({
      triggers: [{ id: 't1', type: 'workout', activities: ['boxing'] }, { id: 't2', type: 'workout', activities: ['cycling', 'boxing'] }],
    });
    assert.deepEqual(config.triggers[0].activities, ['boxing']);
    assert.deepEqual(config.triggers[1].activities, ['cycling', 'boxing']);
    assert.deepEqual(warnings, [
      'triggers[0].activities contains "boxing", which is not a known activity; it is matched as written',
      'triggers[1].activities contains "boxing", which is not a known activity; it is matched as written',
    ]);
  });

  it('accepts device any, bike, tread, guide, appletv, and app and defaults anything else to any with one warn line', () => {
    const { config, warnings } = parse({
      triggers: [
        { id: 't1', type: 'workout', device: 'bike' },
        { id: 't2', type: 'workout', device: 'tread' },
        { id: 't3', type: 'workout' },
        { id: 't4', type: 'workout', device: 'dev-bike-0001' },
        { id: 't5', type: 'workout', device: 'guide' },
        { id: 't6', type: 'workout', device: 'appletv' },
        { id: 't7', type: 'workout', device: 'app' },
        { id: 't8', type: 'workout', device: 'row' },
      ],
    });
    assert.deepEqual(config.triggers.map((trigger) => trigger.device), ['bike', 'tread', 'any', 'any', 'guide', 'appletv', 'app', 'any']);
    assert.deepEqual(warnings, [
      'triggers[3].device is not "any", "bike", "tread", "guide", "appletv", or "app", using "any"',
      'triggers[7].device is not "any", "bike", "tread", "guide", "appletv", or "app", using "any"',
    ]);
  });

  it('warns when a heart-rate zone trigger has no account', () => {
    const { config, warnings } = parse({ triggers: [{ id: 't1', type: 'hrZone' }] });
    assert.equal(config.triggers[0].who, 'anyone');
    assert.deepEqual(warnings, ['triggers[0].who must be an account for a heart-rate zone trigger; the sensor will stay off until one is chosen']);
  });

  it('never throws on garbage input', () => {
    for (const raw of [undefined, null, 42, 'text', [], { accounts: [null, 1], triggers: [[], 'x'], polling: 3, advanced: [] }]) {
      const { config } = parse(raw);
      assert.equal(config.polling.fastInterval, 10);
    }
  });
});

describe('ids', () => {
  it('generates an id for an account that has none and asks the user to save from the settings page', () => {
    const { config, warnings } = parse({ accounts: [{ email: 'a@example.com' }, { id: 'a1' }, { id: 'a1' }], triggers: [] });
    assert.deepEqual(config.accounts.map((account) => account.id), ['generated-1', 'a1', 'generated-2']);
    assert.equal(warnings[0], 'accounts[0] has no id; using a generated id for this run. Save the config from the settings page so the id persists');
    assert.match(warnings[1], /^accounts\[2\] duplicates another id/);
  });

  it('uses crypto.randomUUID when no generator is injected', () => {
    assert.match(parseConfig({ accounts: [{ email: 'a@example.com' }] }).accounts[0].id, /^[0-9a-f-]{36}$/);
  });

  it('never runs a trigger under a generated id: a missing, repeated or invalid id is one error line and a problem', () => {
    const errors = [];
    const sound = { id: 't1', type: 'workout' };
    const config = parseConfig({
      accounts: [{ id: 'a1' }],
      triggers: [sound, { type: 'workout' }, { id: 't1', type: 'workout' }, { id: 't 2', type: 'workout' }, { id: 'a1', type: 'workout' }, null],
    }, { error: (line) => errors.push(line) });
    assert.deepEqual(config.triggers.map((trigger) => trigger.id), ['t1']);
    assert.equal(config.problems.triggers, 'invalid');
    const tail = 'so this trigger is not running. Restore its id in config.json, or open the settings page and save to give it a new one';
    assert.deepEqual(errors, [
      `triggers[1] has no id, ${tail}`,
      `triggers[2] has the same id as another entry, ${tail}`,
      `triggers[3] has an id that is not valid, ${tail}`,
      `triggers[4] has the same id as another entry, ${tail}`,
      `triggers[5] has no id, ${tail}`,
    ]);
  });
});

describe('problems that keep accessories', () => {
  it('tells a missing triggers list from an unreadable one and from an empty one', () => {
    assert.equal(parseConfig({}).problems.triggers, 'missing');
    assert.equal(parseConfig({ trigers: [] }).problems.triggers, 'missing');
    assert.equal(parseConfig({ triggers: {} }).problems.triggers, 'invalid');
    assert.equal(parseConfig({ triggers: [] }).problems.triggers, undefined, 'an empty list is how triggers are removed');
  });

  it('reports an attention sensor setting that cannot be read', () => {
    assert.equal(parseConfig({ advanced: { attentionSensor: 'true' } }).problems.attentionSensor, true);
    assert.equal(parseConfig({ advanced: [] }).problems.attentionSensor, true);
    assert.equal(parseConfig({ advanced: { attentionSensor: false } }).problems.attentionSensor, false);
    assert.equal(parseConfig({}).problems.attentionSensor, false);
  });
});

describe('maximums', () => {
  it('lowers every interval and period to its maximum with one warn line, so no timer overflows', () => {
    const huge = 999_999_999;
    const { config, warnings } = parse({
      triggers: [{ id: 't1', type: 'workout', holdAfterEnd: huge }, { id: 't2', type: 'hrZone', who: 'u1', holdTime: huge }],
      polling: { fastInterval: huge, standbyInterval: 2_592_000 },
      advanced: { fastSwitchAutoOffMinutes: 40_000, keepFastAfterEndMinutes: huge },
    });
    assert.deepEqual([
      config.triggers[0].holdAfterEnd, config.triggers[1].holdTime, config.polling.fastInterval, config.polling.standbyInterval,
      config.advanced.fastSwitchAutoOffMinutes, config.advanced.keepFastAfterEndMinutes,
    ], [86_400, 3600, 3600, 86_400, 1440, 1440]);
    assert.equal(warnings.length, 6);
    assert.ok(warnings.includes('polling.standbyInterval is above 86400, using 86400'));
  });

  it('raises a standby interval between 0 and 30 to 30, as the settings page requires', () => {
    const { config, warnings } = parse({ polling: { standbyInterval: 1 } });
    assert.equal(config.polling.standbyInterval, 30);
    assert.deepEqual(warnings, ['polling.standbyInterval is between 0 and 30, using 30']);
  });
});
