/** The metrics of the daily summary and the intraday view. Where each one comes from is in the registry. */
import { z } from "zod";
import { present, round } from "./format.js";
import type { TypeName } from "./types.js";

export interface Metric {
  type: TypeName;
  /** Takes the compacted records or rollup values of one day or window. */
  read(values: unknown[]): Record<string, unknown> | undefined;
}

// A count left out of an existing value is zero. A missing measurement stays missing.
const count = z.number().default(0);
const measure = z.number().optional();

const rounded = (value: number | undefined, digits = 0) => (value === undefined ? undefined : round(value, digits));

function first<Shape extends z.ZodRawShape>(
  type: TypeName,
  shape: Shape,
  fields: (value: z.output<z.ZodObject<Shape>>) => Record<string, unknown>,
): Metric {
  const schema = z.object(shape);
  return { type, read: ([value]) => (value === undefined ? undefined : present(fields(schema.parse(value)))) };
}

const Sleep = z.object({
  summary: z.object({ minutes_asleep: count }).optional(),
  metadata: z.object({ main_sleep: z.boolean().default(false), nap: z.boolean().default(false) }).default({ main_sleep: false, nap: false }),
});

function sleepMinutes(field: string, flag: "main_sleep" | "nap"): Metric {
  return {
    type: "sleep",
    read(values) {
      const summaries = values.map((v) => Sleep.parse(v)).flatMap((s) => (s.metadata[flag] && s.summary ? [s.summary] : []));
      return summaries.length ? { [field]: summaries.reduce((sum, s) => sum + s.minutes_asleep, 0) } : undefined;
    },
  };
}

export const METRICS = {
  steps: first("steps", { count_sum: count }, (v) => ({ steps: v.count_sum })),
  distance_km: first("distance", { millimeters_sum: count }, (v) => ({ distance_km: round(v.millimeters_sum / 1e6, 2) })),
  floors: first("floors", { count_sum: count }, (v) => ({ floors: v.count_sum })),
  calories: first("total-calories", { kcal_sum: count }, (v) => ({ calories_kcal: round(v.kcal_sum) })),
  active_calories: first("active-energy-burned", { kcal_sum: count }, (v) => ({ active_calories_kcal: round(v.kcal_sum) })),
  active_zone_minutes: first(
    "active-zone-minutes",
    { sum_in_fat_burn_heart_zone: count, sum_in_cardio_heart_zone: count, sum_in_peak_heart_zone: count },
    ({ sum_in_fat_burn_heart_zone: fat_burn, sum_in_cardio_heart_zone: cardio, sum_in_peak_heart_zone: peak }) => ({
      active_zone_minutes: { total: fat_burn + cardio + peak, fat_burn, cardio, peak },
    }),
  ),
  active_minutes: first(
    "active-minutes",
    {
      active_minutes_rollup_by_activity_level: z
        .array(z.object({ activity_level: z.string(), active_minutes_sum: count }))
        .default([]),
    },
    (v) => ({
      active_minutes: Object.fromEntries(
        ["light", "moderate", "vigorous"].map((level) => [
          level,
          v.active_minutes_rollup_by_activity_level.find((l) => l.activity_level === level.toUpperCase())
            ?.active_minutes_sum ?? 0,
        ]),
      ),
    }),
  ),
  resting_heart_rate: first("daily-resting-heart-rate", { beats_per_minute: measure }, (v) => ({
    resting_heart_rate_bpm: v.beats_per_minute,
  })),
  heart_rate: first(
    "heart-rate",
    { beats_per_minute_avg: measure, beats_per_minute_min: measure, beats_per_minute_max: measure },
    (v) => ({
      heart_rate_bpm: present({
        avg: rounded(v.beats_per_minute_avg),
        min: rounded(v.beats_per_minute_min),
        max: rounded(v.beats_per_minute_max),
      }),
    }),
  ),
  hrv_ms: first("daily-heart-rate-variability", { average_heart_rate_variability_milliseconds: measure }, (v) => ({
    hrv_ms: rounded(v.average_heart_rate_variability_milliseconds, 1),
  })),
  spo2_percent: first(
    "daily-oxygen-saturation",
    { average_percentage: measure, lower_bound_percentage: measure, upper_bound_percentage: measure },
    (v) => ({
      spo2_percent: present({
        avg: rounded(v.average_percentage, 1),
        low: rounded(v.lower_bound_percentage, 1),
        high: rounded(v.upper_bound_percentage, 1),
      }),
    }),
  ),
  breathing_rate: first("daily-respiratory-rate", { breaths_per_minute: measure }, (v) => ({
    breathing_rate_per_minute: rounded(v.breaths_per_minute, 1),
  })),
  skin_temperature: first(
    "daily-sleep-temperature-derivations",
    { nightly_temperature_celsius: measure, baseline_temperature_celsius: measure },
    ({ nightly_temperature_celsius: nightly, baseline_temperature_celsius: baseline }) => ({
      skin_temperature_c: present({
        nightly: rounded(nightly, 2),
        baseline: rounded(baseline, 2),
        difference: nightly === undefined || baseline === undefined ? undefined : round(nightly - baseline, 2),
      }),
    }),
  ),
  vo2_max: first("daily-vo2-max", { vo2_max: measure, cardio_fitness_level: z.string().optional() }, (v) => ({
    vo2_max: present({ ml_per_kg_min: rounded(v.vo2_max, 1), fitness_level: v.cardio_fitness_level?.toLowerCase() }),
  })),
  sleep_minutes: sleepMinutes("sleep_minutes", "main_sleep"),
  nap_minutes: sleepMinutes("nap_minutes", "nap"),
  weight_kg: first("weight", { weight_grams_avg: measure }, (v) => ({
    weight_kg: v.weight_grams_avg === undefined ? undefined : round(v.weight_grams_avg / 1000, 1),
  })),
  body_fat_percent: first("body-fat", { body_fat_percentage_avg: measure }, (v) => ({
    body_fat_percent: rounded(v.body_fat_percentage_avg, 1),
  })),
} satisfies Record<string, Metric>;

export type MetricName = keyof typeof METRICS;
export const METRIC_NAMES = Object.keys(METRICS) as MetricName[];
export const INTRADAY_METRICS = [
  "steps",
  "heart_rate",
  "calories",
  "active_calories",
  "distance_km",
  "floors",
  "active_zone_minutes",
] as const satisfies readonly MetricName[];
