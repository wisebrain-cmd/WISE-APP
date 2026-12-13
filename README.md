# WSE Adventures

Responsive adventure-map application with account authentication, user and administrator dashboards, persistent settings and notifications, place discovery, and a task-oriented AI agent team.

## Run locally

Requirements: Node.js 24.x and npm.

1. Run `npm ci`.
2. Copy `.env.example` to `.env` and set `SESSION_SECRET` to a random value of at least 32 characters. Generate one with:
   `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`
3. Optionally configure AI/GitHub credentials and an administrator account as described below.
4. Start with `npm start`.
5. Open <http://localhost:3000>.

On Windows PowerShell, set the secret for the current terminal with:
`$env:SESSION_SECRET = "paste-your-generated-secret-here"`

## Included

- Account creation and sign-in with bcrypt password hashing.
- One-time email verification at signup, verified email changes, and single-use password recovery links.
- Local SQLite storage without native SQLite build requirements; production PostgreSQL storage for accounts, sessions, settings, agent work, and rate limits.
- Local development email previews and production Resend delivery configured with server-side environment variables.
- HttpOnly, SameSite=Lax session cookie; Secure cookies in production.
- CSRF tokens for state-changing requests, rate-limited authentication, and Helmet security headers.
- Homepage account greeting and logout.
- A protected user dashboard with profile status, real recent account activity, notifications, session count, and AI task history.
- A protected administrator dashboard with account metrics, user search/details/status controls, system/service configuration state, agent activity, approval queue, and audit history. Administrator IDs come from the server-only `ADMIN_USER_IDS` setting; every protected request checks the role in the database.
- An administrator-only Agent Control Center at `/admin/agents` with worker and queue observability, agent participation, task ownership/history filters, approval and error queues, and pause/resume/start/stop/restart controls for the shared background queue. Agents are task-scoped roles—not independent daemons—so they cannot be started or stopped individually. Retry is limited to one attempt for transiently failed agents.
- Provider status derived from configuration and recent real requests. The application does not send automatic health probes, avoiding unintended usage or credit charges. Configured but unobserved providers remain unknown; provider credentials never go to the browser.
- Server-persisted in-app notifications with unread counts, category filters, pagination, mark-read/mark-all-read, and delete controls. Notifications are generated for real account, sign-in, profile, administrator, and AI-agent events.
- A single authenticated, responsive settings dashboard for account security, maps, navigation, location, discovery, notifications, appearance, privacy, saved places, accessibility, and supervised AI agents.
- Server-persisted, validated per-account settings and search history, alongside theme, accent, text size, region, enabled agent roles, provider preference, and approval policy.
- Per-account AI-agent notification preferences are honored for task, approval, completion, and failure notifications.
- Profile image uploads are resized in the browser and limited to PNG, JPEG, or WebP images under 256 KB. Account changes and destructive actions use CSRF tokens; password changes and account deletion require the current password.
- Browser push delivery, two-factor authentication, personal OAuth connections, and multiple language packs are not configured. AI provider and GitHub indicators report server credential configuration; they do not claim live external service health.
- A welcome-screen collection of map-linked destinations, plus optional location-based suggestions for nearby attractions and places to relax.
- Public-file allowlist so server files and database files are not served.
- A searchable, zoomable world map with 3,000 real populated places from GeoNames, plus mapped attractions loaded for the visible area.
- A searchable, paginated place directory with same-tab details, current weather, credited Wikimedia Commons photos, and authenticated shared photo uploads stored in the app database.
- An opt-in Wikidata destination importer that adds only sourced records with three unique, license-attributed Commons photos that match the destination name and pass live image checks.
- Destination-specific galleries with licensed, geotagged Wikimedia Commons suggestions, administrator review, persistent photo metadata, optimized S3-compatible uploads, and a 20-verified-photo completion report.
- Public visitor ratings and feedback, with one editable review per signed-in account and location.

## Architecture

