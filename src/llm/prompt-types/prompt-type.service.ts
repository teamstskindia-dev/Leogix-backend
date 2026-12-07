import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import { OpenRouterClient } from '../openrouter.client.js';
import { ModelRegistryService } from '../model-registry.service.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../config/routing.config.js';
import type { PromptTypeMatch } from '../llm.types.js';
import { DOCUMENT_TYPE_ID, IMAGE_TEXT_TYPE_ID, PROMPT_TYPES, promptTypeText, type PromptTypeSpec } from './prompt-type-catalog.js';

// Must match vector(1536) in the prompt_types table
export const EMBEDDING_DIMENSIONS = 1536;
// Recent prompts' embeddings ("regenerate", repeated questions) are not fetched again
const CACHE_SIZE = 500;
// After a database or embedding failure, route without prompt types for a while instead of
// waiting on the same failure for every message
const PAUSE_AFTER_FAILURE_MS = 60_000;
// Writing the catalog: one call embeds every changed type
const SYNC_EMBED_TIMEOUT_MS = 60_000;

/** One row of the pgvector search: a type, how close it is, and its models (percent + price). */
export interface PromptTypeRow {
  id: number;
  family: string;
  name: string;
  similarity: number | string;
  models: { modelId: string; weight: number; inputPerMTok: number; outputPerMTok: number }[] | null;
}

