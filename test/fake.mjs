// A stand-in for Google that enforces the rules in docs/API.md, plus helpers that drive the built server through a real MCP client.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as fixtures from "./fixtures.mjs";

export const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));
export const CLIENT_ID = "client-1.apps.googleusercontent.com";
export const CLIENT_SECRET = "client-secret-value";
const PREFIX = "https://www.googleapis.com/auth/googlehealth.";
export const SCOPES = "activity_and_fitness health_metrics_and_measurements sleep nutrition ecg irn profile settings"
  .split(" ")
  .map((s) => `${PREFIX}${s}.readonly`);

const DAY = 86_400_000;
const SHORT_ROLLUP = ["calories-in-heart-rate-zone", "heart-rate", "active-minutes", "total-calories"];
const ROLLUP_ONLY = ["calories-in-heart-rate-zone", "total-calories"];
const LIST_ONLY = ["electrocardiogram", "irregular-rhythm-notification"];
const SAMPLE = [
  "blood-glucose",
  "body-fat",
  "core-body-temperature",
  "heart-rate",
  "heart-rate-variability",
  "height",
  "oxygen-saturation",
  "respiratory-rate-sleep-summary",
  "run-vo2-max",
  "vo2-max",
  "weight",
];

const camel = (name) => name.replace(/-(\w)/g, (_, c) => c.toUpperCase());
const iso = ({ year, month, day }) => new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);

class Refusal extends Error {
  constructor(status, reason, message = reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}
const demand = (condition, message) => {
  if (!condition) throw new Refusal(400, "INVALID_ARGUMENT", message);
};

function filterField(name) {
  if (name === "sleep") return "interval.civil_end_time";
  if (name === "electrocardiogram") return "interval.start_time";
  if (name.startsWith("daily-")) return "date";
  return SAMPLE.includes(name) ? "sample_time.civil_time" : "interval.civil_start_time";
}

/** Local time, or UTC for the one physical filter. */
function recordTime(name, value) {
  if (value.date) return iso(value.date);
  if (name === "electrocardiogram") return value.interval.startTime;
  const { startTime, startUtcOffset, endTime, endUtcOffset } = value.interval ?? {};
  const [time, offset] = value.sampleTime
    ? [value.sampleTime.physicalTime, value.sampleTime.utcOffset]
    : name === "sleep"
      ? [endTime, endUtcOffset]
      : [startTime, startUtcOffset];
  return new Date(Date.parse(time) + parseInt(offset) * 1000).toISOString().slice(0, 19);
}

function select(name, filter, values) {
  const terms = (filter ?? "").split(" AND ").map((term) => /^([a-z0-9_.]+) (>=|<) "([^"]+)"$/.exec(term));
  demand(terms.every(Boolean), `Invalid filter: ${filter}`);
  const field = `${name.replaceAll("-", "_")}.${filterField(name)}`;
  demand(terms.every((t) => t[1] === field), `Invalid filter field, expected ${field}: ${filter}`);
  const ecg = name === "electrocardiogram";
  demand(!ecg || (terms.length === 1 && terms[0][2] === ">=" && /Z$/.test(terms[0][3])), "ECG takes one physical lower bound");
  demand(ecg || terms.every((t) => /^\d{4}-\d\d-\d\d$/.test(t[3])), "Civil dates only");
  return values.filter((v) =>
    terms.every(([, , operator, bound]) => (operator === ">=" ? recordTime(name, v) >= bound : recordTime(name, v) < bound)),
  );
}

