-- Text prompt types for model routing, matched to the user's prompt with pgvector
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE "prompt_types" (
    "id" INTEGER NOT NULL,
    "family" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "examples" TEXT[],
    "embedding" vector(1536),
    "embeddingModel" TEXT,
    "textHash" TEXT NOT NULL,
    "dataHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "prompt_types_pkey" PRIMARY KEY ("id")
);

-- Each type's five models: percentage (weight) and price
CREATE TABLE "prompt_type_models" (
    "promptTypeId" INTEGER NOT NULL,
    "modelId" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "weight" INTEGER NOT NULL,
    "inputPerMTok" DOUBLE PRECISION NOT NULL,
    "outputPerMTok" DOUBLE PRECISION NOT NULL,
    "pricingSource" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "prompt_type_models_pkey" PRIMARY KEY ("promptTypeId","modelId")
);

CREATE INDEX "prompt_type_models_modelId_idx" ON "prompt_type_models"("modelId");

ALTER TABLE "prompt_type_models" ADD CONSTRAINT "prompt_type_models_promptTypeId_fkey" FOREIGN KEY ("promptTypeId") REFERENCES "prompt_types"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A few dozen rows: an exact scan is fast, so no vector index is needed

-- Same as the other tables: no access through Supabase's public API
ALTER TABLE "prompt_types" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "prompt_type_models" ENABLE ROW LEVEL SECURITY;
