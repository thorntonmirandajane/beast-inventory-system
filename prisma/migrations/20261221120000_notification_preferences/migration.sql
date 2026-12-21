-- Per-user, per-type notification preferences, replacing the two ad-hoc
-- boolean columns on users.
--
-- Idempotent throughout, matching the convention in this folder.

CREATE TABLE IF NOT EXISTS "notification_preferences" (
  "id"        TEXT NOT NULL,
  "userId"    TEXT NOT NULL,
  "type"      "NotificationType" NOT NULL,
  "enabled"   BOOLEAN NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "notification_preferences_userId_type_key"
  ON "notification_preferences"("userId", "type");
CREATE INDEX IF NOT EXISTS "notification_preferences_type_enabled_idx"
  ON "notification_preferences"("type", "enabled");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notification_preferences_userId_fkey') THEN
    ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Carry the old flags across, preserving exactly who is notified today.
--
-- The old rule was: if anyone has the flag ticked, only they are notified;
-- if nobody has it, it falls back to every eligible role. So where somebody
-- has ticked it, write an explicit true for them and an explicit false for
-- everyone else eligible — otherwise the new per-type default (on, for the
-- eligible roles) would silently widen it to the whole team. Where nobody has
-- ticked it, write nothing and let the default stand in for the old fallback.
DO $$
DECLARE
  has_po_flag  BOOLEAN;
  has_sc_flag  BOOLEAN;
BEGIN
  -- Guarded so a re-run after the columns are dropped is a no-op.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'users' AND column_name = 'notifyOnPOReview'
  ) THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM users WHERE "notifyOnPOReview")' INTO has_po_flag;
    IF has_po_flag THEN
      EXECUTE $q$
        INSERT INTO "notification_preferences" ("id", "userId", "type", "enabled", "createdAt", "updatedAt")
        SELECT md5(random()::text || id), id, 'PO_NEEDS_APPROVAL', "notifyOnPOReview", NOW(), NOW()
          FROM users WHERE role = 'ADMIN'
        ON CONFLICT ("userId", "type") DO NOTHING
      $q$;
    END IF;

    EXECUTE 'SELECT EXISTS (SELECT 1 FROM users WHERE "notifyOnSpotCheck")' INTO has_sc_flag;
    IF has_sc_flag THEN
      EXECUTE $q$
        INSERT INTO "notification_preferences" ("id", "userId", "type", "enabled", "createdAt", "updatedAt")
        SELECT md5(random()::text || id), id, 'SPOT_CHECK_REQUEST', "notifyOnSpotCheck", NOW(), NOW()
          FROM users WHERE role IN ('ADMIN', 'MANAGER')
        ON CONFLICT ("userId", "type") DO NOTHING
      $q$;
    END IF;
  END IF;
END $$;

-- The flags are now rows above, so the columns go.
ALTER TABLE "users" DROP COLUMN IF EXISTS "notifyOnPOReview";
ALTER TABLE "users" DROP COLUMN IF EXISTS "notifyOnSpotCheck";
