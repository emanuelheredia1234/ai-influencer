# Deploying on Replit

The code lives on GitHub (branch `claude/nice-pasteur-29obpy`, the repository's default branch, is the source of truth). Replit imports it, runs it in a
workspace for checks and publishes it as a **Reserved VM**. The repository already contains the
Replit files: `.replit` (Node 22, FFmpeg, port 3000 → 80, Reserved VM build and run commands,
Replit-managed migrations off), `.replitignore` and `replit.md` (instructions for Replit Agent).

Why a Reserved VM: the job worker runs inside the web process and renders with FFmpeg.
Autoscale pauses the CPU between requests and scales to zero, which stops both. Choose the
deployment type before the first publish: changing it later means unpublishing, which drops the
domain, the history and the production secrets.

Requirements: a Replit plan that can publish (Core is enough) and the repository on GitHub.

## 1. Import from GitHub

1. Signed in to Replit, open `https://replit.com/github.com/<owner>/<repo>` (public repository)
   and confirm, or use `https://replit.com/import` → GitHub → choose the repository (public or
   private). Import the branch `claude/nice-pasteur-29obpy` (the default branch). If Replit cannot see the repository: Account settings → **Git Providers** →
   disconnect and reconnect GitHub; for an organization repository approve the Replit OAuth app.
2. Do not create the project from a prompt: Replit's prompt template builds a different stack.
   The committed `.replit` is used as-is by an import.
3. In the Shell, check the environment: `node -v` (22.x), `ffmpeg -version`,
   `echo ${DATABASE_URL:+database-ok}`. If there is no database: Tools → Replit Cloud → Database
   (add the built-in PostgreSQL; nothing else). Never create a secret named `DATABASE_URL`: it
   replaces the managed connection.

Keeping Replit in sync: publishing deploys the **workspace files**, not GitHub. For every
release: Git pane → Pull (or `git pull --ff-only origin claude/nice-pasteur-29obpy`) → check `git status` is clean →
Publish. There is no automatic deploy on push.

## 2. Secrets

Development: Tools → Setup → **Secrets**. Production: **Publishing → Adjust settings →
Production app secrets**. After the first publish and after every change, open the production
list, check each key has the intended value, then publish again (a changed secret needs a
republish).

| Secret | Value |
|---|---|
| `APP_SECRET` | 32+ random characters; keep it stable (it signs sessions and encrypts stored keys) |
| `STRIPE_SECRET_KEY` | `sk_test_…` in development; the live key in production when you sell |
| `STRIPE_WEBHOOK_SECRET` | the `whsec_…` of the Stripe endpoint (step 5) |
| `UPLOAD_POST_API_KEY` | Upload-Post API key |
| `UPLOAD_POST_WEBHOOK_SECRET` | the `whsec_…` Upload-Post shows for the account webhook (step 6) |
| `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` | model provider (optional; the simulator runs without) |
| `RESEND_API_KEY` | with `EMAIL_PROVIDER=resend` and `EMAIL_FROM`, for delivery emails (optional) |

Configuration (non-secret): `APP_URL=https://<name>.replit.app` for the published app (or the
custom domain), `APP_ALLOWED_ORIGINS` for a custom domain, `SEED_DEMO=false` if the sample
workspaces are not wanted. Keep a private copy of the production values: unpublishing deletes
them.

## 3. Run in the workspace

Press **Run** (`PORT=3000 npm run dev`). Use "Open in a new tab" for sign-in and checkout tests.
The first start migrates the database and seeds the sample workspaces. Check
`/api/health?deep=1` in the preview: database reachable, FFmpeg found, worker running.

## 4. First publish (in the Replit UI)

1. Open `.replit` (show hidden files): exactly one `[[ports]]` block (3000 → 80) and
   `deploymentTarget = "vm"`. Delete any extra `[[ports]]` block Replit added.
2. Publish → choose the `.replit.app` name → Sharing: **Public** (webhooks must reach it).
3. Adjust settings → Deployment type **Reserved VM**, app type **Web server**, machine Shared
   0.5 vCPU / 2 GiB to start (Dedicated 1 vCPU / 4 GiB if renders are slow).
4. Build command `npm ci --include=dev && npm run build`; run command
   `PORT=3000 NODE_ENV=production npm run start`. Migrations run when the app first opens the
   database; Replit's own schema diff stays off (`replitManagedMigrations = false`).
5. Do not copy development data to production. Publish.
6. Set the production secrets and `APP_URL`, then publish again.

Publish from the UI the first time: a publish started elsewhere may default to Autoscale.

## 5. Stripe webhook

In the Stripe dashboard (test mode first) add an endpoint:

```
https://<name>.replit.app/api/webhooks/stripe
```

Subscribe it to the checkout, payment, charge, refund and dispute events the app handles
(`STRIPE_WEBHOOK_EVENTS` in `src/server/providers/payments/stripe.ts`). Copy the endpoint's
signing secret into Production app secrets as `STRIPE_WEBHOOK_SECRET`, then **publish again**
before accepting payments. Events are verified on the raw body, stored before they are
acknowledged and processed once, so Stripe's retries and a VM replaced by a republish are safe.

## 6. Upload-Post key and webhook

1. Put the Upload-Post API key in `UPLOAD_POST_API_KEY` (or enter it per workspace on
   Settings → Connections).
2. Register the account webhook, in the Upload-Post dashboard (`app.upload-post.com`,
   notifications) or with its API, pointing at:

   ```
   https://<name>.replit.app/api/webhooks/upload-post
   ```

   with the events `upload_completed`, `social_account_connected`,
   `social_account_disconnected`, `social_account_reauth_required` and, opted in,
   `post_analytics_updated`.
3. Copy the webhook secret (`whsec_…`) into `UPLOAD_POST_WEBHOOK_SECRET` and publish again.
   Without it the endpoint answers 503 and Upload-Post keeps retrying.
4. **TikTok needs a paid Upload-Post plan.** The free plan covers Instagram, YouTube and others,
   not TikTok (uploads are refused). Direct publishing is enabled per account only after its
   private access test passes (Publish → Accounts).

## 7. Check

Open `https://<name>.replit.app/api/health?deep=1`: database reachable (and whether row-level
security is enforced), storage, FFmpeg, worker running, where `APP_SECRET` comes from. Then make
one test purchase (Stripe test mode) and one render, and watch Publishing → Logs.

Custom domain (optional): Tools → Domains, then update `APP_URL`, `APP_ALLOWED_ORIGINS`, the
Stripe and Upload-Post webhook URLs, and publish again.
