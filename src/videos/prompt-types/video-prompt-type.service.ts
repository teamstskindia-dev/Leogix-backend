import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';
import { OpenRouterClient } from '../../llm/openrouter.client.js';
import { OPENROUTER_SETTINGS, type OpenRouterSettings } from '../../llm/openrouter.settings.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../../llm/config/routing.config.js';
import { combinePromptTypes, EMBEDDING_DIMENSIONS, type PromptTypeRow } from '../../llm/prompt-types/prompt-type.service.js';
import { VIDEO_EDIT_MODEL, VIDEO_EDITING_ENABLED, VIDEO_MODEL_LIST, VIDEO_MODELS, type VideoModel } from '../video-models.js';
import type { VideoStyle } from '../video-router.js';
import {
  ANIMATE_PHOTO_TYPE_ID,
  VIDEO_PROMPT_TYPES,
  videoPromptTypeText,
  videoTypeModels,
  type VideoPromptTypeSpec,
} from './video-prompt-type-catalog.js';
import { VIDEO_EDIT_TYPES, videoEditModels, videoEditTypeModels, videoEditTypeText, type VideoEditRoute, type VideoEditTypeSpec } from './video-edit-type-catalog.js';

// Recent prompts' embeddings ("another one", regenerate) are not fetched again
const CACHE_SIZE = 500;
// After a database or embedding failure, clips are routed without prompt types for a while instead
// of waiting on the same failure every time
const PAUSE_AFTER_FAILURE_MS = 60_000;
const SYNC_EMBED_TIMEOUT_MS = 60_000;

export interface MatchedVideoPromptType {
  id: number;
  family: string;
  name: string;
  style: VideoStyle;
  // Cosine similarity to the prompt (0..1)
  similarity: number;
}

export interface VideoPromptTypeMatch {
  // Closest first
  types: MatchedVideoPromptType[];
  // The matched types' scores for each available model, weighted by how close each type is (0..10), best first
  models: { modelId: string; score: number }[];
}

/** The kind of change asked for in Leo's clip (video edit types, pgvector: the closest one). */
export interface MatchedVideoEditType {
  id: number;
  name: string;
  // How the change is made: the edit model, a face from a photo, continuing the clip, or ffmpeg
  route: VideoEditRoute;
  // Cosine similarity to the request (0..1)
  similarity: number;
}

export interface VideoEditTypeMatch {
  type: MatchedVideoEditType;
  // "model" types: the available edit models' scores for this change (0..10), best first
  models: { modelId: string; score: number }[];
}

export interface VideoPromptTypeHints {
  // The clip starts from the user's picture: "Animate a photo" always counts
  fromImage?: boolean;
}

