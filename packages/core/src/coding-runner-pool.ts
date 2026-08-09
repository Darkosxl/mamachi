import type { DomainEvent } from "@mamachi/protocol";
import { CodingRunner, type CodingRunnerOptions } from "./coding-runner.ts";
import { defaultRuntimeSettings, type RuntimeSettings } from "./model-router.ts";
import type { EditorDocumentState } from "./workspace-guard.ts";

/// Runs one coding agent per repository.
///
/// `CodingRunner` — and the backend runners underneath it — are deliberately
/// single-task: each owns one child process, one session and one `#taskId`.
/// Rather than making them re-entrant, this pool gives every repository its own
/// `CodingRunner` and routes by task, which mirrors the controller's one-lane-
/// per-repository rule. Two agents therefore never share a runner, a child
/// process, or a working tree.
///
/// The surface matches `CodingRunner` so the daemon wires it in unchanged.
export class CodingRunnerPool {
  readonly #options: CodingRunnerOptions;
  readonly #runners = new Map<string, CodingRunner>();
  #runtimeSettings: RuntimeSettings;

  constructor(options: CodingRunnerOptions) {
    this.#options = options;
    this.#runtimeSettings = options.runtimeSettings ?? defaultRuntimeSettings;
  }

  /// Repositories that currently have an agent instantiated.
  get repositories(): string[] {
    return [...this.#runners.keys()];
  }

  configure(settings: RuntimeSettings): void {
    this.#runtimeSettings = settings;
    for (const runner of this.#runners.values()) runner.configure(settings);
  }

  updateEditorState(state: EditorDocumentState): void {
    // Editor state is repository-scoped; only that repository's agent needs it.
    this.#runners.get(state.workspace)?.updateEditorState(state);
  }

  async askCoder(taskId: string, question: string): Promise<boolean> {
    return (await this.#runnerForTask(taskId)?.askCoder(taskId, question)) ?? false;
  }

  async steer(taskId: string, clarification: string): Promise<boolean> {
    return (await this.#runnerForTask(taskId)?.steer(taskId, clarification)) ?? false;
  }

  async followUp(taskId: string, addition: string): Promise<boolean> {
    return (await this.#runnerForTask(taskId)?.followUp(taskId, addition)) ?? false;
  }

  handleEvents(events: readonly DomainEvent[]): void {
    for (const event of events) {
      if (!event.taskId) continue;
      // `task.started` is the first event a lane's agent ever sees, so it is
      // also where that lane's runner gets created.
      const runner =
        event.type === "task.started" || event.type === "task.resumed"
          ? this.#ensureRunnerForTask(event.taskId)
          : this.#runnerForTask(event.taskId);
      runner?.handleEvents([event]);
    }
  }

  async dispose(): Promise<void> {
    const runners = [...this.#runners.values()];
    this.#runners.clear();
    await Promise.all(runners.map((runner) => runner.dispose()));
  }

  #repositoryOf(taskId: string): string | null {
    return this.#options.getTask(taskId)?.repositoryId ?? null;
  }

  #runnerForTask(taskId: string): CodingRunner | null {
    const repositoryId = this.#repositoryOf(taskId);
    return repositoryId ? this.#runners.get(repositoryId) ?? null : null;
  }

  #ensureRunnerForTask(taskId: string): CodingRunner | null {
    const repositoryId = this.#repositoryOf(taskId);
    if (!repositoryId) return null;
    const existing = this.#runners.get(repositoryId);
    if (existing) return existing;
    const runner = new CodingRunner({ ...this.#options, runtimeSettings: this.#runtimeSettings });
    this.#runners.set(repositoryId, runner);
    return runner;
  }
}
