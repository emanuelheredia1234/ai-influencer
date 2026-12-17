# Local setup

## Requirements

- Node.js 22 or 24 (see `engines` in `package.json`) and npm.
- Optional: PostgreSQL 16, FFmpeg.

## Without Postgres (default)

```bash
npm ci
npm run dev            # http://localhost:3000
```

With no `DATABASE_URL`, the app starts an embedded PostgreSQL (PGlite) in `.data/pglite`,
generates an `APP_SECRET` and keeps it in the database (unless one is set), stores files in `.data/storage`
(`STORAGE_DRIVER=fs`), migrates the database on first use, seeds the two sample workspaces and
starts the job worker inside the web process. Delete `.data/` to start over.

Open the app, choose **Create the first account**, and you land in your own workspace. The
sample workspaces ("Monday Map (sample)", "Presenter comparison (sample)") are in the workspace
switcher; the first start takes about a minute longer while they are seeded in the background.

Useful variations:

```bash
SEED_DEMO=false npm run dev                   # no sample workspaces
PGLITE_DIR=/tmp/studio-db npm run dev         # a throwaway embedded database
PORT=3100 npm run dev                         # another port
npm run db:seed                               # create the sample workspaces now (idempotent)
```

PGlite is a single-connection database: fine for development and tests, not for production.

## With Postgres

Any PostgreSQL 16 works. Create a database and point the app at it:

```bash
createdb studio
export DATABASE_URL="postgres://USER:PASSWORD@127.0.0.1:5432/studio"
export APP_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")"
npm run db:migrate     # optional: the app also migrates on first use (AUTO_MIGRATE=true)
npm run dev
```

With Postgres, files are stored in the database (`STORAGE_DRIVER=db`) unless you set
`STORAGE_DRIVER=fs` and `STORAGE_DIR`. Row-level security: `migrations/post.sql` creates the
non-privileged `studio_app` role and a workspace policy on every table; if the database user may
not create roles, the app runs with application-level scoping only and says so on
Settings → Connections and in `GET /api/health?deep=1`.

To run the job worker as its own process, start the web server with `RUN_WORKER=false` and run
`npm run worker` next to it. On a new database, create the sample workspaces first
(`npm run db:seed`, or let the web process finish its first start: `[boot]` logs the demo as
created) and only then start the worker. The samples' history is dated in the past, so a
worker that is already running would take their jobs and run them on today's clock; the seed
notices that, refuses to finish (the samples would show wrong figures) and is tried again at
the next start. A second web process that starts while the first one seeds waits for it before
starting its own worker.

## FFmpeg

Renders use FFmpeg when it is on the `PATH` (or at `FFMPEG_PATH`); otherwise they fall back to a
simulated placeholder clip (sample workspaces always use the simulator).

```bash
sudo apt-get install ffmpeg      # Debian/Ubuntu
brew install ffmpeg              # macOS
ffmpeg -version
```

Fonts are bundled in `assets/fonts`, so no system fonts are needed. `GET /api/health?deep=1`
reports whether FFmpeg was found.

## Provider keys

