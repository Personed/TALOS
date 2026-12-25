# 9016. Offline media generation and independent Drive history

Accepted for TALOS. Updates the defaults in doug-0011, doug-0135 and doug-0168.

The production default was a public wallet endpoint that returned 404. Merely opening the app
could attempt registration. A workspace with existing files then lost its gallery. A public
relay would also be a data recipient for generation prompts and attachments.

## Decision

* No default wallet registration in any environment. Ignore the two former public hostnames in
  existing settings. Explicit private relays and signed services remain available to installations
  that choose them. A local spool disables the relay and conflicts with a signed service.
  This also switches off other services funded solely by that relay. Keep existing wallet
  identities intact. Other integrations and separately configured agents are unchanged.
* The media library reads local rows by workspace and keeps Drive access checks. Advertise it
  independently of the paid capability, even during a generator outage. The page and mobile
  client expose only installed model kinds and omit paid controls in local mode.
* One offline worker per installation, with read-only operator-provided Diffusers directories and
  one private shared spool. No network, public listener, external job URLs, provider tokens or
  model downloads at runtime. Only the prompt, kind, aspect and duration enter the job file.
  The heartbeat reports installed pipelines every five seconds and expires after 30 seconds.
* A click creates a zero-credit generation and outbox job in one transaction. A name-based UUID
  scopes retries to workspace, person and click. Only the server selects filenames. The worker
  handles one request at a time, publishes a complete PNG, MP4 or failure marker by rename,
  and skips completed requests. Short outbox jobs collect the result using the usual Drive claim.
  Each workspace can have four pending jobs. Requests expire after two hours. Discard temporary files on completion. No database migration.
* The first local models accept text only. Video is silent. Agent tools, paid references and
  wallet billing stay separate. The operator supplies trusted weights, compute, content policies,
  storage and backups. The existing Drive and its configured storage remain the destination.

See [SELF_HOSTING.md](../../SELF_HOSTING.md#local-media) for activation and rollback.
