/** The use cases behind the tools. Dates are civil dates in the user's timezone, `to` inclusive. */
import { z } from "zod";
import { Api, MissingScope } from "./api.js";
import type { TokenSource } from "./auth.js";
import { UserError } from "./fetch.js";
import {
  addDays,
  compact,
  dateString,
  daysBetween,
  inZone,
  inZoneWithOffset,
  present,
  round,
  seconds,
  today,
  zonedToUtc,
} from "./format.js";
import { type MetricName, METRIC_NAMES, METRICS } from "./metrics.js";
import { type DataType, DATA_TYPES, type TypeName } from "./types.js";

export interface Range {
  from?: string;
  to?: string;
}

const SERVER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const ZONE_TTL_MS = 3_600_000;

const Profile = z.object({
  age: z.number().optional(),
  membershipStartDate: z.object({ year: z.number(), month: z.number(), day: z.number() }).optional(),
});
const UNITS = ["distance", "height", "weight", "water", "temperature", "swim", "glucose"] as const;
const Settings = z.object({
  timeZone: z.string().optional(),
  ...(Object.fromEntries(UNITS.map((u) => [`${u}Unit`, z.string().optional()])) as Record<
    `${(typeof UNITS)[number]}Unit`,
    z.ZodOptional<z.ZodString>
  >),
});
const Device = z.object({
  deviceVersion: z.string().optional(),
  deviceType: z.string().optional(),
  batteryLevel: z.number().optional(),
  batteryStatus: z.string().optional(),
  lastSyncTime: z.string().optional(),
});

const count = z.number().default(0);
const Night = z.object({
  start: z.string(),
  end: z.string(),
  metadata: z.object({ main_sleep: z.boolean().default(false), nap: z.boolean().default(false) }).optional(),
  summary: z
    .object({
      minutes_in_sleep_period: count,
      minutes_asleep: count,
      minutes_awake: count,
      minutes_to_fall_asleep: count,
      stages_summary: z.array(z.object({ type: z.string(), count, minutes: count })).default([]),
    })
    .optional(),
  stages: z.array(z.object({ type: z.string(), start: z.string(), end: z.string() })).default([]),
});

const measure = z.number().optional();
const Metrics = z.object({
  calories_kcal: measure,
  distance_millimeters: measure,
  average_heart_rate_beats_per_minute: measure,
  active_zone_minutes: measure,
  heart_rate_zone_durations: z
    .object({
      light_time: z.string().optional(),
      moderate_time: z.string().optional(),
      vigorous_time: z.string().optional(),
      peak_time: z.string().optional(),
    })
    .optional(),
  steps: measure,
  elevation_gain_millimeters: measure,
  average_pace_seconds_per_meter: measure,
});
const Split = z.object({
  split_type: z.string().optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  active_duration: z.string().optional(),
  metrics_summary: Metrics.default({}),
});
const Workout = Split.extend({
  start: z.string(),
  end: z.string(),
  exercise_type: z.string().optional(),
  display_name: z.string().optional(),
  notes: z.string().optional(),
  splits: z.array(Split).default([]),
});

const grams = z.object({ grams: count }).optional();
const gramsSum = z.object({ grams_sum: count }).optional();
const NutritionDay = z.object({
  energy: z.object({ kcal_sum: count }).optional(),
  total_carbohydrate: gramsSum,
  total_fat: gramsSum,
  nutrients: z.array(z.object({ nutrient: z.string(), quantity: gramsSum })).default([]),
});
const NutritionEntry = z.object({
  start: z.string(),
  meal_type: z.string().optional(),
  food_display_name: z.string().optional(),
  energy: z.object({ kcal: count }).optional(),
  total_carbohydrate: grams,
  total_fat: grams,
  nutrients: z.array(z.object({ nutrient: z.string(), quantity: grams })).default([]),
});
const WaterDay = z.object({ amount_consumed: z.object({ milliliters_sum: count }).optional() });

/** [Google's nutrient, output field, factor from grams] */
const NUTRIENTS = [
  ["PROTEIN", "protein_g", 1],
  ["DIETARY_FIBER", "fibre_g", 1],
  ["SUGAR", "sugar_g", 1],
  ["SODIUM", "sodium_mg", 1000],
] as const;

function nutrients(list: { nutrient: string; grams?: number }[]) {
  return Object.fromEntries(
    NUTRIENTS.flatMap(([nutrient, field, factor]) => {
      const found = list.find((n) => n.nutrient === nutrient)?.grams;
      return found === undefined ? [] : [[field, round(found * factor, factor === 1 ? 1 : 0)]];
    }),
  );
}

function isZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export function reason(error: unknown): string {
  if (error instanceof UserError) return error.message;
  console.error(error);
  if (error instanceof z.ZodError) return "Google returned data this server does not understand.";
  return "The request failed inside fitbit-mcp. Try again.";
}

/** Runs independent parts. Failed ones are listed, and only all failing fails the call. */
async function parts<Name extends string>(tasks: [Name, () => Promise<unknown>][]) {
  const results = await Promise.allSettled(tasks.map(([, run]) => run()));
  const done: [Name, unknown][] = [];
  const unavailable: { name: Name; reason: string }[] = [];
  results.forEach((result, i) => {
    const name = tasks[i]![0];
    if (result.status === "fulfilled") done.push([name, result.value]);
    else unavailable.push({ name, reason: reason(result.reason) });
  });
  const failed = results.find((r) => r.status === "rejected");
  if (failed && !done.length) throw failed.reason;
  return { done, unavailable };
}

const dates = (from: string, to: string) => Array.from({ length: daysBetween(from, to) + 1 }, (_, i) => addDays(from, i));
const minutes = (duration: string | undefined) => (duration === undefined ? undefined : round(seconds(duration) / 60));
const km = (millimeters: number | undefined) => (millimeters === undefined ? undefined : round(millimeters / 1e6, 2));
const lower = (value: string | undefined) => value?.toLowerCase();

/** The fields a workout and its splits share. */
function effort(split: z.output<typeof Split>) {
  const m = split.metrics_summary;
  const distance = km(m.distance_millimeters);
  const perKm = m.average_pace_seconds_per_meter
    ? m.average_pace_seconds_per_meter * 1000
    : seconds(split.active_duration) / (distance || Infinity);
  const pace = distance && perKm ? Math.round(perKm) : undefined;
  return {
    active_minutes: minutes(split.active_duration),
    calories_kcal: m.calories_kcal === undefined ? undefined : round(m.calories_kcal),
    distance_km: distance,
    avg_heart_rate_bpm: m.average_heart_rate_beats_per_minute,
    pace_min_per_km: pace ? `${Math.floor(pace / 60)}:${String(pace % 60).padStart(2, "0")}` : undefined,
  };
}

export class Health {
  private zone?: { name: string; until: number };

  constructor(
    private base: string,
    private auth: TokenSource,
  ) {}

  private api(): Api {
    return new Api(this.base, this.auth);
  }

  private async settings(api: Api) {
    const settings = Settings.parse(await api.get("settings", "settings"));
    const name = settings.timeZone;
    if (name && isZone(name)) this.zone = { name, until: Date.now() + ZONE_TTL_MS };
    return settings;
  }

  private async timeZone(api: Api): Promise<string> {
    if (this.zone && Date.now() < this.zone.until) return this.zone.name;
    try {
      await this.settings(api);
    } catch (error) {
      if (!(error instanceof MissingScope)) throw error;
    }
    return this.zone?.name ?? SERVER_ZONE;
  }

  private async range(api: Api, { from, to }: Range, maxDays: number) {
    const zone = await this.timeZone(api);
    const now = today(zone);
    const range = { from: from ?? now, to: to ?? now };
    const days = daysBetween(range.from, range.to) + 1;
    if (days < 1) throw new UserError("`to` is before `from`. Both default to today, so pass both dates.");
    if (days > maxDays)
      throw new UserError(`The range is ${days} days and the limit is ${maxDays}. Ask for a shorter range, or several.`);
    return { ...range, zone, now };
  }

  /** Records of a type between two civil dates, compacted to local times. */
  private async records(api: Api, name: TypeName, from: string, to: string, zone: string, limit?: number) {
    const type: DataType = DATA_TYPES[name];
    const query = type.lowerBoundOnly
      ? {
          since: new Date(zonedToUtc(from, "00:00", zone)).toISOString(),
          keep: (value: unknown) => (compact(value) as { start: string }).start.slice(0, 10) <= to,
        }
      : { since: from, before: addDays(to, 1) };
    const { values, truncated } = await api.records(name, { ...query, limit });
    return { values: values.map((value) => compact(value) as Record<string, unknown>), truncated };
  }

