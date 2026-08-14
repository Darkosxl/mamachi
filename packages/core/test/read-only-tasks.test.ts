import { describe, expect, test } from "bun:test";
import { TaskController, defaultMaxConcurrentReadOnlyAgents } from "../src/controller.ts";
import { EventStore } from "../src/event-store.ts";
import { assessToolCall } from "../src/policy.ts";
import { toolMayMutate } from "../src/workspace-guard.ts";

const repository = "/repos/api";

function controller(store: EventStore, maxConcurrentReadOnlyAgents?: number): TaskController {
  return new TaskController(store, {
    validateEvidence: () => ({
      valid: true,
      implementationComplete: true,
      verificationComplete: true,
      explanation: "ok",
    }),
    ...(maxConcurrentReadOnlyAgents ? { maxConcurrentReadOnlyAgents } : {}),
  });
}

function submit(
  instance: TaskController,
  repositoryId: string,
  mode?: "read_only" | "mutating",
): string {
  const result = instance.handle({
    id: Bun.randomUUIDv7(),
    type: "task.submit",
    actor: "voice",
    expectedRevision: null,
    payload: {
      repositoryId,
      objective: mode === "read_only" ? "Answer a question about this repository" : "Change behavior",
      acceptanceCriteria: ["Done"],
      constraints: [],
      attachmentIds: [],
      codingProfileId: mode === "read_only" ? "fast" : null,
      ...(mode ? { mode } : {}),
    },
  });
  if (result.status !== "accepted" || !result.taskId) throw new Error("submission failed");
  return result.taskId;
}

function stateOf(instance: TaskController, taskId: string): string | undefined {
  return instance.snapshot().tasks.find((task) => task.id === taskId)?.state;
}

describe("read-only tasks running beside a working agent", () => {
  test("a lookup starts immediately in a repository whose agent is already busy", () => {
    const store = new EventStore();
    try {
      const instance = controller(store);
      const coding = submit(instance, repository);
      const lookup = submit(instance, repository, "read_only");

      // The whole point: the question is answered *while* the agent codes, rather
      // than queueing behind it.
      expect(stateOf(instance, coding)).toBe("running");
      expect(stateOf(instance, lookup)).toBe("running");
      expect(instance.snapshot().queue).toEqual([]);

      // It claims no lane, so it cannot displace or block the coding agent.
      expect(instance.snapshot().lanes).toEqual([{ repositoryId: repository, taskId: coding }]);
      expect(instance.snapshot().readOnlyRuns).toEqual([lookup]);
    } finally {
      store.close();
    }
  });

  test("a mutating task still queues behind the agent it would collide with", () => {
    const store = new EventStore();
    try {
      const instance = controller(store);
      const coding = submit(instance, repository);
      const second = submit(instance, repository);
      const lookup = submit(instance, repository, "read_only");

      expect(stateOf(instance, coding)).toBe("running");
      expect(stateOf(instance, second)).toBe("queued");
      expect(stateOf(instance, lookup)).toBe("running");
    } finally {
      store.close();
    }
  });

  test("lookups have their own budget, so they never consume the coding budget", () => {
    const store = new EventStore();
    try {
      const instance = new TaskController(store, { maxConcurrentAgents: 1, maxConcurrentReadOnlyAgents: 2 });
      const coding = submit(instance, repository);
      const first = submit(instance, repository, "read_only");
      const second = submit(instance, "/repos/web", "read_only");
      const third = submit(instance, repository, "read_only");

      // The single coding slot is taken, yet two lookups still run.
      expect(stateOf(instance, coding)).toBe("running");
      expect(stateOf(instance, first)).toBe("running");
      expect(stateOf(instance, second)).toBe("running");
      // The third waits for a lookup slot, not for the coding agent.
      expect(stateOf(instance, third)).toBe("queued");
    } finally {
      store.close();
    }
  });

  test("finishing a lookup admits the next one and leaves the agent untouched", () => {
    const store = new EventStore();
    try {
      const instance = controller(store, 1);
      const coding = submit(instance, repository);
      const first = submit(instance, repository, "read_only");
      const second = submit(instance, repository, "read_only");
      expect(stateOf(instance, second)).toBe("queued");

      expect(instance.completeTask(Bun.randomUUIDv7(), first, "answered", [Bun.randomUUIDv7()]).status).toBe(
        "accepted",
      );

      expect(stateOf(instance, second)).toBe("running");
      expect(stateOf(instance, coding)).toBe("running");
      expect(instance.snapshot().readOnlyRuns).toEqual([second]);
    } finally {
      store.close();
    }
  });

  test("cancelling a lookup frees its slot without touching the lane", () => {
    const store = new EventStore();
    try {
      const instance = controller(store, 1);
      const coding = submit(instance, repository);
      const lookup = submit(instance, repository, "read_only");

      const cancelled = instance.handle({
        id: Bun.randomUUIDv7(),
        type: "task.cancel",
        actor: "user",
        expectedRevision: 1,
        payload: { taskId: lookup, reason: "no longer needed" },
      });
      expect(cancelled.status).toBe("accepted");
      expect(instance.snapshot().readOnlyRuns).toEqual([]);
      expect(instance.snapshot().lanes).toEqual([{ repositoryId: repository, taskId: coding }]);
      expect(stateOf(instance, coding)).toBe("running");
    } finally {
      store.close();
    }
  });

  test("the default lookup budget is small but allows concurrency", () => {
    expect(defaultMaxConcurrentReadOnlyAgents).toBeGreaterThan(1);
    expect(defaultMaxConcurrentReadOnlyAgents).toBeLessThan(6);
  });
});

