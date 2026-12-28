<img src="assets/icon.svg" width="64" height="64" alt="">

# fitbit-mcp

An MCP server that lets an AI assistant read your Fitbit and Google Health data: daily activity, sleep, workouts, heart rate, nutrition and body measurements. It uses the official Google Health API, which replaced the Fitbit Web API in November 2026. It can only read. It never asks Google for permission to change anything.

## Set up

You need Node.js 20 or later, and the personal Google account that you use in the Google Health app. Google Health does not support Workspace accounts.

### Create your Google app

1. Signed in with that account, open the [Personal mode page](https://console.cloud.google.com/auth/overview/personal?clientType=web) and select **Create a new project**.
2. Keep **Web application** and add the authorized redirect URI `http://localhost:8799/callback`.
3. Leave **Use this client for an AI-powered agent** clear, accept the terms and select **Continue**.
4. Save the client ID and client secret. Google shows the full secret only once.
5. In the same project, [enable the Google Health API](https://console.cloud.google.com/apis/library/health.googleapis.com).

Personal mode matters. Google ends the login of an ordinary app in Testing after 7 days. You cannot change an existing app to Personal mode.

### Log in

Copy `.env.example` to `~/.config/fitbit-mcp/server.env` and fill in the client ID and secret. Then run:

```bash
npm install
node --env-file="$HOME/.config/fitbit-mcp/server.env" dist/main.js login
```

Open the address it prints and allow access. If your browser runs on another machine, the last page does not load. Copy its full address and paste it into the terminal.

The login is stored in `~/.config/fitbit-mcp/token.json`, which only your user can read. It lasts until you revoke it or do not use it for about six months. If it stops working, run `login` again. A running server picks up the new login by itself.

## Host it for Grok Bot

Grok Bot runs in the cloud, so it needs an HTTPS address it can reach. Anyone with the access token can read your health data. Treat it like a password.

### On a Mac, over Tailscale

Use this when Grok Bot has joined your tailnet. Nothing is exposed to the internet.

1. In `~/.config/fitbit-mcp/server.env`, set `MCP_AUTH_TOKEN` to the output of `openssl rand -hex 32`.
2. Install the login service. Run the same command again to deploy a new version.

   ```bash
   scripts/install-macos-service.sh
   ```

3. Publish it on your tailnet.

   ```bash
   tailscale serve --bg --https=8443 --set-path=/fitbit http://127.0.0.1:8788
   ```

The server URL is `https://<mac-name>.<tailnet>.ts.net:8443/fitbit/mcp`. The log is `~/Library/Logs/fitbit-mcp.log`.

### In a container

Log in on your own machine first. Then run this behind a reverse proxy that provides HTTPS, with the folder that holds `token.json` mounted. The container user must be able to read that file.

```bash
docker build -t fitbit-mcp .
docker run -p 8788:8788 --env-file .env -e HOST=0.0.0.0 \
  -e FITBIT_MCP_TOKEN_FILE=/data/token.json -v "$HOME/.config/fitbit-mcp:/data" fitbit-mcp
```

### Add it to Grok Bot

1. Open **Connect apps** and select **Add a custom connector**.
2. Enter the server URL.
3. Add the header `Authorization` with the value `Bearer <access token>`.

## Connect a local client

Any MCP client that starts local commands can run the server over stdio:

```json
{
  "mcpServers": {
    "fitbit": {
      "command": "node",
      "args": ["--env-file=/Users/you/.config/fitbit-mcp/server.env", "/path/to/fitbit-mcp/dist/main.js"]
    }
  }
}
```

## Tools

| Tool | What it does |
| --- | --- |
| `get_daily_summary` | One row per day for up to 92 days: steps, distance, calories, zone minutes, heart rate, HRV, SpO2, breathing rate, skin temperature, VO2 max, sleep, weight |
| `get_sleep` | Nights and naps with minutes per stage and efficiency |
| `list_workouts` | Workouts with duration, calories, distance, pace and heart-rate zones |
| `get_intraday` | One metric through one day, in windows of 1 minute to 24 hours |
| `get_nutrition` | Logged food and water per day |
| `query_data` | Raw records of any of 35 data types, for example HRV samples, ECG results or the weight log |
| `get_profile` | Age, units, timezone, and devices with battery and last sync |

A missing value means that there is no data, not zero. Data reaches Google when the watch syncs with the phone app, so today can lag behind.

The server leaves out GPS routes and does not request access to them. The Google Health API has no documented field for Google's sleep score, readiness or cardio load.

## Develop

`npm test` runs the suite against a fake Google server that enforces the documented request rules. This command checks the data types and test fixtures against Google's current API definition, and needs no login:

```bash
node scripts/check-schema.mjs
```

[docs/API.md](docs/API.md) describes the parts of the API this server uses.

## License

[MIT](LICENSE)
