# Google Health API notes

The Fitbit Web API stopped working in November 2026. Its replacement is the Google Health API, `https://health.googleapis.com/v4`. These notes cover the parts this server uses. Google publishes the full definition at `https://health.googleapis.com/$discovery/rest?version=v4` and the guides at <https://developers.google.com/health>.

## Sign-in

- Google OAuth 2.0 authorization code flow with `access_type=offline` and `prompt=consent`. The token endpoint is `https://oauth2.googleapis.com/token`.
- Scopes start with `https://www.googleapis.com/auth/googlehealth`. The server requests `.activity_and_fitness`, `.health_metrics_and_measurements`, `.sleep`, `.nutrition`, `.ecg`, `.irn`, `.profile` and `.settings`, all `.readonly`. It does not request `.location`, which holds GPS routes.
- The user can untick any scope on the consent screen. A call without its scope gets 403 with reason `MISSING_OAUTH_SCOPE`.
- The OAuth app should have user type Personal. It needs no verification, its logins do not expire after 7 days, and only the account that created it can sign in. Google's Health API guide still names External, but Personal works (checked on 2026-12-28).
- An External app in Testing gets refresh tokens that expire after 7 days, and the token response then has `refresh_token_expires_in`. Publishing an External app needs a home page, privacy policy and terms on a domain you own.
- Google Health does not support Workspace accounts.
- A Google account without a Google Health profile gets 400 with reason `ACCOUNT_NOT_LINKED`.

## Endpoints

All paths start with `/v4/users/me`.

| Call | Use |
| --- | --- |
| `GET /identity`, `/profile`, `/settings`, `/pairedDevices` | Account, units, timezone, devices and last sync |
| `GET /dataTypes/{type}/dataPoints:reconcile` | Records with duplicates between devices removed |
| `GET /dataTypes/{type}/dataPoints` | Raw records. Only for types without `reconcile` |
| `POST /dataTypes/{type}/dataPoints:dailyRollUp` | Totals per calendar day, in the user's local time |
| `POST /dataTypes/{type}/dataPoints:rollUp` | Totals per window of `windowSize` seconds, in UTC |

`dailyRollUp` takes `{"range": {"start": {"date": {"year", "month", "day"}}, "end": {"date": ...}}, "windowSizeDays": 1}`. `rollUp` takes `{"range": {"startTime", "endTime"}, "windowSize": "3600s"}`. Ends are exclusive. Results are newest first. Both page with `pageToken` in the body.

A rollup covers at most 90 days per request, or 14 days for `calories-in-heart-rate-zone`, `heart-rate`, `active-minutes` and `total-calories`.

`reconcile` and `list` return up to 10000 records per page, or 25 for `sleep` and `exercise`.

## Data types

| Kind | Filter field | Types with rollups and records | Records only | Rollups only |
| --- | --- | --- | --- | --- |
| Interval | `.interval.civil_start_time` | `active-energy-burned`, `active-minutes`, `active-zone-minutes`, `altitude`, `distance`, `floors`, `sedentary-period`, `steps`, `swim-lengths-data`, `time-in-heart-rate-zone` | `activity-level` | `calories-in-heart-rate-zone`, `total-calories` |
| Sample | `.sample_time.civil_time` | `blood-glucose`, `body-fat`, `core-body-temperature`, `heart-rate`, `run-vo2-max`, `weight` | `heart-rate-variability`, `height`, `oxygen-saturation`, `respiratory-rate-sleep-summary`, `vo2-max` | |
| Daily | `.date` | | `daily-heart-rate-variability`, `daily-heart-rate-zones`, `daily-oxygen-saturation`, `daily-respiratory-rate`, `daily-resting-heart-rate`, `daily-sleep-temperature-derivations`, `daily-vo2-max` | |
| Session | `.interval.civil_start_time` | `hydration-log`, `nutrition-log` | `exercise`, `irregular-rhythm-notification` | |
| Session | `.interval.civil_end_time` | | `sleep` | |
| Session | `.interval.start_time`, RFC 3339, `>=` only | | `electrocardiogram` | |

`electrocardiogram` and `irregular-rhythm-notification` have no `reconcile`, only `list`.

Paths use hyphens and filters use underscores: `/dataTypes/body-fat/dataPoints:reconcile?filter=body_fat.sample_time.civil_time >= "2026-12-01" AND body_fat.sample_time.civil_time < "2026-12-08"`. Only `>=`, `<` and `AND` work.

The value of a record sits under the type's name in camel case, for example `bodyFat`, `dailyVo2Max`.

## Rules that are easy to miss

- 64-bit integers arrive as strings, for example `"countSum": "9120"`. Protobuf JSON leaves out fields that hold a default value.
- A double without a value can arrive as the string `"NaN"`. The skin temperature baseline does this until Google knows it.
- A daily rollup without a value means that the device was not worn. A value of zero means that it was worn and measured nothing.
- `daily-*` sleep metrics carry the local date of waking up. `daily-oxygen-saturation` uses the UTC date instead.
- Sleep under 3 hours gives no daily sleep metrics.
- Sleep stages and exercise splits have `startTime` and `startUtcOffset` but no civil time. Local time is the sum of the two.
- `sleep.metadata.mainSleep` marks the night. `metadata.nap` marks naps.
- The API has no documented field for sleep score, readiness or cardio load.
- The limit is 300 requests per minute per user. 429, 503 and 504 are safe to retry after a delay.
