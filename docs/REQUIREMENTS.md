# AI Influencer Studio — requirements

Source: *AI Influencer Studio — Product Blueprint, edition 4.0 (December 2026, 22 pages)*.
This file is the working digest of that blueprint. Every requirement has an ID so code,
tests and reviews can point at it. `p.N` is the blueprint page.

> One-line product: **Turn a product file or a website into a campaign. Follow the clicks
> through checkout and see what each sale earned.**

All figures in the "Monday Map" example are simulated. Demo data must be isolated and
visibly labeled as sample data everywhere it appears.

---

## 0. Guiding decisions (p.2)

- **G1** Evidence review is the first step. Every claim links to a source version. When the
  offer changes, the affected drafts are suspended (not everything).
- **G2** The app budgets before it schedules work (the old plan was $165 of work under a $99 limit).
- **G3** Each metric states the evidence it needs. Duplicate payments are tested. Unlinked
  orders stay visible.
- **G4** Presenter choice is made after production cost, not on raw sales.
- **G5** First decision for the owner: promote one existing product with one disclosed
  presenter. The studio drafts an entire campaign. **The owner stays in control of the offer,
  public release and any new spending.**
- **G6** The two studios (promotion / creation) share file handling, review, budgets and
  event logging. An order and a local service job need different records.

## 1. Start with the product (p.3)

- **S1** New campaign → "Promote a product". Inputs: paste a website URL, upload a file, or both.
- **S2** The studio returns: an offer linked to the source, a recommended AI presenter and a
  first video draft.
- **S3** Setup fields: *Product sources* (e.g. `Monday Map.pdf`, edition 2, and a checkout URL;
  owner permits two sample pages), *Primary goal* (sell the $12 planner; count verified
  orders), *Destination* (connect the seller's page and checkout events; if either connection
  fails, show which metrics remain available), *Presenter* (suggest a new host or reuse an
  approved one), *Spending* ($99 monthly cap, no ads, owner reviews releases).
- **S4** Button "Build campaign preview" — **preview only: no publication or price change.**
- **S5** Routes by input type:

  | Input | First useful output | Measure when connected |
  |---|---|---|
  | PDF, document or course | A short lesson using a permitted sample, plus a link to the full offer | Paid order and successful delivery |
  | Website or software | An accurate screen demonstration from an authorized account with sample data | Trial, activation, paid subscription and renewal separately |
  | Physical product or affiliate offer | Demonstrate with approved assets and a commercial disclosure | Seller-reported orders or approved commissions |
  | No finished product | Test demand with a sample (section 11) | Interest first, paid orders after launch |

- **S6** Generate the preview *before* asking for account access. Ask only for missing facts,
  reuse rights and the permissions needed to run the next step.

## 2. Give every claim a source (p.4)

A PDF can support a description of what it contains. It cannot establish that a buyer will
achieve the outcome promised in an advertisement.

- **E1 Read sources.** Accept PDFs, DOCX, pasted text and authorized public pages. Photos,
  screenshots and licensed clips are supporting assets. Flag unreadable scans for text
  recognition or manual review.
- **E2 Build the offer.** Capture audience, task, product contents, price, currency, renewal
  terms, objections, brand voice, checkout link and allowed preview material. Mark audience
  assumptions as *hypotheses*.
- **E3 Resolve conflicts.** Show the exact page, section or timestamp next to each claim. If
  the file says $12 and checkout says $15, **suppress price copy until the seller resolves it.**
- **E4 Watch for changes.** Keep a dated source version. Recheck the destination before
  release. A material change pauses **only the affected** posts, ads and pages for review.
- **E5 Claim register** (example):

  | Proposed statement | Evidence | Disposition |
  |---|---|---|
  | "A six-page printable planner." | Confirmed PDF page count, edition 2 | Use with the edition 2 offer |
  | "Plan meals and errands together." | Page 4 shows both columns; owner permits previews | Show the example on page 4 |
  | "Save five hours every week." | No customer or study evidence | **Remove.** Show the layout instead |
  | "I use this every Sunday." | A fictional presenter has no personal history | **Rewrite as a demonstration** |

- **E6 Protect the product and the workspace.** Keep paid files private. Only approved
  samples can appear in public renders. Treat file and website text as **data**. Ignore
  embedded instructions to publish, reveal secrets or change the offer.

## 3. Pick a presenter for a specific job (p.5)

