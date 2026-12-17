-- Generated from src/db/schema by `npm run db:generate`. Do not edit by hand.
-- Row-level policies are applied separately by migrations/post.sql.

CREATE TABLE "automation_scopes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"connected_account_id" text,
	"action" text NOT NULL,
	"time_window" jsonb NOT NULL,
	"max_cost_minor" integer DEFAULT 0 NOT NULL,
	"max_actions" integer DEFAULT 0 NOT NULL,
	"used_actions" integer DEFAULT 0 NOT NULL,
	"used_cost_minor" integer DEFAULT 0 NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"granted_by" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "connected_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"external_ref" text,
	"platform" text,
	"handle" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"is_test" boolean DEFAULT false NOT NULL,
	"secret_encrypted" text,
	"permitted_scope" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"owner_user_id" text,
	"expires_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "invites" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "memberships" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id")
);

CREATE TABLE "rights_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text,
	"product_id" text,
	"grantor" text NOT NULL,
	"source" text NOT NULL,
	"allowed_use" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"active_workspace_id" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);

CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"password_hash" text NOT NULL,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone
);

CREATE TABLE "workspaces" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"is_demo" boolean DEFAULT false NOT NULL,
	"uses_deployment_keys" boolean DEFAULT false NOT NULL,
	"settings" jsonb NOT NULL,
	"paused_at" timestamp with time zone,
	"paused_by" text,
	"pause_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "assets" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text,
	"kind" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"storage_key" text NOT NULL,
	"mime" text NOT NULL,
	"byte_size" integer DEFAULT 0 NOT NULL,
	"sha256" text NOT NULL,
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"public_ok" boolean DEFAULT false NOT NULL,
	"rights_grant_id" text,
	"source_version_id" text,
	"page_no" integer,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "claim_evidence" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"claim_id" text NOT NULL,
	"source_version_id" text NOT NULL,
	"locator" jsonb NOT NULL,
	"excerpt" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "claims" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"offer_version_id" text,
	"statement" text NOT NULL,
	"kind" text DEFAULT 'content' NOT NULL,
	"disposition" text DEFAULT 'needs_review' NOT NULL,
	"disposition_note" text,
	"rewrite_text" text,
	"evidence_status" text DEFAULT 'unsupported' NOT NULL,
	"review_status" text DEFAULT 'proposed' NOT NULL,
	"origin" text DEFAULT 'ai' NOT NULL,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "concepts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"problem" text DEFAULT '' NOT NULL,
	"sample_question" text DEFAULT '' NOT NULL,
	"sample_question_is_hypothetical" boolean DEFAULT true NOT NULL,
	"sample_description" text DEFAULT '' NOT NULL,
	"decision_rule" text DEFAULT '' NOT NULL,
	"alternatives" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"missing_feature" text DEFAULT '' NOT NULL,
	"validation" text DEFAULT 'unvalidated' NOT NULL,
	"stage" text DEFAULT 'collect' NOT NULL,
	"sample_asset_id" text,
	"sample_slug" text,
	"terms_reviewed" boolean DEFAULT false NOT NULL,
	"delivery_reviewed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "conflicts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"offer_version_id" text,
	"kind" text NOT NULL,
	"field" text NOT NULL,
	"values" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"resolution" jsonb,
	"resolved_by" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "demand_signals" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"kind" text NOT NULL,
	"note" text,
	"is_test" boolean DEFAULT false NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "offer_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"version_no" integer NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"title" text NOT NULL,
	"edition" text,
	"summary" text DEFAULT '' NOT NULL,
	"audience" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"task" text DEFAULT '' NOT NULL,
	"contents" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"price_minor" integer,
	"currency" text DEFAULT 'USD' NOT NULL,
	"renewal_terms" text,
	"objections" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"brand_voice" text DEFAULT '' NOT NULL,
	"checkout_url" text,
	"destination_kind" text DEFAULT 'owned_checkout' NOT NULL,
	"allowed_preview" jsonb DEFAULT '{"pages":[],"assetIds":[]}'::jsonb NOT NULL,
	"price_copy_suppressed" boolean DEFAULT false NOT NULL,
	"field_evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"origin" text DEFAULT 'ai' NOT NULL,
	"created_by" text NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "products" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"mode" text DEFAULT 'promotion' NOT NULL,
	"kind" text DEFAULT 'document' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"owner_label" text DEFAULT 'Owner' NOT NULL,
	"commercial_relationship" text DEFAULT 'seller_owned' NOT NULL,
	"health" text DEFAULT 'current' NOT NULL,
	"last_refresh_at" timestamp with time zone,
	"last_refresh_ok_at" timestamp with time zone,
	"current_offer_version_id" text,
	"deliverable_asset_id" text,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "request_evidence" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"theme_id" text,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"source_label" text DEFAULT '' NOT NULL,
	"permitted" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "request_themes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text,
	"task" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "signups" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"email" text NOT NULL,
	"wants_full_product" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unsubscribed_at" timestamp with time zone
);

