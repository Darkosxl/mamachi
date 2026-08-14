import type { ActionResult, DomainEvent } from "@mamachi/protocol";
import {
  ExternalCliRunner,
  type ExternalCliRunnerOptions,
} from "./external-cli-runner.ts";
import {
  defaultRuntimeSettings,
  type CodingBackend,
  type RuntimeSettings,
} from "./model-router.ts";
import { OmpRunner, type OmpRunnerOptions } from "./omp-runner.ts";
import type { EditorDocumentState } from "./workspace-guard.ts";

interface CodingBackendRunner {
  configure(settings: RuntimeSettings): void;
  updateEditorState(state: EditorDocumentState): void;
  askCoder(taskId: string, question: string): Promise<boolean>;
  steer(taskId: string, clarification: string): Promise<boolean>;
  followUp(taskId: string, addition: string): Promise<boolean>;
  handleEvents(events: readonly DomainEvent[]): void;
  dispose(): Promise<void>;
}

export interface CodingRunnerOptions
  extends Omit<OmpRunnerOptions, "onSessionBound" | "runtimeSettings" | "workspaceGuard"> {
  onSessionBound?: (
    taskId: string,
    runId: string,
    backend: CodingBackend,
    sessionId: string,
    sessionFile: string | null,
  ) => Promise<ActionResult>;
  runtimeSettings?: RuntimeSettings;
  codexExecutable?: string;
  claudeExecutable?: string;
}

const terminalEventTypes = new Set(["task.completed", "task.failed", "task.cancelled"]);

/// One coding agent: a backend runner dedicated to a single task, holding that
/// task's process, coding session, and `WorkspaceGuard`.
interface CodingLane {
  backend: CodingBackend;
  runner: CodingBackendRunner;
}

/// Owns one agent lane per active task. Runners hold single-task state
/// (process, session, workspace fingerprint), so concurrency comes from
/// instantiating one per task rather than from sharing a backend singleton.
/// The controller guarantees at most one active task per repository, which is
/// what keeps two lanes from ever fingerprinting the same working tree.
export class CodingRunner {
  readonly #options: CodingRunnerOptions;
  readonly #lanes = new Map<string, CodingLane>();
  #runtimeSettings: RuntimeSettings;
  readonly #editorStates = new Map<string, EditorDocumentState>();

  constructor(options: CodingRunnerOptions) {
    this.#options = options;
    this.#runtimeSettings = options.runtimeSettings ?? defaultRuntimeSettings;
  }

  configure(settings: RuntimeSettings): void {
    this.#runtimeSettings = settings;
    for (const lane of this.#lanes.values()) lane.runner.configure(settings);
  }

  updateEditorState(state: EditorDocumentState): void {
    // Retained per open document so a lane opened later still learns about the
    // dirty buffers it must not overwrite. Each guard keeps only the documents
    // inside its own repository.
    if (state.open) this.#editorStates.set(state.path, state);
    else this.#editorStates.delete(state.path);
    for (const lane of this.#lanes.values()) lane.runner.updateEditorState(state);
  }

  async askCoder(taskId: string, question: string): Promise<boolean> {
    const lane = this.#lanes.get(taskId);
    return lane ? lane.runner.askCoder(taskId, question) : false;
  }

  async steer(taskId: string, clarification: string): Promise<boolean> {
    const lane = this.#lanes.get(taskId);
    return lane ? lane.runner.steer(taskId, clarification) : false;
  }

  async followUp(taskId: string, addition: string): Promise<boolean> {
    const lane = this.#lanes.get(taskId);
    return lane ? lane.runner.followUp(taskId, addition) : false;
  }

  handleEvents(events: readonly DomainEvent[]): void {
    for (const event of events) {
      const taskId = event.taskId;
      if (!taskId) continue;
      const lane = event.type === "task.started" || event.type === "task.resumed"
        ? this.#openLane(taskId)
        : this.#lanes.get(taskId);
      if (!lane) continue;
      lane.runner.handleEvents([event]);
      if (terminalEventTypes.has(event.type)) {
        this.#lanes.delete(taskId);
        void lane.runner.dispose();
      }
    }
  }

  /// Live agent count, exposed for diagnostics and tests.
  get activeLaneCount(): number {
    return this.#lanes.size;
  }

  async dispose(): Promise<void> {
    const lanes = [...this.#lanes.values()];
    this.#lanes.clear();
    await Promise.all(lanes.map((lane) => lane.runner.dispose()));
  }

  /// A task keeps one lane from `task.started` until it reaches a terminal
  /// state, so a pause/resume cycle preserves the agent's coding session.
  #openLane(taskId: string): CodingLane {
    const existing = this.#lanes.get(taskId);
    if (existing) return existing;
    const task = this.#options.getTask(taskId);
    const backend = task?.codingSession?.backend ?? this.#runtimeSettings.codingBackend;
    const lane: CodingLane = { backend, runner: this.#createRunner(backend) };
    for (const state of this.#editorStates.values()) lane.runner.updateEditorState(state);
    this.#lanes.set(taskId, lane);
    return lane;
  }

  #createRunner(backend: CodingBackend): CodingBackendRunner {
    const options = this.#options;
    const shared = {
      getTask: options.getTask,
      ...(options.getArtifacts ? { getArtifacts: options.getArtifacts } : {}),
      emit: options.emit,
      onSafePause: options.onSafePause,
      onAuthorizeTool: options.onAuthorizeTool,
      onWorkspaceConflict: options.onWorkspaceConflict,
      onRecordEvidence: options.onRecordEvidence,
      onComplete: options.onComplete,
      onFail: options.onFail,
      onNeedInput: options.onNeedInput,
      ...(options.onSessionBound ? { onSessionBound: options.onSessionBound } : {}),
      runtimeSettings: this.#runtimeSettings,
    };
    if (backend === "omp") {
      return new OmpRunner({
        ...shared,
        ...(options.authStorage ? { authStorage: options.authStorage } : {}),
        ...(options.createSession ? { createSession: options.createSession } : {}),
        ...(options.openSession ? { openSession: options.openSession } : {}),
      });
    }
    const executable = backend === "codex" ? options.codexExecutable : options.claudeExecutable;
    return new ExternalCliRunner({
      ...(shared as Omit<ExternalCliRunnerOptions, "backend" | "executable" | "workspaceGuard">),
      backend,
      ...(executable ? { executable } : {}),
    });
  }
}
