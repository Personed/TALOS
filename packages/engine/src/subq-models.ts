import { createHash } from "node:crypto";
import { readCapped } from "@talos/adapters";
import { MODEL_CATALOG, PROVIDERS } from "@talos/providers";
import { TtlCache } from "./cache";

/** Only versioned, priced chat models can serve an agent. The listing also contains Snap and rolling aliases. */
const savantIds = Object.keys(MODEL_CATALOG).filter((id) => MODEL_CATALOG[id]?.provider === "subq");
type List = ReadonlySet<string> | null;
const lists = new TtlCache<{ models: List; refreshAt: number; validUntil: number }>(24 * 60 * 60_000, 512);
const pending = new Map<string, Promise<List>>();

async function readModels(open: () => Promise<string | null>, read: typeof fetch): Promise<List> {
  try {
    const key = await open();
    if (!key) return null;
    const res = await read(`${PROVIDERS.subq.baseURL}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return res.status === 401 || res.status === 403 ? new Set<string>() : null;
    }
    const bytes = await readCapped(res, 256 * 1024);
    if (!bytes) return null;
    const data: unknown = JSON.parse(new TextDecoder().decode(bytes))?.data;
    if (!Array.isArray(data) || !data.every((m) => typeof m?.id === "string" && m.id.length > 0)) return null;
    return new Set(savantIds.filter((id) => data.some((m) => m.id === id)));
  } catch {
    return null;
  }
}

/** Cache only the discovered ids. A rotated key has a new ciphertext even if its row id stays the same. */
export async function subqModels(
  row: { orgId: string; id: string; secretCiphertext: string },
  open: () => Promise<string | null>,
  read: typeof fetch = fetch,
  refresh = false,
): Promise<List> {
  const version = createHash("sha256").update(row.secretCiphertext).digest("hex");
  const id = `${row.orgId}:${row.id}:${version}`;
  const running = pending.get(id);
  if (running) return running;
  const cached = lists.get(id);
  if (!refresh && cached && cached.refreshAt > Date.now()) return cached.validUntil > Date.now() ? cached.models : null;
  const task = readModels(open, read)
    .then((fresh) => {
      const now = Date.now();
      const previous = cached && cached.validUntil > now ? cached.models : null;
      const models = fresh ?? previous;
      lists.set(id, {
        models,
        refreshAt: now + (fresh ? 10 : 1) * 60_000,
        // Failures never extend the lifetime of a stale list.
        validUntil: fresh ? now + 24 * 60 * 60_000 : (cached?.validUntil ?? 0),
      });
      return models;
    })
    .finally(() => pending.delete(id));
  pending.set(id, task);
  return task;
}
