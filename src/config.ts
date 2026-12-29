/**
 * Config types and validation (SPEC section 6, defaults from section 2).
 *
 * parseConfig turns the raw platform block from config.json into typed objects. Invalid values are
 * clamped or defaulted with one warn line each and never throw. A missing account id is generated for
 * the run and reported; it persists only when the config is saved from the settings page. A trigger
 * without a usable id does not run, and problems tells the platform to keep the cached accessories.
 */

import { randomUUID } from 'node:crypto';

import { activityIdOf } from './activities.js';

export type AccessoryKind = 'occupancy' | 'switch';

/**
 * A workout trigger's device filter (SPEC section 8.3): any device, the Bike or Bike+, the Tread or
 * Tread+, the Guide, the Apple TV app, or the phone and tablet app (iPhone, iPad, Android).
 */
export type DeviceFilter = 'any' | 'bike' | 'tread' | 'guide' | 'appletv' | 'app';

export const DEVICE_FILTERS: readonly DeviceFilter[] = ['any', 'bike', 'tread', 'guide', 'appletv', 'app'];

export interface AccountConfig {
  id: string;
  email?: string;
  password?: string;
  userId?: string;
  displayName?: string;
}

export interface WorkoutTriggerConfig {
  id: string;
  type: 'workout';
  name: string;
  accessory: AccessoryKind;
  /** "anyone" or an account userId. */
  who: string;
  /**
   * Empty means all activities. Each entry is a plugin activity id from src/activities.ts (a Peloton
   * slug written by hand is normalised to its id); an entry outside the table is matched as written.
   */
  activities: string[];
  /** "any", "bike", "tread", "guide", "appletv", or "app"; matched against the workout's platform. */
  device: DeviceFilter;
  /** Seconds the sensor stays on after the workout ends. */
  holdAfterEnd: number;
}

export interface HrZoneTriggerConfig {
  id: string;
  type: 'hrZone';
  name: string;
  accessory: AccessoryKind;
  /** An account userId. hrZone triggers never use "anyone". */
  who: string;
  /** Zone 1 to 5; the condition is zone at or above this. */
  zone: number;
  /** Seconds the condition must hold in each direction. */
  holdTime: number;
}

export type TriggerConfig = WorkoutTriggerConfig | HrZoneTriggerConfig;

export interface PollingConfig {
  fastSwitch: boolean;
  fastSwitchName: string;
  /** Seconds, floor 5. */
  fastInterval: number;
  /** Seconds, 0 means no standby polling. */
  standbyInterval: number;
  calloutDismissed: boolean;
}

export interface AdvancedConfig {
  fastSwitchAutoOffMinutes: number;
  /** Minutes the fast interval is kept after any workout ends, whatever the switch; 0 means none. */
  keepFastAfterEndMinutes: number;
  /**
   * Minutes after its start a workout without a class length (Just Ride, Just Run, a free workout) may
   * stay IN_PROGRESS before it is treated as ended (SPEC section 8.2); 30 to 720. A class gets its own
   * length plus 20 minutes instead.
   */
  openWorkoutLimitMinutes: number;
  attentionSensor: boolean;
  /** Local time "HH:MM". */
  dailyCheckIn: string;
}

export interface PelotonConfig {
  name: string;
  accounts: AccountConfig[];
  triggers: TriggerConfig[];
  polling: PollingConfig;
  advanced: AdvancedConfig;
  debug: boolean;
  /** Mistakes that keep cached accessories registered instead of removing them (SPEC sections 6 and 9). */
  problems: ConfigProblems;
}

/**
 * Config mistakes that would otherwise remove an accessory the user still wants, and with it its room and
 * automations. The platform keeps the cached accessories they concern and shows them as No Response.
 */
export interface ConfigProblems {
  /**
   * "missing" when the block has no triggers key, "invalid" when it is not a list or an entry in it has no
   * usable id. undefined when the list is sound, an empty one included: that is how triggers are removed.
   */
  triggers?: 'missing' | 'invalid';
  /** True when advanced, or advanced.attentionSensor, is there but cannot be read. */
  attentionSensor: boolean;
}

