/**
 * The page's view of the platform block (SPEC section 6): reading config.json into editable
 * objects, writing it back, new and duplicated triggers, validation (design/README.md, Validation),
 * and the checks the restore and the draft (draft.js) run on a block before it is read.
 */

import { FIELD_LABELS, POLLING, VALIDATION } from './copy.js';
import { required } from './shell-copy.js';

export const PLATFORM = 'Peloton';

/** A backup or draft over this size is never read or written (the shell's limit; a Peloton block is a few kilobytes). */
export const MAX_BACKUP_BYTES = 1024 * 1024;

export const DEFAULTS = {
  name: 'Peloton',
  fastSwitch: true,
  fastSwitchName: 'Peloton fast polling',
  fastInterval: 10,
  fastIntervalFloor: 5,
  fastIntervalMax: 3600,
  standbyInterval: 120,
  standbyFloor: 30,
  standbyMax: 86400,
  holdAfterEnd: 90,
  holdAfterEndMax: 86400,
  holdTime: 20,
  holdTimeMax: 3600,
  zone: 4,
  fastSwitchAutoOffMinutes: 120,
  fastSwitchAutoOffMinutesMax: 1440,
  keepFastAfterEndMinutes: 5,
  keepFastAfterEndMinutesMax: 1440,
  openWorkoutLimitMinutes: 180,
  openWorkoutLimitMinutesMin: 30,
  openWorkoutLimitMinutesMax: 720,
  attentionSensor: false,
  dailyCheckIn: '03:00',
  debug: false,
  triggerNames: { workout: 'Workout', hrZone: 'Zone 4 or higher' },
};

export const ACTIVITIES = [
  'cycling', 'running', 'walking', 'rowing', 'strength', 'yoga', 'stretching', 'meditation', 'cardio', 'bike_bootcamp', 'tread_bootcamp', 'row_bootcamp',
];

/**
 * The three Peloton slugs that differ from the plugin's activity id (src/activities.ts, SPEC section
 * 4.2). A config written by hand may carry the slug; the page reads it as the id, as the plugin does,
 * so opening and saving the page never drops it.
 */
export const ACTIVITY_SLUGS = { caesar: 'rowing', circuit: 'tread_bootcamp', caesar_bootcamp: 'row_bootcamp' };

/** The plugin's activity id for a config entry: the id itself, the id for a Peloton slug, else undefined. */
export function activityId(entry) {
  if (typeof entry !== 'string') {
    return undefined;
  }
  if (ACTIVITIES.includes(entry)) {
    return entry;
  }
  return Object.hasOwn(ACTIVITY_SLUGS, entry) ? ACTIVITY_SLUGS[entry] : undefined;
}

export const DEVICES = ['any', 'bike', 'tread', 'guide', 'appletv', 'app'];

/**
 * How one device from /status reads on the Devices line: its name with the group after it in
 * brackets ("Blue Door+ (bike)"), the capitalised group alone when the membership has not named it
 * ("Guide"), and no suffix when the group is empty or equals the name.
 */
export function deviceLabel(device) {
  const group = typeof device.group === 'string' ? device.group : '';
  if (typeof device.name !== 'string' || device.name.length === 0) {
    return group.charAt(0).toUpperCase() + group.slice(1);
  }
  return group.length > 0 && group !== device.name ? `${device.name} (${group})` : device.name;
}

/** The comma-separated device list for the Devices line. */
export function devicesText(devices) {
  return devices.map(deviceLabel).join(', ');
}

/**
 * The text Copy report puts on the clipboard for an Unknown row of the Devices seen block: the two
 * device codes, the workout type the pair was seen on, and the plugin version. Nothing else. The
 * discipline is the raw Peloton slug, since the report exists to identify codes exactly, with the
 * readable name the server sends after it in brackets when it differs ("caesar (Rowing)").
 */
