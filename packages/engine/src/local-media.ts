import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MediaModel, MediaRequest } from "@talos/adapters";
import { and, type Database, eq, inArray, schema } from "@talos/db";
import { z } from "zod";
import { ConflictError, TooManyError, ValidationError } from "./errors";
import { MEDIA_REF_LIMITS, type MediaDeps, type MediaRow, mediaRefType, saveGeneratedFile } from "./media-generation";
import { enqueue, type JobHandler } from "./outbox";

// ADR 9016. The worker has only the spool and the operator's read-only weights. No route can supply a path.
export const LOCAL_MEDIA_JOB = "media.local";
const { mediaGenerations } = schema;
const IMAGE: MediaModel = {
  id: "talos-sd",
  kind: "image",
  label: "Stable Diffusion",
  description: "",
  qualities: ["512px"],
  defaultQuality: "512px",
  aspects: ["1:1", "16:9", "9:16"],
  maxRefs: 0,
  prices: { "512px": 0 },
};
const VIDEO: MediaModel = {
  id: "talos-wan",
  kind: "video",
  label: "Wan 2.1",
  description: "",
  qualities: ["432p"],
  defaultQuality: "432p",
  aspects: ["16:9", "9:16"],
  audio: "none",
  durations: { min: 2, max: 4, fixed: [2, 4], default: 2 },
  modesByQuality: { "432p": ["text_to_video"] },
  inputs: { images: 0, videos: 0, audios: 0, firstFrame: false, lastFrame: false },
  prices: { "432p": 0 },
};

async function readPrivate(path: string, limit: number, maxAge?: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.size > limit || (maxAge && Date.now() - st.mtimeMs > maxAge))
      throw new Error("Invalid or stale worker file");
    const bytes = Buffer.alloc(st.size);
    const { bytesRead } = await file.read(bytes, 0, st.size, 0);
    if (bytesRead !== st.size) throw new Error("Incomplete worker file");
    return bytes;
  } finally {
    await file.close();
  }
}

/** A fresh heartbeat, including during inference. Never reuse a paid or stale catalog. */
export async function localMediaCatalog(dir: string): Promise<MediaModel[] | null> {
  try {
    const state = z
      .object({ image: z.boolean(), video: z.boolean() })
      .parse(JSON.parse((await readPrivate(join(dir, "status.json"), 1024, 30_000)).toString()));
    return [...(state.image ? [IMAGE] : []), ...(state.video ? [VIDEO] : [])];
  } catch {
    return null;
  }
}

