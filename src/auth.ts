import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { fetchRetry, UserError } from "./fetch.js";

const SCOPE_PREFIX = "https://www.googleapis.com/auth/googlehealth.";
export const SCOPES = [
  "activity_and_fitness",
  "health_metrics_and_measurements",
  "sleep",
  "nutrition",
  "ecg",
  "irn",
  "profile",
  "settings",
].map((name) => `${SCOPE_PREFIX}${name}.readonly`);

export interface Config {
  clientId: string;
  clientSecret: string;
  tokenFile: string;
  apiUrl: string;
  authUrl: string;
  tokenUrl: string;
  redirectPort: number;
}

const DEFAULT_DIR = join(homedir(), ".config", "fitbit-mcp");

export function configFromEnv(env: NodeJS.ProcessEnv): Config {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = env;
  if (!clientId || !clientSecret)
    throw new UserError("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET. See .env.example.");
  return {
    clientId,
    clientSecret,
    tokenFile: env.FITBIT_MCP_TOKEN_FILE || join(DEFAULT_DIR, "token.json"),
    apiUrl: (env.FITBIT_MCP_API_URL || "https://health.googleapis.com").replace(/\/+$/, ""),
    authUrl: env.FITBIT_MCP_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: env.FITBIT_MCP_TOKEN_URL || "https://oauth2.googleapis.com/token",
    redirectPort: Number(env.FITBIT_MCP_REDIRECT_PORT || 8799),
  };
}

const StoredToken = z.object({
  refresh_token: z.string(),
  scopes: z.array(z.string()),
  client_id: z.string(),
  refresh_expires_at: z.string().optional(),
});
type StoredToken = z.infer<typeof StoredToken>;

const TokenResponse = z.object({
  access_token: z.string(),
  expires_in: z.number().default(3600),
  refresh_token: z.string().optional(),
  refresh_token_expires_in: z.number().optional(),
  scope: z.string().default(""),
});

async function loadToken(path: string): Promise<StoredToken> {
  try {
    return StoredToken.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    throw new UserError(`${missing ? "Not logged in" : `The token file ${path} is unreadable`}. Run \`fitbit-mcp login\`.`);
  }
}

async function saveToken(path: string, token: StoredToken): Promise<void> {
  const dir = dirname(path);
  const created = await mkdir(dir, { recursive: true, mode: 0o700 });
  // Leave the permissions of a directory we did not make alone, except our own.
  if (created || dir === DEFAULT_DIR) await chmod(dir, 0o700);
  const temp = `${path}.${process.pid}.tmp`;
  await rm(temp, { force: true });
  await writeFile(temp, JSON.stringify(token), { mode: 0o600, flag: "wx" });
  await rename(temp, path);
}

async function tokenRequest(config: Config, params: Record<string, string>, retries?: number) {
  const response = await fetchRetry(
    config.tokenUrl,
    {
      method: "POST",
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
    },
    retries,
  );
  const body: unknown = await response.json().catch(() => ({}));
  if (response.ok) return TokenResponse.parse(body);
  const { error } = z.object({ error: z.string().catch("unknown") }).parse(body);
  if (error === "invalid_grant")
    throw new UserError(
      "Google no longer accepts the login. Run `fitbit-mcp login` again. While the OAuth app is in Testing, a login ends after 7 days.",
    );
  if (error === "invalid_client") throw new UserError("Google rejected GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET.");
  throw new UserError(`Google's token endpoint answered ${response.status} (${error}). Try again.`);
}

/** Changes whenever the token file is replaced. */
function fileStamp(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : "";
}

export interface TokenSource {
  /** `rejected` is an access token the API refused, which must not be returned again. */
  token(rejected?: string): Promise<string>;
}

/** Holds the access token in memory and runs one refresh at a time. */
export class Auth implements TokenSource {
  private cached?: { token: string; expiresAt: number; stamp: string };
  private pending?: Promise<string>;

  constructor(private config: Config) {}

  async token(rejected?: string): Promise<string> {
    const cached = this.cached;
    if (
      cached &&
      cached.token !== rejected &&
      cached.stamp === fileStamp(this.config.tokenFile) &&
      Date.now() < cached.expiresAt - 60_000
    )
      return cached.token;
    this.pending ??= this.refresh().finally(() => (this.pending = undefined));
    return this.pending;
  }

