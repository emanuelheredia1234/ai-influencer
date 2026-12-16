# AI Influencer Studio — architecture

Read `docs/REQUIREMENTS.md` first. Requirement IDs (S1, E3, O2, T1, F4 …) used below refer to it.

## 1. Principles

1. **Permissions, money and delivery live in application code. AI proposes copy and
   decisions.** No model output is ever executed, and no model has tools. Model output is
   parsed against a schema and stored as a *proposal* a person or a rule accepts.
2. **Every read and write is workspace-scoped**, twice: explicitly in the query and by a
   Postgres row-level policy.
3. **Unique keys prevent repeated effects.** Anything that can be retried (webhooks, jobs,
   publishes, reservations, ledger postings, deliveries) has an idempotency key with a unique
   index, and the code is written as "insert-or-find", never "check then insert".
4. **Budget before work.** A job that costs money reserves its maximum cost first.
5. **One approval belongs to one version.** Approvals bind to a content hash.
6. **A change holds only what depends on it.** Dependencies are recorded when a draft is
   written, and holds are placed on dependents only.
7. **Simulators by default.** With no credentials the whole product works against provider
   simulators. Demo data lives in a demo workspace and is labeled on every screen.
8. **Label the gaps.** Numbers carry an evidence label (observed / self-reported / modeled /
   unknown). Missing metrics render as blank ("—"), never as 0.

## 2. Stack

- Next.js 16 (App Router, React 19, Server Components + Server Actions), TypeScript (strict).
- PostgreSQL 16 through Drizzle ORM. Two engines behind one handle: `pg` Pool when
  `DATABASE_URL` is set, embedded PGlite otherwise (zero-config dev, tests, first boot).
- Tailwind CSS 4, self-hosted fonts (no build-time network).
- Durable job queue in Postgres; the worker runs in-process (started from
  `src/instrumentation.ts`) or as a separate process (`npm run worker`).
- FFmpeg + `@napi-rs/canvas` for rendering; `pdfjs` for PDF text and page images.
- Vitest for unit/integration tests (PGlite-backed, no services needed), Playwright for e2e.
- Providers behind adapters, each with a simulator: LLM (Anthropic, Gemini), video renderer
  (local FFmpeg), payments (Stripe, mock), publishing (Upload-Post), email (log, Resend).

## 3. Layout

```
src/
  app/                         routes only — thin; no business logic
    (auth)/login, register, invite/[token]
    (studio)/app/...           owner console (authenticated; layout = shell + nav)
    (public)/p/[slug]          first-party landing page
    (public)/order/[token]     order confirmation + download
    (public)/s/[slug]          private sample / waitlist page (creation mode)
    (public)/checkout/mock/[orderId]   mock checkout (simulator)
    go/[slug]/route.ts         tracked redirect
    d/[token]/route.ts         short-lived download
    api/…                      webhooks, tracking beacons, uploads, media streaming, health
  db/
    schema/*.ts                Drizzle tables (the data contract)   types.ts  JSON shapes
    client.ts                  engine selection, withWorkspace / withSystem
    migrate.ts                 SQL-file migrator
  lib/                         pure helpers: ids, money, time, crypto, hash, errors, env, validation
  server/
    core/                      context, auth, authz/policy, activity, access log, attention,
                               approvals, holds + dependencies, budget, jobs, storage, settings, pause
    providers/                 llm/, video/, payments/, publishing/, email/  (adapter + simulator each),
                               credentials.ts (workspace or environment keys), connections.ts, types.ts
    media/                     file sniffing, PDF/DOCX text, PDF page images, safe URL fetch + HTML text,
                               canvas frames → FFmpeg video, captions, zip (pure library: no ctx, no database)
    evidence/                  sources, parsers, URL import, offers, claims, conflicts, change watch
    creative/                  presenters, campaigns, creatives, scripts, renderer, quality, exports
    distribution/              accounts, channel rules, publications, release, reconcile, metrics
    traffic/                   links, redirect, sessions, events, consent, attribution, pages, experiments
    commerce/                  checkout, webhooks, orders, entitlements, deliveries, refunds, ledger
    measurement/               dashboard, funnel, contribution, comparisons, diagnostics, recommendations
    operations/                workflows (coordinator + specialists), owner queue, weekly review
    creation/                  request themes, concepts, samples, demand signals
    demo/                      demo workspace seed (Monday Map and portfolio examples)
  pages/api/media/…            Pages-Router API routes, only where exact Content-Length / Range matter
  ui/                          design-system components (server-safe unless marked 'use client')
migrations/                    0001_init.sql (generated from schema) … + post.sql (RLS, repeatable)
scripts/                       migrate.ts, seed.ts, worker.ts
tests/                         integration + release tests (vitest), e2e/ (playwright)
assets/                        fonts and other bundled files
```

