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
import { WorkspaceGuard } from "./workspace-guard.ts";

interface CodingBackendRunner {
  configure(settings: RuntimeSettings): void;
  updateEditorState(state: EditorDocumentState): void;
  askCoder(taskId: string, question: string): Promise<boolean>;
  steer(taskId: string, clarification: string): Promise<boolean>;
  followUp(taskId: string, addition: string): Promise<boolean>;
  handleEvents(events: readonly DomainEvent[]): void;
  dispose(): Promise<void>;
}

interface ActiveSession {
  taskId: string;
  backend: CodingBackend;
  runner: CodingBackendRunner;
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

/// Fans out controller events to one coding-backend session per active task so
/// distinct repositories can mutate in parallel.
export class CodingRunner {
  readonly #options: CodingRunnerOptions;
  #runtimeSettings: RuntimeSettings;
  readonly #sessions = new Map<string, ActiveSession>();
  readonly #editorStates: EditorDocumentState[] = [];

  constructor(options: CodingRunnerOptions) {
    this.#options = options;
    this.#runtimeSettings = options.runtimeSettings ?? defaultRuntimeSettings;
  }

  configure(settings: RuntimeSettings): void {
    this.#runtimeSettings = settings;
    for (const session of this.#sessions.values()) session.runner.configure(settings);
  }

  updateEditorState(state: EditorDocumentState): void {
    const index = this.#editorStates.findIndex((entry) => entry.path === state.path);
    if (index === -1) this.#editorStates.push(state);
    else this.#editorStates[index] = state;
    for (const session of this.#sessions.values()) session.runner.updateEditorState(state);
  }

  async askCoder(taskId: string, question: string): Promise<boolean> {
    const session = this.#sessions.get(taskId);
    return session ? session.runner.askCoder(taskId, question) : false;
  }

  async steer(taskId: string, clarification: string): Promise<boolean> {
    const session = this.#sessions.get(taskId);
    return session ? session.runner.steer(taskId, clarification) : false;
  }

  async followUp(taskId: string, addition: string): Promise<boolean> {
    const session = this.#sessions.get(taskId);
    return session ? session.runner.followUp(taskId, addition) : false;
  }

  handleEvents(events: readonly DomainEvent[]): void {
    for (const event of events) {
      if ((event.type === "task.started" || event.type === "task.resumed") && event.taskId) {
        const task = this.#options.getTask(event.taskId);
        const backend = task?.codingSession?.backend ?? this.#runtimeSettings.codingBackend;
        let session = this.#sessions.get(event.taskId);
        if (!session || session.backend !== backend) {
          if (session) void session.runner.dispose();
          session = {
            taskId: event.taskId,
            backend,
            runner: this.#createRunner(backend),
          };
          this.#sessions.set(event.taskId, session);
          for (const state of this.#editorStates) session.runner.updateEditorState(state);
        }
        session.runner.handleEvents([event]);
        continue;
      }

      if (!event.taskId) continue;
      const session = this.#sessions.get(event.taskId);
      if (!session) continue;
      session.runner.handleEvents([event]);
      if (
        event.type === "task.completed" ||
        event.type === "task.failed" ||
        event.type === "task.cancelled"
      ) {
        void session.runner.dispose();
        this.#sessions.delete(event.taskId);
      }
    }
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.#sessions.values()].map((session) => session.runner.dispose()));
    this.#sessions.clear();
  }

  #createRunner(backend: CodingBackend): CodingBackendRunner {
    const options = this.#options;
    const sharedExternal: Omit<
      ExternalCliRunnerOptions,
      "backend" | "executable" | "workspaceGuard"
    > = {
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
        ...(options.authStorage ? { authStorage: options.authStorage } : {}),
        ...(options.createSession ? { createSession: options.createSession } : {}),
        ...(options.openSession ? { openSession: options.openSession } : {}),
        runtimeSettings: this.#runtimeSettings,
        workspaceGuard: new WorkspaceGuard(),
      });
    }
    return new ExternalCliRunner({
      ...sharedExternal,
      backend,
      ...(backend === "codex" && options.codexExecutable
        ? { executable: options.codexExecutable }
        : {}),
      ...(backend === "claude" && options.claudeExecutable
        ? { executable: options.claudeExecutable }
        : {}),
      workspaceGuard: new WorkspaceGuard(),
    });
  }
}
