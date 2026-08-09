import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionResult, DomainEvent } from "@mamachi/protocol";
import type { EvidenceArtifact, ToolEvidenceInput } from "../src/artifact-store.ts";
import { CodingRunnerPool } from "../src/coding-runner-pool.ts";
import type { TaskRecord } from "../src/domain.ts";
import { defaultRuntimeSettings } from "../src/model-router.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function accepted(): ActionResult {
  return { status: "accepted", eventId: Bun.randomUUIDv7() };
}

function fakeClaude(repository: string): string {
  const path = join(repository, "fake-claude");
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      "cat >/dev/null",
      `printf '%s\\n' '{"type":"system","subtype":"init","session_id":"s","model":"claude-sonnet-4-5"}'`,
      `printf '%s\\n' '{"type":"result","subtype":"success","session_id":"s","result":"done"}'`,
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}

function task(repository: string, mode?: "read_only"): TaskRecord {
  const runId = Bun.randomUUIDv7();
  return {
    id: Bun.randomUUIDv7(),
    repositoryId: repository,
    state: "running",
    spec: {
      repositoryId: repository,
      objective: mode ? "Answer a question" : "Change behavior",
      acceptanceCriteria: ["Done"],
      constraints: [],
      attachmentIds: [],
      codingProfileId: null,
      ...(mode ? { mode } : {}),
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
    specHistory: [{ revision: 1, objective: "o", revisedAt: new Date(0).toISOString() }],
  };
}

test("a read-only lookup gets its own runner beside the repository's agent", async () => {
  const repository = mkdtempSync(join(tmpdir(), "mamachi-pool-ro-"));
  temporaryDirectories.push(repository);
  const coding = task(repository);
  const lookup = task(repository, "read_only");
  const tasks = new Map([
    [coding.id, coding],
    [lookup.id, lookup],
  ]);
  const completed: string[] = [];
  const failed: string[] = [];

  const pool = new CodingRunnerPool({
    claudeExecutable: fakeClaude(repository),
    getTask: (taskId) => tasks.get(taskId),
    emit: () => {},
    onSafePause: async () => accepted(),
    onAuthorizeTool: async () => accepted(),
    onWorkspaceConflict: async () => accepted(),
    onRecordEvidence: async (input: ToolEvidenceInput): Promise<EvidenceArtifact> => ({
      id: `evidence-${Bun.randomUUIDv7()}`,
      ordinal: 1,
      taskId: input.taskId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      kind: "tool_result",
      summary: "recorded",
      successful: !input.isError,
      payload: {},
      createdAt: new Date(0).toISOString(),
    }),
    onComplete: async (taskId) => {
      completed.push(taskId);
      return accepted();
    },
    onFail: async (taskId, error) => {
      failed.push(`${taskId}: ${error}`);
      return accepted();
    },
    onNeedInput: async () => accepted(),
    runtimeSettings: { ...defaultRuntimeSettings, codingBackend: "claude", automaticRouting: false },
  });

  try {
    pool.handleEvents([
      { type: "task.started", taskId: coding.id, payload: { runId: coding.activeRunId!, revision: 1 } } as DomainEvent,
      { type: "task.started", taskId: lookup.id, payload: { runId: lookup.activeRunId!, revision: 1 } } as DomainEvent,
    ]);

    // Two separate runners: the repository lane, plus a per-task one for the
    // lookup. Sharing one would have torn down the coding agent's child process.
    expect(pool.repositories).toEqual([repository, `read-only:${lookup.id}`]);

    const deadline = Date.now() + 10_000;
    while (completed.length < 2 && Date.now() < deadline) await Bun.sleep(20);

    expect(failed).toEqual([]);
    expect(completed.sort()).toEqual([coding.id, lookup.id].sort());

    // The lookup's runner is retired once it finishes; the lane's runner stays for
    // the next task in that repository.
    pool.handleEvents([
      {
        type: "task.completed",
        taskId: lookup.id,
        payload: { runId: lookup.activeRunId!, summary: "done", evidenceIds: [] },
      } as unknown as DomainEvent,
    ]);
    expect(pool.repositories).toEqual([repository]);
  } finally {
    await pool.dispose();
  }
}, 20_000);
