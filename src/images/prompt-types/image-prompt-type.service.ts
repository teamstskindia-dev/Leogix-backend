import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';
import { OpenRouterClient } from '../../llm/openrouter.client.js';
import { OPENROUTER_SETTINGS, type OpenRouterSettings } from '../../llm/openrouter.settings.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../../llm/config/routing.config.js';
import { combinePromptTypes, EMBEDDING_DIMENSIONS, type PromptTypeRow } from '../../llm/prompt-types/prompt-type.service.js';
import { ALL_IMAGE_MODELS, type ImageModel, type ImageStyle } from '../image-models.js';
import {
  BENCHMARK_COLUMNS,
  EDIT_FAMILY,
  IMAGE_PROMPT_TYPES,
  imagePromptTypeText,
  type ImagePromptTypeSpec,
} from './image-prompt-type-catalog.js';

// Recent prompts' embeddings ("another one", regenerate) are not fetched again
const CACHE_SIZE = 500;
// After a database or embedding failure, pictures are planned without prompt types for a while
// instead of waiting on the same failure every time
const PAUSE_AFTER_FAILURE_MS = 60_000;
const SYNC_EMBED_TIMEOUT_MS = 60_000;
// Fewer types per embedding call when the catalog is written
const EMBED_BATCH = 64;

export interface MatchedImagePromptType {
  id: number;
  family: string;
  name: string;
  style: ImageStyle;
  // Cosine similarity to the prompt (0..1)
  similarity: number;
}

