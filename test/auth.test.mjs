import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { test } from "node:test";
import { CLIENT_SECRET, run, SCOPES, setup } from "./fake.mjs";

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

/** Starts `login` and waits until it shows the consent address. */
async function startLogin(t) {
  const context = await setup(t);
  const port = await freePort();
  const login = run(["login"], context.env({ FITBIT_MCP_REDIRECT_PORT: String(port) }));
  t.after(() => login.child.kill());
  while (!/paste the full address/.test(login.output.stderr)) await once(login.child.stderr, "data");
  const consent = new URL(/https:\/\/accounts\.example\S+/.exec(login.output.stderr)[0]).searchParams;
  context.fake.state.challenge = consent.get("code_challenge");
  const back = (params) =>
    `http://localhost:${port}/callback?${new URLSearchParams({ state: consent.get("state"), code: "good-code", ...params })}`;
  return { ...context, ...login, consent, back, stored: async () => JSON.parse(await readFile(context.tokenFile, "utf8")) };
}

test("login works through the browser callback and ignores a stray one", async (t) => {
  const { consent, back, exit, stored, tokenFile } = await startLogin(t);
  assert.deepEqual(consent.get("scope").split(" ").sort(), [...SCOPES].sort());
  assert.equal(consent.get("access_type"), "offline");
  assert.equal(consent.get("code_challenge_method"), "S256");

  assert.equal((await fetch(back({ state: "forged" }))).status, 400);
  assert.equal((await fetch(back())).status, 200);
  const { code, stderr } = await exit;
  assert.equal(code, 0);
  assert.doesNotMatch(stderr, /Not granted|Warning|good-code|access-|refresh-|client-secret/);
  assert.match((await stored()).refresh_token, /^refresh-code/);
  assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
});

test("login works with a pasted address", async (t) => {
  const { child, back, exit, stored } = await startLogin(t);
  child.stdin.write("nonsense\n");
  child.stdin.write(`${back({ state: "forged" })}\n`);
  child.stdin.write(`${back()}\n`);
  const { code, stderr } = await exit;
  assert.equal(code, 0);
  assert.equal(stderr.match(/not the redirect address/g).length, 2);
  assert.match((await stored()).refresh_token, /^refresh-code/);
});

test("login reports missing permissions and a login that will expire", async (t) => {
  const { fake, back, exit, stored } = await startLogin(t);
  fake.state.scopes = SCOPES.filter((s) => !s.includes(".ecg."));
  fake.state.tokenExtra = { refresh_token_expires_in: 604_799 };
  await fetch(back());
  const { stderr } = await exit;
  assert.match(stderr, /Not granted: ecg\.readonly/);
  assert.match(stderr, /in Testing, so this login ends on \d{4}-\d\d-\d\d/);
  assert.ok((await stored()).refresh_expires_at);
});

for (const [name, params, prepare, message] of [
  ["denied consent", { error: "access_denied" }, () => {}, /denied/],
  ["an account without Google Health", {}, (state) => (state.linked = false), /Open the Google Health app/],
  ["no refresh token", {}, (state) => (state.omitRefreshToken = true), /no refresh token/],
])
  test(`login stores nothing after ${name}`, async (t) => {
    const { fake, back, exit, stored } = await startLogin(t);
    prepare(fake.state);
    await fetch(back(params));
    const { code, stderr } = await exit;
    assert.equal(code, 1);
    assert.match(stderr, message);
    await assert.rejects(stored(), { code: "ENOENT" });
  });

test("one refresh serves many calls, and a rejected token is replaced once", async (t) => {
  const { fake, connect } = await setup(t);
  const mcp = await connect();
  await Promise.all([1, 2, 3].map(() => mcp.ok("get_daily_summary", { from: "2031-01-10", to: "2031-01-10" })));
  assert.equal(fake.state.refreshes, 1);

  fake.state.accessTokens.clear();
  await mcp.ok("get_daily_summary", { from: "2031-01-10", to: "2031-01-10" });
  assert.equal(fake.state.refreshes, 2);
});

test("a new login is used without a restart", async (t) => {
  const { fake, connect, storeToken } = await setup(t);
  const mcp = await connect({ login: false });
  assert.match(await mcp.fail("get_profile"), /Not logged in. Run `fitbit-mcp login`/);

  await storeToken("revoked");
  assert.match(await mcp.fail("get_profile"), /no longer accepts the login/);

  await storeToken("refresh-1");
  await mcp.ok("get_profile");

  fake.state.refreshTokens.add("refresh-2");
  await storeToken("refresh-2");
  await mcp.ok("get_profile");
  assert.equal(fake.state.refreshes, 3);
});

test("a rotated refresh token is stored", async (t) => {
  const { fake, connect, tokenFile } = await setup(t);
  fake.state.tokenExtra = { refresh_token: "refresh-rotated" };
  await (await connect()).ok("get_profile");
  assert.equal(JSON.parse(await readFile(tokenFile, "utf8")).refresh_token, "refresh-rotated");
});

test("results and logs hold no secrets or identifiers", async (t) => {
  const { connect } = await setup(t);
  const mcp = await connect();
  const range = { from: "2031-01-09", to: "2031-01-10" };
  const results = await Promise.all([
    mcp.ok("get_profile"),
    mcp.ok("get_sleep", { ...range, include_stages: true }),
    mcp.ok("query_data", { data_type: "sleep", ...range }),
    mcp.ok("query_data", { data_type: "electrocardiogram", ...range }),
  ]);
  const secrets = new RegExp(`${CLIENT_SECRET}|access-|refresh-|123456789|AABBCC|secret-external|waveform`);
  assert.doesNotMatch(JSON.stringify(results) + mcp.stderr(), secrets);
});
