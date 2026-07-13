import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";

const runnerPath = path.resolve("bin/pi-bellwether-reference-runner.mjs");

async function waitForSocket(socketPath, child) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`runner exited early with ${child.exitCode}`);
    try {
      await stat(socketPath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`runner socket was not created: ${socketPath}`);
}

function request(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      socket.end();
      resolve(JSON.parse(buffer.slice(0, newline)));
    });
    socket.on("error", reject);
  });
}

async function waitForMissing(filePath) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      await stat(filePath);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } catch {
      return;
    }
  }
  throw new Error(`path was not cleaned up: ${filePath}`);
}

test("returns the exact assistant reply through Pi RPC after agent_settled", async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-bw-rpc-"));
  const socketPath = path.join(tempDir, "runner.sock");
  const commandLog = path.join(tempDir, "commands.jsonl");
  const argvLog = path.join(tempDir, "argv.json");
  const pidLog = path.join(tempDir, "pid.txt");
  const fakePi = path.join(tempDir, "fake-pi.mjs");
  const exactReply = Array.from({ length: 700 }, (_, index) => `RPC line ${index + 1}`).join("\n") + "\nUnicode separators stay inside JSON: A B C";

  await writeFile(fakePi, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
writeFileSync(process.env.PI_BELLWETHER_TEST_ARGV_FILE, JSON.stringify(process.argv.slice(2)));
writeFileSync(process.env.PI_BELLWETHER_TEST_PID_FILE, String(process.pid));
process.on("SIGTERM", () => {});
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
    appendFileSync(process.env.PI_BELLWETHER_TEST_COMMAND_LOG, JSON.stringify(command) + "\\n");
    if (command.type === "prompt") {
      process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: "prompt", success: true }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    } else if (command.type === "get_last_assistant_text") {
      process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: "get_last_assistant_text", success: true, data: { text: ${JSON.stringify(exactReply)} } }) + "\\n");
    }
  }
});
`, "utf8");
  await chmod(fakePi, 0o755);

  const child = spawn(process.execPath, [runnerPath, "--socket", socketPath, "--pi", fakePi], {
    cwd: path.resolve("."),
    env: {
      ...process.env,
      PI_BELLWETHER_TEST_ARGV_FILE: argvLog,
      PI_BELLWETHER_TEST_COMMAND_LOG: commandLog,
      PI_BELLWETHER_TEST_PID_FILE: pidLog,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    try {
      const pid = Number(await readFile(pidLog, "utf8"));
      process.kill(pid, "SIGKILL");
    } catch {}
    await rm(tempDir, { recursive: true, force: true });
  });

  await waitForSocket(socketPath, child);
  const result = await request(socketPath, { id: "reference-1", type: "run", prompt: "Review this design." });

  assert.deepEqual(result, {
    id: "reference-1",
    type: "result",
    success: true,
    text: exactReply,
  });

  const commands = (await readFile(commandLog, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(commands.map((command) => command.type), ["prompt", "get_last_assistant_text"]);
  assert.equal(commands[0].message, "Review this design.");

  const argv = JSON.parse(await readFile(argvLog, "utf8"));
  assert.deepEqual(argv, [
    "--mode", "rpc",
    "--no-session",
    "--no-tools",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-extensions",
  ]);

  const piPid = Number(await readFile(pidLog, "utf8"));
  child.kill("SIGTERM");
  await once(child, "exit");
  await waitForMissing(socketPath);
  assert.throws(() => process.kill(piPid, 0), /ESRCH/, "runner shutdown must kill an uncooperative Pi RPC child");
  assert.equal(stderr, "");
});
