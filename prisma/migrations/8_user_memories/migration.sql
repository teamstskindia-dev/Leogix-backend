-- What the assistant remembers about each user across chats
CREATE TABLE "user_memories" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "user_memories_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "user_memories_userId_createdAt_idx" ON "user_memories"("userId", "createdAt");
ALTER TABLE "user_memories" ADD CONSTRAINT "user_memories_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Same as the other tables: no access through Supabase's public API
ALTER TABLE "user_memories" ENABLE ROW LEVEL SECURITY;
