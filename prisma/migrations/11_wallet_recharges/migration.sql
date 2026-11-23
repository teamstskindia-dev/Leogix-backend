-- OpenRouter credit purchases, entered by an admin (OpenRouter's API gives no purchase history)
CREATE TABLE "wallet_recharges" (
    "id" TEXT NOT NULL,
    "amountUsd" DOUBLE PRECISION NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "reference" TEXT,
    "note" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "wallet_recharges_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "wallet_recharges_paidAt_idx" ON "wallet_recharges"("paidAt");
-- Same as the other tables: no access through Supabase's public API
ALTER TABLE "wallet_recharges" ENABLE ROW LEVEL SECURITY;