export const CONFIG_DEFAULTS = {
  name: 'Peloton',
  fastInterval: 10,
  fastIntervalFloor: 5,
  fastIntervalMax: 3600,
  standbyInterval: 120,
  standbyIntervalFloor: 30,
  standbyIntervalMax: 86_400,
  holdAfterEnd: 90,
  holdAfterEndMax: 86_400,
  holdTime: 20,
  holdTimeMax: 3600,
  zone: 4,
  fastSwitch: true,
  fastSwitchName: 'Peloton fast polling',
  fastSwitchAutoOffMinutes: 120,
  fastSwitchAutoOffMinutesMax: 1440,
  keepFastAfterEndMinutes: 5,
  keepFastAfterEndMinutesMax: 1440,
  openWorkoutLimitMinutes: 180,
  openWorkoutLimitMinutesMin: 30,
  openWorkoutLimitMinutesMax: 720,
  attentionSensor: false,
  dailyCheckIn: '03:00',
  workoutTriggerName: 'Workout',
  hrZoneTriggerName: 'Heart rate zone',
} as const;

export type WarnFn = (line: string) => void;

export interface ParseConfigOptions {
  /** Receives one line per clamped, defaulted, or generated value. */
  warn?: WarnFn;
  /** Receives one line per mistake that keeps a trigger from running. Defaults to warn. */
  error?: WarnFn;
  /** Injectable id generator for tests. */
  generateId?: () => string;
}

const DAILY_CHECK_IN = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

type Json = Record<string, unknown>;

/** Parses the platform config block. Never throws on bad input. */
export function parseConfig(raw: unknown, options: ParseConfigOptions = {}): PelotonConfig {
  const warn = options.warn ?? (() => undefined);
  const error = options.error ?? warn;
  const generateId = options.generateId ?? randomUUID;
  const root = obj(raw);
  const polling = obj(root.polling);
  const advanced = obj(root.advanced);
  const seenIds = new Set<string>();

  const accounts = arr(root.accounts, 'accounts', warn).map((entry, index) => parseAccount(obj(entry), index, seenIds, generateId, warn));
  const triggers: TriggerConfig[] = [];
  const problems: ConfigProblems = { attentionSensor: isUnreadable(root.advanced) || !isBooleanOrAbsent(advanced.attentionSensor) };
  if (root.triggers === undefined || root.triggers === null) {
    problems.triggers = 'missing';
  } else if (!Array.isArray(root.triggers)) {
    problems.triggers = 'invalid';
    error('triggers is not a list, so no trigger is running');
  } else {
    root.triggers.forEach((entry: unknown, index) => {
      const trigger = parseTrigger(obj(entry), index, seenIds, warn, error);
      if (trigger === undefined) {
        problems.triggers = 'invalid';
      } else {
        triggers.push(trigger);
      }
    });
  }
  for (const key of ['polling', 'advanced'] as const) {
    if (isUnreadable(root[key])) {
      warn(`${key} is not a group of settings, using the defaults`);
    }
  }

  return {
    name: text(root.name, CONFIG_DEFAULTS.name),
    accounts,
    triggers,
    polling: {
      fastSwitch: bool(polling.fastSwitch, CONFIG_DEFAULTS.fastSwitch, 'polling.fastSwitch', warn),
      fastSwitchName: text(polling.fastSwitchName, CONFIG_DEFAULTS.fastSwitchName),
      fastInterval: integer(polling.fastInterval, {
        name: 'polling.fastInterval', fallback: CONFIG_DEFAULTS.fastInterval, min: CONFIG_DEFAULTS.fastIntervalFloor, max: CONFIG_DEFAULTS.fastIntervalMax,
      }, warn),
      standbyInterval: standbyInterval(polling.standbyInterval, warn),
      calloutDismissed: bool(polling.calloutDismissed, false, 'polling.calloutDismissed', warn),
    },
    advanced: {
      fastSwitchAutoOffMinutes: integer(advanced.fastSwitchAutoOffMinutes, {
        name: 'advanced.fastSwitchAutoOffMinutes', fallback: CONFIG_DEFAULTS.fastSwitchAutoOffMinutes, min: 1, max: CONFIG_DEFAULTS.fastSwitchAutoOffMinutesMax,
      }, warn),
      keepFastAfterEndMinutes: integer(advanced.keepFastAfterEndMinutes, {
        name: 'advanced.keepFastAfterEndMinutes', fallback: CONFIG_DEFAULTS.keepFastAfterEndMinutes, min: 0, max: CONFIG_DEFAULTS.keepFastAfterEndMinutesMax,
      }, warn),
      openWorkoutLimitMinutes: integer(advanced.openWorkoutLimitMinutes, {
        name: 'advanced.openWorkoutLimitMinutes',
        fallback: CONFIG_DEFAULTS.openWorkoutLimitMinutes,
        min: CONFIG_DEFAULTS.openWorkoutLimitMinutesMin,
        max: CONFIG_DEFAULTS.openWorkoutLimitMinutesMax,
      }, warn),
      attentionSensor: bool(advanced.attentionSensor, CONFIG_DEFAULTS.attentionSensor, 'advanced.attentionSensor', warn),
      dailyCheckIn: dailyCheckIn(advanced.dailyCheckIn, warn),
    },
    debug: bool(root.debug, false, 'debug', warn),
    problems,
  };
}

