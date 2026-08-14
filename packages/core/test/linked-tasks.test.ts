import { describe, expect, test } from "bun:test";
import type { ActionResult } from "@mamachi/protocol";
import type { ControllerSnapshot, TaskRecord } from "../src/domain.ts";
import type { VoiceToolHost } from "../src/voice-bridge.ts";
import { createVoiceToolkit } from "../src/voice-toolkit.ts";

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected an object result");
  }
  return value as Record<string, unknown>;
}

function makeTask(id: string, repositoryId: string, linkGroupId: string, state: TaskRecord["state"]): TaskRecord {
  return {
    id,
    repositoryId,
    state,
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
    runIds: [],
    evidenceIds: [],
    createdAt: "2026-08-09T00:00:00.000Z",
    updatedAt: "2026-08-09T00:00:00.000Z",
    terminalSummary: state === "completed" ? "landed" : null,
    workspaceConflict: null,
    codingSession: null,
    pendingQuestion: null,
    specHistory: [{ revision: 1, objective: `Work in ${repositoryId}`, revisedAt: "2026-08-09T00:00:00.000Z" }],
  };
}

function harness(snapshot: () => ControllerSnapshot = () => emptySnapshot) {
  const commands: Array<Record<string, unknown>> = [];
  let submitted = 0;
  const host: VoiceToolHost = {
    getWorkspace: () => "/repos/api",
    getAvailableWorkspaces: () => ["/repos/api", "/repos/web"],
    getSnapshot: snapshot,
    executeCommand: async (command) => {
      commands.push(asRecord(command));
      submitted += 1;
      return { status: "accepted", eventId: Bun.randomUUIDv7(), taskId: `task-${submitted}` } satisfies ActionResult;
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

const emptySnapshot: ControllerSnapshot = {
  seq: 0,
  activeTaskId: null,
  lanes: [],
  queue: [],
  tasks: [],
  runs: [],
  confirmations: [],
};

describe("cross-repository linked tasks", () => {
  test("dispatches one task per repository under a shared change id", async () => {
    const { toolkit, commands } = harness();

    const result = asRecord(
      await toolkit.execute("submit_linked_tasks", {
        summary: "Add a retry to the payments client and surface it in the dashboard",
        tasks: [
          {
            repositoryId: "/repos/api",
            objective: "Add a retry to the payments client",
            acceptanceCriteria: ["Retry covered by a test"],
            constraints: [],
            codingProfileId: null,
          },
          {
            repositoryId: "/repos/web",
            objective: "Surface the retry state in the dashboard",
            acceptanceCriteria: ["Dashboard shows retry state"],
            constraints: ["Keep the existing layout"],
            codingProfileId: null,
          },
        ],
      }),
    );

    expect(result["accepted"]).toBe(2);
    expect(commands).toHaveLength(2);
    const linkGroupId = result["linkGroupId"];
    expect(typeof linkGroupId).toBe("string");

    // Both tasks carry the same change id and target different repositories, so
    // they occupy different lanes and run at the same time.
    const payloads = commands.map((command) => asRecord(command["payload"]));
    expect(payloads.map((payload) => payload["linkGroupId"])).toEqual([linkGroupId, linkGroupId]);
    expect(payloads.map((payload) => payload["repositoryId"])).toEqual(["/repos/api", "/repos/web"]);

    // Each agent is told about its siblings, and its own repository is not
    // listed as one of them.
    const apiConstraints = payloads[0]?.["constraints"] as string[];
    const webConstraints = payloads[1]?.["constraints"] as string[];
    expect(apiConstraints.some((line) => line.includes("/repos/web"))).toBe(true);
    expect(apiConstraints.some((line) => line.includes("/repos/api"))).toBe(false);
    expect(webConstraints.some((line) => line.includes("/repos/api"))).toBe(true);
    // Caller-supplied constraints survive.
    expect(webConstraints).toContain("Keep the existing layout");
    // The pull-request instruction names the change so the PRs reference each other.
    expect(apiConstraints.some((line) => line.includes("pull request") && line.includes(String(linkGroupId)))).toBe(
      true,
    );
  });

  test("refuses two linked tasks in one repository, which would queue instead of running", async () => {
    const { toolkit, commands } = harness();
    const entry = {
      repositoryId: "/repos/api",
      objective: "Do a thing",
      acceptanceCriteria: ["Verified"],
      constraints: [],
      codingProfileId: null,
    };

    await expect(
      toolkit.execute("submit_linked_tasks", { summary: "Two in one repo", tasks: [entry, { ...entry }] }),
    ).rejects.toThrow("different repository or worktree");
    expect(commands).toHaveLength(0);
  });

  test("a linked change needs at least two repositories", async () => {
    const { toolkit } = harness();
    await expect(
      toolkit.execute("submit_linked_tasks", {
        summary: "Only one",
        tasks: [
          {
            repositoryId: "/repos/api",
            objective: "Do a thing",
            acceptanceCriteria: ["Verified"],
            constraints: [],
            codingProfileId: null,
          },
        ],
      }),
    ).rejects.toThrow("at least two tasks");
  });

  test("reports the whole change, completing only when every repository is done", async () => {
    const group = "change-1";
    let webState: TaskRecord["state"] = "running";
    const { toolkit } = harness(() => ({
      ...emptySnapshot,
      tasks: [makeTask("task-1", "/repos/api", group, "completed"), makeTask("task-2", "/repos/web", group, webState)],
    }));

    let report = asRecord(await toolkit.execute("get_link_group", { linkGroupId: group }));
    expect(report["complete"]).toBe(false);
    expect((report["tasks"] as unknown[]).length).toBe(2);

    webState = "awaiting_user";
    report = asRecord(await toolkit.execute("get_link_group", { linkGroupId: group }));
    expect(report["blocked"]).toEqual(["task-2"]);
    expect(report["complete"]).toBe(false);

    webState = "completed";
    report = asRecord(await toolkit.execute("get_link_group", { linkGroupId: group }));
    expect(report["complete"]).toBe(true);
    expect(report["blocked"]).toEqual([]);
  });

  test("an unknown change id is reported rather than guessed at", async () => {
    const { toolkit } = harness();
    const report = asRecord(await toolkit.execute("get_link_group", { linkGroupId: "nope" }));
    expect(report["status"]).toBe("not_found");
  });
});
