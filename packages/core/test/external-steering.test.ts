import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionResult, DomainEvent } from "@mamachi/protocol";
import type { EvidenceArtifact, ToolEvidenceInput } from "../src/artifact-store.ts";
import type { TaskRecord } from "../src/domain.ts";
import { ExternalCliRunner } from "../src/external-cli-runner.ts";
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

/// A fake Claude Code that records each turn's prompt and reports a successful
/// turn. `holdPath` makes the first turn wait, so steering can be queued while a
/// turn is genuinely in flight.
function fakeClaude(repository: string, promptDirectory: string, holdPath?: string): string {
  const path = join(repository, "fake-claude");
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      `turn=$(ls ${JSON.stringify(promptDirectory)} | wc -l | tr -d ' ')`,
      `cat > ${JSON.stringify(promptDirectory)}/turn-$turn`,
      ...(holdPath
        ? [
            "if [ \"$turn\" -eq 0 ]; then",
            `  while [ ! -f ${JSON.stringify(holdPath)} ]; do sleep 0.02; done`,
            "fi",
          ]
        : []),
      `printf '%s\\n' '{"type":"system","subtype":"init","session_id":"claude-steer-session","model":"claude-sonnet-4-5"}'`,
      `printf '%s\\n' '{"type":"result","subtype":"success","session_id":"claude-steer-session","result":"turn done"}'`,
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}

