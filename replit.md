# AI Influencer Studio - instructions for Replit Agent

## Ground rules
- This repository is developed on GitHub (branch `claude/nice-pasteur-29obpy` is the source of truth; sync with `git pull --ff-only origin claude/nice-pasteur-29obpy`). Replit only runs and publishes it.
- Do NOT restructure the project, convert it to a pnpm workspace or "artifacts" layout, or replace Next.js.
- Do NOT add Replit connectors or integrations (Stripe connector, Replit Auth, Clerk, Replit AI Integrations,
  App Storage templates, Replit Database helpers). Stripe, Upload-Post, email and the model providers use the
  app's own adapters with keys from Secrets.
- Do NOT run `drizzle-kit push` and do not change the database by hand. Schema changes are SQL files in
  `migrations/`, generated with `npm run db:generate`; the app applies them itself when it first opens the
  database (`AUTO_MIGRATE`, default true). `npm run db:migrate` applies them without starting the app.
- Package manager is npm (`package-lock.json`). Do not switch to pnpm, yarn or bun. Do not change the port.
- Keep changes minimal; explain before editing; never print secret values.

## Stack
Next.js 16 (App Router, TypeScript strict), React 19, PostgreSQL 16 through Drizzle (`pg` when `DATABASE_URL`
is set, embedded PGlite otherwise), FFmpeg for renders, a durable job queue in Postgres with the worker running
inside the web process (started from `src/instrumentation.ts`), Tailwind 4, Vitest, Playwright.

## Run
- Dev: `PORT=3000 npm run dev` (binds 0.0.0.0:3000; `.replit` maps 3000 -> 80). Keep exactly one `[[ports]]`
  entry.
- Checks: `npm run typecheck`, `npm run lint`, `npm test`.
- Deployment: Reserved VM (not Autoscale: the worker and FFmpeg need a running process). Build
  `npm ci --include=dev && npm run build`, run `PORT=3000 NODE_ENV=production npm run start`.
  `[deployment.database] replitManagedMigrations = false`.

## Environment
- `DATABASE_URL` is provided by Replit. Never create a secret with that name; never add an `ssl` option.
- Secrets (names only): `APP_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `UPLOAD_POST_API_KEY`,
  `UPLOAD_POST_WEBHOOK_SECRET`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `RESEND_API_KEY`, and for the optional
  realistic AI presenter `XAI_API_KEY`, `HIGGSFIELD_API_KEY` (`KEY_ID:KEY_SECRET`), `HIGGSFIELD_WEBHOOK_SECRET`.
  These are paid APIs billed by xAI and Higgsfield, separate from any website plan or consumer subscription,
  and a live look also needs `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` (the likeness check runs on a real model).
- Configuration: `APP_URL` (published URL), `APP_ALLOWED_ORIGINS` (custom domain), `SEED_DEMO`, `RUN_WORKER`,
  `PRESENTER_VIDEO_PRICE_OVERRIDES`, `PRESENTER_VIDEO_RESERVE_MARGIN`, `HIGGSFIELD_OUTPUT_HOSTS`, `XAI_OUTPUT_HOSTS`.
  Full list: README.md, "Environment variables".
- The public landing page (`/`) offers "Create your studio" only with `ALLOW_SIGNUP=true`. Unset, it offers
  "Sign in" and says new accounts are by invitation: decide before sending visitors to it.
- Files are stored in the database when `DATABASE_URL` is set (`STORAGE_DRIVER=db`); do not add another storage.
- FFmpeg comes from `[nix] packages`. Fonts are bundled in `assets/fonts`.
- Without keys every provider runs as a simulator; the sample workspaces always do.

## Webhooks
- Stripe: `/api/webhooks/stripe`. Upload-Post: `/api/webhooks/upload-post`. Both verify signatures on the raw body.
- Higgsfield (realistic presenter): `/api/webhooks/presenter-video?workspace=<workspace id>`. The app sends this
  address with each request (nothing to register); it verifies `HIGGSFIELD_WEBHOOK_SECRET` and polls without it.

## Health
- `GET /api/health` (liveness), `GET /api/health?deep=1` (database, storage, FFmpeg, worker).

## Known Replit specifics
- `next.config.ts` allows `**.replit.dev` dev origins and reads `REPLIT_DOMAINS` / `APP_ALLOWED_ORIGINS` for
  Server Actions; do not remove that.
- Test checkout and sign-in with "Open in a new tab", not inside the preview pane.
- Deployment steps for the owner: docs/DEPLOY-REPLIT.md.
