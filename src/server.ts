import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { TokenSource } from "./auth.js";
import { Health, reason } from "./health.js";
import { INTRADAY_METRICS, METRIC_NAMES } from "./metrics.js";
import { RECORD_TYPES, type TypeName } from "./types.js";

const date = z.iso.date().describe("YYYY-MM-DD in the user's timezone");
const range = { from: date.optional().describe("First day, default today"), to: date.optional().describe("Last day, inclusive, default today") };
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");

const INSTRUCTIONS =
  "Read-only Fitbit and Google Health data. A missing value or day means no data, not zero: the device may not have been worn or has not synced. " +
  "Check get_profile for the last sync before drawing conclusions from old or empty data. " +
  "Google's sleep score, readiness score and cardio load are not in the API. Never present your own estimate as Google's score.";

/** Builds the use cases once. The returned factory makes a server per connection or request. */
export function createServerFactory(apiUrl: string, auth: TokenSource, version: string): () => McpServer {
  const health = new Health(apiUrl, auth);

  return () => {
    const server = new McpServer({ name: "fitbit-mcp", version }, { instructions: INSTRUCTIONS });

    function tool<Shape extends z.ZodRawShape>(
      name: string,
      description: string,
      shape: Shape,
      run: (args: z.output<z.ZodObject<Shape>>) => Promise<object>,
    ) {
      const handler = async (args: unknown) => {
        try {
          // Round trip so that absent values are absent from both forms of the result.
          const text = JSON.stringify(await run(args as z.output<z.ZodObject<Shape>>));
          return { content: [{ type: "text" as const, text }], structuredContent: JSON.parse(text) as Record<string, unknown> };
        } catch (error) {
          return { content: [{ type: "text" as const, text: reason(error) }], isError: true };
        }
      };
      const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
      server.registerTool(name, { description, annotations, inputSchema: z.object(shape) }, handler);
    }

    tool(
      "get_profile",
      "Age, member since, timezone, preferred units and paired devices with battery and last sync. Old or missing data usually means the watch has not synced, so check last_sync.",
      {},
      () => health.profile(),
    );
    tool(
      "get_daily_summary",
      "One row per day, at most 92 days: activity, heart, sleep minutes and body metrics. Missing values mean no data, not zero. Today's row is partial. Metrics that could not be read are listed under unavailable. There is no sleep score, readiness or cardio load in the API, so do not present an estimate as Google's.",
      { ...range, metrics: z.array(z.enum(METRIC_NAMES)).optional().describe("Only these. Fewer metrics means fewer requests") },
      (args) => health.dailySummary(args),
    );
    tool(
      "get_sleep",
      "Sleep sessions by the date you woke up, at most 31 days, with minutes per stage. is_main marks the night, is_nap a nap. Google's sleep score is not available, so do not present an estimate as Google's.",
      { ...range, include_stages: z.boolean().optional().describe("Add the stage timeline") },
      (args) => health.sleep(args),
    );
    tool(
      "list_workouts",
      "Recorded exercise sessions, at most 92 days, oldest first: duration, calories, distance, pace and heart-rate zones.",
      {
        ...range,
        type: z.string().optional().describe("Exercise type or name, any case, for example RUNNING"),
        include_splits: z.boolean().optional(),
      },
      (args) => health.workouts(args),
    );
    tool(
      "get_intraday",
      "One metric through one day in fixed windows, at most 300 windows. Windows without data are left out, which does not mean zero.",
      {
        metric: z.enum(INTRADAY_METRICS),
        date: date.optional().describe("Default today"),
        start_time: clock.optional().describe("Local HH:MM, default 00:00"),
        end_time: clock.or(z.literal("24:00")).optional().describe("Local HH:MM, default 24:00"),
        window_minutes: z.number().int().min(1).max(1440).default(60),
      },
      (args) => health.intraday(args),
    );
    tool(
      "get_nutrition",
      "Logged food and water per day, at most 31 days. Days without logs have no values, which does not mean nothing was eaten.",
      { ...range, include_entries: z.boolean().optional().describe("Add each food entry with its meal") },
      (args) => health.nutrition(args),
    );
    tool(
      "query_data",
      "Raw records of one data type, at most 92 days, for what the other tools do not show: the weight log, height, HRV and SpO2 samples, VO2 max history, blood glucose, core temperature, daily heart-rate zones, ECG readings and irregular rhythm notifications. Keeps the newest records when there are more than limit.",
      {
        data_type: z.enum(RECORD_TYPES as [TypeName, ...TypeName[]]),
        ...range,
        limit: z.number().int().min(1).max(1000).default(100),
      },
      (args) => health.query(args),
    );

    return server;
  };
}