- `server.js` is the Express application and owns authentication, sessions, CSRF checks, authorization, APIs, and server-side integrations.
- Local development stores user, settings, notification, and activity data in the `sql.js` database at `data/wise.db`. Production uses PostgreSQL through `DATABASE_URL`; express sessions and rate limits use shared Postgres tables.
- Static pages use focused browser scripts, including `dashboard.js`, `admin-dashboard.js`, `notifications-center.js`, and `agent-control.js`; authenticated and administrator pages are served through protected routes.
- Agent roles and provider calls are implemented in `agent-team.js`. `agent-worker.js` dispatches queued runs; `agent-worker-service.js` runs the dedicated production worker against the shared PostgreSQL queue. Approval and task control routes are protected in `server.js`.
- The map uses Leaflet and MapLibre GL; nearby attractions use OpenStreetMap Overpass, photos use Wikimedia Commons, and weather uses Open-Meteo.

## Administrator provisioning

Email addresses are not proof of identity. Matching an email address cannot grant administrator access. A registration only receives administrator access if its exact numeric account ID was explicitly configured by the operator.

1. Register the trusted administrator account without preconfiguring an account ID.
2. While signed in as that account, get its numeric ID from `/api/me`.
3. Set that ID in the server-only `ADMIN_USER_IDS` environment variable (comma-separated for multiple administrators).
4. Restart the application. Startup resets stored administrator roles, then grants them only to the configured IDs.

Keep this configuration under operator control. Do not preconfigure an ID before its trusted account is created, or choose an ID based on an unverified email address. Existing deployments that used `ADMIN_EMAILS` must migrate to trusted account IDs; old stored administrator roles are intentionally removed at startup.

## AI provider configuration

Set provider credentials on the server only:

