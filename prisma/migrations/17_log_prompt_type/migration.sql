-- The prompt type (pgvector) each request matched, shown in the admin request list
ALTER TABLE "llm_request_logs" ADD COLUMN "promptType" TEXT;
ALTER TABLE "llm_request_logs" ADD COLUMN "promptTypeSimilarity" DOUBLE PRECISION;
ALTER TABLE "llm_request_logs" ADD COLUMN "promptTypeRouted" BOOLEAN NOT NULL DEFAULT false;
