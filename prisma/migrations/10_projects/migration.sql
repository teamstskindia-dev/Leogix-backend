-- Projects: folders of chats with their own instructions and files (like Claude / ChatGPT Projects)
CREATE TABLE "projects" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "instructions" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "projects_userId_updatedAt_idx" ON "projects"("userId", "updatedAt");
ALTER TABLE "projects" ADD CONSTRAINT "projects_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A chat can sit in one project; deleting the project keeps the chat
ALTER TABLE "conversations" ADD COLUMN "projectId" TEXT;
CREATE INDEX "conversations_projectId_updatedAt_idx" ON "conversations"("projectId", "updatedAt");
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Project knowledge files are attachments that belong to a project instead of a message
ALTER TABLE "attachments" ADD COLUMN "projectId" TEXT;
CREATE INDEX "attachments_projectId_idx" ON "attachments"("projectId");
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Same as the other tables: no access through Supabase's public API
ALTER TABLE "projects" ENABLE ROW LEVEL SECURITY;
