import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { RealtimeBridge } from "../src/realtime-bridge.ts";
import {
  defaultGrokModel,
  defaultGrokVoice,
  grokRealtimeEndpoint,
  voiceEngines,
} from "../src/voice-bridge.ts";
import type { ControllerSnapshot } from "../src/domain.ts";

const emptySnapshot: ControllerSnapshot = {
  seq: 0,
  activeTaskId: null,
  lanes: [],
  queue: [],
  tasks: [],
  runs: [],
  confirmations: [],
};

test("grok is a selectable voice engine with xAI defaults", () => {
  expect(voiceEngines).toContain("grok");
  expect(grokRealtimeEndpoint).toBe("wss://api.x.ai/v1/realtime");
  expect(defaultGrokModel).toBe("grok-voice-latest");
  expect(defaultGrokVoice).toBe("ara");
});

test("the grok engine authenticates with the xAI key and normalizes cumulative transcripts", async () => {
  interface MockClientData {
    authenticated: boolean;
  }
  // Held in one record so TypeScript does not narrow these to `null` across the
  // websocket callbacks that assign them.
  const observed: {
    client: ServerWebSocket<MockClientData> | null;
    authorization: string | null;
    model: string | null;
  } = { client: null, authorization: null, model: null };
  const sessionUpdated = Promise.withResolvers<Record<string, unknown>>();

  const server = Bun.serve<MockClientData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bunServer) {
      observed.authorization = request.headers.get("authorization");
      observed.model = new URL(request.url).searchParams.get("model");
      const upgraded = bunServer.upgrade(request, { data: { authenticated: true } });
      return upgraded ? undefined : new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      open(socket) {
        observed.client = socket;
      },
      message(socket, message) {
        if (typeof message !== "string") return;
        const event = JSON.parse(message) as Record<string, unknown>;
        if (event["type"] === "session.update") {
          sessionUpdated.resolve(event);
          socket.send(JSON.stringify({ type: "session.updated", session: { id: "grok_session" } }));
        }
      },
    },
  });

  const transcriptDeltas: string[] = [];
  const bridge = new RealtimeBridge({
    endpoint: `ws://127.0.0.1:${server.port}/v1/realtime`,
    model: defaultGrokModel,
    voice: defaultGrokVoice,
    providerLabel: "Grok Voice Agent",
    cumulativeInputTranscripts: true,
    getWorkspace: () => "/tmp/mamachi-grok",
    getSnapshot: () => emptySnapshot,
    executeCommand: async () => ({ status: "rejected", code: "unused", explanation: "unused" }),
    emit: (type, payload) => {
      if (type === "voice.transcript.user_delta") {
        transcriptDeltas.push((payload as { text: string }).text);
      }
    },
    emitAudio: () => {},
    initiallyEngaged: true,
  });

  try {
    // An OpenAI key must not satisfy the Grok engine.
    await expect(bridge.connect({ openaiApiKey: "openai-key" })).rejects.toThrow(
      "Grok Voice Agent requires an API key",
    );

    await bridge.connect({ xaiApiKey: "test-xai-key" });
    const session = await sessionUpdated.promise;

    expect(observed.authorization).toBe("Bearer test-xai-key");
    expect(observed.model).toBe(defaultGrokModel);
    // xAI supports audio/pcm at 24 kHz, which is what the bridge already negotiates.
    const audio = (session["session"] as Record<string, any>)["audio"];
    expect(audio["output"]["voice"]).toBe(defaultGrokVoice);
    expect(audio["output"]["format"]).toEqual({ type: "audio/pcm", rate: 24_000 });

    // xAI sends cumulative transcripts on `.updated`; the bridge must forward
    // only the newly added tail so the UI does not repeat text.
    for (const transcript of ["Add", "Add a retry", "Add a retry to the client"]) {
      observed.client?.send(
        JSON.stringify({
          type: "conversation.item.input_audio_transcription.updated",
          transcript,
        }),
      );
    }
    await Bun.sleep(60);
    expect(transcriptDeltas).toEqual(["Add", " a retry", " to the client"]);
    expect(transcriptDeltas.join("")).toBe("Add a retry to the client");
  } finally {
    await bridge.disconnect();
    server.stop(true);
  }
});