export interface PromptTypeHints {
  // Images are attached: "Image + text" always counts
  vision?: boolean;
  // Documents or project files are attached: "Document-based (RAG)" always counts
  documents?: boolean;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const toVector = (v: number[]) => `[${v.join(',')}]`;
const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

/** Hash of what is embedded: when it changes, the type is embedded again. */
export const textHashOf = (t: PromptTypeSpec) => sha256(promptTypeText(t));
/** Hash of the whole entry (text + models + percentages): when it changes, the row is rewritten. */
export const dataHashOf = (t: PromptTypeSpec) =>
  sha256(JSON.stringify({ family: t.family, name: t.name, description: t.description, examples: t.examples, models: t.models }));

export interface CombineOptions {
  // The closest type must be at least this close, or the prompt matches nothing (0..1)
  minSimilarity: number;
  // At most this many types are combined
  topTypes: number;
  // Other types count only when they are nearly as close as the best one (best - margin)
  margin?: number;
  // How strongly the closest type dominates: weight = exp((similarity - best) / temperature)
  temperature?: number;
}

/**
 * Combines the closest types into one ranking: each model's percentage in each type, weighted by
 * how close that type is to the prompt, the closest type counting most.
 *
 * Why relative, not a fixed bar: the cosine similarity between a short prompt and a type's long
 * description stays low with text-embedding-3-small (0.2-0.4 even for a clear match: "mujhe ek php
 * ka page bana ke do" was 0.35 to Coding), so a bar of 0.3 left 49 of 50 prompts unmatched (Dec
 * 2026). What tells the types apart is which one is closest. Types the hints require (pictures,
 * documents) always count, as close as the best match. Null when even the closest is far.
 */
export function combinePromptTypes(rows: PromptTypeRow[], forced: number[], opts: CombineOptions): PromptTypeMatch | null {
  const margin = opts.margin ?? 0.05;
  const temperature = Math.max(opts.temperature ?? 0.02, 1e-6);
  const scored = rows
    .map((r) => ({ ...r, similarity: Number(r.similarity), models: r.models ?? [] }))
    .filter((r) => Number.isFinite(r.similarity) && r.models.length > 0);
  const regular = scored.filter((r) => !forced.includes(r.id)).sort((a, b) => b.similarity - a.similarity);
  const best = regular[0]?.similarity ?? 0;
  const close = best >= opts.minSimilarity ? regular.filter((r) => r.similarity >= best - margin).slice(0, opts.topTypes) : [];
  const chosen = [
    ...scored.filter((r) => forced.includes(r.id)).map((r) => ({ ...r, similarity: Math.max(r.similarity, best, opts.minSimilarity) })),
    ...close,
  ];
  if (chosen.length === 0) return null;

  // The closest type weighs 1; one 0.02 further away about 0.37, so a near-miss type ("Table" for
  // a coding prompt) can't outvote the type the prompt is really about
  const top = Math.max(...chosen.map((r) => r.similarity));
  const weighted = chosen.map((r) => ({ ...r, w: Math.exp((r.similarity - top) / temperature) }));
  const total = weighted.reduce((sum, r) => sum + r.w, 0);
  const byModel = new Map<string, { score: number; inputPerMTok: number; outputPerMTok: number }>();
  for (const r of weighted) {
    for (const m of r.models) {
      const entry = byModel.get(m.modelId) ?? { score: 0, inputPerMTok: Number(m.inputPerMTok), outputPerMTok: Number(m.outputPerMTok) };
      entry.score += r.w * Number(m.weight);
      byModel.set(m.modelId, entry);
    }
  }
  return {
    types: chosen.map((r) => ({ id: r.id, family: r.family, name: r.name, similarity: round(r.similarity, 3) })),
    models: [...byModel.entries()]
      .map(([modelId, e]) => ({ modelId, percent: round(e.score / total, 1), inputPerMTok: e.inputPerMTok, outputPerMTok: e.outputPerMTok }))
      .sort((a, b) => b.percent - a.percent),
  };
}

/**
 * Text prompt types in Postgres (pgvector): keeps the tables in step with the catalog in code
 * (types, their five models with percentage and price, and an embedding of each type), and
 * finds the types closest to a user's prompt.
 */
@Injectable()
export class PromptTypeService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PromptTypeService.name);
  private readonly cache = new Map<string, number[]>();
  private pausedUntil = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: OpenRouterClient,
    private readonly registry: ModelRegistryService,
    @Inject(ROUTING_CONFIG) private readonly config: RoutingConfig,
  ) {}

  get enabled() {
    return this.config.promptTypes.enabled && this.client.isConfigured();
  }

  onApplicationBootstrap() {
    // Tests never write to the database or call the embedding model
    if (!this.enabled || !this.config.promptTypes.syncOnStartup || process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    // In the background: the app serves requests meanwhile (routed by the family rules until ready)
    void this.sync().catch((err: Error) => this.logger.warn(`Could not sync the prompt types: ${err.message}`));
  }

  /**
   * Writes changed catalog entries (type + five models with percentage), removes types no longer
   * in the catalog, refreshes model prices, and embeds the types whose text changed or that have
   * no embedding from the configured model yet.
   */
  async sync(catalog: PromptTypeSpec[] = PROMPT_TYPES): Promise<{ written: number; removed: number; repriced: number; embedded: number }> {
    const embeddingModel = this.config.promptTypes.embeddingModel;
    // Live OpenRouter prices when they can be fetched, else the catalog's
    await this.registry.refresh().catch(() => undefined);
    const pricing = new Map(this.registry.getModels().map((m) => [m.id, m.pricing]));
    const priceOf = (id: string) => {
      const p = pricing.get(id);
      return { inputPerMTok: p?.inputPerMTok ?? 0, outputPerMTok: p?.outputPerMTok ?? 0, pricingSource: p?.source ?? 'unknown' };
    };

    const existing = await this.prisma.$queryRaw<
      { id: number; textHash: string; dataHash: string; embeddingModel: string | null; hasEmbedding: boolean }[]
    >`SELECT "id", "textHash", "dataHash", "embeddingModel", ("embedding" IS NOT NULL) AS "hasEmbedding" FROM "prompt_types"`;
    const byId = new Map(existing.map((r) => [Number(r.id), r]));

    let written = 0;
    for (const t of catalog) {
      const textHash = textHashOf(t);
      const dataHash = dataHashOf(t);
      const row = byId.get(t.id);
      if (row?.dataHash === dataHash) continue;
      const fields = { family: t.family, name: t.name, description: t.description, examples: t.examples, textHash, dataHash };
      await this.prisma.$transaction([
        this.prisma.promptType.upsert({ where: { id: t.id }, create: { id: t.id, ...fields }, update: fields }),
        // Models dropped from the type; the others keep their row (and createdAt)
        this.prisma.promptTypeModel.deleteMany({ where: { promptTypeId: t.id, modelId: { notIn: t.models.map((m) => m.id) } } }),
        ...t.models.map((m, i) =>
          this.prisma.promptTypeModel.upsert({
            where: { promptTypeId_modelId: { promptTypeId: t.id, modelId: m.id } },
            create: { promptTypeId: t.id, modelId: m.id, rank: i + 1, weight: m.weight, ...priceOf(m.id) },
            update: { rank: i + 1, weight: m.weight },
          }),
        ),
        // New text: the old embedding no longer describes it
        ...(row && row.textHash !== textHash
          ? [this.prisma.$executeRaw`UPDATE "prompt_types" SET "embedding" = NULL, "embeddingModel" = NULL WHERE "id" = ${t.id}`]
          : []),
      ]);
      written++;
    }

    const { count: removed } = await this.prisma.promptType.deleteMany({ where: { id: { notIn: catalog.map((t) => t.id) } } });

    // Prices change on OpenRouter: only rows whose stored price differs are updated
    let repriced = 0;
    for (const modelId of new Set(catalog.flatMap((t) => t.models.map((m) => m.id)))) {
      const price = priceOf(modelId);
      const { count } = await this.prisma.promptTypeModel.updateMany({
        where: { modelId, NOT: { inputPerMTok: price.inputPerMTok, outputPerMTok: price.outputPerMTok, pricingSource: price.pricingSource } },
        data: price,
      });
      repriced += count;
    }

    const toEmbed = catalog.filter((t) => {
      const row = byId.get(t.id);
      return !row || !row.hasEmbedding || row.textHash !== textHashOf(t) || row.embeddingModel !== embeddingModel;
    });
    if (toEmbed.length) {
      const vectors = await this.client.embed({
        requestId: 'prompt-types-sync',
        model: embeddingModel,
        input: toEmbed.map(promptTypeText),
        timeoutMs: SYNC_EMBED_TIMEOUT_MS,
      });
      for (const [i, t] of toEmbed.entries()) {
        const vector = vectors[i];
        if (vector?.length !== EMBEDDING_DIMENSIONS) {
          throw new Error(`${embeddingModel} returned ${vector?.length ?? 0} dimensions; prompt_types.embedding needs ${EMBEDDING_DIMENSIONS}`);
        }
        await this.prisma.$executeRaw`UPDATE "prompt_types" SET "embedding" = ${toVector(vector)}::vector, "embeddingModel" = ${embeddingModel} WHERE "id" = ${t.id}`;
      }
    }

    const result = { written, removed, repriced, embedded: toEmbed.length };
    this.logger.log(`Prompt types synced (${catalog.length} in catalog): ${JSON.stringify(result)}`);
    return result;
  }

  /**
   * The types closest to the prompt (cosine distance in pgvector) and their models' combined
   * percentages. Null when prompt types are off, nothing is close enough, or the embedding or
   * database is unavailable (the router then uses its family rules).
   */
  async match(text: string, hints: PromptTypeHints = {}, requestId = 'prompt-type'): Promise<PromptTypeMatch | null> {
    if (!this.enabled || Date.now() < this.pausedUntil) return null;
    const input = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
    if (!input) return null;
    const { embeddingModel, minSimilarity, topTypes, margin, temperature } = this.config.promptTypes;
    const forced = [...(hints.vision ? [IMAGE_TEXT_TYPE_ID] : []), ...(hints.documents ? [DOCUMENT_TYPE_ID] : [])];
    try {
      const vector = toVector(await this.embedPrompt(input, requestId));
      const rows = await this.prisma.$queryRaw<PromptTypeRow[]>`
        SELECT t."id", t."family", t."name",
               1 - (t."embedding" <=> ${vector}::vector) AS "similarity",
               (SELECT json_agg(json_build_object(
                         'modelId', m."modelId", 'weight', m."weight",
                         'inputPerMTok', m."inputPerMTok", 'outputPerMTok', m."outputPerMTok"
                       ) ORDER BY m."rank")
                  FROM "prompt_type_models" m WHERE m."promptTypeId" = t."id") AS "models"
          FROM "prompt_types" t
         WHERE t."embedding" IS NOT NULL AND t."embeddingModel" = ${embeddingModel}
         ORDER BY (t."id" = ANY(${forced}::int[])) DESC, t."embedding" <=> ${vector}::vector
         LIMIT ${topTypes + forced.length}::int`;
      const match = combinePromptTypes(rows, forced, { minSimilarity, topTypes, margin, temperature });
      if (!match) {
        const closest = rows[0] ? `${rows[0].name} ${Number(rows[0].similarity).toFixed(2)}` : 'none';
        this.logger.log(`[${requestId}] No prompt type close enough (closest: ${closest}); routing by task rules`);
      }
      return match;
    } catch (err) {
      this.pausedUntil = Date.now() + PAUSE_AFTER_FAILURE_MS;
      this.logger.warn(`[${requestId}] Prompt type match failed (${(err as Error).message}); routing by task rules for ${PAUSE_AFTER_FAILURE_MS / 1000}s`);
      return null;
    }
  }

  private async embedPrompt(input: string, requestId: string): Promise<number[]> {
    const cached = this.cache.get(input);
    if (cached) {
      // Most recently used last
      this.cache.delete(input);
      this.cache.set(input, cached);
      return cached;
    }
    const [vector] = await this.client.embed({
      requestId: `${requestId}:prompt-type`,
      model: this.config.promptTypes.embeddingModel,
      input: [input],
      timeoutMs: this.config.promptTypes.timeoutMs,
    });
    if (vector?.length !== EMBEDDING_DIMENSIONS) throw new Error(`embedding has ${vector?.length ?? 0} dimensions, expected ${EMBEDDING_DIMENSIONS}`);
    this.cache.set(input, vector);
    if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
    return vector;
  }
}
