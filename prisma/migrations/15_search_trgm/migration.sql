-- Chat search ("contains" / ILIKE '%word%') on message text and chat titles used a full table scan.
-- Trigram GIN indexes let Postgres answer those queries from the index.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "messages_content_trgm_idx" ON "messages" USING GIN ("content" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "conversations_title_trgm_idx" ON "conversations" USING GIN ("title" gin_trgm_ops);
