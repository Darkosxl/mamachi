import type { DomainEvent } from "@mamachi/protocol";
import type { CapturedContext } from "./artifact-store.ts";
import { RealtimeBridge } from "./realtime-bridge.ts";
import type {
  PlaybackCursor,
  VoiceBridge,
  VoiceConnectKeys,
  VoiceHostCallbacks,
  VoiceResponseMode,
} from "./voice-bridge.ts";
import type { VoiceBrief } from "./voice-brief-store.ts";

/// Lightweight Grok speech-to-speech bridge. xAI's Realtime endpoint is
/// OpenAI-compatible, so transport, tools, barge-in, and briefs reuse
/// `RealtimeBridge` with Grok defaults and an xAI API key.
export interface GrokBridgeOptions extends VoiceHostCallbacks {
  apiKey?: string;
  model?: string;
  voice?: string;
  endpoint?: string;
  initialBriefs?: readonly VoiceBrief[];
  onBriefQueued?: (brief: VoiceBrief) => void;
  onBriefDelivered?: (taskIds: readonly string[]) => void;
  emitAudio: (pcm: Uint8Array, playback: { itemId: string; contentIndex: number }) => void;
  initiallyEngaged?: boolean;
  reconnectDelaysMs?: readonly number[];
  responseTimeoutMs?: number;
  cancellationTimeoutMs?: number;
}

export const defaultGrokVoiceModel = "grok-voice-latest";
export const defaultGrokVoice = "eve";
export const defaultGrokEndpoint = "wss://api.x.ai/v1/realtime";

export class GrokBridge implements VoiceBridge {
  readonly #inner: RealtimeBridge;

  constructor(options: GrokBridgeOptions) {
    this.#inner = new RealtimeBridge({
      ...options,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      model: options.model ?? defaultGrokVoiceModel,
      voice: options.voice ?? defaultGrokVoice,
      endpoint: options.endpoint ?? defaultGrokEndpoint,
    });
  }

  async connect(keys: VoiceConnectKeys = {}): Promise<void> {
    const xaiApiKey = keys.xaiApiKey ?? keys.openaiApiKey;
    await this.#inner.connect(xaiApiKey ? { openaiApiKey: xaiApiKey } : {});
  }

  disconnect(): Promise<void> {
    return this.#inner.disconnect();
  }

  appendAudio(pcm: Uint8Array): void {
    this.#inner.appendAudio(pcm);
  }

  setEngaged(engaged: boolean, playback?: PlaybackCursor | null): void {
    this.#inner.setEngaged(engaged, playback);
  }

  interrupt(playback?: PlaybackCursor | null): void {
    this.#inner.interrupt(playback);
  }

  setResponseMode(mode: VoiceResponseMode): void {
    this.#inner.setResponseMode(mode);
  }

  sendText(text: string): void {
    this.#inner.sendText(text);
  }

  captureContext(context: CapturedContext): void {
    this.#inner.captureContext(context);
  }

  discardContext(id: string): void {
    this.#inner.discardContext(id);
  }

  handleTaskEvents(events: readonly DomainEvent[]): void {
    this.#inner.handleTaskEvents(events);
  }

  noteHarnessEvent(type: string, payload: unknown): void {
    this.#inner.noteHarnessEvent(type, payload);
  }

  refreshComputerControlConfiguration(): void {
    this.#inner.refreshComputerControlConfiguration();
  }
}