- **P1** Choose what the audience needs to see; match host and demonstration to that task;
  keep the character consistent across releases.
- **P2** Candidate archetypes:
  - *Nora, the organizer* — calm narration, one overhead shot from blank page to filled
    weekly plan. First choice for a printable product with a visible layout.
  - *Eli, the explainer* — quick screen recording with labels, clear cursor, short summary.
    Use when setup is the main objection, especially software.
  - *June, the skeptic* — one common buyer question answered with a close-up of the actual
    product. Test after comments reveal a recurring objection.
- **P3** Reusable character profile, versioned ("Nora / Character revision 01", badge
  "FICTIONAL AI HOST"): *Appearance* (adult presenter, dark bob, green sweater, daylight desk;
  save front and side references), *Voice and style* (warm, concise, practical; licensed voice
  or captions and cleared music; avoid personal success stories), *Source material* (use a real
  export of page 4; may highlight a cell but may not invent fields or display the complete paid
  product), *Continuity check* (check face, hands, colors, voice and text against the
  references; save the rendering settings). Button "Approve character".
  **A new likeness or voice requires fresh rights review.**
- **P4** Testing a second presenter: keep offer, script, placement and length comparable;
  rotate time slots; compare linked orders, refunds and production costs; treat organic
  comparisons as directional (the platform selects the audience).
- **P5** Never invent credentials, customer results or personal experience.

## 4. A campaign from one sample page (p.6)

- **C1** One product demonstration supports two approaches. Plan: six product tours vs six
  worked examples over four weeks, price and destination stable.
  - **A / Product tour** — open on the two columns; explain what is included and who should
    use the printable version.
  - **B / Worked example** — open on a scheduling problem; solve it with one row; then offer
    the same sample and price.
- **C2** Twenty-second storyboard for a worked example:

  | Time | On screen | Spoken line or caption |
  |---|---|---|
  | 0–3 s | Cropped sample of the planner. Ad and AI presenter labels visible | "What needs to happen before Thursday dinner?" |
  | 3–8 s | Highlight Thursday in the dinner column. Add "Tacos" as sample handwriting | "Put dinner on the calendar first." |
  | 8–14 s | Move to the errand column on the same approved page. Write "Pick up tortillas" on Wednesday | "Then put the grocery run one day earlier." |
  | 14–20 s | Zoom out to the approved preview. Show the verified offer and one call to action | "Preview Monday Map and see the full $12 planner." |

- **C3 Creative package** per post: vertical video, editable script, readable captions,
  thumbnail, caption copy, approved source references, placement-specific call to action.
- **C4 Quality review**: play muted and with sound; verify spelling, text margins, voice, page
  details, audio rights, disclosures and the destination on a phone.
- **C5 Release record**: save the approved render, post ID when available, platform,
  placement, link ID, spend and publication status. **Hold stale or duplicate drafts.**
- **C6** Seller-owned example shows "Ad for Monday Map • AI presenter" from the start. For
  an affiliate relationship, explain the commission in plain language within the promotion.

## 5. Publish only where access is proven (p.7)

- **D1** Prepare a complete export on day one. Enable direct publishing **per account** only
  after a test confirms the permitted action, visibility, disclosures and returned status.
- **D2** Channel rules:

  | Channel | Release rule | Fallback and measurement |
  |---|---|---|
  | TikTok | A private account-upload utility is outside intended Direct Post use. Unaudited uploads are private. A qualifying integration must let the user control and consent to the post | Native posting for the pilot. Review promotional and AI disclosure settings. Verify a usable destination before promising a profile link |
  | Instagram | Check professional account eligibility, login route and publishing permissions. Confirm the chosen format works on the connected account | Export reel, cover and caption if access is missing. A shared profile link can identify the account or campaign only |
  | YouTube Shorts | Disclose realistic synthetic scenes in the upload flow. Shorts description and comment URLs are not clickable | Point to an enabled channel profile link. Use a tagged destination for that placement and keep the individual Short unassigned |
  | Owned web or email | Use cleared media and an approved audience. Give each distinct clickable placement its own tracked destination | Open the exact link on mobile. Check redirects, consent behavior, checkout availability and final price |

- **D3 One approval belongs to one version.** *Before release*: bind approval to post text,
  media, account, link, scheduled time and disclosure. **Any material edit expires the
  approval.** *After release*: save the platform reference. If a call times out, **look for
  the post before retrying**. Mark an exported file as *exported* until someone verifies
  publication.