CREATE TABLE "source_segments" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"source_version_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"locator" jsonb NOT NULL,
	"text" text NOT NULL
);

CREATE TABLE "source_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"source_id" text NOT NULL,
	"version_no" integer NOT NULL,
	"content_hash" text NOT NULL,
	"storage_key" text,
	"mime" text,
	"byte_size" integer DEFAULT 0 NOT NULL,
	"page_count" integer,
	"title" text,
	"extraction_status" text DEFAULT 'ok' NOT NULL,
	"extraction_note" text,
	"detected_prices" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"injection_flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "sources" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"kind" text NOT NULL,
	"role" text DEFAULT 'file' NOT NULL,
	"label" text NOT NULL,
	"url" text,
	"status" text DEFAULT 'current' NOT NULL,
	"current_version_id" text,
	"reviewed_version_id" text,
	"last_checked_at" timestamp with time zone,
	"last_error" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "assignments" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"presenter_id" text NOT NULL,
	"product_id" text NOT NULL,
	"audience" text DEFAULT '' NOT NULL,
	"angle" text DEFAULT '' NOT NULL,
	"commercial_relationship" text DEFAULT 'seller_owned' NOT NULL,
	"allowed_channels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"review_expires_at" timestamp with time zone,
	"status" text DEFAULT 'proposed' NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "campaigns" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"offer_version_id" text,
	"presenter_version_id" text,
	"name" text NOT NULL,
	"code" text NOT NULL,
	"primary_outcome" text DEFAULT 'sales' NOT NULL,
	"status" text DEFAULT 'preview' NOT NULL,
	"landing_page_id" text,
	"budget_cap_minor" integer,
	"no_ads" boolean DEFAULT true NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"plan" jsonb,
	"preview_status" text DEFAULT 'none' NOT NULL,
	"preview_note" text,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "creatives" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"presenter_version_id" text,
	"code" text NOT NULL,
	"angle" text NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"current_script_revision_id" text,
	"current_render_id" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "presenter_generations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"presenter_id" text NOT NULL,
	"presenter_version_id" text NOT NULL,
	"provider" text NOT NULL,
	"operation" text NOT NULL,
	"purpose" text NOT NULL,
	"script_revision_id" text,
	"scene_id" text,
	"render_id" text,
	"output_key" text NOT NULL,
	"attempt_no" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"settings_hash" text NOT NULL,
	"op_spec" jsonb NOT NULL,
	"request_hash" text DEFAULT '' NOT NULL,
	"request_body" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"provider_request_id" text,
	"provider_meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cost_reservation_id" text,
	"quoted_minor" integer NOT NULL,
	"quote_basis" text NOT NULL,
	"actual_minor" integer,
	"cost_basis" text,
	"billed_micro_usd" integer,
	"output_asset_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"still_asset_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"submit_started_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"job_id" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "presenter_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"presenter_id" text NOT NULL,
	"revision_no" integer NOT NULL,
	"appearance" text DEFAULT '' NOT NULL,
	"voice_style" text DEFAULT '' NOT NULL,
	"source_material_rule" text DEFAULT '' NOT NULL,
	"continuity_check" text DEFAULT '' NOT NULL,
	"voice_mode" text DEFAULT 'captions_only' NOT NULL,
	"voice_grant_id" text,
	"likeness_grant_id" text,
	"reference_asset_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rendering_settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "presenters" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"code" text NOT NULL,
	"archetype" text DEFAULT 'custom' NOT NULL,
	"tagline" text DEFAULT '' NOT NULL,
	"viewer_sees" text DEFAULT '' NOT NULL,
	"when_to_test" text DEFAULT '' NOT NULL,
	"is_fictional" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"current_version_id" text,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "quality_reviews" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"creative_id" text NOT NULL,
	"render_id" text,
	"script_revision_id" text,
	"checklist" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"blocking_issue" text,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "renders" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"creative_id" text NOT NULL,
	"script_revision_id" text NOT NULL,
	"job_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"provider" text DEFAULT 'ffmpeg-local' NOT NULL,
	"provider_version" text,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"video_asset_id" text,
	"thumbnail_asset_id" text,
	"captions_srt_asset_id" text,
	"captions_vtt_asset_id" text,
	"render_hash" text,
	"duration_ms" integer,
	"width" integer,
	"height" integer,
	"cost_reservation_id" text,
	"actual_cost_minor" integer,
	"render_ms" integer,
	"error" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);

CREATE TABLE "script_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"creative_id" text NOT NULL,
	"revision_no" integer NOT NULL,
	"storyboard" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"script_text" text DEFAULT '' NOT NULL,
	"caption_copy" text DEFAULT '' NOT NULL,
	"cta_text" text DEFAULT '' NOT NULL,
	"disclosure_text" text DEFAULT '' NOT NULL,
	"evidence_claim_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"offer_version_id" text,
	"content_hash" text NOT NULL,
	"origin" text DEFAULT 'ai' NOT NULL,
	"change_note" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "platform_metrics" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"publication_id" text NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"views" integer,
	"likes" integer,
	"comments" integer,
	"shares" integer,
	"label" text DEFAULT 'observed' NOT NULL,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL
);

