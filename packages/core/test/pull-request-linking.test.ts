import { describe, expect, test } from "bun:test";
import type { ActionResult } from "@mamachi/protocol";
import type { ControllerSnapshot, TaskRecord } from "../src/domain.ts";
import type { TaskFacts } from "../src/fact-projector.ts";
import type { VoiceToolHost } from "../src/voice-bridge.ts";
import {
  crossReferenceComment,
  extractPullRequestUrls,
  extractPullRequestUrlsDeep,
} from "../src/pull-request.ts";
import { createVoiceToolkit } from "../src/voice-toolkit.ts";

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected an object result");
  }
  return value as Record<string, unknown>;
}

describe("pull-request URL recovery", () => {
  test("recovers the URL an agent's own output printed", () => {
    // This is what `gh pr create` actually prints.
    expect(extractPullRequestUrls("https://github.com/acme/api/pull/42\n")).toEqual([
      "https://github.com/acme/api/pull/42",
    ]);
    expect(
      extractPullRequestUrls("Opened https://github.com/acme/web/pull/7 and verified the build."),
    ).toEqual(["https://github.com/acme/web/pull/7"]);
    // Trailing sentence punctuation is not part of the URL.
    expect(extractPullRequestUrls("See https://github.com/acme/api/pull/42.")).toEqual([
      "https://github.com/acme/api/pull/42",
    ]);
  });

  test("handles GitLab merge requests and self-hosted hosts", () => {
    expect(extractPullRequestUrls("https://gitlab.com/acme/api/-/merge_requests/9")).toEqual([
      "https://gitlab.com/acme/api/-/merge_requests/9",
    ]);
    expect(extractPullRequestUrls("https://github.acme-corp.com/team/api/pull/3")).toEqual([
      "https://github.acme-corp.com/team/api/pull/3",
    ]);
  });

  test("ignores links that are not pull requests", () => {
    for (const text of [
      "https://github.com/acme/api",
      "https://github.com/acme/api/tree/main",
      "https://github.com/acme/api/commit/abc123",
      "https://example.com/acme/api/pull/1",
      "",
    ]) {
      expect(extractPullRequestUrls(text)).toEqual([]);
    }
  });

  test("deduplicates and finds URLs nested anywhere in recorded evidence", () => {
    const payload = {
      result: "opened https://github.com/acme/api/pull/42",
      steps: [{ output: ["also https://github.com/acme/api/pull/42", "and https://github.com/acme/web/pull/7"] }],
    };
    expect(extractPullRequestUrlsDeep(payload)).toEqual([
      "https://github.com/acme/api/pull/42",
      "https://github.com/acme/web/pull/7",
    ]);
    // Non-string leaves are ignored rather than stringified.
    expect(extractPullRequestUrlsDeep({ count: 3, ok: true, nothing: null })).toEqual([]);
  });

  test("the cross-reference comment names the change and every sibling", () => {
    const body = crossReferenceComment("change-1", [
      "https://github.com/acme/web/pull/7",
      "https://github.com/acme/cli/pull/2",
    ]);
    expect(body).toContain("change-1");
    expect(body).toContain("https://github.com/acme/web/pull/7");
    expect(body).toContain("https://github.com/acme/cli/pull/2");
  });
});

function makeTask(id: string, repositoryId: string, linkGroupId: string): TaskRecord {
  return {
    id,
    repositoryId,
    state: "completed",
    spec: {
      repositoryId,
      objective: `Work in ${repositoryId}`,
      acceptanceCriteria: ["Verified"],
      constraints: [],
      attachmentIds: [],
      codingProfileId: null,
      linkGroupId,
    },
    revision: 1,
    activeRunId: null,
    runIds: ["run-1"],
    evidenceIds: [],
    createdAt: "2026-08-09T00:00:00.000Z",
    updatedAt: "2026-08-09T00:00:00.000Z",
    terminalSummary: "done",
    workspaceConflict: null,
    codingSession: null,
    pendingQuestion: null,
    specHistory: [{ revision: 1, objective: "o", revisedAt: "2026-08-09T00:00:00.000Z" }],
  };
}

