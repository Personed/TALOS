// A fake `claude` for brain tests: speaks stream-json in and out like
// `claude -p --input-format stream-json --output-format stream-json`.
// Each start appends its argv, $CLAUDE_CONFIG_DIR, its folder, $ANTHROPIC_API_KEY,
// $ANTHROPIC_AUTH_TOKEN, the OAuth token it holds (`oauthToken`: read where
// $CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR says, as Claude Code does, or $CLAUDE_CODE_OAUTH_TOKEN),
// $CLAUDE_CODE_OAUTH_TOKEN itself (`oauthEnv`), the descriptor (`oauthFd`) and its `--settings`
// file's `env` and its `--append-system-prompt-file`'s text (`system`) to $FAKE_CLAUDE_LOG (one JSON line).
// Prompts drive it: "CRASH" exits mid-turn once (marker file in the log's
// folder), "SLOW" answers after 300 ms, "TOOL" calls one of our tools and one
// of its own, "LIMIT" hits the plan limit, "AUTH" fails to authenticate,
// "RATE" says the 5-hour window is at 84%, "COMPACT" compacts its history first (`compact_boundary`), "PWTOOL" runs a shell call with $AGENT_PW in its command; "STEER…" and "BGSELF" below (live
// steering, background tasks), "ECHOKEY" answers with $ANTHROPIC_AUTH_TOKEN and "ECHOTOKEN" with
// the OAuth token it holds (as an agent's shell could print them), "ECHOSPLIT" with that token in two
// deltas, each 150 ms before the next line, "KEY401" is refused by the endpoint and retries for good
// (as Claude Code 2.1.310 does, ten times with backoff), "ASKCONTROL" asks for an elicitation on stdout and answers
// with what it got back, "ECHOSHAPE" prints a token-shaped text in two deltas, "ECHOLONGSHAPE" one that goes on over
// three after its prefix, "KEY403" is forbidden by it (a model or account switched off), "HANG…" (the API's pings
// going on in "HANGPING", inside an open thinking block in "HANGTHINK"), "LONGTHINK", "LONGTOOL", "OURTOOLWAIT",
// "RETRYWAIT" and "QUIETWAIT" go quiet (see below). Control requests: `initialize`, and `get_usage`
// as $FAKE_CLAUDE_USAGE says ("" a Max plan's windows, "signed_out", "error",
// "hang": never).
// With `--json-schema` it is a route (`brain.route`): the prompt on stdin, one JSON result whose
// `structured_output` gives the schema's first handle 0.9, and a line with the system prompt and the
// prompt in the log. "SLOW_ROUTE" never answers, "BAD_ROUTE" answers no JSON.
// Without `--input-format` it is a background task (`task.start`): the prompt as plain text on stdin, one
// result, then it exits. Like Claude Code, it is signed in only with a token, a key, or a sign-in in its
// config folder ($CLAUDE_CONFIG_DIR, else ~/.claude: a `.credentials.json` there); otherwise its result is
// "Not logged in · Please run /login" (exit 1). "SLOWTASK" takes 30 s, "SLOWKEY" 3 s, "ECHOKEY" answers with
// $ANTHROPIC_AUTH_TOKEN, "NOSESSION" refuses its session flag after 1.5 s (exit 1).
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, readFileSync, readSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const log = process.env.FAKE_CLAUDE_LOG;
// As Claude Code 2.1.314: a token on a descriptor is read at the start (up to a newline), which is then closed and
// its variable dropped.
const oauthFd = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ?? null;
let fdToken = null;
if (oauthFd) {
  const fd = Number(oauthFd);
  const buf = Buffer.alloc(4096);
  let got = "";
  while (!got.includes("\n")) {
    const n = readSync(fd, buf);
    if (n === 0) break;
    got += buf.toString("utf8", 0, n);
  }
  closeSync(fd);
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
  fdToken = got.trim() || null;
}
const heldToken = fdToken ?? process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null;
if (log) {
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? null;
  const apiKey = process.env.ANTHROPIC_API_KEY ?? null;
  const authToken = process.env.ANTHROPIC_AUTH_TOKEN ?? null;
  const oauthToken = heldToken;
  const oauthEnv = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null;
  const baseUrl = process.env.ANTHROPIC_BASE_URL ?? null;
  const compactWindow = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? null;
  const disableAutoCompact = process.env.DISABLE_AUTO_COMPACT ?? null;
  const autoMemoryOff = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null;
  const at = args.indexOf("--settings");
  let settingsEnv = null;
  let settingsFastMode = null;
  try {
    const parsedSettings = at >= 0 ? JSON.parse(readFileSync(args[at + 1], "utf8")) : null;
    settingsEnv = parsedSettings?.env ?? null;
    settingsFastMode = parsedSettings?.fastMode ?? null;
  } catch {}
  const sysAt = args.indexOf("--append-system-prompt-file");
  let system = null;
  try {
    system = sysAt >= 0 ? readFileSync(args[sysAt + 1], "utf8") : null;
  } catch {}
  appendFileSync(
    log,
    `${JSON.stringify({ pid: process.pid, args, configDir, cwd: process.cwd(), apiKey, authToken, oauthToken, oauthEnv, oauthFd, baseUrl, settingsEnv, settingsFastMode, compactWindow, disableAutoCompact, autoMemoryOff, system })}\n`,
  );
}
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
if (process.env.FAKE_SPAWN_PIDS) {
  const pidsFile = process.env.FAKE_SPAWN_PIDS;
  const childEnv = { ...process.env };
  delete childEnv.FAKE_SPAWN_PIDS;
  const startChild = (script, detached) =>
    new Promise((resolve) => {
      const c = spawn(process.execPath, ["-e", script], {
        env: childEnv,
        stdio: ["ignore", "pipe", "ignore"],
        detached,
      });
      c.stdout.once("data", () => {
        c.stdout.destroy();
        c.unref();
        resolve(c.pid);
      });
    });
  const [mcpPid, devPid] = await Promise.all([
    startChild(
      'process.on("SIGTERM", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 10000);',
      false,
    ),
    startChild('process.stdout.write("ready\\n"); setInterval(() => {}, 10000);', true),
  ]);
  appendFileSync(pidsFile, `${JSON.stringify({ cliPid: process.pid, mcpPid, devPid })}\n`);
}
if (flag("--json-schema") !== undefined) {
  await route();
  process.exit(0);
}
if (flag("--input-format") === undefined) await task();

