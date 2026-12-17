# AI Influencer Studio

**Turn a product file or a website into a campaign. Follow the clicks through checkout and see
what each sale earned.**

AI Influencer Studio is a single web application for a small seller. You upload the product
(a PDF, a document or a public page), the studio extracts the offer with page references,
checks every claim against its source, drafts a campaign with a disclosed AI presenter, renders
vertical videos, publishes them where access is proven, sends each click through a tracked link
to a first-party landing page and checkout, and reports what each sale earned after listed costs.
The owner stays in control of the offer, public release and any new spending.

The requirements are in [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) and the design in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Features by release

| Release | What it adds |
|---|---|
| 01 Offer preview | "Promote a product" from a PDF, DOCX, pasted text or a public URL; offer extraction with page references; claim register (use, show example, remove, rewrite); price-conflict detection that suppresses price copy and holds only the drafts that state the price; rights for sample pages; presenters with versioned character revisions; storyboards; "Build campaign preview" (preview only: no publication, no price change). |
| 02 Creative export | Vertical 1080×1920 clips rendered with FFmpeg (or the simulator), captions, disclosure from the first frame, quality checklist, approvals bound to one version, cost reservations against a monthly ceiling, export package (zip). |
| 03 Paid order | First-party landing pages, tracked links (`/go/<slug>`), sessions and consent, Stripe or mock checkout, webhooks verified on the raw body and processed once, entitlements, short-lived downloads, refunds by refund ID, order event history. |
| 04 Optimization | Revenue dashboard (contribution after listed costs, per-video funnel, conversion per tracked session, what the chart excludes), budget and ledger, presenter comparison, recommendations that stop when the order feed is missing or quiet, landing-page tests with a stopping rule and rollback, Upload-Post publishing with reconciliation and reversible scheduling. |
| 05 Expansion | Product creation mode (request themes, concepts, private samples, demand signals), more presenters, seller and affiliate feeds, portfolio across products with common costs counted once, owner queue and weekly review. |
| Realistic AI presenter | Optional: a realistic, fictional AI person with the same face (and voice) in every video, made with the workspace's own Higgsfield or xAI API key through a "Realistic look" wizard (describe, pick the face, keyframes, voice sample, attest and approve). Presenter shots open and close a video under the disclosure, name plate and captions; every step is quoted and reserved first. Without a key the studio draws the presenter as before. |

## Quick start

Requirements: Node.js 22 or 24 and npm. Nothing else: without `DATABASE_URL` the app uses an
embedded PostgreSQL (PGlite) in `.data/`, and without keys every provider runs as a simulator.

```bash
npm ci
npm run dev
```

Open <http://localhost:3000> and create the first account (it owns its own workspace). Further
sign-ups are closed unless `ALLOW_SIGNUP=true`; invite people from Settings → Members.

The root address `/` is the public landing page for visitors: the sample Monday Map planner
followed from file to sale. It reads no database, may be indexed (`robots.txt` keeps `/app`,
`/api/`, `/login`, `/register` and `/invite/` out) and sends a browser with a session cookie
straight to the console at `/app`. It offers "Create your studio" only with `ALLOW_SIGNUP=true`;
otherwise "Sign in", saying new accounts are by invitation (on a fresh install the sign-in page
links "Create the first account"). With the demo seed on, it links the sample workspaces' public
pages once they exist.

FFmpeg is optional: with it installed, renders are real MP4 files; without it they are
simulated placeholder clips. See [docs/SETUP.md](docs/SETUP.md) for Postgres, FFmpeg and tests.

## The demo workspaces

On first start the app creates two **sample** workspaces (turn off with `SEED_DEMO=false`).
Every account is added to them as a viewer (read-only). Open them from the workspace switcher
(sidebar on a computer, "More" on a phone). Every screen shows the SAMPLE DATA strip, and a
sample workspace always uses the simulators, whatever keys the deployment has: nothing real is
posted, charged or sent from it.

- **Monday Map (sample)** — the blueprint's December 2026 pilot of a $12 printable planner:
  $132.30 after listed costs, 18 paid orders, 1 full refund, 88.9% of orders linked (16 of 18);
  product tour 18,000 views / 300 clicks / 240 sessions / 24 starts / 6 paid / 1 refund →
  $41.10; worked example 6,000 / 200 / 160 / 26 / 10 / 0 → $98.50; two unlinked orders worth
  $22.70; budget $99 with $30 of tools and 12 clips at $2.50 ($39 uncommitted). The owner queue
  shows the HELD price mismatch ($12 in the file, $15 in the new checkout preview), the next
  video test to review and the two unassigned orders. While that price is in conflict the sample
  landing page withholds checkout. The example library (CoreFit30, PaintPro Estimator,
  VentureForge) shows the measurement limits of other kinds of offers.