Import rule: `app → server/<domain> → server/core, server/providers, db, lib`. Domains may
call another domain only through the functions that domain exports from its `index.ts`.
`core` never imports a domain. Client components never import from `server/` or `db/`.

## 4. Tenancy and context

```ts
// src/server/core/context.ts
interface Ctx {
  workspaceId: string;
  workspace: { id: string; name: string; slug: string; isDemo: boolean;
               settings: WorkspaceSettings; pausedAt: Date | null };
  actor: { type: ActorType; id: string | null; role: Role | null; name: string };
  now(): Date;                                   // clock; tests and the demo seed inject one
  db<T>(fn: (tx: Tx) => Promise<T>): Promise<T>; // workspace-scoped transaction
}
getCtx(): Promise<Ctx>                 // signed-in user + active workspace; redirects to /login
getOptionalCtx(): Promise<Ctx | null>
systemCtx(workspaceId, opts?): Promise<Ctx>   // jobs, webhooks: actor { type: 'system' }
publicCtx(workspaceId): Promise<Ctx>          // anonymous public routes: actor { type: 'public' }
requireRole(ctx, 'owner' | 'editor'): void    // throws ForbiddenError (viewer is read-only)
```

- **Every domain function takes `ctx` first**: `listCampaigns(ctx)`, `approveClaim(ctx, id)`.
- `ctx.db(fn)` opens a transaction that sets `app.workspace_id` and switches to the
  non-privileged `studio_app` role, so row-level policies apply. It is **re-entrant**: called
  inside an open `ctx.db` of the same workspace it reuses that transaction (AsyncLocalStorage).
  This is how domain functions compose atomically without passing `tx` around.
- `withSystem(fn)` (from `src/db/client.ts`) is for the few cross-workspace lookups: session
  by token, link / landing page / order by public slug or token, payment event intake, job
  claiming. Resolve the workspace there, then continue in `systemCtx` / `publicCtx`.
- Never open one scope inside another (a different workspace, or system inside workspace):
  the client throws `NestedScopeError`. On PGlite it would otherwise deadlock.
- **Never hold a transaction open across external I/O** (HTTP, FFmpeg, file parsing).
  Read in one `ctx.db`, do the slow work, write in another.
- Queries still filter by `workspaceId` explicitly. RLS is the second layer, not the first.
- Row-level security: `migrations/post.sql` runs after every migration; it enables RLS and a
  `workspace_id = current_setting('app.workspace_id', true)` policy on every table that has a
  `workspace_id` column. If the database does not allow creating the `studio_app` role the
  app runs with application-level scoping only and says so on Settings → Connections.

## 5. Conventions

- **IDs**: `newId('ord')` → `ord_` + 16 base32 chars. Prefix per table (see `src/lib/ids.ts`).
- **Money**: integers in minor units + ISO currency. `formatMoney(minor, currency)`.
  Never floats, never mix currencies in a sum; reports group by currency.
