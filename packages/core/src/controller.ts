import {
  parseCommand,
  type ActionResult,
  type Command,
  type EventPayload,
  type EventActor,
  type EventType,
  type NewDomainEvent,
  type TaskSpec,
} from "@mamachi/protocol";
import {
  applyEvent,
  isActiveTask,
  replayEvents,
  snapshotState,
  type ControllerSnapshot,
  type ControllerState,
  type TaskRecord,
} from "./domain.ts";
import { EventStore, type CommandDecision } from "./event-store.ts";
import { assessToolCall, type ToolPolicyAssessment } from "./policy.ts";
import type {
  CompletionEvidenceValidation,
  EvidenceArtifact,
} from "./artifact-store.ts";
import {
  createGithubPullRequest,
  pullRequestEffectFingerprint,
  taskAllowsOpenPullRequestFromSpec,
  withLinkedPullRequestCrossRefs,
  type OpenPullRequestExecutor,
  type OpenPullRequestInput,
} from "./pull-request.ts";
import {
  isScoutSpec,
  maxConcurrentAgents,
  normalizeTaskSpec,
  toolLooksMutating,
} from "./task-lanes.ts";

export type ToolPolicyAssessor = (toolName: string, input: unknown, repository: string) => ToolPolicyAssessment;
export type CompletionEvidenceValidator = (
  taskId: string,
  runId: string,
  evidenceIds: readonly string[],
) => CompletionEvidenceValidation;

export interface ControllerOptions {
  createId?: () => string;
  now?: () => string;
  assessTool?: ToolPolicyAssessor;
  validateEvidence?: CompletionEvidenceValidator;
  openPullRequest?: OpenPullRequestExecutor;
}

export class TaskController {
  readonly #store: EventStore;
  readonly #createId: () => string;
  readonly #now: () => string;
  readonly #assessTool: ToolPolicyAssessor;
  readonly #validateEvidence: CompletionEvidenceValidator;
  readonly #openPullRequest: OpenPullRequestExecutor;
  readonly #pendingPullRequests = new Map<string, OpenPullRequestInput>();
  #state: ControllerState;

  constructor(store: EventStore, options: ControllerOptions = {}) {
    this.#store = store;
    this.#createId = options.createId ?? (() => Bun.randomUUIDv7());
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#assessTool = options.assessTool ?? assessToolCall;
    this.#validateEvidence =
      options.validateEvidence ??
      (() => ({
        valid: false,
        implementationComplete: false,
        verificationComplete: false,
        explanation: "No persisted evidence validator is configured",
      }));
    this.#openPullRequest = options.openPullRequest ?? createGithubPullRequest;
    this.#state = replayEvents(store.readAfter());
  }

  handle(input: unknown): ActionResult {
    const command = parseCommand(input);
    const execution = this.#store.executeCommand(
      {
        id: command.id,
        type: command.type,
        actor: command.actor,
        expectedRevision: command.expectedRevision,
        payload: command.payload,
        createdAt: this.#now(),
      },
      () => this.#decide(command),
    );

    for (const event of execution.events) applyEvent(this.#state, event);
    return execution.result;
  }