function makeTask(repository: string): TaskRecord {
  const runId = Bun.randomUUIDv7();
  return {
    id: Bun.randomUUIDv7(),
    repositoryId: repository,
    state: "running",
    spec: {
      repositoryId: repository,
      objective: "Implement the requested behavior",
      acceptanceCriteria: ["The behavior is verified"],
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
    specHistory: [{ revision: 1, objective: "Implement the requested behavior", revisedAt: new Date(0).toISOString() }],
  };
}

interface Harness {
  runner: ExternalCliRunner;
  task: TaskRecord;
  promptDirectory: string;
  holdPath: string;
  emitted: Array<{ type: string; payload: unknown }>;
  completions: string[];
  evidenceCount: () => number;
  release: () => void;
  prompts: () => string[];
}

function harness(): Harness {
  const repository = mkdtempSync(join(tmpdir(), "mamachi-steer-"));
  temporaryDirectories.push(repository);
  const promptDirectory = mkdtempSync(join(tmpdir(), "mamachi-steer-prompts-"));
  temporaryDirectories.push(promptDirectory);
  const holdPath = join(repository, "release");
  const task = makeTask(repository);
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const completions: string[] = [];
  let evidence = 0;

  const runner = new ExternalCliRunner({
    backend: "claude",
    executable: fakeClaude(repository, promptDirectory, holdPath),
    getTask: (candidate) => (candidate === task.id ? task : undefined),
    emit: (type, payload) => emitted.push({ type, payload }),
    onSafePause: async () => accepted(),
    onAuthorizeTool: async () => accepted(),
    onWorkspaceConflict: async () => accepted(),
    onRecordEvidence: async (input: ToolEvidenceInput): Promise<EvidenceArtifact> => {
      evidence += 1;
      return {
        id: `evidence-${evidence}`,
        ordinal: evidence,
        taskId: input.taskId,
        runId: input.runId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        kind: "tool_result",
        summary: `${input.toolName} completed`,
        successful: !input.isError,
        payload: {},
        createdAt: new Date(0).toISOString(),
      };
    },
    onComplete: async (_taskId, summary) => {
      completions.push(summary);
      return accepted();
    },
    onFail: async (_taskId, error) => {
      completions.push(`FAILED: ${error}`);
      return accepted();
    },
    onNeedInput: async () => accepted(),
    runtimeSettings: { ...defaultRuntimeSettings, codingBackend: "claude", automaticRouting: false },
  });

  return {
    runner,
    task,
    promptDirectory,
    holdPath,
    emitted,
    completions,
    evidenceCount: () => evidence,
    release: () => writeFileSync(holdPath, "go"),
    prompts: () =>
      [0, 1, 2, 3]
        .map((turn) => {
          try {
            return readFileSync(join(promptDirectory, `turn-${turn}`), "utf8");
          } catch {
            return "";
          }
        })
        .filter(Boolean),
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await Bun.sleep(20);
  }
  throw new Error("timed out waiting for condition");
}

describe("steering an external coding agent", () => {
  test("a follow-up is delivered as another turn before the task completes", async () => {
    const context = harness();
    try {
      context.runner.handleEvents([
        {
          type: "task.started",
          taskId: context.task.id,
          payload: { runId: context.task.activeRunId!, revision: 1 },
        } as DomainEvent,
      ]);
      // Queue while the first turn is genuinely still running.
      await waitFor(() => context.prompts().length === 1);
      expect(await context.runner.followUp(context.task.id, "also update the changelog")).toBe(true);
      context.release();

      // The task must not complete on the first turn; the addition runs first.
      await waitFor(() => context.completions.length === 1);
      const prompts = context.prompts();
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("Non-urgent addition within the current specification: also update the changelog");
      expect(prompts[1]).toContain("before reporting the final result");
      expect(context.completions).toEqual(["turn done"]);
      expect(context.emitted.map((event) => event.type)).toContain("coder.steering_delivered");
    } finally {
      await context.runner.dispose();
    }
  }, 20_000);

  test("a steer stops the running process and lands in the next turn's prompt", async () => {
    const context = harness();
    try {
      context.runner.handleEvents([
        {
          type: "task.started",
          taskId: context.task.id,
          payload: { runId: context.task.activeRunId!, revision: 1 },
        } as DomainEvent,
      ]);
      await waitFor(() => context.prompts().length === 1);

      // The first turn is blocked, so only a steer's process kill can advance it.
      expect(await context.runner.steer(context.task.id, "prefer the existing helper")).toBe(true);

      await waitFor(() => context.prompts().length === 2);
      const prompts = context.prompts();
      expect(prompts[1]).toContain("Safe clarification for the current specification: prefer the existing helper");
      expect(prompts[1]).toContain("not a specification amendment");
      // The interrupted turn is not reported as a failure.
      expect(context.completions.filter((entry) => entry.startsWith("FAILED"))).toEqual([]);
      // The interrupted turn's work is still attributed as evidence.
      expect(context.evidenceCount()).toBeGreaterThan(0);
    } finally {
      context.release();
      await context.runner.dispose();
    }
  }, 20_000);

  test("a question is answered in the summary of the turn it is delivered into", async () => {
    const context = harness();
    try {
      context.runner.handleEvents([
        {
          type: "task.started",
          taskId: context.task.id,
          payload: { runId: context.task.activeRunId!, revision: 1 },
        } as DomainEvent,
      ]);
      await waitFor(() => context.prompts().length === 1);
      expect(await context.runner.askCoder(context.task.id, "which module owns retries?")).toBe(true);
      context.release();

      await waitFor(() => context.emitted.some((event) => event.type === "coder.answered"));
      const prompts = context.prompts();
      expect(prompts[1]).toContain("answer this read-only user question");
      expect(prompts[1]).toContain("which module owns retries?");

      const answered = context.emitted.find((event) => event.type === "coder.answered");
      // The relay carries the summary of the answering turn, not the turn the
      // question was asked during.
      expect(answered?.payload).toMatchObject({ taskId: context.task.id, backend: "claude", answer: "turn done" });
    } finally {
      await context.runner.dispose();
    }
  }, 20_000);

  test("steering a task this runner is not driving is refused", async () => {
    const context = harness();
    try {
      // Nothing started yet, so there is no live agent to steer.
      expect(await context.runner.steer(context.task.id, "too early")).toBe(false);
      expect(await context.runner.followUp("some-other-task", "wrong task")).toBe(false);

      context.runner.handleEvents([
        {
          type: "task.started",
          taskId: context.task.id,
          payload: { runId: context.task.activeRunId!, revision: 1 },
        } as DomainEvent,
      ]);
      await waitFor(() => context.prompts().length === 1);
      // Another task's id is still refused while this one runs.
      expect(await context.runner.followUp("some-other-task", "wrong task")).toBe(false);
      // Empty text is not steering.
      expect(await context.runner.steer(context.task.id, "   ")).toBe(false);
    } finally {
      context.release();
      await context.runner.dispose();
    }
  }, 20_000);
});