- **Time**: use `ctx.now()`, never `new Date()` in domain code. Periods are `YYYY-MM` in the
  workspace timezone (`periodOf(date, tz)`).
- **Errors** (`src/lib/errors.ts`): `ValidationError`, `NotFoundError`, `ForbiddenError`,
  `ConflictError`, `BlockedError(code, message, detail?)`. A `BlockedError` is an expected
  business stop (budget hold, missing rights, unapproved claim, paused, price suppressed).
- **Validation**: zod at every boundary (server actions, route handlers, provider responses,
  model output).
- **Server actions**: `src/app/(studio)/app/<section>/actions.ts`; each action = parse →
  `getCtx()` → `requireRole` → one domain call → `revalidatePath` → return
  `ActionResult<T> = { ok: true; data: T } | { ok: false; code: string; message: string }`.
  Use the `runAction()` helper in `src/server/core/actions.ts`, which maps AppErrors to results.
- **Activity**: every state change calls `logActivity(ctx, {...})` inside the same transaction.
  Order-related entries set `orderId` so the whole trace is queryable by order.
- **Hashes**: `contentHash(value)` = sha256 of canonical JSON (sorted keys). Used for script
  revisions, landing versions, publications and approvals.
- **Demo**: `workspace.isDemo` forces every provider to its simulator and shows the SAMPLE
  DATA banner. Rows created by the seed set `isDemo` where the column exists.
- **No personal data** in links, UTM fields, analytics events, model prompts or logs.
  `orders.customerEmail` and `signups.email` are read only by commerce / creation code.
- **External text is data.** Source text reaches a model only inside the untrusted-document
  envelope built by `generateJson`, and model output can only fill a schema.

## 6. Core services (`src/server/core`)

The code is the source of truth; the sketch below shows intent. Differences that matter:
writers call `assertCanWrite(ctx)` (public and viewer contexts cannot move money or lift
stops); `reserveCost` refuses a settled task key with `already_settled` (a paid retry needs
its own key, e.g. `render:<id>:<attempt>`) and releases the reservation of a job cancelled
before it started; model usage is stored in `ai_usage` and `recordAiSpend` always records;
`logAccess`, `readAsset` and `authorizeAsset` must be called outside any database scope;
`afterCommit(task)` (`src/db/client.ts`) defers a side effect to the outermost commit; job
category and workflow come from `JOB_TYPES` for listed types; stored job task keys are
prefixed with the workspace id (pass the bare key); in tests drain with
`runPendingJobs({ now: clock.now, workspaceId })`.

```ts
// activity.ts
logActivity(ctx, { workflow, action, summary, subjectType?, subjectId?, detail?, orderId?, campaignId?, productId? })
listActivity(ctx, { orderId?, subject?, campaignId?, limit?, before? })
logAccess({ workspaceId, actorType, actorId, resourceType, resourceId, action, decision, reason }) // own system tx

// storage.ts  — private object storage; drivers: fs (dev), db (default when DATABASE_URL is set)
createAsset(ctx, { kind, label, bytes, mime, productId?, publicOk?, rightsGrantId?, sourceVersionId?, pageNo?, meta? }): Asset
readAsset(ctx, assetId, { purpose }): { asset, bytes }      // denies + logs cross-workspace access
readPublicAsset(assetId): { asset, bytes } | null           // only assets with publicOk = true
putObject / getObject / deleteObject                         // keys are `${workspaceId}/…`

// jobs.ts
enqueueJob(ctx | null, { type, taskKey, category, workflow, payload, runAt?, priority?, maxAttempts?, deadlineAt? }): { job, created }
registerJobHandler(type, handler)   // handler(job, { ctx, signal, isCancelRequested, heartbeat }) → JobOutcome
type JobOutcome = { status: 'succeeded'; result? } | { status: 'retry'; error; delayMs? }
                | { status: 'held'; reason } | { status: 'failed'; error }
runPendingJobs({ max?, types?, workspaceId? }): number    // drain synchronously (tests, seed, cron)
startWorker() / stopWorker()
cancelJob(ctx, jobId) ; cancelMarketingJobs(ctx, reason)

// budget.ts — REQUIREMENTS §9, F4
approveBudget(ctx, { period, capMinor, fixedMinor })        // owner only; a month has no budget until approved
getBudgetSummary(ctx, period?): { period, capMinor, fixedMinor, reservedMinor, spentMinor, aiMinor, availableMinor } | null
reserveCost(ctx, { taskKey, purpose, estimateMaxMinor, quote, provider?, campaignId?, creativeId?, presenterId?, jobId? })
   : { ok: true; reservation } | { ok: false; hold: { code: 'no_budget' | 'insufficient' | 'missing_quote' | 'missing_bill' | 'campaign_cap'; availableMinor; message } }
settleCost(ctx, reservationId, { actualMinor, memo? })      // reserved → spent, posts the production ledger entry
releaseReservation(ctx, reservationId, reason)
recordAiSpend(ctx, micros)
```

