# homebridge-peloton SPEC

Version: 1.0.5 (December 29, 2026: accessories that never claim what is not so, config mistakes that never remove one, request timeouts, maximums, safer token refreshes, and the version)
Status: source of truth for the build. design/README.md is normative for the settings page layout, copy, and states; this document is normative for everything else. Where the two disagree, this document wins and the design README gets a clarification in the same PR.

## 1. Purpose

Exposes Peloton workout state as HomeKit sensors so Home app automations can run when a workout starts, ends, or reaches a heart-rate zone. One Homebridge platform, several Peloton accounts (a household), several trigger sensors, one optional input switch that controls polling speed.

Not affiliated with Peloton Interactive. Uses Peloton's undocumented member API.

## 2. Decisions that must not change

1. Triggers are stateful sensors: on while the condition is true, off when it stops. Occupancy sensor by default, Switch optional. No momentary behaviour, no cooldown, no "stay on" option.
2. No default account, no master switch.
3. The Fast polling switch exists by default. It turns itself off after a configurable period, default 120 minutes, counted from the later of the switch turning on and the last workout ending.
4. Intervals: fast 10 s (floor 5), standby 120 s (0 allowed, meaning no standby polling).
5. Lock-on: while scanning, the first account seen with a workout in progress becomes the active account; other accounts are not polled until that workout ends.
6. Keep on after workout ends: 90 s default. Heart-rate zone hold time: 20 s default.
7. Attention needed sensor: off by default, under Advanced.
8. The auth layer is owned by this plugin, isolated in one module, with zero runtime dependencies beyond @homebridge/plugin-ui-utils.
9. Copy rules: no em dashes, sentence case, "sensor" for triggers, "switch" only for the Fast polling switch and the Switch accessory kind.
10. Beta first: 0.1.0-beta.1 to the npm beta tag (the version homebridge-notify-switch started at), tested on Alex's Pi, then a tester call, then 1.0.0. Done: 1.0.0 is the first general release, to the npm latest tag, on September 17, 2026.
11. Heart-rate zone triggers are not offered on the settings page from 0.1.0-beta.2: the offering needs more refinement before it is offered (open item 3 in section 15). The suppression is in the page only: with one type left, Add trigger creates a Workout card directly and there is no chooser; a Heart-rate zone trigger already in config still renders, with the badge "Not offered in this release" after its type badge, and can be opened, edited, duplicated and removed. The runtime, config.schema.json, the rules (8.3), the poller (8.1), the accessories (9) and their tests keep the hrZone type exactly as they are, so a stored trigger keeps working.
12. Device codes only. What the plugin keeps about the hardware and apps it has seen is the device_type and platform pair and the fitness discipline of the workout it was first seen on (7, 8.2), never a workout id, title, date, or account detail, and a device report carries those codes and the plugin version alone (10). Unknown codes are named in later releases from those reports; the plugin never guesses a device from anything else.

## 3. Runtime and toolchain

- Node 20 or later (Homebridge 2.x requirement); engines.node is ">=20" and CI runs Node 20, 22, 24, and 26 (Homebridge runs on Node 26 from October 2026). Built-in fetch and crypto; no HTTP or HTML parsing libraries.
- TypeScript, same lint, build, and test toolchain as homebridge-notify-switch.
- Runtime dependency: @homebridge/plugin-ui-utils only.
- Dynamic platform plugin. Platform name "Peloton", plugin identifier homebridge-peloton.
- Target hardware: Raspberry Pi. Keep the poll loop allocation-light; never hold more than the latest workout and the latest performance sample per account.

## 4. Peloton API contract (verified 10 September 2026)

All values below were confirmed with a live token from Alex's account. Treat them as facts until a fixture proves otherwise.

### 4.1 Auth0

- Tenant: https://auth.onepeloton.com
- Client id: WVoJxVDdPoFx4RNewvvg6ch2mZ7bwnsM
- Redirect URI: https://members.onepeloton.com/callback
- Scope: offline_access openid peloton-api.members:default
- Audience: https://api.onepeloton.com/
- PKCE S256. Access token lifetime 172800 s (48 h). Refresh tokens rotate on every refresh: the response carries a new refresh_token and the old one must be discarded.
- Token endpoint: POST https://auth.onepeloton.com/oauth/token with a JSON body.
  - Code exchange: grant_type authorization_code, client_id, code_verifier, code, redirect_uri.
  - Refresh: grant_type refresh_token, client_id, refresh_token.
- Refresh failure with invalid_grant means the session is gone (revoked, expired, password changed). Any other failure is transient.
- Revocation endpoint (Auth0's documented refresh token revocation, verified against Peloton's tenant on October 28, 2026 with the probe on the Pi: revoke accepted with HTTP 2xx, then the refresh with that token failed with HTTP 403 invalid_grant): POST https://auth.onepeloton.com/oauth/revoke with a JSON body { client_id, token } where token is the refresh token, content-type application/json. Auth0 answers 200 with an empty body; afterwards a refresh with that token fails with invalid_grant. Used only when an account is removed (/remove, 10).

Login page facts (build 1 live probe, 11 September 2026): GET /authorize redirects to https://auth.onepeloton.com/login (HTTP 200, title "Log in | Peloton", Auth0 widget https://cdn.auth0.com/w2/auth0-widget-5.2.min.js). The page embeds its configuration on one line as `window.injectedConfig = window.injectedConfig || "<base64 JSON>";` and decodes it with `decodeURIComponent(escape(window.atob(window.injectedConfig)))`, which is a UTF-8 decode. The JSON carries auth0Domain ("auth.onepeloton.com"), auth0Tenant ("peloton-prod"), callbackURL ("https://members.onepeloton.com/callback"), clientID, clientConfigurationBaseUrl ("https://auth.onepeloton.com/"), internalOptions, extraParams (the same values as internalOptions), and presentation keys the module ignores. internalOptions is Auth0's transaction: _csrf, _intstate ("deprecated"), audience, code_challenge, code_challenge_method, nonce, protocol ("oauth2"), response_type ("code"), scope, state. internalOptions.state is Auth0's transaction state, about 160 characters, and is different from the state on the authorize URL; internalOptions.nonce and code_challenge echo the values sent on the authorize URL. The client configuration script at {clientConfigurationBaseUrl}client/{clientID}.js lists the auth0 strategy with the single database connection "pelo-user-password".

Headless login (primary path) drives Auth0 Universal Login without a browser:
1. GET /authorize with the PKCE parameters; follow to the login page, keep the cookies (the _csrf cookie when Auth0 sets one).
2. Parse window.injectedConfig from the login page: find the line, take the quoted base64, decode it as UTF-8, JSON.parse it. Missing or malformed config is AuthError stage authorize. internalOptions.code_challenge must equal the challenge and internalOptions.nonce must equal the nonce sent on the authorize URL; otherwise AuthError stage state_mismatch. Nothing is posted in either case.
3. POST JSON to /usernamepassword/login. Body: every key and value of internalOptions verbatim (state, _csrf, _intstate, audience, code_challenge, code_challenge_method, nonce, protocol, response_type, scope), plus client_id (the constant), redirect_uri (callbackURL from the page), tenant (auth0Tenant from the page), connection ("pelo-user-password"), username, and password. Headers: content-type application/json, origin, referer (the login page URL), the cookie jar, and x-csrf-token carrying the _csrf cookie when it exists. CSRF handling: the body _csrf comes from the page config, the header from the cookie when present. Sending the authorize state in the body instead of the transaction state is rejected with HTTP 403 {"name":"AnomalyDetected","code":"access_denied","description":"Invalid state"}; that response maps to stage authorize (a request-shape failure, not a wrong password), so the settings page offers the browser fallback. access_denied counts as a wrong password only when the description says so.
4. Auth0 returns an HTML form that auto-posts to /login/callback; the module parses its action and hidden inputs from the HTML rather than hard-coding them, and posts them. Any failure on the credentials POST that does not indicate a wrong password or a verification step (rate limit, 5xx, 403 AnomalyDetected) maps to stage authorize, not credentials, so the settings page shows the browser fallback; a 401 still counts as a wrong password, a 403 does not on its own. verification_required detection runs on the credentials response, the callback page, and the token error path only, never on the initial login page: Universal Login bundles its Lock library and text dictionary, whose words such as "passwordless" and "verify your email" appear whatever the account's settings. The module takes an onLoginPage callback so the probe can print the tenant and connection it is about to use.
5. The callback POST starts a redirect chain that completes the session across two hosts. Observed on the build 2 Pi probe (11 September 2026), after POST /login/callback (form fields wa, wctx, wresult):
   1. 302 to /authorize/resume?state=... on auth.onepeloton.com; sets the auth0 and auth0_compat cookies.
   2. GET /authorize/resume: 302 to https://auth-orca.onepeloton.com/sso/login_site?visited_site=https%3A%2F%2Fmembers.onepeloton.com&user_id=...&client_name=Members&session_claim_token=...&state=...
   3. GET auth-orca /sso/login_site: 303 to https://auth-orca.onepeloton.com/sso/login_domain?state=...&visited_domain=onepeloton.com; sets peloton_logged_in_user_hash and peloton_visited_sites on auth-orca.onepeloton.com.
   4. GET auth-orca /sso/login_domain: 303 to https://auth.onepeloton.com/continue?state=...; sets peloton_visited_domains on auth-orca.onepeloton.com.
   5. GET /continue: 302 to /authorize/resume?state=...
   6. GET /authorize/resume: 302 to https://members.onepeloton.com/callback?code=...&state=... where state is the one from our authorize URL.

   Redirect rule: the module follows every 3xx on any host, sending each host only the cookies the jar holds for that host and never resending the POST body, and stops at the first Location whose scheme, host, and path equal the redirect URI (a trailing slash is tolerated, the query is ignored). At most 12 redirects are followed after any single request. A 3xx without a Location is AuthError at the current stage, and a non-3xx response before the redirect URI is treated as a page (verification check, then AuthError stage callback). The single-hop shape, where /login/callback redirects straight to the redirect URI, is still accepted.
6. The final redirect to members.onepeloton.com/callback carries code and state. Auth0 restores the state from the authorize URL here, so the module compares against that state, not the transaction state. The module does not follow the redirect; it extracts the code and exchanges it.

Browser sign-in (fallback): the plugin generates verifier and state, gives the user the authorize URL, and later receives the full callback URL by paste. It checks state, exchanges the code with the stored verifier. Codes are single use and short-lived; the members web app does not consume them (verified).

### 4.2 API

Base https://api.onepeloton.com. Headers on every call: Authorization: Bearer {access_token}, Peloton-Platform: web. JSON responses.

| Call | Use | Fields used |
| --- | --- | --- |
| GET /api/me | identity, zones, avatar, devices | id, username, first_name, last_name, image_url, is_profile_image_default, customized_heart_rate_zones (array, empty when unset), default_max_heart_rate, customized_max_heart_rate, paired_devices. last_workout_at is read but stale and must not be used (see below) |
| GET /api/user/{id}/subscriptions | household (owner only) | data[].id, data[].status ("active_normal" or "unused"), data[].owner.id, data[].max_shared_users, data[].shared_user_set[] (id, username, name, image_url, last_workout_at), data[].attached_devices[] (device_id, device_name, device_group). Live shapes below |
| GET /api/user/{id}/workouts?limit=1&sort_by=-created | latest workout | data[0]: id, status ("IN_PROGRESS" or "COMPLETE"), fitness_discipline, device_type, workout_type, start_time, end_time, created_at, title, name, is_peloton_originated_workout, is_3p_fit_feed_workout, platform, peloton_id, ride (id, title, duration, instructor_id when present). No device id field exists on workouts; device_type is the hardware model code and platform is what device matching compares (see 8.3) |
| GET /api/workout/{id} | status of the locked workout (8.2) | the same fields as one entry of the workouts list, unwrapped |
| GET /api/workout/{id}/performance_graph?every_n=5 | live metrics for the active workout | metrics[] where slug is "heart_rate": values[] (latest sample), zones[] (slug, min_value, max_value); seconds_since_pedaling_start (array of sample offsets) |