describe("read-only is enforced, not requested", () => {
  test("a write is rejected rather than raising an approval card", () => {
    // Approval would be wrong here: the user cannot safely approve a second agent
    // writing the tree the first one is working in.
    for (const [toolName, input] of [
      ["write", { path: "src/app.ts", content: "export {};" }],
      ["edit", { path: "src/app.ts", patch: "*** Update File: src/app.ts" }],
      ["bash", { command: "rm -rf build" }],
      ["bash", { command: "echo hi > notes.txt" }],
    ] as const) {
      const verdict = assessToolCall(toolName, input, repository, { readOnly: true });
      expect(verdict.tier).toBe("reject");
      expect(verdict.category).toBe("read_only_violation");
    }
  });

  test("the same calls stay allowed or approvable for an ordinary task", () => {
    expect(assessToolCall("write", { path: "src/app.ts", content: "x" }, repository).tier).toBe("automatic");
    expect(assessToolCall("bash", { command: "rm -rf build" }, repository).tier).toBe("visual_approval");
  });

  test("reading and researching stay automatic for a read-only task", () => {
    for (const [toolName, input] of [
      ["read", { path: "src/app.ts" }],
      ["bash", { command: "rg retry src" }],
      ["bash", { command: "git log --oneline -5" }],
      ["web_search", { query: "http retry semantics" }],
    ] as const) {
      expect(assessToolCall(toolName, input, repository, { readOnly: true }).tier).toBe("automatic");
    }
  });

  test("publishing and out-of-repository access are rejected, never merely gated", () => {
    const publish = assessToolCall("bash", { command: "git push origin main" }, repository, { readOnly: true });
    expect(publish.tier).toBe("reject");
    const outside = assessToolCall("read", { path: "/etc/hosts" }, repository, { readOnly: true });
    expect(outside.tier).toBe("reject");
    // Credential access is still reported as exactly that, not relabelled.
    const credential = assessToolCall("bash", { command: "printenv OPENAI_API_KEY" }, repository, {
      readOnly: true,
    });
    expect(credential).toMatchObject({ tier: "reject", category: "credential_access" });
  });

  test("write detection is shared with the workspace guard", () => {
    expect(toolMayMutate("write", { path: "a.ts" })).toBe(true);
    expect(toolMayMutate("bash", { command: "mv a b" })).toBe(true);
    expect(toolMayMutate("lsp", { apply: true, action: "rename" })).toBe(true);
    expect(toolMayMutate("read", { path: "a.ts" })).toBe(false);
    expect(toolMayMutate("bash", { command: "cat a.ts" })).toBe(false);
  });
});
