import { z } from "zod";
import type { TokenSource } from "./auth.js";
import { fetchRetry, UserError } from "./fetch.js";
import { addDays, type CivilDateTime, civilString, daysBetween, googleDate } from "./format.js";
import { camelName, DATA_TYPES, snakeName, type TypeName } from "./types.js";

const ErrorBody = z.object({
  error: z.object({
    message: z.string().default(""),
    details: z.array(z.object({ reason: z.string().optional() })).default([]),
  }),
});

export class MissingScope extends UserError {}

function refusal(status: number, body: unknown, scope: string): UserError {
  const parsed = ErrorBody.safeParse(body);
  if (!parsed.success) return new UserError(`Google returned HTTP ${status}. Try again.`);
  const { message, details } = parsed.data.error;
  const reasons = details.map((d) => d.reason);
  if (reasons.includes("MISSING_OAUTH_SCOPE"))
    return new MissingScope(
      `The "${scope}" permission is missing. Run \`fitbit-mcp login\` again and allow it on the consent screen.`,
    );
  if (reasons.includes("ACCOUNT_NOT_LINKED"))
    return new UserError("This Google account has no Google Health profile. Open the Google Health app and sign in with it.");
  if (reasons.includes("SERVICE_DISABLED"))
    return new UserError(`Enable the Google Health API for your Google Cloud project. Google says: ${message}`);
  return new UserError(`Google refused the request: ${message || `HTTP ${status}`}`);
}

const nextPageToken = z.string().default("");
const RecordPage = z.object({ dataPoints: z.array(z.record(z.string(), z.unknown())).default([]), nextPageToken });
const civil = z.custom<CivilDateTime>((value) => typeof value === "object" && value !== null);
const RollupPage = z.object({
  rollupDataPoints: z.array(z.looseObject({ civilStartTime: civil.optional(), startTime: z.string().optional() })).default([]),
  nextPageToken,
});
const DevicePage = z.object({ pairedDevices: z.array(z.unknown()).default([]), nextPageToken });

type Timed = {
  date?: { year: number; month: number; day: number };
  interval?: { startTime?: string };
  sampleTime?: { physicalTime?: string };
};

/** Sort key of a raw record. */
function recordTime({ date, interval, sampleTime }: Timed): number {
  if (date) return Date.UTC(date.year, date.month - 1, date.day);
  return Date.parse(interval?.startTime ?? sampleTime?.physicalTime ?? "") || 0;
}

export interface RecordQuery {
  /** Inclusive lower bound as written in the filter. */
  since: string;
  /** Exclusive upper bound. Left out for types that do not accept one. */
  before?: string;
  /** Keep only the newest this many records. */
  limit?: number;
  keep?: (value: unknown) => boolean;
}

/** One instance per tool call, which caps the requests that call has in flight. */
export class Api {
  private free = 4;
  private waiting: (() => void)[] = [];

  constructor(
    private base: string,
    private auth: TokenSource,
  ) {}

  private async request(path: string, scope: string, body?: object): Promise<unknown> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      const send = (token: string) =>
        fetchRetry(`${this.base}/v4/users/me/${path}`, {
          method: body ? "POST" : "GET",
          headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
          body: body && JSON.stringify(body),
        });
      const token = await this.auth.token();
      let response = await send(token);
      if (response.status === 401) {
        await response.body?.cancel();
        response = await send(await this.auth.token(token));
      }
      const json: unknown = await response.json().catch(() => undefined);
      if (!response.ok) throw refusal(response.status, json, scope);
      return json;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }

  get(path: "identity" | "profile" | "settings", scope: string): Promise<unknown> {
    return this.request(path, scope);
  }

  async pairedDevices(): Promise<unknown[]> {
    const devices: unknown[] = [];
    let pageToken = "";
    do {
      const page = DevicePage.parse(
        await this.request(`pairedDevices${pageToken && `?${new URLSearchParams({ pageToken })}`}`, "settings"),
      );
      devices.push(...page.pairedDevices);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return devices;
  }

  /** Raw record values, oldest first. Google lists the newest first, so a limit can stop paging early. */
  async records(name: TypeName, { since, before, limit, keep }: RecordQuery) {
    const type = DATA_TYPES[name];
    const field = `${snakeName(name)}.${type.filter}`;
    const filter = `${field} >= "${since}"${before ? ` AND ${field} < "${before}"` : ""}`;
    const op = type.records === "list" ? "" : ":reconcile";
    const values: Timed[] = [];
    let pageToken = "";
    do {
      const query = new URLSearchParams({
        filter,
        pageSize: String(Math.min(type.pageSize, limit ? limit + 1 : type.pageSize)),
        ...(pageToken && { pageToken }),
      });
      const page = RecordPage.parse(await this.request(`dataTypes/${name}/dataPoints${op}?${query}`, type.scope));
      for (const point of page.dataPoints) {
        const value = point[camelName(name)] as Timed | undefined;
        if (value && (!keep || keep(value))) values.push(value);
      }
      pageToken = page.nextPageToken;
    } while (pageToken && !(limit && values.length > limit));

    values.sort((a, b) => recordTime(a) - recordTime(b));
    const truncated = limit !== undefined && values.length > limit;
    return { values: (truncated ? values.slice(-limit) : values) as unknown[], truncated };
  }

  private async rollupPages(name: TypeName, operation: "rollUp" | "dailyRollUp", body: object) {
    const points: z.output<typeof RollupPage>["rollupDataPoints"] = [];
    let pageToken = "";
    do {
      const page = RollupPage.parse(
        await this.request(`dataTypes/${name}/dataPoints:${operation}`, DATA_TYPES[name].scope, {
          ...body,
          ...(pageToken && { pageToken }),
        }),
      );
      points.push(...page.rollupDataPoints);
      pageToken = page.nextPageToken;
    } while (pageToken);
    // A window without a value means the device recorded nothing, which is not zero.
    return points.flatMap((point) => (point[camelName(name)] ? [{ point, value: point[camelName(name)] }] : []));
  }

  /** One entry per day with data, `from` and `to` inclusive. */
  async dailyRollup(name: TypeName, from: string, to: string) {
    const max = DATA_TYPES[name].rollup;
    if (max === "none") throw new Error(`${name} has no rollup`);
    const end = addDays(to, 1);
    const starts = Array.from({ length: Math.ceil(daysBetween(from, end) / max) }, (_, i) => addDays(from, i * max));
    const chunks = await Promise.all(
      starts.map((start) => {
        const stop = addDays(start, max) < end ? addDays(start, max) : end;
        return this.rollupPages(name, "dailyRollUp", {
          range: { start: { date: googleDate(start) }, end: { date: googleDate(stop) } },
          windowSizeDays: 1,
        });
      }),
    );
    return chunks
      .flat()
      .map(({ point, value }) => ({ date: civilString(point.civilStartTime!).slice(0, 10), value }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  /** Windows with data between two instants, oldest first. */
  async rollup(name: TypeName, startMs: number, endMs: number, windowSeconds: number) {
    const points = await this.rollupPages(name, "rollUp", {
      range: { startTime: new Date(startMs).toISOString(), endTime: new Date(endMs).toISOString() },
      windowSize: `${windowSeconds}s`,
    });
    return points
      .map(({ point, value }) => ({ start: Date.parse(point.startTime!), value }))
      .sort((a, b) => a.start - b.start);
  }
}
