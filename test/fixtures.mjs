// Google responses for the fake server. scripts/check-schema.mjs checks them against Google's API definition.
const date = (iso) => {
  const [year, month, day] = iso.slice(0, 10).split("-").map(Number);
  return { year, month, day };
};
const HOUR = 3_600_000;
const utc = (local, offset) => new Date(Date.parse(`${local}:00Z`) - offset * HOUR).toISOString().replace(".000Z", "Z");

/** `start` and `end` are local, as "YYYY-MM-DDTHH:mm". */
export const interval = (start, end, offset = 1) => ({
  startTime: utc(start, offset),
  startUtcOffset: `${offset * 3600}s`,
  endTime: utc(end, offset),
  endUtcOffset: `${offset * 3600}s`,
});
export const sampleTime = (local, offset = 1) => ({ physicalTime: utc(local, offset), utcOffset: `${offset * 3600}s` });

export const night = (start, end, over = {}) => ({
  interval: interval(start, end),
  type: "STAGES",
  stages: [
    { ...interval(start, end), type: "LIGHT", createTime: "2031-01-10T07:00:00Z", updateTime: "2031-01-10T07:00:00Z" },
  ],
  metadata: { processed: true, externalId: "secret-external-id", mainSleep: true },
  summary: {
    minutesInSleepPeriod: "480",
    minutesAsleep: "432",
    minutesAwake: "48",
    minutesToFallAsleep: "0",
    stagesSummary: [{ type: "LIGHT", minutes: "300", count: "12" }, { type: "DEEP", minutes: "132", count: "4" }],
  },
  ...over,
});

export const workout = (start, end, over = {}) => ({
  interval: interval(start, end),
  exerciseType: "RUNNING",
  displayName: "Run",
  activeDuration: "1800s",
  metricsSummary: {
    caloriesKcal: 310.4,
    distanceMillimeters: 5_000_000,
    steps: "5200",
    averageHeartRateBeatsPerMinute: "151",
    averagePaceSecondsPerMeter: 0.36,
    activeZoneMinutes: "44",
    elevationGainMillimeters: 21_500,
    heartRateZoneDurations: { lightTime: "300s", moderateTime: "600s", vigorousTime: "900s", peakTime: "0s" },
  },
  splits: [
    {
      ...interval(start, end),
      splitType: "DISTANCE",
      activeDuration: "360s",
      metricsSummary: { distanceMillimeters: 1_000_000, averagePaceSecondsPerMeter: 0.36 },
    },
  ],
  ...over,
});

/** Record values by data type. */
export const records = {
  sleep: [
    night("2031-01-08T23:30", "2031-01-09T07:30"),
    night("2031-01-09T23:30", "2031-01-10T07:30"),
    night("2031-01-10T14:00", "2031-01-10T14:30", {
      metadata: { processed: true, nap: true },
      summary: { minutesInSleepPeriod: "30", minutesAsleep: "25", minutesAwake: "5" },
    }),
  ],
  exercise: [
    workout("2031-01-09T18:00", "2031-01-09T18:35"),
    workout("2031-01-10T09:00", "2031-01-10T10:00", {
      exerciseType: "CROSSFIT",
      displayName: "CrossFit",
      metricsSummary: { caloriesKcal: 500 },
      splits: [],
      notes: "2031",
    }),
  ],
  "daily-resting-heart-rate": [
    { date: date("2031-01-09"), beatsPerMinute: "55" },
    { date: date("2031-01-10"), beatsPerMinute: "54", dailyRestingHeartRateMetadata: { calculationMethod: "WITH_SLEEP" } },
  ],
  "daily-heart-rate-variability": [{ date: date("2031-01-10"), averageHeartRateVariabilityMilliseconds: 50.25 }],
  "daily-oxygen-saturation": [
    { date: date("2031-01-10"), averagePercentage: 96.04, lowerBoundPercentage: 93, upperBoundPercentage: 98 },
  ],
  "daily-respiratory-rate": [{ date: date("2031-01-10"), breathsPerMinute: 13.5 }],
  "daily-sleep-temperature-derivations": [
    // Google really sends "NaN" until it knows the baseline.
    { date: date("2031-01-09"), nightlyTemperatureCelsius: 34.4, baselineTemperatureCelsius: "NaN" },
    { date: date("2031-01-10"), nightlyTemperatureCelsius: 34.5, baselineTemperatureCelsius: 34.25 },
  ],
  "daily-vo2-max": [{ date: date("2031-01-10"), vo2Max: 47.26, cardioFitnessLevel: "GOOD", estimated: true }],
  weight: [{ sampleTime: sampleTime("2031-01-10T08:00"), weightGrams: 80_250, notes: "after run" }],
  "heart-rate": Array.from({ length: 5 }, (_, i) => ({
    sampleTime: { physicalTime: `2031-01-10T10:00:${i}0Z`, utcOffset: "3600s" },
    beatsPerMinute: String(70 + i),
  })),
  electrocardiogram: [
    {
      interval: interval("2031-01-10T12:00", "2031-01-10T12:01"),
      resultClassification: "NORMAL_SINUS_RHYTHM",
      beatsPerMinuteAvg: "64",
      waveformSamples: [1, 2, 3],
    },
    { interval: interval("2031-01-12T12:00", "2031-01-12T12:01"), resultClassification: "INCONCLUSIVE" },
  ],
  "nutrition-log": [
    {
      interval: interval("2031-01-10T12:30", "2031-01-10T12:31"),
      mealType: "LUNCH",
      foodDisplayName: "Soup",
      energy: { kcal: 250 },
      totalCarbohydrate: { grams: 20 },
      nutrients: [{ nutrient: "PROTEIN", quantity: { grams: 12.34 } }],
    },
  ],
};

