-- Image prompt types for picking the image model, matched to the user's prompt with pgvector
-- (the same design as prompt_types / prompt_type_models for text)
CREATE EXTENSION IF NOT EXISTS vector;

-- Every image model Leo knows, once (the id is the key): what it is good at, price, speed and
-- what it can do; `available` is whether OpenRouter still lists it
CREATE TABLE "image_models" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "bestFor" TEXT NOT NULL,
    "benchmarkName" TEXT,
    "substituteFor" TEXT,
    "substituteReason" TEXT,
    "estCostUsd" DOUBLE PRECISION NOT NULL,
    "costEstimated" BOOLEAN NOT NULL DEFAULT false,
    "seconds" INTEGER NOT NULL,
    "acceptsImages" BOOLEAN NOT NULL,
    "transparent" BOOLEAN NOT NULL DEFAULT false,
    "aspectRatios" TEXT[],
    "params" JSONB NOT NULL DEFAULT '{}',
    "available" BOOLEAN NOT NULL DEFAULT true,
    "checkedAt" TIMESTAMP(3),
    "dataHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "image_models_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "image_prompt_types" (
    "id" INTEGER NOT NULL,
    "family" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "style" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "examples" TEXT[],
    "embedding" vector(1536),
    "embeddingModel" TEXT,
    "textHash" TEXT NOT NULL,
    "dataHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "image_prompt_types_pkey" PRIMARY KEY ("id")
);

-- Each type's models with their benchmark score; the top five (recommended) carry a percentage
CREATE TABLE "image_prompt_type_models" (
    "promptTypeId" INTEGER NOT NULL,
    "modelId" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "weight" INTEGER NOT NULL,
    "recommended" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "image_prompt_type_models_pkey" PRIMARY KEY ("promptTypeId","modelId")
);

CREATE INDEX "image_prompt_type_models_modelId_idx" ON "image_prompt_type_models"("modelId");

ALTER TABLE "image_prompt_type_models" ADD CONSTRAINT "image_prompt_type_models_promptTypeId_fkey" FOREIGN KEY ("promptTypeId") REFERENCES "image_prompt_types"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "image_prompt_type_models" ADD CONSTRAINT "image_prompt_type_models_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "image_models"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 158 rows: an exact scan is fast, so no vector index is needed

-- Same as the other tables: no access through Supabase's public API
ALTER TABLE "image_models" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "image_prompt_types" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "image_prompt_type_models" ENABLE ROW LEVEL SECURITY;