function parseAccount(record: Json, index: number, seenIds: Set<string>, generateId: () => string, warn: WarnFn): AccountConfig {
  const account: AccountConfig = {
    id: ensureId(record.id, `accounts[${index}]`, seenIds, generateId, warn),
  };
  for (const key of ['email', 'password', 'userId', 'displayName'] as const) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) {
      account[key] = value;
    }
  }
  return account;
}

/**
 * One trigger, or undefined when it has no usable id. The accessory is tied to the id, so a generated one would
 * replace the accessory at every start and lose its room and automations; the trigger waits for its id instead.
 */
function parseTrigger(record: Json, index: number, seenIds: Set<string>, warn: WarnFn, error: WarnFn): TriggerConfig | undefined {
  const label = `triggers[${index}]`;
  const id = record.id;
  if (typeof id !== 'string' || !ID_PATTERN.test(id) || seenIds.has(id)) {
    const reason = id === undefined || id === null || id === '' ? 'has no id'
      : typeof id === 'string' && seenIds.has(id) ? 'has the same id as another entry'
        : 'has an id that is not valid';
    error(`${label} ${reason}, so this trigger is not running. Restore its id in config.json, or open the settings page and save to give it a new one`);
    return undefined;
  }
  seenIds.add(id);
  let type: TriggerConfig['type'];
  if (record.type === 'workout' || record.type === 'hrZone') {
    type = record.type;
  } else {
    type = 'workout';
    warn(`${label}.type is not "workout" or "hrZone", using "workout"`);
  }
  let accessory: AccessoryKind;
  if (record.accessory === 'occupancy' || record.accessory === 'switch' || record.accessory === undefined) {
    accessory = record.accessory ?? 'occupancy';
  } else {
    accessory = 'occupancy';
    warn(`${label}.accessory is not "occupancy" or "switch", using "occupancy"`);
  }
  const who = typeof record.who === 'string' && record.who.length > 0 ? record.who : 'anyone';

  if (type === 'hrZone') {
    if (who === 'anyone') {
      warn(`${label}.who must be an account for a heart-rate zone trigger; the sensor will stay off until one is chosen`);
    }
    return {
      id,
      type,
      name: text(record.name, CONFIG_DEFAULTS.hrZoneTriggerName),
      accessory,
      who,
      zone: integer(record.zone, { name: `${label}.zone`, fallback: CONFIG_DEFAULTS.zone, min: 1, max: 5 }, warn),
      holdTime: integer(record.holdTime, { name: `${label}.holdTime`, fallback: CONFIG_DEFAULTS.holdTime, min: 0, max: CONFIG_DEFAULTS.holdTimeMax }, warn),
    };
  }
  return {
    id,
    type,
    name: text(record.name, CONFIG_DEFAULTS.workoutTriggerName),
    accessory,
    who,
    activities: activities(record.activities, label, warn),
    device: deviceFilter(record.device, label, warn),
    holdAfterEnd: integer(record.holdAfterEnd, {
      name: `${label}.holdAfterEnd`, fallback: CONFIG_DEFAULTS.holdAfterEnd, min: 0, max: CONFIG_DEFAULTS.holdAfterEndMax,
    }, warn),
  };
}

