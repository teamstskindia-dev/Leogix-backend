-- Video prompt types for picking the video model, matched to the user's prompt with pgvector
-- (the same design as image_prompt_types / image_models, so chat, image and video models are all
-- routed from the same database)
CREATE EXTENSION IF NOT EXISTS vector;

-- Every video model Leo knows, once (the id is the key): what it is good at, price, lengths, shapes,
-- sound and its ratings; `available` is whether it is turned on and OpenRouter still lists it
CREATE TABLE "video_models" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "bestFor" TEXT NOT NULL,
    "resolution" TEXT NOT NULL,
    "usdPerSecond" DOUBLE PRECISION NOT NULL,
    "usdPerSecondAudio" DOUBLE PRECISION,
    "durations" INTEGER[],
    "aspectRatios" TEXT[],
    "seconds" INTEGER NOT NULL,
    "audio" BOOLEAN NOT NULL,
    "acceptsImage" BOOLEAN NOT NULL,
    -- Only changes an existing clip (never routed for a new one)
    "editOnly" BOOLEAN NOT NULL DEFAULT false,
    "ratings" JSONB NOT NULL DEFAULT '{}',
    "available" BOOLEAN NOT NULL DEFAULT true,
    "checkedAt" TIMESTAMP(3),
    "dataHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "video_models_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "video_prompt_types" (
    "id" INTEGER NOT NULL,
    "family" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "style" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "examples" TEXT[],
    "needs" JSONB NOT NULL DEFAULT '{}',
    "embedding" vector(1536),
    "embeddingModel" TEXT,
    "textHash" TEXT NOT NULL,
    "dataHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "video_prompt_types_pkey" PRIMARY KEY ("id")
);

-- Each type's models with their score for it (0-10), best first
CREATE TABLE "video_prompt_type_models" (
    "promptTypeId" INTEGER NOT NULL,
    "modelId" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "video_prompt_type_models_pkey" PRIMARY KEY ("promptTypeId","modelId")
);

CREATE INDEX "video_prompt_type_models_modelId_idx" ON "video_prompt_type_models"("modelId");

ALTER TABLE "video_prompt_type_models" ADD CONSTRAINT "video_prompt_type_models_promptTypeId_fkey" FOREIGN KEY ("promptTypeId") REFERENCES "video_prompt_types"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "video_prompt_type_models" ADD CONSTRAINT "video_prompt_type_models_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "video_models"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A few dozen rows: an exact scan is fast, so no vector index is needed

-- Same as the other tables: no access through Supabase's public API
ALTER TABLE "video_models" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "video_prompt_types" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "video_prompt_type_models" ENABLE ROW LEVEL SECURITY;
