import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, inZoneWithOffset, zonedToUtc } from "../dist/format.js";
import { SCOPES, setup } from "./fake.mjs";
import { night, workout } from "./fixtures.mjs";

const range = { from: "2031-01-08", to: "2031-01-10" };

test("the daily summary has every metric and keeps zero apart from no data", async (t) => {
  const { connect } = await setup(t);
  const { timezone, days, unavailable } = await (await connect()).ok("get_daily_summary", range);
  assert.equal(timezone, "Europe/Brussels");
  assert.equal(unavailable, undefined);
  const [unworn, still, full] = days;
  assert.deepEqual(unworn, { date: "2031-01-08" });
  assert.deepEqual(still, {
    date: "2031-01-09",
    steps: 0,
    resting_heart_rate_bpm: 55,
    skin_temperature_c: { nightly: 34.4 },
    sleep_minutes: 432,
  });
  assert.deepEqual(full, {
    date: "2031-01-10",
    steps: 9120,
    distance_km: 6,
    floors: 4,
    calories_kcal: 2500,
    active_calories_kcal: 600,
    active_zone_minutes: { total: 15, fat_burn: 10, cardio: 5, peak: 0 },
    active_minutes: { light: 100, moderate: 0, vigorous: 0 },
    resting_heart_rate_bpm: 54,
    heart_rate_bpm: { avg: 75, min: 50, max: 150 },
    hrv_ms: 50.3,
    spo2_percent: { avg: 96, low: 93, high: 98 },
    breathing_rate_per_minute: 13.5,
    skin_temperature_c: { nightly: 34.5, baseline: 34.25, difference: 0.25 },
    vo2_max: { ml_per_kg_min: 47.3, fitness_level: "good" },
    sleep_minutes: 432,
    nap_minutes: 25,
    weight_kg: 80.3,
    body_fat_percent: 18,
  });
});

test("long ranges are split and paged without gaps or repeats", async (t) => {
  const { fake, connect } = await setup(t);
  const from = "2031-01-01";
  const to = addDays(from, 91);
  const all = Array.from({ length: 92 }, (_, i) => addDays(from, i));
  fake.state.daily.steps = Object.fromEntries(all.map((date, i) => [date, { countSum: String(i + 1) }]));
  fake.state.daily["heart-rate"] = Object.fromEntries(all.map((date, i) => [date, { beatsPerMinuteAvg: i + 1 }]));
  const mcp = await connect();
  const { days } = await mcp.ok("get_daily_summary", { from, to, metrics: ["steps", "heart_rate"] });
  assert.deepEqual(
    days.map((d) => [d.date, d.steps, d.heart_rate_bpm.avg]),
    all.map((date, i) => [date, i + 1, i + 1]),
  );
  assert.ok(fake.state.requests.every((r) => /settings|steps|heart-rate/.test(r.path)));
  assert.match(await mcp.fail("get_daily_summary", { from, to: addDays(to, 1) }), /93 days and the limit is 92/);
  assert.match(await mcp.fail("get_daily_summary", { from: to, to: from }), /before `from`/);
});

test("a missing permission costs only its own metrics", async (t) => {
  const { fake, connect } = await setup(t);
  fake.state.scopes = SCOPES.filter((s) => !/sleep|settings/.test(s));
  const mcp = await connect();
  const { timezone, days, unavailable } = await mcp.ok("get_daily_summary", range);
  assert.equal(timezone, "Pacific/Auckland");
  assert.equal(days[2].steps, 9120);
  assert.deepEqual(unavailable.map((u) => u.metric), ["sleep_minutes", "nap_minutes"]);
  assert.match(unavailable[0].reason, /"sleep" permission is missing/);
  assert.match(await mcp.fail("get_sleep", range), /"sleep" permission is missing/);

  const profile = await mcp.ok("get_profile");
  assert.equal(profile.age, 40);
  assert.deepEqual(profile.unavailable.map((u) => u.part), ["settings", "devices"]);
});

