/** Every request is built from this registry. Mirrors the tables in docs/API.md. */

export type Kind = "interval" | "sample" | "daily" | "session";

export type Scope =
  | "activity_and_fitness"
  | "health_metrics_and_measurements"
  | "sleep"
  | "nutrition"
  | "ecg"
  | "irn";

export interface DataType {
  kind: Kind;
  records: "reconcile" | "list" | "none";
  /** Most days one rollup request may cover. */
  rollup: "none" | 14 | 90;
  pageSize: number;
  /** What follows the type name in a filter. */
  filter: string;
  scope: Scope;
  /** The filter takes a physical time and no upper bound. */
  lowerBoundOnly?: boolean;
}

const FILTER: Record<Kind, string> = {
  interval: "interval.civil_start_time",
  sample: "sample_time.civil_time",
  daily: "date",
  session: "interval.civil_start_time",
};

function type(kind: Kind, records: DataType["records"], rollup: DataType["rollup"], scope: Scope, over: Partial<DataType> = {}): DataType {
  return { kind, records, rollup, scope, pageSize: 10_000, filter: FILTER[kind], ...over };
}

const activity: Scope = "activity_and_fitness";
const health: Scope = "health_metrics_and_measurements";

export const DATA_TYPES = {
  "active-energy-burned": type("interval", "reconcile", 90, activity),
  "active-minutes": type("interval", "reconcile", 14, activity),
  "active-zone-minutes": type("interval", "reconcile", 90, activity),
  altitude: type("interval", "reconcile", 90, activity),
  distance: type("interval", "reconcile", 90, activity),
  floors: type("interval", "reconcile", 90, activity),
  "sedentary-period": type("interval", "reconcile", 90, activity),
  steps: type("interval", "reconcile", 90, activity),
  "swim-lengths-data": type("interval", "reconcile", 90, activity),
  "time-in-heart-rate-zone": type("interval", "reconcile", 90, activity),
  "activity-level": type("interval", "reconcile", "none", activity),
  "calories-in-heart-rate-zone": type("interval", "none", 14, activity),
  "total-calories": type("interval", "none", 14, activity),
  "blood-glucose": type("sample", "reconcile", 90, health),
  "body-fat": type("sample", "reconcile", 90, health),
  "core-body-temperature": type("sample", "reconcile", 90, health),
  "heart-rate": type("sample", "reconcile", 14, health),
  "run-vo2-max": type("sample", "reconcile", 90, activity),
  weight: type("sample", "reconcile", 90, health),
  "heart-rate-variability": type("sample", "reconcile", "none", health),
  height: type("sample", "reconcile", "none", health),
  "oxygen-saturation": type("sample", "reconcile", "none", health),
  "respiratory-rate-sleep-summary": type("sample", "reconcile", "none", health),
  "vo2-max": type("sample", "reconcile", "none", activity),
  "daily-heart-rate-variability": type("daily", "reconcile", "none", health),
  "daily-heart-rate-zones": type("daily", "reconcile", "none", health),
  "daily-oxygen-saturation": type("daily", "reconcile", "none", health),
  "daily-respiratory-rate": type("daily", "reconcile", "none", health),
  "daily-resting-heart-rate": type("daily", "reconcile", "none", health),
  "daily-sleep-temperature-derivations": type("daily", "reconcile", "none", health),
  "daily-vo2-max": type("daily", "reconcile", "none", activity),
  "hydration-log": type("session", "reconcile", 90, "nutrition"),
  "nutrition-log": type("session", "reconcile", 90, "nutrition"),
  exercise: type("session", "reconcile", "none", activity, { pageSize: 25 }),
  "irregular-rhythm-notification": type("session", "list", "none", "irn"),
  sleep: type("session", "reconcile", "none", "sleep", { pageSize: 25, filter: "interval.civil_end_time" }),
  electrocardiogram: type("session", "list", "none", "ecg", { filter: "interval.start_time", lowerBoundOnly: true }),
} satisfies Record<string, DataType>;

export type TypeName = keyof typeof DATA_TYPES;

export const snakeName = (name: TypeName): string => name.replaceAll("-", "_");
export const camelName = (name: TypeName): string => name.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());

export const RECORD_TYPES = (Object.keys(DATA_TYPES) as TypeName[]).filter((name) => DATA_TYPES[name].records !== "none");
