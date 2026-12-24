# doug-0198: Stage checkpoints and mid-run session rotation (`finish_stage`)

Status: accepted, 2026-12-16. This instance's own.

## Context

Between runs, a conversation's computer CLI session is replaced by a fresh session with a deterministic handoff once its
known occupancy reaches `CONVERSATION_SESSION_CAP` (80k tokens; `docs/adr/doug-0068-agent-as-cli-session.md`, addendum
2026-12-06). Within a single long run, however, the executor previously kept the same `run.brainSessionId` until the run
finished, regardless of how large the session grew.

Reports from multi-stage media workflows (such as editing a long video across transcription, cut list, scene generation,
render, and assembly) raised a **hypothesis** — not yet proven — that growing context inside a single long run contributes
to hallucinations and missed details, and prompted the question of whether an agent can clear its session between stages
without manual `/clear`. This ADR adopts a bounded, server-verified stage checkpoint mechanism to allow mid-run session
rotation at clean stage boundaries, without treating the hallucination-cause hypothesis as established fact.

## Decision

1. **Built-in `finish_stage` tool (`packages/engine/src/run-stages.ts`).** Registered in `apps/server/src/engine.ts`
   alongside `set_goal`, listed up front in the CLI session bridge (`cli-session/tool-catalog.ts`, `run-tools.ts`), and
   allowed by `tools/run-policy.ts` (`{ kind: "stage" }`) without approval on eligible runs. It accepts bounded inputs:
   - `stage`: stage name (≤ 120 chars);
   - `facts`: exact values the next stage needs (timecodes, take names, decisions, user choices; 1–20 items, ≤ 300 chars);
   - `files`: 1–10 paths on the agent's computer holding the stage's outputs, each with optional `json`, `duration_seconds`
     + `tolerance_seconds`, and `timecodes_for`;
   - `next`: the next stage in one line (≤ 240 chars).
   Credentials in inputs are masked with `maskCredentials`/`scrubSignIns`. The tool is listed only for interactive
   computer CLI runs (including long background works with `run.workId`), never for API models, routines
   (`run.background` / routine authority), or mission threads (missions already isolate plan items in separate sessions).

2. **Server-side verification before acceptance.** The agent's own claim that a stage is done is never accepted alone.
   `verifyStageOnComputer` uses the agent's existing computer `SandboxProvider` (`withSandbox`, `toolPath`, `shellQuote`,
   and `secretFilePaths` guards — never raw shell interpolation) with per-command and overall time limits:
   - every listed file must exist, be a regular non-empty file inside the agent’s workspace, and not be a secret file;
   - `json: true`: reads the file (up to 5 MiB) and checks valid JSON;
   - `duration_seconds`: probes local media duration with `ffprobe` using only the file protocol and checks `|measured - expected| <= tolerance_seconds`;
   - `timecodes_for`: parses timecodes from JSON or SRT/VTT (up to 5 MiB), checks that every entry can be read,
     `end > start`, non-negative, and that each fits within the referenced media file's `ffprobe` duration (0.5 s past
     it at most, or the file's `tolerance_seconds`: speech-to-text rounds its last cue up). Subtitles' starts may not go
     back; a cut list's may, since its order is the edit's.
   If a check cannot be run (`ffprobe` missing, computer offline/paused, command timeout, file over inline read cap), the
   tool reports `"not verified"` with the reason and never reports it as passed. Failed or unverifiable checks return an
   error with measured values and keep the current session so the agent can fix the issue.

3. **Turn-end session rotation gated by `CONVERSATION_SESSION_CAP`.** When verified, `finish_stage` records the stage in
   `ToolSideEffects.stageFinished` (kept on `agent_runs.transcript`; no database column or migration is added) and tells
   the agent to end its turn with no reply. At turn-end in `packages/engine/src/executor.ts` (when no tool calls are in
   flight and no approvals, questions, secrets, or screen handoffs are pending):
   - the stage is appended to `transcript.stages` (capped at `STAGES_MAX_PER_RUN = 12`);
   - `maxToolTurns` is still enforced;
   - current session occupancy is taken as the max of the turn's live context usage, `result.usage.maxContext`, and DB
     `sessionSize` (counted from where the run moved to that session, so a stage's fresh one isn't taken for the full one
     before it). Only when `!conversationResumes(currentSize)` (`>= 80,000` tokens) does the executor rotate: it
     derives a deterministic fresh `brainSessionId`, updates `agent_runs.brain_session_id`, rebinds
     `agent_cli_sessions` via `replaceBoundSession` (scoped to `oldSessionId` so parallel runs and other agents in the
     same conversation stay isolated), calls `ensureBrainSession`, `recordSessionStart(..., "stage-complete")`, and
     `deps.onSessionReplaced`, and writes a diagnostic `stageSessionRotated` (`from`, `to`, `stage`) context step;
   - below 80k or when size is unknown, the run continues in the same session (starting a new CLI session already costs
     ~45–56k tokens);
   - in both cases the run continues directly to `next`, posts nothing to chat, and **never** creates a
     `conversation_sessions` boundary (unlike `/clear`, which clears the channel for everyone).

