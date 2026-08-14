import { describe, expect, test } from "bun:test";
import { TaskController } from "../src/controller.ts";
import { EventStore } from "../src/event-store.ts";

const baseSpec = {
  objective: "Change an observable behavior",
  acceptanceCriteria: ["The changed behavior is verified"],
  constraints: ["Preserve existing user work"],
  attachmentIds: [],
  codingProfileId: "gpt-5.6-sol",
};

function acceptingController(store: EventStore): TaskController {
  return new TaskController(store, {
    validateEvidence: () => ({
      valid: true,
      implementationComplete: true,
      verificationComplete: true,
      explanation: "test evidence accepted",
    }),
  });
}

function submit(controller: TaskController, repositoryId: string, codingProfileId = baseSpec.codingProfileId): string {
  const result = controller.handle({
    id: Bun.randomUUIDv7(),
    type: "task.submit",
    actor: "voice",
    expectedRevision: null,
    payload: { ...baseSpec, repositoryId, codingProfileId },
  });
  if (result.status !== "accepted" || !result.taskId) throw new Error("Task submission failed");
  return result.taskId;
}

function laneMap(controller: TaskController): Record<string, string> {
  return Object.fromEntries(
    (controller.snapshot().lanes ?? []).map((lane) => [lane.repositoryId, lane.taskId]),
  );
}

function stateOf(controller: TaskController, taskId: string): string | undefined {
  return controller.snapshot().tasks.find((task) => task.id === taskId)?.state;
}

describe("TaskController repository lanes", () => {
  test("runs one task per repository concurrently and queues same-repository work", () => {
    const store = new EventStore();
    try {
      const controller = acceptingController(store);
      const alpha = submit(controller, "/repos/alpha");
      const beta = submit(controller, "/repos/beta");
      const alphaSecond = submit(controller, "/repos/alpha");

      // Two different repositories run at the same time; the second task
      // targeting an occupied repository waits for that lane.
      expect(laneMap(controller)).toEqual({ "/repos/alpha": alpha, "/repos/beta": beta });
      expect(stateOf(controller, alpha)).toBe("running");
      expect(stateOf(controller, beta)).toBe("running");
      expect(stateOf(controller, alphaSecond)).toBe("queued");
      expect(controller.snapshot().queue).toEqual([alphaSecond]);
    } finally {
      store.close();
    }
  });

  test("completing a task only admits queued work for the freed repository", () => {
    const store = new EventStore();
    try {
      const controller = acceptingController(store);
      const alpha = submit(controller, "/repos/alpha");
      const beta = submit(controller, "/repos/beta");
      const alphaSecond = submit(controller, "/repos/alpha");
      const betaSecond = submit(controller, "/repos/beta");

      expect(controller.completeTask(Bun.randomUUIDv7(), alpha, "verified", [Bun.randomUUIDv7()]).status).toBe(
        "accepted",
      );

      // The alpha lane hands off; beta is untouched and still on its first task.
      expect(laneMap(controller)).toEqual({ "/repos/beta": beta, "/repos/alpha": alphaSecond });
      expect(stateOf(controller, alphaSecond)).toBe("running");
      expect(stateOf(controller, betaSecond)).toBe("queued");
      expect(controller.snapshot().queue).toEqual([betaSecond]);
    } finally {
      store.close();
    }
  });

  test("a paused task keeps its own lane without blocking other repositories", () => {
    const store = new EventStore();
    try {
      const controller = acceptingController(store);
      const alpha = submit(controller, "/repos/alpha");
      const alphaSecond = submit(controller, "/repos/alpha");

      const pause = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.requestPause",
        actor: "user",
        expectedRevision: 1,
        payload: { taskId: alpha, reason: "user asked to hold" },
      });
      expect(pause.status).toBe("accepted");
      expect(controller.pauseAtSafeBoundary(Bun.randomUUIDv7(), alpha).status).toBe("accepted");

      // Paused work still owns its repository, so same-repository work waits...
      expect(stateOf(controller, alpha)).toBe("paused");
      expect(stateOf(controller, alphaSecond)).toBe("queued");
      // ...but a different repository dispatches immediately.
      const beta = submit(controller, "/repos/beta");
      expect(stateOf(controller, beta)).toBe("running");
      expect(laneMap(controller)["/repos/alpha"]).toBe(alpha);
    } finally {
      store.close();
    }
  });

  test("cancelling a lane holder admits the next task for that repository only", () => {
    const store = new EventStore();
    try {
      const controller = acceptingController(store);
      const alpha = submit(controller, "/repos/alpha");
      const beta = submit(controller, "/repos/beta");
      const alphaSecond = submit(controller, "/repos/alpha");

      const cancelled = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.cancel",
        actor: "user",
        expectedRevision: 1,
        payload: { taskId: alpha, reason: "no longer needed" },
      });
      expect(cancelled.status).toBe("accepted");

      expect(stateOf(controller, alpha)).toBe("cancelled");
      expect(stateOf(controller, alphaSecond)).toBe("running");
      expect(laneMap(controller)).toEqual({ "/repos/beta": beta, "/repos/alpha": alphaSecond });
    } finally {
      store.close();
    }
  });

  test("recovery after restart interrupts and pauses every lane", () => {
    const directory = `${process.env["TMPDIR"] ?? "/tmp"}/mamachi-lane-${Bun.randomUUIDv7()}.sqlite`;
    const store = new EventStore(directory);
    let alpha: string;
    let beta: string;
    try {
      const controller = acceptingController(store);
      alpha = submit(controller, "/repos/alpha");
      beta = submit(controller, "/repos/beta");
    } finally {
      store.close();
    }

    const reopened = new EventStore(directory);
    try {
      const controller = acceptingController(reopened);
      expect(controller.recoverAfterRestart(Bun.randomUUIDv7()).status).toBe("accepted");

      // Both in-flight runs are recovered, not just the most recent one.
      expect(stateOf(controller, alpha)).toBe("paused");
      expect(stateOf(controller, beta)).toBe("paused");
      const interrupted = controller
        .eventsAfter()
        .filter((event) => event.type === "run.interrupted");
      expect(interrupted).toHaveLength(2);
      // Nothing resumes on its own.
      expect(controller.snapshot().tasks.every((task) => task.activeRunId === null)).toBe(true);
    } finally {
      reopened.close();
    }
  });

  test("activeTaskId stays the most recently started task for single-repository clients", () => {
    const store = new EventStore();
    try {
      const controller = acceptingController(store);
      const alpha = submit(controller, "/repos/alpha");
      expect(controller.snapshot().activeTaskId).toBe(alpha);
      const beta = submit(controller, "/repos/beta");
      expect(controller.snapshot().activeTaskId).toBe(beta);
    } finally {
      store.close();
    }
  });
});