  private async refresh(): Promise<string> {
    const { tokenFile, clientId } = this.config;
    let stamp = fileStamp(tokenFile);
    const stored = await loadToken(tokenFile);
    if (stored.client_id !== clientId)
      throw new UserError("The login belongs to a different OAuth client. Run `fitbit-mcp login` again.");
    const response = await tokenRequest(this.config, { grant_type: "refresh_token", refresh_token: stored.refresh_token });
    // A login that happened meanwhile wins over the rotated token.
    if (response.refresh_token && response.refresh_token !== stored.refresh_token && stamp === fileStamp(tokenFile)) {
      await saveToken(tokenFile, { ...stored, refresh_token: response.refresh_token });
      stamp = fileStamp(tokenFile);
    }
    this.cached = { token: response.access_token, expiresAt: Date.now() + response.expires_in * 1000, stamp };
    return response.access_token;
  }
}

/**
 * Waits for the authorization code, either on the local callback or as the redirect URL
 * pasted on stdin, whichever comes first.
 */
async function receiveCode(port: number, state: string, consentUrl: string, input: NodeJS.ReadableStream): Promise<string> {
  const servers: Server[] = [];
  let lines: ReturnType<typeof createInterface> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      /** Returns what to do with a redirect, or undefined when it is not from this login. */
      const outcome = (url: URL): (() => void) | undefined => {
        if (url.searchParams.get("state") !== state) return;
        const code = url.searchParams.get("code");
        const error = url.searchParams.get("error");
        if (error)
          return () =>
            reject(
              new UserError(
                error === "access_denied" ? "Access was denied on the consent screen." : `Google returned: ${error}`,
              ),
            );
        if (code) return () => resolve(code);
        return;
      };

      const listen = (host: string) =>
        new Promise<void>((ready) => {
          const server = createServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://localhost");
            const finish = url.pathname === "/callback" ? outcome(url) : undefined;
            res.writeHead(finish ? 200 : url.pathname === "/callback" ? 400 : 404, {
              "content-type": "text/plain",
              connection: "close",
            });
            if (!finish) return void res.end("This is not the login that is waiting.");
            res.end("Received. Go back to the terminal.", finish);
          });
          server.once("error", (error: NodeJS.ErrnoException) => {
            if (error.code === "EADDRINUSE") console.error(`Port ${port} is busy on ${host}.`);
            ready();
          });
          server.listen(port, host, () => {
            servers.push(server);
            ready();
          });
        });

      void Promise.all([listen("127.0.0.1"), listen("::1")]).then(() => {
        console.error(`Open this address and allow access:\n\n${consentUrl}\n`);
        console.error("If the browser cannot reach localhost afterwards, paste the full address it shows here.");
        lines = createInterface({ input });
        lines.on("line", (line) => {
          if (!line.trim()) return;
          const finish = URL.canParse(line.trim()) ? outcome(new URL(line.trim())) : undefined;
          if (finish) finish();
          else console.error("That is not the redirect address of this login. Paste the whole address.");
        });
        lines.on("close", () => {
          if (!servers.length) reject(new UserError("Login cancelled."));
        });
      });
    });
  } finally {
    lines?.close();
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
  }
}

/** `verify` proves the account works before anything is stored. */
export async function login(
  config: Config,
  input: NodeJS.ReadableStream,
  verify: (accessToken: string) => Promise<void>,
): Promise<void> {
  const state = randomBytes(16).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const redirectUri = `http://localhost:${config.redirectPort}/callback`;
  const consent = new URL(config.authUrl);
  consent.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();

  const code = await receiveCode(config.redirectPort, state, consent.href, input);
  // A code works once, so this request is not retried.
  const response = await tokenRequest(
    config,
    { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri },
    0,
  );
  if (!response.refresh_token)
    throw new UserError(
      "Google returned no refresh token. Remove the app at https://myaccount.google.com/connections and log in again.",
    );
  await verify(response.access_token);

  const scopes = response.scope.split(" ").filter(Boolean);
  const expiresIn = response.refresh_token_expires_in;
  const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined;
  await saveToken(config.tokenFile, {
    refresh_token: response.refresh_token,
    scopes,
    client_id: config.clientId,
    refresh_expires_at: expiresAt,
  });

  console.error(`Logged in. Token stored in ${config.tokenFile}.`);
  const missing = SCOPES.filter((scope) => !scopes.includes(scope));
  if (missing.length)
    console.error(
      `Not granted: ${missing.map((scope) => scope.slice(SCOPE_PREFIX.length)).join(", ")}. Data that needs them is unavailable.`,
    );
  if (expiresAt)
    console.error(
      `Warning: the OAuth app is in Testing, so this login ends on ${expiresAt.slice(0, 10)}. Publish the app at https://console.cloud.google.com/auth/audience and log in again to fix that.`,
    );
}