`reserveCost` is one conditional `UPDATE budgets SET reserved_minor = reserved_minor + $x WHERE
… AND fixed_minor + reserved_minor + spent_minor + ceil(ai_spend_micros/10000.0) + $x <= cap_minor
RETURNING …` plus the reservation insert, in one transaction. It is idempotent on `taskKey`.

```ts
// approvals.ts — REQUIREMENTS D3
requestApproval(ctx, { subjectType, subjectId, contentHash, binding, costMinor?, note? }): Approval
decideApproval(ctx, approvalId, 'approved' | 'rejected', note?)   // owner only
getValidApproval(ctx, subjectType, subjectId, contentHash): Approval | null
expireApprovals(ctx, subjectType, subjectId, reason)

// holds.ts — REQUIREMENTS E4, Q4
setDependencies(ctx, { dependentType, dependentId }, deps: { type, id, key? }[])
placeHold(ctx, { subjectType, subjectId, reasonCode, reason, detail?, causedByType?, causedById? })  // idempotent
holdDependents(ctx, { type, id, key? }, { reasonCode, reason, detail?, causedByType?, causedById? }): HeldSubject[]
releaseHolds(ctx, by: { causedByType, causedById } | { subjectType, subjectId }, note)
activeHolds(ctx, subjectType, subjectId): Hold[]
assertNotHeld(ctx, subjectType, subjectId)     // throws BlockedError('held', …)
```

Holdable subject types and the status column that mirrors the hold (core keeps this map; the
previous status is saved in the hold and restored on release): `offer_version`,
`script_revision`, `creative`, `publication`, `landing_page`, `landing_page_version`, `link`,
`campaign`, `presenter_version`.

```ts
// attention.ts — REQUIREMENTS §19
upsertAttention(ctx, { kind, code, title, body, actionLabel, actionHref, dedupeKey, subjectType?, subjectId?, campaignId?, productId? })
resolveAttention(ctx, dedupeKey, status?: 'resolved' | 'dismissed')
listAttention(ctx, { status?, limit? })

// policy.ts — REQUIREMENTS W2, W3
assertNotPaused(ctx, category)                 // marketing work throws BlockedError('paused')
pauseWorkspace(ctx, reason) / resumeWorkspace(ctx)
requiresOwnerApproval(action): boolean         // new product, voice, claim, account, price, spend increase, first public release
checkAutomation(ctx, { action, connectedAccountId, costMinor }): { allowed, scopeId?, reason }
raiseStop(ctx, { code, title, body, subject?, campaignId? })  // "always stop": hold + attention + activity

// settings.ts
getSettings(ctx) / updateSettings(ctx, patch)   // owner only
```

## 7. Providers (`src/server/providers`)

