-- New value on an existing enum, alone in its own migration: Postgres refuses
-- to USE a value in the same transaction that added it, and the migration that
-- follows inserts rows carrying it.

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'SPOT_CHECK_REQUEST';