function ensureId(value: unknown, label: string, seenIds: Set<string>, generateId: () => string, warn: WarnFn): string {
  if (typeof value === 'string' && ID_PATTERN.test(value) && !seenIds.has(value)) {
    seenIds.add(value);
    return value;
  }
  let generated = generateId();
  while (seenIds.has(generated)) {
    generated = generateId();
  }
  seenIds.add(generated);
  const reason = typeof value === 'string' && seenIds.has(value) ? 'duplicates another id' : 'has no id';
  warn(`${label} ${reason}; using a generated id for this run. Save the config from the settings page so the id persists`);
  return generated;
}

function deviceFilter(value: unknown, label: string, warn: WarnFn): DeviceFilter {
  if (value === undefined) {
    return 'any';
  }
  if (typeof value === 'string' && (DEVICE_FILTERS as readonly string[]).includes(value)) {
    return value as DeviceFilter;
  }
  warn(`${label}.device is not "any", "bike", "tread", "guide", "appletv", or "app", using "any"`);
  return 'any';
}

function activities(value: unknown, label: string, warn: WarnFn): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    warn(`${label}.activities is not a list, matching all activities`);
    return [];
  }
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0) {
      // A Peloton slug written by hand (caesar, circuit, caesar_bootcamp) is valid and becomes the
      // plugin's id without a warn line (src/activities.ts). Anything else is kept and, as in 1.0.3,
      // matched against the workout's fitness_discipline as written.
      const id = activityIdOf(entry);
      if (id === undefined) {
        warn(`${label}.activities contains "${entry}", which is not a known activity; it is matched as written`);
      }
      const normalised = id ?? entry;
      if (!result.includes(normalised)) {
        result.push(normalised);
      }
    } else {
      warn(`${label}.activities contains a value that is not a name, ignoring it`);
    }
  }
  return result;
}

function dailyCheckIn(value: unknown, warn: WarnFn): string {
  if (value === undefined) {
    return CONFIG_DEFAULTS.dailyCheckIn;
  }
  if (typeof value === 'string' && DAILY_CHECK_IN.test(value)) {
    return value;
  }
  warn(`advanced.dailyCheckIn is not a time in HH:MM form, using ${CONFIG_DEFAULTS.dailyCheckIn}`);
  return CONFIG_DEFAULTS.dailyCheckIn;
}

interface IntegerRule {
  name: string;
  fallback: number;
  min: number;
  max?: number;
}

function integer(value: unknown, rule: IntegerRule, warn: WarnFn): number {
  if (value === undefined) {
    return rule.fallback;
  }
  const numeric = typeof value === 'string' && value.trim().length > 0 ? Number(value) : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
    warn(`${rule.name} is not a number, using ${rule.fallback}`);
    return rule.fallback;
  }
  let result = Math.round(numeric);
  if (result < rule.min) {
    warn(`${rule.name} is below ${rule.min}, using ${rule.min}`);
    result = rule.min;
  } else if (rule.max !== undefined && result > rule.max) {
    warn(`${rule.name} is above ${rule.max}, using ${rule.max}`);
    result = rule.max;
  }
  return result;
}

/** 0 stops standby polling; any other value is at least 30 seconds and at most a day. */
function standbyInterval(value: unknown, warn: WarnFn): number {
  const name = 'polling.standbyInterval';
  const floor = CONFIG_DEFAULTS.standbyIntervalFloor;
  const seconds = integer(value, { name, fallback: CONFIG_DEFAULTS.standbyInterval, min: 0, max: CONFIG_DEFAULTS.standbyIntervalMax }, warn);
  if (seconds > 0 && seconds < floor) {
    warn(`${name} is between 0 and ${floor}, using ${floor}`);
    return floor;
  }
  return seconds;
}

/** True for a value that is there but is not an object. */
function isUnreadable(value: unknown): boolean {
  return value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value));
}

function isBooleanOrAbsent(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function bool(value: unknown, fallback: boolean, name: string, warn: WarnFn): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  warn(`${name} is not true or false, using ${fallback}`);
  return fallback;
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value : fallback;
}

function arr(value: unknown, name: string, warn: WarnFn): unknown[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    warn(`${name} is not a list, ignoring it`);
    return [];
  }
  return value;
}

function obj(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}
