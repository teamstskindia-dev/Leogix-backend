-- Long-chat memory: running summary of messages older than the client's history window
ALTER TABLE "conversations" ADD COLUMN "summary" TEXT;
ALTER TABLE "conversations" ADD COLUMN "summarizedCount" INTEGER NOT NULL DEFAULT 0;
