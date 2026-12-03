CREATE TABLE "invoice_counters" (
	"tenant_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"last_seq" integer NOT NULL,
	CONSTRAINT "invoice_counters_tenant_id_year_pk" PRIMARY KEY("tenant_id","year")
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"number" text NOT NULL,
	"year" integer NOT NULL,
	"seq" integer NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"customer_name" text NOT NULL,
	"customer_tax_id" text NOT NULL,
	"customer_address" text,
	"seller" jsonb NOT NULL,
	"receipt_number" text,
	"paid_at" timestamp with time zone,
	"payment_method" text,
	"lines" jsonb NOT NULL,
	"vat" jsonb NOT NULL,
	"total_ht" bigint NOT NULL,
	"total_vat" bigint NOT NULL,
	"total_ttc" bigint NOT NULL,
	"stamp" bigint DEFAULT 0 NOT NULL,
	"total_due" bigint NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_order_idx" ON "invoices" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_tenant_number_idx" ON "invoices" USING btree ("tenant_id","number");--> statement-breakpoint
CREATE INDEX "invoices_branch_issued_idx" ON "invoices" USING btree ("branch_id","issued_at");