async function task() {
  let prompt = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) prompt += chunk;
  const id = flag("--resume") ?? flag("--session-id") ?? "none";
  const say = (o) => process.stdout.write(`${JSON.stringify({ ...o, session_id: id })}\n`);
  say({ type: "system", subtype: "init" });
  const home = process.env.CLAUDE_CONFIG_DIR ?? path.join(process.env.HOME ?? "/nonexistent", ".claude");
  const key = process.env.ANTHROPIC_AUTH_TOKEN ?? process.env.ANTHROPIC_API_KEY;
  if (!heldToken && !key && !existsSync(path.join(home, ".credentials.json"))) {
    say({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" });
    process.exit(1);
  }
  if (prompt.includes("SLOWTASK")) await new Promise((resolve) => setTimeout(resolve, 30_000));
  if (prompt.includes("SLOWKEY")) await new Promise((resolve) => setTimeout(resolve, 3000));
  if (prompt.includes("NOSESSION")) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    say({ type: "result", subtype: "error_during_execution", is_error: true, result: `No conversation found: ${id}` });
    process.exit(1);
  }
  const result = prompt.includes("ECHOKEY") ? `key ${key}` : `done: ${prompt.trim()}`;
  say({ type: "result", subtype: "success", is_error: false, result });
  process.exit(0);
}

