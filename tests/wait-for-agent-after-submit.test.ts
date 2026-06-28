import { expect, test } from "bun:test";
import { extractReferenceAdvice, waitForAgentAfterSubmit } from "../extensions/pi-bellwether.ts";

const fakeRun = {
  stdout: "",
  stderr: "",
  args: [],
  envelope: {},
  result: {},
};

test("waits for a submitted agent to start before accepting idle as settled", async () => {
  const statuses = ["idle", "idle", "working", "idle"];
  const seen: string[] = [];

  const result = await waitForAgentAfterSubmit(
    {
      target: "reference-1",
      timeoutMs: 2_000,
      intervalMs: 250,
      startupTimeoutMs: 1_000,
    },
    {
      getStatus: async () => {
        const status = statuses.shift() || "idle";
        seen.push(status);
        return { status, run: fakeRun, agent: {} } as any;
      },
      readText: async () => "",
    },
  );

  expect(result.started).toBe(true);
  expect(result.timedOut).toBe(false);
  expect(result.status).toBe("idle");
  expect(seen).toEqual(["idle", "idle", "working", "idle"]);
});

test("reports startup timeout when a submitted agent never starts", async () => {
  const result = await waitForAgentAfterSubmit(
    {
      target: "reference-1",
      timeoutMs: 1_000,
      intervalMs: 250,
      startupTimeoutMs: 250,
    },
    {
      getStatus: async () => ({ status: "idle", run: fakeRun, agent: {} } as any),
      readText: async () => "",
    },
  );

  expect(result.started).toBe(false);
  expect(result.timedOut).toBe(true);
  expect(result.phase).toBe("startup");
});

test("does not settle while pane output still shows an active Working spinner", async () => {
  const statuses = ["working", "done", "done"];
  const reads = ["\n⠴ Working...\n", "\n~/agent-lab/bellwether-demo (main)\n"];
  const seen: string[] = [];

  const result = await waitForAgentAfterSubmit(
    {
      target: "reference-1",
      timeoutMs: 2_000,
      intervalMs: 250,
      startupTimeoutMs: 1_000,
    },
    {
      getStatus: async () => {
        const status = statuses.shift() || "done";
        seen.push(status);
        return { status, run: fakeRun, agent: {} } as any;
      },
      readText: async () => reads.shift() || "",
    },
  );

  expect(result.started).toBe(true);
  expect(result.timedOut).toBe(false);
  expect(result.status).toBe("done");
  expect(seen).toEqual(["working", "done", "done"]);
});

test("extracts stateless reference advice between marker lines", () => {
  const text = [
    "startup noise",
    "MOA_REFERENCE_ADVICE_START",
    "Use the smallest implementation path.",
    "Watch the API boundary.",
    "MOA_REFERENCE_ADVICE_END",
    "prompt/status noise",
  ].join("\n");

  expect(extractReferenceAdvice(text)).toBe("Use the smallest implementation path.\nWatch the API boundary.");
});

test("extracts the last non-empty reference advice when the prompt echo contains empty markers", () => {
  const text = [
    "Wrap only your advice between these exact marker lines so the aggregator can extract your answer cleanly:",
    "MOA_REFERENCE_ADVICE_START",
    "MOA_REFERENCE_ADVICE_END",
    "",
    "assistant output",
    "MOA_REFERENCE_ADVICE_START",
    "Check the sync boundary before acting.",
    "MOA_REFERENCE_ADVICE_END",
  ].join("\n");

  expect(extractReferenceAdvice(text)).toBe("Check the sync boundary before acting.");
});

test("does not treat an empty marker pair from the prompt echo as advice", () => {
  const text = [
    "Wrap only your advice between these exact marker lines so the aggregator can extract your answer cleanly:",
    "MOA_REFERENCE_ADVICE_START",
    "MOA_REFERENCE_ADVICE_END",
    "Reference 1/2. Aggregator task/context:",
    "Do the thing.",
  ].join("\n");

  expect(extractReferenceAdvice(text)).toBe("");
});

test("keeps full reference text when markers are absent", () => {
  expect(extractReferenceAdvice("  plain advice  ")).toBe("plain advice");
});