export async function startLocalMedia(
  db: Database,
  models: MediaModel[],
  orgId: string,
  userId: string,
  ask: MediaRequest & { clientId: string },
): Promise<MediaRow> {
  const model = models.find((m) => m.id === ask.model);
  if (
    !model ||
    ask.audio ||
    ask.refs?.length ||
    ask.videoRefs?.length ||
    ask.audioRefs?.length ||
    ask.firstFrame ||
    ask.lastFrame ||
    (ask.mode !== undefined && !(model.kind === "video" && ask.mode === "text_to_video")) ||
    (ask.quality !== undefined && ask.quality !== model.defaultQuality) ||
    (ask.aspect !== undefined && !model.aspects.includes(ask.aspect)) ||
    (ask.seconds !== undefined && !(model.durations?.fixed ?? [0]).includes(ask.seconds))
  ) {
    throw new ValidationError("Escolha um modelo local e opções compatíveis.");
  }
  const options = {
    aspect: ask.aspect ?? (model.kind === "image" ? "1:1" : "16:9"),
    quality: model.defaultQuality,
    seconds: ask.seconds ?? model.durations?.default ?? 0,
    audio: false,
  };
  // Deterministic UUIDv8, scoped to the workspace and person. Replaying a click cannot enqueue another inference.
  const key = createHash("sha256")
    .update(JSON.stringify(["media.local", orgId, userId, ask.clientId]))
    .digest("hex");
  const id = `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
  return db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(mediaGenerations)
      .values({
        id,
        orgId,
        userId,
        kind: model.kind,
        model: model.id,
        prompt: ask.prompt,
        options,
        credits: 0,
      })
      .onConflictDoNothing()
      .returning();
    if (inserted) {
      // The local GPU serves all tenants serially. Bound the queue even for many different clicks.
      const pending = await tx
        .select({ id: mediaGenerations.id })
        .from(mediaGenerations)
        .where(
          and(
            eq(mediaGenerations.orgId, orgId),
            eq(mediaGenerations.status, "running"),
            inArray(mediaGenerations.model, [IMAGE.id, VIDEO.id]),
          ),
        )
        .limit(5);
      if (pending.length > 4) throw new TooManyError("Aguarde a conclusão de um pedido de mídia.");
      await enqueue(tx, {
        orgId,
        kind: LOCAL_MEDIA_JOB,
        payload: { generationId: id },
        dedupeKey: `media.local:${id}`,
      });
      return inserted;
    }
    const [row] = await tx
      .select()
      .from(mediaGenerations)
      .where(and(eq(mediaGenerations.orgId, orgId), eq(mediaGenerations.userId, userId), eq(mediaGenerations.id, id)));
    if (
      !row ||
      row.model !== model.id ||
      row.prompt !== ask.prompt ||
      row.options.aspect !== options.aspect ||
      row.options.seconds !== options.seconds
    )
      throw new ConflictError("Esse pedido já foi usado.");
    return row;
  });
}

async function optionalFile(path: string, limit: number) {
  try {
    return await readPrivate(path, limit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** A short outbox turn publishes or picks up an atomic file, leaving the worker slots free during inference. */
export function localMediaHandler(deps: MediaDeps, dir: string | undefined): JobHandler {
  return async (job, ctx) => {
    const id = z.uuid().parse(job.payload.generationId);
    const orgId = job.orgId;
    if (!orgId) return;
    const scope = and(eq(mediaGenerations.orgId, orgId), eq(mediaGenerations.id, id));
    const [row] = await deps.db.select().from(mediaGenerations).where(scope);
    if (row?.status !== "running" || row.model !== (row.kind === "image" ? IMAGE.id : VIDEO.id)) return;
    const prefix = dir ? join(dir, id) : null;
    const again = () =>
      enqueue(deps.db, {
        orgId,
        kind: LOCAL_MEDIA_JOB,
        payload: { generationId: id },
        dedupeKey: `media.local:${id}:${job.id}`,
        runAt: new Date(Date.now() + 5000),
      });
    const finish = async () => {
      if (!prefix || !dir || !row.userId || (await optionalFile(`${prefix}.error`, 256))) return "failed";
      const bytes = await optionalFile(`${prefix}.out`, MEDIA_REF_LIMITS[row.kind]);
      if (bytes) {
        const contentType = row.kind === "image" ? "image/png" : "video/mp4";
        if (mediaRefType(bytes)?.contentType !== contentType) return "failed";
        if (ctx.owned && !(await ctx.owned())) return "stale";
        const saved = await saveGeneratedFile(deps, row, async () => ({ bytes, contentType }), { post: false });
        return saved.status;
      }
      const age = Date.now() - row.createdAt.getTime();
      if (age > 2 * 60 * 60_000 || (age > 90_000 && !(await localMediaCatalog(dir)))) return "failed";
      if (!(await optionalFile(`${prefix}.json`, 32_768))) {
        const request = {
          kind: row.kind,
          prompt: row.prompt,
          aspect: row.options.aspect,
          seconds: row.options.seconds,
        };
        const temp = join(dir, `${randomUUID()}.tmp`);
        try {
          await writeFile(temp, JSON.stringify(request), { mode: 0o600, flag: "wx" });
          await rename(temp, `${prefix}.json`);
        } finally {
          await unlink(temp).catch(() => {});
        }
      }
      return "running";
    };
    let result: string;
    try {
      result = await finish();
      if (result === "stale") return;
      if (result === "running") {
        await again();
        return;
      }
    } catch {
      if (!ctx.finalAttempt) throw new Error("Local media job could not be processed");
      result = "failed";
    }
    if (result === "failed") {
      await deps.db
        .update(mediaGenerations)
        .set({
          status: "failed",
          error: "O gerador local não concluiu o pedido.",
          finishedAt: new Date(),
        })
        .where(and(scope, eq(mediaGenerations.status, "running")));
      ctx.failed?.(new Error("Local media generation failed"));
    }
    if (prefix) await Promise.all([".json", ".out", ".error"].map((ext) => unlink(prefix + ext).catch(() => {})));
  };
}