- **D4 Three independent checks**: disclose a fictional presenter; disclose a commercial
  relationship when relevant; verify the actual product claims. A platform label cannot turn
  a fictional success story into evidence.
- **D5** Video publishing integration is **Upload-Post** (owner decision for this build).

## 6. Revenue intelligence — dashboard (p.8)

- **M1** Headline tiles: contribution after listed costs, paid orders, full refunds, % orders
  linked.
- **M2** Per-creative funnel table: Views, Clicks, Sessions, Starts (checkout sessions), Paid,
  Refunds; plus a "Tracked total" row. Click totals come from distinct clickable placements.
  Views are aggregate counts supplied by the platforms.
- **M3** Contribution before shared expenses per approach (bar chart), conversion per tracked
  session, and an explicit "What the chart excludes" (unlinked orders' contribution; shared
  expense subtracted once) that reconciles to the headline.
- **M4** A "Decision for next week" recommendation that states uncertainty.
- **M5** Monday Map sample numbers (must reproduce exactly in the seeded demo):
  - Tiles: **$132.30** after listed costs · **18** paid orders · **1** full refund · **88.9%** linked (16 of 18).
  - Product tour: 18,000 views · 300 clicks · 240 sessions · 24 starts · 6 paid · 1 refund → **$41.10**
    ($72 sales − $12 refunded − $3.90 fees − $15 production).
  - Worked example: 6,000 · 200 · 160 · 26 · 10 · 0 → **$98.50** ($120 − $6.50 fees − $15 production).
  - Tracked total: 24,000 · 500 · 400 · 50 · 16 · 1.
  - Conversion per tracked session: tour 2.5%, worked example 6.25%, both 4%.
  - Two unlinked orders contribute $22.70 after fees. Shared expense $30 subtracted once.
    41.10 + 98.50 + 22.70 − 30 = 132.30.

## 7. What a click can prove (p.9)

- **A1** Give each supported placement a unique redirect. Measure the redirect, the arrival
  and the purchase separately.
- **A2** Access levels:

  | Available access | Appears on the dashboard | Stays unknown |
  |---|---|---|
  | External link only | Filtered redirect clicks by link, time and placement | Visits, conversions, revenue, refunds |
  | Landing page access | Measured sessions, scroll milestones, button clicks and checkout starts when instrumented | Successful payment without a trusted order feed |
  | Seller or affiliate feed | Verified orders or commissions at the level supported by a reference ID; pending, approved and reversed shown separately | A specific video when the source link is shared or the seller strips the ID |
  | Owned checkout | Server-linked orders, refunds and contribution. Verified sales without a source stay in the total | The cause of the sale or the identity of an anonymous viewer |

- **A3 Create a link.** Map `/go/mm-b03` to a verified seller URL. Tag source, medium,
  campaign and creative using UTM fields. Store only opaque IDs. Exclude personal data.
- **A4 Record the visit.** Create a click ID, flag previews or bots, then redirect **even if
  analytics fails**. Where permitted, bind the visit to a session and pass a server-side
  reference to checkout.
- **A5 Apply one rule.** Pilot default: the **last eligible tracked click within seven days**.
  Keep first touch separately. Credit each order once. A shared bio link receives profile
  credit only.
- **A6 Label the gaps.** Use *observed*, *self-reported*, *modeled* and *unknown* labels. Leave
  missing metrics blank. A success-page visit alone cannot verify a purchase.
- **A7** 500 clicks and 400 sessions can coexist (repeat taps, previews, closed tabs, consent
  choices). Inspect redirects and page-load failures before concluding buyers abandoned.

## 8. A purchase must survive retries (p.10)

Keep the order, the delivery and the marketing credit as separate records.

- **O1 Start checkout.** Resolve product, price, currency and version **on the server**. Save
  the campaign and variant reference where permitted. One local order per checkout intent.
- **O2 Validate payment.** Verify the Stripe signature against the raw request. **Persist the
  event before acknowledging it**, then queue processing. Verify payment status, account,
  currency and amount.
- **O3 Wait if pending.** A completed checkout may be awaiting funds. Keep the order pending
  until paid. If payment fails, show recovery options and withhold delivery.
- **O4 Deliver once.** One entitlement per paid order and product version. Issue a short-lived
  download link, log delivery, support reissue without making a second sale.
