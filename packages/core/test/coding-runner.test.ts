import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent";
import type { ActionResult } from "@mamachi/protocol";
import { CodingRunner } from "../src/coding-runner.ts";
import { TaskController } from "../src/controller.ts";
import { EventStore } from "../src/event-store.ts";

function accepted(): ActionResult {
  return { status: "accepted", eventId: Bun.randomUUIDv7() };
}

/// A session that never finishes on its own, so the lane stays open while the
/// test inspects it.
function idleSession(id: string, onFollowUp: (text: string) => void): AgentSession {
  return {
    sessionId: id,
    sessionFile: `/tmp/${id}.jsonl`,
    sessionManager: { ensureOnDisk: async () => undefined },
    agent: { waitForIdle: async () => undefined },
    model: undefined,
    isStreaming: false,
    subscribe: () => () => undefined,
    prompt: async () => new Promise<boolean>(() => undefined),
    followUp: async (text: string) => onFollowUp(text),
    steer: async () => undefined,
    abort: async () => undefined,
    dispose: async () => undefined,
    getLastAssistantMessage: () => ({ stopReason: "stop" }),
    getLastAssistantText: () => "",
  } as unknown as AgentSession;
}

function submit(controller: TaskController, repositoryId: string): string {
  const result = controller.handle({
    id: Bun.randomUUIDv7(),
    type: "task.submit",
    actor: "voice",
    expectedRevision: null,
    payload: {
      repositoryId,
      objective: "Implement the requested behavior",
      acceptanceCriteria: ["The behavior is verified"],
      constraints: [],
      attachmentIds: [],
      codingProfileId: null,
    },
  });
  if (result.status !== "accepted" || !result.taskId) throw new Error("Submission failed");
  return result.taskId;
}

describe("CodingRunner lanes", () => {
  test("runs one agent per repository and routes steering to the addressed agent", async () => {
    const alphaRepository = mkdtempSync(join(tmpdir(), "mamachi-lane-alpha-"));
    const betaRepository = mkdtempSync(join(tmpdir(), "mamachi-lane-beta-"));
    const store = new EventStore();
    const runner = new CodingRunner({
      getTask: (taskId) => controller.snapshot().tasks.find((task) => task.id === taskId),
      emit: () => undefined,
      onSafePause: async () => accepted(),
      onAuthorizeTool: async () => accepted(),
      onWorkspaceConflict: async () => accepted(),
      onRecordEvidence: async () => {
        throw new Error("No tool evidence expected in this test");
      },
      onComplete: async () => accepted(),
      onFail: async (_taskId, error) => {
        throw new Error(error);
      },
      onNeedInput: async () => accepted(),
      onSessionBound: async () => accepted(),
      createSession: async (options) => {
        const cwd = String(options.cwd);
        createdSessions.push(cwd);
        return {
          session: idleSession(cwd, (text) => followUps.push({ cwd, text })),
        } as CreateAgentSessionResult;
      },
    });
    const createdSessions: string[] = [];
    const followUps: Array<{ cwd: string; text: string }> = [];
    const controller = new TaskController(store);

    try {
      const alpha = submit(controller, alphaRepository);
      const beta = submit(controller, betaRepository);
      runner.handleEvents(controller.eventsAfter());
      await Bun.sleep(20);

      // Both repositories start immediately, each with its own agent session.
      expect(runner.activeLaneCount).toBe(2);
      expect(createdSessions.sort()).toEqual([alphaRepository, betaRepository].sort());

      expect(await runner.askCoder(beta, "Which module owns routing?")).toBe(true);
      expect(followUps).toHaveLength(1);
      expect(followUps[0]?.cwd).toBe(betaRepository);

      // An unknown task addresses no agent.
      expect(await runner.askCoder(Bun.randomUUIDv7(), "anything")).toBe(false);

      const beforeCancel = controller.snapshot().seq;
      expect(
        controller.handle({
          id: Bun.randomUUIDv7(),
          type: "task.cancel",
          actor: "voice",
          expectedRevision: 1,
          payload: { taskId: alpha, reason: "user cancelled" },
        }).status,
      ).toBe("accepted");
      runner.handleEvents(controller.eventsAfter(beforeCancel));

      // Cancelling one agent retires only that lane.
      expect(runner.activeLaneCount).toBe(1);
      expect(await runner.askCoder(alpha, "still there?")).toBe(false);
      expect(await runner.askCoder(beta, "still there?")).toBe(true);
    } finally {
      await runner.dispose();
      store.close();
      rmSync(alphaRepository, { recursive: true, force: true });
      rmSync(betaRepository, { recursive: true, force: true });
    }
  });
});
