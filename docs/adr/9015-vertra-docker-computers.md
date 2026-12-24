# 9015. Dedicated computers from preallocated Docker applications

Accepted, 2026-12-24.

## Context

A small self-hosted installation can run one server and several isolated applications
from two Docker images. The account has a fixed RAM budget. Managing containers in
the server, sharing its filesystem or giving it control of a hosting account would
expose unrelated applications and their data to an agent.

## Decision

`MACHINE_PROVISIONING=docker` is opt-in for a private installation. The operator
starts a fixed number of independent applications, each with one persistent disk
and one runner. There is no Docker daemon, infrastructure credential or host
filesystem in the server or a runner. The deployment uses the existing device
token endpoint and dedicated-machine credentials (ADRs 0056 and 0279).

For each computer the operator generates a 256-bit random ticket with a deadline.
The worker gets the ticket. The server gets only the SHA-256 digest of the whole
ticket, including the deadline. A pending request can match only an active agent
in an open workspace created and still managed by the pinned owner. We reuse
`servedOrgs` to exclude workspaces created by an invited account. Public sign-up,
a shared host computer and a remote sandbox cannot be enabled in this mode.

Within one database transaction, the server finds the first eligible agent in
creation order, issues and redeems a dedicated machine grant, and records that
the ticket was spent until its original deadline. The record is independent of
workspace lifetime. A disk cannot be automatically reassigned, even when the
agent disconnects, is archived or is removed. If a grant was committed but the
response was lost, retire the computer and replace its ticket and disk.

## Consequences

Waiting computers use their allocated memory. The server never grows the pool,
stops a computer or recycles an agent's files. An additional agent waits for a
fresh computer and can still use tools independent of the computer. The right
hand created with a workspace is also an agent. Operators must plan for that slot.

Back up each application separately and keep the server secret stable. Restore
the matching server and computer state together. Do not clone an enrolled disk
into a different slot. See [the Vertra guide](../deploy-vertra-cloud.md).

## Amendment 2026-12-24 — Coding CLIs in the dedicated image

The managed computer has no interactive installer. Its Linux/amd64 image carries Claude Code, Codex, Cursor Agent,
OpenCode, Grok Build, Antigravity CLI and Devin CLI. The build downloads pinned packages from vendor distribution
endpoints and checks each digest before extraction. The runtime user runs each version check sequentially without
network access. Only the verified inventory travels in the runner's hello. Credentials remain on the matching disk.

With `start --image-clis <file>`, the inventory replaces periodic probes. A missing or incomplete file prevents
startup. Reconnecting uses the last known sign-in state. An explicit account listing checks saved accounts serially.
An agent starts a program for its turn, can resume the saved thread on a later turn and leaves no warm CLI. The runner
stays connected so it can accept work. The desktop and other installations without this flag keep their existing policy.

The general desktop admission floor exceeds the entire 512 MiB allocation. The dedicated runner accepts at most one
brain turn or routing call at a time. It checks the container cgroup before each one and returns `no_slot` if less than
320 MiB is available. Without a memory reading the single slot still applies. This is a starting budget. Long turns,
browsers, desktop tools and child processes can still exhaust a container. The hosting quota stays allocated while idle.