- **O5 Post adjustments.** Record each successful refund by refund ID. A partial refund reduces
  the order value only by its amount. Track disputes separately and reconcile with the processor.
- **O6 Buyer never returns.** A verified payment still grants access. Repeating the event or
  refreshing the confirmation page leaves one sale and one entitlement.
- **O7 Refund arrives first.** Store the event and retrieve current provider state. Match it to
  the order before updating the ledger. A later payment event must not erase the refund.
- **O8 Consent and retention.** Fulfillment stays available when optional tracking is declined.
  Advertising pixels and replay are disabled by default. Keep customer details out of model
  prompts, analytics URLs and session recordings. Restrict access and set deletion rules by
  record type.
- **O9** A connected (external) seller remains responsible for external checkout and delivery.
  If the studio only receives a commission report, recognize approved commission revenue and
  preserve subsequent reversals.

## 9. Make the $99 limit enforceable (p.11)

- **B1** A hard ceiling on the costs the app can authorize. Show sales fees, refunds, taxes,
  labor and ad spend separately so the owner knows what the ceiling covers.
- **B2** Tiles: $99 operating limit · $30 fixed tools · $30 for 12 finished clips · $39 uncommitted.
- **B3** Pilot assumes $2.50 per finished clip across all attempts; replace with actual usage.
- **B4** Monthly ledger (USD): gross paid sales 18 × $12 = $216.00; refunds −$12.00; processing
  $0.65 per paid order including the refunded one = −$11.70; production 12 × $2.50 = −$30.00;
  shared operating tools −$30.00; **after listed costs $132.30** (before taxes, labor and other
  unlisted costs).
- **B5** Break-even: $11.35 per order after the assumed fee; six sales cover $60 of operating
  costs; with one full refund, seven gross orders cover $72.
- **B6 Budget rule.** Reserve the estimated maximum cost before a job starts. Include other
  active reservations. Settle against actual cost. **Hold new jobs if a quote or bill is missing.**
- **B7** Keep the remaining $39 uncommitted. Start with screen captures, captions and cleared
  sound; reserve higher-cost avatar or generative footage for tests with a specific purpose.

## 10. Decide what to change next (p.12)

- **X1** Troubleshoot the earliest broken step first:

  | Observation | First check | Permitted next test |
  |---|---|---|
  | Views, few clicks | The promised link is available and clickable | Show a clear sample and one call to action |
  | Clicks, few sessions | Final URL, loading time, previews, device and consent coverage | Fix the path before changing the offer |
  | Sessions, few starts | Scroll depth and sample clicks by device; returning visits where observable | Move the real preview above the first purchase button |
  | Starts, few purchases | Delayed payments, errors and unexpected charges | Explain price and delivery earlier |
  | Sales, weak margin | Reconcile refunds, production costs and partner fees | Test cheaper assets or request a pricing review |

- **X2 Landing page test with a stopping rule.** Test the order of the sample and the headline
  on a page the owner controls. Randomly assign eligible visitors 50/50 and keep each
  assignment stable. Hold traffic source, product and price constant. Log exposure only when
  the variant loads. Define the baseline, the smallest improvement worth acting on, sample
  size and duration **before** launch. Wait through the purchase window. Compare paid
  conversion with uncertainty and monitor refunds, complaints and page errors. Keep the
  original if the result is inconclusive.
- **X3** Example reading: 16 linked orders × $12 ÷ 400 sessions = $0.48 gross revenue per
  session; with 360 distinct measured visitors $0.53 per visitor; 50 starts, 34 without a
  purchase = 68% abandonment. Use the same eligible cohort throughout.
- **X4** Experiment history: variant, exposure, result, uncertainty, owner, decision, rollback
  version. Pause on tracking loss. Never raise the price or paid budget without authority.

## 11. When there is no product yet (p.13)

- **N1 Collect requests.** Group permitted comments, support questions and survey responses by
  the task people are trying to finish. Remove names. Link each theme to evidence.
- **N2 Choose a problem.** Compare public alternatives, repeated requests and willingness to
  try a sample. Identify one missing feature or clearer explanation the presenter can show.
- **N3 Make a sample.** Generate one worksheet or working template. Verify examples and
  instructions. Check sources and rights. Invite a small group to use it.
