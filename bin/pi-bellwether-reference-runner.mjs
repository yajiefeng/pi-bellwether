#!/usr/bin/env node

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { chmod, mkdir, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

function parseArgs(argv) {
  let socketPath;
  let piPath;

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag === "--socket" || flag === "--pi") && value) {
      if (flag === "--socket") socketPath = value;
      else piPath = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown or incomplete argument: ${flag}`);
  }

  if (!socketPath) throw new Error("--socket is required");
  if (!piPath) throw new Error("--pi is required");
  return { socketPath, piPath };
}

function attachJsonlReader(stream, onRecord, onError) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const consume = () => {
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      let line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line) continue;
      try {
        onRecord(JSON.parse(line));
      } catch (error) {
        onError(error);
      }
    }
  };

  stream.on("data", (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    consume();
  });
  stream.on("end", () => {
    buffer += decoder.end();
    consume();
    if (buffer.trim()) onError(new Error("Pi RPC stdout ended with an incomplete JSONL record."));
  });
}

class PiRpcClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = new Map();
    this.failure = undefined;

    attachJsonlReader(
      child.stdout,
      (record) => this.onRecord(record),
      (error) => this.fail(error),
    );
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.on("error", (error) => this.fail(error));
    child.on("exit", (code, signal) => {
      if (!this.failure) this.fail(new Error(`Pi RPC exited before shutdown (code=${code}, signal=${signal}).`));
    });
  }

  onRecord(record) {
    if (!record || typeof record !== "object") return;
    if (record.type === "response" && typeof record.id === "string") {
      const pending = this.pending.get(record.id);
      if (pending) {
        this.pending.delete(record.id);
        if (record.success) pending.resolve(record);
        else pending.reject(new Error(record.error || `${record.command || "RPC command"} failed.`));
      }
      return;
    }

    const waiters = this.eventWaiters.get(record.type);
    if (!waiters?.length) return;
    this.eventWaiters.delete(record.type);
    for (const waiter of waiters) waiter.resolve(record);
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error instanceof Error ? error : new Error(String(error));
    for (const pending of this.pending.values()) pending.reject(this.failure);
    this.pending.clear();
    for (const waiters of this.eventWaiters.values()) {
      for (const waiter of waiters) waiter.reject(this.failure);
    }
    this.eventWaiters.clear();
  }

  waitForEvent(type) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const waiters = this.eventWaiters.get(type) || [];
      waiters.push({ resolve, reject });
      this.eventWaiters.set(type, waiters);
    });
  }

  send(type, fields = {}) {
    if (this.failure) return Promise.reject(this.failure);
    const id = `runner-${this.nextId++}`;
    const command = { id, type, ...fields };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify(command)}\n`, (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async runPrompt(prompt) {
    const settled = this.waitForEvent("agent_settled");
    try {
      await this.send("prompt", { message: prompt });
      await settled;
    } catch (error) {
      void settled.catch(() => {});
      throw error;
    }
    const response = await this.send("get_last_assistant_text");
    const text = response?.data?.text;
    if (typeof text !== "string") throw new Error("Pi RPC returned no assistant text after agent_settled.");
    return text;
  }
}

const { socketPath, piPath } = parseArgs(process.argv.slice(2));
const piArgs = [
  "--mode", "rpc",
  "--no-session",
  "--no-tools",
  "--no-context-files",
  "--no-skills",
  "--no-prompt-templates",
  "--no-extensions",
];
const pi = spawn(piPath, piArgs, {
  cwd: process.cwd(),
  env: process.env,
  stdio: ["pipe", "pipe", "pipe"],
});
const rpc = new PiRpcClient(pi);
let activeRequest = false;
let shuttingDown = false;

await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
await rm(socketPath, { force: true });

const server = net.createServer((socket) => {
  attachJsonlReader(
    socket,
    async (request) => {
      const id = request && typeof request.id === "string" ? request.id : undefined;
      if (!id || request.type !== "run" || typeof request.prompt !== "string") {
        socket.write(`${JSON.stringify({ id, type: "result", success: false, error: "Expected { id, type: 'run', prompt }." })}\n`);
        return;
      }
      if (activeRequest) {
        socket.write(`${JSON.stringify({ id, type: "result", success: false, error: "Reference runner is already processing a request." })}\n`);
        return;
      }

      activeRequest = true;
      try {
        const text = await rpc.runPrompt(request.prompt);
        socket.write(`${JSON.stringify({ id, type: "result", success: true, text })}\n`);
        process.stdout.write("Reference response captured through Pi RPC.\n");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        socket.write(`${JSON.stringify({ id, type: "result", success: false, error: message })}\n`);
      } finally {
        activeRequest = false;
      }
    },
    (error) => socket.destroy(error),
  );
});

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();

  if (pi.exitCode === null) {
    pi.kill("SIGTERM");
    const exited = await Promise.race([
      onceChildExit(pi).then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 1_000)),
    ]);
    if (!exited && pi.exitCode === null) {
      pi.kill("SIGKILL");
      await Promise.race([
        onceChildExit(pi),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
    }
  }

  await rm(socketPath, { force: true }).catch(() => {});
  process.exit(exitCode);
}

function onceChildExit(child) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", resolve));
}

server.on("error", (error) => {
  process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  void shutdown(1);
});
server.listen(socketPath, async () => {
  await chmod(socketPath, 0o600);
  process.stdout.write("Pi RPC reference runner ready.\n");
});

process.on("SIGINT", () => void shutdown(130));
process.on("SIGTERM", () => void shutdown(143));
process.on("SIGHUP", () => void shutdown(129));