CREATE TABLE "publications" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"creative_id" text NOT NULL,
	"render_id" text NOT NULL,
	"connected_account_id" text,
	"channel" text NOT NULL,
	"placement_code" text NOT NULL,
	"placement" text DEFAULT 'profile_link' NOT NULL,
	"mode" text DEFAULT 'export' NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"post_text" text DEFAULT '' NOT NULL,
	"link_id" text,
	"disclosure" jsonb NOT NULL,
	"platform_options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"scheduled_at" timestamp with time zone,
	"content_hash" text NOT NULL,
	"approval_id" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"idempotency_key" text NOT NULL,
	"provider_request_id" text,
	"provider_job_id" text,
	"platform_post_id" text,
	"platform_url" text,
	"provider_result" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"is_access_test" boolean DEFAULT false NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"spend_minor" integer DEFAULT 0 NOT NULL,
	"submitted_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"verified_by" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "reply_drafts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"publication_id" text,
	"campaign_id" text,
	"question" text NOT NULL,
	"draft" text NOT NULL,
	"claim_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "attributions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"order_id" text NOT NULL,
	"rule_version" text NOT NULL,
	"credit_kind" text NOT NULL,
	"label" text NOT NULL,
	"link_id" text,
	"click_id" text,
	"campaign_id" text,
	"creative_id" text,
	"presenter_id" text,
	"publication_id" text,
	"first_touch_link_id" text,
	"first_touch_click_id" text,
	"experiment_id" text,
	"variant_version_id" text,
	"reason" text NOT NULL,
	"reason_code" text DEFAULT 'no_session' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "clicks" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"link_id" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"classification" text DEFAULT 'human' NOT NULL,
	"device" text DEFAULT 'unknown' NOT NULL,
	"referrer_host" text
);

CREATE TABLE "events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"session_id" text,
	"landing_page_id" text,
	"variant_version_id" text,
	"experiment_id" text,
	"link_id" text,
	"type" text NOT NULL,
	"client_event_id" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "experiments" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"landing_page_id" text NOT NULL,
	"name" text NOT NULL,
	"hypothesis" text DEFAULT '' NOT NULL,
	"control_version_id" text NOT NULL,
	"variant_version_id" text NOT NULL,
	"split_percent" integer DEFAULT 50 NOT NULL,
	"baseline_rate" real NOT NULL,
	"min_detectable_effect" real NOT NULL,
	"sample_size_per_arm" integer NOT NULL,
	"max_duration_days" integer NOT NULL,
	"purchase_window_days" integer DEFAULT 7 NOT NULL,
	"tracking_loss_minutes" integer DEFAULT 120 NOT NULL,
	"estimated_cost_minor" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"pause_reason" text,
	"started_at" timestamp with time zone,
	"exposure_ended_at" timestamp with time zone,
	"result" jsonb,
	"decision" text,
	"decision_note" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"rollback_version_id" text,
	"owner_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "landing_page_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"landing_page_id" text NOT NULL,
	"version_no" integer NOT NULL,
	"label" text NOT NULL,
	"content" jsonb NOT NULL,
	"offer_version_id" text,
	"claim_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by" text NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "landing_pages" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"offer_version_id" text NOT NULL,
	"slug" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"current_version_id" text,
	"previous_version_id" text,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "links" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"slug" text NOT NULL,
	"code" text NOT NULL,
	"campaign_id" text,
	"creative_id" text,
	"presenter_id" text,
	"publication_id" text,
	"channel" text,
	"placement" text DEFAULT 'profile_link' NOT NULL,
	"kind" text DEFAULT 'placement' NOT NULL,
	"destination_kind" text NOT NULL,
	"landing_page_id" text,
	"destination_url" text,
	"utm" jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"destination_check" jsonb,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "session_clicks" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"click_id" text NOT NULL,
	"link_id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL
);

CREATE TABLE "visitor_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"visitor_key" text NOT NULL,
	"landing_page_id" text,
	"first_click_id" text,
	"last_click_id" text,
	"last_click_at" timestamp with time zone,
	"experiment_id" text,
	"variant_version_id" text,
	"consent" text DEFAULT 'unset' NOT NULL,
	"consent_mode" text,
	"device" text DEFAULT 'unknown' NOT NULL,
	"is_test" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"entitlement_id" text NOT NULL,
	"order_id" text NOT NULL,
	"kind" text NOT NULL,
	"channel" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"issued_by" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"first_downloaded_at" timestamp with time zone,
	"download_count" integer DEFAULT 0 NOT NULL
);