  pauseAtSafeBoundary(signalId: string, taskId: string, reason = "safe tool boundary reached"): ActionResult {
    const execution = this.#store.executeCommand(
      {
        id: signalId,
        type: "internal.safeBoundaryReached",
        actor: "coder",
        expectedRevision: null,
        payload: { taskId, reason },
        createdAt: this.#now(),
      },
      () => {
        const task = this.#state.tasks.get(taskId);
        if (!task) return this.#reject("task_not_found", `Task ${taskId} does not exist`);
        if (task.state !== "pause_requested" || !task.activeRunId) {
          return this.#reject("invalid_state", `Task ${taskId} is not waiting for a safe pause boundary`);
        }
        const event = this.#event(
          "task.paused",
          { runId: task.activeRunId, reason },
          signalId,
          task,
          task.activeRunId,
        );
        return this.#accept([event], task.id);
      },
    );

    for (const event of execution.events) applyEvent(this.#state, event);
    return execution.result;
  }

  awaitUserInput(questionId: string, taskId: string, question: string): ActionResult {
    const execution = this.#store.executeCommand(
      {
        id: questionId,
        type: "internal.task.questionAsked",
        actor: "coder",
        expectedRevision: null,
        payload: { taskId, questionId, question },
        createdAt: this.#now(),
      },
      () => {
        const task = this.#state.tasks.get(taskId);
        if (!task) return this.#reject("task_not_found", `Task ${taskId} does not exist`);
        if (!isActiveTask(this.#state, task) || task.state !== "running" || !task.activeRunId) {
          return this.#reject("invalid_state", `Task ${taskId} is not running`);
        }
        const duplicateOpenQuestion = [...this.#state.questions.values()].some(
          (candidate) => candidate.taskId === task.id && candidate.state === "open",
        );
        if (duplicateOpenQuestion) {
          return this.#reject("question_pending", `Task ${taskId} already has an open question`);
        }
        const event = this.#event(
          "task.questionAsked",
          {
            questionId,
            runId: task.activeRunId,
            revision: task.revision,
            question,
          },
          questionId,
          task,
          task.activeRunId,
          "coder",
        );
        return this.#accept([event], task.id);
      },
    );
    for (const event of execution.events) applyEvent(this.#state, event);
    return execution.result;
  }

  recordCoderSession(
    signalId: string,
    taskId: string,
    runId: string,
    backend: "omp" | "codex" | "claude",
    sessionId: string,
    sessionFile: string | null,
  ): ActionResult {
    const execution = this.#store.executeCommand(
      {
        id: signalId,
        type: "internal.coder.sessionBound",
        actor: "coder",
        expectedRevision: null,
        payload: { taskId, runId, backend, sessionId, sessionFile },
        createdAt: this.#now(),
      },
      () => {
        const task = this.#state.tasks.get(taskId);
        if (!task) return this.#reject("task_not_found", `Task ${taskId} does not exist`);
        if (!isActiveTask(this.#state, task) || task.activeRunId !== runId) {
          return this.#reject("stale_run", `Run ${runId} is not active for task ${taskId}`);
        }
        const event = this.#event(
          "coder.sessionBound",
          { backend, sessionId, sessionFile, runId },
          signalId,
          task,
          runId,
          "coder",
        );
        return this.#accept([event], task.id);
      },
    );
    for (const event of execution.events) applyEvent(this.#state, event);
    return execution.result;
  }

  authorizeToolCall(signalId: string, taskId: string, toolName: string, input: unknown): ActionResult {
    const task = this.#state.tasks.get(taskId);
    if (!task) return { status: "rejected", code: "task_not_found", explanation: `Task ${taskId} does not exist` };
    const assessment = this.#assessTool(toolName, input, task.repositoryId);
    const policyEventPayload = {
      category: assessment.category,
      summary: assessment.summary,
      effectFingerprint: assessment.effectFingerprint,
      toolName: assessment.toolName,
    };
    const execution = this.#store.executeCommand(
      {
        id: signalId,
        type: "internal.policy.authorizeTool",
        actor: "coder",
        expectedRevision: task.revision,
        payload: assessment,
        createdAt: this.#now(),
      },
      () => {
        const current = this.#state.tasks.get(taskId);
        if (!current) return this.#reject("task_not_found", `Task ${taskId} does not exist`);
        if (!isActiveTask(this.#state, current) || current.state !== "running" || !current.activeRunId) {
          return this.#reject("invalid_state", `Task ${taskId} is not running`);
        }

        if (isScoutSpec(current.spec) && toolLooksMutating(toolName, input)) {
          const summary = "Scout lanes are read-only; mutating tools are denied";
          const denied = this.#event(
            "policy.decisionRecorded",
            {
              category: "unsupported",
              summary,
              effectFingerprint: assessment.effectFingerprint,
              toolName: assessment.toolName,
              decision: "rejected",
            },
            signalId,
            current,
            current.activeRunId,
            "policy",
          );
          return {
            result: { status: "rejected", code: "scout_read_only", explanation: summary },
            events: [denied],
          };
        }

        const approved = [...this.#state.confirmations.values()].find(
          (confirmation) =>
            confirmation.taskId === taskId &&
            confirmation.taskRevision === current.revision &&
            confirmation.effectFingerprint === assessment.effectFingerprint &&
            confirmation.state === "approved",
        );
        if (approved) {
          const policyEvent = this.#event(
            "policy.decisionRecorded",
            { ...policyEventPayload, decision: "automatic" },
            signalId,
            current,
            current.activeRunId,
            "policy",
          );
          const consumed = this.#event(
            "approval.consumed",
            {
              confirmationId: approved.id,
              revision: current.revision,
              effectFingerprint: assessment.effectFingerprint,
            },
            signalId,
            current,
            current.activeRunId,
            "policy",
          );
          return this.#accept([policyEvent, consumed], taskId);
        }

        if (assessment.tier === "automatic") {
          const event = this.#event(
            "policy.decisionRecorded",
            { ...policyEventPayload, decision: "automatic" },
            signalId,
            current,
            current.activeRunId,
            "policy",
          );
          return this.#accept([event], taskId);
        }
        if (assessment.tier === "reject") {
          const event = this.#event(
            "policy.decisionRecorded",
            { ...policyEventPayload, decision: "rejected" },
            signalId,
            current,
            current.activeRunId,
            "policy",
          );
          return {
            result: { status: "rejected", code: "policy_violation", explanation: assessment.summary },
            events: [event],
          };
        }

        const pending = [...this.#state.confirmations.values()].find(
          (confirmation) =>
            confirmation.taskId === taskId &&
            confirmation.taskRevision === current.revision &&
            confirmation.effectFingerprint === assessment.effectFingerprint &&
            confirmation.state === "pending",
        );
        if (pending) {
          return {
            result: {
              status: "confirmation_required",
              confirmationId: pending.id,
              summary: pending.summary,
            },
            events: [],
          };
        }

        const confirmationId = this.#createId();
        const policyEvent = this.#event(
          "policy.decisionRecorded",
          { ...policyEventPayload, decision: "confirmation_required" },
          signalId,
          current,
          current.activeRunId,
          "policy",
        );
        const requested = this.#event(
          "approval.requested",
          {
            confirmationId,
            revision: current.revision,
            category: assessment.category,
            summary: assessment.summary,
            effectFingerprint: assessment.effectFingerprint,
            toolName,
          },
          signalId,
          current,
          current.activeRunId,
          "policy",
        );
        const awaiting = this.#event(
          "task.awaitingUser",
          { runId: current.activeRunId, question: assessment.summary },
          signalId,
          current,
          current.activeRunId,
        );
        return {
          result: { status: "confirmation_required", confirmationId, summary: assessment.summary },
          events: [policyEvent, requested, awaiting],
        };
      },
    );
    for (const event of execution.events) applyEvent(this.#state, event);
    return execution.result;
  }

  recordArtifact(signalId: string, taskId: string, artifact: EvidenceArtifact): ActionResult {
    const execution = this.#store.executeCommand(
      {
        id: signalId,
        type: "internal.artifact.recorded",
        actor: "coder",
        expectedRevision: null,
        payload: { taskId, artifactId: artifact.id },
        createdAt: this.#now(),
      },
      () => {
        const task = this.#state.tasks.get(taskId);
        if (!task) return this.#reject("task_not_found", `Task ${taskId} does not exist`);
        if (!isActiveTask(this.#state, task) || task.activeRunId !== artifact.runId) {
          return this.#reject("stale_run", `Artifact ${artifact.id} does not belong to the active task run`);
        }
        const event = this.#event(
          "artifact.created",
          {
            artifactId: artifact.id,
            runId: artifact.runId,
            kind: artifact.kind,
            summary: artifact.summary,
            successful: artifact.successful,
          },
          signalId,
          task,
          artifact.runId,
        );
        return this.#accept([event], task.id);
      },
    );
    for (const event of execution.events) applyEvent(this.#state, event);
    return execution.result;
  }

  reportWorkspaceConflict(
    signalId: string,
    taskId: string,
    paths: string[],
    reason: string,
  ): ActionResult {
    const uniquePaths = [...new Set(paths.map((path) => path.trim()).filter(Boolean))].sort();
    if (uniquePaths.length === 0) {
      return { status: "rejected", code: "invalid_conflict", explanation: "A workspace conflict requires a path" };
    }
    const execution = this.#store.executeCommand(
      {
        id: signalId,
        type: "internal.workspace.conflict",
        actor: "coder",
        expectedRevision: null,
        payload: { taskId, paths: uniquePaths, reason },
        createdAt: this.#now(),
      },
      () => {
        const task = this.#state.tasks.get(taskId);
        if (!task) return this.#reject("task_not_found", `Task ${taskId} does not exist`);
        if (!isActiveTask(this.#state, task) || !task.activeRunId || task.state !== "running") {
          return this.#reject("stale_run", `Task ${taskId} has no running slot for a workspace conflict`);
        }
        const runId = task.activeRunId;
        const conflict = this.#event(
          "workspace.conflictDetected",
          { runId, paths: uniquePaths, reason },
          signalId,
          task,
          runId,
          "coder",
        );
        const question = `I paused before overwriting user changes in ${uniquePaths.join(", ")}. Review those changes, then resume to reconcile them.`;
        const awaiting = this.#event(
          "task.awaitingUser",
          { runId, question },
          signalId,
          task,
          runId,
        );
        return this.#accept([conflict, awaiting], task.id);
      },
    );
    for (const event of execution.events) applyEvent(this.#state, event);
    return execution.result;
  }

  completeTask(signalId: string, taskId: string, summary: string, evidenceIds: string[]): ActionResult {
    return this.#finishTask(signalId, taskId, "completed", summary, evidenceIds);
  }

  failTask(signalId: string, taskId: string, error: string): ActionResult {
    return this.#finishTask(signalId, taskId, "failed", error, []);
  }

  recoverAfterRestart(recoveryId: string): ActionResult {
    const execution = this.#store.executeCommand(
      {
        id: recoveryId,
        type: "internal.recoverAfterRestart",
        actor: "controller",
        expectedRevision: null,
        payload: {},
        createdAt: this.#now(),
      },
      () => {
        const recoverable = [
          ...this.#state.activeByRepository.values(),
          ...this.#state.scoutByRepository.values(),
        ]
          .map((taskId) => this.#requiredTask(taskId))
          .filter((task) =>
            (task.state === "running" || task.state === "pause_requested") && !!task.activeRunId
          );
        if (recoverable.length === 0) {
          return this.#reject("nothing_to_recover", "No task owns an active slot");
        }

        const events: NewDomainEvent[] = [];
        for (const task of recoverable) {
          const runId = task.activeRunId!;
          events.push(
            this.#event(
              "run.interrupted",
              { runId, reason: "daemon restarted with an unfinished run" },
              recoveryId,
              task,
              runId,
            ),
          );
          if (task.codingSession) {
            events.push(
              this.#event(
                "coder.recoveryBoundary",
                {
                  sessionId: task.codingSession.id,
                  runId,
                  reason: "Daemon recovery stopped at an unknown in-flight tool boundary; no tool call was replayed",
                  unknownToolCall: true,
                },
                recoveryId,
                task,
                runId,
                "coder",
              ),
            );
          }
          events.push(
            this.#event(
              "task.paused",
              { runId, reason: "recovery requires explicit resume" },
              recoveryId,
              task,
              runId,
            ),
          );
        }
        return this.#accept(events, recoverable[0]!.id);
      },
    );

    for (const event of execution.events) applyEvent(this.#state, event);
    return execution.result;
  }

  snapshot(): ControllerSnapshot {
    return snapshotState(this.#state);
  }

  eventsAfter(afterSeq = 0) {
    return this.#store.readAfter(afterSeq);
  }

  #decide(command: Command): CommandDecision {
    switch (command.type) {
      case "task.submit":
        return this.#submit(command);
      case "task.requestPause":
        return this.#requestPause(command);
      case "task.revise":
        return this.#revise(command);
      case "task.resume":
        return this.#resume(command);
      case "task.answerQuestion":
        return this.#answerQuestion(command);
      case "task.cancel":
        return this.#cancel(command);
      case "queue.move":
        return this.#moveQueue(command);
      case "approval.resolve":
        return this.#resolveApproval(command);
      case "task.openPullRequest":
        return this.#openPullRequestCommand(command);
    }
  }

  #submit(command: Extract<Command, { type: "task.submit" }>): CommandDecision {
    const taskId = this.#createId();
    const spec = normalizeTaskSpec(structuredClone(command.payload) as TaskSpec);
    const scout = isScoutSpec(spec);
    const created = this.#event(
      "task.created",
      { spec, revision: 1 },
      command.id,
      { id: taskId, repositoryId: spec.repositoryId },
    );
    const queuePosition = scout
      ? this.#state.queue.length
      : this.#state.queue.findIndex((queuedTaskId) =>
        isScoutSpec(this.#requiredTask(queuedTaskId).spec)
      );
    const enqueued = this.#event(
      "task.enqueued",
      { position: queuePosition < 0 ? this.#state.queue.length : queuePosition },
      command.id,
      { id: taskId, repositoryId: spec.repositoryId },
    );
    const events: NewDomainEvent[] = [created, enqueued];

    const laneFree = scout
      ? !this.#state.scoutByRepository.has(spec.repositoryId)
      : !this.#state.activeByRepository.has(spec.repositoryId);
    if (laneFree && this.#underConcurrencyBudget()) {
      events.push(
        this.#event(
          "task.started",
          { runId: this.#createId(), revision: 1 },
          command.id,
          { id: taskId, repositoryId: spec.repositoryId },
        ),
      );
    }

    return this.#accept(events, taskId);
  }

  #requestPause(command: Extract<Command, { type: "task.requestPause" }>): CommandDecision {
    const task = this.#state.tasks.get(command.payload.taskId);
    if (!task) return this.#reject("task_not_found", `Task ${command.payload.taskId} does not exist`);
    const revisionConflict = this.#checkRevision(task, command.expectedRevision);
    if (revisionConflict) return revisionConflict;
    if (!isActiveTask(this.#state, task) || task.state !== "running") {
      return this.#reject("invalid_state", `Task ${task.id} is not the running task`);
    }

    const event = this.#event(
      "task.pauseRequested",
      { reason: command.payload.reason },
      command.id,
      task,
      task.activeRunId ?? undefined,
    );
    return this.#accept([event], task.id);
  }

  #revise(command: Extract<Command, { type: "task.revise" }>): CommandDecision {
    const task = this.#state.tasks.get(command.payload.taskId);
    if (!task) return this.#reject("task_not_found", `Task ${command.payload.taskId} does not exist`);
    const revisionConflict = this.#checkRevision(task, command.expectedRevision);
    if (revisionConflict) return revisionConflict;
    if (!(task.state === "paused" || task.state === "awaiting_user") || !isActiveTask(this.#state, task)) {
      return this.#reject("invalid_state", `Task ${task.id} must be paused or awaiting input before revision`);
    }
    if (command.payload.spec.repositoryId !== task.repositoryId) {
      return this.#reject("repository_immutable", "A task revision cannot retarget its repository");
    }

    const revision = task.revision + 1;
    const event = this.#event(
      "task.specRevised",
      {
        previousRevision: task.revision,
        revision,
        spec: normalizeTaskSpec(structuredClone(command.payload.spec) as TaskSpec),
      },
      command.id,
      task,
    );
    return this.#accept([event], task.id);
  }

  #resume(command: Extract<Command, { type: "task.resume" }>): CommandDecision {
    const task = this.#state.tasks.get(command.payload.taskId);
    if (!task) return this.#reject("task_not_found", `Task ${command.payload.taskId} does not exist`);
    const revisionConflict = this.#checkRevision(task, command.expectedRevision);
    if (revisionConflict) return revisionConflict;
    if (!(task.state === "paused" || task.state === "awaiting_user") || !isActiveTask(this.#state, task)) {
      return this.#reject("invalid_state", `Task ${task.id} does not own a resumable active slot`);
    }

    const openQuestion = [...this.#state.questions.values()].find(
      (question) => question.taskId === task.id && question.state === "open",
    );
    if (openQuestion) {
      return this.#reject(
        "question_pending",
        `Question ${openQuestion.id} must be answered with task.answerQuestion`,
      );
    }
    const pendingApproval = [...this.#state.confirmations.values()].some(
      (confirmation) =>
        confirmation.taskId === task.id &&
        confirmation.taskRevision === task.revision &&
        confirmation.state === "pending",
    );
    if (pendingApproval) {
      return this.#reject("confirmation_pending", "Resolve the pending permission card before resuming this task");
    }

    const runId = this.#createId();
    const events: NewDomainEvent[] = [];
    if (task.workspaceConflict) {
      events.push(
        this.#event(
          "workspace.conflictResolved",
          { paths: task.workspaceConflict.paths, resolution: "accepted_external_changes" },
          command.id,
          task,
        ),
      );
    }
    events.push(
      this.#event(
        "task.resumed",
        { runId, revision: task.revision },
        command.id,
        task,
        runId,
      ),
    );
    return this.#accept(events, task.id);
  }

  #answerQuestion(command: Extract<Command, { type: "task.answerQuestion" }>): CommandDecision {
    const task = this.#state.tasks.get(command.payload.taskId);
    if (!task) return this.#reject("task_not_found", `Task ${command.payload.taskId} does not exist`);
    const revisionConflict = this.#checkRevision(task, command.expectedRevision);
    if (revisionConflict) return revisionConflict;
    const question = this.#state.questions.get(command.payload.questionId);
    if (!question || question.taskId !== task.id) {
      return this.#reject(
        "question_not_found",
        `Question ${command.payload.questionId} does not belong to task ${task.id}`,
      );
    }
    if (
      question.state !== "open" ||
      question.taskRevision !== task.revision ||
      task.state !== "awaiting_user" ||
      !isActiveTask(this.#state, task)
    ) {
      return this.#reject("stale_question", "This question is stale or was already answered");
    }

    const runId = this.#createId();
    const answered = this.#event(
      "task.questionAnswered",
      {
        questionId: question.id,
        runId: question.runId,
        revision: question.taskRevision,
        answer: command.payload.answer,
      },
      command.id,
      task,
      question.runId,
      command.actor === "user" ? "ui" : command.actor,
    );
    const resumed = this.#event(
      "task.resumed",
      { runId, revision: task.revision },
      command.id,
      task,
      runId,
    );
    return this.#accept([answered, resumed], task.id);
  }

  #cancel(command: Extract<Command, { type: "task.cancel" }>): CommandDecision {
    const task = this.#state.tasks.get(command.payload.taskId);
    if (!task) return this.#reject("task_not_found", `Task ${command.payload.taskId} does not exist`);
    const revisionConflict = this.#checkRevision(task, command.expectedRevision);
    if (revisionConflict) return revisionConflict;
    if (["completed", "failed", "cancelled"].includes(task.state)) {
      return this.#reject("terminal_task", `Task ${task.id} is already ${task.state}`);
    }

    const wasActive = isActiveTask(this.#state, task);
    const events: NewDomainEvent[] = [
      this.#event(
        "task.cancelled",
        { reason: command.payload.reason },
        command.id,
        task,
        task.activeRunId ?? undefined,
      ),
    ];
    if (wasActive) {
      const startNext = this.#startNextEvent(command.id, task.repositoryId, task.id);
      if (startNext) events.push(startNext);
    }
    return this.#accept(events, task.id);
  }

  #moveQueue(command: Extract<Command, { type: "queue.move" }>): CommandDecision {
    const { taskId, operation, anchorTaskId } = command.payload;
    const task = this.#state.tasks.get(taskId);
    if (!task || task.state !== "queued" || !this.#state.queue.includes(taskId)) {
      return this.#reject("not_queued", `Task ${taskId} is not queued`);
    }

    const queue = this.#state.queue.filter((id) => id !== taskId);
    if (operation === "move_first") {
      if (anchorTaskId !== null) return this.#reject("invalid_anchor", "move_first does not accept an anchor");
      queue.unshift(taskId);
    } else if (operation === "move_last") {
      if (anchorTaskId !== null) return this.#reject("invalid_anchor", "move_last does not accept an anchor");
      queue.push(taskId);
    } else {
      if (!anchorTaskId || anchorTaskId === taskId) {
        return this.#reject("invalid_anchor", `${operation} requires a different queued anchor`);
      }
      const anchorIndex = queue.indexOf(anchorTaskId);
      if (anchorIndex === -1) return this.#reject("invalid_anchor", `Anchor task ${anchorTaskId} is not queued`);
      queue.splice(operation === "move_before" ? anchorIndex : anchorIndex + 1, 0, taskId);
    }

    const event = this.#event("queue.reordered", { taskIds: queue }, command.id, task);
    return this.#accept([event], task.id);
  }

  #openPullRequestCommand(
    command: Extract<Command, { type: "task.openPullRequest" }>,
  ): CommandDecision {
    const task = this.#state.tasks.get(command.payload.taskId);
    if (!task) return this.#reject("task_not_found", `Task ${command.payload.taskId} does not exist`);
    const revisionConflict = this.#checkRevision(task, command.expectedRevision);
    if (revisionConflict) return revisionConflict;
    if (task.state !== "completed") {
      return this.#reject("invalid_state", `Task ${task.id} must be completed before opening a pull request`);
    }
    if (!taskAllowsOpenPullRequestFromSpec(task.spec)) {
      return this.#reject(
        "pr_not_authorized",
        `Task ${task.id} needs delivery pull_request or allow_open_pull_request`,
      );
    }
    const linkGroupId = task.spec.linkGroupId;
    const siblings = linkGroupId
      ? [...this.#state.tasks.values()]
        .filter((candidate) =>
          candidate.id !== task.id &&
          candidate.spec.linkGroupId === linkGroupId &&
          typeof candidate.pullRequestUrl === "string" &&
          candidate.pullRequestUrl.length > 0
        )
        .map((candidate) => ({
          repositoryId: candidate.repositoryId,
          url: candidate.pullRequestUrl!,
          title: candidate.spec.objective,
        }))
      : [];
    const prInput: OpenPullRequestInput = {
      repositoryId: task.repositoryId,
      title: command.payload.title,
      body: withLinkedPullRequestCrossRefs(command.payload.body, siblings),
      baseBranch: command.payload.baseBranch,
      headBranch: command.payload.headBranch,
      draft: command.payload.draft,
    };
    const confirmationId = this.#createId();
    const effectFingerprint = pullRequestEffectFingerprint(prInput);
    this.#pendingPullRequests.set(confirmationId, prInput);
    const requested = this.#event(
      "pullRequest.requested",
      {
        confirmationId,
        title: prInput.title,
        body: prInput.body,
        baseBranch: prInput.baseBranch,
        headBranch: prInput.headBranch,
        draft: prInput.draft,
        provider: "github",
      },
      command.id,
      task,
    );
    const approval = this.#event(
      "approval.requested",
      {
        confirmationId,
        revision: task.revision,
        category: "external_publication",
        summary: `Open GitHub pull request: ${prInput.title}`,
        effectFingerprint,
        toolName: "open_pull_request",
      },
      command.id,
      task,
      undefined,
      "policy",
    );
    return {
      result: {
        status: "confirmation_required",
        confirmationId,
        summary: `Open GitHub pull request: ${prInput.title}`,
      },
      events: [requested, approval],
    };
  }

  #resolveApproval(command: Extract<Command, { type: "approval.resolve" }>): CommandDecision {
    const confirmation = this.#state.confirmations.get(command.payload.confirmationId);
    if (!confirmation) {
      return this.#reject("confirmation_not_found", `Confirmation ${command.payload.confirmationId} does not exist`);
    }
    const task = this.#state.tasks.get(confirmation.taskId);
    if (!task) return this.#reject("task_not_found", `Task ${confirmation.taskId} does not exist`);
    const revisionConflict = this.#checkRevision(task, command.expectedRevision);
    if (revisionConflict) return revisionConflict;
    if (confirmation.taskRevision !== task.revision || confirmation.state !== "pending") {
      return this.#reject("stale_confirmation", "This confirmation is stale or was already resolved");
    }

    if (confirmation.toolName === "open_pull_request") {
      if (task.state !== "completed") {
        return this.#reject("invalid_state", `Task ${task.id} must remain completed for pull request approval`);
      }
      const pending = this.#pendingPullRequests.get(confirmation.id);
      if (!pending) {
        return this.#reject("stale_confirmation", "Pull request request is no longer pending");
      }
      const resolved = this.#event(
        "approval.resolved",
        { confirmationId: confirmation.id, revision: task.revision, decision: command.payload.decision },
        command.id,
        task,
        undefined,
        "policy",
      );
      if (command.payload.decision !== "approve") {
        this.#pendingPullRequests.delete(confirmation.id);
        const failed = this.#event(
          "pullRequest.failed",
          { confirmationId: confirmation.id, error: "User rejected pull request publication", provider: "github" },
          command.id,
          task,
        );
        return this.#accept([resolved, failed], task.id);
      }
      const outcome = this.#openPullRequest(pending);
      this.#pendingPullRequests.delete(confirmation.id);
      const consumed = this.#event(
        "approval.consumed",
        {
          confirmationId: confirmation.id,
          revision: task.revision,
          effectFingerprint: confirmation.effectFingerprint,
        },
        command.id,
        task,
        undefined,
        "policy",
      );
      if (!outcome.ok) {
        const failed = this.#event(
          "pullRequest.failed",
          { confirmationId: confirmation.id, error: outcome.error, provider: "github" },
          command.id,
          task,
        );
        return this.#accept([resolved, consumed, failed], task.id);
      }
      const opened = this.#event(
        "pullRequest.opened",
        {
          confirmationId: confirmation.id,
          url: outcome.url,
          title: pending.title,
          baseBranch: pending.baseBranch,
          headBranch: pending.headBranch,
          draft: pending.draft,
          provider: "github",
        },
        command.id,
        task,
      );
      return this.#accept([resolved, consumed, opened], task.id);
    }

    if (task.state !== "awaiting_user" || !isActiveTask(this.#state, task)) {
      return this.#reject("invalid_state", `Task ${task.id} is not awaiting this approval`);
    }

    const resolved = this.#event(
      "approval.resolved",
      { confirmationId: confirmation.id, revision: task.revision, decision: command.payload.decision },
      command.id,
      task,
      undefined,
      "policy",
    );
    if (command.payload.decision === "approve") {
      const runId = this.#createId();
      const resumed = this.#event(
        "task.resumed",
        { runId, revision: task.revision },
        command.id,
        task,
        runId,
      );
      return this.#accept([resolved, resumed], task.id);
    }

    const lastRunId = task.runIds.at(-1);
    if (!lastRunId) return this.#reject("invalid_state", `Task ${task.id} has no run to pause`);
    const paused = this.#event(
      "task.paused",
      { runId: lastRunId, reason: "User rejected the requested effect" },
      command.id,
      task,
      lastRunId,
    );
    return this.#accept([resolved, paused], task.id);
  }

  #finishTask(
    signalId: string,
    taskId: string,
    outcome: "completed" | "failed",
    detail: string,
    evidenceIds: string[],
  ): ActionResult {
    const execution = this.#store.executeCommand(
      {
        id: signalId,
        type: `internal.task.${outcome}`,
        actor: "coder",
        expectedRevision: null,
        payload: { taskId, detail, evidenceIds },
        createdAt: this.#now(),
      },
      () => {
        const task = this.#state.tasks.get(taskId);
        if (!task) return this.#reject("task_not_found", `Task ${taskId} does not exist`);
        if (!isActiveTask(this.#state, task) || !task.activeRunId) {
          return this.#reject("invalid_state", `Task ${task.id} has no active run`);
        }
        if (!(task.state === "running" || task.state === "pause_requested")) {
          return this.#reject("invalid_state", `Task ${task.id} cannot finish from ${task.state}`);
        }

        const runId = task.activeRunId;
        const finished =
          outcome === "completed"
            ? this.#event(
                "task.completed",
                { runId, summary: detail, evidenceIds },
                signalId,
                task,
                runId,
              )
            : this.#event("task.failed", { runId, error: detail }, signalId, task, runId);
        if (outcome === "completed") {
          const validation = this.#validateEvidence(task.id, runId, evidenceIds);
          if (!validation.valid) return this.#reject("verification_incomplete", validation.explanation);
        }
        const events: NewDomainEvent[] = [finished];
        const startNext = this.#startNextEvent(signalId, task.repositoryId, task.id);
        if (startNext) events.push(startNext);
        return this.#accept(events, task.id);
      },
    );

    for (const event of execution.events) applyEvent(this.#state, event);
    return execution.result;
  }

  #startNextEvent(
    correlationId: string,
    repositoryId: string,
    releasingTaskId: string,
  ): NewDomainEvent<"task.started"> | null {
    if (!this.#underConcurrencyBudget(releasingTaskId)) return null;

    const pick = (
      scout: boolean,
      sameRepositoryOnly: boolean,
    ): string | undefined =>
      this.#state.queue.find((queuedTaskId) => {
        const queued = this.#requiredTask(queuedTaskId);
        if (isScoutSpec(queued.spec) !== scout) return false;
        if (sameRepositoryOnly && queued.repositoryId !== repositoryId) return false;
        return this.#laneFreeFor(queued, releasingTaskId);
      });

    const nextTaskId =
      pick(false, true) ??
      pick(true, true) ??
      pick(false, false) ??
      pick(true, false);
    if (!nextTaskId) return null;
    const nextTask = this.#requiredTask(nextTaskId);
    const runId = this.#createId();
    return this.#event(
      "task.started",
      { runId, revision: nextTask.revision },
      correlationId,
      nextTask,
      runId,
    );
  }

  #liveAgentCount(releasingTaskId?: string): number {
    let count = this.#state.activeByRepository.size + this.#state.scoutByRepository.size;
    if (releasingTaskId && isActiveTask(this.#state, this.#requiredTask(releasingTaskId))) {
      count -= 1;
    }
    return count;
  }

  #underConcurrencyBudget(releasingTaskId?: string): boolean {
    return this.#liveAgentCount(releasingTaskId) < maxConcurrentAgents();
  }

  #laneFreeFor(task: TaskRecord, releasingTaskId: string): boolean {
    const scout = isScoutSpec(task.spec);
    const owner = scout
      ? this.#state.scoutByRepository.get(task.repositoryId)
      : this.#state.activeByRepository.get(task.repositoryId);
    return !owner || owner === releasingTaskId;
  }

  #requiredTask(taskId: string): TaskRecord {
    const task = this.#state.tasks.get(taskId);
    if (!task) throw new Error(`Task ${taskId} does not exist`);
    return task;
  }

  #checkRevision(task: TaskRecord, expectedRevision: number): CommandDecision | null {
    if (task.revision === expectedRevision) return null;
    return {
      result: {
        status: "conflict",
        currentRevision: task.revision,
        explanation: `Task ${task.id} is at revision ${task.revision}, not ${expectedRevision}`,
      },
      events: [],
    };
  }

  #event<T extends EventType>(
    type: T,
    payload: EventPayload<T>,
    correlationId: string,
    task: Pick<TaskRecord, "id" | "repositoryId">,
    runId?: string,
    actor: EventActor = "controller",
  ): NewDomainEvent<T> {
    return {
      version: 1,
      id: this.#createId(),
      at: this.#now(),
      type,
      actor,
      projectId: task.repositoryId,
      taskId: task.id,
      ...(runId ? { runId } : {}),
      correlationId,
      causedBy: correlationId,
      payload,
    } as NewDomainEvent<T>;
  }

  #accept(events: NewDomainEvent[], taskId?: string): CommandDecision {
    const event = events.at(-1);
    if (!event) throw new Error("Accepted decisions require at least one event");
    return {
      result: {
        status: "accepted",
        eventId: event.id,
        ...(taskId ? { taskId } : {}),
      },
      events,
    };
  }

  #reject(code: string, explanation: string): CommandDecision {
    return {
      result: { status: "rejected", code, explanation },
      events: [],
    };
  }
}