Everything runs on simulators without keys. To try a real provider, export its variables (see
the table in the [README](../README.md#environment-variables)) or enter a workspace key on
Settings → Connections. Start with test credentials (Stripe `sk_test_…`). For Stripe webhooks in
development, forward events with the Stripe CLI:

```bash
stripe listen --forward-to localhost:3000/api/webhooks/stripe
# store the printed whsec_… as STRIPE_WEBHOOK_SECRET and restart
```

### Realistic AI presenter (optional)

Without a key, a presenter is drawn by the studio (captions and a name plate over the page), and
the presenter page offers a plainly simulated "realistic look" so every step can be tried; its
videos are marked simulated and are never published. For a realistic fictional AI person with
the same face in every video, add the workspace's own key on Settings → Connections (or, for the
deployment's own workspace, in the environment):

| Variable | What it is |
|---|---|
| `XAI_API_KEY` | An xAI API key (console.x.ai). One key makes the stills, talking clips with lip sync and a preset voice, and speaks lines in that voice. |
| `HIGGSFIELD_API_KEY` | `KEY_ID:KEY_SECRET` from open.higgsfield.ai. A trained look (Soul ID) and talking shots that follow the approved line; speech needs the xAI key (without it Higgsfield shots are silent and the captions carry the words). |
| `HIGGSFIELD_WEBHOOK_SECRET` | The `whsec_…` secret revealed in the Higgsfield console. It verifies completion notices at `/api/webhooks/presenter-video?workspace=<workspace id>`; without it the app polls. |
| `PRESENTER_VIDEO_PRICE_OVERRIDES` | Optional JSON array of price rows (`provider`, `model`, `unit`: second, image, request or char, `usd`) that replace or add to the built-in list prices. |
| `PRESENTER_VIDEO_RESERVE_MARGIN` | Optional margin on xAI reservations, a fraction from 0 to 2 (default `0.25`); xAI steps settle on the cost each result reports. |
| `HIGGSFIELD_OUTPUT_HOSTS`, `XAI_OUTPUT_HOSTS` | Optional extra host names (comma separated; `*.example.com` for its subdomains) that results may be downloaded from, added to the built-in lists. Higgsfield's API output host is not documented: when a paid result waits on an unknown host, Settings shows an attention item naming it; add it here and restart, and the result is collected on the next check while the service keeps it. |

A live look also needs a language model key (`ANTHROPIC_API_KEY` or `GEMINI_API_KEY`, or a
workspace key): every description and spoken line is checked for real people and anyone under 18
by a real model before Higgsfield or xAI is paid. Without one, only the simulated look is offered.

Both are paid APIs with accounts of their own: a Higgsfield website plan or a consumer Grok
subscription does not include API usage. Turn on "Exclude data from training" in the Higgsfield
console. The look is made with one service and stays bound to it; the workspace default when both
keys exist is Higgsfield. Every step is quoted and reserved from the month's budget before it is
sent (list prices checked on 2026-12-16): xAI video $0.08 per second, images $0.04 each (edits
bill the input images too), speech $15 per million characters, so a look costs about $0.40 and a
3-second talking shot about $0.24; Higgsfield Soul 2 images $0.0057, a Soul ID $2.50, Wan 2.6
talking clips $0.0752 per second with a 5-second minimum (about $0.38 a shot). Composing the video
runs here with FFmpeg, which presenter clips need: without FFmpeg a live service is never paid for
clips. Owner settings (paid attempts per shot, the dollar rate of a workspace not in US dollars,
deleting the service's copy) are on Settings.

Webhooks reach the app only at a public HTTPS address (`APP_URL`); locally the app polls, which
is enough for development.

## Tests

```bash
npm test                              # everything: unit, integration, release tests
npx vitest run tests/release          # release tests (ARCHITECTURE §12)
npx vitest run tests/demo             # demo seed: idempotency, viewer-only access, simulators only
npx vitest run tests/<domain>         # one domain, e.g. tests/commerce
```

`npm test` needs no services: every test file gets a fresh in-memory PGlite database, the
providers are simulators and stored files stay in memory. Files that seed the demo take about
half a minute each.

### On real Postgres

Tests that are written for it (`useTestDb({ postgres: true })`, including the F4 "last $5" race
and the demo numbers) run on a real server when `TEST_DATABASE_URL` is set. Each test file
creates its own temporary database on that server and drops it afterwards, so the user needs the
`CREATEDB` privilege:

```bash
TEST_DATABASE_URL="postgres://USER:PASSWORD@127.0.0.1:5432/postgres" npx vitest run tests/release
```

### End to end

```bash
npm run test:e2e                 # all specs, in one Chromium (Playwright)
npm run test:e2e -- shell        # specs whose file name contains "shell"
```

The harness starts `next dev` on a free port with a throwaway database and storage folder under
the system temp directory, runs the specs and stops the server. It never contacts a real
service. Every spec gets a server and database of its own, because each one registers the
first account of a fresh database: `tests/e2e/demo.e2e.ts` (the sample workspaces at 360 px,
including a mock purchase and its download) against a server started with `SEED_DEMO=true`,
every other spec against one started with `SEED_DEMO=false`. `E2E_SEED_DEMO=0` skips the demo
spec. `tests/e2e/owner-journey.e2e.ts` walks the owner's whole journey at 360 px in a fresh
workspace with simulators (PDF upload to a paid, attributed test order); it waits on background
jobs, so it asks for up to 15 minutes. `tests/e2e/presenter.e2e.ts` makes a realistic presenter
look on the simulator at 360 × 800 (describe, faces, keyframes, voice, approval), renders a script
with presenter shots and checks the clips, their costs and the continuity item. `E2E_SERVER=start` runs the specs against `next start`
after `npm run build`.
Playwright's Chromium must already be installed on the machine.
