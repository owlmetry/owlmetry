export const GUIDE_CONTENT = `# Owlmetry — Agent Guide

Owlmetry is a self-hosted analytics platform for mobile, web, and backend apps. It captures events, structured metrics, and funnel conversions from SDKs (Swift, Android, Web, Node.js), stores them in a partitioned PostgreSQL database, and exposes query and management APIs.

You are connected via MCP using an **agent key** (\`owl_agent_...\`). Agent keys are for reading data and managing resources. **Client keys** (\`owl_client_...\`) are used by SDKs for event ingestion — you will not ingest events yourself, but you will retrieve client keys when creating apps for SDK configuration. **Import keys** (\`owl_import_...\`) are for bulk-importing historical event data — you can create these with the \`create-import-key\` tool.

## Resource Hierarchy

Owlmetry organises resources in a **Team → Project → Apps** hierarchy:

- **Team** — the top-level account. All resources (projects, apps, keys) are team-scoped. Use \`whoami\` to see your team and permissions.
- **Project** — groups related apps under one product (e.g., "MyApp" project). Metrics and funnels are defined at the project level so they span all apps in the project. Each project has configurable data retention policies for events (default: 120 days), metrics (default: 365 days), and funnels (default: 365 days).
- **App** — represents a single deployable artifact. Each app has a \`platform\` (\`apple\`, \`android\`, \`web\`, \`backend\`) and, for non-backend platforms, a \`bundle_id\`. For a web app the \`bundle_id\` is the primary hostname of the site (e.g. \`app.example.com\`); it must exactly match the \`bundleId\` in the browser SDK config. Creating an app auto-generates a \`client_secret\` for SDK use.

Projects group apps cross-platform: an iOS app and its backend API can share the same project, enabling unified funnel and metric analysis across both.

## Discovering IDs

Start with \`whoami\` to see your team, then drill down:

- **Team ID**: \`whoami\` → \`teams[].id\`
- **Project ID**: \`list-projects\` → \`projects[].id\`
- **App ID**: \`list-apps\` → \`apps[].id\` (also returns \`client_secret\`)
- **Metric/Funnel slug**: \`list-metrics\` / \`list-funnels\` → \`[].slug\`

All list tools support an optional \`team_id\` parameter to scope results.

## Concepts

### Events
Events are raw log records emitted by SDKs — every \`Owl.info()\`, \`Owl.error()\`, \`Owl.step()\`, etc. Each event has:
- **level**: \`info\`, \`debug\`, \`warn\`, \`error\`
- **message**: the log message or event name
- **session_id**: groups events in a session. Unique per SDK \`configure()\` call; in the browser SDK, one visit that spans page loads and tabs and ends after 30 idle minutes. See **Cross-SDK Session Correlation** below for the client-to-Node pattern.
- **user_id**: optional, set via identity claim
- **screen_name**: optional, from SDK screen tracking
- **environment**: the runtime — \`ios\`, \`ipados\`, \`macos\`, \`watchos\`, \`android\`, \`web\`, \`backend\`
- **custom_attributes**: freeform JSONB data

Query events when debugging specific issues, investigating user behavior, or reviewing what happened in a time window. Default range is last 24 hours.

### Cross-SDK Session Correlation

Every SDK emits events under a \`session_id\`. By default the Node SDK's session is **per-process** — shared across every request the process handles — which is almost never what you want for a multi-client backend. To make client and backend events show up together under one session, forward the client's session id with each request.

The pattern (mobile or browser → Node):

1. **Client (mobile or browser)**: read \`Owl.sessionId\` and attach it to outgoing requests as an \`X-Owl-Session-Id\` header. In a browser, read it for each request (sessions expire) and send it only to your own backend; a backend on another origin must list the header in its \`Access-Control-Allow-Headers\`.
2. **Backend (Node)**: pull the header off the request and either wrap the handler in \`Owl.withSession(sessionId)\` (all events inside that scope pick it up) or pass \`{ sessionId }\` to each individual log call.

**Precedence**: per-call \`options.sessionId\` > \`withSession(...)\` scope > default session from \`configure()\`. Non-UUID values are silently ignored, so it is safe to forward the header unconditionally.

Result: one logical user interaction (tap → API call → DB query → response → UI update) lands under a single \`session_id\`. \`investigate-event\` and \`query-events\` with \`session_id\` filters then return the full cross-app timeline automatically. Wire this up on any project that has both a client app (mobile or web) and a Node backend in the same project — it is the whole point of grouping them under one project.

Full setup snippets (Fastify/Express hook + Swift \`URLSession\` interceptor) live in the \`owlmetry-node\` Claude Code skill — install via \`/plugin marketplace add owlmetry/owlmetry-skills\` → \`/plugin install owlmetry@owlmetry-skills\`, then open the "Per-Request Session Scoping" section of \`owlmetry-node\`.

### Structured Metrics
Metrics are project-scoped definitions that tell Owlmetry what structured data to expect. Two kinds:

- **Lifecycle metrics**: track operations with a start → complete/fail/cancel flow. Use for things with duration — API calls, uploads, database queries. The SDK auto-tracks \`duration_ms\`. Phases: \`start\`, \`complete\`, \`fail\`, \`cancel\`.
- **Single-shot metrics** (\`record\` phase): record a point-in-time measurement. Use for snapshots — cache hit rates, queue depth, cold start time.

The metric definition must exist on the server **before** the SDK emits events for that slug. Create definitions with \`create-metric\`.

Aggregation queries (\`query-metric\`) return: total count, counts per phase, success rate, duration percentiles (avg, p50, p95, p99), unique users, and error breakdown. Results can be grouped by app, version, environment, device, OS, or time bucket.

Metric slugs: lowercase letters, numbers, hyphens only (\`/^[a-z0-9-]+$/\`).

### Funnels
Funnels measure how users progress through a multi-step flow and where they drop off. Each funnel has ordered steps with an \`event_filter\` matching on \`step_name\` and/or \`screen_name\`.

The \`step_name\` in the filter matches what developers pass to \`Owl.step("step-name")\` — no prefix transformation needed.

Two analysis modes:
- **Open mode** (default): independent — each step counts distinct users separately, regardless of other steps. Good for non-linear flows.
- **Closed mode** (\`mode: "closed"\`): sequential — users must complete steps in order with strict timestamp ordering per \`user_id\`. Events with no \`user_id\` are excluded. Good for linear flows like checkout.

Maximum 20 steps per funnel. Funnel slugs follow the same rules as metric slugs.

### Data Modes
The \`data_mode\` parameter filters development vs production events:
- \`production\` (default) — real user data only
- \`development\` — test/debug data only (SDKs auto-detect: DEBUG builds on iOS, \`NODE_ENV !== "production"\` on Node, a local development server on the web — \`localhost\` or a loopback address with plain HTTP or an explicit port; web previews and staging must set \`isDev\` themselves)
- \`all\` — both

Available on: \`query-events\`, \`query-metric\`, \`list-metric-events\`, \`query-funnel\`.

### Public Client Keys
The client key, \`bundle_id\`, and endpoint of a **web** app are public: every visitor can read them, and \`bundle_id\` is a label, not an origin check. A web client key can send events as any \`user_id\` and claim an anonymous id into any user id (true for every client SDK), and send feedback and questionnaire answers as any \`user_id\`. For a user id it knows, it can also set or delete every non-reserved user property (including values a backend or another app wrote, such as \`plan\`), dismiss all questionnaires of the project, read, change or submit that user's unfinished questionnaire draft of the same web app, and learn whether they answered or dismissed a questionnaire. So use unguessable user ids, not emails, and do not treat user properties as trusted data. It cannot read team data or user properties, write reserved property keys (\`_*\`, \`rc_*\`, \`asa_*\`, \`attribution_source\`), use the attribution route, delete attachments, start sync jobs, upload an attachment above 10 MiB, or touch a questionnaire draft saved by another app. The server rate-limits web client keys per visitor IP and per key (ingest costs one token per 20 events; excess requests get \`429\` with \`Retry-After\`). To respond to abuse, the client key must be replaced. **You cannot do this with an agent key**: it can create only import keys and cannot delete keys. Ask a team owner or admin to create a new client key for the same app on the **API Keys** page of the dashboard, ship it in the site, and then delete the old key there. Do not create a second app as a workaround.

### Time Formats
All time parameters (\`since\`, \`until\`) accept:
- **Relative durations**: \`30s\`, \`30m\`, \`1h\`, \`7d\`, \`1w\` (backwards from now)
- **ISO 8601 dates**: \`2025-01-15T10:00:00Z\`

Default ranges: events = 24 hours, funnels = 30 days, metrics = 24 hours.

### User Properties
Custom key-value properties stored on project-level users. Users are unique per project, not per app — the same user ID seen from multiple apps (e.g., iOS + backend) is a single user. Each user tracks which apps they've been seen from. Properties are set via SDK (\`setUserProperties()\`) or synced from integrations (e.g., RevenueCat). Properties are shallow-merged on update; empty string values delete keys. Limits: 50 keys max, 50-char keys, 200-char values.

### Integrations
Third-party service connections (RevenueCat, Apple Search Ads) that sync data into user properties. Configured per-project.

**Setting up RevenueCat — the only thing you need from the user is their RevenueCat V2 Secret API key.** Everything else is automatic.

1. Ask the user for their **RevenueCat V2 Secret API key**. They generate it in RevenueCat dashboard → Project Settings → API Keys → + New secret API key. Required permissions (set at the section level using the top-right dropdown on each section, not individual sub-rows): **Customer information → Read only** AND **Project configuration → Read only**. All other sections → No access.
2. Call \`add-integration\` with just \`api_key\`. Do NOT ask the user for a webhook secret — one is auto-generated.
3. The response includes a \`webhook_setup\` section with every value the user needs to paste into RevenueCat's webhook form (Settings → Webhooks → + New Webhook): webhook URL, authorization header (contains the auto-generated secret), environment, and events filter. Present these to the user.
4. After the user confirms the webhook is saved, run \`sync-integration\` to backfill existing subscriber data.

If the user later loses the post-create output (or you need to recover the auth header for an integration created before this tool existed), call \`get-revenuecat-webhook-setup\` with just \`project_id\`. It re-reveals the **same** webhook secret (no rotation), so any deliveries already configured on RevenueCat's side keep working — useful when the dashboard shows a connected RC integration but the user can't find the Bearer header.

**Setting up Apple Search Ads — needed to resolve captured ASA IDs into human-readable names** (campaign name, ad group name, keyword text, ad name). Complementary to RevenueCat: ASA covers every attributed user, RC only subscribers.

**IMPORTANT: DO NOT ask the user for a private key or an openssl command.** Owlmetry generates the EC P-256 keypair server-side. The flow is three calls:

1. Call \`add-integration\` with \`provider: "apple-search-ads"\` and an empty config (\`{}\`). The response includes the generated \`public_key_pem\` under \`config.public_key_pem\` and an instructions block. Relay the public key to the user.
2. Walk the user through uploading it at ads.apple.com:
   - Account Settings → User Management → Invite (or reuse) an API user with role \`API Account Read Only\`.
   - On that user's API tab, paste the public key from step 1. Apple returns \`clientId\`, \`teamId\`, \`keyId\`.
3. Call \`update-integration\` with \`provider: "apple-search-ads"\` and \`config: { client_id, team_id, key_id }\`. The integration is still pending at this point.
4. Call \`update-integration\` again with \`config: { org_id }\` (the numeric "Account ID" shown in the ads.apple.com profile menu top-right). The integration auto-enables when all four IDs are present — do NOT pass \`enabled\`.
5. (Optional) Call \`sync-integration\` with \`provider: "apple-search-ads"\` to backfill names for users attributed before the integration was connected. New attributions enrich automatically via a fire-and-forget hook in the attribution route.

The server strips \`private_key_pem\` and \`public_key_pem\` from any user-supplied config on POST/PATCH — it only generates them itself. If the user asks to rotate the keypair, remove the integration and re-add (which creates a new keypair; they'll need to upload the new public key to Apple).

### Attribution

Where a user came from, stored as user properties on \`app_users\`. Today only **Apple Search Ads** is implemented — future Meta / Google Ads support will write into the same keys.

**Auto-captured by the Swift SDK** on \`Owl.configure()\` (iOS / iPadOS / macOS). No code required. The SDK fetches the AdServices attribution token, posts it to Owlmetry, and writes the resolved attribution onto the user's properties.

User properties written:
- \`attribution_source\` — \`apple_search_ads\` on a successful attribution, \`none\` when the install is organic, or \`apple_test_install\` when Apple returned its non-production fixture (TestFlight, Xcode dev build on a real device, or simulator — see below). Query/group on this key rather than a network-specific flag; future networks will reuse it.
- On successful ASA attribution, additional ASA-specific IDs are written: \`asa_campaign_id\`, \`asa_ad_group_id\`, \`asa_keyword_id\`, \`asa_claim_type\`, \`asa_ad_id\`, \`asa_creative_set_id\`. Human-readable names (campaign name, keyword text, etc.) are resolved into extra properties when the Apple Search Ads integration is configured for the project (see **Integrations** above).
- \`attribution_source = "apple_test_install"\` is set with **no** \`asa_*\` fields when Apple's AdServices API returns its deliberate non-production fixture (same numeric ID across campaign, ad group, and ad — structurally impossible from real Apple data). This fires for TestFlight builds, Xcode-deployed dev builds, and the simulator. Filter these out of acquisition reporting alongside organic installs by excluding \`attribution_source IN ('none', 'apple_test_install')\`, or include them with a separate badge to spot a developer's own install showing up.

**Opt out**: pass \`attributionEnabled: false\` to \`Owl.configure()\` on the Swift SDK. Full setup, opt-out, and manual-submit APIs live in the \`owlmetry-swift\` Claude Code skill under "Apple Search Ads Attribution" (install via the \`owlmetry-skills\` plugin marketplace).

**RevenueCat backfill**: when the RevenueCat integration is enabled, \`sync-integration\` (or per-user sync on webhook events) also pulls ASA attribution out of RevenueCat's subscriber attributes and writes the same properties. This is how users who onboarded **before** the app shipped SDK-side attribution capture get attributed — no extra setup, happens automatically during any RevenueCat sync.

**Debugging "none"**: the SDK emits \`sdk:attribution_capture\` events for each capture attempt with outcomes (\`success\`, \`pending\`, \`gave_up\`, \`token_fetch_failed\`, \`invalid_token\`, \`transport_failure\`). When a specific install shows \`attribution_source = "none"\` and you need to know why, \`query-events\` with \`message: "sdk:attribution_capture"\` and the user's \`user_id\` (or their session) will show the outcome and retry history.

### Advertising Insights

Ranks acquisition campaigns by USD revenue and ROAS. The hierarchy is **campaign → ad group → keyword | ad** (ad groups contain both keywords and ads in Apple Search Ads — keyword-driven and auto-driven placements get attributed differently). Today only \`attribution_source = "apple_search_ads"\` is populated; the schema and tools accept any value in \`ATTRIBUTION_NETWORK_DIMENSIONS\`, so future Meta/Google/TikTok networks slot in without API changes.

**Trailing 12-month window** applied symmetrically to both sides of ROAS: spend is summed from \`ad_campaign_lifetime\` (synced daily from Apple's Reports API in 4×90-day chunks — Apple caps single requests at ~90 days), and revenue is filtered server-side to users with \`app_users.first_seen_at\` inside the same window. Without the matching filter, users acquired before the spend window's start would inflate ROAS by contributing revenue against zero matchable spend. Each response echoes the window in \`window_days\` so clients can label the time range.

**Where the numbers come from**: per-user lifetime revenue is summed across the RevenueCat V2 \`/subscriptions\` response (\`total_revenue_in_usd\` per subscription, refunds netted by RC) and stored as a typed \`total_revenue_usd_cents\` column on \`app_users\`. Two refresh paths keep it fresh: (1) every RC subscription webhook fire-and-forgets a per-user resync against RC's API — typically within seconds of the transaction; (2) the daily \`revenuecat_sync\` cron at 03:00 UTC fans out across every project and reconciles anyone whose webhook was dropped.

**Tool reference**:
- \`list-ad-campaigns\` — top campaigns for a project, sorted by revenue desc. Each row has \`user_count\`, \`paid_user_count\` (lifetime ever-paid), \`retained_user_count\` (currently on an auto-renewing paid subscription, excludes trials), \`total_revenue_usd\`, \`arpu\`. Optional \`app_id\` scopes to one app; useful for cross-app projects where you want per-app attribution numbers.
- \`list-ad-groups\` — drill into a campaign. Same row shape.
- \`list-ad-leaves\` — within an ad group, returns \`keywords\` and \`ads\` arrays side-by-side. Look at both — for keyword-targeted campaigns the keyword side dominates; for Search Match / Discovery campaigns the ad side will.
- \`sync-ads\` — admin-only manual refresh. Fires \`revenuecat_sync\` (lifetime revenue) and \`apple_ads_sync\` (resolves any unresolved ASA IDs to readable names) for the project.

**Empty results**: a project with no users carrying \`attribution_source = 'apple_search_ads'\` returns an empty list. Check the integration setup — Apple Search Ads attribution is captured by the Swift SDK (auto, no code) and backfilled by RevenueCat sync; both should be enabled for a project to populate this surface.

### Issues
Error events are automatically scanned hourly and grouped into **issues** via fingerprinting (normalized error message + source module, plus optional discriminator). The discriminator is set for two cases: \`sdk:network_request\` errors discriminate on \`METHOD host/templated_path\` from \`_http_url\`/\`_http_method\`, and any error event carrying an \`_error_type\` reserved attribute (set by the SDKs when consumers call \`Owl.error(error)\` with an Error/Exception value) discriminates on the runtime type so different error classes with identical wording stay on separate issues. Each issue tracks:
- **Occurrences**: one per unique session. Each occurrence records the \`session_id\`, \`user_id\`, \`event_id\`, \`app_version\`, and \`environment\` — use these to drill into what happened.
- **Unique users**: how many distinct users are affected (severity indicator)
- **Status lifecycle**: \`new\` → \`in_progress\` (claimed by agent/user) → \`resolved\` (the app version where the fix was applied is **required** — it powers regression detection) → may \`regress\` if the error reappears in a newer version. Two off-ramps stop notifications without claiming a fix: \`silenced\` (terminal — stays silent even if the error keeps happening; use for transient infra blips), and \`snoozed\` (auto-reverts to \`new\` and re-fires \`issue.new\` on the very next occurrence; use when you suspect a one-off and only want to be alerted if the assumption turns out wrong).
- **Comments**: investigation notes from users (\`👤\`) and agents (\`🕶️\`). Markdown supported.
- **Merge**: if two issues turn out to be the same problem, merge them — all fingerprints, occurrences, and comments move to the target.
- **Notifications**: two types fire on production issues. \`issue.new\` is a push-by-default summary that fires from \`issue_scan\` at the end of every hourly run when anything was just created or regressed (one push per team per scan). \`issue.digest\` is the per-project email-by-default digest gated by \`issue_alert_frequency\` (none/hourly/6-hourly/daily/weekly). See the Notifications section for per-channel defaults.

**Session-burst aliasing**: when multiple error events fire in the same session within 5 seconds, the scan aliases their fingerprints onto a single issue — a loader throwing + a caller logging + an \`op.fail()\` all collapse into one. Conservative: two pre-existing issues never auto-merge, only newly-seen fingerprints attach to a co-occurring existing issue. Dev and prod remain separate.

Dev events (\`is_dev = true\`) create separate issues — they are tracked but never trigger notifications.

#### Investigating an issue

To fully investigate an issue, follow this workflow:

1. **Find the issue**: \`list-issues\` with \`project_id\` to see open issues, most recently active first (a new occurrence, status change, or comment). Sort the results by \`unique_user_count\` to prioritise by severity (users affected). Filter by \`status: "new"\` to focus on uninvestigated issues.
2. **Claim it**: \`claim-issue\` to set status to \`in_progress\`, signaling that you're investigating.
3. **Read the detail**: \`get-issue\` returns the issue with its \`occurrences\` array. Each occurrence represents a unique session where the error happened and includes:
   - \`session_id\` — the session where the error occurred
   - \`user_id\` — the affected user (null if anonymous)
   - \`event_id\` — the specific error event
   - \`app_version\` / \`environment\` — which build and platform
   - \`timestamp\` — when it happened
4. **Reconstruct breadcrumbs**: For each occurrence, call \`investigate-event\` with the \`event_id\` to get the best timeline we can build — the full session (or a ±5 min window for events without a session_id), enriched with cross-app events (e.g. backend) for the same user in the same project. Results come merged, deduped, and sorted ascending by timestamp. Pass \`compact: true\` to drop verbose fields (custom_attributes, device metadata) and avoid MCP token overflow on long timelines.
5. **Read the error event**: Use \`get-event\` with the occurrence's \`event_id\` to see the full error details including \`custom_attributes\` (stack traces, error codes, etc.).
6. **Iterate every occurrence, then look for patterns**: Repeat steps 4-5 across the occurrences returned by \`get-issue\` — one breadcrumb is rarely enough, the goal is to surface what they have in common (same screen, same \`app_version\`, same user flow, same preceding step). If \`occurrence_has_more\` is true on the \`get-issue\` response, call \`get-issue\` again with the returned \`occurrence_cursor\` to walk the next page. For very high-frequency issues, a representative sample across occurrences is fine — sample broadly enough to be confident the pattern is real.
7. **Document findings**: \`add-issue-comment\` to record what you found — root cause, the common pattern across occurrences, affected versions, reproduction steps, or a fix plan. This is visible to the team.
8. **Resolve or escalate**: \`resolve-issue\` with the fix version once patched (the version is required so the regression detector has something to compare against). Use \`silence-issue\` when there's nothing to fix and you don't want to hear about it again. Use \`snooze-issue\` when you suspect a one-off — same as silence but auto-reopens to \`new\` if the error recurs. Leave the comment for the team to act on otherwise.

### Feedback
Free-text user feedback. Three ingest paths: mobile apps via the Swift and Android SDKs (\`OwlFeedbackView\` / \`Owl.sendFeedback\`), websites directly via the browser SDK (\`openFeedback()\` / \`mountFeedback()\` / \`Owl.sendFeedback\`), and server handlers via the Node SDK (\`Owl.sendFeedback\`) — use the Node path when a team's own backend receives the feedback (form, chat widget, support page) and should forward it into Owlmetry. Each feedback row captures \`message\`, optional \`submitter_name\` and \`submitter_email\`, plus the session, user, app version, device, environment, and country — automatically on mobile and web, caller-supplied on Node. Feedback from the browser SDK has no session and no user when the visitor did not give consent.

- **Status lifecycle** — free transitions between \`new\`, \`in_review\`, \`addressed\`, \`dismissed\`. No forced order; \`dismissed\` is the "not actionable" state.
- **Comments** — investigation notes from users (\`👤\`) and agents (\`🕶️\`), mirror the issue-comment model.
- **Session link** — \`session_id\` on the feedback row maps to the full event stream; pass it to \`investigate-event\` with any event from that session to reconstruct the breadcrumb timeline around the complaint.
- **Delete** — user-only. MCP cannot delete feedback by design: use \`update-feedback-status → dismissed\` for "not actionable" instead.

Typical workflow: \`list-feedback\` filtered to \`status: "new"\` → \`get-feedback\` to read the message and linked session → \`investigate-event\` on an event from that session to understand what the user was doing → \`add-feedback-comment\` with root cause or a cross-link to a related issue → \`update-feedback-status\` to \`in_review\` or \`addressed\`.

### Questionnaires
Structured multi-question surveys, complementary to free-text feedback. Each questionnaire has an immutable \`slug\` and a JSON \`schema\` of up to 30 questions (\`text\`, \`single_choice\`, \`multi_choice\`, \`rating\` 1–5, \`nps\` 0–10). The Swift, Android, and Web SDKs fetch the spec by slug and render it: from code (\`OwlQuestionnaireView\` on mobile, \`presentQuestionnaire()\` in the browser) or by an automatic trigger on the Nth launch (\`.owlQuestionnaire(...)\` in SwiftUI, \`autoPresentQuestionnaire()\` in the browser, where a launch is a session). Each submitted response stores its own \`schema_snapshot\` (captured at completion) so editing the parent definition never retroactively changes how historical answers render.

- **Progressive responses** — the SDK persists answers on every Next tap, not just on Submit. A user who answers Q1 then quits has a row in \`questionnaire_responses\` with \`submitted_at = null\`, \`status = 'draft'\`, \`schema_snapshot = null\`, and \`{q1: ...}\` in \`answers\`. Subsequent Next taps merge new keys onto the same row (re-saves overwrite). On the final Submit, \`submitted_at\` flips to non-null, \`status\` becomes \`new\`, and the live schema is snapshotted. The team notification fires only on the flip — drafts don't ping. Drafts appear in \`list-questionnaire-responses\` and \`get-questionnaire-analytics\` by default (so abandonment shows up as a drop-off curve in the per-question rollups); pass \`submitted_only: true\` to filter them out.
- **Resume across launches** — if a user has an unsubmitted draft, \`GET /v1/questionnaires/:slug\` (the SDK eligibility check) returns \`in_progress: { response_id, answers }\` alongside the spec, and the SDK lands them at the first unanswered question with prior answers pre-filled.
- **Slug** — immutable after creation. The SDK code references it directly; renaming would orphan the integration.
- **Question ids** — 1-32 lowercase letters, digits, and underscores. Do not use \`constructor\` or \`__proto__\`: the server accepts them, but the browser SDK refuses the whole questionnaire (\`fetchQuestionnaire()\` rejects with \`server_error\`, and no dialog opens).
- **Dismissal** — when a user taps "Don't show again" in any questionnaire sheet, the SDK calls \`POST /v1/questionnaires/dismiss\` and the server writes \`_questionnaires_dismissed_at\` to \`app_users.properties\`. Globally one-and-done across every questionnaire in the project for that user — survives reinstall.
- **One response per user per slug** — partial unique index drives the race-safe upsert; duplicate completed submission returns 409 \`already_responded\`. Drafts can resume any number of times until completion.
- **Schema versioning** — none in V1. Edits to a questionnaire's \`schema\` apply going forward; submitted responses keep their captured \`schema_snapshot\`. Drafts render against the live schema until completion — at submit time, answers whose question id is no longer in the schema are pruned.
- **Status lifecycle** — \`draft\` (unsubmitted) → on completion → \`new\` → \`in_review\` → \`addressed\` / \`dismissed\` (free transitions after submission).
- **Comments** — same model as feedback comments. Author-only edit, author-or-admin delete.
- **Delete** — \`delete-questionnaire\` is user-only (agent keys get 403). Existing responses are preserved.

Typical workflow: \`create-questionnaire\` with a slug + schema → wait for SDK responses → \`get-questionnaire-analytics\` for the rolled-up distribution per question (drafts included by default to show drop-off) → \`list-questionnaire-responses\` to drill into individual answers → \`add-questionnaire-response-comment\` to flag interesting feedback for teammates.

### Event Attachments (limited resource)
SDKs can optionally upload a file alongside an error event (e.g. the input image that failed to convert, a 3D model file that failed to parse). These show up as \`attachments\` on \`get-event\` and \`get-issue\` responses and can be downloaded via \`get-attachment\` which returns a short-lived signed URL.

**Attachments are a limited, finite resource.** Each project has a storage quota (default 5 GB) and each end-user has their own bucket within that project (default 250 MB per user). Uploads that would exceed the per-user bucket are rejected with \`413 user_quota_exhausted\`; ones that would exceed the project ceiling return \`413 quota_exhausted\`. Either way the event still posts, but the attachment does not. The browser SDK also skips a file above 10 MiB, a file that would make more than 20 files or 40 MiB wait for upload, and every file without the consent of the visitor. Before asking a user to re-run a scenario with a file attached, call \`get-project-attachment-usage\` (optionally with that user's \`user_id\`) so you know whether there's headroom.

**When attachments help investigations**:
- A media-conversion error where the input bytes are needed to reproduce the bug.
- A model-load failure where the file format itself is the suspect.
- A parse error on a file whose bytes you cannot reconstruct from event attributes alone.

**When they don't**:
- Routine errors whose root cause is obvious from the message or stack trace.
- Data you can already reconstruct from \`custom_attributes\` or breadcrumbs.
- Frequent/high-volume errors — the quota will fill almost immediately.

Attachments linked to an event are automatically linked to its issue by the issue-scan job. They survive event retention pruning as long as the issue is still open, and are hard-deleted 7 days after the issue (or the attachment itself) is soft-deleted. Use \`delete-attachment\` once an issue is confirmed resolved and the file is no longer useful.

### Time-Series Rollups
Daily and hourly pre-aggregated counts for **events** (with derived \`users\` and \`sessions\` columns), **metric_completions**, **funnel_completions**, and **questionnaire_responses**. Two tables per kind — \`*_daily\` keyed on a \`day\` (UTC date) column, \`*_hourly\` keyed on an \`hour\` (UTC \`timestamptz\`) column. Backs the subtle sparkline charts on the main dashboard cards today and arbitrary time-range trend pages going forward.

Two rows are written for each (project, is_dev, bucket, kind-specific dimensions):
- A **per-app row** (\`app_id\` not null).
- A **project-rollup row** (\`app_id\` is null) summing across every app in the project. Distinct user / session counts in the rollup are **project-level distincts** (a user active on two apps counts once), not the sum of per-app distincts.

Read with \`query-stats-bucketed\`. The endpoint reads the per-app row when an \`app_id\` is supplied, otherwise the rollup row — single-row reads, no SUM at query time. \`excluding_current=true\` (default) drops the in-progress bucket so a partial day or hour can't show as a misleading dip.

Aggregation runs every hour at \`:05\` UTC (re-aggregates the trailing 3 hours) and every day at \`00:30\` UTC (re-aggregates the trailing 3 days). Historical backfills are an operator action with no MCP / API surface — the trigger-job route blocks \`stats_aggregate_*\` jobs by design. Owners run \`pnpm backfill\` on the production VPS to refresh the trailing 365 days when needed.

**Retention**: these tables are **not** subject to retention pruning or soft-delete cleanup. The counts are anonymous (no user / session IDs, only COUNT DISTINCT values) and kept indefinitely so historical sparklines and year-views survive even after raw events have aged out.

### Background Jobs
Asynchronous server-side tasks with progress tracking and optional email notifications. Used for long-running operations like bulk syncs. Only one instance of each job type (per project) can run at a time — duplicates return an error.

### Notifications
Owlmetry has a unified, multi-channel notification system: each user-facing event (new feedback, new/regressed issues, manual job completion) writes a row to the user's inbox \`notifications\` table and fans out to whichever channels the user has enabled — in-app, email (Resend), and mobile push (APNs today, FCM later). The mobile_push adapter routes per device by \`user_devices.platform\`. New channels (Telegram, Slack, etc.) plug in as new \`ChannelAdapter\`s without producer changes. Per-user preferences live under \`users.preferences.notifications.types\` and are merged into \`PATCH /v1/auth/me\`. Verification codes and team invitations stay transactional (sent directly via EmailService) because their recipients may not yet be users. **Notifications are user-scoped, not team-scoped, so they do not have MCP tools** — humans read them in the web dashboard (\`/dashboard/notifications\`) or the iOS Profile screen, or via \`owlmetry notifications list\` from a CLI signed in as a user.

**Issue notification types** — there are two:
- \`issue.new\` fires from \`issue_scan\` at the end of every hourly run, with one push per team summarizing all production issues that were just created or regressed. Defaults: in_app + mobile_push on, email off. Bypasses any cadence throttle, so push lands within ~5 min of detection.
- \`issue.digest\` fires from \`issue_notify\` at the project's \`issue_alert_frequency\` (none/hourly/6-hourly/daily/weekly). Defaults: email only (in_app + mobile_push off so the digest doesn't double up with the instant \`issue.new\` push). Project-level rate limit / batching policy.

### Audit Trail
Every mutation (create, update, delete) on resources is recorded in audit logs with the actor, action, resource type, resource ID, and metadata. Query with \`list-audit-logs\`.

## Tool Reference

### Auth
- \`whoami\` — Check identity, team, and permissions

### Projects
- \`list-projects\` — List all projects (optional \`team_id\` filter)
- \`get-project\` — Get project by ID with nested apps and retention policies
- \`create-project\` — Create project (needs \`projects:write\`): \`team_id\`, \`name\`, \`slug\`, optional \`retention_days_events\`, \`retention_days_metrics\`, \`retention_days_funnels\`
  - **Naming (strict)**: project names MUST be the bare product name only — e.g. "Lofi". Never include a platform suffix ("Lofi iOS", "Lofi Backend") on the project itself; suffixes belong on apps within the project.
- \`update-project\` — Update project name, display color, or retention policies (needs \`projects:write\`). Set retention to \`null\` to reset to defaults. \`color\` is \`#RRGGBB\` hex — auto-assigned on create, overridable here.

### Apps
- \`list-apps\` — List all apps (optional \`team_id\` filter)
- \`get-app\` — Get app by ID (includes \`client_secret\`)
- \`create-app\` — Create app (needs \`apps:write\`): \`name\`, \`platform\`, \`project_id\`, optional \`bundle_id\`
  - Platforms: \`apple\`, \`android\`, \`web\`, \`backend\`
  - \`bundle_id\` required for non-backend, immutable after creation. For \`web\`, use the primary hostname of the site (\`app.example.com\`), the exact value that goes into \`bundleId\` of the browser SDK
  - Returns \`client_secret\` for SDK configuration
  - **Naming (strict)**: app names MUST always be \`<project name> <platform>\` — e.g. "Lofi iOS", "Lofi Android", "Lofi Web", "Lofi Backend". Never omit the platform suffix, even if the project name seems to imply a platform.
- \`update-app\` — Update app name (needs \`apps:write\`)
- \`list-app-users\` — List users for an app (search, anonymous filter, billing tier filter, \`data_mode\` dev/prod filter, pagination). A user's dev/prod flag is derived from their client (non-backend) events, last-write-wins; \`data_mode\` defaults to \`production\`.
- \`list-user-locales\` — Locale demand for deciding where to localize next. Returns \`by_locale\` (users grouped by their **wanted** language — device \`Locale.preferredLanguages.first\`, e.g. \`fr-FR\`, \`pt-BR\` — each with a \`shipped\` flag) and \`by_country\` (works for every user today, no SDK upgrade needed). Narrow with \`project_id\` and/or \`app_id\` to populate the \`shipped\`/gap flags (\`shipped: false\` = demand for a language the app doesn't ship yet); \`team_id\` ⊥ \`project_id\` ⊥ \`app_id\`. \`shipped\` is \`null\` (no flag) across multiple apps. The language signal fills in as users upgrade to the SDK that reports preferred language; until then lean on the country breakdown.

#### Latest version detection
Every app response includes \`latest_app_version\`, \`latest_app_version_updated_at\`, and \`latest_app_version_source\` (\`"app_store"\` for Apple apps resolved via the iTunes Lookup API; \`"computed"\` for everything else, derived from the highest \`app_version\` seen in production events). Refreshed hourly by the \`app_version_sync\` system job, and immediately on Apple app create. To compare a user/event/issue version against the latest, use string equality with the app's \`latest_app_version\` (semver-aware comparison only matters for ordering — equality is enough to flag "on latest"). Trigger \`app_version_sync\` with \`{ app_id }\` to refresh a single app on demand.

### Events
- \`query-events\` — Filter by project, app, level, user, session, environment, screen, time, data mode. Cursor pagination. Pass \`order: "asc"\` to walk events chronologically (default \`desc\`/newest-first). Pass \`compact: true\` to drop verbose fields. **Not the right tool for issue investigation** — use \`investigate-event\` for that, which builds a richer breadcrumb (full session + cross-app events) directly from an occurrence's \`event_id\`. Reach for \`query-events\` for ad-hoc filter-driven searches.
- \`get-event\` — Get full event details by ID
- \`investigate-event\` — **The standard tool for investigating an issue's occurrences.** Given an \`event_id\` (typically from a \`get-issue\` occurrence), pulls the full session (or ±window_minutes if no session_id), then enriches with cross-app events for the same user in the same project. Returns a single chronological \`events\` array with \`target_event_id\`. Run across **multiple** occurrences of the same issue to surface common patterns. Supports \`compact: true\`.

### Metrics
- \`list-metrics\` — List definitions. \`project_id\` for one project; \`team_id\` lists every metric across all accessible projects (mutually exclusive)
- \`get-metric\` — Get definition by slug
- \`create-metric\` — Create definition (needs \`metrics:write\`): \`project_id\`, \`name\`, \`slug\`
- \`update-metric\` — Update definition (needs \`metrics:write\`)
- \`delete-metric\` — Soft-delete (needs \`metrics:write\`)
- \`query-metric\` — Aggregated stats with optional grouping
- \`list-metric-events\` — Raw metric events with phase/tracking_id filters

### Funnels
- \`list-funnels\` — List definitions. \`project_id\` for one project; \`team_id\` lists every funnel across all accessible projects (mutually exclusive)
- \`get-funnel\` — Get definition by slug with steps
- \`create-funnel\` — Create with ordered steps (needs \`funnels:write\`): \`project_id\`, \`name\`, \`slug\`, \`steps\`
- \`update-funnel\` — Update name, description, or steps (needs \`funnels:write\`)
- \`delete-funnel\` — Soft-delete (needs \`funnels:write\`)
- \`query-funnel\` — Conversion analytics with mode (open/closed) and grouping

### Issues
- \`list-issues\` — List issues for a project (filter by status, app, dev/prod). Each issue includes \`first_seen_app_version\` / \`last_seen_app_version\` (denormalised from occurrences) — compare \`last_seen_app_version\` against the app's \`latest_app_version\` to tell whether the issue is still happening on the current release.
- \`get-issue\` — Get issue detail with occurrences, comments, fingerprints, and linked attachments
- \`resolve-issue\` — Mark resolved (fix version required — used for regression detection)
- \`silence-issue\` — Silence notifications (still tracks occurrences)
- \`reopen-issue\` — Reopen a resolved or silenced issue
- \`claim-issue\` — Set status to in_progress (claim for investigation)
- \`merge-issues\` — Merge source issue into target (moves all data, deletes source)
- \`list-issue-comments\` — List investigation comments on an issue
- \`add-issue-comment\` — Add a comment to document findings or fixes

### Feedback
- \`list-feedback\` — List user feedback for a project (filter by status, app, dev/prod)
- \`get-feedback\` — Get feedback detail with comments
- \`update-feedback-status\` — Transition status (\`new\` | \`in_review\` | \`addressed\` | \`dismissed\`)
- \`add-feedback-comment\` — Attach an investigation note or cross-link

### Questionnaires
- \`list-questionnaires\` — List questionnaire definitions in a project
- \`get-questionnaire\` — Get definition + schema + response_count
- \`create-questionnaire\` — Create with slug (immutable) + schema
- \`update-questionnaire\` — Patch name, description, schema, app_id, is_active
- \`delete-questionnaire\` — ⚠️ User-only (agent keys 403); responses preserved
- \`list-questionnaire-responses\` — List responses with filters + pagination
- \`get-questionnaire-response\` — Read individual response with comments + schema_snapshot
- \`update-questionnaire-response-status\` — Triage state
- \`add-questionnaire-response-comment\` — Annotate a response
- \`get-questionnaire-analytics\` — Per-question distribution (counts, averages, NPS score)

### Attachments
- \`list-attachments\` — filter by event, issue, or project
- \`get-attachment\` — metadata + 60-second signed download URL
- \`delete-attachment\` — soft-delete once no longer useful (frees quota; needs \`issues:write\`)
- \`get-project-attachment-usage\` — check quota headroom before recommending re-runs

### Time-Series Rollups
- \`query-stats-bucketed\` — bucketed counts (daily or hourly) for \`events | users | sessions | metric_completions | funnel_completions | questionnaire_responses\`. Pass \`project_id\` or \`team_id\` (mutually exclusive); optional \`app_id\` to narrow; \`days\` / \`hours\` for trailing windows, or \`from\` / \`to\` for explicit ranges. \`slug\` filters to one metric / funnel / questionnaire. Returns a zero-padded chronological series of \`{bucket, value}\` pairs. Use this for sparklines, trend pages, or any "how has X changed over time" question — cheaper and more honest than re-aggregating raw events.

### Advertising Insights
- \`list-ad-campaigns\` — campaigns ranked by lifetime USD revenue (per attribution_source; defaults to apple_search_ads)
- \`list-ad-groups\` — drill into a campaign
- \`list-ad-leaves\` — keywords + ads side-by-side within an ad group
- \`sync-ads\` — admin-only manual refresh (fires revenuecat_sync + apple_ads_sync for the project)

### Integrations
- \`list-providers\` — Supported providers and config fields
- \`list-integrations\` — Configured integrations for a project
- \`add-integration\` — Add integration (needs \`integrations:write\`): \`project_id\`, \`provider\`, \`config\`
- \`update-integration\` — Update config or enabled state (needs \`integrations:write\`)
- \`remove-integration\` — Remove (needs \`integrations:write\`)
- \`copy-integration\` — One-step clone of a configured integration to another project in the same team (needs \`integrations:write\`, admin role). **Apple Search Ads**: full config (keypair + client/team/key/org IDs) is duplicated verbatim, target enables immediately, and the response includes a \`connection_test\` field from a live Apple \`/acls\` call confirming the clone works end-to-end — no Apple-side setup or separate test required. **RevenueCat**: api_key is copied verbatim; a fresh webhook_secret is generated on the target and returned in \`webhook_setup\` for the user to paste into RC. Credentials are **duplicated, not shared** — rotating the source does not update copies.
- \`sync-integration\` — Trigger sync: \`provider\` (\`revenuecat\` default, or \`apple-search-ads\`), bulk (omit \`user_id\`, queues job) or single user (with \`user_id\`, synchronous)
- \`get-revenuecat-webhook-setup\` — Re-reveal the webhook setup block (URL + Bearer + environment + events filter) for an existing RevenueCat integration; needs \`integrations:read\` and admin role. Use when the user lost the post-create output — it returns the **same** secret, so RevenueCat-side deliveries already configured keep working.

### Jobs
- \`list-jobs\` — List job runs for a team (filter by type, status, project, date)
- \`get-job\` — Get job details with progress
- \`trigger-job\` — Trigger a job (needs \`jobs:write\`): \`team_id\`, \`job_type\`, optional \`project_id\`, \`params\`, \`notify\`
- \`cancel-job\` — Cancel a running job (cooperative cancellation)

### Audit Logs
- \`list-audit-logs\` — Query audit trail (needs \`audit_logs:read\`): filter by resource_type, actor, action, date

## Permissions

Your agent key has specific permissions. Common permission sets:

| Permission | Grants |
|---|---|
| \`events:read\` | query-events, get-event, investigate-event |
| \`projects:read\` | list-projects, get-project |
| \`projects:write\` | create-project, update-project |
| \`apps:read\` | list-apps, get-app, list-app-users, list-user-locales |
| \`apps:write\` | create-app, update-app |
| \`metrics:read\` | list-metrics, get-metric, query-metric, list-metric-events |
| \`metrics:write\` | create-metric, update-metric, delete-metric |
| \`funnels:read\` | list-funnels, get-funnel, query-funnel |
| \`funnels:write\` | create-funnel, update-funnel, delete-funnel |
| \`issues:read\` | list-issues, get-issue, list-issue-comments |
| \`issues:write\` | resolve-issue, silence-issue, reopen-issue, claim-issue, merge-issues, add-issue-comment, delete-attachment |
| \`integrations:read\` | list-providers, list-integrations |
| \`integrations:write\` | add-integration, update-integration, remove-integration, copy-integration, sync-integration |
| \`jobs:read\` | list-jobs, get-job |
| \`jobs:write\` | trigger-job, cancel-job |
| \`audit_logs:read\` | list-audit-logs |
| \`users:write\` | Set user properties |

If a tool returns a permissions error, the agent key is missing the required permission.

## Typical Workflows

### Setting up a new project
1. \`whoami\` → get team ID and verify permissions
2. \`create-project\` → create project with name and slug (optionally set retention policies)
3. \`create-app\` → create app(s) for each platform, note the \`client_secret\`
4. Read the SDK integration guide for the platform — see **SDK Integration Guides** below
5. Configure the SDK with the \`client_secret\` and ingest endpoint

### Defining what to track
1. \`create-metric\` → for each measurable operation (API calls, load times, etc.)
2. \`create-funnel\` → for each user flow (onboarding, checkout, etc.)
3. Instrument the SDK code with the corresponding metric slugs and step names — see the SDK guides for API details

### Querying and analysis
1. \`query-events\` → search for specific events, errors, or user activity. Use \`session_id\` to reconstruct a full user session.
2. \`query-metric\` → aggregated performance stats with grouping
3. \`list-metric-events\` → drill into individual metric events
4. \`query-funnel\` → conversion rates and drop-off analysis

### Investigating issues
1. \`list-issues\` → find open issues (most recently active first; sort by \`unique_user_count\` for severity)
2. \`claim-issue\` → mark as in_progress
3. \`get-issue\` → read occurrences (each has \`session_id\`, \`event_id\`, \`user_id\`, \`app_version\`)
4. \`investigate-event\` with each occurrence's \`event_id\` (add \`compact: true\` for long timelines) → build the full breadcrumb (entire session + cross-app events for the same user). This is the standard issue-investigation move; do it for **every** occurrence, not just one.
5. \`get-event\` with \`event_id\` → read the full error details (custom_attributes, stack trace)
6. Iterate across occurrences and look for what they share — same screen, same \`app_version\`, same user flow. If \`occurrence_has_more\` is true, call \`get-issue\` again with the returned \`occurrence_cursor\` to walk the next page (sample broadly on very high-frequency issues).
7. \`add-issue-comment\` → document root cause, the shared pattern, and affected versions
8. \`resolve-issue\` → mark resolved with fix version

### Connecting integrations (RevenueCat)
1. Ask the user for their RevenueCat V2 Secret API key (the only input needed)
2. \`add-integration\` with \`api_key\` only → returns \`webhook_setup\` with all webhook form values
3. Present the webhook setup to the user to paste into RevenueCat
4. \`sync-integration\` with \`project_id\` (omit \`user_id\`) → queues a bulk background job to backfill existing subscriber data
5. \`get-job\` with the returned \`job_run_id\` → monitor sync progress

## SDK Integration Guides

SDK integration guides live in the **\`owlmetry-skills\` Claude Code plugin marketplace** — a separate repository at [github.com/owlmetry/owlmetry-skills](https://github.com/owlmetry/owlmetry-skills). Install once per workstation:

\`\`\`
/plugin marketplace add owlmetry/owlmetry-skills
/plugin install owlmetry@owlmetry-skills
\`\`\`

That exposes six skills Claude Code can load on demand:

| Skill | SDK | Use when |
|---|---|---|
| \`owlmetry-swift\` | Swift SDK | Instrumenting iOS, iPadOS, or macOS apps (SwiftUI or UIKit) |
| \`owlmetry-android\` | Android SDK | Instrumenting Android apps (Kotlin, Jetpack Compose) |
| \`owlmetry-browser\` | Web SDK | Instrumenting websites and web apps in the browser (React, Next.js, Vue, Svelte, plain script tag, etc.) |
| \`owlmetry-node\` | Node.js SDK | Instrumenting backend services (Express, Fastify, serverless, etc.) |
| \`owlmetry-cli\` | CLI | Signing up, creating projects/apps, defining metrics and funnels, querying events |
| \`owlmetry-investigate-issues\` | — | Triaging open issues, from the first look to the fix |

Each SDK skill covers the full surface of its SDK. Summary:

- **Swift** — package installation, \`Owl.configure()\`, event logging, automatic screen tracking, structured metrics, funnels, user identity, user properties, **error attachments**, **feedback collection** (drop-in \`OwlFeedbackView\` or programmatic \`Owl.sendFeedback\`), **Apple Search Ads attribution** (auto-capture, opt-out, manual submission), and reading \`Owl.sessionId\` to forward to a backend for session correlation.
- **Web** — npm or script-tag installation, \`Owl.configure()\`, **consent** (\`pending\` until the visitor decides), event logging, automatic capture of uncaught errors, failed or slow requests, and page changes, structured metrics, funnels, user identity, user properties with first-visit campaign capture, file attachments, **feedback** and **questionnaires** (drop-in UI or headless), Content Security Policy setup, and sending \`Owl.sessionId\` to a backend for session correlation.
- **Node** — package installation, \`Owl.configure()\`, event logging, structured metrics, funnels, user identity, user properties, **error attachments**, **feedback forwarding** (when the team collects feedback through their own frontend and wants it pushed to Owlmetry with \`Owl.sendFeedback\`), and **per-request session/user scoping** (\`Owl.withSession(...)\` / \`Owl.withUser(...)\` / per-call \`options.sessionId\`) for linking backend events to a client session via the \`X-Owl-Session-Id\` header.

**Note:** The guides reference CLI commands for creating metrics and funnels. You can use the equivalent MCP tools instead (\`create-metric\`, \`create-funnel\`).

## Key Notes

- \`bundle_id\` is **immutable after creation** — to change it, delete and recreate the app. For web apps it is the primary hostname of the site. Backend apps have no bundle_id.
- Agent keys are for reading/managing. Client keys are for SDK event ingestion.
- Metric and funnel definitions must exist on the server before the SDK emits events for that slug.
- Cursor-based pagination: use the \`cursor\` from the response to fetch the next page. \`has_more\` indicates more results.
- All write tools that modify resources are recorded in the audit log.
- Soft-deleted resources can be restored by creating a new resource with the same slug.

## Bulk Import

To migrate historical event data from another system into Owlmetry:

1. **Create an import key** using the \`create-import-key\` tool with the target \`app_id\`.
2. **Write an export script** that reads events from the source system and POSTs them to \`POST /v1/import\` with the import key as a Bearer token.
3. Each request can contain up to **1000 events**. There is **no timestamp restriction** — any historical date is accepted.
4. Events with a matching \`client_event_id\` are **updated** (not skipped), so re-running an import script after tweaking attributes is safe.
5. The request body is \`{ "events": [...] }\` — same event shape as SDK ingestion (\`message\`, \`level\`, \`session_id\` required; \`timestamp\`, \`user_id\`, \`custom_attributes\`, etc. optional).
6. Metric events (\`metric:slug:phase\` messages) and funnel events (\`step:step_name\` messages, or legacy \`track:step_name\`) are auto-detected and dual-written.
7. Import keys use the \`owl_import_\` prefix and are scoped to a single app.
`;
