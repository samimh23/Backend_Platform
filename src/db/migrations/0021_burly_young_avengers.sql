ALTER TABLE "sales_orders" ADD COLUMN "opened_by" uuid;--> statement-breakpoint
ALTER TABLE "sales_orders" ADD COLUMN "closed_by" uuid;--> statement-breakpoint
-- Tickets synced before this column existed: take the staff from the stored events.
UPDATE "sales_orders" o SET "opened_by" = e."staff_id"
FROM "events" e
WHERE e."entity_id" = o."id" AND e."type" = 'order.opened' AND e."staff_id" IS NOT NULL AND o."opened_by" IS NULL;--> statement-breakpoint
UPDATE "sales_orders" o SET "closed_by" = e."staff_id"
FROM "events" e
WHERE e."entity_id" = o."id" AND e."type" = 'order.closed' AND e."staff_id" IS NOT NULL AND o."closed_by" IS NULL;