export function deviceReport(device, version) {
  const name = typeof device.disciplineName === 'string' ? device.disciplineName : '';
  const discipline = name.length > 0 && name !== device.discipline ? `${device.discipline} (${name})` : device.discipline;
  return [
    'Unknown Peloton device',
    `device_type: ${device.deviceType}`,
    `platform: ${device.platform}`,
    `discipline: ${discipline}`,
    `plugin: homebridge-peloton ${version}`,
  ].join('\n');
}

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Ids for accounts and triggers are generated on creation and never shown. crypto.randomUUID exists
 * only in secure contexts, and the Homebridge UI is usually served over plain http, so when it is
 * missing a version 4 UUID is built from crypto.getRandomValues, which every context has.
 */
export function newId(cryptoImpl = globalThis.crypto) {
  if (typeof cryptoImpl.randomUUID === 'function') {
    return cryptoImpl.randomUUID();
  }
  const bytes = cryptoImpl.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function obj(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function num(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return fallback;
}

function id(value, seen) {
  const candidate = typeof value === 'string' && ID_PATTERN.test(value) && !seen.has(value) ? value : newId();
  seen.add(candidate);
  return candidate;
}

/** The stored account entry. The stored password is kept out of the form: the page keeps it only to write it back unchanged. */
function readAccount(raw, seen) {
  const record = obj(raw);
  return {
    id: id(record.id, seen),
    email: text(record.email, ''),
    displayName: text(record.displayName, ''),
    userId: text(record.userId, ''),
    storedPassword: typeof record.password === 'string' && record.password.length > 0 ? record.password : undefined,
    newPassword: undefined,
  };
}

function readTrigger(raw, seen) {
  const record = obj(raw);
  const type = record.type === 'hrZone' ? 'hrZone' : 'workout';
  const base = {
    id: id(record.id, seen),
    type,
    name: text(record.name, ''),
    accessory: record.accessory === 'switch' ? 'switch' : 'occupancy',
    who: text(record.who, type === 'workout' ? 'anyone' : ''),
  };
  if (type === 'hrZone') {
    return { ...base, zone: Math.min(5, Math.max(1, Math.round(num(record.zone, DEFAULTS.zone)))), holdTime: num(record.holdTime, DEFAULTS.holdTime) };
  }
  // activities absent or empty means all (SPEC section 6): every chip starts selected, and exportTrigger
  // writes an all-selected set back as an empty list.
  // An entry outside the table is kept as written, as the plugin keeps it: dropping it could widen the list to all.
  const listed = (Array.isArray(record.activities) ? record.activities : [])
    .filter((entry) => typeof entry === 'string' && entry.length > 0).map((entry) => activityId(entry) ?? entry);
  return {
    ...base,
    activities: listed.length === 0 ? [...ACTIVITIES] : [...new Set(listed)],
    device: DEVICES.includes(record.device) ? record.device : 'any',
    holdAfterEnd: num(record.holdAfterEnd, DEFAULTS.holdAfterEnd),
  };
}

/** The entries of a trigger's activities that are not in the table: they match only a workout type written the same way. */
export function unknownActivities(trigger) {
  return trigger.activities.filter((entry) => !ACTIVITIES.includes(entry));
}

/** True when every activity in the table is selected, which is saved as an empty list and matches every workout. */
export function allActivities(trigger) {
  return ACTIVITIES.every((entry) => trigger.activities.includes(entry));
}

/**
 * What in the saved block would cost the user an accessory once this page saves (SPEC section 10): "triggerId" for a
 * trigger without a usable id, which gets a new one here and with it a new accessory; "triggers" for a triggers
 * list that is not a list, or is missing from a block that has accounts; "attentionSensor" for a value that is not
 * true or false. The page cannot repair them, since only config.json held the right value.
 */
export function configProblems(raw) {
  const root = obj(raw);
  const problems = [];
  if (Array.isArray(root.triggers)) {
    // Accounts and triggers share one set of ids, as in the plugin (src/config.ts).
    const seen = new Set((Array.isArray(root.accounts) ? root.accounts : []).map((entry) => obj(entry).id));
    const sound = root.triggers.every((entry) => {
      const value = obj(entry).id;
      const usable = typeof value === 'string' && ID_PATTERN.test(value) && !seen.has(value);
      seen.add(value);
      return usable;
    });
    if (!sound) {
      problems.push('triggerId');
    }
  } else if ((root.triggers !== undefined && root.triggers !== null) || (Array.isArray(root.accounts) && root.accounts.length > 0)) {
    problems.push('triggers');
  }
  const advanced = root.advanced;
  const unreadable = advanced !== undefined && advanced !== null && (typeof advanced !== 'object' || Array.isArray(advanced));
  if (unreadable || !['undefined', 'boolean'].includes(typeof obj(advanced).attentionSensor)) {
    problems.push('attentionSensor');
  }
  return problems;
}

/** Turns the raw platform block (or nothing) into the page's editable model with every default filled. */
export function readConfig(raw) {
  const root = obj(raw);
  const polling = obj(root.polling);
  const advanced = obj(root.advanced);
  const seen = new Set();
  const accounts = (Array.isArray(root.accounts) ? root.accounts : []).map((entry) => readAccount(entry, seen));
  const triggers = (Array.isArray(root.triggers) ? root.triggers : []).map((entry) => readTrigger(entry, seen));
  return {
    name: text(root.name, DEFAULTS.name),
    accounts,
    triggers,
    polling: {
      fastSwitch: bool(polling.fastSwitch, DEFAULTS.fastSwitch),
      fastSwitchName: text(polling.fastSwitchName, DEFAULTS.fastSwitchName),
      fastInterval: num(polling.fastInterval, DEFAULTS.fastInterval),
      standbyInterval: num(polling.standbyInterval, DEFAULTS.standbyInterval),
      calloutDismissed: bool(polling.calloutDismissed, false),
    },
    advanced: {
      fastSwitchAutoOffMinutes: num(advanced.fastSwitchAutoOffMinutes, DEFAULTS.fastSwitchAutoOffMinutes),
      keepFastAfterEndMinutes: num(advanced.keepFastAfterEndMinutes, DEFAULTS.keepFastAfterEndMinutes),
      openWorkoutLimitMinutes: num(advanced.openWorkoutLimitMinutes, DEFAULTS.openWorkoutLimitMinutes),
      attentionSensor: bool(advanced.attentionSensor, DEFAULTS.attentionSensor),
      dailyCheckIn: TIME_PATTERN.test(text(advanced.dailyCheckIn, '')) ? advanced.dailyCheckIn : DEFAULTS.dailyCheckIn,
    },
    debug: bool(root.debug, DEFAULTS.debug),
  };
}

/** A whole number for config.json: the field's number, or the fallback while the box is empty or invalid. */
function whole(value, fallback) {
  return Number.isFinite(value) ? Math.round(value) : fallback;
}

/**
 * Account write-back (SPEC section 10). Each account entry carries id, email, displayName, and userId,
 * the last two filled from the store's summary of the account when config does not have them yet,
 * so an account the plugin signed in at startup gets its userId on the next save. The password is
 * the one the user entered on this page; when none was entered the stored one is written back
 * unchanged, never shown in the form. An account connected through the browser path has none.
 */
export function exportAccount(account, summary) {
  const out = { id: account.id, email: account.email.trim() };
  const displayName = account.displayName.trim() || (summary?.displayName ?? '').trim();
  if (displayName.length > 0) {
    out.displayName = displayName;
  }
  const userId = account.userId || summary?.userId || '';
  if (userId.length > 0) {
    out.userId = userId;
  }
  const password = account.newPassword ?? account.storedPassword;
  if (password !== undefined && password.length > 0) {
    out.password = password;
  }
  return out;
}

/**
 * A connect finished on the server for the config account id: the entry is created when new and
 * updated with the email the user typed, the password when one was entered, and the profile's userId
 * and display name (the display name only while config has none). Returns the entry.
 */
export function mergeConnectedAccount(config, id, summary, entered = {}) {
  let account = config.accounts.find((entry) => entry.id === id);
  if (!account) {
    account = { id, email: '', displayName: '', userId: '', storedPassword: undefined, newPassword: undefined };
    config.accounts.push(account);
  }
  if (typeof entered.email === 'string' && entered.email.trim().length > 0) {
    account.email = entered.email.trim();
  }
  if (typeof entered.password === 'string' && entered.password.length > 0) {
    account.newPassword = entered.password;
  }
  if (summary?.userId) {
    account.userId = summary.userId;
  }
  if (!account.displayName && summary?.displayName) {
    account.displayName = summary.displayName;
  }
  return account;
}

/** Remove on an account card: drops the config entry with that id (the store file goes through /remove). Returns true when one was dropped. */
export function removeAccountEntry(config, id) {
  const at = config.accounts.findIndex((entry) => entry.id === id);
  if (at < 0) {
    return false;
  }
  config.accounts.splice(at, 1);
  return true;
}

export function exportTrigger(trigger) {
  const base = { id: trigger.id, type: trigger.type, name: trigger.name.trim(), accessory: trigger.accessory, who: trigger.who || 'anyone' };
  if (trigger.type === 'hrZone') {
    return { ...base, zone: whole(trigger.zone, DEFAULTS.zone), holdTime: Math.max(0, whole(trigger.holdTime, DEFAULTS.holdTime)) };
  }
  return {
    ...base,
    activities: allActivities(trigger) ? [] : [...trigger.activities],
    device: trigger.device,
    holdAfterEnd: Math.max(0, whole(trigger.holdAfterEnd, DEFAULTS.holdAfterEnd)),
  };
}

export function exportConfig(config, summaries = []) {
  return {
    platform: PLATFORM,
    name: config.name.trim() || DEFAULTS.name,
    accounts: config.accounts.map((account) => exportAccount(account, summaries.find((summary) => summary.id === account.id))),
    triggers: config.triggers.map(exportTrigger),
    polling: {
      fastSwitch: config.polling.fastSwitch,
      fastSwitchName: config.polling.fastSwitchName.trim() || DEFAULTS.fastSwitchName,
      fastInterval: whole(config.polling.fastInterval, DEFAULTS.fastInterval),
      standbyInterval: whole(config.polling.standbyInterval, DEFAULTS.standbyInterval),
      calloutDismissed: config.polling.calloutDismissed,
    },
    advanced: {
      fastSwitchAutoOffMinutes: whole(config.advanced.fastSwitchAutoOffMinutes, DEFAULTS.fastSwitchAutoOffMinutes),
      keepFastAfterEndMinutes: Math.max(0, whole(config.advanced.keepFastAfterEndMinutes, DEFAULTS.keepFastAfterEndMinutes)),
      openWorkoutLimitMinutes: Math.min(DEFAULTS.openWorkoutLimitMinutesMax,
        Math.max(DEFAULTS.openWorkoutLimitMinutesMin, whole(config.advanced.openWorkoutLimitMinutes, DEFAULTS.openWorkoutLimitMinutes))),
      attentionSensor: config.advanced.attentionSensor,
      dailyCheckIn: TIME_PATTERN.test(config.advanced.dailyCheckIn) ? config.advanced.dailyCheckIn : DEFAULTS.dailyCheckIn,
    },
    debug: config.debug,
  };
}

/**
 * A platform block with every password removed: what the draft in localStorage holds (draft.js, the shell's
 * `blockWithoutCredentials`) and what two configurations are compared on. Never mutates its argument.
 */
export function blockWithoutPasswords(block) {
  const out = { ...block };
  if (Array.isArray(out.accounts)) {
    out.accounts = out.accounts.map((account) => {
      const copy = { ...account };
      delete copy.password;
      return copy;
    });
  }
  return out;
}

/** The block without passwords, for the draft in localStorage and for comparing two configurations. */
export function exportConfigWithoutPasswords(config, summaries = []) {
  return blockWithoutPasswords(exportConfig(config, summaries));
}

/** The name a trigger starts with (design/README.md): "Workout", or "Zone {n} or higher" for the zone it watches. */
export function defaultTriggerName(type, zone = DEFAULTS.zone) {
  return type === 'hrZone' ? `Zone ${zone} or higher` : DEFAULTS.triggerNames.workout;
}

/**
 * A new trigger as Add trigger creates it: every field at its default and the Name prefilled.
 * A zone trigger's name follows the chosen zone (nameFollowsZone, a page-side flag the export never
 * writes) until the user edits the name.
 */
export function newTrigger(type, defaultWho) {
  const base = { id: newId(), type, name: defaultTriggerName(type), accessory: 'occupancy' };
  if (type === 'hrZone') {
    return { ...base, who: defaultWho ?? '', zone: DEFAULTS.zone, holdTime: DEFAULTS.holdTime, nameFollowsZone: true };
  }
  return { ...base, who: 'anyone', activities: [...ACTIVITIES], device: 'any', holdAfterEnd: DEFAULTS.holdAfterEnd };
}

/** A copy of a trigger with a new id and "{name} copy" (numbered when that name is taken too). The copy's name is its own. */
export function duplicateTrigger(trigger, existingNames, copySuffix) {
  const taken = new Set(existingNames.map((name) => name.trim().toLowerCase()));
  const baseName = trigger.name.trim() || defaultTriggerName(trigger.type, trigger.zone);
  let name = `${baseName}${copySuffix}`;
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) {
    name = `${baseName}${copySuffix} ${n}`;
  }
  const copy = { ...trigger, id: newId(), name };
  delete copy.nameFollowsZone;
  if (copy.activities) {
    copy.activities = [...copy.activities];
  }
  return copy;
}

/** The name shown in the card header and the issue list: the trigger's name, or "New trigger" while empty. */
export function triggerTitle(trigger, placeholder) {
  return trigger.name.trim() || placeholder;
}

/** True when the Fast polling switch is off and standby is 0, so the plugin would never poll. */
export function pollingConflict(config) {
  return !config.polling.fastSwitch && whole(config.polling.standbyInterval, DEFAULTS.standbyInterval) === 0;
}

/** True for anything but a number from min to max. */
function outside(value, min, max) {
  return !Number.isFinite(value) || value < min || value > max;
}

/**
 * Validation mirroring config.schema.json and the design README. Each issue carries the field path
 * (for inline marking), the card label for the summary box, and the message.
 */
export function validate(config, options = {}) {
  const issues = [];
  const titles = config.triggers.map((trigger) => triggerTitle(trigger, options.newTriggerTitle ?? 'New trigger'));
  const nameCounts = new Map();
  for (const trigger of config.triggers) {
    const key = trigger.name.trim().toLowerCase();
    if (key.length > 0) {
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
  }
  config.triggers.forEach((trigger, index) => {
    const path = `triggers[${index}]`;
    const label = titles[index];
    const key = trigger.name.trim().toLowerCase();
    if (key.length === 0) {
      // An empty required field names itself from the label table (shell rule W4): "Name is required."
      issues.push({ path: `${path}.name`, label, message: required(FIELD_LABELS.name) });
    } else if ((nameCounts.get(key) ?? 0) > 1) {
      issues.push({ path: `${path}.name`, label, message: VALIDATION.duplicateName, related: config.triggers.map((_, i) => `triggers[${i}].name`) });
    }
    if (trigger.type === 'hrZone') {
      if (trigger.who.length === 0 || trigger.who === 'anyone') {
        issues.push({ path: `${path}.who`, label, message: VALIDATION.whoMissing });
      }
      if (outside(trigger.holdTime, 0, DEFAULTS.holdTimeMax)) {
        issues.push({ path: `${path}.holdTime`, label, message: VALIDATION.secondsRange(0, DEFAULTS.holdTimeMax) });
      }
    } else {
      if (trigger.activities.length === 0) {
        // An empty list means all activities in config.json, the opposite of what an empty selection shows.
        issues.push({ path: `${path}.activities`, label, message: VALIDATION.activitiesMissing });
      }
      if (outside(trigger.holdAfterEnd, 0, DEFAULTS.holdAfterEndMax)) {
        issues.push({ path: `${path}.holdAfterEnd`, label, message: VALIDATION.secondsRange(0, DEFAULTS.holdAfterEndMax) });
      }
    }
  });

  const polling = VALIDATION.labels.polling;
  if (outside(config.polling.fastInterval, DEFAULTS.fastIntervalFloor, DEFAULTS.fastIntervalMax)) {
    const message = config.polling.fastInterval > DEFAULTS.fastIntervalMax
      ? VALIDATION.secondsRange(DEFAULTS.fastIntervalFloor, DEFAULTS.fastIntervalMax) : VALIDATION.fastFloor;
    issues.push({ path: 'polling.fastInterval', label: polling, message });
  }
  const standby = config.polling.standbyInterval;
  if (standby !== 0 && outside(standby, DEFAULTS.standbyFloor, DEFAULTS.standbyMax)) {
    issues.push({ path: 'polling.standbyInterval', label: polling, message: VALIDATION.standbyRange });
  }
  if (pollingConflict(config)) {
    const message = options.pollingConflictMessage ?? POLLING.conflict;
    issues.push({ path: 'polling', label: polling, message, related: ['polling.fastSwitch', 'polling.standbyInterval'] });
  }

  const settings = VALIDATION.labels.settings;
  if (config.name.trim().length === 0) {
    issues.push({ path: 'name', label: settings, message: required(FIELD_LABELS.name) });
  }
  if (outside(config.advanced.fastSwitchAutoOffMinutes, 1, DEFAULTS.fastSwitchAutoOffMinutesMax)) {
    issues.push({ path: 'advanced.fastSwitchAutoOffMinutes', label: settings, message: VALIDATION.minutesRange(1, DEFAULTS.fastSwitchAutoOffMinutesMax) });
  }
  if (outside(config.advanced.keepFastAfterEndMinutes, 0, DEFAULTS.keepFastAfterEndMinutesMax)) {
    issues.push({ path: 'advanced.keepFastAfterEndMinutes', label: settings, message: VALIDATION.minutesRange(0, DEFAULTS.keepFastAfterEndMinutesMax) });
  }
  const openLimit = config.advanced.openWorkoutLimitMinutes;
  if (outside(openLimit, DEFAULTS.openWorkoutLimitMinutesMin, DEFAULTS.openWorkoutLimitMinutesMax)) {
    const message = VALIDATION.minutesRange(DEFAULTS.openWorkoutLimitMinutesMin, DEFAULTS.openWorkoutLimitMinutesMax);
    issues.push({ path: 'advanced.openWorkoutLimitMinutes', label: settings, message });
  }
  if (!TIME_PATTERN.test(config.advanced.dailyCheckIn)) {
    issues.push({ path: 'advanced.dailyCheckIn', label: settings, message: VALIDATION.timeFormat });
  }
  return issues;
}

/**
 * True when the page holds nothing but defaults: no accounts, no triggers, every setting as installed.
 * exportConfig builds its objects in a fixed key order, so the two blocks compare as JSON.
 */
export function isFreshConfig(config) {
  return config.accounts.length === 0 && config.triggers.length === 0
    && JSON.stringify(exportConfigWithoutPasswords(config)) === JSON.stringify(exportConfigWithoutPasswords(readConfig({})));
}

/**
 * The first key in the tree that could reach a prototype (`__proto__`, `constructor`, `prototype`), or
 * undefined when there is none: the shell's safeKeys check, which draft.js and the restore run before
 * anything is read into the page.
 */
export function findForbiddenKey(value) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findForbiddenKey(entry);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return key;
      }
      const found = findForbiddenKey(value[key]);
      if (found !== undefined) {
        return found;
      }
    }
  }
  return undefined;
}

/** True when any object in the tree carries a key that could reach a prototype. */
export function hasForbiddenKey(value) {
  return findForbiddenKey(value) !== undefined;
}

/**
 * The Peloton platform block inside a backup file: the block itself, a config.json with a platforms
 * list, or a saved draft. Returns undefined when the file holds none.
 */
export function backupBlock(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  if (parsed.platform === PLATFORM) {
    return parsed;
  }
  if (Array.isArray(parsed.platforms)) {
    return parsed.platforms.find((entry) => entry && typeof entry === 'object' && entry.platform === PLATFORM);
  }
  if (parsed.config && typeof parsed.config === 'object' && parsed.config.platform === PLATFORM) {
    return parsed.config;
  }
  return undefined;
}
