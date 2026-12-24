/**
 * Structured session-start counters and replacement contracts (docs/adr/doug-0093-stable-cli-session.md).
 * Logs carry only fixed metadata (`provider`, `reason`, `count`, `agentId`, `sessionId`) — never conversation text.
 */

export type SessionStartReason =
  | "new-session"
  | "configuration-change"
  | "missing-session"
  | "retired-session"
  | "provider-switch"
  | "account-switch"
  | "manual-reset"
  | "parallel-work"
  | "background-run"
  /** A conversation's session past `CONVERSATION_SESSION_CAP` (doug-0068 addendum 2026-12-06). */
  | "session-cap"
  /** A verified stage checkpoint rotated the session mid-run (docs/adr/doug-0198-stage-checkpoints-and-session-rotation.md). */
  | "stage-complete";

export type SessionReplacementReason = SessionStartReason;

/** Contract describing the session replaced when a new CLI session begins, for replacement-session handoff hooks. */
export interface SessionReplacement {
  sessionId: string;
  reason: SessionReplacementReason;
}

const sessionStarts = new Map<string, number>();

/** Records a new CLI session start, increments its `(provider, reason)` counter, and emits a structured log line. */
export function recordSessionStart(
  provider: string,
  reason: SessionStartReason,
  meta: { agentId: string; sessionId: string },
  log?: (line: string) => void,
): number {
  const key = `${provider}:${reason}`;
  const count = (sessionStarts.get(key) ?? 0) + 1;
  sessionStarts.set(key, count);
  const line = `[session] started provider=${provider} reason=${reason} count=${count} agentId=${meta.agentId} sessionId=${meta.sessionId}`;
  if (log) log(line);
  else console.info(line);
  return count;
}

/** Snapshot of recorded session-start counts keyed by `${provider}:${reason}` (tests, observability). */
export function sessionStartCounts(): Record<string, number> {
  return Object.fromEntries(sessionStarts.entries());
}

/** Resets in-memory session-start counters (tests only). */
export function resetSessionStartCounts(): void {
  sessionStarts.clear();
}