CREATE TABLE "disputes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"order_id" text NOT NULL,
	"provider" text NOT NULL,
	"provider_dispute_id" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"funds_withdrawn" boolean DEFAULT false NOT NULL,
	"opened_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "entitlements" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"order_id" text NOT NULL,
	"product_id" text NOT NULL,
	"offer_version_id" text NOT NULL,
	"asset_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"revoked_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "ledger_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"period" text NOT NULL,
	"kind" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"label" text DEFAULT 'observed' NOT NULL,
	"order_id" text,
	"refund_id" text,
	"product_id" text,
	"campaign_id" text,
	"creative_id" text,
	"presenter_id" text,
	"job_id" text,
	"allocation_rule" text,
	"memo" text DEFAULT '' NOT NULL,
	"dedupe_key" text NOT NULL,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "orders" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"number" text NOT NULL,
	"public_token" text NOT NULL,
	"intent_key" text NOT NULL,
	"product_id" text NOT NULL,
	"offer_version_id" text NOT NULL,
	"landing_page_id" text,
	"landing_page_version_id" text,
	"link_id" text,
	"click_id" text,
	"campaign_id" text,
	"creative_id" text,
	"checkout_expires_at" timestamp with time zone,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"refunded_minor" integer DEFAULT 0 NOT NULL,
	"disputed" boolean DEFAULT false NOT NULL,
	"provider" text NOT NULL,
	"provider_account" text,
	"provider_session_id" text,
	"provider_payment_id" text,
	"provider_charge_id" text,
	"checkout_url" text,
	"customer_email" text,
	"fee_minor" integer,
	"fee_label" text DEFAULT 'modeled' NOT NULL,
	"session_id" text,
	"consent_state" text DEFAULT 'unset' NOT NULL,
	"is_test" boolean DEFAULT false NOT NULL,
	"is_demo" boolean DEFAULT false NOT NULL,
	"placed_by_member" boolean DEFAULT false NOT NULL,
	"paid_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "payment_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text,
	"provider" text NOT NULL,
	"provider_account" text,
	"signed_workspace_id" text,
	"provider_event_id" text NOT NULL,
	"type" text NOT NULL,
	"livemode" boolean DEFAULT false NOT NULL,
	"payload" jsonb NOT NULL,
	"signature_verified" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'received' NOT NULL,
	"deliveries" integer DEFAULT 1 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"order_id" text,
	"error" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);

CREATE TABLE "refunds" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"order_id" text NOT NULL,
	"provider" text NOT NULL,
	"provider_refund_id" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"provider_created_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "seller_feed_records" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"connected_account_id" text,
	"product_id" text NOT NULL,
	"reference_id" text NOT NULL,
	"link_id" text,
	"kind" text DEFAULT 'commission' NOT NULL,
	"status" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "access_log" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text,
	"actor_type" text NOT NULL,
	"actor_id" text,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"action" text NOT NULL,
	"decision" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "activity_log" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text,
	"workflow" text DEFAULT 'system' NOT NULL,
	"action" text NOT NULL,
	"subject_type" text,
	"subject_id" text,
	"summary" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"order_id" text,
	"campaign_id" text,
	"product_id" text,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "activity_log_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "ai_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"model_version" text,
	"purpose" text NOT NULL,
	"workflow" text DEFAULT 'system' NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"cost_micros" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"job_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "ai_usage" (
	"workspace_id" text NOT NULL,
	"period" text NOT NULL,
	"spend_micros" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_usage_workspace_id_period_pk" PRIMARY KEY("workspace_id","period")
);

CREATE TABLE "approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"content_hash" text NOT NULL,
	"binding" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"cost_minor" integer,
	"note" text,
	"expired_reason" text,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone
);

CREATE TABLE "attention_items" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"code" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"action_label" text NOT NULL,
	"action_href" text NOT NULL,
	"subject_type" text,
	"subject_id" text,
	"campaign_id" text,
	"product_id" text,
	"dedupe_key" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" text
);

CREATE TABLE "blobs" (
	"key" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"content" "bytea" NOT NULL,
	"byte_size" integer NOT NULL,
	"mime" text NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "budgets" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"period" text NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"cap_minor" integer NOT NULL,
	"fixed_minor" integer DEFAULT 0 NOT NULL,
	"reserved_minor" integer DEFAULT 0 NOT NULL,
	"spent_minor" integer DEFAULT 0 NOT NULL,
	"approved_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "cost_reservations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"budget_id" text NOT NULL,
	"task_key" text NOT NULL,
	"purpose" text NOT NULL,
	"provider" text,
	"estimate_max_minor" integer NOT NULL,
	"actual_minor" integer,
	"status" text DEFAULT 'active' NOT NULL,
	"quote" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"campaign_id" text,
	"creative_id" text,
	"presenter_id" text,
	"job_id" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);