- `GOOGLE_AI_API_KEY` and optional `GOOGLE_AI_MODEL`
- `QWEN_API_KEY` and optional `QWEN_MODEL`
- `GROQ_API_KEY` and optional `GROQ_MODEL`
- `OPENROUTER_API_KEY` and optional `OPENROUTER_MODEL`
- `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and optional `CLOUDFLARE_MODEL`
- `NVIDIA_API_KEY` and optional `NVIDIA_MODEL`
- `AI_FREE_TIER_ONLY=true` enables the default free-only routing policy

Legacy `OPENAI_API_KEY`, `OPENAI_MODEL`, `HF_TOKEN`, and `HF_MODEL` remain unsupported for the new centralized provider registry. `GITHUB_TOKEN` and `GITHUB_REPOSITORY` configure the server-side GitHub integration. Never place credentials in frontend files or expose them through API responses.

Provider health is based on the latest recorded actual request. There are no scheduled or manual probe requests. Authentication, invalid configuration, rate limiting, credit/quota, and transient service errors are reported without returning provider response bodies or credentials.

## Agent and worker behavior

The configured agent roles collaborate independently on each user task; they are not long-running independent processes. The dedicated worker claims tasks atomically from Postgres, so multiple web instances share one queue without claiming the same task. Worker pause/stop prevents new tasks from starting but does not interrupt active provider calls. `AGENT_POLL_MS` and `AGENT_CONCURRENCY` configure the dispatch interval and parallel run limit.

New tasks normally wait for administrator approval. A retry creates a new queued task containing only transiently failed agents from the prior task, and a task can be retried at most once. Authentication, invalid configuration, quota, and validation failures are not retried. Task history and derived observability retain at most 50 recent runs.

## Configuration and security

Required: `SESSION_SECRET` (at least 32 characters). Production also requires `DATABASE_URL`, `APP_BASE_URL`, `RESEND_API_KEY`, and `EMAIL_FROM`. Set `EMAIL_PROVIDER=resend` for production; local development defaults to `console` and prints email links in the server output. Common optional values: `NODE_ENV`, `PORT`, `DATA_DIR`, `PG_POOL_MAX`, `ADMIN_USER_IDS`, `GOOGLE_AI_API_KEY`, `GOOGLE_AI_MODEL`, `QWEN_API_KEY`, `QWEN_MODEL`, `GROQ_API_KEY`, `GROQ_MODEL`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_MODEL`, `NVIDIA_API_KEY`, `NVIDIA_MODEL`, `AI_FREE_TIER_ONLY`, `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `AGENT_WORKER_ENABLED`, `AGENT_POLL_MS`, and `AGENT_CONCURRENCY`.

Protected endpoints verify the server-side session and, for administrator operations, the stored administrator role. State-changing requests use CSRF protection. Passwords are bcrypt-hashed, authentication and agent-control requests are rate limited, user-specific data is scoped to the signed-in account, and provider credentials remain server-side.

For Resend, configure a verified sending domain and use a matching sender such as `WSE Adventures <accounts@your-domain.example>`. Set `APP_BASE_URL` to the public HTTPS origin, including a custom domain if one is configured. Verification links expire after 24 hours; password reset links expire after 30 minutes and are single-use. Existing accounts created before verification was enabled must verify their address once before signing in.

## Checks and smoke testing

- `npm run check` — JavaScript syntax checks.
- `npm test` — unit and regression tests.
- `npm run smoke` — end-to-end HTTP checks against a running instance.
- `git diff --check` — whitespace/conflict-marker check.

Run smoke tests against an isolated test instance and data directory. Configure a test administrator ID that matches the first test account (often ID `1` for a fresh database), set `APP_URL` to the test server, and start the server with `EMAIL_PROVIDER=console`, `EMAIL_LOG_PATH` set to a local file, and `APP_BASE_URL` set to the test server URL. Do not point smoke tests at production data.

## World map and data sources

The dedicated `/map` experience uses Leaflet and marker clustering with OpenStreetMap tiles and no Google Maps key. It supports viewport-based destinations, search suggestions, category filters, location controls, nearby attractions, saved-place actions, shareable map URLs, and responsive map panels. Standard, satellite, and terrain layers are available; the home page also retains its 2D/3D map preview. Its bundled catalog contains 3,000 real populated places, selected from the GeoNames `cities15000` dataset. GeoNames data is available under a Creative Commons Attribution (CC BY) license; place coordinates, names, population figures, and country codes are supplied as source data, not endorsements or visitor recommendations. GeoNames attribution is shown in each destination's details.

The map loads destination markers from the existing viewport API and requests named attractions and places of interest from OpenStreetMap's Overpass API when zoomed in. Results are cached in memory for 10 minutes; deployments can set `OVERPASS_API_URL` to use a different compatible endpoint. Search uses the WSE catalog and can use a server-configured `GEOCODER_SEARCH_URL`; credentials, if required by a provider, remain server-side. Directions are available only when an OSRM-compatible `ROUTING_API_URL` is configured, with supported modes set by `ROUTING_PROFILES`; unavailable modes are not shown. Map type, location follow, routes, and map view URLs are handled by the dedicated map page. OpenStreetMap data is available under the Open Database License (ODbL), with attribution on the map. The place directory includes bundled GeoNames cities and attractions discovered during the current browser session. Administrators manage WSE locations at `/admin/map-locations`; the existing admin-only API validates coordinates and stores destination data in the persistent SQL database. Visitor feedback and visitor-added place photos are also stored in the database; viewing them is public, while adding, updating, or removing them requires an account. Place photos are shared across visitors, validated as PNG, JPEG, or WebP under 256 KB, and can only be replaced or removed by the account that uploaded them.

Place details show existing shared photos, administrator-verified gallery images, and verified Wikimedia Commons display photos with source/license attribution. Commons display lookup checks nearby geotagged results, licensing metadata, and a live thumbnail before caching them separately from managed gallery photos. Requests are serialized and transient provider limits are retried; Commons and Open-Meteo do not require API keys. Both need an internet connection, and an individual lookup can still be temporarily unavailable.

### Strict Wikidata destination import

The existing 3,000-city GeoNames catalog remains unchanged. To stage additional attractions, landmarks, parks, beaches, museums, hotels, and heritage places from Wikidata and Wikimedia Commons, run `npm run import:wikidata-destinations -- --limit 2000`. This is a dry run: it reports how many records meet the strict requirement and does not add destinations. Ghana is prioritized within an Africa-weighted candidate set. Only records with coordinates, country, a sourced description, and three distinct Commons photographs with a matching destination name, attribution, license metadata, and a live image response qualify. Candidates without all three photographs are omitted; no generic or nearby substitute images are used.

After reviewing a dry-run report, add qualifying records to the local SQLite database with `npm run import:wikidata-destinations -- --apply`. For the configured PostgreSQL database, use `npm run import:wikidata-destinations -- --apply --postgres`; this explicitly opts into writes to `DATABASE_URL`. Large runs are rate-limited and may take a long time. Use `--offset N` to inspect later source pages, and run another dry run before applying. Source identifiers and country metadata are stored in the existing `map_locations` table; the three verified images, photographer/source links, and license details are stored in `gallery_photos`. Imported destinations then appear in the existing directory, map, detail pages, and admin gallery/location tools. No import is run automatically at startup.

Destination galleries are managed at `/admin/galleries`. The inventory covers the 3,000 bundled GeoNames cities and active WSE-managed locations; map attractions discovered dynamically from OpenStreetMap are not a finite global inventory. Commons photos added to a managed gallery remain subject to administrator review and live-image verification. Unique verified photos are shown publicly and count toward the managed-gallery target of 20; incomplete galleries are explicitly reported rather than filled with generic images.

Gallery metadata is stored in PostgreSQL or SQLite. Original uploads are validated and converted to optimized WebP master and thumbnail objects using Sharp, then stored outside the database in a configured S3-compatible bucket. Upload and replacement controls remain disabled until storage is configured. Set `GALLERY_S3_BUCKET`, `GALLERY_S3_REGION`, and `GALLERY_S3_PUBLIC_URL`; set `GALLERY_S3_ENDPOINT` for an S3-compatible endpoint such as Cloudflare R2, plus `GALLERY_S3_ACCESS_KEY_ID` and `GALLERY_S3_SECRET_ACCESS_KEY` when the runtime does not provide an IAM role. Keep bucket credentials server-side, grant public read-only access only through the configured public URL/CDN, and never enable anonymous writes. Browser uploads are limited to 8 MB and processed to at most 40 megapixels. The legacy visitor-contributed single-photo feature remains separate and stored in SQL; it is not automatically promoted into a gallery because its licensing/provenance may be incomplete.

The homepage requests browser location only after a visitor chooses **Find places near me**. Location suggestions require HTTPS (except on localhost) and browser permission. Visitors can filter suggestions by sightseeing, nature, family activities, or nearby towns, and choose a 5–50 km radius. The browser sends a location rounded to three decimal places to the app's nearby-place endpoint; coordinates are not saved. If live attractions are unavailable, the page can suggest nearby populated places from the bundled GeoNames catalog instead. The interactive map includes the same category filters and an optional current-location control.

## Deploy with Render

A `render.yaml` Blueprint creates a Node.js web service, a separate agent worker, and managed PostgreSQL. The web service generates `SESSION_SECRET`; both services connect to the shared database. The blueprint uses paid Render plans for the worker and database, so review current charges before applying it. Set `RESEND_API_KEY`, `EMAIL_FROM`, and `ADMIN_USER_IDS` in the web service, and provider keys in the worker. Render prompts for `sync: false` secrets during the first Blueprint creation; add them manually in the Dashboard when syncing an existing service. Set `APP_BASE_URL` to the final HTTPS origin. The web service can then scale to multiple instances because users, sessions, rate limits, and agent tasks are shared.

Existing Render deployments that use the `data/` persistent disk must migrate before removing that disk. Back up `wise.db` and `agent-runs.json`, create a PostgreSQL database named `wise-app-db` (the same name used by the Blueprint), and run the importer from a machine that can read the backup and connect to the database:

```powershell
$env:DATA_DIR = "C:\path\to\backup"
$env:DATABASE_URL = "<Render external database URL>"
$env:CONFIRM_SQLITE_IMPORT = "YES"
npm run migrate:postgres
```

The importer refuses a populated target database. It imports user and app data plus recent agent runs, but does not transfer existing sessions or email tokens; everyone signs in again, and old unverified accounts must verify once. Keep the SQLite backup until you have checked the imported data. Only then sync the scalable Blueprint and remove the old disk. New deployments do not need this import step.

GitHub Pages alone cannot run this backend. Keep database backups, TLS, retention, rate limits, and monitoring configured for production.