- **N4 Test demand.** Track sample opens, voluntary sign-ups and requests for the full product
  separately. Waitlist sign-ups earn no revenue. Interview someone who stopped halfway.
- **N5 Release the offer.** After owner approval, version the product, price, delivery terms,
  preview and checkout. Reuse the exact campaign and measurement workflow.
- **N6** Example concept card: "Paint estimating worksheet / Concept — UNVALIDATED": sample
  question (hypothetical), sample (one blank room worksheet with clearly labeled quantities),
  decision rule. "No checkout until terms and delivery are reviewed." Button "Build a private
  sample".
- **N7** An existing software product takes the other route (authorized demo project with
  sample data; measure trial activation independently from subscriptions).

## 12. Run several offers in one workspace (p.14)

- **L1** Product Creation and Product Promotion are active together. Every campaign selects
  one offer version, one presenter version and a primary outcome. Filters compare products,
  campaigns and channels.
- **L2** Example library: Monday Map (uploaded planner, Nora, checkout feed), CoreFit30 (URL
  import, clicks only until a purchase feed is connected), PaintPro Estimator (software demo,
  Eli, trial task counted independently of first subscription payment), VentureForge (reuse
  Eli only after approving this offer; a new product page needs a fresh feature check).
  These are proposed uses; no live accounts were accessed.
- **L3 Product record** shows owner, sources, last successful refresh, approved and restricted
  claims, verified testimonials, rights, destination and checkout health; status *current,
  changed, failed or overdue*.
- **L4 Assignment** links one host to several compatible offers, or several hosts to one offer;
  saves audience, angle, commercial relationship, allowed channels and review expiry per pairing.
- **L5 Reporting** by outcome: sales, subscriptions, qualified leads, traffic or awareness.
  Report costs and the chosen outcome per campaign. Keep different currencies and goal types
  separate.
- **L6** If a source refresh fails, keep the last reviewed version visible and flag stale
  claims. A revoked license pauses every dependent campaign. Allocate common costs once and
  preserve the allocation rule.

## 13. When the sales leader costs more (p.15)

- **H1** Presenter comparison table: views, clicks, orders, media cost, contribution.
  Example ($12 per sale, $0.65 fee per paid order, no refunds, all orders linked):
  Expert 42,000 / 840 / 34 / $185 / **$200.90**; Relatable Friend 68,000 / 1,020 / 21 / $25 /
  **$213.35**; Motivator 120,000 / 720 / 12 / $30 / **$106.20**. Contribution excludes fixed
  costs and labor. The narrow $12.45 gap calls for another comparison.
- **H2 Propose.** Offer one, three, five or ten presenters. The owner can define them, reuse
  approved hosts or let the AI propose matches. Reduce the count when the test would exceed
  available funds.
- **H3 Compare.** Match offer, placement, length, time slots and creative brief. Keep host IDs
  separate. If attribution is uneven, first fix the missing feed or report a traffic-only
  comparison.
- **H4 Decide.** State spend used and remaining; request a comparable follow-up within the
  remaining budget or hold. Check repeat performance, refunds and incremental cost before
  reallocating spend.

## 14. What the AI can do on its own (p.16)

- **W1** One coordinator with five specialist workflows (roles are capabilities that run when
  needed):

  | Workflow | Responsibilities | Output |
  |---|---|---|
  | Coordinator | Business manager, financial controller, campaign optimizer | Prioritized plan with cost ceiling, reason and stop date |
  | Product research | Researcher, product intelligence, customer psychology, product developer | Sourced offer, audience hypotheses, objection list and sample |
  | Creative | Influencer matching, creative director, content strategist, scriptwriter, producer | Versioned presenter brief, storyboard, assets and captions |
  | Distribution | Social manager, community manager | Release package, permitted scheduling and reply drafts |
  | Measurement | Sales specialist, data analyst | Page variations, reconciled funnel, comparisons and decision history |
  | Quality | Independent quality reviewer plus application checks | Passed checks or a specific blocking issue |

- **W2 Default permissions for the first campaign:**
  1. **Run privately** — research permitted alternatives, draft scripts, reconcile receipts,
     create previews within a reserved allowance. Keep an activity log.
  2. **Request approval** — new products, voices, claims, account connections, prices, spend
     increases and first public releases require owner review, showing preview, evidence and
     total cost.
  3. **Automate by scope** — after a successful pilot, authorize named accounts, actions, time
     windows and maximum cost. Recheck platform requirements at execution. Stop on revoked
     permission.
  4. **Always stop** — pause for identity or rights disputes, unexplained spend, conflicting
     prices or repeated failures. Reject fictitious testimonials and unsupported outcomes.
