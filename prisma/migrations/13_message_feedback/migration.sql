-- Thumbs up / down on assistant replies (model MessageFeedback in schema.prisma). The model was in
-- the schema but no migration created the table, so saving feedback failed (found 28 Nov 2026).
-- IF NOT EXISTS: safe on a database where the table was created by hand.
CREATE TABLE IF NOT EXISTS "message_feedback" (
    "messageId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "rating" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "message_feedback_pkey" PRIMARY KEY ("messageId"),
    CONSTRAINT "message_feedback_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "message_feedback_rating_createdAt_idx" ON "message_feedback"("rating", "createdAt");
-- Same as the other tables: no access through Supabase's public API
ALTER TABLE "message_feedback" ENABLE ROW LEVEL SECURITY;