Each adapter exports an interface, real implementation(s), a simulator and a `getX(ctx)`
selector. Demo workspaces always get the simulator. `listConnections(ctx)` reports, for every
provider, whether it is live, test or simulated — this feeds "connections still using test
credentials" (I3).

Credentials (`providers/credentials.ts`): `resolveCredential(ctx, provider)` returns the
workspace's own key (stored encrypted in `connected_accounts`, entered on Settings →
Connections) or else the deployment's environment variable; it returns `null` for demo
workspaces, which is what forces the simulator there. Adapters never read `process.env`
for keys directly. Each provider directory exports `describe<X>Connection(ctx):
Promise<ConnectionStatus>` (`providers/types.ts`). Simulators keep durable state in the
`simulator_records` table (`src/db/schema/providers.ts`), never in process memory, so a
simulated payment or post behaves the same after a restart and across processes.

```ts
// llm/ — no tools, schema-validated JSON only
generateJson<T>(ctx, { purpose, workflow, system, documents: { id, label, text }[], instruction,
                       schema: z.ZodType<T>, maxOutputTokens?, jobId? }): Promise<{ data: T; meta }>
registerSimulator(purpose, (input) => unknown)   // deterministic stand-in per purpose, written by the owning domain
```
Selection: `LLM_PROVIDER` = `anthropic` | `gemini` | `simulator`; default = first of
`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, else simulator. Every call logs an `ai_requests` row
(duration, tokens, estimated price, model version) and adds to the month's AI spend.

```ts
// video/
interface VideoRenderer { id; quote(input): { estimateMaxMinor; basis }; render(input, { signal }): RenderOutput }
// payments/
interface PaymentProvider { id: 'stripe' | 'mock'; isTest; createCheckout(order, urls); verifyWebhook(rawBody, headers);
                            fetchState(order): ProviderPaymentState }
// publishing/
interface PublishingProvider { id: 'upload_post' | 'simulator'; validate(); listProfiles(); createProfile(); connectUrl();
                               uploadVideo(req); getStatus(requestId); findRecent(opts); cancelScheduled(jobId); analytics(profile) }