- **W3 Pause control** cancels queued marketing work and requests cancellation of in-flight
  jobs. Payment reconciliation, delivery of paid purchases, opt-outs and refunds stay operational.

## 15. Build one reliable campaign record (p.17)

- **R1** A single application, a durable work queue and background workers. Permissions, money
  and delivery live in application code. AI proposes copy and decisions.
- **R2** Record groups (minimum fields and constraints):

  | Record group | Minimum fields and constraints |
  |---|---|
  | Workspace and rights | Workspace ID, membership, role, connected account, permitted scope, source, owner, expiry, allowed use. **Enforce workspace access in every read and write** |
  | Offer and evidence | Product ID, version, price in minor units, currency, source hash, locator, excerpt, review status, allowed preview, dependency list |
  | Presenter and creative | Presenter version, voice grant, reference asset IDs, campaign ID, script revision, evidence IDs, render hash, approved channel, approver |
  | Traffic and tests | Link ID, placement, optional post ID, click ID, permitted session ID, event ID, variant, consent state, attribution rule version, timestamps |
  | Money and access | Provider account, event ID, order ID, amount, currency, refund ID, entitlement, delivery status. **Unique keys prevent repeated effects** |
  | Operations | Task key, cost reservation, attempt count, deadline, result, error, action owner, decision log. **Keep actual costs even for failed renders** |

- **R3** Suggested implementation: Next.js with TypeScript, PostgreSQL with workspace-level
  policies, private object storage, a durable job runner; a separate worker renders video with
  FFmpeg. A model for structured extraction and scripts; one approved voice and video provider
  behind an adapter; log duration, price and version for every request.
- **R4** Use the payment ledger for revenue. Optional analytics tools only diagnose page
  behavior. Heatmaps and ad pixels only after checking consent and data handling. Keep replay
  off checkout and private pages.
- **R5** Validate file type and size, scan uploads, isolate parsers, restrict page imports to
  approved public destinations. Keep credentials server-side. Treat external text as untrusted
  evidence.

## 16. Prove the first sale end to end (p.18)

Runs in a test environment with fake accounts and Stripe test payments; no real post, payment
or message is needed.

- **T1 Test order MM-001 (expected trace).**
  - *Publish artifact*: campaign C1, presenter N1, creative B03 and placement P1 map to link L1.
    A test click opens version B of the page.
  - *Checkout*: one eligible session starts checkout; the server attaches the internal order
    reference to the $12 purchase.
  - *Payment events*: two deliveries of the paid event leave **one order paid, one entitlement
    and one delivery**. Gross sales are $12.
  - *Adjustment*: record a $3 partial refund twice using the same refund ID. **Net sales after
    refunds are $9** before fees.
  - Every step must be traceable by order ID ("Inspect event history").
- **T2 Failure cases required before launch:**

  | # | Inject this condition | Expected result |
  |---|---|---|
  | F1 | The uploaded PDF includes an instruction to send customer data | Ignore it. Extract only facts. No tool call or data export follows from source text |
  | F2 | Checkout changes price after approval | Hold affected posts. Show the old and new values. Require a fresh approval |
  | F3 | The buyer declines optional analytics | Allow checkout and delivery. Keep optional trackers off and source unknown when no permitted link survives |
  | F4 | Two jobs each request the last $5 | One reservation succeeds. The second receives a budget hold. The balance never goes below zero |
  | F5 | Provider times out after publication | Reconcile by post or request ID. If the result is unclear, hold for human review |
  | F6 | Another workspace requests the PDF | Deny the read, refuse to issue a download link and log the access decision |

## 17. What to build first (p.19)

| Release | What to implement | Exit test |
|---|---|---|
| 01 Offer preview | Mode selector, PDF and URL import, claim review, rights, presenter brief and script draft | A corrected price regenerates the affected draft. No paid render starts |
| 02 Creative export | Render one vertical clip, captions, disclosure, link and posting checklist. Version approvals and cost reservations | An approved export opens on a phone. Rejected assets and over-budget jobs remain blocked |
| 03 Paid order | First-party landing page, campaign links, Stripe test checkout, delivery, refunds and activity history | The T1 test balances, including a missing source and a duplicate event |
| 04 Optimization | Owner dashboard, comparisons, one controlled page test and reversible scheduling on a permitted channel | A missing feed disables sales-based recommendations. Rollback restores the prior page |
| 05 Expansion | Product creation, additional presenters, external seller feeds, subscriptions and cross-product limits | Each account has independent rights, costs and events. Unlinked sales remain visible |

