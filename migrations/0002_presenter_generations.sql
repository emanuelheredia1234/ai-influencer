-- Presenter video generations (realistic AI presenter). Written by hand: 0001 is already applied in production.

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

ALTER TABLE "presenter_generations" ADD CONSTRAINT "presenter_generations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
CREATE UNIQUE INDEX "pgen_idem_uq" ON "presenter_generations" USING btree ("workspace_id","provider","idempotency_key");
CREATE UNIQUE INDEX "pgen_attempt_uq" ON "presenter_generations" USING btree ("workspace_id","output_key","attempt_no");
CREATE INDEX "pgen_request_idx" ON "presenter_generations" USING btree ("provider","provider_request_id");
CREATE INDEX "pgen_version_idx" ON "presenter_generations" USING btree ("workspace_id","presenter_version_id");