function facts(taskId: string, pullRequests: string[]): TaskFacts {
  return {
    taskId,
    phase: "complete",
    progress: 100,
    currentStep: "done",
    implementationState: "complete",
    verificationState: "passed",
    changedFiles: [],
    pullRequests,
    verificationSummaries: [],
    recentActivity: [],
    evidenceIds: [],
    observerInterpretation: null,
    groundedAt: "2026-08-09T00:00:00.000Z",
    groundedAtSeq: 1,
  };
}

function harness(tasks: TaskRecord[], pullRequestsByTask: Record<string, string[]>) {
  const commands: Array<Record<string, unknown>> = [];
  const snapshot: ControllerSnapshot = {
    seq: 1,
    activeTaskId: null,
    lanes: [],
    queue: [],
    tasks,
    runs: [],
    confirmations: [],
  };
  const host: VoiceToolHost = {
    getWorkspace: () => "/repos/api",
    getSnapshot: () => snapshot,
    getTaskFacts: (taskId) => facts(taskId, pullRequestsByTask[taskId] ?? []),
    executeCommand: async (command) => {
      commands.push(asRecord(command));
      return { status: "accepted", eventId: Bun.randomUUIDv7(), taskId: "link-task" } satisfies ActionResult;
    },
    emit: () => {},
    isEngaged: () => true,
    getResponseMode: () => "voice",
    getCurrentUserInput: () => null,
    sleepMicrophone: () => {},
    attachUserImage: () => {},
  };
  return { toolkit: createVoiceToolkit(host), commands };
}

describe("cross-linking sibling pull requests", () => {
  const group = "change-1";
  const tasks = [makeTask("task-1", "/repos/api", group), makeTask("task-2", "/repos/web", group)];
  const urls = {
    "task-1": ["https://github.com/acme/api/pull/42"],
    "task-2": ["https://github.com/acme/web/pull/7"],
  };

  test("reports each repository's pull requests in the change", async () => {
    const { toolkit } = harness(tasks, urls);
    const report = asRecord(await toolkit.execute("get_link_group", { linkGroupId: group }));
    const members = report["tasks"] as Array<{ repositoryId: string; pullRequests: string[] }>;
    expect(members.map((member) => member.pullRequests)).toEqual([
      ["https://github.com/acme/api/pull/42"],
      ["https://github.com/acme/web/pull/7"],
    ]);
  });

  test("dispatches one task that comments every pull request with its siblings", async () => {
    const { toolkit, commands } = harness(tasks, urls);
    const result = asRecord(await toolkit.execute("link_pull_requests", { linkGroupId: group }));

    expect(result["status"]).toBe("accepted");
    expect(result["pullRequests"]).toEqual([
      "https://github.com/acme/api/pull/42",
      "https://github.com/acme/web/pull/7",
    ]);
    // One task, not one per repository: `gh pr comment` accepts a URL, so a
    // single lane can post them all.
    expect(commands).toHaveLength(1);

    const payload = asRecord(commands[0]?.["payload"]);
    expect(payload["linkGroupId"]).toBe(group);
    const constraints = payload["constraints"] as string[];
    // Each pull request gets an instruction naming only the *other* ones.
    const apiInstruction = constraints.find((line) => line.includes("Comment on https://github.com/acme/api/pull/42"));
    expect(apiInstruction).toBeDefined();
    expect(apiInstruction).toContain("https://github.com/acme/web/pull/7");
    expect(apiInstruction?.split("Related pull requests:")[1]).not.toContain("api/pull/42");
    // The task stays in the no-commit sandbox and touches nothing but comments.
    expect(constraints.some((line) => /^Do not commit or stage anything\.$/.test(line))).toBe(true);
    expect(payload["objective"]).not.toMatch(/\bcommit\b/);
  });

  test("refuses to cross-link before two repositories have a pull request", async () => {
    const { toolkit, commands } = harness(tasks, { "task-1": ["https://github.com/acme/api/pull/42"] });
    const result = asRecord(await toolkit.execute("link_pull_requests", { linkGroupId: group }));

    expect(result["status"]).toBe("rejected");
    expect(result["code"]).toBe("not_enough_pull_requests");
    expect(commands).toHaveLength(0);
  });
});
