import { describe, expect, test } from "bun:test";
import { TaskController, defaultMaxConcurrentAgents } from "../src/controller.ts";
import { EventStore } from "../src/event-store.ts";
import {
  defaultRateLimitDelaysMs,
  isTransientRateLimit,
  rateLimitDelayMs,
} from "../src/rate-limit.ts";

const baseSpec = {
  objective: "Change an observable behavior",
  acceptanceCriteria: ["The changed behavior is verified"],
  constraints: [],
  attachmentIds: [],
  codingProfileId: null,
};

function controller(store: EventStore, maxConcurrentAgents?: number): TaskController {
  return new TaskController(store, {
    validateEvidence: () => ({
      valid: true,
      implementationComplete: true,
      verificationComplete: true,
      explanation: "test evidence accepted",
    }),
    ...(maxConcurrentAgents ? { maxConcurrentAgents } : {}),
  });
}

function submit(instance: TaskController, repositoryId: string): string {
  const result = instance.handle({
    id: Bun.randomUUIDv7(),
    type: "task.submit",
    actor: "voice",
    expectedRevision: null,
    payload: { ...baseSpec, repositoryId },
  });
  if (result.status !== "accepted" || !result.taskId) throw new Error("submission failed");
  return result.taskId;
}

function runningCount(instance: TaskController): number {
  return instance.snapshot().tasks.filter((task) => task.state === "running").length;
}

describe("concurrency budget", () => {
  test("caps live agents no matter how many repositories are registered", () => {
    const store = new EventStore();
    try {
      const instance = controller(store, 2);
      const ids = ["/repos/a", "/repos/b", "/repos/c", "/repos/d"].map((repository) =>
        submit(instance, repository),
      );

      // Four free lanes, but only two agents may run at once.
      expect(runningCount(instance)).toBe(2);
      expect(instance.snapshot().queue).toEqual([ids[2] as string, ids[3] as string]);
      expect(instance.snapshot().lanes).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test("finishing one agent admits exactly one more", () => {
    const store = new EventStore();
    try {
      const instance = controller(store, 2);
      const first = submit(instance, "/repos/a");
      submit(instance, "/repos/b");
      const third = submit(instance, "/repos/c");
      const fourth = submit(instance, "/repos/d");

      expect(instance.completeTask(Bun.randomUUIDv7(), first, "done", [Bun.randomUUIDv7()]).status).toBe(
        "accepted",
      );

      expect(runningCount(instance)).toBe(2);
      expect(instance.snapshot().tasks.find((task) => task.id === third)?.state).toBe("running");
      expect(instance.snapshot().queue).toEqual([fourth]);
    } finally {
      store.close();
    }
  });

  test("a task parked on an approval card does not consume budget", () => {
    const store = new EventStore();
    try {
      // Budget of one so the effect is unambiguous.
      const instance = new TaskController(store, {
        maxConcurrentAgents: 1,
        assessTool: () => ({
          tier: "visual_approval",
          category: "external_publication",
          summary: "Allow one publishing action",
          effectFingerprint: "a".repeat(64),
          toolName: "bash",
        }),
        validateEvidence: () => ({
          valid: true,
          implementationComplete: true,
          verificationComplete: true,
          explanation: "ok",
        }),
      });
      const first = submit(instance, "/repos/a");
      const second = submit(instance, "/repos/b");
      expect(instance.snapshot().queue).toEqual([second]);

      // The first agent stops for an approval, which ends its run.
      const authorized = instance.authorizeToolCall(Bun.randomUUIDv7(), first, "bash", {
        command: "git push origin main",
      });
      expect(authorized.status).toBe("confirmation_required");
      expect(instance.snapshot().tasks.find((task) => task.id === first)?.state).toBe("awaiting_user");
      expect(instance.snapshot().tasks.find((task) => task.id === first)?.activeRunId).toBeNull();

      // Its lane is still reserved for its own resume, but the freed budget lets
      // the queued task in another repository start.
      const laneRepositories = (instance.snapshot().lanes ?? []).map((lane) => lane.repositoryId);
      expect(laneRepositories).toContain("/repos/a");
      const completion = instance.completeTask(Bun.randomUUIDv7(), second, "done", [Bun.randomUUIDv7()]);
      // `second` only reached a run if it was admitted, so this proves admission.
      expect(completion.status).toBe("accepted");
    } finally {
      store.close();
    }
  });

  test("the default budget is a small number, not unbounded", () => {
    expect(defaultMaxConcurrentAgents).toBeGreaterThan(1);
    expect(defaultMaxConcurrentAgents).toBeLessThan(10);
  });
});

describe("provider rate limits", () => {
  test("recognizes transient limits across provider phrasings", () => {
    for (const message of [
      "Error: rate limit exceeded",
      "429 Too Many Requests",
      "RESOURCE_EXHAUSTED",
      "The model is overloaded, please try again",
      "rate_limited: slow down",
    ]) {
      expect(isTransientRateLimit(message)).toBe(true);
    }
  });

  test("does not retry limits that will not clear on their own", () => {
    for (const message of [
      "insufficient_quota: add credits to continue",
      "Your credit balance is too low",
      "Usage limit reached for your plan",
      "billing error: card declined",
      "Compilation failed: unexpected token",
      "",
    ]) {
      expect(isTransientRateLimit(message)).toBe(false);
    }
  });

  test("backs off progressively and honours a provider retry-after", () => {
    const delays = [1_000, 5_000, 20_000];
    expect(rateLimitDelayMs(0, "rate limited", delays)).toBe(1_000);
    expect(rateLimitDelayMs(1, "rate limited", delays)).toBe(5_000);
    expect(rateLimitDelayMs(2, "rate limited", delays)).toBe(20_000);
    // Beyond the configured attempts the longest delay is reused.
    expect(rateLimitDelayMs(9, "rate limited", delays)).toBe(20_000);

    // A longer provider hint wins; a shorter one never shortens our own backoff.
    expect(rateLimitDelayMs(0, "rate limited, retry after 7", delays)).toBe(7_000);
    expect(rateLimitDelayMs(1, "rate limited, retry after 2", delays)).toBe(5_000);
    expect(rateLimitDelayMs(0, "rate limited, retry-after: 250ms", delays)).toBe(1_000);
    // A hostile hint cannot stall a lane past the ceiling.
    expect(rateLimitDelayMs(0, "rate limited, retry after 99999", delays)).toBe(20_000);
  });

  test("default delays are ordered and coarse enough not to burn quota", () => {
    expect([...defaultRateLimitDelaysMs]).toEqual([...defaultRateLimitDelaysMs].sort((a, b) => a - b));
    expect(defaultRateLimitDelaysMs[0]).toBeGreaterThanOrEqual(1_000);
  });
});