test("temporary failures are retried, lasting ones are reported", async (t) => {
  const { fake, connect } = await setup(t);
  const mcp = await connect();
  fake.state.failures = [429, 429];
  assert.equal((await mcp.ok("get_daily_summary", { ...range, metrics: ["steps"] })).days[2].steps, 9120);
  fake.state.failures = [429, 429, 429];
  assert.match(await mcp.fail("get_daily_summary", { ...range, metrics: ["steps"] }), /try later/);
});

test("the profile shows devices and their last sync in local time", async (t) => {
  const { connect } = await setup(t);
  assert.deepEqual(await (await connect()).ok("get_profile"), {
    age: 40,
    member_since: "2020-05-04",
    timezone: "Europe/Brussels",
    units: { distance: "kilometers", weight: "kilograms" },
    devices: [
      { name: "Charge 6", type: "tracker", battery_percent: 80, battery_status: "High", last_sync: "2031-01-10T12:00" },
    ],
  });
});

test("sleep is filed under the day of waking up", async (t) => {
  const { fake, connect } = await setup(t);
  const mcp = await connect();
  const { sleeps } = await mcp.ok("get_sleep", { from: "2031-01-10", to: "2031-01-10", include_stages: true });
  assert.deepEqual(sleeps.map((s) => [s.date, s.start, s.is_main, s.is_nap]), [
    ["2031-01-10", "2031-01-09T23:30", true, false],
    ["2031-01-10", "2031-01-10T14:00", false, true],
  ]);
  assert.equal(sleeps[0].efficiency_percent, 90);
  assert.deepEqual(sleeps[0].stages[1], { stage: "deep", minutes: 132, count: 4 });
  assert.deepEqual(sleeps[0].timeline, [{ stage: "light", start: "2031-01-09T23:30", end: "2031-01-10T07:30" }]);

  // More sessions than fit on one of Google's pages.
  fake.state.records.sleep = Array.from({ length: 30 }, (_, i) => {
    const day = addDays("2031-01-01", i);
    return night(`${day}T01:00`, `${day}T07:00`);
  });
  const month = await mcp.ok("get_sleep", { from: "2031-01-01", to: "2031-01-30" });
  assert.deepEqual(month.sleeps.map((s) => s.date), Array.from({ length: 30 }, (_, i) => addDays("2031-01-01", i)));
});

test("workouts show effort, filter by type and page", async (t) => {
  const { fake, connect } = await setup(t);
  const mcp = await connect();
  const { workouts } = await mcp.ok("list_workouts", { ...range, type: "running", include_splits: true });
  assert.deepEqual(workouts, [
    {
      name: "Run",
      type: "RUNNING",
      start: "2031-01-09T18:00",
      end: "2031-01-09T18:35",
      active_minutes: 30,
      calories_kcal: 310,
      distance_km: 5,
      avg_heart_rate_bpm: 151,
      pace_min_per_km: "6:00",
      active_zone_minutes: 44,
      heart_rate_zone_minutes: { light: 5, moderate: 10, vigorous: 15, peak: 0 },
      steps: 5200,
      elevation_gain_m: 21.5,
      splits: [
        { type: "distance", start: "2031-01-09T18:00", end: "2031-01-09T18:35", active_minutes: 6, distance_km: 1, pace_min_per_km: "6:00" },
      ],
    },
  ]);
  const crossfit = (await mcp.ok("list_workouts", { ...range, type: "CrossFit" })).workouts;
  assert.deepEqual([crossfit.length, crossfit[0].notes, crossfit[0].distance_km], [1, "2031", undefined]);

  fake.state.records.exercise = Array.from({ length: 60 }, (_, i) => {
    const day = addDays("2031-01-01", i);
    return workout(`${day}T10:00`, `${day}T11:00`);
  });
  assert.equal((await mcp.ok("list_workouts", { from: "2031-01-01", to: "2031-03-31" })).workouts.length, 60);
});