Subscriptions shape (second Chrome pass on the Pi, 11 September 2026, GET /api/user/{id}/subscriptions on the owner's account):

- attached_devices[] entries are { device_id, device_name, device_group, last_attached_at }. device_group values seen: "bike", "tread", "guide". device_name is null for a device the membership has not named (the Guide). There is no id, name, or device_type field. The module reads each entry as { id: device_id, name: device_name or null, group: device_group } and keeps every entry that has at least one of them.
- shared_user_set[] entries carry name (the member's display name, a single string), username, id, image_url, is_profile_private, is_provisional, last_workout_at, total_workouts, and location. There is no first_name, last_name, or is_profile_image_default. The module reads name as the profile's displayName, falling back to username when name is empty or null; is_profile_image_default is read as false when absent, so a household profile's avatar is decided by image_url alone until the member connects and /api/me settles it.
- The subscription object also carries bike_device_name and tread_device_name at the top level. The module does not read them; attached_devices is the device list.

Last workout time: /api/me last_workout_at is stale (the build 2 probe returned a 2020 value against a workout from that day) and must not be used. The latest workout's created_at from the workouts list is the source for "last workout" everywhere it is shown or compared.

Third-party imports: workouts with is_3p_fit_feed_workout true are runs and other activities synced in from Apple Health, Strava, or Fitbit. They appear in the workouts list with COMPLETE status and a created_at of the sync time, and can land at the top of the list while a Peloton workout is in progress. Detection ignores them (8.2).

Device codes, the facts behind the device rule in 8.3 and the display names in src/devices.ts. All rows but the original Bike were observed live on the test membership between September 11 and 16, 2026; the original Bike's codes come from public logs of 2020 and have not been observed by us.

| Hardware or source | device_type | platform | is_peloton_originated_workout | Device filter |
| --- | --- | --- | --- | --- |
| Bike (original) | home_bike_v1 | home_bike | true | bike |
| Bike+ | home_bike_plus | home_bike | true | bike |
| Tread | prism | home_tread | true | tread |
| Guide | t21n8m2 | tiger | true | guide |
| Apple TV app | apple_tv | apple_tv | true | appletv |
| iPhone app | iPhone | iOS_app | true | app |
| iPad app | iPad | iOS_app | true | app |
| Apple Health import | apple_health | iOS_app | false (is_3p_fit_feed_workout true) | none, ignored by detection |

Row and Android app codes have not been observed (15). The plugin records every device_type and platform pair it sees so an unknown one can be reported from the settings page (8.2, 10).

Start latency on both rides was within one fastInterval (10 s) of the workout starting.

fitness_discipline values, observed on the maintainer's account, November 5, 2026: a read-only GET /api/me returned workout_counts with exactly twelve entries, each a slug and a name, and the slug is the workout's fitness_discipline. src/activities.ts is the one table from the plugin's activity ids (what config.json stores and the Activities chips offer) to the disciplines each matches and the name the plugin shows:

| Activity id (config) | Shown as | fitness_discipline | Peloton's name |
| --- | --- | --- | --- |
| cycling | Cycling | cycling | Cycling |
| running | Running | running | Running |
| walking | Walking | walking | Walking |
| rowing | Rowing | caesar | Rowing |
| strength | Strength | strength | Strength |
| yoga | Yoga | yoga | Yoga |
| stretching | Stretching | stretching | Stretching |
| meditation | Meditation | meditation | Meditation |
| cardio | Cardio | cardio | Cardio |
| bike_bootcamp | Bike bootcamp | bike_bootcamp | Bike Bootcamp |
| tread_bootcamp | Tread bootcamp | circuit | Tread Bootcamp |
| row_bootcamp | Row bootcamp | caesar_bootcamp | Row Bootcamp |

Three ids differ from Peloton's slug (rowing, tread_bootcamp, row_bootcamp); they stay as they are so every saved config keeps working and a downgrade still reads it, and matching goes through the table (8.3). The names the plugin shows are Peloton's in sentence case. A discipline outside the table is unknown: it is logged once per run at debug with its raw value, never matches an activity id in the table, and does match "all activities" (and a hand-written config entry equal to it, 6); where the plugin shows it to the user it shows the raw value.

Timeouts: every request is abandoned after 10 seconds, its body included: each API call (API_TIMEOUT_MS), each page and redirect of the login, the revoke, and the avatar proxy. The token endpoint gets 30 seconds, because refresh tokens rotate and an answer that is given up on may carry the only token that still works. A timed out API call is a transient failure (8.2); a timed out login or token call is AuthError at its stage without a status.

## 5. Module boundaries

```
src/
  platform.ts          Homebridge platform: config load, accessory registry, wiring
  auth/peloton-auth.ts login(email, password), refresh(refreshToken), browserStart(), browserFinish(callbackUrl), revoke(refreshToken); nothing else
  api/peloton-api.ts   typed wrappers for the five calls in 4.2; takes an access token, never stores one
  store/account-store.ts   per-account persistence (7)
  poller/poller.ts     the state machine (8)
  poller/rules.ts      pure functions: does this workout match this trigger; zone from sample; hold and dwell logic
  accessories/         trigger sensor, fast polling switch, attention sensor
  ui/server.ts         @homebridge/plugin-ui-utils server (10)
  config.ts            config types and validation (6): defaults, clamping, generated ids
  activities.ts        the one table from activity id to the fitness_discipline values it matches and the name shown for them (4.2)
  devices.ts           the one table from device_type to display name (4.2, 10); an unmapped code displays as the raw code
  rate-limit.ts        pure helpers the api and auth modules share: is a response rate limited, Retry-After in seconds (8.2)
  scripts/auth-probe.mts   standalone auth probe for the Pi, compiled to dist/scripts/auth-probe.mjs; imports the auth and api modules and nothing else.
                           dist/scripts/ is built by npm run build but not published: package.json files excludes it (14), so the probe runs from a clone of the repository only
homebridge-ui/public/  settings page (design/README.md)
fixtures/              recorded, sanitised JSON used by tests
```

peloton-auth.ts is the only file that knows Auth0 URLs, the client id, scopes, or HTML form handling. When Peloton changes the login flow, the fix is inside this file.

### 5.1 Auth errors

All auth failures throw AuthError with stage in: authorize, credentials, callback, exchange, refresh, verification_required, state_mismatch, expired_code, malformed_callback, revoke. Includes the HTTP status where there was one, and an optional `code`, the OAuth error code when the response had one (for example invalid_grant), which the store uses to tell a dead session from a transient refresh failure. `rateLimited` is true when the response was rate limited (8.2: HTTP 429, or any non-2xx whose body starts with "error code: 1015"), on the token endpoint (refresh and exchange), the login page, the credentials POST, and the callback page, with `retryAfter` the response's Retry-After in seconds when it had a usable one; the stage is classified as before, so a rate limited credentials POST is still stage authorize. ApiError carries the same two fields. Never includes response bodies, tokens, or the password. Log lines print stage and status only.

## 6. Configuration (config.json)

```json
{
  "platform": "Peloton",
  "name": "Peloton",
  "accounts": [
    { "id": "a1", "email": "owner@example.com", "password": "...", "userId": "8084e81d...", "displayName": "Alex" }
  ],
  "triggers": [
    { "id": "t1", "type": "workout", "name": "Workout", "accessory": "occupancy",
      "who": "anyone", "activities": ["cycling", "running"], "device": "any", "holdAfterEnd": 90 },
    { "id": "t2", "type": "hrZone", "name": "Zone 4 or higher", "accessory": "occupancy",
      "who": "8084e81d...", "zone": 4, "holdTime": 20 }
  ],
  "polling": { "fastSwitch": true, "fastSwitchName": "Peloton fast polling",
               "fastInterval": 10, "standbyInterval": 120, "calloutDismissed": false },
  "advanced": { "fastSwitchAutoOffMinutes": 120, "keepFastAfterEndMinutes": 5, "openWorkoutLimitMinutes": 180,
                "attentionSensor": false, "dailyCheckIn": "03:00" },
  "debug": false
}
```

Rules:
- A mistake never removes an accessory. A trigger whose id is missing, repeated (accounts and triggers share one set of ids) or invalid does not run and logs one error line; it never runs under a generated id, which would replace its accessory at every start. config.ts reports these, a triggers value that is missing or not a list, and an advanced or advanced.attentionSensor that cannot be read, as problems, and the platform keeps the accessories they concern (9). An empty triggers list is a choice, not a mistake: it removes the triggers.
- accounts[].id and triggers[].id are generated by the UI on creation, never shown, never edited: crypto.randomUUID where the page has it, else a version 4 UUID from crypto.getRandomValues, since randomUUID exists only in a secure context and the Homebridge UI is usually served over plain http. Accessory UUIDs derive from them, so renaming never orphans an accessory.
- accounts[].password is optional: absent for accounts connected through the browser path. userId is filled by the plugin after the first successful connection and written by the settings page on save.
- Account entries written by the settings page carry id, email, displayName, and userId (the last two from the store when config lacks them), and password only when the user entered one on the page or one was already stored; a stored password is written back unchanged and never shown in the form.
- who is "anyone" or an account userId. hrZone triggers never use "anyone".
- activities absent or empty means all. Each entry is an activity id from the table in 4.2. A Peloton slug written by hand (caesar, circuit, caesar_bootcamp) is valid: validation normalises it to its id (rowing, tread_bootcamp, row_bootcamp) with no warn line, and the settings page reads it the same way. Any other entry is kept, so a restricted list never widens to all activities, gets one warn line saying it is not a known activity and is matched as written, and matches a workout whose fitness_discipline equals it exactly, as in 1.0.3.
- device is "any", "bike", "tread", "guide", "appletv", or "app". Any other value becomes "any" with a warn line.
- config.schema.json mirrors this shape with the defaults above, the settings page copy as titles and descriptions, and marks the custom UI (customUi true, customUiPath ./homebridge-ui). It carries the constraints the page enforces: fastInterval 5 to 3600, standbyInterval 0 or 30 to 86400, holdAfterEnd 0 to 86400, holdTime 0 to 3600, fastSwitchAutoOffMinutes 1 to 1440, keepFastAfterEndMinutes 0 to 1440, openWorkoutLimitMinutes 30 to 720, name and triggers[].name required, an hrZone trigger's who a member (never "anyone"), device one of any, bike, tread, guide, appletv, app, and never fastSwitch false together with standbyInterval 0. Trigger names must differ from each other (case-insensitive); the page enforces it and the schema states it, since JSON Schema cannot express it across items.
- The settings page (design/README.md) is the normal editor. It pushes the block through updatePluginConfig and the host's Save writes config.json; the plugin's UI server never writes config.json.
- Validation (config.ts): invalid values are clamped or defaulted with one warn line each and never a crash. fastInterval has a range of 5 to 3600, standbyInterval is 0 or 30 to 86400 (a value between 0 and 30 becomes 30), holdAfterEnd a range of 0 to 86400, holdTime 0 to 3600, zone 1 to 5, fastSwitchAutoOffMinutes 1 to 1440, keepFastAfterEndMinutes 0 to 1440 (default 5), openWorkoutLimitMinutes 30 to 720 (default 180). The maximums keep every timer below the 2147483647 ms Node can take, above which it fires at once; dailyCheckIn must be HH:MM. An unknown trigger type becomes workout and an unknown accessory kind occupancy. A missing, duplicate, or unsafe account id (a trigger's is covered above) is replaced by a generated id for the run with a warn line asking the user to save the config from the settings page so the id persists. An hrZone trigger whose who is "anyone" is kept, warned about, and never turns on.

## 7. Account store

Path: {homebridge storagePath}/homebridge-peloton/accounts/{account id}.json, file mode 0600, directory 0700.

```json
{ "userId": "...", "username": "...", "displayName": "...", "imageUrl": "...", "isProfileImageDefault": false,
  "accessToken": "...", "accessTokenExpiresAt": 1789000000000, "refreshToken": "...",
  "hrZones": [{ "zone": 1, "min": 0, "max": 110 }, ...], "maxHr": 168,
  "isOwner": true, "devices": [{ "id": "...", "name": "Bike+", "group": "bike" }], "householdFetchedAt": 1789000000000,
  "devicesSeen": [{ "deviceType": "home_bike_plus", "platform": "home_bike", "discipline": "cycling" }],
  "state": "connected" | "reconnect_needed" | "not_connected",
  "lastCheckedAt": 1789000000000, "lastError": { "stage": "refresh", "status": 403, "at": 1789000000000 } }
```

- Writes are atomic: write to a temp file in the same directory, then rename. A refresh is not considered complete until the new refresh token is on disk.
- Access tokens are refreshed when within 6 hours of expiry, or on any 401. withValidToken refreshes at most once per call: a second 401 after a successful refresh is rethrown as ApiError so the poller's transient-failure handling in 8.2 applies. Its forceRefresh option refreshes unconditionally; the daily check-in uses it.
- Before refreshing, the store re-reads the account file. If another caller has already persisted a rotation with a fresh access token, that rotation is reused; a retired refresh token is never sent to Auth0.
- One refresh at a time runs across the two processes that share the store, the platform and the settings page's server: with rotating tokens the second of two refreshes with one token is refused. The lock is {account id}.json.lock next to the account's file, taken over after 60 s when its process is gone; a refresh waits up to 45 s for it. The poller's other changes to a record go through update, which reads the file again right before the rename and starts over when the tokens moved, so a rotated token is not overwritten with the one it replaced. An account removed during its refresh is not written back.
- An early refresh (within 6 hours of expiry) that fails for any reason but a rate limit or invalid_grant does not stop the call: it goes on with the access token, and the next early refresh waits 5 minutes. A rate limit is rethrown, since the household pauses for it (8.2).
- A refused refresh token counts only when it is still the one on file; tokens saved meanwhile stand.
- A file that cannot be read is skipped with one warn line, so it does not take the other accounts down with it.
- On invalid_grant the store sets state reconnect_needed and lastError, and removes the dead refreshToken from the record. The access token stays until it expires, for the grace in 8.2, unless Peloton answered 401 to it. Identity fields, zones, and maxHr are kept so the settings page can still show the profile.
- hrZones holds customized_heart_rate_zones from /api/me (empty when unset) and maxHr the customised max, else the default max. Both are the fallback for zone bounds (8.3).
- isOwner is set by the subscriptions call at check-in (true when a subscription's owner.id is the account's userId). devices, on the owner's record only, is the union of attached_devices across the owned subscriptions as { id: device_id, name: device_name or null, group: device_group } (4.2). Devices are keyed by id, else by name, else by group, so none is dropped or folded into another; a device Peloton has not named (the Guide) keeps name null and the settings page shows its group (10). householdFetchedAt, on the owner's record only, is the time of the subscriptions read that last wrote devices and the household profiles; /status re-reads the membership when it is missing or older than one hour (10), and a member's record carries neither field. A record written by an earlier build holds devices without a group, which read as an empty group until the next subscriptions read. Device matching does not use devices (8.3).
- devicesSeen is every device_type and platform pair the poller has observed on the membership, each with the fitness discipline of the workout it was first seen on, in order of first sighting (8.2). The poller writes it on the owner's record (isOwner true) when the store knows one, else on the polled account's record; /devices-seen reads the union across records (10). Nothing else about a workout is kept for it (2, item 12).
- state is persisted so the settings page shows the right pill immediately after a restart.
- lastCheckedAt is the time of the account's last successful call: every successful poll writes it (8.2), as do a token refresh, the daily check-in, and the profile requests of the settings page. /status reads it for the Last checked line (10).
- Household profiles that have never connected exist in the store with state not_connected and no tokens, populated from the owner's subscriptions call. Their file is keyed by the member's userId, since no config account id exists for them yet; a member that already has a record with that userId is not duplicated. Their displayName is the shared_user_set entry's name (one display string; the entry carries no first_name or last_name, 4.2), else the username when name is empty or null. Every later subscriptions read (connect, check-in, /household, and the hourly refresh on /status) brings an existing profile up to date with the member's current username, name, and photo; a record that connected on its own is never overwritten by the profile.
- Removing an account in the UI revokes its refresh token with Auth0 when the record holds one, best effort, then deletes its file (/remove, 10).
- When a configured account connects and its profile names a userId for which a household profile file exists (keyed by that userId, no tokens), the profile file is removed: the account now stands for that member and the settings page shows one card (connectWithTokens, 10).

## 8. Poller

One loop per platform. All timing uses an injectable clock so tests can drive it.

### 8.1 States

- standby: Fast polling switch off, no workout locked. Poll every connected account at standbyInterval, staggered evenly across the interval, except for keepFastAfterEndMinutes after any workout end, when the fast interval applies (8.4). If standbyInterval is 0, no polling at all outside that window.
- scanning: switch on, no workout locked. Poll every connected account at fastInterval, staggered.
- locked: one account has a workout IN_PROGRESS. Poll only that account at fastInterval. Add the performance_graph call on each poll only if at least one hrZone trigger targets that account.
- released: the locked workout has ended and at least one workout trigger is still in its holdAfterEnd. Poll only that account's workouts list at fastInterval, which is where a stacked class shows up; a new IN_PROGRESS id locks on again and keeps the sensor on without a gap.
- Transitions: standby or scanning to locked on the first IN_PROGRESS seen. locked to released when the workout ends, then to scanning when the switch is on, or to standby when it is off, once holdAfterEnd has elapsed for every trigger that was on (at once when none was). Switch turning off during locked or released does not leave that state (the workout is followed to its end).
- Any switch change triggers an immediate poll cycle before the new schedule starts, except during a rate limit pause (8.2), when the change takes effect as the pause ends: in standby or scanning every account is polled at once and the staggered schedule restarts; in locked or released the followed account is polled at once.
- Stagger: at startup the first account polls immediately and the others follow at equal fractions of the interval. After an immediate cycle or a release, every account's first slot is one fraction away.

### 8.2 Workout detection per account

- Latest workout = data[0] of the workouts call. A workout is detectable when is_3p_fit_feed_workout is false and status is IN_PROGRESS or COMPLETE. A third-party import (Apple Health, Strava, or Fitbit) or an unknown status is ignored for detection: it never starts a workout, never ends one, and never becomes the last seen id.
- Started: status IN_PROGRESS and id differs from the last seen active id.
- While locked, the poller polls GET /api/workout/{id} for the locked workout's status instead of the list, so a synced import arriving mid-workout cannot end it. Once that call returns COMPLETE, the end is processed and the next cycle returns to the list, which is also where a stacked class shows up.
- Ended: status COMPLETE for the locked workout from GET /api/workout/{id}. A new IN_PROGRESS id in the list after the locked workout completes is an end followed by a start (stacked classes). When the locked account drops out of polling (invalid_grant), the workout is treated as ended so no sensor stays on.
- Open workout limit: a workout counts as open too long once now passes its start (start_time, else created_at; with neither, never) plus a limit. A class, a workout whose ride has a planned length (ride.duration above 0), gets that length plus 20 minutes; a workout without one (Just Ride, Just Run, a free workout) gets advanced.openWorkoutLimitMinutes (default 180, 30 to 720). At the limit itself the workout is still open. While locked, a timer of its own ends the workout right after the limit, whatever a request in flight or a rate limit pause is waiting for, and an answer that arrives later changes nothing; the check also runs on every locked tick before the GET /api/workout/{id} call and whatever that call would return, so neither a workout Peloton leaves IN_PROGRESS (someone walks away and never finishes) nor a network outage keeps a sensor on or the household on fast polling. When it trips, that tick makes no request and the end is processed exactly like a COMPLETE (workoutEnded, the holds, the keep-fast window, the auto-off re-arm, released), with its own info line (11) in place of the workout ended line. The id stays the last seen active id, so a later list poll that still shows it IN_PROGRESS does not lock on it again, and a later COMPLETE for it changes nothing. The limit is taken from the workout seen at lock-on and refreshed from each GET /api/workout/{id} answer that carries a start time. In detection (standby, scanning, released, and the first poll at startup) an IN_PROGRESS workout already past its limit is not a start; the poll logs one debug line with its id.
- A workout already IN_PROGRESS at plugin startup counts as started on the first poll, unless it is already past its open limit.
- Every poll result is logged at debug with the workout id, status, discipline, device_type, and platform, so a new hardware code can be checked against the platform rule (8.3). The discipline there is the raw slug. A detectable workout whose discipline is not in the table in 4.2 logs one debug line per discipline per run, "Unknown fitness discipline {x}: it matches all activities, or an activity written in config as the same value".
- Devices seen: every workout a poll returns, list or locked and imports included, has its device_type and platform pair recorded the first time it is seen (7): the pairs already stored are read once from the store and kept in memory, a new pair is appended to the owner's record with the workout's fitness_discipline, and a failure to write it is logged at debug and is not a poll failure. A pair whose device_type has no display name (src/devices.ts) is unknown, and its first sighting logs one info line, "New Peloton device seen: device_type={x}, platform={y}. Open the settings page, Advanced, Devices seen, to report it."; a known code is recorded silently. A pair is never reported twice, across restarts included.
- Every successful poll writes lastCheckedAt on the account record (7), so the settings page's Last checked line follows polling rather than the last sign-in or refresh. A failure to write it is logged at debug and is not a poll failure.
- Rate limits: Peloton and its CDN rate limit per IP address, so polling harder makes it worse. A response is rate limited when its status is 429, or when it is any other non-2xx whose body text starts with "error code: 1015" (the CDN's rate limit page); the body is read only to classify the response and is never logged or kept. Retry-After is read as delta-seconds or an HTTP-date (RFC 9110, all three date forms); anything else is ignored. When a poll or a token refresh (on a poll or the daily check-in) is rate limited, polling pauses for the whole household, since every account shares one IP address: the wait is Retry-After clamped to at least the interval the household is on (the fast interval while a workout is followed, else the list interval) and at most 30 minutes; without Retry-After it is 2 minutes, doubling on each consecutive rate limited poll up to 30 minutes, with the same floor. The count resets on the next successful poll. Each pause logs one warn line (11) with the HTTP status and the wait in seconds; a rate limited answer that arrives while a pause is already running (another poll of the same cycle) starts nothing and logs nothing. A rate limit is not a backoff failure and never drops the account. During the pause no account is polled, the Fast polling switch and its immediate poll only change the state (scanning or standby), and a heart-rate condition is false from the start of the pause (no sample can arrive). When the pause ends a locked or released account is polled at once, the open workout limit checked first, and otherwise the staggered schedule restarts with the first account at once, at the interval the switch now calls for. Holds, the keep-fast window, and the auto-off timer run on their own timers through a pause.
- Other transient API failures (network, 5xx, a second 401 after a refresh) keep the last known state and retry on the next tick with backoff: from the third consecutive failure the account's interval doubles (20 s, 40 s, 60 s on a 10 s base) up to 60 s, or the base interval when that is longer, until a success. The third failure logs one warn line with the HTTP status and the new interval; other failures log at debug. A 401 goes through refresh once; a refresh failure with invalid_grant marks the account reconnect_needed, drops it from polling, logs the sign-in expired line, and raises accountStateChanged for the attention sensor.
- Grace: an account whose sign-in Peloton has ended (state reconnect_needed) and whose access token has not expired is polled on, when the re-login below did not help, until the token expires or Peloton answers 401. It is dropped and raised as reconnect_needed first, so the attention sensor is on throughout, and one warn line says for about how many hours polling goes on (11). The same holds at startup.
- Re-login after invalid_grant: when the dropped account has a password in config, the platform attempts login() once, not in a loop. Success runs the connect flow (10), logs the Connected line, puts the account back on the schedule, and raises accountStateChanged with state connected so the attention sensor clears. Failure logs the sign-in failed line once and leaves the account reconnect_needed; the attention event stands until the settings page connects it or the next restart signs it in.
- The poller keeps only the latest workout and the latest sample offset per account, and raises events for the platform: workoutStarted, workoutEnded, sampleReceived, accountStateChanged, switchChanged, switchAutoOff, triggerChanged, checkInComplete.

### 8.3 Trigger evaluation (pure, in rules.ts)

Workout trigger matches when: who is "anyone" or equals the account userId; activities is empty or holds an activity id whose disciplines in the table in 4.2 include the workout's fitness_discipline (rowing matches caesar, never a literal "rowing"), or holds an entry outside the table equal to the fitness_discipline as written (6); device is "any" or matches. Device matching is by the workout's platform: "bike" matches platform home_bike (the Bike and the Bike+), "tread" matches platform home_tread, "guide" matches platform tiger, "appletv" matches platform apple_tv, and "app" matches platform iOS_app or android_app when is_peloton_originated_workout is true (the iPhone, iPad, and Android apps); "any" matches every workout. Workouts carry no device id field (settled by the build 2 probe) and device_type is the hardware model code (home_bike_plus, prism, t21n8m2, apple_tv, iPhone, iPad), which stays in the debug poll line and in the devices seen list (8.2) but is not compared. An import (platform iOS_app with is_peloton_originated_workout false) is never detectable (8.2) and would match only "any"; a platform the plugin has not seen matches only "any". The page labels are Any device, Bike, Tread, Guide, Apple TV, and Phone or tablet app, with the caption "Bike and Tread cover every model of each. Guide is a class on the Peloton Guide. Apple TV and Phone or tablet app are classes taken in the Peloton app." The who and activities checks run first.

The sensor is on from start until end plus holdAfterEnd seconds. A new matching workout during the hold keeps it on without a gap. Trigger changes are logged and raised as events at the moment they happen: holds run on their own timers, not on the next poll.

Heart-rate zone trigger: from each performance_graph poll take the latest heart_rate sample. Zone bounds, in priority order: zones[] on the heart_rate metric in performance_graph; customized_heart_rate_zones from /api/me (hrZones in the store); otherwise Peloton's defaults from max heart rate (customized_max_heart_rate, else default_max_heart_rate, maxHr in the store): zone 1 below 65 percent, zone 2 65 to 75, zone 3 75 to 85, zone 4 85 to 95, zone 5 95 and above, with each lower bound rounded down to a whole beat (on a 168 max this gives 109, 126, 142, and 159, the bounds performance_graph reports). The zone of a sample is the highest zone whose lower bound it reaches; without bounds the zone is unknown and the condition false. Condition is zone at or above the configured zone. The sensor turns on after the condition has held for holdTime seconds and off after it has been false for holdTime seconds, and always off when the workout ends. A sample counts as new when the last seconds_since_pedaling_start offset changed; the second consecutive poll without a new sample (or with a failed graph call) makes the condition false. No heart_rate metric at all: log once per workout at info, sensor stays off.

### 8.4 Fast polling switch

- Exposed as a Switch service, writable. Off at startup.
- Auto-off: a timer of fastSwitchAutoOffMinutes counted from the later of the switch turning on and the last workout ending, so it is re-armed on switch-on and on every workout end while the switch is on. When it fires, the switch turns off, a log line says so, and switchAutoOff is raised; a locked or released workout is still followed to its end. A manual off cancels the timer.
- With no connected account, and none that a running startup sign-in or re-login could still add, the switch turns back off with one info line (11): on, it would show polling that is not there.
- When fastSwitch is false in config, the accessory is removed and the poller behaves as if the switch were permanently off.
- Keep fast polling after a workout ends: on every workout end the poller keeps the fast interval for advanced.keepFastAfterEndMinutes (default 5, 0 for none), whether the switch is on or off, so a second workout is caught within one fast interval. The window is counted from the workout end, so it overlaps holdAfterEnd; once the hold releases, standby or scanning polls at the fast interval until the window closes, then follows the switch state: with the switch off the household goes back on the standby schedule (no polling at all when standbyInterval is 0), with it on nothing changes. A window closing while a workout is locked or released changes nothing, and the next end starts a new window. The window does not move the auto-off timer.

### 8.5 Daily check-in

At dailyCheckIn local time (the process time zone), and again every day after: for each connected account refresh the token, fetch /api/me (zones, avatar, name), and for the owner fetch subscriptions to update household profiles and devices in the store. Subscriptions are read for every account whose owner status is unknown; the first check-in settles isOwner. Runs even when standbyInterval is 0. Failures follow 8.2: invalid_grant drops the account, a rate limited call starts the household pause and leaves the remaining accounts for the next check-in, anything else skips the account until the next check-in. A check-in that falls inside a rate limit pause is skipped with one debug line and runs again the next day. Ends with the check-in log line counting the accounts refreshed without error.

### 8.6 Attention needed sensor

Occupancy service, on while any account is in reconnect_needed, off otherwise. Created only when advanced.attentionSensor is true.

## 9. Accessories

- One accessory per trigger. Service is OccupancySensor or Switch per accessory kind. Switch triggers are read-only in effect: a write from the Home app is acknowledged and the value is immediately re-set to the computed state (the Home app then shows the true state).
- Accessory names come from the trigger name and are refreshed at startup, on the accessory and on the service's Name; UUIDs are hap.uuid.generate over "homebridge-peloton:trigger:{trigger id}". Changing accessory kind replaces the service in place, keeping the accessory UUID: the other kind's service is removed and the wanted one created.
- Fast polling switch accessory UUID is hap.uuid.generate over "homebridge-peloton:fast-polling-switch"; the attention sensor over "homebridge-peloton:attention-sensor". Their names are polling.fastSwitchName and "Peloton attention needed".
- Accessory information: Manufacturer "Alex Rodriguez", Model "Peloton trigger" / "Peloton fast polling switch" / "Peloton attention sensor", Serial the trigger id (or "fast-polling-switch" and "attention-sensor"), Firmware the package version.
- Reconciliation by id on every start, and so after every config change (Homebridge restarts the plugin when config.json is saved): a trigger id with no cached accessory gets one registered; a cached accessory whose id left config is unregistered, as are the Fast polling switch when polling.fastSwitch is false and the attention sensor when advanced.attentionSensor is false, unless a problem in 6 is why it is not wanted: then it stays registered, shows No Response, and one error line names it; a cached accessory whose kind changed has its service swapped in place. Cached accessories that stay are renamed from their trigger and passed to updatePlatformAccessories so renames persist. Accounts are reconciled by config account id against the store (7, 10): accounts with a password and no usable stored sign-in are signed in at startup, records whose id left config by hand are left in place and ignored.
- No Response: an accessory nothing drives answers every read and write with SERVICE_COMMUNICATION_FAILURE. Without a handler HomeKit would keep showing the cached value of the last run and accept a flip that does nothing. Nothing is stored, so the next start with a sound config works as before.
- Triggers answer the same way while their value is not known. On is always known: a workout was seen, and the hold or the open workout limit (8.2) ends it. Off is known only while at least one account the trigger watches answers: it is polled, has answered in this run, and has fewer than three failed polls in a row. With a standby interval of 0, off is also known in standby, where not polling is the household's choice, as long as a watched account is connected. A rate limit pause does not change it. Reads ask the poller each time (isTriggerKnown); a write to a Switch trigger that is not known fails too.
- On didFinishLaunching the accessories are reconciled first, before anything waits on a disk or a network; then the accounts with a stored sign-in are polled; then the startup sign-ins run, each account joining as it connects (10). When the launch fails (the storage folder cannot be used), one error line says so and every accessory shows No Response. Every timer stops on the Homebridge shutdown event.

## 10. Settings UI server (@homebridge/plugin-ui-utils)

homebridge-ui/server.js starts the compiled src/ui/server.ts, a HomebridgePluginUiServer that opens the account store under the Homebridge storage path and answers the requests below through src/ui/handlers.ts, over the same store, auth, and API modules the platform uses. It reads and writes the account store directly, never returns tokens to the page, never reads or writes config.json (the page holds the block from getPluginConfig and writes it through the host's normal save), and logs nothing but the one debug line of a failed revoke on /remove (11). Passwords and callback URLs are used for the one request that carries them.

Every answer is { ok: true, ... } or { ok: false, stage, status? } where stage is an auth stage from 5.1, or "api" for a Peloton API or network failure, with the HTTP status when there was one. A request whose payload has no valid account id (or no email, password, or callbackUrl where one is required) is rejected before anything runs; the page shows its generic server message for it.

| Request | Body | Response |
| --- | --- | --- |
| /status | none | accounts[] (every stored record, connected or not) with id (the store key: the config account id, or the member's userId for a household profile), userId, displayName, username, avatar (true when /avatar has a photo), isOwner, state, lastCheckedAt, lastWorkoutAt (created_at of the latest Peloton workout in the workouts list in epoch milliseconds, asked at most once a minute per connected account; null for an import at the top, an empty list, an unconnected account, or a failed call; never /api/me last_workout_at); devices[] (id, name or null, group) from the owner's record; version. Runs the household refresh below first |
| /connect | id, email, password | ok with account (a /status summary), or error with stage |
| /browser/start | id | ok with authorizeUrl; verifier and state kept in server memory for 10 minutes keyed by account id, a new start replacing the old one |
| /browser/finish | id, callbackUrl | ok with account, or error with stage: expired_code without a live session (none started, ten minutes passed, or the account removed); state_mismatch or malformed_callback from the auth module leave the session in place so the right link can still be pasted; a used or expired code (expired_code from the exchange) ends the session; any other exchange failure keeps it |
| /test | id | fetches /api/me with the stored session (refreshing when due), updates the profile, and answers ok with lastCheckedAt; refresh (with status) when the session is dead, refresh without status for an account with no tokens, api for a Peloton failure |
| /household | none | re-reads subscriptions for every connected account that may own a membership, updates household profiles and devices (7), and answers like /status; a single owner's failure is reported by stage |
| /remove | id | reads the account's record and, when it holds a refresh token, revokes it with Auth0 (4.1, revoke in the auth module: POST /oauth/revoke, JSON body client_id and token, no redirects followed, a 10 s timeout); then deletes the account file and everything the server remembers about the account (browser session, avatar, last workout); ok. The revoke is best effort: any failure (a non-2xx, a redirect, a network failure, the timeout) logs one debug line with stage revoke and the HTTP status only, the file is deleted regardless, and /remove never fails because of it |
| /devices-seen | none | devices[] (deviceType, platform, discipline, disciplineName, name, known): every pair in devicesSeen across the stored records (7), in order of first sighting and without duplicates; discipline is the raw slug as stored, disciplineName its name from src/activities.ts or the raw slug when it is unknown (4.2); name is the display name from src/devices.ts or the raw code, known is true when the code has one; an entry without string codes is left out |
| /avatar | id | { ok, status 200, contentType, data (base64 image bytes) } proxied from image_url and served from memory for 24 hours. contentType is the CDN's content-type when it says image/*, else the type read from the first bytes (JPEG, PNG, GIF, or WebP), since the CDN behind image_url does not always say image/* (S3 answers binary/octet-stream for an object stored without a content type); { ok, status 204 } when isProfileImageDefault, the record has no https image_url, or the account is unknown; api with the CDN status for a failed answer or one whose bytes are not an image |

Household refresh on /status: before answering, /status re-reads the membership for every connected account that may own one (tokens, a userId, and isOwner not false) whose householdFetchedAt is missing or older than one hour, and applies the household to the store (7: devices, householdFetchedAt, and the not_connected profiles). A page opened after an upgrade or a change on the membership then shows current names and devices without waiting for the daily check-in (8.5). A failure on that read is swallowed: /status answers from the store as it stands, householdFetchedAt is left unchanged so the next /status tries again, and a dead session is already marked reconnect_needed by the store. /household reads unconditionally, as before.

Error stage to page message mapping (page copy lives in design/README.md):
- credentials: "Peloton did not accept that email and password."
- authorize, callback, exchange: "Peloton sign-in did not complete. You can connect using your browser instead." and the Sign in with browser link is promoted to an outlined button.
- verification_required: "This account has extra verification turned on. Use Sign in with browser."
- malformed_callback: "That does not look like the Peloton callback address. It should start with members.onepeloton.com/callback."
- state_mismatch: "This link was from an earlier attempt. Click Open Peloton sign-in again and use the new one."
- expired_code: "The sign-in link expired. Click Open Peloton sign-in and try again."
- refresh: "Sign-in expired. Reconnect to resume polling." and the card flips to Reconnect needed.
- api: "Peloton did not answer (HTTP {status}). Try again in a moment.", without the parenthesis when there was no status.

Password handling: the page sends the password to /connect once; the server performs the login and stores tokens. The page also writes the password to config.json through the host's normal save so the plugin can re-login headlessly after invalid_grant; on later saves a stored password goes back unchanged and is never shown in the form (6). The browser path stores no password. The unsaved draft the page keeps in localStorage never holds passwords.

Connect flow (store/account-connect.ts, shared by the settings page, the startup sign-in, and the re-login in 8.2): connectAccount runs login() once and hands the tokens to connectWithTokens, which the browser path calls directly. connectWithTokens saves the tokens with state connected before anything else; getMe fills userId, username, displayName (kept when the record already has one, unless it is only the username standing in for a name, which the profile's "first_name last_name" replaces), imageUrl, isProfileImageDefault, zones, and maxHr; a household profile file keyed by that userId is then removed (7); getSubscriptions settles isOwner and, for the owner, the household profiles and devices (7). AuthError from the login propagates untouched so the caller logs its stage; a profile failure after a successful login leaves a connected account whose profile the next check-in completes, and the UI server reports it as api.

Startup sign-in: on didFinishLaunching, while the accounts already signed in are polled, the platform runs the connect flow once for each configured account that has email and password and whose store record is missing, not_connected, or reconnect_needed, one account after another in config order. Success logs the Connected line. AuthError logs the sign-in failed line once, leaves the record as it was, and skips the account for this run. A rate limited sign-in (8.2) logs the sign-in rate limited line instead, and the startup sign-ins after it are skipped for this run with one line each, since every account signs in from the same IP address; nothing is retried in a loop. The re-login after invalid_grant (8.2) is one attempt either way and logs the rate limited line when it is rate limited. Accounts with tokens already stored are not re-logged in.

Owner detection: the owner is the account whose getSubscriptions returns a membership with owner.id equal to its own userId; isOwner is set from that, never from config order.

Page-side host contract: the Homebridge UI wraps the page in its own document inside a modal iframe and sizes the iframe to document.body.scrollHeight (plus 10 px) whenever the plugin-ui-utils client posts it, and links its own stylesheet (which sets `html, body { height: 100% }`) into the iframe after the plugin's. The page runs on the Homebridge Plugin Shell (design/README.md, Shell): the shell stylesheet from homebridge-notify-switch v1.3.2 is copied into homebridge-ui/public/index.css without edits, and its rule `:root, :root > body { overflow: hidden; height: auto }` makes the iframe document a page that is never a scroll container: no fixed or percentage height anywhere, so the host's resize never posts a new, larger height, the banner's top margin stays inside the measured height, and a wheel gesture over the page goes to the host's modal rather than latching on a scroll range of the iframe's own. Nothing on the page calls scrollIntoView; moving focus is what brings a field into view. The page still calls the client's fixScrollHeight after every section render, every card toggle, and every summary box change so the host measures the new content at once; a host without it is left alone. Every colour is a host Bootstrap variable with the host's light value as the fallback, re-declared under the host's dark marker (`body.dark-mode`, `body[class*="config-ui-x-dark-mode"]`) by the shell stylesheet on the root element, where the page's own tokens read them; the host's dark themes grey every .btn-link with an important rule, which the shell's own rule of the same weight answers, reading each text button's intent (Remove red, the help toggle and Cancel secondary, the summary box entries the box's colour, everything else the link colour).

Page-side shell behaviour (design/README.md, Shell; the shell's rules cited by id): the summary box sits in the page flow after Settings and before the closing paragraph, in the warning tone with no shadow (F4); its entries read "{Card}: {message}" and, clicked, focus the named control itself, opening a collapsed trigger card or the Advanced disclosure first and rebuilding nothing (T5); an empty required field reads "{Label} is required." from the one label table the sections render from (W4); the unsaved draft in localStorage is written only once the user has changed something on the page, holds no passwords, is offered back only over a saved Peloton configuration it differs from, and is never offered on a page that opens with no saved Peloton configuration, where one left from before the first save is removed (M1). The Settings section is the intro and one collapsed Advanced disclosure holding, in this order, Name, Debug logging, Fast polling switch turns off after (minutes), Keep fast polling after a workout ends (minutes), Treat an unfinished workout as ended after (minutes), Attention needed sensor, Daily check-in time, the read-only Devices seen block, and Restore from backup; it opens when anything inside differs from its default, when a field inside turns invalid, and when a summary entry targets one (C3). The Devices seen block lists every pair from /devices-seen (read at load and after every /status refresh) as "{display name} ({device_type}, {platform})" with an outlined Known tag or a warning Unknown tag, a Copy report button on each Unknown row, and the caption "The plugin keeps only the device codes it has seen (device type and platform), nothing about your workouts. Copying a report shares those two codes, the workout type such as cycling or strength, and the plugin version. No names, dates, class titles, or account details are included." followed by the link "Report it on GitHub" to the repository's new issue page with the device-report template preselected; with no pair it reads "None seen yet. The list fills in as the plugin polls." Copy report puts exactly "Unknown Peloton device", "device_type: {x}", "platform: {y}", "discipline: {fitness_discipline}", "plugin: homebridge-peloton {version}", one per line, where the discipline line carries the raw slug followed by its readable name in brackets when the plugin knows the slug and the name differs ("discipline: caesar (Rowing)"), since the report exists to identify codes exactly, on the clipboard (the async clipboard API, else a hidden textarea and the copy command, since the Homebridge UI is usually served over plain http) and toasts "Report copied. Paste it into the GitHub issue."; when neither works, the report text is shown under the row in the shell's status box with "Could not copy. Select the report below and copy it by hand." The block has no control and takes no part in validation. Trigger cards are collapsible: the whole header row toggles (click, Enter, Space), a chevron sits at the right edge, the link reads "Show settings" while collapsed and "Done" while open, the help toggle shows only while open, a muted summary of the key values follows the badges while collapsed, and the only trigger, a newly added one and a duplicate open expanded. Add trigger creates a Workout card directly and focuses its Name; there is no chooser while Heart-rate zone is not offered (2), and a stored Heart-rate zone card carries the badge "Not offered in this release" after its type badge. Three Peloton exceptions to the shell's contract stand and are recorded here: trigger cards have no footer primary action (C4 allows at most one; Peloton has none), Polling renders uncarded on the page grid although it is not the Settings section (R5), and the Checking pill spins (the shell allows no animation beyond button colour and the chevron).

Page-side start: the page draws the configuration at once and asks /status afterwards, since that may wait on Peloton. Until the first answer every account card reads Checking, no trigger says Not connected, and a page without accounts reads "Checking your accounts."

Page-side config mistakes: configProblems in model.js finds what in the saved block would cost an accessory once the page saves (a trigger without a usable id, a triggers list that is missing next to accounts or is not a list, an attention sensor setting that is not true or false), and a warning banner under the reconnect banner names it. It does not hold Save back. A Workout trigger needs at least one activity, since an empty list means all of them. An activity outside the table in 4.2 shows as a chip of its own with a line under the chips, is kept as written on save, and can be removed by clicking it.

Page-side account state: the page shows one card per config account (with the store's summary when there is one) and one per store record config does not name, in that order; a household profile connected from the page gets a config entry with a generated id, and the server removes the profile file. The Checking pill shows while a card's request is in flight. Ids for accounts and triggers are generated on the page (6) and are never shown.

## 11. Logging

Info level, one line each, never more than one per event:
- "Connected {displayName} (@{username})"
- "{displayName}: workout started ({discipline}, {title})" where discipline is the fitness_discipline's name from the table in 4.2 ("Rowing" for caesar), else the raw value for an unknown slug, and title is ride.title when present, else the workout's title, else its name; "{displayName}: workout started ({discipline})" when none of them is set, so an app class never logs an empty title
- "{displayName}: workout ended"
- "{displayName}: workout still open after {minutes} minutes, treated as ended", where minutes is the open limit (8.2), in place of the workout ended line for that end
- "{trigger name}: on" / "{trigger name}: off"
- "Fast polling switch on: scanning {n} accounts every {fastInterval}s"
- "Fast polling switch off"
- "Fast polling switch turned off automatically after {minutes} minutes"
- "{displayName}: sign-in expired, reconnect needed (stage {stage}, HTTP {status})"
- "Daily check-in complete for {n} accounts"
- "{displayName}: sign-in failed at stage {stage}, HTTP {status}; use the settings page to connect", once per failed startup sign-in or re-login
- "{displayName}: sign-in rate limited by Peloton at stage {stage}, HTTP {status}; use the settings page to connect", in its place when the sign-in was rate limited (8.2, 10)
- "{displayName}: sign-in skipped while Peloton is rate limiting; use the settings page to connect", once per startup sign-in skipped after a rate limited one (10)
- "{displayName}: reconnect needed, not polling until the account is connected again" and "{displayName}: not connected, not polling", once per skipped account at startup
- "{displayName}: no heart-rate data for this workout", once per workout
- "Fast polling switch turned back off: no Peloton account is connected. Connect one on the settings page"
- "New Peloton device seen: device_type={x}, platform={y}. Open the settings page, Advanced, Devices seen, to report it.", once per unknown device_type and platform pair, ever (8.2)

Error level: a trigger that does not run because of its id or the list (6), "Not running because ..." once per start with the names of the accessories kept (9), and a launch that failed (9).

Warn level: config values clamped or defaulted (6), "{displayName}: Peloton ended the stored sign-in. Polling goes on for about {n} more hours; reconnect the account on the settings page before then" (8.2), a stored sign-in file that cannot be read (7), the third consecutive poll failure with its HTTP status and the backoff interval (8.2), "Peloton is rate limiting this network (HTTP {status}); pausing polling for every account for {seconds}s" once per rate limit pause (8.2), a profile fetch that fails after a successful sign-in (10).

Debug level: each poll result with workout id, status, discipline (the raw slug), device_type, and platform, an unknown discipline once per run (8.2), and each heart-rate sample with its zone. With config.debug these lines are printed at info so they show without Homebridge's debug flag. Never tokens, passwords, emails, or response bodies.

The settings UI server process logs one line only: "Account removed; session revoke failed at stage revoke, HTTP {status}" (HTTP none without a status) through console.debug when a revoke on /remove fails (10). Its other failures reach the page as stages (10).

## 12. Privacy and security

- Tokens only in the account store, 0600. Never in config.json, logs, or UI responses.
- Avatar images proxied through the UI server, not fetched by the page from Peloton's CDN.
- Only the owner's token is used for the household list; members' workouts are read only with their own tokens.
- README states what is stored where and how to remove it (delete the account in the UI or delete the storage folder).

## 13. Tests

- Claude Code cannot reach onepeloton.com. All network is mocked with fixtures under fixtures/: auth (login page, form post response, callback form, the six redirect hops after the callback POST and the single-hop shape, token responses including invalid_grant), api (me for owner and member, subscriptions in the live shape of the second Chrome pass with attached_devices as device_id, device_name, and device_group and shared_user_set with name, workouts in IN_PROGRESS and COMPLETE for cycling and strength, a third-party import at the top of the list, a single workout by id, performance_graph with and without heart_rate). Fixtures are sanitised: ids shortened, names replaced, tokens replaced with "redacted". The login page files and the redirect hops follow the redacted dumps from the Pi probes; the other auth fixtures are synthesised from section 4 and Auth0's documented behaviour and are replaced as the probe captures each step, keeping the names and rules in fixtures/README.md.
- Poller tests use the injectable clock and scheduler and a route-based fake fetch, with the real account store in a temporary directory and the real API wrappers, and cover: standby with 0 and 120 s, scanning stagger, lock-on, locked polling through getWorkout rather than the list, a synced import mid-workout, stacked classes with hold, switch off during locked, auto-off timer anchoring, HR dwell on and off, stale samples, 401 then refresh, invalid_grant to reconnect_needed with the attention event, backoff on 5xx, the daily check-in, the devices seen (every pair once on the owner record, imports included, the info line once per unknown pair across a restart, no workout id or title in the record), the fast interval kept after a workout end (the window with the switch off, a second workout caught within it, 0 minutes, the switch on, a switch turned off inside the window, standby 0, stop), the log title fallback, and the open workout limit (a class ended 20 minutes after its length with no request on that tick and processed like any end, a workout without a class length ended after the setting while every fetch fails, no lock on the same id afterwards and nothing on a later COMPLETE, no start for an IN_PROGRESS workout already past its limit at startup or later, never for a workout with no start time), and rate limits (the wait from Retry-After with its clamps and the doubling without it, the household-wide pause on a 429 with one warn line and the staggered resume, several rate limited polls of one cycle making one pause, the doubling to 30 minutes and the reset on a success, the CDN page as a rate limit while a 503 stays on the backoff, a rate limited token refresh that pauses without dropping the account, the switch during a pause, the open workout limit checked first when a pause ends while locked, and the daily check-in skipped during a pause or stopped by a rate limit). A rate limit suite covers the classification (429, the 1015 body on any non-2xx, leading whitespace, never a 2xx, another CDN code) and Retry-After (delta-seconds, the three HTTP-date forms, a past date, a missing header, garbage); the API and auth suites cover the two fields on ApiError and AuthError (429 with Retry-After, the 1015 page, the body kept out of the message, a rate limited refresh, login page, and credentials POST); the platform suite covers a rate limited startup sign-in that skips the sign-ins after it.
- Rules tests cover activity matching through the table in 4.2: each of the twelve observed disciplines against a list restricted to its activity and against the other eleven, the ids rowing, tread_bootcamp, and row_bootcamp against caesar, circuit, and caesar_bootcamp (and never against their own spelling), an unknown discipline, and an entry outside the table matched literally. An activities suite checks the table against the twelve observed slugs and names, the raw value for an unknown slug, and that the settings page chips, their labels, the page's slug aliases, and config.schema.json agree with it. Config tests cover the twelve ids kept as they are, the three raw slugs normalised with no warn line, and an unknown entry kept as written with one. The rules tests also cover the open workout limit in 8.2 (start_time, else created_at, else none; a class length plus 20 minutes; the setting for a workout without one; the boundary at the deadline) and every matching path in 8.3: the Bike+, Tread and Guide filters, Apple TV against platform apple_tv, the app filter against iOS_app (iPhone and iPad) and android_app and never against an Apple Health import or an unseen platform. A devices suite checks the display name table and the raw code for an unmapped one. Config tests cover every default, clamp, and generated id in 6. Accessory tests cover the service swap, the acknowledged write, and UUID stability with hap-nodejs objects; platform tests cover registration, orphan cleanup, skip lines, and event wiring with a fake Homebridge API.
- Store tests cover atomic write and rotation.
- A package suite (test/package.test.mjs) runs `npm pack --dry-run --json` over the built tree and fails if any path under dist/scripts/ is in the package, or any path outside the files list in package.json (14).
- Schema tests compile config.schema.json with ajv (a dev dependency) and check the section 6 sample, the defaults, and every constraint in 6. UI server tests run the handlers against an in-memory fake store and a routed fake fetch: every request in 10 (/devices-seen with the union across records, the display names and the known flag, duplicates and malformed entries dropped), every stage mapping, the household profile claim, browser start and finish through the real PKCE exchange including expiry, the avatar 204 path and cache, the last workout time, and the one-hour household refresh on /status (a stale or missing householdFetchedAt reads once and then serves the store for an hour, a failed read keeps the stored household, a member is never asked). The API tests parse the live-shaped subscriptions fixture, a null device_name, a missing device_group, and a member without a name. The page model (homebridge-ui/public/model.js) is imported into node:test for the account write-back, trigger defaults, validation messages (an empty required field reads "{Label} is required." from the label table), the copy rules, the Devices line labels, the device report text, the keep-fast validation, and the open workout limit range; the draft suite (test/ui-draft.test.mjs) covers the draft written without passwords, read back only while fresh and well formed, and removed otherwise. The page suite renders the Devices line with a device that has no name, checks that the page asks the host to size the iframe after every render and card toggle, covers the prefilled trigger names (a new Workout card named "Workout"; the zone-following name of a new Heart-rate zone card stays in the page model for when the offering returns and is not reachable from the page), Add trigger creating a Workout card directly with no chooser, a stored Heart-rate zone card with its "Not offered in this release" badge that can be opened, edited and duplicated, the Settings fields under Advanced in order (the keep-fast field with its default, floor and caption; the open workout limit field with its default, range and caption; the Devices seen block between Daily check-in time and Restore from backup with its rows, tags, Copy report on Unknown rows only, the caption and the GitHub link, the exact copied text through the clipboard, the copy-by-hand fallback, and the empty line) and the disclosure opening for a changed, invalid or targeted field, the trigger card header (collapsed on load with the summary and "Show settings", the whole row and the keyboard toggling in place, the help toggle only while open, the only, new and duplicated card open, the footer without a primary action, every field in a grid cell), the summary box in flow whose entries focus the control itself without rebuilding the section, the draft written only after a change and never offered on a page with no saved configuration, the switch Name always shown, the estimate counting Connected and Checking accounts, and the callout's Dismiss link. Layout, scrolling, and theme colours are checked in headless Chromium with the host's stylesheet and body classes, the page inside an iframe in a scrolling modal body sized to the posted height plus 10 px: in both themes at 900 and 400 px, documentElement.scrollHeight equals clientHeight, the posted height settles without a resize loop, and the first wheel gesture at the top and at the bottom of the page scrolls the modal while the iframe document stays put (the harness is not in the repository); the page itself is also checked by hand in the Homebridge UI.
- Live verification is manual on the Pi with the probe in this repository (dist/scripts/auth-probe.mjs); peloton-test/p.mjs remains the record of the original capture. Then one real ride with the fast polling switch on.

## 14. Release

- 1.0.0 to the npm latest tag through the GitHub release workflow: a GitHub release marked Latest publishes with `npm publish --tag latest --provenance`, a release marked pre-release with `--tag beta` (confirmed for 1.0.0; the betas went there). The workflow checks that the release tag matches package.json. Keywords: homebridge-plugin, homebridge, supports-hap, peloton, homekit, workout, heart-rate, fitness. The package.json description reads "Peloton workouts as HomeKit sensors for Homebridge automations: run scenes when a workout starts or ends." (from 1.0.2). The plugin icon is not a package.json field: the Homebridge UI takes icons from its central plugin list, which is settled at verification.
- README (1.0.0): the banner with the tagline "HomeKit sensors driven by Peloton workouts: run scenes when a workout starts or ends." (from 1.0.2; 1.0.0 and 1.0.1 carried "HomeKit sensors driven by Peloton workouts: workout in progress and heart-rate zones."), the badges row (npm version on the latest tag, npm downloads, license, the build badge; the Certified by Homebridge badge first from 1.0.5, which follows the plugin's current status; the Verified badge from 1.0.2), a one-paragraph purpose, the not-affiliated line, the status line "stable. 1.0.0 is the first general release.", requirements (Homebridge 1.8 or 2.x, Node 20 or later with Node 20 to 26 tested, a Peloton membership), install, the setup walkthrough with four of the settings page screenshots under assets/screenshots/ (accounts, trigger-workout, polling, settings; trigger-zone.png stays in the folder for when the offering returns), the sentence "Heart-rate zone triggers are being refined and are not offered in this release." under the Workout trigger step, the new Advanced fields, the How I use it section after Setup, browser sign-in with the Back-button and history alternatives, how it works, the Devices section with the display names and codes from 4.2 and the line "Row and Android: not yet observed; the Devices seen block under Advanced makes a report a copy and paste.", the Activities section after it with the twelve activities and the fitness_discipline each matches (from 1.0.4, 4.2), privacy and what is stored where (the devices seen among it), troubleshooting, development, and credits naming each project's license and that no code is shared. The hand-edited config.json appendix is gone; the README points at section 6 and config.schema.json instead.
- CHANGELOG from beta.1, grouped Added, Changed, Fixed. The release notes of a version are its CHANGELOG section alone.
- CodeQL default setup reads .github/codeql/codeql-config.yml, which ignores design/**, assets/**, and test/**; the build workflow runs with contents: read. The npm package carries only the files list in package.json (dist, homebridge-ui/public, homebridge-ui/server.js, config.schema.json, LICENSE, README.md, CHANGELOG.md), so design/, test/, and the screenshots are not published. From 1.0.2 the list also carries `!dist/scripts`, so the developer auth probe (dist/scripts/auth-probe.mjs with its .d.ts and .map files) is built by npm run build but not published, at the suggestion of the Homebridge verification review (homebridge/plugins#1239); it runs from a clone of the repository (5), and the package suite checks the exclusion (13).
- Verified by Homebridge on October 18, 2026 (homebridge/plugins#1239). The icon lives in Homebridge's central plugin list, not in this repository.
- Homebridge replaced Verified with Certified by Homebridge, and verified plugins start over as awaiting certification. Every check in CHECKS.md of homebridge/plugins stays met in every release, along with the verification requirements: package name homebridge-peloton; keywords homebridge-plugin and supports-hap; dynamic platform; settings GUI (config.schema.json and homebridge-ui) in the package; files written only under the Homebridge storage path; no install scripts; no analytics or tracking; errors caught and logged; a GitHub release with notes for every version.

## 15. Open items to settle during beta

Only what is still open after 1.0.0. Everything settled before is in the body, with the notes in section 16.

1. Row and Android codes. The Row's device_type and platform and the Android app's device_type have not been observed (no Row and no Android device on the test membership). A Row workout matches only "any" until its codes are known and a Row option can be added; the app filter already accepts platform android_app on the expectation that the Android app reports it. The Devices seen block and the device report form exist to settle both from a user's report.
2. Whether Auth0 presents a verification-code step on any household account; if so, verification_required detection needs a fixture, and the settings page message for that stage gets its first real test.
3. The Heart-rate zone offering. The trigger type works in the runtime and a stored trigger still renders and can be edited, but the offering on the settings page needs more refinement before it is offered (2, item 11); until then Add trigger creates Workout cards only.

## 16. Clarification notes

Each build's clarifications to this document, kept so a reader can see what changed and why. None changes the decisions in section 2.

### Builds 1 to 3

Resolved during builds 1 to 3 and folded into the body: workouts carry no device id field (4.2, 8.3); performance_graph zone bounds, seconds_since_pedaling_start, and empty customized_heart_rate_zones (4.2, 8.3); the Auth0 tenant, connection, CSRF handling, redirect chain, and login page config (4.1); /api/me last_workout_at is stale (4.2, 10); start latency was within one fast interval on both Pi rides (4.2); the device_type and platform codes of the Bike+, the Tread, and an Apple Health import are in the table in 4.2, and device matching compares the platform, so the device_type map and the "device filtering is unavailable" path are gone (6, 8.3, 11). The build 2 clarifications (config parsing in src/config.ts, the released state, the poller events and backoff, the connect flow module, the check-in rules, the UUID seeds, the log lines, hap-nodejs in tests) live in their sections.

### Build 3 clarifications

Each is a clarification to this document, not a change to the decisions in section 2. The text lives in the section named.

- 6: device is any, bike, or tread; config.schema.json carries the full shape, the page copy, and the validation constraints; account entries as the page writes them.
- 7: a household profile file is removed once a configured account connects as that member.
- 8.3: device matching is by workout platform; device_type stays in the debug line only.
- 9: reconciliation by id on every start, for triggers and accounts.
- 10: the UI server module layout, the answer shape with the api stage, per-request behaviour including the browser session rules and the avatar answer, the refresh and api page messages, connectWithTokens, and the page-side account state.
- 11: the UI server logs nothing.
- 13: the schema, UI server, and page model suites.
- design/README.md: the Device field caption, and the states and lines the page needed beyond the design (listed there under Clarifications from build 3).

### Build 3 Chrome pass clarifications

From the first pass through the settings page in Chrome on the Pi (Homebridge UI 5.29 over plain http). Each is a clarification, not a change to section 2.

- 6 and 10: ids on the page fall back to a version 4 UUID from crypto.getRandomValues, since crypto.randomUUID does not exist outside a secure context.
- 7 and 8.2: lastCheckedAt is written on every successful poll; household profiles are named "first_name last_name" and refreshed from every subscriptions read; devices are keyed by id or by name, and a nameless device is stored under its hardware family.
- 10: /avatar reads the image type from the bytes when the CDN's content-type is not image/*; connectWithTokens replaces a display name that is only the username.
- design/README.md: a Workout trigger with activities unset shows every chip selected (listed there under Clarifications from the build 3 Chrome pass).

### Build 3 second Chrome pass clarifications

From the second pass through the settings page in Chrome on the Pi, with the live shape of GET /api/user/{id}/subscriptions on the owner's account. Each is a clarification, not a change to section 2. Where it differs from the first pass above (the household name fields, the device keys, the hardware family from device_type), this pass wins.

- 4.2: attached_devices entries are { device_id, device_name, device_group, last_attached_at } with device_group bike, tread, or guide and device_name null for the Guide; there is no id, name, or device_type field. shared_user_set entries carry name as one display string and no first_name, last_name, or is_profile_image_default. The subscription carries bike_device_name and tread_device_name at the top level, which the plugin does not read.
- 7: devices are { id, name or null, group }, keyed by id, else name, else group; the hardware family from device_type is gone. Household profiles are named from name, the username when it is empty. householdFetchedAt on the owner's record is the time of the last subscriptions read.
- 10: /status re-reads the owner's membership first when householdFetchedAt is missing or older than one hour, and swallows a failure there; devices[] carries id, name or null, and group.
- 13: the API, UI server, page model, and page suites named above.
- design/README.md: the Devices line reads each device as its name with its group in brackets after it, the capitalised group alone for a device without a name (listed there under Clarifications from the second Chrome pass).

### Build 4 clarifications

From the last Chrome pass through the settings page on the Pi, and the release preparation. Each is a clarification, not a change to section 2.

- 10: the page's contract with the host for the iframe height (fixScrollHeight after every render, html and body at margin 0 and overflow hidden) and the scoped link colour for the host's dark themes.
- 13: the page suite covers the resize calls and the prefilled trigger names; layout and colours are checked in headless Chromium against the host stylesheet.
- 14: the release workflow, keywords, README contents, and the plugin icon as the Homebridge UI resolves it.
- 15: only the open items after beta.1 remain there (the Guide platform code, verification-required accounts, Row hardware); the clarification notes moved to this section.
- design/README.md: new trigger cards start with the Name prefilled and a zone card's name follows the zone until edited; the banner is regenerated; the iframe height and dark theme link colour clarifications (listed there under Clarifications from build 4).
- 2 and 14: the first beta is 0.1.0-beta.1, the version homebridge-notify-switch started at, not 1.0.0-beta.1; 1.0.0 stays the goal after the tester call.

### 0.1.0-beta.2, PR 1 clarifications

The settings page aligned with the Homebridge Plugin Shell as homebridge-notify-switch v1.3.2 ships it (design/README.md, Shell, and design/HANDOFF.md, BUILD-CONTRACT.md and BUILD-CONTRACT-DEFINITIONS.md copied from that tag). Each is a clarification, not a change to section 2.

- 9: nothing in this section changes; the accessories, their names and their reconciliation are as before. The section is named in the scope of this PR and was read for that, and the settings page moves no field that the accessories read.
- 10: the page-side host contract is restated on the shell's scroll rule (`:root, :root > body { overflow: hidden; height: auto }` replaces the build 4 `html, body` rule, and no scrollIntoView remains), the dark-mode token fallbacks, and the shell behaviour the page adopts: the in-flow summary box, entries that focus the control itself, "{Label} is required." from the label table, the draft written only after a change and never offered on a fresh page, Settings entirely under Advanced in the fixed order, and the collapsible trigger card header. The three Peloton exceptions to the shell contract (no card primary action, Polling uncarded, the Checking spinner) are recorded there.
- 13: the page, model and draft suites named above, and what the Chromium harness checks.
- design/README.md: which files under homebridge-ui/public/ are the shell's and which are Peloton's, the shell source tag, how each item of the alignment inventory was resolved, and the states the build settled (listed there under Clarifications from beta.2, PR 1). The Guide device option, the Heart-rate zone suppression and the version bump are PR 2 and stay out of this one.

### 0.1.0-beta.2, PR 2 clarifications

The second PR of beta.2: the Guide device option, the Heart-rate zone offering withdrawn from the settings page, the provenance note, the README badges and credits, CodeQL, and the version. Each is a clarification, not a change to the decisions in section 2; item 11 there is new and records a release-scoped decision, not a reversal of any earlier one.

- 2: item 11 records that Heart-rate zone triggers are not offered on the settings page from 0.1.0-beta.2, with the reason (the offering needs more refinement) and the boundary of the suppression (the page only; the runtime, schema, rules, poller, accessories and tests keep the type).
- 4.2: the device table gains the Guide (device_type t21n8m2, platform tiger, observed 11 September 2026), so the table's heading no longer says ride tests.
- 6 and 8.3: device is any, bike, tread, or guide, and "guide" matches platform tiger; config.schema.json offers Guide with the caption "Bike is a ride on the Bike or Bike+, Tread is a workout on the Tread or Tread+, Guide is a class taken on the Peloton Guide."
- 10: Add trigger creates a Workout card directly and focuses its Name, with no chooser; a stored Heart-rate zone card carries the badge "Not offered in this release".
- 13: the rules tests cover the Guide filter; the page suite covers Add trigger without a chooser and the stored zone card with its badge; the zone-following name stays in the page model, unreachable from the page.
- 14: the README badges row, the four screenshots the walkthrough uses, the credits with licenses, the release notes as the CHANGELOG section alone, the CodeQL configuration and the build workflow's permissions, and the npm package contents.
- 15: the Guide item is closed; Row hardware, verification-required accounts and the Heart-rate zone offering remain.
- src/auth/peloton-auth.ts: a provenance note in the header comment (the flow written from observation on September 10 to 11, 2026, cross-checked against peloton-to-garmin, the Home Assistant Peloton integration and @dofek/peloton, no code taken).
- design/README.md: Add trigger without the chooser, the badge on a stored Heart-rate zone card, the Guide option and caption, the version, and the screenshot the README no longer uses (listed there under Clarifications from beta.2, PR 2).

### 1.0.0 clarifications

The first general release (September 17, 2026): the Apple TV and Phone or tablet app device options, the device name table, the devices seen and the device report, the fast interval kept after a workout ends, the log title fallback, the README and the version. Each is a clarification, not a change to the decisions in section 2; item 10 there records that the beta plan was carried out, and item 12 is new and pins what the plugin keeps about devices.

- 2: item 10 notes the release; item 12 records that only device codes are kept and reported.
- 4.2: the device table carries every code observed between September 11 and 16, 2026 (Bike+, Tread, Guide, the Apple TV, iPhone and iPad apps, an Apple Health import) and the original Bike from public logs, with the filter each maps to; Row and Android stay open.
- 5: src/devices.ts, the one display name table, is in the module list.
- 6 and 8.3: device is any, bike, tread, guide, appletv, or app; appletv matches platform apple_tv and app matches iOS_app or android_app when the workout is Peloton originated, so an Apple Health import never matches it. advanced.keepFastAfterEndMinutes, default 5, floor 0.
- 7 and 8.2: devicesSeen on the owner's record, how the poller records a pair once and logs an unknown one once, and that a failure to write it is not a poll failure.
- 8.1 and 8.4: the fast interval kept after a workout end, its window counted from the end, and how it hands back to the switch state.
- 10: /devices-seen, the Devices seen block under Advanced with its copy, tags, the report text, the clipboard fallback and the GitHub link, and the two new entries in the Advanced order.
- 11: the workout started line's title fallback and the New Peloton device seen line.
- 13: the suites named above.
- 14: 1.0.0 to the latest tag, the README as it stands.
- 15: Row hardware widened to Row and Android codes; verification-required accounts and the Heart-rate zone offering remain.
- design/README.md: the Device options, the Keep fast polling field, the Devices seen block and its states, and the version (listed there under Clarifications from 1.0.0).

### 1.0.1 clarifications

A copy and asset release (September 17, 2026). Nothing in section 2 changes and the code is untouched.

- 10: the settings page intro paragraph one reads "Turns Peloton workouts into HomeKit sensors so automations can run when a workout starts or ends.", in homebridge-ui/public/copy.js and in the headerDisplay of config.schema.json, so the page no longer offers heart-rate zones while item 10 of section 2 keeps them out of the release. The banner tagline is the artwork's and stays. Section 1 still states the plugin's purpose, which includes the zone triggers the code carries.
- 14: assets/screenshots/trigger-workout.png and settings.png are 1.0.0 captures (the 1.0.0 device caption; Advanced open with Keep fast polling after a workout ends and the Devices seen block); the README's settings caption names what the capture shows. The other three captures are unchanged.
- The version is 1.0.1 in package.json, the test literals and the bug report form.
- design/README.md: the intro copy, the screenshot notes and the version (listed there under Clarifications from 1.0.1).

### 1.0.2 clarifications

A packaging and copy release (October 18, 2026), prepared as the plugin was verified by Homebridge (homebridge/plugins#1239). Nothing in section 2 changes and the runtime code is untouched.

- 5 and 14: dist/scripts/ is built by npm run build but not published. `!dist/scripts` in the files list of package.json keeps the developer auth probe (auth-probe.mjs with its .d.ts and .map files) out of the package, at the suggestion of the verification review; the source stays in src/scripts/, the probe runs from a clone of the repository, and the README's Auth probe section opens by saying so.
- 13: the package suite (test/package.test.mjs) runs `npm pack --dry-run --json` and fails if any path under dist/scripts/ is in the package, if dist/index.js, config.schema.json, homebridge-ui/server.js, homebridge-ui/public/index.html, README.md, LICENSE or CHANGELOG.md is missing, or if any path is outside the files list.
- 14: the package.json description reads "Peloton workouts as HomeKit sensors for Homebridge automations: run scenes when a workout starts or ends." and the banner tagline "HomeKit sensors driven by Peloton workouts: run scenes when a workout starts or ends.", so nothing promises heart-rate zone triggers while item 11 of section 2 keeps them off the settings page. assets/peloton-banner.png and the page's copy under homebridge-ui/public/ are regenerated at 1280 by 320 on the same layout (mark, divider, wordmark, the same colours and type), and bannerAlt in copy.js, the README banner alt text and the banner line in design/README.md match. The Daily check-in caption keeps "heart-rate zones", since the check-in refreshes them (8.5).
- 14: the README line names the Verified by Homebridge badge first (verified October 18, 2026, homebridge/plugins#1239) in place of the badge commented out until verification; the submission line is replaced by the verification itself, with the icon in Homebridge's central plugin list; and a standing rule records the verification requirements every release keeps met (package name, keywords, dynamic platform, settings GUI, storage path, no install scripts, no analytics, errors logged, a GitHub release with notes). CLAUDE.md carries the same rule, and the package name, keywords, platform registration, storage paths, engines and release workflow are unchanged.
- The version is 1.0.2 in package.json, the test literals and the bug report form.
- design/README.md: the banner tagline and the version (listed there under Clarifications from 1.0.2).
- 13: the package suite reads `npm pack --json` from npm 10 through 12. npm 12 prints an object keyed by package name where npm 10 and 11 print an array, which failed the first 1.0.2 release run before anything was published; the release stays 1.0.2. The build workflow installs npm@latest before npm ci, as the release workflow does, on the Node 22 and 24 legs, so PR checks use the npm the release uses; npm 12 requires Node 22.22.2 or 24.15 and up and refuses to install on Node 20, so that leg keeps its bundled npm 10 and the suite runs against both shapes.

### 1.0.3 clarifications

A runtime release (October 28, 2026): Node 26, the open workout limit, rate limit handling, and revoking a removed account's session. Each is a clarification, not a change to the decisions in section 2.

- 3: CI runs Node 20, 22, 24, and 26; engines.node stays ">=20" and engines.homebridge is unchanged, so no installed system is cut off. The build workflow updates npm to npm@latest on the 22, 24, and 26 legs (npm 12 supports Node 22.22.2, 24.15, and 26.0 and up) and keeps the bundled npm 10 on Node 20. Nothing in src or the tests uses an API that Node 26 removed or warns on: the code uses the built-in fetch, Headers.getSetCookie with a fallback, node:crypto, node:fs/promises, createRequire for the package version, and node:test; no url.parse, Buffer constructor, util.is*, or SlowBuffer. The Node 26 leg was not run locally (only Node 22 was available where this release was prepared); CI is its first run.
- 14: the README requirements say Node 20 or later, with Node 20 to 26 tested.
- 6: advanced.openWorkoutLimitMinutes, default 180, clamped 30 to 720 with one warn line, in config.ts, config.schema.json (integer, minimum 30, maximum 720, the page copy as title and description), and the section 6 sample.
- 8.2 and 11: the open workout limit. Decisions made for it: the start is start_time, else created_at, and a non-positive or missing value counts as absent; a ride.duration of 0 or none means no class length; at the deadline itself the workout is still open and it trips one millisecond after; the tick that trips makes no request; the limit is read from the workout seen at lock-on and refreshed from each GET /api/workout/{id} answer that carries a start time; the log line names the limit in whole minutes (the limit, not the measured time open) and stands in for the workout ended line, so one end logs one line; a workout skipped in detection for being past its limit logs one debug line with its id and is not recorded as the last seen active id (it never becomes a start either way). The pure computation is in rules.ts (workoutStartMs, openWorkoutLimitMs, openWorkoutDeadline, isOpenTooLong, CLASS_LIMIT_GRACE_MINUTES).
- 10: Treat an unfinished workout as ended after (minutes) sits under Advanced directly after Keep fast polling after a workout ends (minutes).
- 13: the rules, poller, config, schema, page model and page suites named above.
- design/README.md: the new Advanced field, its caption, its range message, and its place (listed there under Clarifications from 1.0.3).
- 5 and 5.1: src/rate-limit.ts holds the classification and the Retry-After parser the api and auth modules share; it knows no Peloton or Auth0 URL. ApiError and AuthError carry rateLimited and retryAfter.
- 8.2, 8.5, 10 and 11: rate limits pause polling for the whole household. Decisions made for it: the Retry-After floor and the 2 minute doubling both use the interval the household is on now as their floor (the fast interval while a workout is followed, else the list interval), so a pause never polls sooner than the schedule would have; a 1015 body is matched after trimming leading whitespace and without regard to case; an HTTP-date Retry-After in the past is 0 seconds and so the floor; Retry-After is read only from a rate limited response; a rate limited answer during a running pause is ignored, so concurrent polls of one cycle make one pause and one doubling; any successful poll resets the doubling; a heart-rate condition is false from the start of a pause; the daily check-in is skipped during a pause and stops at a rate limited call; a rate limited startup sign-in skips the startup sign-ins after it for this run, each with one info line, and the rate limited re-login is still one attempt; the settings page answers a rate limited request with its existing api or authorize message and the HTTP status.
- 13: the rate limit, API, auth, poller and platform suites named above.
- 4.1, 5, 5.1, 7, 10 and 11: removing an account revokes its session. revoke(refreshToken, fetchImpl) in src/auth/peloton-auth.ts, the only file that knows Auth0, posts to /oauth/revoke on the tenant the module already uses with { client_id, token }, content-type application/json, redirect manual, and a 10 s timeout (AbortSignal.timeout); AuthStage gains revoke. Decisions made for it: a 2xx is success and its body is drained unread; a 3xx is a failure, not followed; the UI server reads the record before deleting it and revokes only a non-empty refresh token, so a household profile or a reconnect_needed record sends nothing; the access token is not revoked (Auth0's endpoint takes refresh tokens, and the file holding the access token is deleted); a failure logs one debug line through console.debug, the UI server's only log line, which names no account; the probe gains a revoke command that revokes the stored refresh token and then refreshes with it, reporting success only when that refresh fails with invalid_grant.
- 15: item 4, the revoke against Peloton's tenant is unverified until the probe runs on the Pi.
- The version is 1.0.3 in package.json, package-lock.json, the test literals and the bug report form. engines, keywords, the files list, the platform registration and the storage paths are unchanged, so the verification requirements in 14 stay met.

### 1.0.4 clarifications

A runtime fix release (November 5, 2026): activity matching through Peloton's discipline slugs, readable activity names, and the revoke settled. Each is a clarification, not a change to the decisions in section 2; item 12 there holds, since the readable name a device report adds is derived from the discipline code it already carries.

- 4.2: the fitness_discipline values are the twelve slugs GET /api/me returned in workout_counts on the maintainer's account on November 5, 2026 (bike_bootcamp, caesar, caesar_bootcamp, cardio, circuit, cycling, meditation, running, strength, stretching, walking, yoga), with Peloton's names. The list in the body before this release named rowing, tread_bootcamp, and row_bootcamp as disciplines; Peloton sends caesar, circuit, and caesar_bootcamp, so a trigger restricted to Rowing, Tread bootcamp, or Row bootcamp never matched those workouts (all activities was unaffected).
- 4.2, 5, 6 and 8.3: src/activities.ts is the one table from the plugin's activity id to the disciplines it matches and the name shown. Decisions made for it: the plugin's ids stay as they are, so no saved config needs a re-save and 1.0.3 still reads a config saved by 1.0.4; each id matches only the disciplines in its row, so rowing never matches a literal "rowing" discipline; a raw slug written by hand into config is normalised to its id with no warn line, and the settings page reads it the same way so a page save keeps it; an activity entry outside the table is kept (dropping it could widen a restricted list to all activities) and keeps its 1.0.3 behaviour, matching a workout whose fitness_discipline equals it as written, so a hand-written slug the table does not know yet still works; it now gets one warn line saying it is not a known activity and is matched as written, where 1.0.3 kept it silently; the names shown are Peloton's in sentence case ("Bike bootcamp" for Peloton's "Bike Bootcamp"), the same as the chip labels.
- 8.2 and 11: the unknown discipline debug line ("Unknown fitness discipline {x}: it matches all activities, or an activity written in config as the same value") is new code in this release: the body named it before, but the poller had no such line. It is logged once per discipline per run, for detectable workouts only, with the raw value.
- 10 and 11: the workout started line names the discipline as the plugin shows it, the raw value for an unknown slug; debug lines keep the raw slug. /devices-seen sends disciplineName next to the raw discipline, and the device report's discipline line keeps the raw slug with the readable name in brackets when the plugin knows it. The Devices seen rows show no discipline and are unchanged. The auth probe still prints the raw discipline, since it imports only the auth and api modules (5).
- 4.1 and 15: the revoke is verified against Peloton's tenant. On October 28, 2026 the maintainer ran `node dist/scripts/auth-probe.mjs revoke` on the Pi against his real account: the revoke was accepted (HTTP 2xx) and the follow-up refresh failed with HTTP 403 invalid_grant, as expected. Item 4 leaves section 15.
- 13: the rules, activities, config, page model, page, poller, platform and UI server suites named above.
- 14: the README lists the twelve activities with the slug each matches, in a new Activities section after Devices.
- design/README.md: the device report's discipline line and the hand-written slugs (listed there under Clarifications from 1.0.4).
- The version is 1.0.4 in package.json, package-lock.json, the test literals and the bug report form. engines, keywords, the files list, the platform registration and the storage paths are unchanged, so the verification requirements in 14 stay met.

### 1.0.5 clarifications

A runtime and settings page fix release (December 29, 2026), from a review against the Certified by Homebridge checks. Each problem was reproduced with the published 1.0.4 in Homebridge 2.6.0 against local fake servers, and checked again with this release. Each is a clarification, not a change to the decisions in section 2.

- 9 and 10: the accessories are reconciled before anything is awaited, the signed-in accounts are polled before the others sign in, and a failed launch or a config mistake shows No Response. In 1.0.4 one sign-in Peloton did not answer kept every accessory on its cached value for five minutes, accepting flips that did nothing, and a failed launch kept it that way until the next good start.
- 6 and 9: a mistake never unregisters an accessory. Decisions made for it: a trigger without a usable id does not run, where 1.0.4 ran it under a new id at every start and so replaced its accessory each time; a missing triggers key is logged only when cached trigger accessories exist; while any trigger has a mistake, a trigger removed in the same edit is kept too, since the two cannot be told apart; an unreadable fastSwitch reads as true, so the Fast polling switch needs no such state.
- 4.2 and 8.2: the timeouts, and the open workout limit on its own timer. In 1.0.4 only the revoke had a timeout; the others waited five minutes, Node's default.
- 6: the maximums, and 30 as the lowest standby interval for a hand-edited config too, as the settings page always required. In 1.0.4 a standby interval above 24.8 days overflowed the timer and polled about 200 times a second. The scheduler also caps every delay at the largest one Node takes.
- 7 and 8.2: the refresh lock, update, the early refresh that may fail, and the grace, which lasts as long as the access token. A refresh whose answer is lost after Peloton accepted it can still end a browser sign-in; nothing on this side can recover the token, so the plugin polls on and asks for a reconnect.
- 8.4: the switch turns back off with no connected account.
- 10: the page draws before /status answers, and names config mistakes; at least one activity; unknown activities kept and shown. In 1.0.4 "0 of 12 selected" was saved as all activities, and a mistyped activity was shown as All activities and widened to it on the next save.
- 3: tsconfig.json names the Node types, so the build no longer depends on another package pulling them in. Development dependencies are updated, which closes the open advisories in the lockfile; none of them is in the published package. hap-nodejs is 2.4.0, the version Homebridge 2.6.0 uses.
- 13: the refresh suite (test/refresh.test.mjs) covers the failed early refresh, the ended sign-in, two stores on one folder, the lock, update, and the unreadable file; the timeout suite (test/timeouts.test.mjs) runs against a server on the test machine that never answers or stops halfway; the config, poller, platform, page and page model suites cover the rest.
- 14: the README carries the Certified by Homebridge badge.
- design/README.md: listed there under Clarifications from 1.0.5.
- The version is 1.0.5 in package.json, package-lock.json, the test literals and the bug report form. engines, keywords, the files list, the platform registration and the storage paths are unchanged.

### 1.0.6 clarifications

A fix release (December 31, 2026), from a second review against what the Certified by Homebridge reviewers ask for. A clarification, not a change to the decisions in section 2.

- 9: a trigger's off is passed on only while an account it watches answers. In 1.0.5 it read off before the first answer, while signed out, and through an outage.
- 13: the accessory, poller and platform suites cover each case. .github/workflows/homebridge-checks.yml runs Homebridge's certification checks on every push, from homebridge/plugins.
- The version is 1.0.6 in package.json, package-lock.json, the test literals and the bug report form.