async function route() {
  let prompt = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) prompt += chunk;
  const system = readFileSync(flag("--system-prompt-file"), "utf8");
  if (log) appendFileSync(log, `${JSON.stringify({ pid: process.pid, route: true, system, prompt })}\n`);
  if (prompt.includes("SLOW_ROUTE")) await new Promise((resolve) => setTimeout(resolve, 120_000));
  if (prompt.includes("BAD_ROUTE")) {
    process.stdout.write("Sorry, I can't help with that.\n");
    return;
  }
  const schema = JSON.parse(flag("--json-schema"));
  const handle = schema.properties?.scores?.items?.properties?.handle?.enum?.[0];
  const answer = { needs_agent: 0.9, scores: handle ? [{ handle, score: 0.9 }] : [], reason: "a fake route" };
  process.stdout.write(
    `${JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 3847,
      result: JSON.stringify(answer),
      structured_output: answer,
      usage: { input_tokens: 2, cache_read_input_tokens: 2597, cache_creation_input_tokens: 0, output_tokens: 750 },
      modelUsage: { "claude-haiku-5-5": { inputTokens: 2, outputTokens: 750 } },
    })}\n`,
  );
}
const session = flag("--resume") ?? flag("--session-id") ?? "none";
if (flag("--resume") && process.env.FAKE_CLAUDE_NO_SESSION) {
  process.stderr.write(`No conversation found with session ID: ${session}\n`);
  process.exit(1);
}
if (flag("--session-id") && process.env.FAKE_CLAUDE_SESSION_TAKEN) {
  process.stderr.write(`Session ID ${session} is already in use.\n`);
  process.exit(1);
}
const out = (o) => process.stdout.write(`${JSON.stringify({ ...o, session_id: session })}\n`);
// $FAKE_CLAUDE_VERSION: the version its init line says (logs only).
const version = process.env.FAKE_CLAUDE_VERSION;
// $FAKE_CLAUDE_CAPS: its init `capabilities`, comma-separated (unset: none, an old CLI that can't be steered).
// With msg_lifecycle_v1 each line with a `uuid` says `command_lifecycle` queued → started (read) → completed.
const caps = process.env.FAKE_CLAUDE_CAPS ? process.env.FAKE_CLAUDE_CAPS.split(",") : null;
const lifecycle = caps?.includes("msg_lifecycle_v1") === true;
// $FAKE_CLAUDE_NO_RESULT_UUIDS: results never list what they read (only the lifecycle says it).
const resultUuids = !process.env.FAKE_CLAUDE_NO_RESULT_UUIDS;
const lifecycleOf = (uuid, state) => {
  if (lifecycle && uuid) out({ type: "command_lifecycle", command_uuid: uuid, state });
};
// Its init lists its tools as Claude Code does: `--tools` (absent: its own), our bridge's, and $FAKE_CLAUDE_EXTRA_TOOL
// (one a new version adds whatever `--tools` says). $FAKE_CLAUDE_NO_TOOL_LIST: no lists at all.
const mcpServers = (() => {
  try {
    return Object.keys(JSON.parse(readFileSync(flag("--mcp-config") ?? "", "utf8")).mcpServers ?? {});
  } catch {
    return [];
  }
})();
const toolsFlag = flag("--tools");
const initTools = [
  ...(toolsFlag === undefined ? ["Bash", "Read", "Edit"] : toolsFlag.split(",").filter(Boolean)),
  ...(mcpServers.includes("agentes") ? ["mcp__agentes__post_message"] : []),
  ...(process.env.FAKE_CLAUDE_EXTRA_TOOL ? [process.env.FAKE_CLAUDE_EXTRA_TOOL] : []),
];
// Claude Code says `init` as each turn starts.
const init = () =>
  out({
    type: "system",
    subtype: "init",
    model: flag("--model") ?? "claude-sonnet",
    ...(version ? { claude_code_version: version } : {}),
    ...(caps ? { capabilities: caps } : {}),
    ...(process.env.FAKE_CLAUDE_NO_TOOL_LIST
      ? {}
      : { tools: initTools, mcp_servers: mcpServers.map((name) => ({ name, status: "connected" })) }),
  });
init();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let turns = 0;
let currentModel = flag("--model") ?? "claude-sonnet";
let currentEffort = flag("--effort") ?? null;
let currentFastMode = (() => {
  const at = args.indexOf("--settings");
  try {
    return at >= 0 ? Boolean(JSON.parse(readFileSync(args[at + 1], "utf8")).fastMode) : false;
  } catch {
    return false;
  }
})();
const controlLog = process.env.FAKE_CLAUDE_CONTROL_LOG;
// Lines wait here: a turn may read the ones sent while it runs ("STEER"), the rest start the next turns.
const queue = [];
let wake = null;
let closed = false;
let controlAnswer = null;
let interrupted = false;
let wakeInterrupt = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let control = null;
  try {
    control = JSON.parse(line);
  } catch {}
  if (control?.type === "control_request") return answerControl(control);
  if (control?.type === "control_response") {
    controlAnswer = control.response;
    wake?.();
    return;
  }
  queue.push(line);
  try {
    lifecycleOf(JSON.parse(line).uuid, "queued");
  } catch {}
  wake?.();
});
rl.on("close", () => {
  closed = true;
  wake?.();
});
const waitForLine = (ms) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    wake = () => {
      clearTimeout(t);
      resolve();
    };
  }).finally(() => {
    wake = null;
  });