4. **Deterministic stage handoff packet (zero model calls).** On the first turn of any fresh session of a run with
   finished stages (the rotated one, `HandoffReason = "stage_complete"`, or a later one after an account move or a lost
   session), `executor.ts` passes `buildStageHandoffPacket`: the conversation's newest messages (`recentConversation`, at
   most 12,000 chars, 6,000 of them kept however long the stages are: a request is often "go ahead" on what was agreed
   before it, and answers given mid-run are only there), the person's original request (plus any mid-run
   steering accumulated in `transcript.request`, bounded to 8,000 chars with a `history_read` message-ID pointer when
   truncated), the run's `set_goal` goal and checks, every verified stage's facts and file paths, `next`, explicit rules
   to read the verified files from disk and never fill missing values from memory, and a pointer to
   `history_search`/`history_read`. Agent-supplied stage data is framed inside `<external_data>` with `neutralizeUntrusted`
   so outside text cannot pose as instructions.

5. **Crash recovery, steering, pauses, loops, and UI.**
   - `transcript.pendingStage` persists across worker restarts and retries between the verified stage and the new
     session's first turn, so the first turn neither repeats the previous stage nor skips `next`, and is cleared once the
     new session's turn executes.
   - Mid-run steering messages remain on `transcript.request` and `pendingMessageIds` across rotation.
   - A later pause (approval/question/secret) resumes the new `run.brainSessionId`.
   - `checkStageLoop` enforces `STAGES_MAX_PER_RUN` (12) and rejects the same stage with the same files, or
     `finish_stage` called again with no new tool work since the last verified stage. A stage done again with other files
     (a person asked for a change) is a new checkpoint, and the later one counts.
   - An empty turn following a verified `finish_stage` is handled before `endQuietly` / `decideTurnEnd`, so it is neither
     treated as a finished run nor as an interrupted one; `continuation.ts` still governs all subsequent turns.
   - What the agent writes as it ends a turn on a checkpoint is not posted; the next turn is told so and given those words
     (`pendingStage.unsent`), so it never counts on someone having read them.
   - The finished stage is also kept in `transcript.messages` (`stageRecord`), which is all an API model that takes the run
     over reads.
   - `finish_stage` is in `UNCOUNTED_TOOLS` (a checkpoint is no work of its own), and maps to the existing localized
     `updatingPlan` label in `packages/client/src/lib/activity.ts` so no raw tool name is shown to people.

## Limits

- **Objective checks only.** Creative judgment and taste remain with the person; server verification covers file
  existence, non-emptiness, JSON syntax, `ffprobe` media duration, and JSON/SRT/VTT timecode bounds.
- **Computer and tooling dependency.** Duration and timecode checks require an online computer with `ffprobe`; without
  them the server reports `"not verified"` rather than passing.
- **Size and count bounds.** Inline JSON/SRT/VTT verification is capped at 5 MiB; runs are capped at 12 verified stages;
  the handoff packet is capped at 32,000 characters.
- **Prompt weight.** `finish_stage` is listed up front on CLI runs (~1 KB schema + description), adding modest weight to
  each CLI tool catalog without exceeding `cli-session-weight` ceilings.

## What was and was not measured

- **Verified by automated tests:** unit tests for input bounds, credential masking, SRT/VTT/JSON timecode parsing,
  untrusted framing, policy, and side-effect absorption; fake-computer verification tests (missing/empty files, bad JSON,
  duration tolerance, out-of-order/out-of-bounds timecodes, shell quoting, missing `ffprobe`, offline computer); and
  in-memory PGlite + fake-CLI end-to-end tests covering a 3-stage >80k run, below-cap/unknown-size no-rotation, mid-run
  steering preservation, open approval/question/secret/in-flight-tool guards, crash/retry between stage and new session,
  post-rotation pause/resume, 12-stage cap and no-work loop guard, turn cap and turn-end judge interaction, `run.workId`
  background work, routine/mission/API exclusion, and two-agent/two-run isolation (`packages/engine/test/run-stages.test.ts`).
- **Not measured:** no live LLM evaluation, no real `ffprobe` benchmark on long video files, and no production A/B
  measurement of whether mid-run rotation reduces hallucinations or changes end-to-end latency/token cost in real video
  pipelines. The hallucination hypothesis remains to be tested in real workloads.

### Continuing a stopped run in Talos

Continuar carries the completed stages into the new run so the next handoff can refer to their files and facts.
It leaves the old pending transition behind and resets the tool counter on those records. A repeated stage with the
same files remains a duplicate. A new stage can reuse a file after new work.