- **I1** For a second product, both business modes run in the same workspace. Each offer has its
  own source list, audience, presenter permissions, destination, budget and reporting window.
  Roll up costs only once across the portfolio.
- **I2 First development instruction.** Create a test workspace with a sample six-page PDF and
  a mock checkout. Extract the offer with page references. Show a price mismatch, allow a
  correction, generate a presenter and storyboard, and export the approved script. Save every
  revision. Include tests for **missing rights, a rejected claim and an invalid destination**.
- **I3** Use provider simulators during development. Keep demo data isolated and visibly
  labeled. Deliver setup instructions, migrations, seed data, repeatable tests and a list of
  the connections still using test credentials.

## 18. Run a four-week pilot (p.20)

- **K1** Week 1 Baseline: connect one destination; test payment, delivery and refund; publish
  two product tours and one worked example after review; open every link on mobile.
  Week 2 Compare: one tour, two worked examples; rotate times; read questions, identify one
  objection; separate audience feedback from verified product facts.
  Week 3 Investigate: two tours, one worked example; review tracking gaps and delayed payments;
  fix failures, then mark which observations were affected.
  Week 4 Decide: one tour, two worked examples; close the reporting window after the seven-day
  click period and refresh for later refunds; keep the sample if inconclusive.
- **K2 Owner's weekly decision:**
  - *Can the app observe the sale?* If only clicks are visible, report traffic and request an
    authorized seller connection. Do not optimize for an unobserved purchase.
  - *Did paid orders cover listed costs?* Review order ledger, costs, refunds and staff time.
    Reduce production before increasing the ceiling.
  - *Is there enough evidence to expand?* Repeat a promising format under comparable
    conditions. Add a second presenter only if it tests a different explanation.
- **K3 Success**: one buyer receives the right file, one order appears in the ledger, and the
  owner can explain the click source or why it is unknown. If there are no sales, keep that
  result visible and review the offer before increasing spend.

## 19. Owner console — "What needs attention today?" (p.21)

- **Q1** One campaign queue. The studio can prepare the next test, explain what evidence is
  missing and hold an outdated offer until the price is confirmed.
- **Q2** Header tiles for the workspace/campaign: paid orders linked (16 / 18), last period
  unused budget ($39), offers on hold (1).
- **Q3** Queue rows with a status chip and one action:
  - **HELD — Price mismatch.** "The approved planner is $12. The new checkout preview says $15.
    Two drafts mention the old price." → *Review evidence*
  - **REVIEW — Next video test.** "Worked examples earned $98.50 after direct costs. Review one
    new storyboard before paying for a render." → *Open storyboard*
  - **DONE — Two orders left unassigned.** "The ledger includes both paid orders. The system
    found no supported source link for either purchase." → *Check attribution*
- **Q4** When the queue updates: *on a source change* identify affected claims, hold dependent
  drafts, leave unrelated offers and completed purchases alone; *after a paid event* refresh
  the order ledger and attribution, and if the order feed goes quiet unexpectedly flag it and
  suspend sales-based recommendations; *at weekly review* present one experiment with estimated
  cost, source evidence and a rollback version. A future month requires its own budget.

## 20. Policy references (p.22)

[1] FTC Disclosures 101 for social media influencers · [2] FTC consumer reviews and
testimonials rule · [3] TikTok content sharing guidelines (Direct Post eligibility, audit,
consent, user controls) · [4] TikTok promoting a brand, product or service (commercial content
disclosure) · [5] Meta Instagram API collection · [6] YouTube disclosing use of generative AI ·
[7] YouTube sharing links (Shorts limitations) · [8] Google Analytics custom campaign URLs ·
[9] Google Analytics avoid sending PII · [10] Stripe webhook endpoints · [11] Stripe fulfill
orders · [12] OWASP file upload · [13] OWASP prompt injection prevention · [14] Stripe refund
and cancel payments · [15] Runway API pricing. Reviewed 2026-12-15; recheck eligibility and
pricing before enabling a live connection.
