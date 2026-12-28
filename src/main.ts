#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Api } from "./api.js";
import { Auth, configFromEnv, login } from "./auth.js";
import { serveHttp } from "./http.js";
import { createServerFactory } from "./server.js";

async function main() {
  const command = process.argv[2];
  if (command !== undefined && command !== "http" && command !== "login")
    throw new Error("Usage: fitbit-mcp [http|login]");
  const config = configFromEnv(process.env);
  if (command === "login") {
    await login(config, process.stdin, async (token) => {
      await new Api(config.apiUrl, { token: async () => token }).get("identity", "profile");
    });
    return void process.stdin.destroy();
  }
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const makeServer = createServerFactory(config.apiUrl, new Auth(config), version);
  if (command === "http") return serveHttp(makeServer, process.env);
  await makeServer().connect(new StdioServerTransport());
}

main().catch((error: Error) => {
  console.error(`fitbit-mcp: ${error.message}`);
  process.exit(1);
});
