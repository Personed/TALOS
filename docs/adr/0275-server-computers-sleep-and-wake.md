# 0275. Server-hosted workspace computers sleep and wake by themselves

- Status: Proposed
- Date: 2026-12-12
- Amends: ADR 0161 (the operator's standby becomes the server provisioning mode's own control), ADR 9010 (the Vertra service receives the workspace computer by default)

## Context

`MACHINE_PROVISIONING=server` already starts one runner per workspace on the server's own host, but the runner stays resident forever. On a small host such as Vertra's 2 GB service, a workspace whose agents are idle still pays the runner's CPU and RAM. ADR 0161 defines standby, `wanted_at` and `machineActivity`, but expects an external operator to decide when to sleep and wake; the unified Vertra deploy has no such operator.

## Decision

1. In `server` provisioning the server itself is the operator. An in-process worker tick (`serverSandboxSleep`, every 2 seconds) reconciles each managed computer. No separate daemon or Python dependency exists.
2. A computer with no queued or running workspace run, no run waiting for it, no running machine task, no live hold, no active browser handoff and no recent direct `wanted_at` for `SERVER_SANDBOX_IDLE_MS` (5 minutes) is marked in standby and its runner process is stopped. Stopping the process is what makes its CPU and RAM cost zero. Once its first hello has completed and agents have received it, a computer never used at all is already idle and sleeps on the first reconciliation; before that hello it is still being set up and is never put back to sleep. People's ordinary visits elsewhere in the app do not count as computer use; direct work or interest in the computer does.
3. A computer in standby starts again when the same activity read says it is busy. The launcher starts the already paired runner from its persistent sandbox home; no new enrollment code or person action is needed. The runner's next real `hello` is still the only thing that clears `standby_at` (ADR 0161), so the apps keep showing the computer as asleep until it is actually back.
4. A managed computer not in standby is supposed to be awake. If its runner is missing because the server restarted or the runner exited, it starts again while it still has idle time left; one already past its idle time is put in standby instead. After a close, restart attempts wait `SERVER_SANDBOX_RESTART_MS` (10 seconds) to avoid a tight crash loop.
5. Server-hosted runners dial the server over loopback where the HTTP bind covers it, rather than leaving the host through the public edge and coming back. `SandboxLauncher` gains `start` and `stop` beside `launch`. `stop` only asks the child to exit; a later `start` or pairing waits for the old process's exit before spawning its replacement, so two runners never share one sandbox home. The runner inherits only host settings it needs, never the server's secrets, and its single-use enrollment file is removed after the pairing attempt.
6. The Vertra template enables this default: `MACHINE_PROVISIONING=server`, `SERVER_SANDBOX_DIR=/app/data/sandboxes` (persistent with the databases) and the runner bundle already shipped in `apps/web/dist/runner/agentes-runner.mjs`. The prebuilt verifier requires that bundle. The template version becomes 1.6.0 because its runtime environment changes.

## Consequences

- A new workspace receives its computer without manual pairing, and existing agents with no computer are attached on the runner's first hello as before.
- Idle Vertra instances keep only the core server and WhatsApp gateway resident; waking a computer normally takes a few seconds, within the engine's existing minute-long wake wait.
- Background work that must keep the computer alive must be represented as a run, machine task, live hold, active handoff or direct computer use. An untracked process left behind by a completed turn is not a reason to keep paying for the computer.
- A manual operator standby remains meaningful: in server mode the same reconciliation stops the runner while nobody wants it.
