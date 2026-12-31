# Changelog

All notable changes to homebridge-peloton are listed here. The format follows Keep a Changelog, and the project follows semantic versioning from 0.1.0-beta.1. The release notes of a version are its section here and nothing else.

## 1.0.6 (2026-12-31)

A fix release. A sensor no longer reads off when the plugin does not know. The configuration format does not change.

### Fixed

- No Response instead of an off nobody checked. A trigger used to read off from the moment Homebridge started, before Peloton had answered, while every account it watches was signed out, and through an outage. It now shows No Response in the Home app until an account it watches answers, and again after three failed polls in a row. A sensor that is on stays on as before, and with a standby interval of 0 the sensors read off while polling is off.

### Changed

- Homebridge's own plugin checks run on GitHub on every push.
- Version 1.0.6 in package.json, package-lock.json, the version literals in the tests and the bug report form. SPEC section 16 (1.0.6 clarifications) and the README carry the change.

## 1.0.5 (2026-12-29)

A fix release. Sensors and switches no longer look fine while nothing is behind them, a mistake in config.json no longer costs you an accessory, and a slow or silent Peloton no longer holds the plugin up. The configuration format does not change.

### Fixed

- Startup no longer waits for Peloton. When one account had to sign in and Peloton did not answer, every sensor kept showing its last value for five minutes and the Fast polling switch accepted flips that did nothing. The accessories are now ready at once, and accounts that are already signed in are polled while the others connect.
- No Response instead of an old state. If the plugin cannot start, its accessories show No Response in the Home app rather than their last value. One stored sign-in that cannot be read no longer stops the others.
- A mistake in config.json no longer removes accessories. A missing, repeated or invalid trigger id used to replace the accessory at every restart, and a triggers list that was missing or not a list removed them all, with their rooms and automations. The accessories now stay, show No Response, and work again once the mistake is fixed; the log names the mistake. An empty triggers list still removes the triggers.
- Requests that never finish. Every request to Peloton is given up after 10 seconds, or 30 for renewing a sign-in, where most used to wait five minutes. A workout that is still open past its limit now ends at that moment, whatever else is waiting.
- Very large intervals. A standby interval above about 24 days made the plugin ask Peloton hundreds of times a second, and a very long auto-off ended at once. Every interval and period now has a maximum: one day for standby, keep-on and the two periods under Advanced, one hour for fast polling and the zone hold time. Higher values are lowered with a warning at startup. A standby interval from 1 to 29 seconds, which the settings page never allowed, is raised to 30.
- Sign-ins lost while being renewed. The settings page and the plugin could renew the same sign-in at the same moment, and the loser could erase the good one. They now take turns. When Peloton's sign-in service is down, polling goes on with the access that still works; when Peloton ends a sign-in, polling goes on until that access expires, with a warning, and with the Attention needed sensor on if you use it.
- Activities on the settings page. "0 of 12 selected" was saved as all activities, so the sensor turned on for everything. At least one activity is now required. An activity the plugin does not know, such as a typing mistake in config.json, is shown as such and kept as written, where the page used to show and save it as all activities.
- The Fast polling switch turns itself back off when no account is connected, and the log says why.

### Changed

- The settings page opens at once and shows Checking on each account until the plugin has answered; it used to stay blank while Peloton was slow. A warning names a mistake in config.json that would cost you an accessory if you save.
- README: the Verified by Homebridge badge is replaced by the Certified by Homebridge one, which follows the plugin's current status.
- Dependencies: `@homebridge/plugin-ui-utils` 2.3.1. Development dependencies are updated, which closes the open advisories in the lockfile; none of them is in the published package. `tsconfig.json` names the Node types.
- Version 1.0.5 in package.json, package-lock.json, the version literals in the tests and the bug report form. SPEC section 16 (1.0.5 clarifications) and the sections it names, the README and design/README.md carry the changes.
- Tests: refresh and timeout suites, and new cases in the config, poller, platform, page and page model suites.

## 1.0.4 (2026-11-05)

A fix release. Workout triggers limited to Rowing, Tread bootcamp, or Row bootcamp now turn on, and the log names activities the way the settings page does.

### Fixed

