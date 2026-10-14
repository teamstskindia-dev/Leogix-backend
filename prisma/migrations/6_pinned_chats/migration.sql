-- Chats pinned to the top of the sidebar
ALTER TABLE "conversations" ADD COLUMN "pinnedAt" TIMESTAMP(3);