/** Daily rollup values by data type and day. */
export const daily = {
  // Worn all day on the 9th without a single step. Not worn on the 8th.
  steps: { "2031-01-09": {}, "2031-01-10": { countSum: "9120" } },
  distance: { "2031-01-10": { millimetersSum: "6004000" } },
  floors: { "2031-01-10": { countSum: "4" } },
  "total-calories": { "2031-01-10": { kcalSum: 2499.6 } },
  "active-energy-burned": { "2031-01-10": { kcalSum: 600.2 } },
  "active-zone-minutes": { "2031-01-10": { sumInFatBurnHeartZone: "10", sumInCardioHeartZone: "5" } },
  "active-minutes": {
    "2031-01-10": { activeMinutesRollupByActivityLevel: [{ activityLevel: "LIGHT", activeMinutesSum: "100" }] },
  },
  "heart-rate": { "2031-01-10": { beatsPerMinuteAvg: 75.4, beatsPerMinuteMin: 50, beatsPerMinuteMax: 150 } },
  weight: { "2031-01-10": { weightGramsAvg: 80_250 } },
  "body-fat": { "2031-01-10": { bodyFatPercentageAvg: 18.04 } },
  "nutrition-log": {
    "2031-01-10": {
      energy: { kcalSum: 2100.4 },
      totalCarbohydrate: { gramsSum: 220 },
      totalFat: { gramsSum: 70.25 },
      nutrients: [
        { nutrient: "PROTEIN", quantity: { gramsSum: 130 } },
        { nutrient: "SODIUM", quantity: { gramsSum: 1.5 } },
      ],
    },
  },
  "hydration-log": { "2031-01-10": { amountConsumed: { millilitersSum: 1500 } } },
};

export const profile = { name: "users/123456789/profile", age: 40, membershipStartDate: date("2020-05-04") };
export const settings = {
  name: "users/123456789/settings",
  timeZone: "Europe/Brussels",
  distanceUnit: "DISTANCE_UNIT_KILOMETERS",
  weightUnit: "WEIGHT_UNIT_KILOGRAMS",
};
export const devices = [
  {
    name: "users/123456789/pairedDevices/987",
    deviceVersion: "Charge 6",
    deviceType: "TRACKER",
    batteryLevel: 80,
    batteryStatus: "High",
    macAddress: "AABBCCDDEEFF",
    lastSyncTime: "2031-01-10T11:00:00Z",
  },
];
export const identity = { name: "users/me/identity", healthUserId: "123456789", legacyUserId: "ABC123" };
