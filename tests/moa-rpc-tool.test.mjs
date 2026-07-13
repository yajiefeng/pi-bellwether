import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

async function writeExecutable(filePath, content) {
  await writeFile(filePath, content, "utf8");
  await chmod(filePath, 0o755);
}

test("herdr_moa_round returns exact RPC text and closes its Herdr runner", async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-bw-moa-"));
  const fakeHome = path.join(tempDir, "home");
  const binDir = path.join(fakeHome, ".local", "bin");
  const herdrLog = path.join(tempDir, "herdr.jsonl");
  const registry = path.join(tempDir, "registry.json");
  const piCommandLog = path.join(tempDir, "pi-commands.jsonl");
  const exactReply = Array.from({ length: 700 }, (_, index) => `Exact RPC advice ${index + 1}`).join("\n");
  await mkdir(binDir, { recursive: true });

  await writeExecutable(path.join(binDir, "pi"), `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const newline = buffer.indexOf("\\n");
    if (newline === -1) break;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const command = JSON.parse(line);
    appendFileSync(process.env.PI_BW_FAKE_PI_LOG, JSON.stringify(command) + "\\n");
    if (command.type === "prompt") {
      process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: "prompt", success: true }) + "\\n");
      if (process.env.PI_BW_FAKE_PI_HANG !== "1") process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    } else if (command.type === "get_last_assistant_text") {
      process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: "get_last_assistant_text", success: true, data: { text: ${JSON.stringify(exactReply)} } }) + "\\n");
    }
  }
});
`);

  await writeExecutable(path.join(binDir, "herdr"), `#!/usr/bin/env node
import { appendFileSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
appendFileSync(process.env.PI_BW_FAKE_HERDR_LOG, JSON.stringify(args) + "\\n");
const success = (result = {}) => process.stdout.write(JSON.stringify({ result }) + "\\n");
if (args[0] === "agent" && args[1] === "list") {
  success({ agents: [] });
} else if (args[0] === "agent" && args[1] === "start") {
  const separator = args.indexOf("--");
  const options = args.slice(3, separator);
  const command = args.slice(separator + 1);
  let cwd = process.cwd();
  const env = { ...process.env };
  for (let index = 0; index < options.length; index += 1) {
    if (options[index] === "--cwd") cwd = options[++index];
    else if (options[index] === "--env") {
      const entry = options[++index];
      const equals = entry.indexOf("=");
      env[entry.slice(0, equals)] = entry.slice(equals + 1);
    }
  }
  const output = openSync(process.env.PI_BW_FAKE_RUNNER_LOG, "a");
  const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: ["ignore", output, output] });
  child.unref();
  writeFileSync(process.env.PI_BW_FAKE_REGISTRY, JSON.stringify({ pid: child.pid, paneId: "pane-reference-1" }));
  success({ agent: { pane_id: "pane-reference-1" } });
} else if (args[0] === "agent" && args[1] === "get") {
  success({ agent: { pane_id: "pane-reference-1", agent_status: "idle" } });
} else if (args[0] === "agent" && args[1] === "read") {
  success({ read: { text: "terminal text must not be used" } });
} else if (args[0] === "pane" && args[1] === "run") {
  process.stdout.write("");
} else if (args[0] === "pane" && args[1] === "close") {
  const state = JSON.parse(readFileSync(process.env.PI_BW_FAKE_REGISTRY, "utf8"));
  try { process.kill(-state.pid, "SIGTERM"); } catch {}
  success({});
} else {
  process.stderr.write("Unexpected fake Herdr command: " + JSON.stringify(args) + "\\n");
  process.exit(2);
}
`);

  const originalHome = process.env.HOME;
  Object.assign(process.env, {
    HOME: fakeHome,
    PI_BW_FAKE_HERDR_LOG: herdrLog,
    PI_BW_FAKE_REGISTRY: registry,
    PI_BW_FAKE_PI_LOG: piCommandLog,
    PI_BW_FAKE_RUNNER_LOG: path.join(tempDir, "runner.log"),
  });
  t.after(async () => {
    process.env.HOME = originalHome;
    delete process.env.PI_BW_FAKE_PI_HANG;
    try {
      const state = JSON.parse(await readFile(registry, "utf8"));
      process.kill(-state.pid, "SIGKILL");
    } catch {}
    await rm(tempDir, { recursive: true, force: true });
  });

  const { default: bellwether } = await import(`../extensions/pi-bellwether.ts?test=${Date.now()}`);
  const tools = new Map();
  bellwether({
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
  });

  const tool = tools.get("herdr_moa_round");
  assert.ok(tool, "herdr_moa_round should be registered");
  await assert.rejects(
    tool.execute("tool-call-existing", {
      task: "Do not scrape this TUI.",
      refs: ["existing-reference"],
      referenceMode: "existing",
    }),
    /terminal capture cannot provide an exact assistant response/,
  );

  const result = await tool.execute("tool-call-1", {
    task: "Review this architecture.",
    refs: ["reference-1"],
    referenceMode: "stateless",
    timeoutMs: 5_000,
    intervalMs: 250,
  });

  assert.equal(result.details.results[0].text, exactReply);
  assert.equal(result.details.results[0].error, undefined);

  const herdrCommands = (await readFile(herdrLog, "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(herdrCommands.some((args) => args[0] === "agent" && args[1] === "start"));
  assert.ok(herdrCommands.some((args) => args[0] === "pane" && args[1] === "close"));
  assert.equal(herdrCommands.some((args) => args[0] === "agent" && args[1] === "read"), false);

  const piCommands = (await readFile(piCommandLog, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(piCommands.map((command) => command.type), ["prompt", "get_last_assistant_text"]);

  process.env.PI_BW_FAKE_PI_HANG = "1";
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  await assert.rejects(
    tool.execute("tool-call-2", {
      task: "Hang until cancelled.",
      refs: ["reference-abort"],
      referenceMode: "stateless",
      timeoutMs: 5_000,
    }, controller.signal),
    /MoA reference round incomplete;[\s\S]*Aborted/,
  );
  const commandsAfterAbort = (await readFile(herdrLog, "utf8")).trim().split("\n").map(JSON.parse);
  const closeCommands = commandsAfterAbort.filter((args) => args[0] === "pane" && args[1] === "close");
  assert.equal(closeCommands.length, 2, "aborting must still close the Herdr runner pane");
});