export async function fakeGoogle() {
  const state = {
    records: structuredClone(fixtures.records),
    daily: structuredClone(fixtures.daily),
    settings: structuredClone(fixtures.settings),
    windows: [],
    scopes: SCOPES,
    refreshTokens: new Set(["refresh-1"]),
    accessTokens: new Set(),
    issued: 0,
    refreshes: 0,
    /** Extra fields for the next token responses. */
    tokenExtra: {},
    omitRefreshToken: false,
    linked: true,
    challenge: undefined,
    /** Statuses to answer API calls with before working again. */
    failures: [],
    requests: [],
  };

  function token(params) {
    if (params.get("client_id") !== CLIENT_ID || params.get("client_secret") !== CLIENT_SECRET)
      return [401, { error: "invalid_client" }];
    const code = params.get("grant_type") === "authorization_code";
    if (code) {
      const challenge = createHash("sha256").update(params.get("code_verifier")).digest("base64url");
      if (params.get("code") !== "good-code" || challenge !== state.challenge) return [400, { error: "invalid_grant" }];
    } else {
      state.refreshes++;
      if (!state.refreshTokens.has(params.get("refresh_token"))) return [400, { error: "invalid_grant" }];
    }
    const n = ++state.issued;
    state.accessTokens.add(`access-${n}`);
    const refresh = code && !state.omitRefreshToken ? { refresh_token: `refresh-code-${n}` } : {};
    if (refresh.refresh_token) state.refreshTokens.add(refresh.refresh_token);
    const body = { access_token: `access-${n}`, expires_in: 3599, scope: state.scopes.join(" "), ...refresh, ...state.tokenExtra };
    if (body.refresh_token) state.refreshTokens.add(body.refresh_token);
    return [200, body];
  }

  const scopeOf = (name) => {
    if (name === "sleep") return "sleep";
    if (name === "electrocardiogram") return "ecg";
    if (name === "irregular-rhythm-notification") return "irn";
    if (["nutrition-log", "hydration-log"].includes(name)) return "nutrition";
    const activity = /steps|distance|floors|calories|energy|active|exercise|vo2|altitude|sedentary|swim|zone$|level/;
    return activity.test(name) ? "activity_and_fitness" : "health_metrics_and_measurements";
  };
  const needScope = (scope) => {
    if (!state.scopes.includes(`${PREFIX}${scope}.readonly`)) throw new Refusal(403, "MISSING_OAUTH_SCOPE");
  };

  function page(items, size, pageToken, key) {
    const start = Number(pageToken || 0);
    const next = start + size;
    return { [key]: items.slice(start, next), ...(next < items.length && { nextPageToken: String(next) }) };
  }

  function api(method, url, body) {
    const path = url.pathname.replace("/v4/users/me/", "");
    if (!state.linked) throw new Refusal(400, "ACCOUNT_NOT_LINKED");
    if (method === "GET") {
      if (path === "identity") return fixtures.identity;
      if (path === "profile") return needScope("profile"), fixtures.profile;
      if (path === "settings") return needScope("settings"), state.settings;
      if (path === "pairedDevices") return needScope("settings"), { pairedDevices: fixtures.devices };
    }
    const [, name, operation] = /^dataTypes\/([a-z0-9-]+)\/dataPoints(?::(\w+))?$/.exec(path) ?? [];
    if (!name) throw new Refusal(404, "RESOURCE_NOT_FOUND");
    needScope(scopeOf(name));

    if (method === "GET") {
      const allowed = LIST_ONLY.includes(name) ? undefined : "reconcile";
      demand(!ROLLUP_ONLY.includes(name) && operation === allowed, `${operation ?? "list"} is not supported for ${name}`);
      const query = url.searchParams;
      const max = ["sleep", "exercise"].includes(name) ? 25 : 10_000;
      const found = select(name, query.get("filter"), state.records[name] ?? []);
      found.sort((a, b) => recordTime(name, b).localeCompare(recordTime(name, a)));
      const size = Math.min(Number(query.get("pageSize") ?? 1440), max);
      return page(found.map((value) => ({ [camel(name)]: value })), size, query.get("pageToken"), "dataPoints");
    }

    const limit = SHORT_ROLLUP.includes(name) ? 14 : 90;
    if (operation === "dailyRollUp") {
      const [start, end] = [iso(body.range.start.date), iso(body.range.end.date)];
      const days = (Date.parse(end) - Date.parse(start)) / DAY;
      demand(days > 0 && days <= limit, `The range of ${days} days is over ${limit}`);
      const points = Array.from({ length: days }, (_, i) => {
        const at = new Date(Date.parse(start) + i * DAY);
        const civil = (d) => ({ date: { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() } });
        const value = state.daily[name]?.[at.toISOString().slice(0, 10)];
        return { civilStartTime: civil(at), civilEndTime: civil(new Date(at.getTime() + DAY)), ...(value && { [camel(name)]: value }) };
      }).reverse();
      // Smaller pages than Google's, so that paging always happens.
      return page(points, 5, body.pageToken, "rollupDataPoints");
    }
    demand(operation === "rollUp" && /^\d+s$/.test(body.windowSize), "Bad rollUp");
    return { rollupDataPoints: state.windows.map(({ startTime, value }) => ({ startTime, ...(value && { [camel(name)]: value }) })).reverse() };
  }

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", ...(status === 429 && { "retry-after": "0" }) });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, "http://fake");
    if (url.pathname === "/token") return send(...token(new URLSearchParams(raw)));
    const body = raw ? JSON.parse(raw) : undefined;
    state.requests.push({ method: req.method, path: url.pathname, filter: url.searchParams.get("filter"), body });
    const failure = state.failures.shift();
    if (failure) return send(failure, { error: { code: failure, message: "try later" } });
    if (!state.accessTokens.has(req.headers.authorization?.replace("Bearer ", "")))
      return send(401, { error: { code: 401, message: "Expected OAuth 2 access token", status: "UNAUTHENTICATED" } });
    try {
      send(200, api(req.method, url, body));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const { status, message, reason } = error;
      send(status, { error: { code: status, message, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }] } });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => (server.closeAllConnections(), server.close()),
  };
}