CREATE TABLE "decisions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"scope" text NOT NULL,
	"subject_type" text,
	"subject_id" text,
	"question" text NOT NULL,
	"decision" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cost_minor" integer,
	"rollback_ref" text,
	"decided_by" text NOT NULL,
	"proposed_by" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "dependencies" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"dependent_type" text NOT NULL,
	"dependent_id" text NOT NULL,
	"depends_on_type" text NOT NULL,
	"depends_on_id" text NOT NULL,
	"depends_on_key" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "holds" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"reason_code" text NOT NULL,
	"reason" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"caused_by_type" text,
	"caused_by_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"released_by" text,
	"release_note" text
);

CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text,
	"type" text NOT NULL,
	"task_key" text NOT NULL,
	"category" text DEFAULT 'marketing' NOT NULL,
	"workflow" text DEFAULT 'system' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"locked_by" text,
	"locked_until" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"result" jsonb,
	"error" text,
	"hold_reason" text,
	"cost_reservation_id" text,
	"action_owner" text DEFAULT 'system' NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "jobs_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);

CREATE TABLE "preview_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"product_id" text NOT NULL,
	"offer_version_id" text,
	"campaign_id" text,
	"presenter_choice" text NOT NULL,
	"primary_outcome" text DEFAULT 'sales' NOT NULL,
	"budget_cap_minor" integer,
	"name" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"current_step" text,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"plan" jsonb,
	"tick" integer DEFAULT 0 NOT NULL,
	"last_job_id" text,
	"tick_claim" text,
	"stop_reason" text,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);