- **Presenter comparison (sample)** — the blueprint's presenter comparison: Expert, Relatable
  Friend and Motivator with their own views, clicks, orders, media cost and contribution
  ($200.90, $213.35, $106.20). Its landing page (`/p/monday-map-comparison-sample`) is open for
  a simulated purchase, so the whole buyer path (checkout, payment, download) can be tried.

The sample history is dated December 2026 and written on a fixed clock: open Revenue and Budget
for that month (use the month arrows when today is later). A purchase made on a sample page is
added to that sample's figures.

## Tests

```bash
npm test                    # all unit, integration and release tests (embedded Postgres, no services)
npx vitest run tests/release # the release tests of ARCHITECTURE §12 (MM-001, F1–F6, I2, releases 02/04/05, demo numbers)
TEST_DATABASE_URL="postgres://user:password@127.0.0.1:5432/postgres" npx vitest run tests/release
npm run test:e2e            # browser tests against a throwaway dev server (Playwright, Chromium)
```

`tests/release/demo-numbers.test.ts` seeds the demo and checks every sample figure exactly.
With `TEST_DATABASE_URL` set, tests that ask for it (F4 among them) run on that server, each file
in its own temporary database. Details in [docs/SETUP.md](docs/SETUP.md).

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Development server on `PORT` (default 3000), all interfaces |
| `npm run build` / `npm start` | Production build and server |
| `npm run typecheck` / `npm run lint` | TypeScript and ESLint |
| `npm test` / `npm run test:watch` | Vitest |
| `npm run test:e2e` | Playwright end-to-end specs (`tests/e2e`) |
| `npm run db:migrate` | Apply migrations (the app also does this on first database use) |
| `npm run db:generate` | Regenerate `0001_init.sql` (new projects only; production has applied it, so add a new numbered migration by hand) |
| `npm run db:seed` | Create the demo workspaces if missing |
| `npm run worker` | Run the job worker as its own process (instead of inside the web process) |
| `npm run check` | Typecheck, lint and test |

## Environment variables

All are optional for local use. A template without values is in [.env.example](.env.example).

| Variable | Purpose | Default |
|---|---|---|
| `DATABASE_URL` | Postgres connection | embedded PGlite in `.data/pglite` |
| `APP_SECRET` | signing + encryption key (≥ 32 chars) | generated once and stored in the database (Settings → Connections reports it) |
| `APP_URL` | public base URL | derived from Replit env or request |
| `ALLOW_SIGNUP` | allow new workspaces after the first account; the landing page offers "Create your studio" only when it is on | `false` |
| `LLM_PROVIDER`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `LLM_MODEL` | model adapter | simulator |
| `LLM_PRICE_OVERRIDES` | JSON array of model price rows that replace or add to the built-in table (used for model cost estimates) | built-in prices |
| `UPLOAD_POST_API_KEY` | publishing | simulator |
| `UPLOAD_POST_WEBHOOK_SECRET` | verifies Upload-Post webhook deliveries (`whsec_…` from Upload-Post) | none (webhook answers 503) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | payments | mock checkout |
| `XAI_API_KEY` | realistic AI presenter with Grok (xAI): stills, talking clips, and the preset voice (also speaks Higgsfield presenter lines). A paid API, billed by xAI | presenter simulator |
| `HIGGSFIELD_API_KEY`, `HIGGSFIELD_WEBHOOK_SECRET` | realistic AI presenter with Higgsfield (`KEY_ID:KEY_SECRET`, a separate paid API account), and the `whsec_…` secret that verifies its completion notices at `/api/webhooks/presenter-video` | presenter simulator; without the secret the app polls |
| `PRESENTER_VIDEO_PRICE_OVERRIDES` | JSON array of presenter video price rows (`provider`, `model`, `unit`, `usd`) that replace or add to the built-in table | built-in prices |
| `PRESENTER_VIDEO_RESERVE_MARGIN` | margin added to xAI presenter reservations (a fraction, 0–2), settled on the bill | `0.25` |
| `HIGGSFIELD_OUTPUT_HOSTS`, `XAI_OUTPUT_HOSTS` | extra host names (comma separated, `*.example.com` for subdomains) presenter results may be downloaded from | the built-in hosts only |
| `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM` | delivery email | log |
| `STORAGE_DRIVER`, `STORAGE_DIR` | `db` or `fs` | `db` with Postgres, `fs` with PGlite |
| `RUN_WORKER` | run the job worker in the web process | `true` |
| `WORKER_MAX_IDLE_MS` | longest sleep of an idle worker between checks for due jobs | `600000` (10 min) |
| `FFMPEG_PATH` | FFmpeg binary | `ffmpeg` on PATH |
| `SEED_DEMO` | create the demo workspaces on first boot | `true` |
| `APP_ALLOWED_ORIGINS` | extra hosts allowed to call Server Actions (comma-separated, e.g. a custom domain) | none |
| `DATABASE_POOL_MAX` | Postgres pool size | `10` |
| `AUTO_MIGRATE` | run migrations on first database use | `true` |
| `PGLITE_DIR` | embedded database folder | `.data/pglite` |
| `PORT` | HTTP port | `3000` |
| `RLS_MODE` | diagnostics only: `off` turns row-level security off outside production (ignored when `NODE_ENV=production`) | unset (RLS on) |