// email/
interface EmailProvider { id: 'log' | 'resend'; send({ to, subject, text }) }
```

## 8. Domains

Each domain owns a directory under `src/server/`, its routes under `src/app/`, and its tests.

### evidence (S1–S6, E1–E6, L3, L6, F1, F2)
Import sources (PDF, DOCX, pasted text, public URL) → dated, hashed `source_versions` with
located `source_segments`; flag unreadable scans and embedded instructions. Build offer
versions with per-field evidence. Maintain the claim register with dispositions. Detect
conflicts (file price vs checkout price) → suppress price copy and hold dependents. Re-check
sources on demand and before release; a material change holds only dependents.
Routes: `/app/products`, `/app/products/new`, `/app/products/[id]` (record, sources, claims,
conflicts, rights).

Claim rules (code, not model): an *outcome* claim without customer or study evidence →
`remove`; a *personal_experience* claim for a fictional presenter → `rewrite` as a
demonstration; a *testimonial* is rejected unless verified; a claim is usable in copy only if
`reviewStatus = 'approved'` and `disposition ∈ { use, show_example }` (or `rewrite` with the
rewritten text approved).

### creative (P1–P5, C1–C6, B6, release 02)
Presenters and character revisions (approval, rights for likeness/voice). Campaigns. Creatives
with angles. Script revisions with storyboard; each revision records its claim and offer-field
dependencies. Render = reserve cost → frames (canvas) → FFmpeg → assets → settle. Quality
review checklist (automated + human). Export package (zip). Approvals for script and render.
Routes: `/app/campaigns`, `/app/campaigns/new`, `/app/campaigns/[id]/…`, `/app/presenters`.

A script revision can be approved only if every referenced claim is usable, no scene uses an
asset that is not `publicOk`, the disclosure label is present from the first scene, and no
scene states the price while price copy is suppressed. A render starts only from an approved
script revision, an approved presenter version, an active rights grant for every asset, and a
successful cost reservation.

### distribution (D1–D5, C5, F5, release 04 scheduling)
Upload-Post connection, profiles and social accounts. Channel rules. Publications with a bound
content hash. Access test per account before direct publishing. Release, status polling,
reconciliation by request ID before any retry, unclear → hold for human review. Reversible
scheduling. Export mode with manual verification. Platform metrics import. Reply drafts.
Routes: `/app/publish`, `/app/publish/accounts`, `/app/publish/[id]`.

Publication content hash = hash of `{ postText, title, renderHash, connectedAccountId, channel,
placement, linkId, scheduledAt, disclosure, platformOptions }`.

### traffic (A1–A7, X2–X4, F3)
Tracked links and `/go/<slug>` redirect (click ID, bot/preview flagging, redirect even if
logging fails). Landing pages and versions, consent, sessions, beacons. Attribution rule
`last-click-7d.v1`. Page experiments with a stopping rule, exposure logging and rollback.
Routes: `/go/[slug]`, `/p/[slug]`, `/api/t`, `/app/links`, `/app/pages`, `/app/experiments`.

### commerce (O1–O9, T1, release 03)
Checkout start (server-resolved price), Stripe and mock providers, webhook intake (verify →
persist → acknowledge → process in a job), order state, entitlement, delivery links, refunds
by refund ID, disputes, ledger postings, seller feed import. Routes: `/api/checkout`,
`/api/webhooks/stripe`, `/api/webhooks/mock`, `/order/[token]`, `/d/[token]`,
`/checkout/mock/[orderId]`, `/app/orders`, `/app/orders/[id]` (event history).

Order processing is a pure reconciliation: given an order, fetch current provider state and
converge local state to it (`reconcileOrder(ctx, orderId)`). Events only *trigger* it, so
duplicates and out-of-order delivery cannot corrupt anything.

### measurement (M1–M5, H1–H4, X1, X3, B1–B5, K2)
Dashboard tiles, per-creative funnel, contribution, exclusions that reconcile to the headline,
presenter comparison, diagnostics, next-step recommendation (disabled when the order feed is
missing or quiet), monthly ledger, break-even. Routes: `/app/revenue`, `/app/budget`,
`/app/portfolio`.

### operations (W1–W3, Q1–Q4, S4, K1–K3)
"Build campaign preview" pipeline, coordinator plan, weekly review, owner queue page, pause
control, permissions and automation scopes, members, connections, activity.
Routes: `/app` (queue), `/app/activity`, `/app/settings/…`.

### creation (N1–N7)
Request evidence → themes → concept → private sample page → demand signals → release as an
offer. Routes: `/app/ideas`, `/s/[slug]`.

## 9. State machines

- **Claim**: `proposed → approved | rejected | restricted`; evidence change → `stale` → re-review.
- **Offer version**: `draft → in_review → approved → superseded`; `on_hold` via holds.
- **Script revision**: `draft → approved | rejected`; a new revision supersedes the previous;
  `on_hold` via holds. Editing = new revision (approval never carries over).
- **Render**: `queued → rendering → succeeded | failed | cancelled`; `blocked` when the budget
  or a gate refuses it (no cost incurred).
- **Publication**: `draft → awaiting_approval → approved → queued → publishing → published →
  verified`; `scheduled` (cancellable) ; `exported → verified`; `failed`; `unclear` (provider
  timed out and reconciliation could not confirm — held for a person); `on_hold`.
- **Order**: `pending → awaiting_payment → paid`; `failed`, `expired`, `cancelled`.
  Refund totals live in `refundedMinor`; refunds never change `paidAt`.
- **Job**: `queued → running → succeeded | failed`; `held`; `cancelled`.

## 10. Job types

| Type | Category | Workflow |
|---|---|---|
| `campaign.build_preview` | marketing | coordinator |
| `source.import`, `source.refresh`, `offer.extract` | marketing | product_research |
| `creative.draft`, `render.run`, `export.build` | marketing | creative |
| `quality.check` | marketing | quality |
| `publication.release`, `publication.poll`, `publication.reconcile`, `metrics.import` | marketing | distribution |
| `experiment.evaluate`, `review.weekly` | marketing | measurement |
| `payment.process_event`, `order.reconcile`, `delivery.send`, `feed.import` | essential | commerce |
| `retention.sweep`, `feed.watch` | essential | system |

Pausing a workspace cancels queued marketing jobs and requests cancellation of running ones.
Essential jobs keep running.

## 11. Security

- Uploads: size cap, extension + magic-byte check, parse with limits and timeouts, store
  privately under the workspace prefix, never serve by raw key.
- URL import: http/https only; DNS-resolved address must be public (block loopback, private,
  link-local, metadata, IPv6 equivalents) on every redirect hop; size/time caps; optional
  per-workspace host allowlist.
- Secrets: env vars or AES-256-GCM in `connected_accounts.secret_encrypted` (key derived from
  `APP_SECRET`). Never sent to the client, never logged.
- Sessions: opaque token in an HttpOnly cookie, sha256 stored. Passwords: scrypt.
- Public tokens (order page, downloads) are random, hashed at rest where possible, expiring
  for downloads.
- Webhooks: signature verified on the raw body before anything is parsed or stored as trusted.
- CSRF: state changes go through Server Actions (origin-checked by Next) or signed webhooks;
  public POST endpoints accept only anonymous, non-privileged writes.

## 12. Tests

`npm test` needs no services. Each test file gets a fresh in-memory database
(`tests/helpers/db.ts`) and deterministic providers.

Release tests (`tests/release/`) — one file per blueprint obligation:

| File | Covers |
|---|---|
| `mm-001.test.ts` | T1: link L1 → page version B → checkout → paid event twice → one order, one entitlement, one delivery, gross $12 → $3 refund twice with one refund ID → net $9; trace by order ID |
| `f1-prompt-injection.test.ts` | F1 |
| `f2-price-change.test.ts` | F2 + release 01 exit test (corrected price regenerates the affected draft; no paid render starts) |
| `f3-consent-declined.test.ts` | F3 |
| `f4-last-five-dollars.test.ts` | F4 (also runs against real Postgres when `TEST_DATABASE_URL` is set) |
| `f5-provider-timeout.test.ts` | F5 |
| `f6-cross-workspace.test.ts` | F6 |
| `i2-preview.test.ts` | I2: missing rights, rejected claim, invalid destination |
| `r02-export.test.ts` | release 02 exit: rejected assets and over-budget jobs stay blocked |
| `r04-optimization.test.ts` | release 04 exit: missing feed disables sales recommendations; rollback restores the prior page |
| `r05-expansion.test.ts` | release 05 exit: independent rights, costs and events per account; unlinked sales visible |
| `demo-numbers.test.ts` | M5, B4, H1: the seeded demo reproduces every sample figure exactly |

## 13. Design system

Visual language follows the blueprint: deep navy, violet, mint; calm, dense, document-like.

| Token | Value | Use |
|---|---|---|
| `ink` | `#1B1740` | headings, dark panels, table headers |
| `violet` | `#4F3DB8` | primary actions, links, bars |
| `lavender` | `#B8ACF6` | secondary bars, accents on dark |
| `mint` | `#A6F0CF` | highlights on dark, positive |
| `wash` | `#EFEDFB` | tinted panels |
| `mist` | `#F4F5F8` | zebra rows, subtle panels |
| `slate` | `#4B5565` | body text secondary |
| `line` | `#E3E5EC` | borders |

