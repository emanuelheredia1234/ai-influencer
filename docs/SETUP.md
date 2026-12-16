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
jobs, so it asks for up to 15 minutes. `E2E_SERVER=start` runs the specs against `next start`
after `npm run build`.
Playwright's Chromium must already be installed on the machine.
