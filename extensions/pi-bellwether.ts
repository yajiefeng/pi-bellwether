import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 4 * 1024 * 1024;
const HERDR_BIN_CANDIDATES = [
  join(homedir(), ".local/bin/herdr"),
  "/opt/homebrew/bin/herdr",
  "/usr/local/bin/herdr",
  "herdr",
];
const PI_BIN_CANDIDATES = [
  join(homedir(), ".local/bin/pi"),
  "/opt/homebrew/bin/pi",
  "/usr/local/bin/pi",
  "pi",
];

const readSourceEnum = StringEnum(["visible", "recent", "recent-unwrapped"] as const);
const splitDirectionEnum = StringEnum(["right", "down"] as const);
const waitStatusEnum = StringEnum(["idle", "working", "blocked", "done", "unknown"] as const);
const moaReferenceModeEnum = StringEnum(["stateless", "existing"] as const);
const MOA_REFERENCE_ADVICE_START = "MOA_REFERENCE_ADVICE_START";
const MOA_REFERENCE_ADVICE_END = "MOA_REFERENCE_ADVICE_END";

type WaitStatus = "idle" | "working" | "blocked" | "done" | "unknown";
type MoaReferenceMode = "stateless" | "existing";

type JsonRecord = Record<string, unknown>;

type HerdrRun = {
  stdout: string;
  stderr: string;
  args: string[];
};

