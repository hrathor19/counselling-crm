-- After-call feedback popup.
--
-- All additive and nullable / defaulted, so the running code never notices:
-- ADD COLUMN with a constant default is metadata-only on Postgres 11+, so
-- neither statement rewrites "User" or the 700k-row "CallLog".
--
-- Columns inherit the table's existing owner and grants, so there is no
-- ownership step here (that trap only bites NEW tables).

ALTER TABLE "User"    ADD COLUMN IF NOT EXISTS "postCallPopup" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "CallLog" ADD COLUMN IF NOT EXISTS "feedbackPromptAt"       TIMESTAMP(3);
ALTER TABLE "CallLog" ADD COLUMN IF NOT EXISTS "feedbackPromptClosedAt" TIMESTAMP(3);
ALTER TABLE "CallLog" ADD COLUMN IF NOT EXISTS "feedbackPromptOutcome"  TEXT;

-- On production, build this one by hand with CREATE INDEX CONCURRENTLY first
-- (CallLog is ~700k rows and a plain CREATE INDEX locks it against the dialer
-- webhook while it builds). This IF NOT EXISTS form is then a no-op there.
CREATE INDEX IF NOT EXISTS "CallLog_agentId_feedbackPromptAt_idx"
  ON "CallLog" ("agentId", "feedbackPromptAt");