/** One row of the pgvector search: a type, how close it is, and its available models' scores. */
interface VideoTypeRow {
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

export const videoTextHashOf = (t: VideoPromptTypeSpec) => sha256(videoPromptTypeText(t));
/** Includes the models' scores: a rating changed with VIDEO_MODEL_OVERRIDES rewrites the type. */
export const videoDataHashOf = (t: VideoPromptTypeSpec, models: VideoModel[] = VIDEO_MODEL_LIST) =>
  sha256(JSON.stringify({ family: t.family, name: t.name, style: t.style, description: t.description, examples: t.examples, needs: t.needs, models: videoTypeModels(t, models) }));

export const videoEditTextHashOf = (t: VideoEditTypeSpec) => sha256(videoEditTypeText(t));
/** Includes the edit models' scores: a rating changed with VIDEO_MODEL_OVERRIDES rewrites the type. */
export const videoEditDataHashOf = (t: VideoEditTypeSpec, models: VideoModel[] = videoEditModels()) =>
  sha256(JSON.stringify({ name: t.name, route: t.route, description: t.description, examples: t.examples, needs: t.needs, models: videoEditTypeModels(t, models) }));

/** One row of the edit type search. */
interface VideoEditRow {
  id: number;
  name: string;
  route: string;
  similarity: number | string;
  models: { modelId: string; score: number }[] | null;
}

/** What is stored about a model. */
export function videoModelRecord(m: VideoModel, editOnly = false) {
  return {
    name: m.name,
    provider: m.id.split('/')[0],
    bestFor: m.bestFor,
    resolution: m.resolution,
    usdPerSecond: m.usdPerSecond,
    usdPerSecondAudio: m.usdPerSecondAudio ?? null,
    durations: m.durations,
    aspectRatios: m.aspectRatios,
    seconds: m.seconds,
    audio: m.audio,
    acceptsImage: m.acceptsImage,
    editOnly,
    ratings: m.ratings as unknown as Prisma.InputJsonValue,
  };
}

/**
 * Combines the closest kinds of clip into one ranking of models by score, with the same rules as
 * the text and image prompt types (combinePromptTypes): only types nearly as close as the best one
 * count, the closest counting most; a forced type ("Animate a photo" when the clip starts from the
 * user's picture) counts as close as the best match. Null when even the closest type is far.
 */
export function combineVideoPromptTypes(
  rows: VideoTypeRow[],
  forced: number[],
  opts: { minSimilarity: number; topTypes: number; margin?: number; temperature?: number },
): VideoPromptTypeMatch | null {
  const asText: PromptTypeRow[] = rows.map((r) => ({
    id: r.id,
    family: r.family,
    name: r.name,
    similarity: r.similarity,
    // The score takes the place of the percentage (x10: combinePromptTypes rounds to one decimal)
    models: (r.models ?? []).map((m) => ({ modelId: m.modelId, weight: Number(m.score) * 10, inputPerMTok: 0, outputPerMTok: 0 })),
  }));
  const match = combinePromptTypes(asText, forced, opts);
  if (!match) return null;
  const styleOf = new Map(rows.map((r) => [r.id, r.style as VideoStyle]));
  return {
    types: match.types.map((t) => ({ ...t, style: styleOf.get(t.id) ?? 'realistic' })),
    models: match.models.map((m) => ({ modelId: m.modelId, score: round(m.percent / 10, 2) })),
  };
}

/**
 * Video prompt types in Postgres (pgvector), next to the text and image ones: keeps the tables in
 * step with the catalog in code (every video model once with its prices, abilities and ratings,
 * the kinds of clip with each model's score, and an embedding of each kind), marks the models
 * turned off or no longer listed by OpenRouter, and finds the kinds of clip closest to a request.
 */
@Injectable()
export class VideoPromptTypeService implements OnApplicationBootstrap {
  private readonly logger = new Logger(VideoPromptTypeService.name);
  private readonly cache = new Map<string, number[]>();
  private pausedUntil = 0;
  // Overridable in tests
  fetchImpl: typeof fetch = (...args) => fetch(...args);

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: OpenRouterClient,
    @Inject(OPENROUTER_SETTINGS) private readonly settings: OpenRouterSettings,
    @Inject(ROUTING_CONFIG) private readonly config: RoutingConfig,
  ) {}

  get enabled() {
    return this.config.promptTypes.videosEnabled && this.client.isConfigured();
  }

  /** Video edit types: the kind of change to Leo's clip picks the way it is made. */
  get editsEnabled() {
    return this.config.promptTypes.videoEditsEnabled && this.client.isConfigured();
  }