type HerdrJsonRun = HerdrRun & {
  envelope: JsonRecord;
  result: unknown;
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecords(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function getString(record: JsonRecord, key: string) {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function getBoolean(record: JsonRecord, key: string) {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function shellQuoteForDisplay(value: string) {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function commandForDisplay(args: string[]) {
  return ["herdr", ...args].map(shellQuoteForDisplay).join(" ");
}

async function firstExecutable(paths: string[]) {
  for (const path of paths) {
    if (path === "herdr") continue;
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Try next candidate.
    }
  }
  return "herdr";
}

function formatHerdrError(stdout: string, stderr: string, fallback: string) {
  const trimmedStdout = stdout.trim();
  if (trimmedStdout.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmedStdout) as unknown;
      if (isRecord(parsed) && isRecord(parsed.error)) {
        const code = getString(parsed.error, "code");
        const message = getString(parsed.error, "message");
        return [code, message].filter(Boolean).join(": ");
      }
    } catch {
      // Fall through to stderr/fallback.
    }
  }
  return stderr.trim() || trimmedStdout.slice(0, 1000) || fallback;
}

async function runHerdr(args: string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<HerdrRun> {
  const herdr = await firstExecutable(HERDR_BIN_CANDIDATES);

  return new Promise((resolve, reject) => {
    execFile(
      herdr,
      args,
      {
        signal: options.signal,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
      },
      (error, stdout, stderr) => {
        const out = String(stdout);
        const err = String(stderr);
        if (error) {
          const nodeError = error as Error & { code?: string | number };
          const reason = formatHerdrError(out, err, nodeError.message);
          reject(new Error(`${commandForDisplay(args)} failed${nodeError.code ? ` (${nodeError.code})` : ""}: ${reason}`));
          return;
        }
        resolve({ stdout: out, stderr: err, args });
      },
    );
  });
}

async function runHerdrJson(args: string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<HerdrJsonRun> {
  const run = await runHerdr(args, options);
  const stdout = run.stdout.trim();
  let parsed: unknown;

  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${commandForDisplay(args)} returned non-JSON output: ${message}\n${stdout.slice(0, 1000)}`);
  }

  if (!isRecord(parsed)) {
    throw new Error(`${commandForDisplay(args)} returned unexpected JSON: ${stdout.slice(0, 1000)}`);
  }

  if (isRecord(parsed.error)) {
    const code = getString(parsed.error, "code");
    const message = getString(parsed.error, "message") || "Unknown Herdr error";
    throw new Error(`${commandForDisplay(args)} failed${code ? ` (${code})` : ""}: ${message}`);
  }

  return {
    ...run,
    envelope: parsed,
    result: parsed.result,
  };
}

async function sendEnterToPane(paneId: string, signal?: AbortSignal) {
  return runHerdr(["pane", "run", paneId, ""], { signal });
}

async function runTextInPane(paneId: string, text: string, signal?: AbortSignal) {
  return runHerdr(["pane", "run", paneId, text], { signal });
}

function toolText(text: string, details: JsonRecord = {}) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

function clampLines(lines: unknown, fallback = 80) {
  if (typeof lines !== "number" || !Number.isFinite(lines)) return fallback;
  return Math.max(1, Math.min(500, Math.round(lines)));
}

function clampMilliseconds(value: unknown, fallback: number, max = 30 * 60_000) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(250, Math.min(max, Math.round(value)));
}

function formatAgent(record: JsonRecord, index: number) {
  const agent = getString(record, "agent") || "terminal";
  const status = getString(record, "agent_status") || "unknown";
  const cwd = getString(record, "cwd") || getString(record, "foreground_cwd") || "?";
  const terminalId = getString(record, "terminal_id") || "?";
  const paneId = getString(record, "pane_id") || "?";
  const workspaceId = getString(record, "workspace_id") || "?";
  const tabId = getString(record, "tab_id") || "?";
  const focused = getBoolean(record, "focused") ? " focused" : "";
  return `${index + 1}. ${agent} ${status}${focused}\n   terminal: ${terminalId}\n   pane:     ${paneId}\n   tab:      ${tabId}\n   workspace:${workspaceId}\n   cwd:      ${cwd}`;
}

function resultRecord(run: HerdrJsonRun) {
  return isRecord(run.result) ? run.result : {};
}

function formatAgentList(agentRun: HerdrJsonRun, paneRun?: HerdrJsonRun) {
  const agents = asRecords(resultRecord(agentRun).agents);
  const lines = [`Herdr agents (${agents.length})`];

  if (agents.length === 0) {
    lines.push("No detected agents.");
  } else {
    lines.push(...agents.map(formatAgent));
  }

  if (paneRun) {
    const panes = asRecords(resultRecord(paneRun).panes);
    lines.push("", `Herdr panes (${panes.length})`);
    if (panes.length === 0) {
      lines.push("No panes.");
    } else {
      lines.push(...panes.map(formatAgent));
    }
  }

  return lines.join("\n");
}

function prettyResult(run: HerdrJsonRun) {
  return JSON.stringify(run.result ?? run.envelope, null, 2);
}

function isWaitStatus(value: string): value is WaitStatus {
  return ["idle", "working", "blocked", "done", "unknown"].includes(value);
}

function normalizeStatuses(value: unknown, fallback: WaitStatus[] = ["idle", "done", "blocked"]) {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const statuses = raw
    .map((item) => String(item).trim())
    .filter((item): item is WaitStatus => isWaitStatus(item));
  return statuses.length > 0 ? Array.from(new Set(statuses)) : fallback;
}

function textLooksActive(text: string) {
  return text
    .split(/\r?\n/)
    .slice(-16)
    .some((line) => /\bWorking\.\.\.\s*$/.test(line.trim()));
}

function sanitizeAgentName(value: string) {
  const sanitized = value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || "reference";
}

export function extractReferenceAdvice(text: string) {
  let lastPair = "";
  let lastNonEmptyPair = "";
  let sawPair = false;
  let searchFrom = 0;

  while (searchFrom < text.length) {
    const start = text.indexOf(MOA_REFERENCE_ADVICE_START, searchFrom);
    if (start === -1) break;

    const adviceStart = start + MOA_REFERENCE_ADVICE_START.length;
    const end = text.indexOf(MOA_REFERENCE_ADVICE_END, adviceStart);
    if (end === -1) break;

    sawPair = true;
    lastPair = text.slice(adviceStart, end).trim();
    if (lastPair) lastNonEmptyPair = lastPair;
    searchFrom = end + MOA_REFERENCE_ADVICE_END.length;
  }

  return sawPair ? lastNonEmptyPair || lastPair : text.trim();
}

function hasReferenceAdvice(text: string) {
  return text.includes(MOA_REFERENCE_ADVICE_START)
    && text.includes(MOA_REFERENCE_ADVICE_END)
    && extractReferenceAdvice(text).length > 0;
}

async function waitForReferenceAdvice(params: {
  target: string;
  timeoutMs: number;
  intervalMs: number;
  lines: number;
  source: "visible" | "recent" | "recent-unwrapped";
  signal?: AbortSignal;
}) {
  const deadline = Date.now() + clampMilliseconds(params.timeoutMs, 300_000);
  const intervalMs = clampMilliseconds(params.intervalMs, 2_000, 30_000);
  const lines = clampLines(Math.max(params.lines, 120), 500);
  let text = "";

  while (Date.now() <= deadline) {
    const read = await readAgentText({
      target: params.target,
      lines,
      source: params.source,
      signal: params.signal,
    });
    text = read.text;
    if (hasReferenceAdvice(text)) {
      const current = await getAgentStatus(params.target, params.signal);
      return { text, status: current.status, timedOut: false };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining), params.signal);
  }

  const current = await getAgentStatus(params.target, params.signal);
  return { text, status: current.status, timedOut: true };
}

async function sleep(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("Aborted.");

  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("Aborted."));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function agentRecordFromRun(run: HerdrJsonRun) {
  const result = resultRecord(run);
  return isRecord(result.agent) ? result.agent : result;
}

async function getAgentStatus(target: string, signal?: AbortSignal) {
  const run = await runHerdrJson(["agent", "get", target], { signal });
  const agent = agentRecordFromRun(run);
  const status = getString(agent, "agent_status") || "unknown";
  return { run, agent, status: isWaitStatus(status) ? status : ("unknown" as WaitStatus) };
}

async function waitForAgentStatus(params: {
  target: string;
  statuses?: WaitStatus[];
  timeoutMs?: number;
  intervalMs?: number;
  signal?: AbortSignal;
}) {
  const statuses = params.statuses?.length ? params.statuses : ["idle", "done", "blocked"] as WaitStatus[];
  const timeoutMs = clampMilliseconds(params.timeoutMs, 300_000);
  const intervalMs = clampMilliseconds(params.intervalMs, 2_000, 30_000);
  const deadline = Date.now() + timeoutMs;
  let lastStatus: WaitStatus = "unknown";
  let lastRun: HerdrJsonRun | undefined;
  let lastAgent: JsonRecord | undefined;

  while (Date.now() <= deadline) {
    const current = await getAgentStatus(params.target, params.signal);
    lastStatus = current.status;
    lastRun = current.run;
    lastAgent = current.agent;
    if (statuses.includes(current.status)) {
      return { status: current.status, run: current.run, agent: current.agent, timedOut: false };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining), params.signal);
  }

  return { status: lastStatus, run: lastRun, agent: lastAgent, timedOut: true };
}

export async function waitForAgentAfterSubmit(
  params: {
    target: string;
    timeoutMs?: number;
    intervalMs?: number;
    startupTimeoutMs?: number;
    settleStatuses?: WaitStatus[];
    signal?: AbortSignal;
  },
  hooks: {
    getStatus?: typeof getAgentStatus;
    readText?: (target: string, signal?: AbortSignal) => Promise<string>;
    sleep?: typeof sleep;
  } = {},
) {
  const getStatus = hooks.getStatus || getAgentStatus;
  const readText = hooks.readText || (async (target: string, signal?: AbortSignal) => {
    const read = await readAgentText({ target, lines: 24, source: "recent-unwrapped", signal });
    return read.text;
  });
  const wait = hooks.sleep || sleep;
  const timeoutMs = clampMilliseconds(params.timeoutMs, 300_000);
  const intervalMs = clampMilliseconds(params.intervalMs, 2_000, 30_000);
  const startupTimeoutMs = clampMilliseconds(params.startupTimeoutMs, Math.min(15_000, timeoutMs), timeoutMs);
  const settleStatuses = params.settleStatuses?.length ? params.settleStatuses : ["idle", "done", "blocked"] as WaitStatus[];
  const deadline = Date.now() + timeoutMs;
  const startupDeadline = Date.now() + startupTimeoutMs;
  const startupIntervalMs = Math.min(intervalMs, 500);
  let lastStatus: WaitStatus = "unknown";
  let lastRun: HerdrJsonRun | undefined;
  let lastAgent: JsonRecord | undefined;

  while (Date.now() <= startupDeadline && Date.now() <= deadline) {
    const current = await getStatus(params.target, params.signal);
    lastStatus = current.status;
    lastRun = current.run;
    lastAgent = current.agent;
    if (current.status === "working") {
      break;
    }

    const remaining = Math.min(startupDeadline, deadline) - Date.now();
    if (remaining <= 0) break;
    await wait(Math.min(startupIntervalMs, remaining), params.signal);
  }

  if (lastStatus !== "working") {
    return {
      status: lastStatus,
      run: lastRun,
      agent: lastAgent,
      timedOut: true,
      started: false,
      phase: "startup" as const,
    };
  }

  while (Date.now() <= deadline) {
    const current = await getStatus(params.target, params.signal);
    lastStatus = current.status;
    lastRun = current.run;
    lastAgent = current.agent;
    if (settleStatuses.includes(current.status)) {
      const text = await readText(params.target, params.signal);
      if (textLooksActive(text)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await wait(Math.min(intervalMs, remaining), params.signal);
        continue;
      }
      return {
        status: current.status,
        run: current.run,
        agent: current.agent,
        timedOut: false,
        started: true,
        phase: "settled" as const,
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await wait(Math.min(intervalMs, remaining), params.signal);
  }

  return {
    status: lastStatus,
    run: lastRun,
    agent: lastAgent,
    timedOut: true,
    started: true,
    phase: "settle" as const,
  };
}

async function readAgentText(params: {
  target: string;
  lines?: number;
  source?: "visible" | "recent" | "recent-unwrapped";
  ansi?: boolean;
  signal?: AbortSignal;
}) {
  const source = params.source || "recent-unwrapped";
  const lines = clampLines(params.lines, 220);
  const format = params.ansi ? "ansi" : "text";
  const run = await runHerdrJson(["agent", "read", params.target, "--source", source, "--lines", String(lines), "--format", format], { signal: params.signal });
  const result = resultRecord(run);
  const read = isRecord(result.read) ? result.read : {};
  return { run, read, text: getString(read, "text") || "" };
}

async function listAgents(includePanes: boolean, signal?: AbortSignal) {
  const agentRun = await runHerdrJson(["agent", "list"], { signal });
  const paneRun = includePanes ? await runHerdrJson(["pane", "list"], { signal }) : undefined;
  return { agentRun, paneRun, summary: formatAgentList(agentRun, paneRun) };
}

function agentTarget(record: JsonRecord) {
  return getString(record, "name") || getString(record, "label") || getString(record, "terminal_id") || getString(record, "pane_id");
}

async function discoverReferenceTargets(signal?: AbortSignal) {
  const { agentRun } = await listAgents(false, signal);
  const agents = asRecords(resultRecord(agentRun).agents);
  return agents
    .map(agentTarget)
    .filter((target): target is string => Boolean(target && target.startsWith("reference-")));
}

function buildMoaReferenceMessage(task: string, index: number, count: number) {
  return [
    "You are a reference advisor in a Mixture of Agents (MoA) process. You are NOT the acting agent and you do NOT execute anything: do not call tools, run commands, browse, access files/repositories/URLs, modify files, start services, or submit code.",
    "",
    "A separate aggregator/orchestrator model holds those capabilities and will take the actual actions. Your job is to give your most intelligent analysis of the state provided by the aggregator: understand the goal, reason about the problem, advise on what to do next, surface concrete strategy, likely pitfalls, risks, and anything the acting agent may miss.",
    "",
    "Respond with advice directly. Do not apologize for lack of access. Do not answer the user as the final assistant. Your response is private guidance for the aggregator.",
    "",
    "Wrap only your advice between these exact marker lines so the aggregator can extract your answer cleanly:",
    MOA_REFERENCE_ADVICE_START,
    MOA_REFERENCE_ADVICE_END,
    "",
    `Reference ${index}/${count}. Aggregator task/context:`,
    task,
  ].join("\n");
}

async function launchContextForTarget(target: string | undefined, signal?: AbortSignal) {
  if (target) {
    const run = await runHerdrJson(["agent", "get", target], { signal });
    const agent = agentRecordFromRun(run);
    return {
      cwd: getString(agent, "cwd") || getString(agent, "foreground_cwd") || process.cwd(),
      workspaceId: getString(agent, "workspace_id"),
      tabId: getString(agent, "tab_id"),
    };
  }

  try {
    const { agentRun } = await listAgents(false, signal);
    const focused = asRecords(resultRecord(agentRun).agents).find((agent) => getBoolean(agent, "focused"));
    if (focused) {
      return {
        cwd: getString(focused, "cwd") || getString(focused, "foreground_cwd") || process.cwd(),
        workspaceId: getString(focused, "workspace_id"),
        tabId: getString(focused, "tab_id"),
      };
    }
  } catch {
    // Fall back to the Pi process cwd when Herdr cannot identify a focused pane.
  }

  return { cwd: process.cwd(), workspaceId: undefined, tabId: undefined };
}

async function startStatelessReferenceAgent(params: {
  label: string;
  runId: string;
  index: number;
  launchContext: { cwd?: string; workspaceId?: string; tabId?: string };
  signal?: AbortSignal;
}) {
  const pi = await firstExecutable(PI_BIN_CANDIDATES);
  const target = `${sanitizeAgentName(params.label)}-run-${params.runId}-${params.index}`;
  const args = buildStartArgs({
    name: target,
    command: [
      pi,
      "--no-tools",
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-extensions",
    ],
    cwd: params.launchContext.cwd,
    workspaceId: params.launchContext.workspaceId,
    tabId: params.launchContext.tabId,
    split: "down",
    env: ["PI_OFFLINE=1"],
    focus: false,
  });
  const run = await runHerdrJson(args, { signal: params.signal });
  const agent = agentRecordFromRun(run);
  const paneId = getString(agent, "pane_id");
  if (!paneId) throw new Error(`Started ${target}, but Herdr did not return a pane id.`);
  return { target, paneId, run };
}

async function runMoaReference(params: {
  target: string;
  task: string;
  index: number;
  count: number;
  timeoutMs: number;
  intervalMs: number;
  lines: number;
  source: "visible" | "recent" | "recent-unwrapped";
  signal?: AbortSignal;
}) {
  let status: WaitStatus = "unknown";
  let timedOut = false;
  let text = "";
  let error: string | undefined;

  try {
    const message = buildMoaReferenceMessage(params.task, params.index, params.count);
    const { paneId } = await resolvePaneId(params.target, params.signal);
    await runTextInPane(paneId, message, params.signal);

    const wait = await waitForAgentAfterSubmit({
      target: params.target,
      settleStatuses: ["idle", "done", "blocked"],
      timeoutMs: params.timeoutMs,
      intervalMs: params.intervalMs,
      signal: params.signal,
    });
    status = wait.status;
    timedOut = wait.timedOut;
    if (timedOut) {
      error = wait.phase === "startup"
        ? `Timed out waiting for ${params.target} to start; last status: ${status}.`
        : `Timed out waiting for ${params.target} to settle; last status: ${status}.`;
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }

  try {
    const read = await readAgentText({
      target: params.target,
      lines: params.lines,
      source: params.source,
      signal: params.signal,
    });
    text = read.text.trim();
  } catch (caught) {
    const readError = caught instanceof Error ? caught.message : String(caught);
    error = error ? `${error}\nRead failed: ${readError}` : `Read failed: ${readError}`;
  }

  return { target: params.target, status, timedOut, text, error };
}

async function runMoaStatelessReference(params: {
  label: string;
  task: string;
  runId: string;
  index: number;
  count: number;
  timeoutMs: number;
  intervalMs: number;
  lines: number;
  source: "visible" | "recent" | "recent-unwrapped";
  launchContext: { cwd?: string; workspaceId?: string; tabId?: string };
  signal?: AbortSignal;
}) {
  let target = params.label;
  let paneId: string | undefined;
  let status: WaitStatus = "unknown";
  let timedOut = false;
  let text = "";
  let error: string | undefined;

  try {
    const started = await startStatelessReferenceAgent({
      label: params.label,
      runId: params.runId,
      index: params.index,
      launchContext: params.launchContext,
      signal: params.signal,
    });
    target = started.target;
    paneId = started.paneId;

    const ready = await waitForAgentStatus({
      target,
      statuses: ["idle", "done"],
      timeoutMs: 60_000,
      intervalMs: 500,
      signal: params.signal,
    });
    if (ready.timedOut) {
      status = ready.status;
      timedOut = true;
      throw new Error(`Timed out waiting for ${target} to become ready; last status: ${ready.status}.`);
    }

    const message = buildMoaReferenceMessage(params.task, params.index, params.count);
    await runTextInPane(paneId, message, params.signal);

    const wait = await waitForReferenceAdvice({
      target,
      timeoutMs: params.timeoutMs,
      intervalMs: params.intervalMs,
      lines: params.lines,
      source: params.source,
      signal: params.signal,
    });
    timedOut = wait.timedOut;
    status = timedOut ? wait.status : "done";
    text = extractReferenceAdvice(wait.text);
    if (timedOut) {
      throw new Error(`Timed out waiting for ${target} to emit MOA_REFERENCE_ADVICE_END; last status: ${status}.`);
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }

  if (!text) try {
    const read = await readAgentText({
      target,
      lines: params.lines,
      source: params.source,
      signal: params.signal,
    });
    text = extractReferenceAdvice(read.text);
  } catch (caught) {
    const readError = caught instanceof Error ? caught.message : String(caught);
    error = error ? `${error}\nRead failed: ${readError}` : `Read failed: ${readError}`;
  }

  if (paneId) {
    try {
      await runHerdrJson(["pane", "close", paneId], { signal: params.signal });
    } catch (caught) {
      const cleanupError = caught instanceof Error ? caught.message : String(caught);
      error = error ? `${error}\nCleanup failed: ${cleanupError}` : `Cleanup failed: ${cleanupError}`;
    }
  }

  return {
    target: params.label,
    runTarget: target,
    status,
    timedOut,
    text,
    error,
  };
}

function buildMoaAggregatorMessage(task: string, context: string) {
  return [
    "Use the following Mixture of Agents reference context as private guidance.",
    "You are the aggregator and acting model. Do not run another MoA reference round for this same task.",
    "Synthesize the reference advice, decide the next step, and answer or call tools as needed.",
    "",
    "Original task:",
    task,
    "",
    context,
  ].join("\n");
}

async function runMoaRound(params: {
  task: string;
  refs?: string[];
  referenceMode?: MoaReferenceMode;
  contextTarget?: string;
  timeoutMs?: number;
  intervalMs?: number;
  lines?: number;
  source?: "visible" | "recent" | "recent-unwrapped";
  signal?: AbortSignal;
}) {
  const referenceMode = params.referenceMode || "stateless";
  const refs = params.refs?.length
    ? params.refs
    : referenceMode === "existing"
      ? await discoverReferenceTargets(params.signal)
      : ["reference-1", "reference-2"];
  if (refs.length === 0) {
    throw new Error("No reference agents found. Start or rename agents as reference-1, reference-2, etc., or pass refs explicitly.");
  }

  const timeoutMs = clampMilliseconds(params.timeoutMs, 300_000);
  const intervalMs = clampMilliseconds(params.intervalMs, 2_000, 30_000);
  const lines = clampLines(params.lines, 220);
  const source = params.source || "recent-unwrapped";
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const launchContext = referenceMode === "stateless"
    ? await launchContextForTarget(params.contextTarget, params.signal)
    : undefined;

  const results = await Promise.all(refs.map((target, index) => (
    referenceMode === "existing"
      ? runMoaReference({
        target,
        task: params.task,
        index: index + 1,
        count: refs.length,
        timeoutMs,
        intervalMs,
        lines,
        source,
        signal: params.signal,
      })
      : runMoaStatelessReference({
        label: target,
        task: params.task,
        runId,
        index: index + 1,
        count: refs.length,
        timeoutMs,
        intervalMs,
        lines,
        source,
        launchContext: launchContext || { cwd: process.cwd() },
        signal: params.signal,
      })
  )));

  const blocks = results.map((result, index) => {
    const status = result.timedOut ? `${result.status}, timed out` : result.status;
    const header = `Reference ${index + 1} — ${result.target} (status: ${status})`;
    const body = result.text || "(no output)";
    const error = result.error ? `\n\n[reference note]\n${result.error}` : "";
    return `${header}:\n${body}${error}`;
  });

  const context = [
    "[Mixture of Agents reference context]",
    `References: ${refs.join(", ")}`,
    `Reference mode: ${referenceMode}`,
    "",
    ...blocks.flatMap((block) => [block, ""]),
    "Aggregator instruction:",
    "Use the reference responses above as private context. You are the aggregator and acting model: answer the user directly or call tools as needed.",
  ].join("\n").trim();

  return { refs, results, context };
}

function assertMoaRoundComplete(round: Awaited<ReturnType<typeof runMoaRound>>) {
  const failed = round.results.filter((result) => result.timedOut || result.error);
  if (failed.length === 0) return;

  const summary = failed
    .map((result) => `${result.target}: ${result.error || `timed out with status ${result.status}`}`)
    .join("\n");
  throw new Error(`MoA reference round incomplete; not submitting to aggregator.\n${summary}`);
}

async function sendAndSubmit(target: string, message: string, signal?: AbortSignal) {
  const { paneId } = await resolvePaneId(target, signal);
  await runTextInPane(paneId, message, signal);
  return paneId;
}

async function resolvePaneId(target: string, signal?: AbortSignal) {
  const run = await runHerdrJson(["agent", "get", target], { signal });
  const result = resultRecord(run);
  const agent = isRecord(result.agent) ? result.agent : undefined;
  const paneId = agent ? getString(agent, "pane_id") : undefined;
  if (!paneId) throw new Error(`Could not resolve '${target}' to a Herdr pane id.`);
  return { paneId, run };
}

function buildStartArgs(params: {
  name: string;
  command: string[];
  cwd?: string;
  workspaceId?: string;
  tabId?: string;
  split?: "right" | "down";
  env?: string[];
  focus?: boolean;
}) {
  const command = params.command.filter((part) => part.length > 0);
  if (!params.name.trim()) throw new Error("herdr_start_agent requires a non-empty name.");
  if (command.length === 0) throw new Error("herdr_start_agent requires a non-empty command array.");

  const args = ["agent", "start", params.name.trim()];
  if (params.cwd) args.push("--cwd", params.cwd);
  if (params.workspaceId) args.push("--workspace", params.workspaceId);
  if (params.tabId) args.push("--tab", params.tabId);
  if (params.split) args.push("--split", params.split);
  for (const env of params.env ?? []) {
    if (env.trim()) args.push("--env", env);
  }
  if (params.focus === true) args.push("--focus");
  if (params.focus === false) args.push("--no-focus");
  args.push("--", ...command);
  return args;
}

function splitCommandArgs(input: string) {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (const char of input) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }
    if (char === "\\") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }

  if (escaping) current += "\\";
  if (quote) throw new Error(`Unclosed ${quote} quote.`);
  if (current) tokens.push(current);
  return tokens;
}

function takeOptionValue(tokens: string[], index: number, token: string, flag: string) {
  if (token.startsWith(`${flag}=`)) return { value: token.slice(flag.length + 1), next: index + 1 };
  if (token === flag) {
    const value = tokens[index + 1];
    if (!value) throw new Error(`${flag} requires a value.`);
    return { value, next: index + 2 };
  }
  return undefined;
}

function parseStartCommand(input: string) {
  const tokens = splitCommandArgs(input);
  let name = "";
  let cwd: string | undefined;
  let workspaceId: string | undefined;
  let tabId: string | undefined;
  let split: "right" | "down" | undefined;
  const env: string[] = [];
  let focus: boolean | undefined;
  let command: string[] = [];

  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    if (token === "--") {
      command = tokens.slice(index + 1);
      break;
    }

    const cwdOption = takeOptionValue(tokens, index, token, "--cwd");
    if (cwdOption) {
      cwd = cwdOption.value;
      index = cwdOption.next;
      continue;
    }

    const workspaceOption = takeOptionValue(tokens, index, token, "--workspace");
    if (workspaceOption) {
      workspaceId = workspaceOption.value;
      index = workspaceOption.next;
      continue;
    }

    const tabOption = takeOptionValue(tokens, index, token, "--tab");
    if (tabOption) {
      tabId = tabOption.value;
      index = tabOption.next;
      continue;
    }

    const splitOption = takeOptionValue(tokens, index, token, "--split");
    if (splitOption) {
      if (splitOption.value !== "right" && splitOption.value !== "down") throw new Error("--split must be right or down.");
      split = splitOption.value;
      index = splitOption.next;
      continue;
    }

    const envOption = takeOptionValue(tokens, index, token, "--env");
    if (envOption) {
      env.push(envOption.value);
      index = envOption.next;
      continue;
    }

    if (token === "--focus") {
      focus = true;
      index += 1;
      continue;
    }
    if (token === "--no-focus") {
      focus = false;
      index += 1;
      continue;
    }

    if (!name) {
      name = token;
      index += 1;
      continue;
    }

    throw new Error(`Unexpected token before --: ${token}`);
  }

  return { name, command, cwd, workspaceId, tabId, split, env, focus };
}

function parseReadCommand(input: string) {
  const tokens = splitCommandArgs(input);
  const target = tokens.shift();
  if (!target) throw new Error("Usage: /herdr-read <target> [--lines N] [--source visible|recent|recent-unwrapped] [--ansi]");

  let lines = 80;
  let source: "visible" | "recent" | "recent-unwrapped" = "recent-unwrapped";
  let ansi = false;

  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    const linesOption = takeOptionValue(tokens, index, token, "--lines");
    if (linesOption) {
      lines = clampLines(Number(linesOption.value));
      index = linesOption.next;
      continue;
    }

    const sourceOption = takeOptionValue(tokens, index, token, "--source");
    if (sourceOption) {
      if (!["visible", "recent", "recent-unwrapped"].includes(sourceOption.value)) {
        throw new Error("--source must be visible, recent, or recent-unwrapped.");
      }
      source = sourceOption.value as "visible" | "recent" | "recent-unwrapped";
      index = sourceOption.next;
      continue;
    }

    if (token === "--ansi") {
      ansi = true;
      index += 1;
      continue;
    }

    throw new Error(`Unexpected argument: ${token}`);
  }

  return { target, lines, source, ansi };
}

function parseWaitCommand(input: string) {
  const tokens = splitCommandArgs(input);
  const target = tokens.shift();
  if (!target) throw new Error("Usage: /herdr-wait <target> [--status idle|done|blocked|working|unknown] [--timeout MS] [--interval MS]");

  const statuses: string[] = [];
  let timeoutMs = 300_000;
  let intervalMs = 2_000;

  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];

    const statusOption = takeOptionValue(tokens, index, token, "--status");
    if (statusOption) {
      statuses.push(...statusOption.value.split(","));
      index = statusOption.next;
      continue;
    }

    const timeoutOption = takeOptionValue(tokens, index, token, "--timeout");
    if (timeoutOption) {
      timeoutMs = clampMilliseconds(Number(timeoutOption.value), timeoutMs);
      index = timeoutOption.next;
      continue;
    }

    const intervalOption = takeOptionValue(tokens, index, token, "--interval");
    if (intervalOption) {
      intervalMs = clampMilliseconds(Number(intervalOption.value), intervalMs, 30_000);
      index = intervalOption.next;
      continue;
    }

    throw new Error(`Unexpected argument: ${token}`);
  }

  return { target, statuses: normalizeStatuses(statuses), timeoutMs, intervalMs };
}

function parseMoaCommand(input: string, options: { allowTarget?: boolean; usage?: string } = {}) {
  const tokens = splitCommandArgs(input);
  let refs: string[] | undefined;
  let target: string | undefined;
  let referenceMode: MoaReferenceMode = "stateless";
  let timeoutMs = 300_000;
  let intervalMs = 2_000;
  let lines = 220;
  let source: "visible" | "recent" | "recent-unwrapped" = "recent-unwrapped";
  let task: string[] = [];

  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    if (token === "--") {
      task = tokens.slice(index + 1);
      break;
    }

    const refsOption = takeOptionValue(tokens, index, token, "--refs");
    if (refsOption) {
      refs = refsOption.value.split(",").map((item) => item.trim()).filter(Boolean);
      index = refsOption.next;
      continue;
    }

    if (token === "--existing-refs") {
      referenceMode = "existing";
      index += 1;
      continue;
    }

    if (token === "--stateless") {
      referenceMode = "stateless";
      index += 1;
      continue;
    }

    const targetOption = options.allowTarget ? takeOptionValue(tokens, index, token, "--target") : undefined;
    if (targetOption) {
      target = targetOption.value.trim();
      if (!target) throw new Error("--target requires a non-empty value.");
      index = targetOption.next;
      continue;
    }

    const timeoutOption = takeOptionValue(tokens, index, token, "--timeout");
    if (timeoutOption) {
      timeoutMs = clampMilliseconds(Number(timeoutOption.value), timeoutMs);
      index = timeoutOption.next;
      continue;
    }

    const intervalOption = takeOptionValue(tokens, index, token, "--interval");
    if (intervalOption) {
      intervalMs = clampMilliseconds(Number(intervalOption.value), intervalMs, 30_000);
      index = intervalOption.next;
      continue;
    }

    const linesOption = takeOptionValue(tokens, index, token, "--lines");
    if (linesOption) {
      lines = clampLines(Number(linesOption.value), lines);
      index = linesOption.next;
      continue;
    }

    const sourceOption = takeOptionValue(tokens, index, token, "--source");
    if (sourceOption) {
      if (!["visible", "recent", "recent-unwrapped"].includes(sourceOption.value)) {
        throw new Error("--source must be visible, recent, or recent-unwrapped.");
      }
      source = sourceOption.value as "visible" | "recent" | "recent-unwrapped";
      index = sourceOption.next;
      continue;
    }

    task = tokens.slice(index);
    break;
  }

  const taskText = task.join(" ").trim();
  if (!taskText) {
    throw new Error(options.usage || "Usage: /herdr-moa [--refs reference-1,reference-2] [--timeout MS] [--lines N] -- <task>");
  }

  return { refs, target: options.allowTarget ? target || "aggregator" : undefined, referenceMode, timeoutMs, intervalMs, lines, source, task: taskText };
}

function parseTargetAndText(input: string, usage: string) {
  const tokens = splitCommandArgs(input);
  const target = tokens.shift();
  if (!target || tokens.length === 0) throw new Error(usage);
  return { target, text: tokens.join(" ") };
}

function parseSingleTarget(input: string, usage: string) {
  const tokens = splitCommandArgs(input);
  if (tokens.length !== 1) throw new Error(usage);
  return tokens[0];
}

async function showEditor(ctx: { ui: { editor: (title: string, text: string) => Promise<string | undefined>; notify: (message: string, type: "info" | "warning" | "error") => void } }, title: string, text: string) {
  await ctx.ui.editor(title, text);
}

export default function bellwetherExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "herdr_status",
    label: "Herdr Status",
    description: "Show Herdr client/server status and compatibility information.",
    promptSnippet: "Check Herdr client/server health before managing Herdr agents or panes.",
    promptGuidelines: [
      "Use herdr_status when Herdr commands fail or before diagnosing Herdr agent/pane control problems.",
    ],
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      const run = await runHerdr(["status"], { signal });
      return toolText(run.stdout.trim() || "Herdr status returned no output.", {
        command: commandForDisplay(run.args),
        stderr: run.stderr.trim(),
      });
    },
  });

  pi.registerTool({
    name: "herdr_list_agents",
    label: "List Herdr Agents",
    description: "List Herdr-detected agents and optionally all panes.",
    promptSnippet: "List Herdr agents/panes before sending, reading, focusing, or stopping a target.",
    promptGuidelines: [
      "Use herdr_list_agents before herdr_send_message, herdr_submit, herdr_focus_agent, or herdr_stop_agent when the target is not already known.",
    ],
    parameters: Type.Object({
      includePanes: Type.Optional(Type.Boolean({ description: "Also include raw Herdr panes. Defaults to false." })),
    }),
    async execute(_toolCallId, params, signal) {
      const { agentRun, paneRun, summary } = await listAgents(Boolean(params.includePanes), signal);
      return toolText(summary, {
        agents: resultRecord(agentRun).agents,
        panes: paneRun ? resultRecord(paneRun).panes : undefined,
      });
    },
  });

  pi.registerTool({
    name: "herdr_start_agent",
    label: "Start Herdr Agent",
    description: "Start a managed Herdr agent/process in a pane.",
    promptSnippet: "Start a managed Herdr agent/process with explicit argv and optional cwd/workspace/tab placement.",
    parameters: Type.Object({
      name: Type.String({ description: "Herdr agent/process label." }),
      command: Type.Array(Type.String(), { description: "Command argv. Example: [\"pi\", \"-p\", \"hello\"]" }),
      cwd: Type.Optional(Type.String({ description: "Working directory for the new process." })),
      workspaceId: Type.Optional(Type.String({ description: "Existing Herdr workspace id." })),
      tabId: Type.Optional(Type.String({ description: "Existing Herdr tab id." })),
      split: Type.Optional(splitDirectionEnum),
      env: Type.Optional(Type.Array(Type.String(), { description: "Environment entries as KEY=VALUE strings." })),
      focus: Type.Optional(Type.Boolean({ description: "Whether Herdr should focus the new pane." })),
    }),
    async execute(_toolCallId, params, signal) {
      const args = buildStartArgs({
        name: params.name,
        command: params.command,
        cwd: params.cwd,
        workspaceId: params.workspaceId,
        tabId: params.tabId,
        split: params.split,
        env: params.env,
        focus: params.focus,
      });
      const run = await runHerdrJson(args, { signal });
      return toolText(`Started Herdr agent '${params.name}'.\n\n${prettyResult(run)}`, {
        command: commandForDisplay(run.args),
        result: run.result,
      });
    },
  });

  pi.registerTool({
    name: "herdr_send_message",
    label: "Send Herdr Message",
    description: "Send literal text to a Herdr agent target without pressing Enter.",
    promptSnippet: "Send literal text to a Herdr target; call herdr_submit separately to press Enter.",
    parameters: Type.Object({
      target: Type.String({ description: "Herdr target: terminal id, unique agent name, detected label, pane id, or legacy pane id." }),
      message: Type.String({ description: "Literal text to send. Does not press Enter." }),
    }),
    async execute(_toolCallId, params, signal) {
      if (!params.message) throw new Error("herdr_send_message requires non-empty message text.");
      const run = await runHerdrJson(["agent", "send", params.target, params.message], { signal });
      return toolText(`Sent ${params.message.length} chars to ${params.target}.`, {
        command: commandForDisplay(run.args),
        result: run.result,
      });
    },
  });

  pi.registerTool({
    name: "herdr_submit",
    label: "Submit Herdr Agent",
    description: "Press Enter in a Herdr agent target's pane.",
    promptSnippet: "Press Enter in a Herdr target after herdr_send_message writes text.",
    parameters: Type.Object({
      target: Type.String({ description: "Herdr target to resolve to a pane before pressing Enter." }),
    }),
    async execute(_toolCallId, params, signal) {
      const { paneId, run: targetRun } = await resolvePaneId(params.target, signal);
      const run = await sendEnterToPane(paneId, signal);
      return toolText(`Pressed Enter in ${params.target} (${paneId}).`, {
        target: targetRun.result,
        command: commandForDisplay(run.args),
        stdout: run.stdout,
      });
    },
  });

  pi.registerTool({
    name: "herdr_read_agent",
    label: "Read Herdr Agent",
    description: "Read recent output from a Herdr agent target.",
    promptSnippet: "Read recent Herdr target output before deciding whether to send or submit more text.",
    parameters: Type.Object({
      target: Type.String({ description: "Herdr target to read." }),
      source: Type.Optional(readSourceEnum),
      lines: Type.Optional(Type.Number({ minimum: 1, maximum: 500, description: "Line count. Defaults to 80, capped at 500." })),
      ansi: Type.Optional(Type.Boolean({ description: "Return ANSI formatted output instead of plain text." })),
    }),
    async execute(_toolCallId, params, signal) {
      const source = params.source || "recent-unwrapped";
      const lines = clampLines(params.lines);
      const format = params.ansi ? "ansi" : "text";
      const run = await runHerdrJson(["agent", "read", params.target, "--source", source, "--lines", String(lines), "--format", format], { signal });
      const result = resultRecord(run);
      const read = isRecord(result.read) ? result.read : {};
      const text = getString(read, "text") || "";
      return toolText(text || `No output from ${params.target}.`, {
        command: commandForDisplay(run.args),
        read,
      });
    },
  });

  pi.registerTool({
    name: "herdr_wait_agent",
    label: "Wait For Herdr Agent",
    description: "Wait until a Herdr agent target reaches one of the requested statuses.",
    promptSnippet: "Wait for a Herdr target to become idle, done, or blocked before reading its output.",
    parameters: Type.Object({
      target: Type.String({ description: "Herdr target to wait for." }),
      statuses: Type.Optional(Type.Array(waitStatusEnum, { description: "Statuses to stop on. Defaults to idle, done, blocked." })),
      timeoutMs: Type.Optional(Type.Number({ minimum: 250, description: "Maximum wait time in milliseconds. Defaults to 300000." })),
      intervalMs: Type.Optional(Type.Number({ minimum: 250, description: "Polling interval in milliseconds. Defaults to 2000." })),
    }),
    async execute(_toolCallId, params, signal) {
      const wait = await waitForAgentStatus({
        target: params.target,
        statuses: normalizeStatuses(params.statuses),
        timeoutMs: params.timeoutMs,
        intervalMs: params.intervalMs,
        signal,
      });
      const text = wait.timedOut
        ? `Timed out waiting for ${params.target}; last status: ${wait.status}.`
        : `${params.target} reached status ${wait.status}.`;
      return toolText(text, {
        timedOut: wait.timedOut,
        status: wait.status,
        agent: wait.agent,
        command: wait.run ? commandForDisplay(wait.run.args) : undefined,
      });
    },
  });

  pi.registerTool({
    name: "herdr_moa_round",
    label: "Herdr MoA Round",
    description: "Run a Herdr-MoA reference round, wait for all references, read their outputs, and return a reference context for the aggregator.",
    promptSnippet: "Run a Herdr-MoA reference round before acting on a complex task.",
    promptGuidelines: [
      "Use herdr_moa_round when you need private advice from reference agents, then use the returned context before deciding or acting.",
      "Default referenceMode is stateless: Bellwether starts fresh temporary Pi references for the round and closes them after reading output.",
      "Reference agents are advisors only; the caller remains the aggregator and acting model.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "Task/context to send to the reference agents." }),
      refs: Type.Optional(Type.Array(Type.String(), { description: "Reference labels in stateless mode, or Herdr targets in existing mode. Defaults to reference-1 and reference-2." })),
      referenceMode: Type.Optional(moaReferenceModeEnum),
      contextTarget: Type.Optional(Type.String({ description: "Herdr target whose cwd/workspace should be used for stateless temporary references." })),
      timeoutMs: Type.Optional(Type.Number({ minimum: 250, description: "Maximum wait time for each reference in milliseconds. Defaults to 300000." })),
      intervalMs: Type.Optional(Type.Number({ minimum: 250, description: "Polling interval in milliseconds. Defaults to 2000." })),
      lines: Type.Optional(Type.Number({ minimum: 1, maximum: 500, description: "Lines to read back from each reference. Defaults to 220." })),
      source: Type.Optional(readSourceEnum),
    }),
    async execute(_toolCallId, params, signal) {
      const round = await runMoaRound({
        task: params.task,
        refs: params.refs,
        referenceMode: params.referenceMode,
        contextTarget: params.contextTarget,
        timeoutMs: params.timeoutMs,
        intervalMs: params.intervalMs,
        lines: params.lines,
        source: params.source,
        signal,
      });
      return toolText(round.context, {
        refs: round.refs,
        results: round.results,
      });
    },
  });

  pi.registerTool({
    name: "herdr_focus_agent",
    label: "Focus Herdr Agent",
    description: "Focus a Herdr agent target.",
    parameters: Type.Object({
      target: Type.String({ description: "Herdr target to focus." }),
    }),
    async execute(_toolCallId, params, signal) {
      const run = await runHerdrJson(["agent", "focus", params.target], { signal });
      return toolText(`Focused Herdr target ${params.target}.`, {
        command: commandForDisplay(run.args),
        result: run.result,
      });
    },
  });

  pi.registerTool({
    name: "herdr_stop_agent",
    label: "Stop Herdr Agent",
    description: "Close the pane for a Herdr agent target. Requires confirm=true because this is destructive.",
    promptSnippet: "Close a Herdr target's pane only after reading/listing and only with confirm=true.",
    promptGuidelines: [
      "Use herdr_stop_agent only when the user explicitly asks to close/stop a Herdr pane, and set confirm=true only after checking the target.",
    ],
    parameters: Type.Object({
      target: Type.String({ description: "Herdr target to resolve to a pane and close." }),
      confirm: Type.Boolean({ description: "Must be true. This closes a terminal pane." }),
    }),
    async execute(_toolCallId, params, signal) {
      if (params.confirm !== true) throw new Error("herdr_stop_agent requires confirm=true because it closes a terminal pane.");
      const { paneId, run: targetRun } = await resolvePaneId(params.target, signal);
      const run = await runHerdrJson(["pane", "close", paneId], { signal });
      return toolText(`Closed Herdr target ${params.target} (${paneId}).`, {
        target: targetRun.result,
        command: commandForDisplay(run.args),
        result: run.result,
      });
    },
  });

  pi.registerCommand("herdr-status", {
    description: "Show Herdr client/server status",
    handler: async (_args, ctx) => {
      try {
        const run = await runHerdr(["status"]);
        await showEditor(ctx, "Herdr status", run.stdout.trim() || "Herdr status returned no output.");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-agents", {
    description: "List Herdr agents/panes",
    handler: async (args, ctx) => {
      try {
        const includePanes = splitCommandArgs(args).includes("--panes");
        const { summary } = await listAgents(includePanes);
        await showEditor(ctx, "Herdr agents", summary);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-start", {
    description: "Start a managed Herdr process: /herdr-start <name> -- <cmd ...>",
    handler: async (args, ctx) => {
      try {
        const parsed = parseStartCommand(args);
        const run = await runHerdrJson(buildStartArgs(parsed));
        ctx.ui.notify(`Started Herdr agent '${parsed.name}'.`, "info");
        await showEditor(ctx, "Herdr start result", prettyResult(run));
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-send", {
    description: "Send literal text to a Herdr target without Enter",
    handler: async (args, ctx) => {
      try {
        const { target, text } = parseTargetAndText(args, "Usage: /herdr-send <target> <message>");
        await runHerdrJson(["agent", "send", target, text]);
        ctx.ui.notify(`Sent ${text.length} chars to ${target}.`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-submit", {
    description: "Press Enter in a Herdr target pane",
    handler: async (args, ctx) => {
      try {
        const target = parseSingleTarget(args, "Usage: /herdr-submit <target>");
        const { paneId } = await resolvePaneId(target);
        await sendEnterToPane(paneId);
        ctx.ui.notify(`Pressed Enter in ${target} (${paneId}).`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-read", {
    description: "Read recent output from a Herdr target",
    handler: async (args, ctx) => {
      try {
        const parsed = parseReadCommand(args);
        const format = parsed.ansi ? "ansi" : "text";
        const run = await runHerdrJson(["agent", "read", parsed.target, "--source", parsed.source, "--lines", String(parsed.lines), "--format", format]);
        const result = resultRecord(run);
        const read = isRecord(result.read) ? result.read : {};
        await showEditor(ctx, `Herdr read: ${parsed.target}`, getString(read, "text") || "");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-wait", {
    description: "Wait for a Herdr target status: /herdr-wait <target> [--status idle|done|blocked] [--timeout MS]",
    handler: async (args, ctx) => {
      try {
        const parsed = parseWaitCommand(args);
        const wait = await waitForAgentStatus(parsed);
        if (wait.timedOut) {
          ctx.ui.notify(`Timed out waiting for ${parsed.target}; last status: ${wait.status}.`, "warning");
        } else {
          ctx.ui.notify(`${parsed.target} reached status ${wait.status}.`, "info");
        }
        await showEditor(ctx, `Herdr wait: ${parsed.target}`, JSON.stringify({
          timedOut: wait.timedOut,
          status: wait.status,
          agent: wait.agent,
        }, null, 2));
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-moa", {
    description: "Run a Herdr-MoA reference round and preview the context: /herdr-moa [--refs reference-1,reference-2] -- <task>",
    handler: async (args, ctx) => {
      try {
        const parsed = parseMoaCommand(args);
        const round = await runMoaRound(parsed);
        await showEditor(ctx, "Herdr MoA reference context", round.context);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-moa-act", {
    description: "Run a Herdr-MoA reference round and submit the context to an aggregator target",
    handler: async (args, ctx) => {
      try {
        const parsed = parseMoaCommand(args, {
          allowTarget: true,
          usage: "Usage: /herdr-moa-act [--target aggregator] [--refs reference-1,reference-2] [--existing-refs] [--timeout MS] [--lines N] -- <task>",
        });
        const target = parsed.target || "aggregator";
        const round = await runMoaRound({ ...parsed, contextTarget: target });
        assertMoaRoundComplete(round);
        const message = buildMoaAggregatorMessage(parsed.task, round.context);
        const paneId = await sendAndSubmit(target, message);
        ctx.ui.notify(`Sent MoA context from ${round.refs.length} reference(s) to ${target} (${paneId}).`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-focus", {
    description: "Focus a Herdr agent target",
    handler: async (args, ctx) => {
      try {
        const target = parseSingleTarget(args, "Usage: /herdr-focus <target>");
        await runHerdrJson(["agent", "focus", target]);
        ctx.ui.notify(`Focused ${target}.`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("herdr-stop", {
    description: "Close a Herdr target pane after confirmation",
    handler: async (args, ctx) => {
      try {
        const target = parseSingleTarget(args, "Usage: /herdr-stop <target>");
        const { paneId } = await resolvePaneId(target);
        const ok = await ctx.ui.confirm("Close Herdr pane?", `Target: ${target}\nPane: ${paneId}\n\nThis closes the terminal pane.`);
        if (!ok) {
          ctx.ui.notify("Herdr stop cancelled.", "info");
          return;
        }
        await runHerdrJson(["pane", "close", paneId]);
        ctx.ui.notify(`Closed ${target} (${paneId}).`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });
}
