import { afterEach, describe, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import type { ActionResult } from "@mamachi/protocol";
import { GrokBridge, defaultGrokVoice, defaultGrokVoiceModel } from "../src/grok-bridge.ts";
import type { ControllerSnapshot } from "../src/domain.ts";

interface MockClientData {
  authenticated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const expectedToolNames = [
  "wait_for_user",
  "get_workspace",
  "list_coding_profiles",
  "capture_editor_context",
  "submit_task",
  "get_task_status",
  "get_task_artifact",
  "answer_task_question",
  "ask_coder",
  "propose_task_change",
  "control_task",
  "spin_worktree",
  "remove_worktree",
  "manage_queue",
  "resolve_confirmation",
  "remember_fact",
  "forget_fact",
  "inspect_workspace",
  "research_web",
  "set_overlay",
  "look_at_screen",
  "capture_screen_context",
  "control_computer",
  "resolve_computer_control",
  "open_pull_request",
  "mute_mamachi",
] as const;

describe("GrokBridge", () => {
  let server: Server<MockClientData> | undefined;

  afterEach(() => {
    server?.stop(true);
    server = undefined;
  });

  test("connects to the xAI realtime endpoint with an xAI key and full toolkit", async () => {
    const incoming: Record<string, unknown>[] = [];
    let sawAuthorization = false;
    const sessionReady = Promise.withResolvers<void>();

    server = Bun.serve<MockClientData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, bunServer) {
        sawAuthorization = request.headers.get("authorization") === "Bearer test-xai-key";
        const url = new URL(request.url);
        expect(url.searchParams.get("model")).toBe(defaultGrokVoiceModel);
        const upgraded = bunServer.upgrade(request, { data: { authenticated: sawAuthorization } });
        return upgraded ? undefined : new Response("upgrade failed", { status: 400 });
      },
      websocket: {
        open(_socket: ServerWebSocket<MockClientData>) {},
        message(socket, message) {
          if (typeof message !== "string") return;
          const event = JSON.parse(message) as Record<string, unknown>;
          incoming.push(event);
          if (event["type"] === "session.update") {
            socket.send(JSON.stringify({ type: "session.updated", session: { id: "grok_session" } }));
            sessionReady.resolve();
          }
        },
      },
    });

    const snapshot: ControllerSnapshot = {
      seq: 0,
      activeTaskId: null,
      activeTaskIds: [],
      scoutTaskIds: [],
      queue: [],
      tasks: [],
      runs: [],
      confirmations: [],
    };
    const bridge = new GrokBridge({
      endpoint: `ws://127.0.0.1:${server.port}/realtime`,
      getWorkspace: () => "/tmp/mamachi-workspace",
      getSnapshot: () => snapshot,
      executeCommand: async (): Promise<ActionResult> => ({
        status: "accepted",
        eventId: Bun.randomUUIDv7(),
        taskId: Bun.randomUUIDv7(),
      }),
      emit: () => {},
      emitAudio: () => {},
    });

    await bridge.connect({ xaiApiKey: "test-xai-key" });
    await sessionReady.promise;

    expect(sawAuthorization).toBe(true);
    const update = incoming.find((event) => event["type"] === "session.update");
    expect(update).toBeDefined();
    const session = update?.["session"];
    if (!isRecord(session)) throw new Error("session.update did not include a session object");
    expect(session["audio"]).toMatchObject({
      output: { voice: defaultGrokVoice },
    });
    const tools = session["tools"];
    const toolList = Array.isArray(tools) ? tools.filter(isRecord) : [];
    expect(toolList.map((tool) => tool["name"])).toEqual([...expectedToolNames]);

    await bridge.disconnect();
  });
});