  async profile() {
    const api = this.api();
    const { done, unavailable } = await parts([
      [
        "profile",
        async () => {
          const profile = Profile.parse(await api.get("profile", "profile"));
          const since = profile.membershipStartDate;
          return { age: profile.age, member_since: since && dateString(since) };
        },
      ],
      [
        "settings",
        async () => {
          const settings = await this.settings(api);
          return {
            timezone: settings.timeZone || undefined,
            units: present(
              Object.fromEntries(
                UNITS.map((u) => {
                  const value = settings[`${u}Unit`];
                  return [u, value?.endsWith("UNSPECIFIED") ? undefined : lower(value?.replace(/^.*?_UNIT_/, ""))];
                }),
              ),
            ),
          };
        },
      ],
      [
        "devices",
        async () => {
          const zone = await this.timeZone(api);
          const devices = (await api.pairedDevices()).map((raw) => {
            const d = Device.parse(raw);
            return {
              name: d.deviceVersion,
              type: lower(d.deviceType),
              battery_percent: d.batteryLevel,
              battery_status: d.batteryStatus,
              last_sync: d.lastSyncTime && inZone(d.lastSyncTime, zone),
            };
          });
          return { devices };
        },
      ],
    ]);
    return {
      ...Object.assign({}, ...done.map(([, fields]) => fields)),
      ...(unavailable.length && { unavailable: unavailable.map(({ name, reason }) => ({ part: name, reason })) }),
    };
  }

  async dailySummary(input: Range & { metrics?: MetricName[] }) {
    const api = this.api();
    const { from, to, zone, now } = await this.range(api, input, 92);
    const names = input.metrics?.length ? [...new Set(input.metrics)] : METRIC_NAMES;

    // Metrics that share a data type share its requests.
    const cache = new Map<TypeName, Promise<Map<string, unknown[]>>>();
    const byDate = async (type: TypeName) => {
      const entries =
        DATA_TYPES[type].rollup === "none"
          ? (await this.records(api, type, from, to, zone)).values.map((v) => ({
              // Daily records carry their date. Sleep belongs to the day it ends.
              date: (v.date ?? String(v.end).slice(0, 10)) as string,
              value: v as unknown,
            }))
          : (await api.dailyRollup(type, from, to)).map(({ date, value }) => ({ date, value: compact(value) }));
      const map = new Map<string, unknown[]>();
      for (const { date, value } of entries) map.set(date, [...(map.get(date) ?? []), value]);
      return map;
    };

    const { done, unavailable } = await parts(
      names.map((name) => [
        name,
        async () => {
          const { type, read } = METRICS[name];
          if (!cache.has(type)) cache.set(type, byDate(type));
          const map = await cache.get(type)!;
          return new Map(dates(from, to).map((date) => [date, read(map.get(date) ?? [])]));
        },
      ]),
    );

    return {
      timezone: zone,
      days: dates(from, to).map((date) => ({
        date,
        ...(date === now && { partial: true }),
        ...Object.assign({}, ...done.map(([, days]) => (days as Map<string, object | undefined>).get(date))),
      })),
      ...(unavailable.length && { unavailable: unavailable.map(({ name, reason }) => ({ metric: name, reason })) }),
    };
  }

  async sleep({ include_stages, ...input }: Range & { include_stages?: boolean }) {
    const api = this.api();
    const { from, to, zone } = await this.range(api, input, 31);
    const { values } = await this.records(api, "sleep", from, to, zone);
    const sleeps = values.map((value) => {
      const night = Night.parse(value);
      const s = night.summary;
      return {
        date: night.end.slice(0, 10),
        start: night.start,
        end: night.end,
        is_main: night.metadata?.main_sleep ?? false,
        is_nap: night.metadata?.nap ?? false,
        ...(s && {
          minutes_asleep: s.minutes_asleep,
          minutes_awake: s.minutes_awake,
          minutes_in_bed: s.minutes_in_sleep_period,
          minutes_to_fall_asleep: s.minutes_to_fall_asleep,
          efficiency_percent: s.minutes_in_sleep_period
            ? round((s.minutes_asleep / s.minutes_in_sleep_period) * 100)
            : undefined,
          stages: s.stages_summary.map((t) => ({ stage: t.type.toLowerCase(), minutes: t.minutes, count: t.count })),
        }),
        ...(include_stages && {
          timeline: night.stages.map((t) => ({ stage: t.type.toLowerCase(), start: t.start, end: t.end })),
        }),
      };
    });
    return { timezone: zone, sleeps };
  }