Workspace owners can also enter their own keys on Settings → Connections; a workspace key wins
over the environment variable. The provider keys in the environment (`UPLOAD_POST_API_KEY`,
`STRIPE_*`, model, Resend, xAI and Higgsfield keys) apply only to the deployment's own workspace,
the one the first account created. Workspaces created later through `ALLOW_SIGNUP=true` use only the keys
their owners enter, so they never see the operator's social accounts or Stripe account.

## Simulated vs live

Every provider works without credentials through a simulator that keeps its state in the
database. Settings → Connections lists, for each provider, whether it is live, test or
simulated: the list of connections still using test credentials (I3).

| Provider | Without a key | To switch it on |
|---|---|---|
| Model (offer extraction, claims, scripts, plans) | Deterministic simulator per purpose; the Monday Map planner gets the blueprint's answers | `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` (optionally `LLM_PROVIDER`, `LLM_MODEL`), or a workspace key |
| Video rendering | Simulator placeholder clip with a real thumbnail and captions | Install FFmpeg (or set `FFMPEG_PATH`); renders are then real 1080×1920 MP4s |
| Payments | Mock checkout at `/checkout/mock/<order>` with signed mock events | `STRIPE_SECRET_KEY` (test `sk_test_…` first) and `STRIPE_WEBHOOK_SECRET` for the endpoint `/api/webhooks/stripe` |
| Publishing | Upload-Post simulator (profiles, accounts, uploads, status, analytics) | `UPLOAD_POST_API_KEY`, plus `UPLOAD_POST_WEBHOOK_SECRET` for `/api/webhooks/upload-post`. TikTok needs a paid Upload-Post plan |
| Email | Logged to the test outbox, not sent | `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM` |
| Realistic AI presenter | The presenter is drawn (captions and a name plate over the page); a plainly simulated look can be tried, and the videos it appears in are never published | `XAI_API_KEY` and/or `HIGGSFIELD_API_KEY` (`KEY_ID:KEY_SECRET`), plus `HIGGSFIELD_WEBHOOK_SECRET` for signed notices at `/api/webhooks/presenter-video`, and a model key (the likeness check runs on a real model before a live service is paid). Paid APIs billed by xAI and Higgsfield, separate from any website plan or consumer subscription; Higgsfield speaks only with an xAI key. Details in [docs/SETUP.md](docs/SETUP.md#realistic-ai-presenter-optional) |

Sample workspaces never switch: they always use the simulators.

### I3: what is still simulated or on test credentials

Out of the box (no keys): model calls, renders without FFmpeg, payments (mock checkout),
publishing (Upload-Post simulator), email (test outbox) and the realistic presenter (presenter
simulator) are simulated. With keys added:
Stripe keys starting `sk_test_` are test mode and their orders are marked as test orders;
Upload-Post and model keys are live as soon as they are set. Settings → Connections shows the
current state of each one for the workspace you are in.

## Deploying

See [docs/DEPLOY-REPLIT.md](docs/DEPLOY-REPLIT.md) for Replit (Reserved VM). Any Node host with
PostgreSQL 16 works the same way: `npm ci && npm run build`, then `npm start` with
`DATABASE_URL`, `APP_SECRET` and `APP_URL` set; migrations run when the app first opens the
database. Health: `GET /api/health` (liveness) and `GET /api/health?deep=1` (database, FFmpeg,
worker).