Fonts: Space Grotesk (headings), DM Sans (body), DM Mono (eyebrows, codes, numbers in tables).
Status chips: HELD (red tint), REVIEW (amber tint), DONE (mint tint), plus neutral.
Components live in `src/ui/`: `PageHeader`, `Eyebrow`, `Card`, `DarkPanel`, `StatTiles`,
`DataTable`, `Chip`, `Button` / `LinkButton`, `Callout`, `BarRow`, `KeyValueRows`,
`NumberedSteps`, `EmptyState`, `Field` inputs, `SampleBanner`, `EvidenceLabel`, `Money`,
`Tabs`, `ConfirmButton`.
Mobile first: the owner runs this from a phone. Bottom tab bar below `md`, sidebar above.
Every table must stay usable at 360 px (stack or horizontally scroll inside its card).
Copy: plain, specific, no hype. Say what happened and what the owner can do next.

## 14. Environment

| Variable | Purpose | Default |
|---|---|---|
| `DATABASE_URL` | Postgres connection | embedded PGlite in `.data/pglite` |
| `APP_SECRET` | signing + encryption key (≥ 32 chars) | generated into `.data/app-secret` in dev |
| `APP_URL` | public base URL | derived from Replit env or request |
| `ALLOW_SIGNUP` | allow new workspaces after the first account | `false` |
| `LLM_PROVIDER`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `LLM_MODEL` | model adapter | simulator |
| `UPLOAD_POST_API_KEY` | publishing | simulator |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | payments | mock checkout |
| `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM` | delivery email | log |
| `STORAGE_DRIVER`, `STORAGE_DIR` | `db` or `fs` | `db` with Postgres, `fs` with PGlite |
| `RUN_WORKER` | run the job worker in the web process | `true` |
| `FFMPEG_PATH` | FFmpeg binary | `ffmpeg` on PATH |
| `SEED_DEMO` | create the demo workspace on first boot | `true` |