/** A fake Google and a temporary home, torn down when the test ends. */
export async function setup(t) {
  const fake = await fakeGoogle();
  const dir = await mkdtemp(join(tmpdir(), "fitbit-mcp-"));
  t.after(async () => {
    fake.close();
    await rm(dir, { recursive: true, force: true });
  });
  const tokenFile = join(dir, "config", "token.json");
  // Built from scratch so that real credentials can never leak into a test.
  const env = (over = {}) => ({
    PATH: process.env.PATH,
    HOME: dir,
    TZ: "Pacific/Auckland",
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    FITBIT_MCP_API_URL: fake.url,
    FITBIT_MCP_AUTH_URL: "https://accounts.example/auth",
    FITBIT_MCP_TOKEN_URL: `${fake.url}/token`,
    FITBIT_MCP_TOKEN_FILE: tokenFile,
    ...over,
  });
  async function storeToken(refresh_token = "refresh-1") {
    await mkdir(join(dir, "config"), { recursive: true });
    await writeFile(tokenFile, JSON.stringify({ refresh_token, scopes: SCOPES, client_id: CLIENT_ID }));
  }

  async function connect({ login = true, env: over } = {}) {
    if (login) await storeToken();
    const client = new Client({ name: "test", version: "0" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [MAIN], env: env(over), stderr: "pipe" });
    let stderr = "";
    transport.stderr.on("data", (d) => (stderr += d));
    await client.connect(transport);
    t.after(() => client.close());
    const raw = (name, args = {}) => client.callTool({ name, arguments: args });
    return {
      client,
      stderr: () => stderr,
      async ok(name, args) {
        const result = await raw(name, args);
        if (result.isError) throw new Error(`${name} failed: ${result.content[0].text}`);
        return result.structuredContent;
      },
      async fail(name, args) {
        const result = await raw(name, args);
        if (!result.isError) throw new Error(`${name} succeeded: ${result.content[0].text}`);
        return result.content[0].text;
      },
    };
  }

  return { fake, dir, tokenFile, env, connect, storeToken };
}

export function run(args, env) {
  const child = spawn(process.execPath, [MAIN, ...args], { env });
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => (output.stdout += d));
  child.stderr.on("data", (d) => (output.stderr += d));
  return { child, output, exit: once(child, "close").then(([code]) => ({ code, ...output })) };
}