- Triggers limited to Rowing, Tread bootcamp, or Row bootcamp. If a sensor limited to any of these three activities never turned on for those workouts, it now does, with no settings change needed. Peloton records them as `caesar`, `circuit`, and `caesar_bootcamp`, and the plugin was looking for its own names instead. The plugin now matches through one table of its twelve activities and the workout types Peloton sends (`src/activities.ts`, taken from the workout types listed on the maintainer's account on November 5, 2026). Saved settings keep working as they are, and 1.0.3 still reads them. A config edited by hand may use Peloton's names; they are read as the plugin's. Triggers with all activities selected were not affected.

### Changed

- Readable activity names. The "workout started" log line names the activity as the settings page does, for example "Rowing" rather than `caesar`, and shows Peloton's own value for a workout type the plugin does not know yet. Debug lines keep Peloton's values. The device report from Devices seen keeps Peloton's value on its discipline line and adds the readable name in brackets when the plugin knows it, for example `discipline: caesar (Rowing)`.
- An activity in config.json that is neither one of the twelve nor one of Peloton's names for them now logs one warning at startup saying it is not a known activity and is matched as written. It still matches a workout whose type is exactly that name, as in 1.0.3. A workout type the plugin does not know is logged once per run at debug.
- The session revoke on account removal is verified against Peloton (October 28, 2026): Peloton accepts it and the session ends.
- Version 1.0.4 in package.json, package-lock.json, the version literals in the tests and the bug report form. SPEC section 16 (1.0.4 clarifications) and the sections it names, the README (a new Activities section and a troubleshooting entry) and design/README.md carry the changes.
- Tests: an activities suite for the table; rules, config, page model and poller tests for every observed workout type, the three legacy names, the three Peloton names in config, and an unknown type; the log line, the device report and /devices-seen with readable names.

## 1.0.3 (2026-10-28)

A runtime release. A workout Peloton leaves in progress no longer keeps sensors on, a rate limit from Peloton pauses polling for the whole household instead of making it worse, removing an account signs its session out with Peloton, and Node 26 is tested.

### Added

- Open workout limit. A workout Peloton leaves IN_PROGRESS (someone walks away and never finishes) no longer keeps triggers on and the household on fast polling indefinitely. A class is treated as ended 20 minutes after its class length; a workout without a class length (Just Ride, Just Run, free workouts) after the new `advanced.openWorkoutLimitMinutes`, default 180, 30 to 720, under Advanced as "Treat an unfinished workout as ended after (minutes)". The check runs on every locked tick before the request, so a network outage cannot keep a sensor on either; the end is processed like any other (holds, keep-fast window, auto-off re-arm) and logs "{name}: workout still open after {minutes} minutes, treated as ended". The same workout is never locked on again, an IN_PROGRESS workout already past its limit is not a start (also at startup), and a later COMPLETE for it changes nothing.
- Rate limit handling. A response is rate limited when it is HTTP 429, or any other non-2xx whose body starts with "error code: 1015" (the CDN's rate limit page; the body is read only to classify it). `ApiError` and `AuthError` carry `rateLimited` and `retryAfter` (Retry-After as delta-seconds or an HTTP-date, garbage ignored), from the shared `src/rate-limit.ts`. A rate limited poll or token refresh pauses polling for the whole household, since every account shares one IP address: Retry-After clamped to at least the current interval and at most 30 minutes, else 2 minutes doubling on each consecutive rate limited poll up to 30, reset on the next success. One warn line per pause: "Peloton is rate limiting this network (HTTP {status}); pausing polling for every account for {seconds}s". The fast polling switch takes effect when a pause ends, and the open workout limit is checked first when it does. A rate limited startup sign-in is logged once and the remaining startup sign-ins are skipped for that run; nothing retries in a loop. Other transient failures keep the backoff they had.
- Revoke on removal. Removing an account on the settings page first revokes its refresh token with Auth0 (`revoke(refreshToken, fetchImpl)` in `src/auth/peloton-auth.ts`: POST `/oauth/revoke` on the Auth0 host with `client_id` and `token` as JSON, no redirects followed, a 10 second timeout), then deletes the account file. Best effort: a failure logs one debug line with stage revoke and the HTTP status, the file is deleted regardless, and Remove never fails because of it. The auth probe gains `revoke`, which revokes the probe's stored token and then shows that a refresh with it fails; the revoke is unverified against Peloton's tenant until it runs on the Pi.

### Changed

- Node 26 support. Homebridge now runs on Node 26, and the build workflow tests Node 20, 22, 24, and 26; the 22, 24, and 26 legs update npm to the version the release uses. `engines.node` stays `>=20` and `engines.homebridge` is unchanged. Nothing in the source or the tests depended on an API Node 26 removed or warns on. The README requirements say Node 20 to 26 is tested.
- 429 is no longer an ordinary transient failure with the 60 second backoff; it pauses the household as described under Added. Network failures, 5xx and a second 401 keep the backoff.
- Version 1.0.3 in package.json, package-lock.json, the version literals in the tests and the bug report form. SPEC section 16 (1.0.3 clarifications) and the sections it names, CLAUDE.md, the README and design/README.md carry the changes.
- Tests: a rate limit suite; rules, config, schema, page model and page tests for the open workout limit; fake clock poller tests for the limit and the household pause; API and auth tests for the rate limit fields and revoke; platform tests for a rate limited startup sign-in; UI server tests for revoke on /remove.

## 1.0.2 (2026-10-18)

A packaging and copy release, prepared as the plugin was verified by Homebridge (homebridge/plugins#1239). The developer auth probe stays out of the npm package, and nothing in the package description or the banner promises heart-rate zone triggers, which 1.0.x does not offer. No runtime code changes.

### Changed

- The developer auth probe is no longer published to npm, at the suggestion of the Homebridge verification review (homebridge/plugins#1239). `"!dist/scripts"` in the `files` array of package.json keeps `auth-probe.mjs` and its `.d.ts` and `.map` files out of the package. The source stays in `src/scripts/` and `npm run build` still compiles it, so the probe runs from a clone. A package suite (`test/package.test.mjs`) runs `npm pack --dry-run --json` and fails if any path under `dist/scripts/` is in the package, if `dist/index.js`, `config.schema.json`, `homebridge-ui/server.js`, `homebridge-ui/public/index.html`, `README.md`, `LICENSE` or `CHANGELOG.md` is missing, or if any path is outside the files list.
- README, Auth probe: the section opens by saying the probe is not part of the npm package and runs only from a clone of this repository.
- Copy clarifications so nothing promises heart-rate zone triggers, which 1.0.x does not offer. The package.json description reads "Peloton workouts as HomeKit sensors for Homebridge automations: run scenes when a workout starts or ends." The banner tagline reads "HomeKit sensors driven by Peloton workouts: run scenes when a workout starts or ends."; `assets/peloton-banner.png` and `homebridge-ui/public/peloton-banner.png` are regenerated (1280 × 320) on the same layout, colours and type, and `bannerAlt` in copy.js, the README banner alt text and the banner line in design/README.md match. The Daily check-in caption keeps "heart-rate zones", since the check-in does refresh them.
- SPEC section 14 records the Homebridge verification (October 18, 2026, homebridge/plugins#1239): the Verified by Homebridge badge first in the README badge row, the icon in Homebridge's central plugin list, and a standing rule that the verification requirements stay met in every release. CLAUDE.md carries the same rule.
- Version 1.0.2 in package.json and the version literals in the tests and the bug report form. SPEC sections 5, 13, 14 and 16 and design/README.md carry the 1.0.2 clarifications.
- The package suite reads `npm pack --json` from npm 10 through 12. npm 12 prints an object keyed by package name where npm 10 and 11 print an array, which failed the first 1.0.2 release run before anything was published. The build workflow now installs npm@latest as the release workflow does, on the Node 22 and 24 legs; npm 12 refuses to install on Node 20, so that leg keeps its bundled npm 10 and the suite runs against both shapes.

## 1.0.1 (2026-09-17)

A copy and asset release. The settings page intro matches the README and the 1.0.0 release notes: Heart-rate zone triggers are not offered, so the page no longer says they are. No code changes.

### Changed

- Settings page intro paragraph one reads "Turns Peloton workouts into HomeKit sensors so automations can run when a workout starts or ends.", in the page copy and in the `headerDisplay` of `config.schema.json`. The banner tagline stays.
- `assets/screenshots/trigger-workout.png` and `settings.png` are 1.0.0 captures, moved from the repository root where the upload landed into `assets/screenshots/` where the README points. The README's settings caption names the Keep fast polling field and the Devices seen block the capture shows.
- Version 1.0.1 in package.json and the version literals in the tests and the bug report form. SPEC section 16 and design/README.md carry the 1.0.1 clarifications.

## 1.0.0 (2026-09-17)

The first general release, to the npm latest tag. Every device the test membership can produce is named, the Device filter covers the apps, the plugin records the device codes it sees so a Row or Android report is a copy and paste, and a second workout after the first is caught quickly whether or not the fast polling switch is on.

### Added

- Apple TV and Phone or tablet app as Device options on Workout triggers: `appletv` matches the workout platform `apple_tv` (device_type `apple_tv`), `app` matches platform `iOS_app` or `android_app` when the workout is Peloton originated (device_type `iPhone` or `iPad`; Android as expected, not yet observed). The page, `config.schema.json` and `src/config.ts` offer Any device, Bike, Tread, Guide, Apple TV and Phone or tablet app with the caption "Bike and Tread cover every model of each. Guide is a class on the Peloton Guide. Apple TV and Phone or tablet app are classes taken in the Peloton app."
- `src/devices.ts`, the one table from device_type to display name: home_bike_v1 Bike, home_bike_plus Bike+, prism Tread, t21n8m2 Guide, apple_tv Apple TV, iPhone iPhone, iPad iPad, apple_health Apple Health import. An unmapped code displays as the raw code.
- Devices seen: the poller records every device_type and platform pair it observes, with the workout type it was first seen on, on the owner's account file (no workout ids, titles, dates or account details). The first time a pair whose device_type has no display name appears, one info line: "New Peloton device seen: device_type={x}, platform={y}. Open the settings page, Advanced, Devices seen, to report it." The UI server answers `/devices-seen`. The settings page shows a read-only Devices seen block under Advanced after Daily check-in time, each pair as "{display name} ({device_type}, {platform})" with a Known or Unknown tag, a Copy report button on Unknown rows and the privacy caption with a Report it on GitHub link to the new Device report issue form (`.github/ISSUE_TEMPLATE/device-report.yml`, one textarea for the pasted report). The report is the two codes, the discipline and the plugin version, nothing else.
- `advanced.keepFastAfterEndMinutes`, default 5, minimum 0, under Advanced after Fast polling switch turns off after: "Keep fast polling after a workout ends (minutes)". After any workout ends the poller keeps the fast interval that long, even with the switch off, so a second workout is caught within one fast interval, then follows the switch state.
- README: the Devices section with the display names and codes, the How I use it section after Setup, and the new Advanced fields.
- Tests: rules, config, schema and poller tests for the new filters; a devices table suite; poller, UI server, page model and page tests for the devices seen and the copy text; fake clock poller tests for the kept fast interval; a poller test for the log title fallback.

### Changed

- Version 1.0.0 in package.json and the version literals in the tests and the bug report form; the settings page footer reads it from package.json. A GitHub release marked Latest publishes to the npm latest tag through the existing release workflow; a pre-release still goes to the beta tag.
- README: status line "stable. 1.0.0 is the first general release.", the npm version badge on the latest tag, and install without the beta tag.
- The strength fixture carries the iPhone app codes as observed (device_type `iPhone`, platform `iOS_app`) in place of the synthesised `iOS` and `ios`.
- SPEC: the version line, sections 2, 4.2 (the full device table), 5, 6, 7, 8, 10, 11, 13 and 14, section 15 down to Row and Android codes, verification-required accounts and the Heart-rate zone offering, and the 1.0.0 notes in section 16. design/README.md records the Device options, the two new Advanced fields and the Devices seen block.

### Fixed

- The "workout started" log line uses the ride title when there is one, else the workout's title or name, and the discipline alone otherwise, so an app class no longer logs "(strength, )".

## 0.1.0-beta.2 (2026-09-14)

Beta.2 in two PRs. PR 1: the settings page aligned with the Homebridge Plugin Shell as homebridge-notify-switch v1.3.2 ships it. PR 2: the Guide device option, the Heart-rate zone triggers withdrawn from the settings page for this release, the provenance note on the auth module, the README badges and credits, the CodeQL configuration, and the version.

### Added

- Guide as a Device option on Workout triggers, matched by the workout platform `tiger` (device_type `t21n8m2`, observed on 11 September 2026): "Any device", "Bike", "Tread", "Guide" in the settings page, `config.schema.json` and `src/config.ts`, with the caption "Bike is a ride on the Bike or Bike+, Tread is a workout on the Tread or Tread+, Guide is a class taken on the Peloton Guide." SPEC section 4.2 carries the Guide's codes and section 15 closes the item.
- A provenance note at the top of `src/auth/peloton-auth.ts`: the flow was written from observation of Peloton's Auth0 login on September 10 to 11, 2026, and the endpoint and parameter knowledge was cross-checked against peloton-to-garmin, the Home Assistant Peloton integration and @dofek/peloton; no code was taken from them.
- The README badges row after the banner: npm version on the beta tag, npm downloads, license, then the build badge; the verified badge stays commented out. The credits name each project's license (peloton-to-garmin GPL-3.0, the Home Assistant Peloton integration Apache-2.0, @dofek/peloton MIT) and state that this plugin shares no code with them.
- `.github/codeql/codeql-config.yml` with `paths-ignore` for `design/**`, `assets/**` and `test/**`, so CodeQL default setup skips the design prototype, the artwork and the test fixtures, and a `permissions: contents: read` block on the build workflow (CodeQL alert #1).
- The shell files under `homebridge-ui/public/`: `index.css` copied byte for byte from homebridge-notify-switch v1.3.2, and `dom.js`, `card.js`, `draft.js`, `footer.js` and `shell-copy.js` ported function by function from the shell's TypeScript at that tag; `peloton.css` and `peloton-dom.js` hold what only Peloton draws. design/README.md lists which files are the shell's and which are Peloton's.
- The shell contract in `design/`: `HANDOFF.md`, `BUILD-CONTRACT.md` and `BUILD-CONTRACT-DEFINITIONS.md` from that tag, with the beta.2 export (`peloton-settings.html`), its handoff notes and the alignment inventory, resolved item by item in design/README.md.
- Trigger cards open and close from the whole header row (click, Enter, Space) with a chevron at the right edge, "Show settings" while collapsed and "Done" while open, the help toggle only while open, and a muted summary of the key values after the badges while collapsed (who, device, activities and keep-on for a Workout card; member, zone and hold for a Heart-rate zone card). The only trigger, a new one and a duplicate open expanded.
- Every empty required field reads "{Label} is required." from one label table (`FIELD_LABELS` in copy.js), so an empty trigger Name reads "Name is required." in the field and in the summary box.
- A draft suite (`test/ui-draft.test.mjs`) and page tests for the moved Settings fields, the card header, the summary box, the draft rules, the estimate and the callout.
- Rules, config, schema and page tests for the Guide filter, for Add trigger without a chooser, and for a stored Heart-rate zone card with its badge.

### Changed

- Heart-rate zone triggers are not offered on the settings page in this release, since the offering needs more refinement (SPEC section 2). The Add trigger chooser is gone: with one type left, Add trigger creates a Workout card directly and focuses its Name. A Heart-rate zone trigger already in config still renders, with the badge "Not offered in this release" after its type badge, and can be opened, edited, duplicated and removed. The runtime, `config.schema.json`, the rules, the poller, the accessories and their tests keep the type exactly as it was.
- README: the intro describes what this release offers (sensors for a workout starting or ending; the banner tagline stands), the Heart-rate zone setup section, its screenshot reference and the heart-rate monitor line under Requirements are gone; the Workout trigger section says "Heart-rate zone triggers are being refined and are not offered in this release." and names the Guide; the `npm run watch` row is gone.
- `nodemon.json`, the `watch` script and the nodemon dev dependency are removed.
- Version 0.1.0-beta.2 in package.json and the version literals in the tests; the settings page footer reads it from package.json.
- SPEC: the version line, the Heart-rate zone decision in section 2, the Guide in sections 4.2, 6 and 8.3, the page in sections 10, 13 and 14, section 15 down to the three open items (Row hardware, verification-required accounts, the Heart-rate zone offering) and the PR 2 notes in section 16. design/README.md records the Add trigger, the badge and the Guide option under Clarifications from beta.2, PR 2.
- Settings is the intro and one collapsed Advanced disclosure holding, in this order, Name, Debug logging, Fast polling switch turns off after (minutes), Attention needed sensor, Daily check-in time and Restore from backup; it opens when anything inside differs from its default, turns invalid, or is targeted by a summary entry. The Restore caption reads as in Notify Switch.
- The summary box sits in the page flow after Settings and before the closing paragraph, in the warning tone with the shell's `#ffecb5` border and no shadow, instead of sticking to the bottom of the page. Its entries are updated in place and, clicked, focus the named control itself, opening a collapsed card or Advanced first and rebuilding nothing.
- The unsaved draft is written only once something changed on the page, never by the load, and is never offered on a page that opens with no saved Peloton configuration.
- The Fast polling switch's Name is always shown; the standby estimate counts Connected and Checking accounts.
- The callout's dismiss is a "Dismiss" text link; disabled buttons keep full opacity on a transparent fill with the secondary text colour; card titles are weight 700; every colour is a host Bootstrap variable with the light value as fallback, re-declared for dark mode by the shell stylesheet.
- SPEC sections 10, 13 and 16 and design/README.md record the alignment and the three Peloton exceptions to the shell contract (no card primary action, Polling uncarded, the Checking spinner).

### Fixed

- The iframe scroll latch: the shell's `:root, :root > body { overflow: hidden; height: auto }` rule replaces the `html, body` rule of build 4, no fixed or percentage height remains, and nothing on the page calls scrollIntoView. Checked in headless Chromium with the page inside a scrolling modal body in both themes at 900 and 400 px: documentElement.scrollHeight equals clientHeight, the posted height settles without a resize loop, and the first wheel gesture at the top and at the bottom of the page scrolls the modal.
- Adding a trigger from the chooser now reaches the host at once, instead of on the next edit.

## 0.1.0-beta.1 (2026-09-11)

First beta, to the npm beta tag. Build 4 of 4: banner, README, release prep, and the last Chrome pass findings. Build 3 of 4: config schema, settings page, UI server, device matching by platform. Build 2 of 4: config, rules, poller, accessories, platform wiring. Build 1 of 4: scaffold, auth module, account store, fixtures, tests.

### Added

- The regenerated banner (`assets/peloton-banner.png` and the copy under `homebridge-ui/public/`) with the release tagline "HomeKit sensors driven by Peloton workouts: workout in progress and heart-rate zones."
- README rewritten for release: requirements, install, the setup walkthrough with the settings page screenshots, browser sign-in, how it works, privacy and what is stored where, troubleshooting, development, and credits.
- The settings page (`homebridge-ui/public/`), plain HTML, CSS, and ES modules served by the Homebridge UI: Accounts with cards, status pills, avatars, the inline connect panel with email and password and the Sign in with browser fallback, Add account, and the membership's device names; Triggers as Workout and Heart-rate zone cards with badges, activity chips, the add chooser, Duplicate and Remove; Polling with the Fast polling switch block, the intervals, the live request estimate, and the dismissible automation callout; Settings with Name, Debug logging, and Advanced holding the auto-off minutes, the Attention needed sensor, the daily check-in time, and Restore from backup. Validation on blur, a sticky summary box that gates Save, the blocking Polling error, the reconnect banner, the unsaved-changes bar, empty and first-run states, the phone layout, and both host themes follow design/README.md.
- The settings UI server (`src/ui/`, started by `homebridge-ui/server.js`): /status, /connect, /browser/start, /browser/finish, /test, /household, /remove, and /avatar over the same account store, auth, and API modules the platform uses. Errors carry an auth stage or `api` with the HTTP status; tokens never leave the server; config.json is never written by it. Profile photos are proxied with a 24 hour cache.
- `connectWithTokens` in the shared connect flow for the browser sign-in path, and the removal of a household profile once a configured account connects as that member.
- `config.schema.json` with the full SPEC section 6 shape, the section 2 defaults, the settings page copy, and the validation constraints, marked as using the custom UI.
- Account write-back from the page: id, email, display name, and userId from the store on save; the password only when entered on the page, else the stored one unchanged.
- Test suites for the schema (ajv, a dev dependency), the UI server handlers with a fake store and fake fetch, the page model, and platform reconciliation by id.
- README walkthrough for the settings page: connect the owner, members connect, add a trigger, set up the fast polling automation, and the browser sign-in fallback with the Back button instruction.
- Config parsing and validation (`src/config.ts`) with the SPEC defaults: invalid values are clamped or defaulted with one warn line each, and missing or duplicate ids are generated for the run with a warn line asking for a save from the settings page.
- Trigger rules (`src/poller/rules.ts`): workout detectability, matching by who, activities, and device through a device_type map learned from attached devices, zone bounds in SPEC priority order with rounded-down defaults, zone from a sample, a hold helper with a hold time in each direction, and the workout sensor's hold after end.
- The poller (`src/poller/poller.ts`): standby, scanning, locked, and released states with staggered polling, lock-on to the first workout in progress, following it by id so a synced import cannot end it, the performance graph only while a zone trigger targets the locked account, backoff after three consecutive failures, refresh on 401, and account drop with an attention event on invalid_grant. The Fast polling switch with its auto-off timer anchored to the later of switch-on and the last workout end, and the daily check-in that refreshes tokens, zones, household profiles, and devices.
- Accessories (`src/accessories/`): trigger sensors as OccupancySensor or Switch with the service swapped in place when the kind changes, the Fast polling switch, and the optional Attention needed sensor, with UUIDs from ids and the SPEC accessory information fields.
- Platform wiring: config load, account store, device map from stored household devices, accessory registration with orphan cleanup, poller events connected to the accessories, startup skip lines for accounts that are not connected, and a clean stop on Homebridge shutdown.
- Startup sign-in and re-login (`src/store/account-connect.ts`): at startup the platform signs in, one after another, each configured account that has email and password but no stored sign-in, saves the tokens, fills the profile from `/api/me`, and settles the owner and household from subscriptions; after an invalid_grant drop it signs in once more when config has the password. Log lines "Connected {name} (@{username})" and "{name}: sign-in failed at stage {stage}, HTTP {status}; use the settings page to connect".
- Test suites for config, rules, poller, accessories, and platform with a fake clock and scheduler and a route-based fixture-replaying fetch.
- Project scaffold: TypeScript strict, ESLint, node:test, lint, build, and test scripts, CI on Node 20, 22, and 24, and a release workflow that publishes through npm trusted publishing (pre-release to the beta tag, latest release to latest), with the NPM_TOKEN secret for the first publish until the trusted publisher is registered.
- Stub Peloton platform that loads config and logs "Peloton platform loaded".
- Auth module (`src/auth/peloton-auth.ts`): headless Auth0 Universal Login with PKCE, refresh with token rotation, browser sign-in fallback (`browserStart` and `browserFinish`), an in-file cookie jar, HTML form parsing that reads the action and hidden inputs by name, `AuthError` with stage, status, and OAuth code, and an opt-in redacted debug dump of the login pages.
- API wrappers (`src/api/peloton-api.ts`) for me, subscriptions, latest workout, and performance graph, returning typed objects with only the fields SPEC lists and throwing `ApiError` with the HTTP status on non-2xx.
- Account store (`src/store/account-store.ts`): directory 0700, files 0600, atomic writes through a temp file and rename, and `withValidToken` that refreshes within 6 hours of expiry or on 401, persists the rotated refresh token before returning, and marks the account reconnect_needed on invalid_grant.
- Synthesised, sanitised fixtures under `fixtures/auth` and `fixtures/api`.
- Test suites for auth, api, and store with a fake fetch that replays fixtures in sequence and records requests.
- Standalone auth probe for the Pi (`dist/scripts/auth-probe.mjs`) with login, refresh, browser, me, and workout commands.
- `getWorkout(workoutId)` in the API wrappers for GET /api/workout/{id}, and the workout type now carries `isPelotonOriginatedWorkout`, `is3pFitFeedWorkout`, `platform`, `pelotonId`, and `ride` (id, title, duration, instructor id when present). Fixtures for the single-workout call and for a run synced from a third-party fitness feed, which detection ignores.
- Probe `graph <workoutId>` command that prints the metric slugs, sample counts, and heart-rate zone bounds of one workout's performance graph.
- CLAUDE.md with the working rules, README first pass, and this changelog.

### Changed

- New trigger cards start with the Name prefilled, "Workout" or "Zone 4 or higher", instead of a placeholder. A Heart-rate zone card's name follows the chosen zone until the name is edited.
- package.json description and keywords for the npm listing (homebridge, homekit, workout, heart-rate, fitness alongside homebridge-plugin, supports-hap, and peloton).
- SPEC sections 10, 13, 14, 15, and 16 and the design README fold build 4 in; section 15 lists only what stays open after beta.1 and the clarification notes move to section 16.
- A trigger's device is `any`, `bike`, or `tread`, matched by the workout's platform (`home_bike` for the Bike and Bike+, `home_tread` for the Tread), the codes the Pi ride tests reported. The device_type map learned from attached_devices and the "device filtering is unavailable" log line are gone; device_type stays in the debug poll line. Any other device value becomes `any` with a warn line.
- The third-party import fixture is an Apple Health import (device_type `apple_health`, platform `iOS_app`), as the Pi reported it.
- SPEC sections 6, 7, 8.3, 9, 10, and 15 fold build 3 in; section 15 keeps the one open item.
- Attached devices from the subscriptions call carry `deviceType` when present, and the account store keeps `isOwner` and the owner's `devices` so the device map survives a restart. `withValidToken` takes a `forceRefresh` option for the daily check-in.
- README describes the config.json shape for a hand-edited setup and where sign-ins are stored.
- Verification detection no longer runs on the initial login page, whose bundled Lock library and text dictionary contain verification words for every account. It runs on the credentials response, the callback page, and the token error path only.
- The workout type no longer has a device id field: the second Pi probe confirmed that workouts carry none and that `device_type` is the hardware model code. `/api/me` `last_workout_at` is stale and is no longer the source for "last workout"; the latest workout's `created_at` is. The performance graph fixture carries the heart-rate zone bounds the probe confirmed on a 168 max. The probe prints the new workout fields and labels the stale `/api/me` value.

### Fixed

- The settings page iframe scrolled on its own by a few pixels and wheel scrolling stuck at the boundary: the Homebridge UI sizes the iframe to the body's scrollHeight, and the banner's top margin collapsed out of that measure. html and body are now margin 0 and overflow hidden, the root contains its margins, and the page asks the host to size the iframe after every render. Verified in headless Chromium against the host stylesheet in both themes and at phone width.
- Connect, Test, Add account, Edit, and Duplicate trigger rendered grey under the Homebridge UI's dark themes, whose stylesheet greys every link button with an important rule, while Remove stayed red. The page's link buttons and the callout link now keep the link colour in both themes.
- The Devices line was built from an attached_devices shape Peloton does not send. The live entries (second Chrome pass on the Pi) are `device_id`, `device_name`, `device_group`, and `last_attached_at`, with `device_name` null for the Guide and no `id`, `name`, or `device_type`, so the line listed nothing. The parser reads each entry as id, name or null, and group (bike, tread, guide); the store keeps that shape and the hardware family from `device_type` is gone; the line reads "Devices on this membership: Blue Door+ (bike), Tread (tread), Guide", each device as its name with its group after it, or the capitalised group alone for a device without a name. The fixture carries the live shape.
- Household profiles were named from `first_name` and `last_name`, which `shared_user_set` does not carry: the live entry has `name` as one string (with `username`, `id`, `image_url`, `is_profile_private`, `is_provisional`, `last_workout_at`, `total_workouts`, and `location`). Profiles take their display name from `name`, the username when it is empty.
- The membership was read only at connect and at the daily check-in, so a page opened after an upgrade showed the old names and devices until 03:00. /status now re-reads the owner's subscriptions when the stored household is older than one hour, records the read as `householdFetchedAt` on the owner's record, and keeps the stored household when the read fails.
- The settings page threw "crypto.randomUUID is not a function" on Add trigger and on Connect when the Homebridge UI is served over plain http, where the page is not a secure context. Ids now fall back to a version 4 UUID built from crypto.getRandomValues.
- Avatars never rendered: the /avatar proxy rejected any CDN answer whose content-type was not image/*, and S3 answers binary/octet-stream for an object stored without one. The image type now comes from the first bytes (JPEG, PNG, GIF, WebP) when the header does not say image/*. The page's request, the handler, the proxied fetch, and the img src were traced end to end in Chromium over plain http.
- The Devices line depended on every attached_devices entry carrying a string id and a name: a numeric or missing id folded devices into one, and a nameless device was listed as nothing. Devices are now stored on the owner's record at connect and at the daily check-in, keyed so none folds into another, and /status lists them all (the live entry shape and the line format are in the second Chrome pass entries above).
- Household profiles showed the username as the display name and were never updated after they were written. The profile is named from shared_user_set (its `name` field, see the second Chrome pass entries above), username otherwise, and every subscriptions read brings a stored profile up to date; a member's own connected record replaces a display name that was only the username with the profile's name from `/api/me`.
- "Last checked" showed a stale time right after a poll, because lastCheckedAt was written only at sign-in, refresh, and check-in. The poller now writes it on every successful poll of the account and /status reads it.
- A Workout trigger with activities unset showed "0 of 12 selected". Unset means all (SPEC section 6): every chip renders selected, Select all / none keep their meaning, and an all-selected set is saved as an empty list.
- Tests: the page renders under node:test on a small fake DOM (`test/helpers/fake-dom.mjs`) for the avatar, Devices line, chips, and id paths; handler, API, connect flow, and poller tests cover the rest.
- Headless login got past the credentials POST on the second Pi run and failed at stage callback with HTTP 302, because the module stopped at the first redirect that left auth.onepeloton.com and treated it as the callback. The live flow is six hops across auth.onepeloton.com and auth-orca.onepeloton.com before the redirect to members.onepeloton.com/callback. The module now follows every 3xx on any host, sends each host only its own cookies, never resends the form body, stops at the first Location that is the redirect URI (scheme, host, and path; a trailing slash tolerated, the query ignored), and allows up to 12 redirects. Fixtures carry the six-hop chain with its cookies per hop, and the single-hop shape is still accepted.
- Headless login failed at the credentials POST with HTTP 403 AnomalyDetected "Invalid state" on the first Pi run. The module now parses `window.injectedConfig` from the login page, checks that its code_challenge and nonce are ours, and posts every internalOptions value verbatim (Auth0's transaction state and `_csrf` among them) with the tenant and callback URL from the page. The confirmed tenant is "peloton-prod" and the connection "pelo-user-password". A 403 AnomalyDetected response maps to stage authorize so the settings page offers the browser fallback, and `access_denied` counts as a wrong password only when the description says so. The probe prints the tenant and connection it is about to use.
- The account store re-reads the record before refreshing, so a caller that loaded the record before another caller's rotation reuses that rotation instead of sending the retired refresh token to Auth0, which would have marked the account reconnect_needed for no reason.