export interface ImagePromptTypeMatch {
  // Closest first
  types: MatchedImagePromptType[];
  // The matched types' benchmark scores for each available model, weighted by how close each
  // type is (0..10), best first
  models: { modelId: string; score: number }[];
}
export interface ImagePromptTypeHints {
  // A picture is being changed: the closest "Image Editing Outputs" type always counts
  editing?: boolean;
}
/** One row of the pgvector search: a type, how close it is, and its available models' scores. */
interface ImageTypeRow {
  id: number;
  family: string;
  name: string;
  style: string;
  similarity: number | string;
  models: { modelId: string; score: number }[] | null;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const toVector = (v: number[]) => `[${v.join(',')}]`;
const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

export const imageTextHashOf = (t: ImagePromptTypeSpec) => sha256(imagePromptTypeText(t));
export const imageDataHashOf = (t: ImagePromptTypeSpec) =>
  sha256(JSON.stringify({ family: t.family, name: t.name, style: t.style, description: t.description, examples: t.examples, models: t.models }));

/** What is stored about a model: its catalog entry plus the benchmark column it is scored as. */
export function imageModelRecord(m: ImageModel) {
  const column = BENCHMARK_COLUMNS.find((c) => c.modelId === m.id);
  return {
    name: m.name,
    provider: m.id.split('/')[0],
    bestFor: m.bestFor,
    benchmarkName: column?.benchmark ?? null,
    substituteFor: column?.substitute ? column.benchmark : null,
    substituteReason: column?.substitute ?? null,
    estCostUsd: m.estCostUsd,
    costEstimated: !!m.estimated,
    seconds: m.seconds,
    acceptsImages: m.acceptsImages,
    transparent: !!m.transparent,
    aspectRatios: m.aspectRatios,
    params: m.params as Prisma.InputJsonValue,
  };
}

/**
 * Combines the closest image types into one ranking of models by benchmark score, with the same
 * rules as the text prompt types (combinePromptTypes): only types nearly as close as the best one
 * count, the closest counting most; a forced type (the closest editing type when a picture is
 * changed) counts as close as the best match. Null when even the closest type is far.
 */
export function combineImagePromptTypes(
  rows: ImageTypeRow[],
  forced: number[],
  opts: { minSimilarity: number; topTypes: number; margin?: number; temperature?: number },
): ImagePromptTypeMatch | null {
  const asText: PromptTypeRow[] = rows.map((r) => ({
    id: r.id,
    family: r.family,
    name: r.name,
    similarity: r.similarity,
    // The score takes the place of the percentage: the result is a weighted average score
    // (x10, as combinePromptTypes rounds to one decimal: scores keep two)
    models: (r.models ?? []).map((m) => ({ modelId: m.modelId, weight: Number(m.score) * 10, inputPerMTok: 0, outputPerMTok: 0 })),
  }));
  const match = combinePromptTypes(asText, forced, opts);
  if (!match) return null;
  const styleOf = new Map(rows.map((r) => [r.id, r.style as ImageStyle]));
  return {
    types: match.types.map((t) => ({ ...t, style: styleOf.get(t.id) ?? 'photo' })),
    models: match.models.map((m) => ({ modelId: m.modelId, score: round(m.percent / 10, 2) })),
  };
}

/**
 * Image prompt types in Postgres (pgvector): keeps the tables in step with the catalog in code
 * (every image model once with its metadata and capabilities, the 158 kinds of picture with each
 * model's benchmark score, and an embedding of each kind), marks the models OpenRouter no longer
 * lists, and finds the kinds of picture closest to a user's request.
 */
@Injectable()
export class ImagePromptTypeService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ImagePromptTypeService.name);
  private readonly cache = new Map<string, number[]>();
  private pausedUntil = 0;
  // Overridable in tests
  fetchImpl: typeof fetch = (...args) => fetch(...args);

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: OpenRouterClient,
    @Inject(OPENROUTER_SETTINGS) private readonly settings: OpenRouterSettings,
    @Inject(ROUTING_CONFIG) private readonly config: RoutingConfig,
  ) { }

  get enabled() {
    return this.config.promptTypes.imagesEnabled && this.client.isConfigured();
  }

  onApplicationBootstrap() {
    // Tests never write to the database or call the embedding model
    if (!this.enabled || !this.config.promptTypes.syncOnStartup || process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    // In the background: pictures are planned as before until it is ready
    void this.sync().catch((err: Error) => this.logger.warn(`Could not sync the image prompt types: ${err.message}`));
  }

  /** The image model ids OpenRouter lists now, or null when the list can't be fetched. */
  async listedImageModels(): Promise<Set<string> | null> {
    try {
      const res = await this.fetchImpl(`${this.settings.baseUrl}/models?output_modalities=image`, {
        headers: this.settings.apiKey ? { Authorization: `Bearer ${this.settings.apiKey}` } : {},
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { data?: { id?: string }[] };
      const ids = new Set((body.data ?? []).map((m) => m.id).filter((id): id is string => !!id));
      if (ids.size === 0) throw new Error('empty model list');
      return ids;
    } catch (err) {
      this.logger.warn(`Could not fetch OpenRouter's image models (${(err as Error).message}); availability unchanged`);
      return null;
    }
  }

  /**
   * Writes changed models (metadata, capabilities, availability), changed types (with each
   * model's score and rank), removes types no longer in the catalog, and embeds the types whose
   * text changed or that have no embedding from the configured model yet.
   */
  async sync(
    catalog: ImagePromptTypeSpec[] = IMAGE_PROMPT_TYPES,
    models: ImageModel[] = ALL_IMAGE_MODELS,
  ): Promise<{ models: number; unavailable: string[]; written: number; removed: number; embedded: number }> {
    const embeddingModel = this.config.promptTypes.embeddingModel;
    const listed = await this.listedImageModels();
    const now = new Date();

    // ---- Models: one row each (the id is the key, so a model can never be stored twice)
    const knownModels = await this.prisma.imageModelInfo.findMany({ select: { id: true, dataHash: true, available: true } });
    const modelRows = new Map(knownModels.map((r) => [r.id, r]));
    let modelsWritten = 0;
    for (const m of models) {
      const record = imageModelRecord(m);
      const dataHash = sha256(JSON.stringify(record));
      const row = modelRows.get(m.id);
      // Retired models are never used; otherwise OpenRouter's list decides, or the last known state
      const available = !m.retired && (listed ? listed.has(m.id) : (row?.available ?? true));
      if (row && row.dataHash === dataHash && row.available === available && !listed) continue;
      const data = { ...record, dataHash, available, ...(listed ? { checkedAt: now } : {}) };
      await this.prisma.imageModelInfo.upsert({ where: { id: m.id }, create: { id: m.id, ...data }, update: data });
      modelsWritten++;
    }
    const unavailable = models.filter((m) => m.retired || (listed && !listed.has(m.id))).map((m) => m.id);
    const scored = new Set(BENCHMARK_COLUMNS.map((c) => c.modelId));
    const unavailableScored = unavailable.filter((id) => scored.has(id));
    if (unavailableScored.length) {
      this.logger.warn(`Benchmark models OpenRouter no longer lists (skipped when routing, the next best score is used): ${unavailableScored.join(', ')}`);
    }

    // ---- Types and their models' scores
    const existing = await this.prisma.$queryRaw<
      { id: number; textHash: string; dataHash: string; embeddingModel: string | null; hasEmbedding: boolean }[]
    >`SELECT "id", "textHash", "dataHash", "embeddingModel", ("embedding" IS NOT NULL) AS "hasEmbedding" FROM "image_prompt_types"`;
    const byId = new Map(existing.map((r) => [Number(r.id), r]));

    let written = 0;
    for (const t of catalog) {
      const textHash = imageTextHashOf(t);
      const dataHash = imageDataHashOf(t);
      const row = byId.get(t.id);
      if (row?.dataHash === dataHash) continue;
      const fields = { family: t.family, name: t.name, style: t.style, description: t.description, examples: t.examples, textHash, dataHash };
      await this.prisma.$transaction([
        this.prisma.imagePromptType.upsert({ where: { id: t.id }, create: { id: t.id, ...fields }, update: fields }),
        this.prisma.imagePromptTypeModel.deleteMany({ where: { promptTypeId: t.id, modelId: { notIn: t.models.map((m) => m.id) } } }),
        ...t.models.map((m, i) => {
          const values = { rank: i + 1, score: m.score, weight: m.weight, recommended: m.recommended };
          return this.prisma.imagePromptTypeModel.upsert({
            where: { promptTypeId_modelId: { promptTypeId: t.id, modelId: m.id } },
            create: { promptTypeId: t.id, modelId: m.id, ...values },
            update: values,
          });
        }),
        // New text: the old embedding no longer describes it
        ...(row && row.textHash !== textHash
          ? [this.prisma.$executeRaw`UPDATE "image_prompt_types" SET "embedding" = NULL, "embeddingModel" = NULL WHERE "id" = ${t.id}`]
          : []),
      ]);
      written++;
    }

    const { count: removed } = await this.prisma.imagePromptType.deleteMany({ where: { id: { notIn: catalog.map((t) => t.id) } } });

    const toEmbed = catalog.filter((t) => {
      const row = byId.get(t.id);
      return !row || !row.hasEmbedding || row.textHash !== imageTextHashOf(t) || row.embeddingModel !== embeddingModel;
    });
    for (let start = 0; start < toEmbed.length; start += EMBED_BATCH) {
      const batch = toEmbed.slice(start, start + EMBED_BATCH);
      const vectors = await this.client.embed({
        requestId: 'image-prompt-types-sync',
        model: embeddingModel,
        input: batch.map(imagePromptTypeText),
        timeoutMs: SYNC_EMBED_TIMEOUT_MS,
      });
      for (const [i, t] of batch.entries()) {
        const vector = vectors[i];
        if (vector?.length !== EMBEDDING_DIMENSIONS) {
          throw new Error(`${embeddingModel} returned ${vector?.length ?? 0} dimensions; image_prompt_types.embedding needs ${EMBEDDING_DIMENSIONS}`);
        }
        await this.prisma.$executeRaw`UPDATE "image_prompt_types" SET "embedding" = ${toVector(vector)}::vector, "embeddingModel" = ${embeddingModel} WHERE "id" = ${t.id}`;
      }
    }

    const result = { models: modelsWritten, unavailable, written, removed, embedded: toEmbed.length };
    this.logger.log(`Image prompt types synced (${catalog.length} in catalog, ${models.length} models): ${JSON.stringify(result)}`);
    return result;
  }

  /**
   * The kinds of picture closest to the request (cosine distance in pgvector) and the available
   * models' combined benchmark scores, best first. Null when image prompt types are off, nothing
   * is close enough, or the embedding or database is unavailable (the planner then picks).
   */
  async match(text: string, hints: ImagePromptTypeHints = {}, requestId = 'image-prompt-type'): Promise<ImagePromptTypeMatch | null> {
    if (!this.enabled || Date.now() < this.pausedUntil) return null;
    const input = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
    if (!input) return null;
    const { embeddingModel, minSimilarity, topTypes, margin, temperature } = this.config.promptTypes;
    const editing = !!hints.editing;
    try {
      const vector = toVector(await this.embedPrompt(input, requestId));
      const rows = await this.prisma.$queryRaw<ImageTypeRow[]>`
        WITH ranked AS (
          SELECT t."id", t."family", t."name", t."style", 1 - (t."embedding" <=> ${vector}::vector) AS "similarity"
            FROM "image_prompt_types" t
           WHERE t."embedding" IS NOT NULL AND t."embeddingModel" = ${embeddingModel}
        ), chosen AS (
          (SELECT * FROM ranked ORDER BY "similarity" DESC LIMIT ${topTypes + 2}::int)
          UNION
          (SELECT * FROM ranked WHERE ${editing} AND "family" = ${EDIT_FAMILY} ORDER BY "similarity" DESC LIMIT 1)
        )
        SELECT c."id", c."family", c."name", c."style", c."similarity",
               (SELECT json_agg(json_build_object('modelId', m."modelId", 'score', m."score") ORDER BY m."rank")
                  FROM "image_prompt_type_models" m
                  JOIN "image_models" im ON im."id" = m."modelId"
                 WHERE m."promptTypeId" = c."id" AND im."available") AS "models"
          FROM chosen c
         ORDER BY c."similarity" DESC`;
      const editType = editing ? rows.filter((r) => r.family === EDIT_FAMILY).sort((a, b) => Number(b.similarity) - Number(a.similarity))[0] : undefined;
      const match = combineImagePromptTypes(rows, editType ? [editType.id] : [], { minSimilarity, topTypes, margin, temperature });
      if (!match) {
        const closest = rows[0] ? `${rows[0].name} ${Number(rows[0].similarity).toFixed(2)}` : 'none';
        this.logger.log(`[${requestId}] No image prompt type close enough (closest: ${closest}); the planner picks the model`);
      }
      return match;
    } catch (err) {
      this.pausedUntil = Date.now() + PAUSE_AFTER_FAILURE_MS;
      this.logger.warn(`[${requestId}] Image prompt type match failed (${(err as Error).message}); planning without it for ${PAUSE_AFTER_FAILURE_MS / 1000}s`);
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
      requestId: `${requestId}:image-prompt-type`,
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
