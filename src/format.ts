/** Pure converters between Google's time and value formats and ours. */

export type GoogleDate = { year: number; month: number; day: number };
export type CivilDateTime = { date: GoogleDate; time?: { hours?: number; minutes?: number; seconds?: number } };

const DAY_MS = 86_400_000;
const pad = (n: number, width = 2) => String(n).padStart(width, "0");

export const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export const daysBetween = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / DAY_MS;

export const dateString = ({ year, month, day }: GoogleDate): string => `${pad(year, 4)}-${pad(month)}-${pad(day)}`;

export function googleDate(date: string): GoogleDate {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return { year, month, day };
}

export const civilString = ({ date, time = {} }: CivilDateTime): string =>
  `${dateString(date)}T${pad(time.hours ?? 0)}:${pad(time.minutes ?? 0)}`;

/** Google writes durations as "3600s" or "-14400s". */
export const seconds = (duration: string | undefined): number => (duration ? parseFloat(duration) : 0);

/** Wall clock at a given UTC offset, as YYYY-MM-DDTHH:mm. */
export const atOffset = (instant: string | number, offsetSeconds: number): string =>
  new Date(new Date(instant).getTime() + offsetSeconds * 1000).toISOString().slice(0, 16);

const formats = new Map<string, Intl.DateTimeFormat>();

/** Seconds that `timeZone` is ahead of UTC at `ms`. */
export function zoneOffset(ms: number, timeZone: string): number {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formats.set(timeZone, format);
  }
  const p = Object.fromEntries(format.formatToParts(ms).map((part) => [part.type, Number(part.value)]));
  const wall = Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((wall - ms) / 1000);
}

export const inZone = (instant: string | number, timeZone: string): string =>
  atOffset(instant, zoneOffset(new Date(instant).getTime(), timeZone));

/** Like `inZone` with the offset appended, for times that may repeat when clocks go back. */
export function inZoneWithOffset(ms: number, timeZone: string): string {
  const offset = zoneOffset(ms, timeZone);
  const minutes = Math.abs(offset) / 60;
  return `${atOffset(ms, offset)}${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/**
 * The instant at which clocks in `timeZone` show `date` `time`. A time that occurs twice gives
 * the first occurrence. A time that is skipped moves forward by the size of the gap.
 */
export function zonedToUtc(date: string, time: string, timeZone: string): number {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  const wall = Date.parse(`${date}T00:00:00Z`) + (hours * 60 + minutes) * 60_000;
  const before = zoneOffset(wall - DAY_MS, timeZone);
  const after = zoneOffset(wall + DAY_MS, timeZone);
  const valid = [before, after]
    .map((offset) => wall - offset * 1000)
    .filter((ms) => ms + zoneOffset(ms, timeZone) * 1000 === wall);
  return valid.length ? Math.min(...valid) : wall - before * 1000;
}

export const today = (timeZone: string): string => inZone(Date.now(), timeZone).slice(0, 10);

export const round = (value: number, digits = 0): number => Math.round(value * 10 ** digits) / 10 ** digits;

/** Drops undefined values, and returns undefined when nothing is left. */
export function present<T extends Record<string, unknown>>(object: T): T | undefined {
  const entries = Object.entries(object).filter(([, value]) => value !== undefined);
  return entries.length ? (Object.fromEntries(entries) as T) : undefined;
}

const snakeKey = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Keys that hold identifiers, raw waveforms or write times. */
const DROPPED = new Set(["name", "externalId", "waveformSamples", "createTime", "updateTime"]);
/** How protobuf JSON writes doubles without a value, for example a baseline that is not known yet. */
const NOT_A_MEASUREMENT = new Set(["NaN", "Infinity", "-Infinity"]);
/** Free text that must stay text even when it looks like a number. */
const TEXT = new Set(["notes", "displayName", "foodDisplayName"]);
/** [instant key, offset key, civil key, output key] */
const TIMES = [
  ["startTime", "startUtcOffset", "civilStartTime", "start"],
  ["endTime", "endUtcOffset", "civilEndTime", "end"],
  ["physicalTime", "utcOffset", "civilTime", "time"],
  ["eventTime", "eventUtcOffset", undefined, "time"],
] as const;

type SampleTime = { physicalTime: string; utcOffset?: string };

/** Keeps the seconds, because heart rate has several samples per minute. */
const sampleTime = ({ physicalTime, utcOffset }: SampleTime): string =>
  new Date(Date.parse(physicalTime) + seconds(utcOffset) * 1000).toISOString().slice(0, 19);

/**
 * Turns any Google record into compact output: local times instead of UTC plus offset,
 * YYYY-MM-DD dates, numbers instead of int64 strings, snake_case keys and no resource names.
 */
export function compact(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => compact(item, key));
  if (typeof value === "string") {
    if (value.startsWith("users/") || NOT_A_MEASUREMENT.has(value)) return undefined;
    return !TEXT.has(key) && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
  }
  if (!isObject(value)) return value;
  if ("year" in value && "day" in value) return dateString(value as unknown as GoogleDate);

  const out: Record<string, unknown> = {};
  const used = new Set<string>();
  for (const [instant, offset, civil, name] of TIMES) {
    const civilValue = civil ? (value[civil] as CivilDateTime | undefined) : undefined;
    const instantValue = value[instant] as string | undefined;
    if (!civilValue && !instantValue) continue;
    out[name] = civilValue ? civilString(civilValue) : atOffset(instantValue!, seconds(value[offset] as string));
    used.add(instant).add(offset);
    if (civil) used.add(civil);
  }
  for (const [childKey, child] of Object.entries(value)) {
    if (used.has(childKey) || DROPPED.has(childKey)) continue;
    if (childKey === "interval") Object.assign(out, compact(child));
    else if (childKey === "sampleTime") out.time = sampleTime(child as SampleTime);
    else {
      const compacted = compact(child, childKey);
      if (compacted !== undefined) out[snakeKey(childKey)] = compacted;
    }
  }
  return out;
}
