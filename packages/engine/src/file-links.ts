import { and, type Executor, eq, inArray, isNull, schema } from "@talos/db";
import { UUID } from "./authority";
import { fileLink } from "./message-links";

/** Standalone links in prose or Markdown. Leave links nested in another site's query alone. */
const GOOGLE_FILE = /(?<![^\s<(["'`*|])https?:\/\/(?:drive|docs|sheets|slides)\.google\.com\/[^\s<>()[\]"'`|\\*]+/gi;
const FILE_PATH =
  /^\/(?:(?:file|document|spreadsheets|presentation|forms|drawings)(?:\/u\/\d+)?\/)?d\/([^/]+)(?:\/|$)/i;

/** Only a complete file id counts. A resource key, fragment or part of a longer Google id can also contain a UUID. */
function fileId(link: string): string | undefined {
  const url = new URL(link);
  let id = FILE_PATH.exec(url.pathname)?.[1];
  if (/^\/(open|uc|thumbnail)\/?$/i.test(url.pathname)) {
    const ids = url.searchParams.getAll("id");
    if (ids.length === 1) id = ids[0];
  }
  return id && UUID.test(id) ? id.toLowerCase() : undefined;
}

/** Repair an agent's invented Google links to this workspace's files (ADR 0157). Opening still checks access. */
export async function withOwnFileLinks(db: Executor, orgId: string, text: string): Promise<string> {
  const fix = await resolveOwnFileLinks(db, orgId, text);
  return fix(text);
}

/** Resolve the links in a message and its report card together, in at most one query. */
export async function resolveOwnFileLinks(
  db: Executor,
  orgId: string,
  text: string,
): Promise<(line: string) => string> {
  const links = new Map<string, { id: string; punctuation: string }>();
  for (const [url] of text.matchAll(GOOGLE_FILE)) {
    const punctuation = /[.,;:!?]+$/.exec(url)?.[0] ?? "";
    const id = fileId(url.slice(0, url.length - punctuation.length));
    if (id) links.set(url, { id, punctuation });
  }
  if (!links.size) return (line) => line;
  const { artifacts } = schema;
  const ids = new Set(Array.from(links.values(), (link) => link.id));
  const rows = await db
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(and(eq(artifacts.orgId, orgId), isNull(artifacts.deletedAt), inArray(artifacts.id, [...ids])));
  const ours = new Set(rows.map((r) => r.id));
  return (line) =>
    line.replace(GOOGLE_FILE, (url) => {
      const link = links.get(url);
      return link && ours.has(link.id) ? fileLink(orgId, link.id) + link.punctuation : url;
    });
}
