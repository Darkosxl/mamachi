import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalCliRunner } from "../src/external-cli-runner.ts";
import { gitWritableRoots, spinWorktree } from "../src/worktree.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function initRepo(): string {
  const repository = mkdtempSync(join(tmpdir(), "mamachi-wt-"));
  temporaryDirectories.push(repository);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", repository, ...args], { stdout: "ignore", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git("init");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repository, "README.md"), "hi\n");
  git("add", "README.md");
  git("commit", "-m", "init");
  return repository;
}

describe("gitWritableRoots + external steer", () => {
  test("resolves the common git dir for a linked worktree", () => {
    const repository = initRepo();
    const spun = spinWorktree(repository, "auth");
    expect(spun.ok).toBe(true);
    if (!spun.path) throw new Error("missing worktree path");
    temporaryDirectories.push(spun.path);
    const roots = gitWritableRoots(spun.path);
    expect(roots.some((root) => root.includes(".git"))).toBe(true);
    expect(roots).toContain(gitWritableRoots(repository)[0]!);
  });

  test("steer returns false when no active external task", async () => {
    const runner = new ExternalCliRunner({
      backend: "codex",
      getTask: () => undefined,
      emit: () => undefined,
      onSafePause: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }),
      onAuthorizeTool: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }),
      onWorkspaceConflict: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }),
      onRecordEvidence: async (input) => ({
        id: Bun.randomUUIDv7(),
        ordinal: 1,
        taskId: input.taskId,
        runId: input.runId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        kind: "tool_result",
        summary: "n/a",
        payload: {},
        successful: true,
        createdAt: new Date(0).toISOString(),
      }),
      onComplete: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }),
      onFail: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }),
      onNeedInput: async () => ({ status: "accepted", eventId: Bun.randomUUIDv7() }),
    });
    expect(await runner.steer("missing", "nudge")).toBe(false);
    expect(await runner.followUp("missing", "more")).toBe(false);
  });
});