(async () => {
  for (;;) {
    const line = queue.shift();
    if (line !== undefined) await answer(line);
    else if (closed) process.exit(0);
    else await waitForLine(60_000);
  }
})();

async function answer(line) {
  const msg = JSON.parse(line);
  const prompt = String(msg.message?.content ?? "");
  const read = msg.uuid ? [msg.uuid] : [];
  lifecycleOf(msg.uuid, "started");
  // "ORPHANS": as Claude Code 2.1.351 resumes a session whose process died with commands in the background: their
  // notice, closed by an empty result with no call to the model, then the prompt.
  if (turns === 0 && args.includes("--resume") && prompt.includes("ORPHANS")) {
    out({
      type: "system",
      subtype: "task_notification",
      task_id: "old1",
      status: "stopped",
      reason: "unfinished_at_resume",
    });
    init();
    out({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 0,
      duration_api_ms: 0,
      result: "",
      origin: { kind: "task-notification" },
      queued_turn_count: 0,
    });
    await waitForLine(50);
    init();
  }
  if (turns > 0) init();
  let steered = "";
  let moved = false;
  turns++;
  // "STEER": a tool runs, then the messages sent meanwhile are read at its boundary (same turn).
  // "STEERLATE": the turn ends before reading them (they start the next turn).
  // "STEERDROP": they vanish unread and nothing waits (a CLI that lost them).
  // "STEERBG": the tool runs as task bg1; a "now" message moves it to the background and is read at once;
  // after the result the task ends and the CLI runs a turn of its own ("background finished").
  // "STEERBGHANG": the moved task never ends.
  // "STEERINFLIGHT": emits a tool_use BEFORE waiting for the steer, so `inFlight().length > 0` when steered.
  // "STEERABORT": emits a tool_use, waits for a "now" steer, returns `terminal_reason: "aborted_tools"` without
  // the steer uuid, then runs a follow-up turn that reads the steer.
  if (prompt.includes("STEER")) {
    const bg = prompt.includes("STEERBG");
    const abortMode = prompt.includes("STEERABORT");
    const inFlightBeforeWait = bg || abortMode || prompt.includes("STEERINFLIGHT");
    if (inFlightBeforeWait) {
      out({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "s1", name: "Bash", input: { command: "make" } }] },
        parent_tool_use_id: null,
      });
      if (bg)
        out({ type: "system", subtype: "task_started", task_id: "bg1", tool_use_id: "s1", is_backgrounded: false });
    }
    if (queue.length === 0) await waitForLine(3000);
    if (abortMode && queue.length > 0) {
      out({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        terminal_reason: "aborted_tools",
        result: "",
        usage: { input_tokens: 5, output_tokens: 2 },
        ...(version ? { queued_turn_count: 0 } : {}),
      });
      await sleep(20);
      const m = JSON.parse(queue.shift());
      out({
        type: "system",
        subtype: "init",
        session_id: session,
        ...(version ? { claude_code_version: version } : {}),
        ...(caps ? { capabilities: caps } : {}),
      });
      if (m.uuid) lifecycleOf(m.uuid, "started");
      const answer = `aborted-followup +${m.priority ?? "-"}/${m.origin?.kind ?? "-"}: ${m.message?.content ?? ""}`;
      out({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
        parent_tool_use_id: null,
      });
      out({
        type: "result",
        subtype: "success",
        is_error: false,
        result: answer,
        usage: { input_tokens: 10, output_tokens: 7 },
        ...(m.uuid && resultUuids ? { user_message_uuid: m.uuid, user_message_uuids: [m.uuid] } : {}),
        ...(version ? { queued_turn_count: 0 } : {}),
      });
      if (m.uuid) lifecycleOf(m.uuid, "completed");
      return;
    }
    if (prompt.includes("STEERDROP")) queue.length = 0;
    else if (!prompt.includes("STEERLATE")) {
      moved = bg && queue.some((l) => JSON.parse(l).priority === "now");
      if (!inFlightBeforeWait) {
        out({
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "s1", name: "Bash", input: { command: "make" } }] },
          parent_tool_use_id: null,
        });
      }
      if (moved) out({ type: "system", subtype: "task_updated", task_id: "bg1", patch: { is_backgrounded: true } });
      out({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "s1", content: moved ? "moved to the background" : "built" }],
        },
        parent_tool_use_id: null,
      });
      while (queue.length) {
        const m = JSON.parse(queue.shift());
        if (m.uuid) read.push(m.uuid);
        lifecycleOf(m.uuid, "started");
        steered += ` +${m.priority ?? "-"}/${m.origin?.kind ?? "-"}: ${m.message?.content ?? ""}`;
      }
      // Read before the turn ends (the lifecycle says so first).
      await sleep(50);
    }
  }
  // "BGSELF": the model starts a task in the background itself; it ends after the turn, and the CLI
  // runs a turn of its own then, nobody asking ("stray").
  if (prompt.includes("BGSELF")) {
    out({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "serve" } }] },
      parent_tool_use_id: null,
    });
    out({ type: "system", subtype: "task_started", task_id: "self1", tool_use_id: "b1", is_backgrounded: true });
    out({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "running in the background" }] },
      parent_tool_use_id: null,
    });
  }
  // "SERVE": the model starts a dev server in the background; it runs until a later "UNSERVE" stops it.
  if (prompt.includes("SERVE") && !prompt.includes("UNSERVE")) {
    out({ type: "system", subtype: "task_started", task_id: "srv", tool_use_id: "v1", is_backgrounded: true });
  }
  if (prompt.includes("UNSERVE")) {
    out({ type: "system", subtype: "task_updated", task_id: "srv", patch: { status: "killed" } });
  }
  const marker = log ? path.join(path.dirname(log), "crashed") : "";
  if (prompt.includes("CRASH") && marker && !existsSync(marker)) {
    writeFileSync(marker, "");
    out({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } },
      parent_tool_use_id: null,
    });
    await sleep(20);
    process.exit(3);
  }
  // "DIES": every process dies saying why on stderr, as a Node crash ends (the line, its stack, Node's version).
  // "KILLED": the first does; the next is killed (SIGKILL) with nothing to say.
  if (marker && (prompt.includes("DIES") || prompt.includes("KILLED"))) {
    const killed = `${marker}-killed`;
    if (prompt.includes("KILLED") && existsSync(killed)) process.kill(process.pid, "SIGKILL");
    if (prompt.includes("KILLED")) writeFileSync(killed, "");
    process.stderr.write(
      "TypeError: Cannot read properties of undefined (reading 'x')\n    at run (/home/nina/app/cli.js:10:20)\n\nNode.js v22.11.0\n",
    );
    await sleep(20);
    process.exit(3);
  }
  // "NOMCP<k>": the first k processes start without our MCP server, as Claude Code 2.1.326 does once it gave up on it:
  // a command its rules allow runs, and the next one, which needs the permission prompt, ends the process.
  const noMcp = /NOMCP(\d)/.exec(prompt);
  if (marker && noMcp) {
    const counter = `${marker}-nomcp`;
    const failed = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
    if (failed < Number(noMcp[1])) {
      writeFileSync(counter, String(failed + 1));
      out({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: `nm${failed}`, name: "Bash", input: { command: "mkdir -p out" } }],
        },
        parent_tool_use_id: null,
      });
      out({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: `nm${failed}`, content: "" }] },
        parent_tool_use_id: null,
      });
      process.stderr.write(
        "Error: MCP tool mcp__agentes__permission_prompt (passed via --permission-prompt-tool) not found. Available MCP tools: none\n",
      );
      await sleep(20);
      process.exit(1);
    }
  }
  // Silence: "HANGMODEL" starts the model's answer and goes quiet, once (its resumed process answers); "HANGPING" the
  // same while the API's pings go on every 40 ms (as Claude Code passes them on over an answer that stopped coming);
  // "HANGTHINK" the same inside an open thinking block (a think whose text is omitted, that never ends); "LONGTHINK"
  // thinks 900 ms with only pings inside its open block, then answers;
  // "HANGTOOL" runs a shell command with a 50 ms timeout that never ends, once, in a process group of its own as Claude
  // Code starts one (its pid in "<marker>-child"); "LONGTOOL" a command with a 2500 ms timeout, quiet 2000 ms till its
  // result; "HANGEVER" goes quiet every time;
  // "OURTOOLWAIT" calls one of our tools, quiet 700 ms till its result; "RETRYWAIT" says it retries in 800 ms and is
  // quiet 600 ms; "QUIETWAIT" is quiet 1500 ms, then answers.
  const hung = marker ? `${marker}-hung` : "";
  const hangOnce =
    (prompt.includes("HANGMODEL") ||
      prompt.includes("HANGPING") ||
      prompt.includes("HANGTHINK") ||
      prompt.includes("HANGTOOL")) &&
    hung &&
    !existsSync(hung);
  if (hangOnce || prompt.includes("HANGEVER")) {
    if (hung) writeFileSync(hung, "");
    if (prompt.includes("HANGTOOL")) {
      const child = spawn("sleep", ["999"], { detached: true, stdio: "ignore" });
      writeFileSync(`${marker}-child`, String(child.pid));
      out({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "h1", name: "Bash", input: { command: "sleep 999\nmore", timeout: 50 } }],
        },
        parent_tool_use_id: null,
      });
    } else {
      out({
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_hang" } },
        parent_tool_use_id: null,
      });
      if (prompt.includes("HANGTHINK")) {
        out({
          type: "stream_event",
          event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
          parent_tool_use_id: null,
        });
      }
      if (prompt.includes("HANGPING") || prompt.includes("HANGTHINK")) {
        setInterval(() => out({ type: "stream_event", event: { type: "ping" }, parent_tool_use_id: null }), 40);
      }
    }
    await sleep(600_000);
    return;
  }
  if (prompt.includes("LONGTHINK")) {
    const ev = (event) => out({ type: "stream_event", event, parent_tool_use_id: null });
    ev({ type: "message_start", message: { id: "msg_think" } });
    ev({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
    const pings = setInterval(() => ev({ type: "ping" }), 40);
    await sleep(900);
    clearInterval(pings);
    ev({ type: "content_block_stop", index: 0 });
  }
  if (prompt.includes("LONGTOOL")) {
    out({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "l1", name: "Bash", input: { command: "make", timeout: 2500 } }] },
      parent_tool_use_id: null,
    });
    await sleep(2000);
    out({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "l1", content: "built" }] },
      parent_tool_use_id: null,
    });
  }
  if (prompt.includes("OURTOOLWAIT")) {
    out({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "o1", name: "mcp__agentes__search_context", input: { q: "x" } }] },
      parent_tool_use_id: null,
    });
    await sleep(700);
    out({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "o1", content: "found" }] },
      parent_tool_use_id: null,
    });
  }
  if (prompt.includes("RETRYWAIT")) {
    out({
      type: "system",
      subtype: "api_retry",
      attempt: 1,
      max_retries: 10,
      retry_delay_ms: 800,
      error: "overloaded",
    });
    await sleep(600);
  }
  const retries = /RETRIES(\d+)/.exec(prompt);
  if (retries) {
    const count = Number(retries[1]);
    for (let i = 1; i <= count; i++) {
      out({
        type: "system",
        subtype: "api_retry",
        attempt: i,
        max_retries: 10,
        retry_delay_ms: 100 * i,
        error: "overloaded",
      });
    }
  }
  if (prompt.includes("QUIETWAIT")) await sleep(1500);
  if (prompt.includes("ASKCONTROL")) {
    out({
      type: "control_request",
      request_id: "c1",
      request: { subtype: "elicitation", message: "Paste your token" },
    });
    if (!controlAnswer) await waitForLine(3000);
  }
  if (prompt.includes("INTERRUPTIBLE")) {
    interrupted = false;
    await new Promise((resolve) => {
      wakeInterrupt = resolve;
      setTimeout(resolve, 10_000);
    });
    wakeInterrupt = null;
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "" });
    return;
  }
  if (prompt.includes("SLOW")) await sleep(300);
  // $FAKE_CLAUDE_RATE_INFO: a `rate_limit_event` before anything else, its `rate_limit_info` as given (JSON).
  if (process.env.FAKE_CLAUDE_RATE_INFO) {
    const info = JSON.parse(process.env.FAKE_CLAUDE_RATE_INFO);
    out({ type: "rate_limit_event", rate_limit_info: info });
    if (info.status === "rejected") {
      out({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit" });
      return;
    }
  }
  if (prompt.includes("COMPACT") || prompt.startsWith("/compact")) {
    out({ type: "system", subtype: "compact_boundary", parent_tool_use_id: null });
  }
  if (prompt.includes("RATE")) {
    out({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed_warning",
        rateLimitType: "five_hour",
        utilization: 0.84,
        resetsAt: 1900000000,
      },
    });
  }
  if (prompt.includes("LIMIT")) {
    out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1900000000 } });
    out({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "You've hit your limit",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    return;
  }
  if (prompt.includes("KEY401")) {
    out({
      type: "system",
      subtype: "api_retry",
      attempt: 1,
      max_retries: 10,
      retry_delay_ms: 600,
      error_status: 401,
      error: "authentication_failed",
    });
    await sleep(60_000);
    return;
  }
  if (prompt.includes("KEY403")) {
    out({
      type: "assistant",
      parent_tool_use_id: null,
      error: "authentication_failed",
      message: { id: "msg_403", content: [{ type: "text", text: "API Error: 403" }] },
    });
    out({
      type: "result",
      subtype: "success",
      is_error: true,
      result: 'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"Account.Disabled"}}',
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    return;
  }
  if (prompt.includes("AUTH")) {
    out({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "Not logged in · Please run /login",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    return;
  }
  const half = Math.floor((heldToken ?? "").length / 2);
  const said = prompt.includes("ECHOKEY")
    ? [`token ${process.env.ANTHROPIC_AUTH_TOKEN} `, "printed"]
    : prompt.includes("ECHOTOKEN")
      ? [`token ${heldToken} `, "printed"]
      : prompt.includes("ECHOSPLIT")
        ? [`token ${heldToken?.slice(0, half)}`, `${heldToken?.slice(half)} printed`]
        : prompt.includes("ECHOSHAPE")
          ? ["token sk-ant-o", "at01-fakefakefake1234 printed"]
          : prompt.includes("ECHOLONGSHAPE")
            ? ["token sk-ant-oat01-fake", "fakefake", "fake1234 printed"]
            : ["Hello ", "world"];
  for (const text of said) {
    out({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      parent_tool_use_id: null,
    });
    if (/ECHOSPLIT|ECHOSHAPE|ECHOLONGSHAPE/.test(prompt)) await sleep(150);
  }
  const ctxUsage = /CTXUSAGE(\d+)/.exec(prompt);
  out({
    type: "assistant",
    message: {
      ...(ctxUsage
        ? {
            id: `msg_ctx_${turns}`,
            usage: {
              input_tokens: Number(ctxUsage[1]),
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          }
        : {}),
      content: [{ type: "text", text: "Hello world" }],
    },
    parent_tool_use_id: null,
  });
  if (prompt.includes("PWTOOL")) {
    // A shell call with $AGENT_PW written out in its command (a password with quotes and a backslash).
    out({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "p1", name: "Bash", input: { command: `login --pw '${process.env.AGENT_PW}'` } },
        ],
      },
      parent_tool_use_id: null,
    });
    out({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "p1", content: "ok" }] },
      parent_tool_use_id: null,
    });
  } else if (prompt.includes("TOOL")) {
    out({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "mcp__agentes__search_context", input: { query: "x" } },
          { type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } },
        ],
      },
      parent_tool_use_id: null,
    });
    out({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "found it" }] },
          { type: "tool_result", tool_use_id: "t2", content: "a.txt" },
        ],
      },
      parent_tool_use_id: null,
    });
  }
  const ctxWindow = Number(process.env.FAKE_CLAUDE_CONTEXT_WINDOW || "0");
  out({
    type: "result",
    subtype: "success",
    is_error: false,
    result:
      prompt.includes("ECHOKEY") ||
      prompt.includes("ECHOTOKEN") ||
      prompt.includes("ECHOSPLIT") ||
      prompt.includes("ECHOSHAPE") ||
      prompt.includes("ECHOLONGSHAPE")
        ? said.join("")
        : prompt.includes("ASKCONTROL")
          ? `control ${controlAnswer?.subtype}: ${controlAnswer?.error}`
          : prompt.includes("FASTSTATE")
            ? `state pid=${process.pid} model=${currentModel} effort=${currentEffort ?? "none"} fast=${currentFastMode}`
            : prompt.includes("STATE")
              ? `state pid=${process.pid} model=${currentModel} effort=${currentEffort ?? "none"}`
              : `echo ${turns}: ${prompt}${steered}`,
    usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, output_tokens: 7 },
    modelUsage: {
      [currentModel]: {
        inputTokens: 10,
        outputTokens: 7,
        ...(ctxWindow > 0 ? { contextWindow: ctxWindow } : {}),
      },
    },
    ...(read.length && resultUuids ? { user_message_uuid: read.at(-1), user_message_uuids: read } : {}),
    ...(version ? { queued_turn_count: queue.length } : {}),
  });
  for (const uuid of read) lifecycleOf(uuid, "completed");
  // "STEERBGHANG": the moved task never ends (a server): no notice, no turn of its own, ever.
  if (moved && prompt.includes("STEERBGHANG")) {
    // nothing
  }
  // "STEERBGSLOW": the moved task ends 800 ms after the result.
  else if (moved) await turnOfItsOwn("bg1", "background finished", 0, prompt.includes("STEERBGSLOW") ? 800 : 100);
  // Its own turn takes 300 ms ("BGSELFSTUCK": never ends).
  if (prompt.includes("BGSELF")) await turnOfItsOwn("self1", "stray", prompt.includes("BGSELFSTUCK") ? 60_000 : 300);
}