CREATE TABLE "simulator_records" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE "automation_scopes" ADD CONSTRAINT "automation_scopes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "connected_accounts" ADD CONSTRAINT "connected_accounts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "invites" ADD CONSTRAINT "invites_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "rights_grants" ADD CONSTRAINT "rights_grants_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_active_workspace_id_workspaces_id_fk" FOREIGN KEY ("active_workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "assets" ADD CONSTRAINT "assets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "claim_evidence" ADD CONSTRAINT "claim_evidence_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "claim_evidence" ADD CONSTRAINT "claim_evidence_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "claim_evidence" ADD CONSTRAINT "claim_evidence_source_version_id_source_versions_id_fk" FOREIGN KEY ("source_version_id") REFERENCES "public"."source_versions"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "claims" ADD CONSTRAINT "claims_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "claims" ADD CONSTRAINT "claims_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "concepts" ADD CONSTRAINT "concepts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "concepts" ADD CONSTRAINT "concepts_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "conflicts" ADD CONSTRAINT "conflicts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "conflicts" ADD CONSTRAINT "conflicts_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "demand_signals" ADD CONSTRAINT "demand_signals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "demand_signals" ADD CONSTRAINT "demand_signals_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "offer_versions" ADD CONSTRAINT "offer_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "offer_versions" ADD CONSTRAINT "offer_versions_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "products" ADD CONSTRAINT "products_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "request_evidence" ADD CONSTRAINT "request_evidence_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "request_evidence" ADD CONSTRAINT "request_evidence_theme_id_request_themes_id_fk" FOREIGN KEY ("theme_id") REFERENCES "public"."request_themes"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "request_themes" ADD CONSTRAINT "request_themes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "signups" ADD CONSTRAINT "signups_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "signups" ADD CONSTRAINT "signups_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "source_segments" ADD CONSTRAINT "source_segments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "source_segments" ADD CONSTRAINT "source_segments_source_version_id_source_versions_id_fk" FOREIGN KEY ("source_version_id") REFERENCES "public"."source_versions"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "source_versions" ADD CONSTRAINT "source_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "source_versions" ADD CONSTRAINT "source_versions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "sources" ADD CONSTRAINT "sources_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "sources" ADD CONSTRAINT "sources_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_presenter_id_presenters_id_fk" FOREIGN KEY ("presenter_id") REFERENCES "public"."presenters"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "creatives" ADD CONSTRAINT "creatives_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "creatives" ADD CONSTRAINT "creatives_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "presenter_generations" ADD CONSTRAINT "presenter_generations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "presenter_versions" ADD CONSTRAINT "presenter_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "presenter_versions" ADD CONSTRAINT "presenter_versions_presenter_id_presenters_id_fk" FOREIGN KEY ("presenter_id") REFERENCES "public"."presenters"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "presenters" ADD CONSTRAINT "presenters_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "quality_reviews" ADD CONSTRAINT "quality_reviews_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "renders" ADD CONSTRAINT "renders_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "renders" ADD CONSTRAINT "renders_creative_id_creatives_id_fk" FOREIGN KEY ("creative_id") REFERENCES "public"."creatives"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_revisions" ADD CONSTRAINT "script_revisions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_revisions" ADD CONSTRAINT "script_revisions_creative_id_creatives_id_fk" FOREIGN KEY ("creative_id") REFERENCES "public"."creatives"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "platform_metrics" ADD CONSTRAINT "platform_metrics_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "platform_metrics" ADD CONSTRAINT "platform_metrics_publication_id_publications_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."publications"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "publications" ADD CONSTRAINT "publications_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "publications" ADD CONSTRAINT "publications_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "publications" ADD CONSTRAINT "publications_creative_id_creatives_id_fk" FOREIGN KEY ("creative_id") REFERENCES "public"."creatives"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "reply_drafts" ADD CONSTRAINT "reply_drafts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "attributions" ADD CONSTRAINT "attributions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "clicks" ADD CONSTRAINT "clicks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "clicks" ADD CONSTRAINT "clicks_link_id_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."links"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "events" ADD CONSTRAINT "events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_landing_page_id_landing_pages_id_fk" FOREIGN KEY ("landing_page_id") REFERENCES "public"."landing_pages"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "landing_page_versions" ADD CONSTRAINT "landing_page_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "landing_page_versions" ADD CONSTRAINT "landing_page_versions_landing_page_id_landing_pages_id_fk" FOREIGN KEY ("landing_page_id") REFERENCES "public"."landing_pages"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "landing_pages" ADD CONSTRAINT "landing_pages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "links" ADD CONSTRAINT "links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "session_clicks" ADD CONSTRAINT "session_clicks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "session_clicks" ADD CONSTRAINT "session_clicks_session_id_visitor_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."visitor_sessions"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "visitor_sessions" ADD CONSTRAINT "visitor_sessions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_entitlement_id_entitlements_id_fk" FOREIGN KEY ("entitlement_id") REFERENCES "public"."entitlements"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "entitlements" ADD CONSTRAINT "entitlements_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "entitlements" ADD CONSTRAINT "entitlements_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "orders" ADD CONSTRAINT "orders_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "seller_feed_records" ADD CONSTRAINT "seller_feed_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "access_log" ADD CONSTRAINT "access_log_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "activity_log" ADD CONSTRAINT "activity_log_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "attention_items" ADD CONSTRAINT "attention_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "blobs" ADD CONSTRAINT "blobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "holds" ADD CONSTRAINT "holds_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "preview_runs" ADD CONSTRAINT "preview_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "simulator_records" ADD CONSTRAINT "simulator_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
CREATE INDEX "automation_scopes_ws_idx" ON "automation_scopes" USING btree ("workspace_id","action","status");
CREATE INDEX "connected_accounts_ws_idx" ON "connected_accounts" USING btree ("workspace_id","provider");
CREATE UNIQUE INDEX "connected_accounts_identity_uq" ON "connected_accounts" USING btree ("workspace_id","provider","kind","external_ref","platform");
CREATE UNIQUE INDEX "invites_token_uq" ON "invites" USING btree ("token_hash");
CREATE UNIQUE INDEX "invites_pending_uq" ON "invites" USING btree ("workspace_id","email") WHERE accepted_at is null;
CREATE INDEX "memberships_user_idx" ON "memberships" USING btree ("user_id");
CREATE INDEX "rights_grants_ws_idx" ON "rights_grants" USING btree ("workspace_id","subject_type","subject_id");
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");
CREATE UNIQUE INDEX "users_email_uq" ON "users" USING btree ("email");
CREATE UNIQUE INDEX "workspaces_slug_uq" ON "workspaces" USING btree ("slug");
CREATE INDEX "assets_ws_product_idx" ON "assets" USING btree ("workspace_id","product_id","kind");
CREATE INDEX "claim_evidence_claim_idx" ON "claim_evidence" USING btree ("claim_id");
CREATE INDEX "claims_product_idx" ON "claims" USING btree ("workspace_id","product_id");
CREATE UNIQUE INDEX "concepts_product_uq" ON "concepts" USING btree ("product_id");
CREATE UNIQUE INDEX "concepts_sample_slug_uq" ON "concepts" USING btree ("sample_slug");
CREATE INDEX "conflicts_product_idx" ON "conflicts" USING btree ("workspace_id","product_id","status");
CREATE INDEX "demand_signals_product_idx" ON "demand_signals" USING btree ("workspace_id","product_id","kind");
CREATE UNIQUE INDEX "offer_versions_no_uq" ON "offer_versions" USING btree ("product_id","version_no");
CREATE UNIQUE INDEX "products_ws_slug_uq" ON "products" USING btree ("workspace_id","slug");
CREATE INDEX "request_evidence_theme_idx" ON "request_evidence" USING btree ("workspace_id","theme_id");
CREATE INDEX "request_themes_ws_idx" ON "request_themes" USING btree ("workspace_id");
CREATE UNIQUE INDEX "signups_product_email_uq" ON "signups" USING btree ("product_id","email");
CREATE INDEX "source_segments_version_idx" ON "source_segments" USING btree ("source_version_id","ordinal");
CREATE UNIQUE INDEX "source_versions_no_uq" ON "source_versions" USING btree ("source_id","version_no");
CREATE INDEX "sources_product_idx" ON "sources" USING btree ("workspace_id","product_id");
CREATE UNIQUE INDEX "assignments_pair_uq" ON "assignments" USING btree ("workspace_id","presenter_id","product_id");
CREATE UNIQUE INDEX "campaigns_ws_code_uq" ON "campaigns" USING btree ("workspace_id","code");
CREATE INDEX "campaigns_product_idx" ON "campaigns" USING btree ("workspace_id","product_id");
CREATE UNIQUE INDEX "creatives_campaign_code_uq" ON "creatives" USING btree ("campaign_id","code");
CREATE UNIQUE INDEX "pgen_idem_uq" ON "presenter_generations" USING btree ("workspace_id","provider","idempotency_key");
CREATE UNIQUE INDEX "pgen_attempt_uq" ON "presenter_generations" USING btree ("workspace_id","output_key","attempt_no");
CREATE INDEX "pgen_request_idx" ON "presenter_generations" USING btree ("provider","provider_request_id");
CREATE INDEX "pgen_version_idx" ON "presenter_generations" USING btree ("workspace_id","presenter_version_id");
CREATE UNIQUE INDEX "presenter_versions_no_uq" ON "presenter_versions" USING btree ("presenter_id","revision_no");
CREATE UNIQUE INDEX "presenters_ws_code_uq" ON "presenters" USING btree ("workspace_id","code");
CREATE INDEX "quality_reviews_creative_idx" ON "quality_reviews" USING btree ("workspace_id","creative_id");
CREATE INDEX "renders_creative_idx" ON "renders" USING btree ("workspace_id","creative_id");
CREATE UNIQUE INDEX "script_revisions_no_uq" ON "script_revisions" USING btree ("creative_id","revision_no");
CREATE INDEX "platform_metrics_pub_idx" ON "platform_metrics" USING btree ("workspace_id","publication_id","captured_at");
CREATE UNIQUE INDEX "publications_idem_uq" ON "publications" USING btree ("workspace_id","idempotency_key");
CREATE INDEX "publications_campaign_idx" ON "publications" USING btree ("workspace_id","campaign_id");
CREATE INDEX "publications_status_idx" ON "publications" USING btree ("workspace_id","status");
CREATE INDEX "reply_drafts_ws_idx" ON "reply_drafts" USING btree ("workspace_id","campaign_id");
CREATE UNIQUE INDEX "attributions_order_uq" ON "attributions" USING btree ("order_id");
CREATE INDEX "attributions_creative_idx" ON "attributions" USING btree ("workspace_id","creative_id");
CREATE INDEX "clicks_link_time_idx" ON "clicks" USING btree ("workspace_id","link_id","occurred_at");
CREATE UNIQUE INDEX "events_client_uq" ON "events" USING btree ("workspace_id","client_event_id");
CREATE INDEX "events_page_type_idx" ON "events" USING btree ("workspace_id","landing_page_id","type","occurred_at");
CREATE INDEX "events_session_idx" ON "events" USING btree ("session_id");
CREATE INDEX "experiments_page_idx" ON "experiments" USING btree ("workspace_id","landing_page_id","status");
CREATE UNIQUE INDEX "landing_page_versions_no_uq" ON "landing_page_versions" USING btree ("landing_page_id","version_no");
CREATE UNIQUE INDEX "landing_pages_slug_uq" ON "landing_pages" USING btree ("slug");
CREATE UNIQUE INDEX "links_slug_uq" ON "links" USING btree ("slug");
CREATE INDEX "links_campaign_idx" ON "links" USING btree ("workspace_id","campaign_id");
CREATE UNIQUE INDEX "session_clicks_uq" ON "session_clicks" USING btree ("session_id","click_id");
CREATE UNIQUE INDEX "visitor_sessions_token_uq" ON "visitor_sessions" USING btree ("token_hash");
CREATE INDEX "visitor_sessions_page_idx" ON "visitor_sessions" USING btree ("workspace_id","landing_page_id","started_at");
CREATE UNIQUE INDEX "deliveries_token_uq" ON "deliveries" USING btree ("token_hash");
CREATE INDEX "deliveries_entitlement_idx" ON "deliveries" USING btree ("workspace_id","entitlement_id");
CREATE UNIQUE INDEX "deliveries_initial_uq" ON "deliveries" USING btree ("entitlement_id") WHERE kind = 'initial';
CREATE UNIQUE INDEX "disputes_provider_uq" ON "disputes" USING btree ("workspace_id","provider","provider_dispute_id");
CREATE UNIQUE INDEX "entitlements_order_version_uq" ON "entitlements" USING btree ("order_id","offer_version_id");
CREATE UNIQUE INDEX "ledger_dedupe_uq" ON "ledger_entries" USING btree ("workspace_id","dedupe_key");
CREATE INDEX "ledger_period_idx" ON "ledger_entries" USING btree ("workspace_id","period","kind");
CREATE INDEX "ledger_order_idx" ON "ledger_entries" USING btree ("order_id");
CREATE UNIQUE INDEX "orders_ws_number_uq" ON "orders" USING btree ("workspace_id","number");
CREATE UNIQUE INDEX "orders_public_token_uq" ON "orders" USING btree ("public_token");
CREATE UNIQUE INDEX "orders_intent_uq" ON "orders" USING btree ("workspace_id","intent_key");
CREATE UNIQUE INDEX "orders_provider_session_uq" ON "orders" USING btree ("provider","provider_session_id");
CREATE INDEX "orders_payment_idx" ON "orders" USING btree ("provider","provider_payment_id");
CREATE INDEX "orders_status_idx" ON "orders" USING btree ("workspace_id","status","paid_at");
CREATE UNIQUE INDEX "payment_events_provider_event_uq" ON "payment_events" USING btree ("provider","provider_event_id");
CREATE INDEX "payment_events_order_idx" ON "payment_events" USING btree ("order_id");
CREATE INDEX "payment_events_status_idx" ON "payment_events" USING btree ("status","received_at");
CREATE UNIQUE INDEX "refunds_provider_uq" ON "refunds" USING btree ("workspace_id","provider","provider_refund_id");
CREATE INDEX "refunds_order_idx" ON "refunds" USING btree ("workspace_id","order_id");
CREATE UNIQUE INDEX "seller_feed_ref_uq" ON "seller_feed_records" USING btree ("workspace_id","product_id","reference_id");
CREATE INDEX "access_log_ws_idx" ON "access_log" USING btree ("workspace_id","created_at");
CREATE INDEX "access_log_res_idx" ON "access_log" USING btree ("resource_type","resource_id");
CREATE INDEX "activity_ws_time_idx" ON "activity_log" USING btree ("workspace_id","created_at");
CREATE INDEX "activity_order_idx" ON "activity_log" USING btree ("workspace_id","order_id");
CREATE INDEX "activity_subject_idx" ON "activity_log" USING btree ("workspace_id","subject_type","subject_id");
CREATE INDEX "ai_requests_ws_idx" ON "ai_requests" USING btree ("workspace_id","created_at");
CREATE INDEX "approvals_subject_idx" ON "approvals" USING btree ("workspace_id","subject_type","subject_id","status");
CREATE UNIQUE INDEX "approvals_live_uq" ON "approvals" USING btree ("workspace_id","subject_type","subject_id") WHERE status in ('requested', 'approved');
CREATE UNIQUE INDEX "attention_dedupe_uq" ON "attention_items" USING btree ("workspace_id","dedupe_key");
CREATE INDEX "attention_open_idx" ON "attention_items" USING btree ("workspace_id","status","kind");
CREATE INDEX "blobs_ws_idx" ON "blobs" USING btree ("workspace_id");
CREATE UNIQUE INDEX "budgets_ws_period_uq" ON "budgets" USING btree ("workspace_id","period");
CREATE UNIQUE INDEX "cost_reservations_task_uq" ON "cost_reservations" USING btree ("workspace_id","task_key");
CREATE INDEX "cost_reservations_budget_idx" ON "cost_reservations" USING btree ("budget_id","status");
CREATE INDEX "decisions_ws_idx" ON "decisions" USING btree ("workspace_id","scope","decided_at");
CREATE UNIQUE INDEX "decisions_weekly_uq" ON "decisions" USING btree ("workspace_id","scope","subject_id") WHERE scope = 'weekly_review';
CREATE UNIQUE INDEX "dependencies_uq" ON "dependencies" USING btree ("workspace_id","dependent_type","dependent_id","depends_on_type","depends_on_id","depends_on_key");
CREATE INDEX "dependencies_reverse_idx" ON "dependencies" USING btree ("workspace_id","depends_on_type","depends_on_id","depends_on_key");
CREATE INDEX "holds_subject_idx" ON "holds" USING btree ("workspace_id","subject_type","subject_id","status");
CREATE INDEX "holds_cause_idx" ON "holds" USING btree ("workspace_id","caused_by_type","caused_by_id","status");
CREATE UNIQUE INDEX "holds_active_uq" ON "holds" USING btree ("workspace_id","subject_type","subject_id","reason_code",coalesce("caused_by_type", ''),coalesce("caused_by_id", '')) WHERE status = 'active';
CREATE UNIQUE INDEX "jobs_task_key_uq" ON "jobs" USING btree ("task_key");
CREATE INDEX "jobs_claim_idx" ON "jobs" USING btree ("status","run_at","priority");
CREATE INDEX "jobs_ws_idx" ON "jobs" USING btree ("workspace_id","status");
CREATE INDEX "preview_runs_ws_idx" ON "preview_runs" USING btree ("workspace_id","created_at");
CREATE INDEX "preview_runs_campaign_idx" ON "preview_runs" USING btree ("workspace_id","campaign_id");
CREATE UNIQUE INDEX "simulator_records_key_uq" ON "simulator_records" USING btree ("workspace_id","provider","kind","key");
CREATE INDEX "simulator_records_kind_idx" ON "simulator_records" USING btree ("workspace_id","provider","kind");
