# doug-0197 — Reusable scripts for recurring reads

Accepted 2026-12-16. Extends [0053](0053-routines-unattended-work.md).

A scheduled digest often starts with the same searches every day. Asking the model to plan
each one again adds a round trip and sends the growing conversation on every turn.

Talos compiles the common opening reads of consecutive successful runs into a small
declarative script. The completed run holds the candidate in its transcript. It expires
with the history and has no separate permissions or credentials. The executor can run it
before the first model turn on any brain. The Tool Gateway resolves and checks each read
again. Only current results go into the turn, framed as untrusted data.

The model still judges exceptions, chooses actions and writes each report. A changed job,
an interrupted sequence, a read needing approval or a missing script leaves the ordinary
tool loop available. Periodic runs without the script prevent automatic reads from becoming
their own permanent evidence. Event payloads, widget refreshes and proactive rounds have
their own context and keep their current execution paths.

The run trace marks scripted calls and records the number of reads completed. Compare
model calls and actual usage records for equivalent jobs to measure the effect.

Three limits keep a replay honest. The reads say when they were made, and a run that waited more than ten minutes before
any model answered makes them again. They never count as the run's own work, so a model that can't answer still gives way
to another. A date window moves with the slot only on the rhythm the last two runs showed: the same days apart, all on
weekdays or all on a weekend, and with no clock change between them.
