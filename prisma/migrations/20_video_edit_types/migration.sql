-- Video edit types (src/videos/prompt-types/video-edit-type-catalog.ts): the kinds of change asked
-- for in a clip Leo made, each with the way it is made (route) and an embedding (pgvector), plus the
-- edit models' scores for the changes the edit model makes. Kept in step with the catalog on
-- startup by VideoPromptTypeService, after the video models (video_models) it refers to.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE "video_edit_types" (
    "id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "examples" TEXT[],
    "needs" JSONB NOT NULL DEFAULT '{}',
    "embedding" vector(1536),
    "embeddingModel" TEXT,
    "textHash" TEXT NOT NULL,
    "dataHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "video_edit_types_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "video_edit_type_models" (
    "editTypeId" INTEGER NOT NULL,
    "modelId" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "video_edit_type_models_pkey" PRIMARY KEY ("editTypeId","modelId")
);

CREATE INDEX "video_edit_type_models_modelId_idx" ON "video_edit_type_models"("modelId");

ALTER TABLE "video_edit_type_models" ADD CONSTRAINT "video_edit_type_models_editTypeId_fkey" FOREIGN KEY ("editTypeId") REFERENCES "video_edit_types"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "video_edit_type_models" ADD CONSTRAINT "video_edit_type_models_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "video_models"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Server-side only, like the other catalog tables (no policies: only the service role reads them)
ALTER TABLE "video_edit_types" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "video_edit_type_models" ENABLE ROW LEVEL SECURITY;
