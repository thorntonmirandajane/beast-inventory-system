-- New enum values only.
--
-- Deliberately alone in its own migration: Postgres refuses to USE a value
-- added to an enum in the same transaction that added it ("unsafe use of new
-- value of enum type"). Prisma runs each migration file in its own
-- transaction, so the column default that references IN_REVIEW has to live in
-- the migration that follows this one.

ALTER TYPE "POStatus" ADD VALUE IF NOT EXISTS 'IN_REVIEW';
ALTER TYPE "POStatus" ADD VALUE IF NOT EXISTS 'READY_TO_SEND';

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PO_NEEDS_APPROVAL';
