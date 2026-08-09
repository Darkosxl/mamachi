import type { DomainEvent } from "@mamachi/protocol";
import { CodingRunner, type CodingRunnerOptions } from "./coding-runner.ts";
import { isReadOnlyTask } from "./domain.ts";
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
/// A read-only lookup runs *beside* its repository's mutating agent, so it cannot
/// share that repository's runner — it is keyed by task instead, and its runner is
/// disposed when the task ends so these do not accumulate.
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

  /// Pool keys with an agent instantiated: repository paths for mutating lanes,
  /// `read-only:<taskId>` for concurrent lookups.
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
      if (
        event.type === "task.completed" ||
        event.type === "task.failed" ||
        event.type === "task.cancelled"
      ) {
        this.#retireReadOnlyRunner(event.taskId);
      }
    }
  }

  async dispose(): Promise<void> {
    const runners = [...this.#runners.values()];
    this.#runners.clear();
    await Promise.all(runners.map((runner) => runner.dispose()));
  }

  /// Pool key: a mutating task shares its repository's runner; a read-only task
  /// gets its own, because it runs concurrently with that repository's agent.
  #keyForTask(taskId: string): string | null {
    const task = this.#options.getTask(taskId);
    if (!task) return null;
    return isReadOnlyTask(task) ? `read-only:${task.id}` : task.repositoryId;
  }

  #runnerForTask(taskId: string): CodingRunner | null {
    const key = this.#keyForTask(taskId);
    return key ? this.#runners.get(key) ?? null : null;
  }

  #ensureRunnerForTask(taskId: string): CodingRunner | null {
    const key = this.#keyForTask(taskId);
    if (!key) return null;
    const existing = this.#runners.get(key);
    if (existing) return existing;
    const runner = new CodingRunner({ ...this.#options, runtimeSettings: this.#runtimeSettings });
    this.#runners.set(key, runner);
    return runner;
  }

  /// Retires a finished read-only task's runner. Repository runners are kept
  /// because the next task in that lane reuses them, but per-task runners would
  /// otherwise accumulate one per lookup.
  #retireReadOnlyRunner(taskId: string): void {
    const key = `read-only:${taskId}`;
    const runner = this.#runners.get(key);
    if (!runner) return;
    this.#runners.delete(key);
    void runner.dispose();
  }
}
