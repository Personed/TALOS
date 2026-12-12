/*
 * The app's five places (docs/adr/doug-0055-redesign-vidro.md): Conversas, Portal, Decisões, Revisão and Ferramentas,
 * the phone's tab bar and the top of the web's sidebar. Pure, for the web and the phone app. Nothing is gone: every
 * tool that had a row of its own is a tile of Ferramentas, and every address still opens what it names.
 */

/** The places, in the order they show. */
export const PLACES = ["conversations", "portal", "decisions", "review", "tools"] as const;
export type Place = (typeof PLACES)[number];

/** What each place opens, under `/org/{orgId}`. */
export const PLACE_PATHS: Readonly<Record<Place, string>> = {
  conversations: "/conversations",
  portal: "/portal",
  decisions: "/waiting",
  review: "/review",
  tools: "/tools",
};

/** The pages each place holds besides its own, by their first segment under `/org/{orgId}/`. */
const HELD: Readonly<Record<string, Place>> = {
  conversations: "conversations",
  home: "conversations",
  c: "conversations",
  dm: "conversations",
  threads: "conversations",
  portal: "portal",
  waiting: "decisions",
  approvals: "decisions",
  proposals: "decisions",
  review: "review",
  tools: "tools",
  issues: "tools",
  kanban: "tools",
  routines: "tools",
  drive: "tools",
  calendar: "tools",
  whatsapp: "tools",
  dashboards: "tools",
  media: "tools",
  team: "tools",
  "task-manager": "tools",
  wiki: "tools",
  notifications: "tools",
  search: "tools",
  agents: "tools",
  memory: "tools",
  marketplace: "tools",
  apps: "tools",
};

/** The place a page of the workspace belongs to (`/org/{orgId}/…`), or null (the settings, a page of its own). */
export function placeOfPath(pathname: string): Place | null {
  const m = /^\/org\/[^/]+\/?([^/?#]*)/.exec(pathname);
  if (!m) return null;
  const first = m[1] ?? "";
  if (first === "") return "conversations";
  return HELD[first] ?? null;
}

/**
 * The tiles of Ferramentas, in order: the four the team opens most (Tarefas, Rotinas, Arquivos, Agenda), the ones the
 * phone mock shows next (WhatsApp, Painéis, Mídia, Time), then everything else that had a row in the old sidebar. Ids
 * are the sidebar's tools (`SidebarItem`) plus `whatsapp`, `notifications` and `memory` (Memória, what the agents learned).
 */
export const TOOL_TILES = [
  "issues",
  "routines",
  "drive",
  "calendar",
  "whatsapp",
  "dashboards",
  "media",
  "team",
  "kanban",
  "wiki",
  "taskManager",
  "approvals",
  "proposals",
  "notifications",
  "memory",
  "marketplace",
  "localApps",
] as const;
export type ToolTile = (typeof TOOL_TILES)[number];

/**
 * The tiles this workspace shows: Mídia only where the server makes media, WhatsApp only where it has numbers, none an
 * admin took out of the workspace (`hidden`, Settings › General).
 */
export function toolTilesHere(
  hidden: readonly string[],
  have: { media: boolean; whatsapp: boolean; localApps?: boolean },
): ToolTile[] {
  return TOOL_TILES.filter(
    (id) =>
      !hidden.includes(id) &&
      (id !== "media" || have.media) &&
      (id !== "whatsapp" || have.whatsapp) &&
      (id !== "localApps" || have.localApps === true),
  );
}