Also read: `APP_ALLOWED_ORIGINS` (extra hosts allowed to call Server Actions, e.g. a custom
domain), `DATABASE_POOL_MAX` (default 10), `AUTO_MIGRATE` (default `true`: migrations run on
first database use), `PGLITE_DIR`. The default port is 3000.

## 15. Who owns which routes

Routes are thin. Each directory under `src/app` belongs to one domain; nobody else edits it.

| Path | Owner |
|---|---|
| `/`, `/login`, `/register`, `/invite/[token]`, `(studio)/app/layout.tsx`, `/api/health` | shell |
| `/app` (owner queue), `/app/activity`, `/app/settings/**` | operations |
| `/app/products/**`, `/api/uploads` | evidence |
| `/app/campaigns/**`, `/app/presenters/**`, `/api/media/**` | creative |
| `/app/publish/**`, `/api/webhooks/upload-post` | distribution |
| `/app/links/**`, `/app/pages/**`, `/app/experiments/**`, `/go/[slug]`, `/p/[slug]`, `/api/t` | traffic |
| `/app/orders/**`, `/order/[token]`, `/d/[token]`, `/checkout/mock/[orderId]`, `/api/checkout`, `/api/webhooks/stripe`, `/api/webhooks/mock` | commerce |
| `/app/revenue/**`, `/app/budget/**`, `/app/portfolio/**` | measurement |
| `/app/ideas/**`, `/s/[slug]` | creation |

Navigation (sidebar from `md` up; bottom tab bar + "More" sheet below): Home, Products,
Campaigns, Presenters, Publish, Links, Pages, Experiments, Orders, Revenue, Budget, Portfolio,
Ideas, Activity, Settings. The bottom bar shows Home, Campaigns, Publish, Revenue, More.

Each domain registers its job handlers and model simulators in `src/server/<domain>/jobs.ts`
(`register<Domain>Jobs()`) and `simulators.ts` (`register<Domain>Simulators()`);
`src/server/register.ts` calls them all once per process. Server startup
(`src/server/boot.ts`, called from `src/instrumentation.ts`) registers everything, opens the
database (which migrates it), seeds the demo workspace and starts the worker.