  async workouts({ type, include_splits, ...input }: Range & { type?: string; include_splits?: boolean }) {
    const api = this.api();
    const { from, to, zone } = await this.range(api, input, 92);
    const { values } = await this.records(api, "exercise", from, to, zone);
    const wanted = type?.trim().toLowerCase();
    const workouts = values
      .map((value) => Workout.parse(value))
      .filter((w) => !wanted || [w.exercise_type, w.display_name].some((n) => n?.toLowerCase() === wanted))
      .map((w) => {
        const m = w.metrics_summary;
        const zones = m.heart_rate_zone_durations;
        return {
          name: w.display_name,
          type: w.exercise_type,
          start: w.start,
          end: w.end,
          ...effort(w),
          active_zone_minutes: m.active_zone_minutes,
          heart_rate_zone_minutes:
            zones &&
            present({
              light: minutes(zones.light_time),
              moderate: minutes(zones.moderate_time),
              vigorous: minutes(zones.vigorous_time),
              peak: minutes(zones.peak_time),
            }),
          steps: m.steps,
          elevation_gain_m: m.elevation_gain_millimeters === undefined ? undefined : round(m.elevation_gain_millimeters / 1000, 1),
          notes: w.notes,
          ...(include_splits && {
            splits: w.splits.map((s) => ({ type: lower(s.split_type), start: s.start, end: s.end, ...effort(s) })),
          }),
        };
      });
    return { timezone: zone, workouts };
  }

  async intraday(input: {
    metric: MetricName;
    date?: string;
    start_time?: string;
    end_time?: string;
    window_minutes: number;
  }) {
    const api = this.api();
    const zone = await this.timeZone(api);
    const date = input.date ?? today(zone);
    const { start_time = "00:00", end_time = "24:00", window_minutes } = input;
    const start = zonedToUtc(date, start_time, zone);
    const end = zonedToUtc(date, end_time, zone);
    if (end <= start) throw new UserError("`end_time` must be after `start_time`.");
    const length = (end - start) / 60_000;
    if (Math.ceil(length / window_minutes) > 300)
      throw new UserError(
        `That is ${Math.ceil(length / window_minutes)} windows and the limit is 300. Use window_minutes of at least ${Math.ceil(length / 300)}, or a shorter time span.`,
      );
    const { type, read } = METRICS[input.metric];
    const windows = await api.rollup(type, start, end, window_minutes * 60);
    return {
      date,
      timezone: zone,
      window_minutes,
      windows: windows.flatMap(({ start, value }) => {
        const fields = read([compact(value)]);
        return fields ? [{ start: inZoneWithOffset(start, zone), ...fields }] : [];
      }),
    };
  }

  async nutrition({ include_entries, ...input }: Range & { include_entries?: boolean }) {
    const api = this.api();
    const { from, to, zone, now } = await this.range(api, input, 31);
    const [food, water, entries] = await Promise.all([
      api.dailyRollup("nutrition-log", from, to),
      api.dailyRollup("hydration-log", from, to),
      include_entries ? this.records(api, "nutrition-log", from, to, zone) : undefined,
    ]);
    const days = dates(from, to).map((date) => {
      const eaten = food.find((f) => f.date === date);
      const drunk = water.find((w) => w.date === date);
      const n = eaten && NutritionDay.parse(compact(eaten.value));
      const ml = drunk && WaterDay.parse(compact(drunk.value)).amount_consumed?.milliliters_sum;
      return {
        date,
        ...(date === now && { partial: true }),
        ...(n && {
          calories_kcal: n.energy && round(n.energy.kcal_sum),
          carbs_g: n.total_carbohydrate && round(n.total_carbohydrate.grams_sum, 1),
          fat_g: n.total_fat && round(n.total_fat.grams_sum, 1),
          ...nutrients(n.nutrients.map((x) => ({ nutrient: x.nutrient, grams: x.quantity?.grams_sum }))),
        }),
        water_ml: ml === undefined ? undefined : round(ml),
      };
    });
    return {
      timezone: zone,
      days,
      ...(entries && {
        entries: entries.values.map((value) => {
          const e = NutritionEntry.parse(value);
          return {
            time: e.start,
            meal: lower(e.meal_type),
            food: e.food_display_name,
            calories_kcal: e.energy && round(e.energy.kcal),
            carbs_g: e.total_carbohydrate && round(e.total_carbohydrate.grams, 1),
            fat_g: e.total_fat && round(e.total_fat.grams, 1),
            ...nutrients(e.nutrients.map((x) => ({ nutrient: x.nutrient, grams: x.quantity?.grams }))),
          };
        }),
      }),
    };
  }

  async query({ data_type, limit, ...input }: Range & { data_type: TypeName; limit: number }) {
    const api = this.api();
    const { from, to, zone } = await this.range(api, input, 92);
    const { values, truncated } = await this.records(api, data_type, from, to, zone, limit);
    return {
      data_type,
      timezone: zone,
      records: values,
      ...(truncated && {
        truncated: true,
        hint: `Only the newest ${limit} records are shown. Narrow the dates or raise limit for the rest.`,
      }),
    };
  }
}
