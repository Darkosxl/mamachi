import { describe, expect, test } from "bun:test";
import { TaskController } from "../src/controller.ts";
import { EventStore } from "../src/event-store.ts";
import {
  ALLOW_OPEN_PULL_REQUEST_CONSTRAINT,
  pullRequestEffectFingerprint,
} from "../src/pull-request.ts";

const baseSpec = {
  repositoryId: "/tmp/mamachi-pr-repo",
  objective: "Ship a fix",
  acceptanceCriteria: ["Tests pass"],
  constraints: [ALLOW_OPEN_PULL_REQUEST_CONSTRAINT],
  attachmentIds: [] as string[],
  codingProfileId: "gpt-5.6-sol",
};

describe("task.openPullRequest", () => {
  test("rejects when the task did not authorize pull requests", () => {
    const store = new EventStore();
    try {
      const controller = new TaskController(store, {
        validateEvidence: () => ({
          valid: true,
          implementationComplete: true,
          verificationComplete: true,
          explanation: "ok",
        }),
      });
      const submitted = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "user",
        expectedRevision: null,
        payload: { ...baseSpec, constraints: [] },
      });
      if (submitted.status !== "accepted" || !submitted.taskId) throw new Error("submit failed");
      expect(
        controller.completeTask(Bun.randomUUIDv7(), submitted.taskId, "done", [Bun.randomUUIDv7()]).status,
      ).toBe("accepted");

      const result = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.openPullRequest",
        actor: "voice",
        expectedRevision: 1,
        payload: {
          taskId: submitted.taskId,
          title: "Fix",
          body: "Details",
          baseBranch: "main",
          headBranch: "feature",
          draft: false,
        },
      });
      expect(result).toMatchObject({ status: "rejected", code: "pr_not_authorized" });
    } finally {
      store.close();
    }
  });

  test("binds approval to the exact PR fingerprint and opens via the executor", () => {
    const store = new EventStore();
    try {
      const controller = new TaskController(store, {
        validateEvidence: () => ({
          valid: true,
          implementationComplete: true,
          verificationComplete: true,
          explanation: "ok",
        }),
        openPullRequest: (input) => ({
          ok: true,
          url: `https://github.com/example/repo/pull/1?title=${encodeURIComponent(input.title)}`,
        }),
      });
      const submitted = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "user",
        expectedRevision: null,
        payload: baseSpec,
      });
      if (submitted.status !== "accepted" || !submitted.taskId) throw new Error("submit failed");
      expect(
        controller.completeTask(Bun.randomUUIDv7(), submitted.taskId, "done", [Bun.randomUUIDv7()]).status,
      ).toBe("accepted");

      const requested = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.openPullRequest",
        actor: "voice",
        expectedRevision: 1,
        payload: {
          taskId: submitted.taskId,
          title: "Ship the fix",
          body: "Verified.",
          baseBranch: "main",
          headBranch: "fix/ship",
          draft: false,
        },
      });
      expect(requested.status).toBe("confirmation_required");
      if (requested.status !== "confirmation_required") throw new Error("expected confirmation");

      const fingerprint = pullRequestEffectFingerprint({
        title: "Ship the fix",
        body: "Verified.",
        baseBranch: "main",
        headBranch: "fix/ship",
        draft: false,
      });
      const confirmation = controller.snapshot().confirmations.find(
        (entry) => entry.id === requested.confirmationId,
      );
      expect(confirmation?.effectFingerprint).toBe(fingerprint);
      expect(confirmation?.toolName).toBe("open_pull_request");

      const approved = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "approval.resolve",
        actor: "ui",
        expectedRevision: 1,
        payload: { confirmationId: requested.confirmationId, decision: "approve" },
      });
      expect(approved.status).toBe("accepted");
      const types = controller.eventsAfter().map((event) => event.type);
      expect(types).toContain("pullRequest.requested");
      expect(types).toContain("pullRequest.opened");
      const opened = controller.eventsAfter().find((event) => event.type === "pullRequest.opened");
      expect(opened?.payload).toMatchObject({
        url: "https://github.com/example/repo/pull/1?title=Ship%20the%20fix",
        provider: "github",
      });
      expect(controller.snapshot().tasks[0]?.pullRequestUrl).toContain("github.com/example/repo/pull/1");
    } finally {
      store.close();
    }
  });

  test("appends sibling PR URLs from the same linkGroupId", () => {
    const store = new EventStore();
    const bodies: string[] = [];
    try {
      const controller = new TaskController(store, {
        validateEvidence: () => ({
          valid: true,
          implementationComplete: true,
          verificationComplete: true,
          explanation: "ok",
        }),
        openPullRequest: (input) => {
          bodies.push(input.body);
          return { ok: true, url: `https://github.com/example/${input.repositoryId.split("/").pop()}/pull/1` };
        },
      });
      const linkGroupId = "mission-auth";
      const first = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "user",
        expectedRevision: null,
        payload: { ...baseSpec, repositoryId: "/tmp/repo-a", linkGroupId, delivery: "pull_request" },
      });
      const second = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "user",
        expectedRevision: null,
        payload: { ...baseSpec, repositoryId: "/tmp/repo-b", linkGroupId, delivery: "pull_request" },
      });
      if (first.status !== "accepted" || !first.taskId) throw new Error("first submit failed");
      if (second.status !== "accepted" || !second.taskId) throw new Error("second submit failed");
      expect(controller.completeTask(Bun.randomUUIDv7(), first.taskId, "done", [Bun.randomUUIDv7()]).status)
        .toBe("accepted");
      expect(controller.completeTask(Bun.randomUUIDv7(), second.taskId, "done", [Bun.randomUUIDv7()]).status)
        .toBe("accepted");

      const openFirst = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.openPullRequest",
        actor: "voice",
        expectedRevision: 1,
        payload: {
          taskId: first.taskId,
          title: "A",
          body: "First.",
          baseBranch: "main",
          headBranch: "a",
          draft: false,
        },
      });
      if (openFirst.status !== "confirmation_required") throw new Error("expected first confirmation");
      expect(controller.handle({
        id: Bun.randomUUIDv7(),
        type: "approval.resolve",
        actor: "ui",
        expectedRevision: 1,
        payload: { confirmationId: openFirst.confirmationId, decision: "approve" },
      }).status).toBe("accepted");

      const openSecond = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.openPullRequest",
        actor: "voice",
        expectedRevision: 1,
        payload: {
          taskId: second.taskId,
          title: "B",
          body: "Second.",
          baseBranch: "main",
          headBranch: "b",
          draft: false,
        },
      });
      if (openSecond.status !== "confirmation_required") throw new Error("expected second confirmation");
      expect(controller.handle({
        id: Bun.randomUUIDv7(),
        type: "approval.resolve",
        actor: "ui",
        expectedRevision: 1,
        payload: { confirmationId: openSecond.confirmationId, decision: "approve" },
      }).status).toBe("accepted");

      expect(bodies[0]).toBe("First.");
      expect(bodies[1]).toContain("Second.");
      expect(bodies[1]).toContain("Related pull requests");
      expect(bodies[1]).toContain("https://github.com/example/repo-a/pull/1");
    } finally {
      store.close();
    }
  });
});