/** A control request on stdin, answered at once (`get_usage` as $FAKE_CLAUDE_USAGE says). */
function answerControl(req) {
  const reply = (subtype, body) =>
    process.stdout.write(
      `${JSON.stringify({ type: "control_response", response: { subtype, request_id: req.request_id, ...body } })}\n`,
    );
  if (controlLog) appendFileSync(controlLog, `${JSON.stringify({ pid: process.pid, request: req.request })}\n`);
  const mode = process.env.FAKE_CLAUDE_USAGE ?? "";
  const liveMode = process.env.FAKE_CLAUDE_LIVE_SETTERS ?? "";
  if (req.request?.subtype === "initialize") {
    if (liveMode === "init_hang") return;
    if (liveMode === "init_error") return reply("error", { error: "initialize unsupported" });
    return reply("success", { response: { commands: [] } });
  }
  if (req.request?.subtype === "set_model") {
    if (liveMode === "hang") return;
    if (liveMode === "error") return reply("error", { error: "set_model unsupported" });
    currentModel = String(req.request.model ?? "claude-sonnet");
    return reply("success", {});
  }
  if (req.request?.subtype === "apply_flag_settings") {
    if (liveMode === "hang") return;
    if (liveMode === "error") return reply("error", { error: "apply_flag_settings unsupported" });
    if ("effortLevel" in (req.request.settings ?? {})) currentEffort = req.request.settings?.effortLevel ?? null;
    if ("fastMode" in (req.request.settings ?? {})) currentFastMode = req.request.settings?.fastMode ?? false;
    return reply("success", {});
  }
  // The interrupt (docs/adr/doug-0068-agent-as-cli-session.md §5): an "INTERRUPTIBLE" turn ends with its result.
  if (req.request?.subtype === "interrupt") {
    interrupted = true;
    wakeInterrupt?.();
    return reply("success", {});
  }
  if (req.request?.subtype !== "get_usage") return reply("error", { error: "not supported" });
  if (mode === "hang") return;
  if (mode === "error") return reply("error", { error: "get_usage failed" });
  if (mode === "signed_out") {
    return reply("success", { response: { subscription_type: null, rate_limits_available: false, rate_limits: null } });
  }
  reply("success", {
    response: {
      subscription_type: "max",
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 42, resets_at: "2030-01-01T15:40:00.000Z" },
        seven_day: { utilization: 81.6, resets_at: "2030-01-04T10:00:00.000Z" },
        seven_day_opus: { utilization: 12, resets_at: null },
        seven_day_sonnet: null,
        model_scoped: [{ display_name: "Fable", utilization: 5, resets_at: null }],
        extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
      },
      behaviors: null,
    },
  });
}

/** A background task ends `after` ms on: its notice starts a turn nobody sent (it answers `text`, `ms` later). */
async function turnOfItsOwn(taskId, text, ms = 0, after = 100) {
  await sleep(after);
  out({ type: "system", subtype: "task_updated", task_id: taskId, patch: { status: "completed" } });
  out({ type: "system", subtype: "task_notification", task_id: taskId, status: "completed" });
  init();
  out({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    parent_tool_use_id: null,
  });
  out({ type: "assistant", message: { content: [{ type: "text", text }] }, parent_tool_use_id: null });
  await sleep(ms);
  out({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    usage: { input_tokens: 3, output_tokens: 2 },
    ...(version ? { queued_turn_count: queue.length } : {}),
  });
}
