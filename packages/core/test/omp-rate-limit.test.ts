import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionResult } from "@mamachi/protocol";
import type { AgentSession, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent";
import type { TaskRecord } from "../src/domain.ts";
import { OmpRunner } from "../src/omp-runner.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function accepted(): ActionResult {
  return { status: "accepted", eventId: Bun.randomUUIDv7() };
}

function fakeSession(onPrompt: () => Promise<void>, sessionFile: string): AgentSession {
  return {
    sessionId: "omp-rate-limit-session",
    sessionFile,
    sessionManager: { ensureOnDisk: async () => undefined },
    agent: { waitForIdle: async () => undefined },
    model: undefined,
    get isStreaming() {
      return false;
    },
    subscribe: () => () => undefined,
    prompt: async () => {
      await onPrompt();
      return true;
    },
    followUp: async () => undefined,
    steer: async () => undefined,
    abort: async () => undefined,
    dispose: async () => undefined,
    getLastAssistantMessage: () => ({ stopReason: "stop" }),
    getLastAssistantText: () => "fallback summary",
  } as unknown as AgentSession;
}

test("the OMP runner waits out a transient rate limit instead of failing the run", async () => {
  const repository = mkdtempSync(join(tmpdir(), "mamachi-omp-rate-limit-"));
  temporaryDirectories.push(repository);
  const runId = Bun.randomUUIDv7();
  const task: TaskRecord = {
    id: Bun.randomUUIDv7(),
    repositoryId: repository,
    state: "running",
    spec: {
      repositoryId: repository,
      objective: "Implement the requested behavior",
      acceptanceCriteria: ["The behavior is verified"],
      constraints: [],
      attachmentIds: [],
      codingProfileId: null,
    },
    revision: 1,
    activeRunId: runId,
    runIds: [runId],
    evidenceIds: [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    terminalSummary: null,
    workspaceConflict: null,
    codingSession: null,
    pendingQuestion: null,
    specHistory: [{ revision: 1, objective: "Implement the requested behavior", revisedAt: new Date(0).toISOString() }],
  };

  const failure = Promise.withResolvers<string>();
  const emitted: Array<{ type: string; payload: unknown }> = [];
  let prompts = 0;
  const runner = new OmpRunner({
    getTask: (candidate) => (candidate === task.id ? task : undefined),
    emit: (type, payload) => emitted.push({ type, payload }),
    onSafePause: async () => accepted(),
    onAuthorizeTool: async () => accepted(),
    onWorkspaceConflict: async () => accepted(),
    onRecordEvidence: async () => {
      throw new Error("no tool evidence expected");
    },
    onComplete: async () => accepted(),
    onFail: async (_taskId, error) => {
      failure.resolve(error);
      return accepted();
    },
    onNeedInput: async () => accepted(),
    // Short delays keep the test fast; production uses tens of seconds.
    rateLimitDelaysMs: [10, 10],
    createSession: async () =>
      ({
        session: fakeSession(async () => {
          prompts += 1;
          // Rate limited first, then a permanent error so the retry is visible
          // without needing a full successful turn.
          throw new Error(prompts === 1 ? "429 rate limit exceeded" : "TypeError: cannot read property of undefined");
        }, join(repository, "omp-session.jsonl")),
      }) as CreateAgentSessionResult,
  });

  try {
    runner.handleEvents([
      {
        type: "task.started",
        taskId: task.id,
        payload: { runId, revision: 1 },
      } as never,
    ]);

    const error = await failure.promise;
    // The rate limit did not fail the task; the second, permanent error did.
    expect(error).toContain("TypeError");
    expect(prompts).toBe(2);

    const rateLimited = emitted.filter((event) => event.type === "coder.rate_limited");
    expect(rateLimited).toHaveLength(1);
    expect(rateLimited[0]?.payload).toMatchObject({
      taskId: task.id,
      backend: "omp",
      attempt: 1,
      maxAttempts: 2,
    });
    // The rate limit is not reported as a task failure to the user.
    expect(emitted.filter((event) => event.type === "coder.error")).toHaveLength(1);
  } finally {
    await runner.dispose();
  }
}, 20_000);
