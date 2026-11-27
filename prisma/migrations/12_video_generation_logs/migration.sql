-- Video generation attempts: routing, cost, time and quality check per clip (see schema.prisma)
CREATE TABLE "video_generation_logs" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "userId" TEXT,
    "conversationId" TEXT,
    "messageId" TEXT,
    "userTier" TEXT NOT NULL,
    "modelId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "routingMode" TEXT NOT NULL,
    "routeReason" TEXT NOT NULL,
    "plannerModelId" TEXT,
    "prompt" TEXT,
    "style" TEXT,
    "complexity" TEXT,
    "requestedSeconds" INTEGER NOT NULL,
    "seconds" INTEGER,
    "aspectRatio" TEXT NOT NULL,
    "audio" BOOLEAN NOT NULL DEFAULT false,
    "fromImage" BOOLEAN NOT NULL DEFAULT false,
    "estCostUsd" DOUBLE PRECISION NOT NULL,
    "actualCostUsd" DOUBLE PRECISION,
    "evalCostUsd" DOUBLE PRECISION,
    "latencyMs" INTEGER,
    "status" TEXT NOT NULL,
    "errorKind" TEXT,
    "errorDetail" TEXT,
    "evaluated" BOOLEAN NOT NULL DEFAULT false,
    "qualityScore" INTEGER,
    "qualityPassed" BOOLEAN,
    "qualityChecks" JSONB,
    "failedChecks" TEXT[],
    "retryReason" TEXT,
    "delivered" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "video_generation_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "video_generation_logs_createdAt_idx" ON "video_generation_logs"("createdAt");
CREATE INDEX "video_generation_logs_modelId_createdAt_idx" ON "video_generation_logs"("modelId", "createdAt");
CREATE INDEX "video_generation_logs_requestId_idx" ON "video_generation_logs"("requestId");
CREATE INDEX "video_generation_logs_messageId_idx" ON "video_generation_logs"("messageId");
-- Same as the other tables: no access through Supabase's public API
ALTER TABLE "video_generation_logs" ENABLE ROW LEVEL SECURITY;