  onApplicationBootstrap() {
    // Tests never write to the database or call the embedding model
    if ((!this.enabled && !this.editsEnabled) || !this.config.promptTypes.syncOnStartup || process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    // In the background: clips are routed by their requirements alone until it is ready. The edit
    // types go after the models, whose rows their scores refer to
    void (async () => {
      if (this.enabled) await this.sync().catch((err: Error) => this.logger.warn(`Could not sync the video prompt types: ${err.message}`));
      if (this.editsEnabled) await this.syncEditTypes().catch((err: Error) => this.logger.warn(`Could not sync the video edit types: ${err.message}`));
    })();
  }

  /** The video model ids OpenRouter lists now, or null when the list can't be fetched. */
  async listedVideoModels(): Promise<Set<string> | null> {
    try {
      const res = await this.fetchImpl(`${this.settings.baseUrl}/videos/models`, {
        headers: this.settings.apiKey ? { Authorization: `Bearer ${this.settings.apiKey}` } : {},
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { data?: { id?: string }[] };
      const ids = new Set((body.data ?? []).map((m) => m.id).filter((id): id is string => !!id));
      if (ids.size === 0) throw new Error('empty model list');
      return ids;
    } catch (err) {
      this.logger.warn(`Could not fetch OpenRouter's video models (${(err as Error).message}); availability unchanged`);
      return null;
    }
  }

  /**
   * Writes changed models (metadata, ratings, availability), changed types (with each model's score
   * and rank), removes types no longer in the catalog, and embeds the types whose text changed or
   * that have no embedding from the configured model yet.
   */
  async sync(
    catalog: VideoPromptTypeSpec[] = VIDEO_PROMPT_TYPES,
    // Every model Leo knows (turned off ones too, stored as unavailable) and the ones in use
    known: { model: VideoModel; editOnly: boolean; enabled: boolean }[] = [
      ...Object.values(VIDEO_MODELS).map((model) => ({ model, editOnly: false, enabled: VIDEO_MODEL_LIST.some((m) => m.id === model.id) })),
      { model: VIDEO_EDIT_MODEL, editOnly: true, enabled: VIDEO_EDITING_ENABLED },
    ],
    inUse: VideoModel[] = VIDEO_MODEL_LIST,
  ): Promise<{ models: number; unavailable: string[]; written: number; removed: number; embedded: number }> {
    const embeddingModel = this.config.promptTypes.embeddingModel;
    const listed = await this.listedVideoModels();
    const now = new Date();

    // ---- Models: one row each (the id is the key, so a model can never be stored twice)
    const knownRows = await this.prisma.videoModelInfo.findMany({ select: { id: true, dataHash: true, available: true } });
    const modelRows = new Map(knownRows.map((r) => [r.id, r]));
    let modelsWritten = 0;
    const unavailable: string[] = [];
    for (const { model, editOnly, enabled } of known) {
      const record = videoModelRecord(model, editOnly);
      const dataHash = sha256(JSON.stringify(record));
      const row = modelRows.get(model.id);
      // Turned off: never used; otherwise OpenRouter's list decides, or the last known state
      const available = enabled && (listed ? listed.has(model.id) : (row?.available ?? true));
      if (!available) unavailable.push(model.id);
      if (row && row.dataHash === dataHash && row.available === available && !listed) continue;
      const data = { ...record, dataHash, available, ...(listed ? { checkedAt: now } : {}) };
      await this.prisma.videoModelInfo.upsert({ where: { id: model.id }, create: { id: model.id, ...data }, update: data });
      modelsWritten++;
    }
    if (unavailable.length) this.logger.warn(`Video models turned off or no longer listed by OpenRouter (skipped when routing): ${unavailable.join(', ')}`);

    // ---- Types and their models' scores
    const existing = await this.prisma.$queryRaw<
      { id: number; textHash: string; dataHash: string; embeddingModel: string | null; hasEmbedding: boolean }[]
    >`SELECT "id", "textHash", "dataHash", "embeddingModel", ("embedding" IS NOT NULL) AS "hasEmbedding" FROM "video_prompt_types"`;
    const byId = new Map(existing.map((r) => [Number(r.id), r]));

    let written = 0;
    for (const t of catalog) {
      const textHash = videoTextHashOf(t);
      const dataHash = videoDataHashOf(t, inUse);
      const row = byId.get(t.id);
      if (row?.dataHash === dataHash) continue;
      const ranked = videoTypeModels(t, inUse);
      const fields = {
        family: t.family,
        name: t.name,
        style: t.style,
        description: t.description,
        examples: t.examples,
        needs: t.needs as Prisma.InputJsonValue,
        textHash,
        dataHash,
      };
      await this.prisma.$transaction([
        this.prisma.videoPromptType.upsert({ where: { id: t.id }, create: { id: t.id, ...fields }, update: fields }),
        this.prisma.videoPromptTypeModel.deleteMany({ where: { promptTypeId: t.id, modelId: { notIn: ranked.map((m) => m.id) } } }),
        ...ranked.map((m, i) =>
          this.prisma.videoPromptTypeModel.upsert({
            where: { promptTypeId_modelId: { promptTypeId: t.id, modelId: m.id } },
            create: { promptTypeId: t.id, modelId: m.id, rank: i + 1, score: m.score },
            update: { rank: i + 1, score: m.score },
          }),
        ),
        // New text: the old embedding no longer describes it
        ...(row && row.textHash !== textHash
          ? [this.prisma.$executeRaw`UPDATE "video_prompt_types" SET "embedding" = NULL, "embeddingModel" = NULL WHERE "id" = ${t.id}`]
          : []),
      ]);
      written++;
    }

    const { count: removed } = await this.prisma.videoPromptType.deleteMany({ where: { id: { notIn: catalog.map((t) => t.id) } } });

    const toEmbed = catalog.filter((t) => {
      const row = byId.get(t.id);
      return !row || !row.hasEmbedding || row.textHash !== videoTextHashOf(t) || row.embeddingModel !== embeddingModel;
    });
    if (toEmbed.length) {
      const vectors = await this.client.embed({
        requestId: 'video-prompt-types-sync',
        model: embeddingModel,
        input: toEmbed.map(videoPromptTypeText),
        timeoutMs: SYNC_EMBED_TIMEOUT_MS,
      });
      for (const [i, t] of toEmbed.entries()) {
        const vector = vectors[i];
        if (vector?.length !== EMBEDDING_DIMENSIONS) {
          throw new Error(`${embeddingModel} returned ${vector?.length ?? 0} dimensions; video_prompt_types.embedding needs ${EMBEDDING_DIMENSIONS}`);
        }
        await this.prisma.$executeRaw`UPDATE "video_prompt_types" SET "embedding" = ${toVector(vector)}::vector, "embeddingModel" = ${embeddingModel} WHERE "id" = ${t.id}`;
      }
    }

    const result = { models: modelsWritten, unavailable, written, removed, embedded: toEmbed.length };
    this.logger.log(`Video prompt types synced (${catalog.length} in catalog, ${known.length} models): ${JSON.stringify(result)}`);
    return result;
  }

  /**
   * Writes changed edit types (with the edit models' scores for the "model" ones), removes types no
   * longer in the catalog, and embeds the types whose text changed or that have no embedding from
   * the configured model yet. An edit model with no row yet (video prompt types turned off) gets one.
   */
  async syncEditTypes(
    catalog: VideoEditTypeSpec[] = VIDEO_EDIT_TYPES,
    editModels: VideoModel[] = videoEditModels(),
  ): Promise<{ written: number; removed: number; embedded: number }> {
    const embeddingModel = this.config.promptTypes.embeddingModel;

    // The scores refer to the models' rows: create the missing ones (sync() keeps them up to date)
    const have = new Set((await this.prisma.videoModelInfo.findMany({ where: { id: { in: editModels.map((m) => m.id) } }, select: { id: true } })).map((r) => r.id));
    for (const model of editModels.filter((m) => !have.has(m.id))) {
      const record = videoModelRecord(model, true);
      await this.prisma.videoModelInfo.create({ data: { id: model.id, ...record, dataHash: sha256(JSON.stringify(record)), available: true } });
    }

    const existing = await this.prisma.$queryRaw<
      { id: number; textHash: string; dataHash: string; embeddingModel: string | null; hasEmbedding: boolean }[]
    >`SELECT "id", "textHash", "dataHash", "embeddingModel", ("embedding" IS NOT NULL) AS "hasEmbedding" FROM "video_edit_types"`;
    const byId = new Map(existing.map((r) => [Number(r.id), r]));

    let written = 0;
    for (const t of catalog) {
      const textHash = videoEditTextHashOf(t);
      const dataHash = videoEditDataHashOf(t, editModels);
      const row = byId.get(t.id);
      if (row?.dataHash === dataHash) continue;
      const ranked = videoEditTypeModels(t, editModels);
      const fields = { name: t.name, route: t.route, description: t.description, examples: t.examples, needs: t.needs as Prisma.InputJsonValue, textHash, dataHash };
      await this.prisma.$transaction([
        this.prisma.videoEditType.upsert({ where: { id: t.id }, create: { id: t.id, ...fields }, update: fields }),
        this.prisma.videoEditTypeModel.deleteMany({ where: { editTypeId: t.id, modelId: { notIn: ranked.map((m) => m.id) } } }),
        ...ranked.map((m, i) =>
          this.prisma.videoEditTypeModel.upsert({
            where: { editTypeId_modelId: { editTypeId: t.id, modelId: m.id } },
            create: { editTypeId: t.id, modelId: m.id, rank: i + 1, score: m.score },
            update: { rank: i + 1, score: m.score },
          }),
        ),
        // New text: the old embedding no longer describes it
        ...(row && row.textHash !== textHash
          ? [this.prisma.$executeRaw`UPDATE "video_edit_types" SET "embedding" = NULL, "embeddingModel" = NULL WHERE "id" = ${t.id}`]
          : []),
      ]);
      written++;
    }

    const { count: removed } = await this.prisma.videoEditType.deleteMany({ where: { id: { notIn: catalog.map((t) => t.id) } } });

    const toEmbed = catalog.filter((t) => {
      const row = byId.get(t.id);
      return !row || !row.hasEmbedding || row.textHash !== videoEditTextHashOf(t) || row.embeddingModel !== embeddingModel;
    });
    if (toEmbed.length) {
      const vectors = await this.client.embed({
        requestId: 'video-edit-types-sync',
        model: embeddingModel,
        input: toEmbed.map(videoEditTypeText),
        timeoutMs: SYNC_EMBED_TIMEOUT_MS,
      });
      for (const [i, t] of toEmbed.entries()) {
        const vector = vectors[i];
        if (vector?.length !== EMBEDDING_DIMENSIONS) {
          throw new Error(`${embeddingModel} returned ${vector?.length ?? 0} dimensions; video_edit_types.embedding needs ${EMBEDDING_DIMENSIONS}`);
        }
        await this.prisma.$executeRaw`UPDATE "video_edit_types" SET "embedding" = ${toVector(vector)}::vector, "embeddingModel" = ${embeddingModel} WHERE "id" = ${t.id}`;
      }
    }

    const result = { written, removed, embedded: toEmbed.length };
    this.logger.log(`Video edit types synced (${catalog.length} in catalog, ${editModels.length} edit models): ${JSON.stringify(result)}`);
    return result;
  }

  /**
   * The kind of change a follow-up to Leo's clip asks for: the closest edit type (cosine distance in
   * pgvector) and, for a change the edit model makes, the available edit models' scores. Null when
   * edit types are off, nothing is close enough, or the embedding or database is unavailable (the
   * change then goes to the edit model, as before edit types).
   */
  async matchEdit(text: string, requestId = 'video-edit-type'): Promise<VideoEditTypeMatch | null> {
    if (!this.editsEnabled || Date.now() < this.pausedUntil) return null;
    const input = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
    if (!input) return null;
    const { embeddingModel, minSimilarity } = this.config.promptTypes;
    try {
      const vector = toVector(await this.embedPrompt(input, requestId));
      const rows = await this.prisma.$queryRaw<VideoEditRow[]>`
        SELECT t."id", t."name", t."route",
               1 - (t."embedding" <=> ${vector}::vector) AS "similarity",
               (SELECT json_agg(json_build_object('modelId', m."modelId", 'score', m."score") ORDER BY m."rank")
                  FROM "video_edit_type_models" m
                  JOIN "video_models" vm ON vm."id" = m."modelId"
                 WHERE m."editTypeId" = t."id" AND vm."available") AS "models"
          FROM "video_edit_types" t
         WHERE t."embedding" IS NOT NULL AND t."embeddingModel" = ${embeddingModel}
         ORDER BY t."embedding" <=> ${vector}::vector
         LIMIT 2`;
      const best = rows[0];
      const similarity = best ? round(Number(best.similarity), 3) : 0;
      if (!best || !Number.isFinite(similarity) || similarity < minSimilarity) {
        this.logger.log(`[${requestId}] No video edit type close enough (closest: ${best ? `${best.name} ${similarity}` : 'none'})`);
        return null;
      }
      return {
        type: { id: Number(best.id), name: best.name, route: best.route as VideoEditRoute, similarity },
        models: (best.models ?? []).map((m) => ({ modelId: m.modelId, score: Number(m.score) })),
      };
    } catch (err) {
      this.pausedUntil = Date.now() + PAUSE_AFTER_FAILURE_MS;
      this.logger.warn(`[${requestId}] Video edit type match failed (${(err as Error).message}); changes go to the edit model for ${PAUSE_AFTER_FAILURE_MS / 1000}s`);
      return null;
    }
  }

  /**
   * The kinds of clip closest to the request (cosine distance in pgvector) and the available models'
   * combined scores, best first. Null when video prompt types are off, nothing is close enough, or
   * the embedding or database is unavailable (the router then decides from the requirements alone).
   */
  async match(text: string, hints: VideoPromptTypeHints = {}, requestId = 'video-prompt-type'): Promise<VideoPromptTypeMatch | null> {
    if (!this.enabled || Date.now() < this.pausedUntil) return null;
    const input = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
    if (!input) return null;
    const { embeddingModel, minSimilarity, topTypes, margin, temperature } = this.config.promptTypes;
    const forced = hints.fromImage ? [ANIMATE_PHOTO_TYPE_ID] : [];
    try {
      const vector = toVector(await this.embedPrompt(input, requestId));
      const rows = await this.prisma.$queryRaw<VideoTypeRow[]>`
        SELECT t."id", t."family", t."name", t."style",
               1 - (t."embedding" <=> ${vector}::vector) AS "similarity",
               (SELECT json_agg(json_build_object('modelId', m."modelId", 'score', m."score") ORDER BY m."rank")
                  FROM "video_prompt_type_models" m
                  JOIN "video_models" vm ON vm."id" = m."modelId"
                 WHERE m."promptTypeId" = t."id" AND vm."available") AS "models"
          FROM "video_prompt_types" t
         WHERE t."embedding" IS NOT NULL AND t."embeddingModel" = ${embeddingModel}
         ORDER BY (t."id" = ANY(${forced}::int[])) DESC, t."embedding" <=> ${vector}::vector
         LIMIT ${topTypes + 2 + forced.length}::int`;
      const match = combineVideoPromptTypes(rows, forced, { minSimilarity, topTypes, margin, temperature });
      if (!match) {
        const closest = rows[0] ? `${rows[0].name} ${Number(rows[0].similarity).toFixed(2)}` : 'none';
        this.logger.log(`[${requestId}] No video prompt type close enough (closest: ${closest}); routing by requirements`);
      }
      return match;
    } catch (err) {
      this.pausedUntil = Date.now() + PAUSE_AFTER_FAILURE_MS;
      this.logger.warn(`[${requestId}] Video prompt type match failed (${(err as Error).message}); routing by requirements for ${PAUSE_AFTER_FAILURE_MS / 1000}s`);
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
      requestId: `${requestId}:video-prompt-type`,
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
