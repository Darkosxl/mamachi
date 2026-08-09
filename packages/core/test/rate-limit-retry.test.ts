import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionResult, DomainEvent } from "@mamachi/protocol";
import type { TaskRecord } from "../src/domain.ts";
import { ExternalCliRunner } from "../src/external-cli-runner.ts";
import { defaultRuntimeSettings } from "../src/model-router.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/// A fake agent that is rate limited on its first invocation and reports a
/// different, permanent error on its second, so the retry is observable without
/// depending on a full successful turn.
function flakyExecutable(repository: string, attemptsPath: string): string {
  const path = join(repository, "fake-rate-limited-agent");
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      "cat >/dev/null",
      `printf 'x' >> ${JSON.stringify(attemptsPath)}`,
      `attempts=$(wc -c < ${JSON.stringify(attemptsPath)} | tr -d ' ')`,
      'if [ "$attempts" -eq 1 ]; then',
      "  echo 'Error: 429 rate limit exceeded, retry after 1' >&2",
      "  exit 1",
      "fi",
      "echo 'Compilation failed: unexpected token' >&2",
      "exit 1",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}

test("a rate-limited turn is retried rather than failed", async () => {
  const repository = mkdtempSync(join(tmpdir(), "mamachi-rate-limit-"));
  temporaryDirectories.push(repository);
  const attemptsPath = join(repository, "attempts");
  const executable = flakyExecutable(repository, attemptsPath);
  const runId = Bun.randomUUIDv7();
  const task: TaskRecord = {
    id: Bun.randomUUIDv7(),
    repositoryId: repository,
    state: "running",
    spec: {
      repositoryId: repository,
      objective: "Report the fixture result",
      acceptanceCriteria: ["Return the backend summary"],
      constraints: ["Do not modify files"],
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
    specHistory: [{ revision: 1, objective: "Report the fixture result", revisedAt: new Date(0).toISOString() }],
  };

  const failure = Promise.withResolvers<string>();
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const runner = new ExternalCliRunner({
    backend: "claude",
    executable,
    getTask: (taskId) => (taskId === task.id ? task : undefined),
    emit: (type, payload) => emitted.push({ type, payload }),
    onSafePause: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }) as ActionResult,
    onAuthorizeTool: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }) as ActionResult,
    onWorkspaceConflict: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }) as ActionResult,
    onRecordEvidence: async (input) => ({
      id: `evidence-${Bun.randomUUIDv7()}`,
      ordinal: 1,
      taskId: input.taskId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      kind: "tool_result" as const,
      summary: `${input.toolName} completed`,
      successful: !input.isError,
      payload: {},
      createdAt: new Date(0).toISOString(),
    }),
    onComplete: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }) as ActionResult,
    onFail: async (_taskId, error) => {
      failure.resolve(error);
      return { status: "accepted", eventId: Bun.randomUUIDv7() } as ActionResult;
    },
    onNeedInput: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }) as ActionResult,
    // Short delays keep the test fast; production uses tens of seconds.
    rateLimitDelaysMs: [10, 10],
    runtimeSettings: { ...defaultRuntimeSettings, codingBackend: "claude", automaticRouting: false },
  });

  try {
    runner.handleEvents([
      { type: "task.started", taskId: task.id, payload: { runId, revision: 1 } } as DomainEvent,
    ]);

    // The first failure is a rate limit, so the task is not failed — it waits and
    // runs again. It only fails on the second, permanent error.
    const error = await failure.promise;
    expect(error).toContain("Compilation failed");

    expect(existsSync(attemptsPath)).toBe(true);
    expect(readFileSync(attemptsPath, "utf8").length).toBe(2);

    const rateLimited = emitted.filter((event) => event.type === "coder.rate_limited");
    expect(rateLimited).toHaveLength(1);
    expect(rateLimited[0]?.payload).toMatchObject({
      taskId: task.id,
      backend: "claude",
      attempt: 1,
      maxAttempts: 2,
    });
    // The provider asked for a full second, but the configured delays cap the
    // wait, so a provider hint can never stall a lane longer than we allow.
    expect((rateLimited[0]?.payload as { waitMs: number }).waitMs).toBe(10);
  } finally {
    await runner.dispose();
  }
}, 20_000);
