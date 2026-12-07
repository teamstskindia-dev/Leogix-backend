-- Videos being made by the provider, so a restart or crash resumes them (see schema.prisma)
CREATE TABLE "video_jobs" (
    "messageId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "providerJobId" TEXT,
    "modelId" TEXT,
    "seconds" INTEGER,
    "gif" BOOLEAN NOT NULL DEFAULT false,
    "prompt" TEXT,
    "reply" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "video_jobs_pkey" PRIMARY KEY ("messageId")
);
CREATE INDEX "video_jobs_status_heartbeatAt_idx" ON "video_jobs"("status", "heartbeatAt");
ALTER TABLE "video_jobs" ADD CONSTRAINT "video_jobs_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Not reachable through Supabase's REST API (see 4_enable_rls)
ALTER TABLE "video_jobs" ENABLE ROW LEVEL SECURITY;