test("intraday windows ask for the right instants and answer in local time", async (t) => {
  const { fake, connect } = await setup(t);
  fake.state.windows = [
    { startTime: "2031-01-10T08:00:00Z", value: { countSum: "120" } },
    { startTime: "2031-01-10T09:00:00Z" },
    { startTime: "2031-01-10T10:00:00Z", value: {} },
  ];
  const mcp = await connect();
  const { windows } = await mcp.ok("get_intraday", { metric: "steps", date: "2031-01-10", start_time: "09:00", end_time: "12:00" });
  assert.deepEqual(windows, [
    { start: "2031-01-10T09:00+01:00", steps: 120 },
    { start: "2031-01-10T11:00+01:00", steps: 0 },
  ]);
  const { body } = fake.state.requests.at(-1);
  assert.deepEqual(body.range, { startTime: "2031-01-10T08:00:00.000Z", endTime: "2031-01-10T11:00:00.000Z" });
  assert.equal(body.windowSize, "3600s");
  assert.match(await mcp.fail("get_intraday", { metric: "steps", date: "2031-01-10", window_minutes: 1 }), /at least 5/);
  assert.match(await mcp.fail("get_intraday", { metric: "steps", start_time: "12:00", end_time: "09:00" }), /after `start_time`/);
});

test("days with a clock change have 23 or 25 hours", () => {
  const zone = "Europe/Brussels";
  const hours = (date) => (zonedToUtc(date, "24:00", zone) - zonedToUtc(date, "00:00", zone)) / 3_600_000;
  assert.deepEqual(["2031-03-29", "2031-03-30", "2031-10-26"].map(hours), [24, 23, 25]);
  const at = (date, time) => new Date(zonedToUtc(date, time, zone)).toISOString().slice(11, 16);
  assert.equal(at("2031-03-30", "01:59"), "00:59");
  assert.equal(at("2031-03-30", "02:30"), "01:30");
  assert.equal(at("2031-10-26", "02:30"), "00:30");
  assert.equal(inZoneWithOffset(Date.parse("2031-10-26T00:30:00Z"), zone), "2031-10-26T02:30+02:00");
  assert.equal(inZoneWithOffset(Date.parse("2031-10-26T01:30:00Z"), zone), "2031-10-26T02:30+01:00");
});

test("nutrition shows logged days only", async (t) => {
  const { connect } = await setup(t);
  const { days, entries } = await (await connect()).ok("get_nutrition", { from: "2031-01-09", to: "2031-01-10", include_entries: true });
  assert.deepEqual(days, [
    { date: "2031-01-09" },
    { date: "2031-01-10", calories_kcal: 2100, carbs_g: 220, fat_g: 70.3, protein_g: 130, sodium_mg: 1500, water_ml: 1500 },
  ]);
  assert.deepEqual(entries, [
    { time: "2031-01-10T12:30", meal: "lunch", food: "Soup", calories_kcal: 250, carbs_g: 20, protein_g: 12.3 },
  ]);
});

test("raw records are compact, and a limit keeps the newest", async (t) => {
  const { connect } = await setup(t);
  const mcp = await connect();
  assert.deepEqual((await mcp.ok("query_data", { data_type: "weight", ...range })).records, [
    { time: "2031-01-10T08:00:00", weight_grams: 80250, notes: "after run" },
  ]);
  const heart = await mcp.ok("query_data", { data_type: "heart-rate", ...range, limit: 2 });
  assert.deepEqual(heart.records, [
    { time: "2031-01-10T11:00:30", beats_per_minute: 73 },
    { time: "2031-01-10T11:00:40", beats_per_minute: 74 },
  ]);
  assert.equal(heart.truncated, true);
  assert.equal((await mcp.ok("query_data", { data_type: "heart-rate", ...range, limit: 5 })).truncated, undefined);

  // Google takes no upper bound for ECG, so the reading of the 12th has to be dropped here.
  const ecg = await mcp.ok("query_data", { data_type: "electrocardiogram", ...range });
  assert.deepEqual(ecg.records, [
    { start: "2031-01-10T12:00", end: "2031-01-10T12:01", result_classification: "NORMAL_SINUS_RHYTHM", beats_per_minute_avg: 64 },
  ]);
});

test("every raw data type sends a request Google accepts, and every tool is read-only", async (t) => {
  const { connect } = await setup(t);
  const mcp = await connect();
  const { tools } = await mcp.client.listTools();
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  const types = tools.find((tool) => tool.name === "query_data").inputSchema.properties.data_type.enum;
  assert.equal(types.length, 35);
  await Promise.all(types.map((data_type) => mcp.ok("query_data", { data_type, ...range })));
});
