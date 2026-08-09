/// A dependency-free terminal client for the Mamachi daemon.
///
/// This is the lightweight Windows/Linux port: the daemon itself is portable
/// Bun/TypeScript, and everything platform-bound lives in the SwiftUI menu-bar
/// app (overlay, audio capture, Keychain, wake gesture) or behind the macOS-only
/// computer-control tools, which already reject with `unsupported_platform`
/// elsewhere. What was missing off macOS was a *client*, so this speaks the same
/// authenticated WebSocket protocol the Swift app uses.
///
/// Text mode only — it dispatches work, reports lanes, and resolves approvals
/// without touching a microphone, so it needs no native audio stack.
///
///   bun packages/core/src/cli-client.ts
///
/// It finds the daemon through MAMACHI_CONNECTION_PATH (the descriptor the
/// daemon writes) or explicit MAMACHI_PORT + MAMACHI_TOKEN.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

interface Connection {
  port: number;
  token: string;
  workspace?: string;
}

interface LaneView {
  repositoryId: string;
  taskId: string;
}

interface TaskView {
  id: string;
  state: string;
  revision: number;
  repositoryId: string;
  spec: { objective: string };
  pendingQuestion: string | null;
}

interface SnapshotView {
  lanes?: LaneView[];
  queue: string[];
  tasks: TaskView[];
  confirmations: Array<{ id: string; taskId: string; state: string; summary: string }>;
  questions?: Array<{ id: string; taskId: string; state: string; question: string }>;
}

function readConnection(): Connection {
  const descriptorPath = process.env["MAMACHI_CONNECTION_PATH"];
  if (descriptorPath) {
    const raw = JSON.parse(readFileSync(resolve(descriptorPath), "utf8")) as Partial<Connection>;
    if (typeof raw.port !== "number" || typeof raw.token !== "string") {
      throw new Error(`${descriptorPath} is not a Mamachi connection descriptor`);
    }
    return { port: raw.port, token: raw.token, ...(raw.workspace ? { workspace: raw.workspace } : {}) };
  }
  const port = Number.parseInt(process.env["MAMACHI_PORT"] ?? "", 10);
  const token = process.env["MAMACHI_TOKEN"];
  if (!Number.isInteger(port) || !token) {
    throw new Error(
      "Set MAMACHI_CONNECTION_PATH, or MAMACHI_PORT and MAMACHI_TOKEN, to reach a running daemon",
    );
  }
  return { port, token };
}

const helpText = `Commands:
  repos                    list registered repositories and their agents
  add <path>               register a repository Mamachi may work in
  drop <path>              stop dispatching into a repository
  worktree <name> [path]   add a git worktree so one repo gets a second agent
  focus <path>             move editor focus to a registered repository
  do [path] <objective>    dispatch a task (defaults to the focused repository)
  agents                   show one line per running agent
  status [taskId]          show a task in full
  answer <taskId> <text>   answer a coder's question
  approve <id> | reject <id>
  cancel <taskId>
  say <text>               send a text turn to the voice model
  quit`;

class CliClient {
  readonly #socket: WebSocket;
  readonly #pending = new Map<string, (response: { ok: boolean; result?: unknown; error?: string }) => void>();
  #workspace = "";
  #workspaces: string[] = [];
  #snapshot: SnapshotView = { queue: [], tasks: [], confirmations: [] };

  constructor(connection: Connection) {
    this.#socket = new WebSocket(`ws://127.0.0.1:${connection.port}/ws`, {
      headers: { Authorization: `Bearer ${connection.token}` },
    } as unknown as string[]);
    this.#socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      this.#handle(JSON.parse(event.data) as { type?: string; payload?: unknown });
    });
  }

  async ready(): Promise<void> {
    if (this.#socket.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolveReady, reject) => {
      this.#socket.addEventListener("open", () => resolveReady(), { once: true });
      this.#socket.addEventListener("error", () => reject(new Error("Could not reach the Mamachi daemon")), {
        once: true,
      });
    });
  }

  #handle(message: { type?: string; payload?: unknown }): void {
    const payload = (message.payload ?? {}) as Record<string, unknown>;
    switch (message.type) {
      case "server.ready":
      case "state.snapshot":
        this.#absorb(payload);
        return;
      case "response": {
        const requestId = payload["requestId"];
        if (typeof requestId !== "string") return;
        this.#pending.get(requestId)?.({
          ok: payload["ok"] === true,
          result: payload["result"],
          ...(typeof payload["error"] === "string" ? { error: payload["error"] } : {}),
        });
        this.#pending.delete(requestId);
        return;
      }
      case "workspace.changed":
      case "workspace.registered":
        this.#absorb(payload);
        return;
      case "domain.event": {
        // Task lifecycle is the only event stream worth printing unprompted.
        const type = payload["type"];
        const taskId = payload["taskId"];
        if (typeof type !== "string" || !type.startsWith("task.")) return;
        if (type === "task.started" || type === "task.completed" || type === "task.failed") {
          console.log(`\n[${type}] ${short(String(taskId))}`);
        }
        void this.refresh();
        return;
      }
      case "voice.transcript.assistant":
        if (typeof payload["text"] === "string") console.log(`\nmamachi: ${payload["text"]}`);
        return;
      default:
        return;
    }
  }

  #absorb(payload: Record<string, unknown>): void {
    if (typeof payload["workspace"] === "string") this.#workspace = payload["workspace"];
    if (Array.isArray(payload["workspaces"])) this.#workspaces = payload["workspaces"] as string[];
    if (payload["snapshot"]) this.#snapshot = payload["snapshot"] as SnapshotView;
  }

  request(type: string, payload: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const id = Bun.randomUUIDv7();
    const settled = new Promise<{ ok: boolean; result?: unknown; error?: string }>((resolveRequest) => {
      this.#pending.set(id, resolveRequest);
    });
    this.#socket.send(JSON.stringify({ version: 1, id, type, payload }));
    return settled;
  }

  async refresh(): Promise<void> {
    const response = await this.request("state.get", {});
    if (response.ok && response.result) this.#absorb(response.result as Record<string, unknown>);
  }

  get workspace(): string {
    return this.#workspace;
  }

  get workspaces(): string[] {
    return this.#workspaces.length > 0 ? this.#workspaces : [this.#workspace];
  }

  get snapshot(): SnapshotView {
    return this.#snapshot;
  }

  task(prefix: string): TaskView | undefined {
    return this.#snapshot.tasks.find((task) => task.id === prefix || task.id.startsWith(prefix));
  }

  close(): void {
    this.#socket.close();
  }
}

/// UUIDv7 ids share a leading timestamp, so tasks created seconds apart are
/// indistinguishable by prefix. The trailing random bytes are what tell them
/// apart on screen; `task()` still accepts a full id or a real prefix.
function short(id: string): string {
  return id.slice(-6);
}

function printAgents(client: CliClient): void {
  const snapshot = client.snapshot;
  const lanes = snapshot.lanes ?? [];
  if (lanes.length === 0) {
    console.log("No agent is running. Dispatch one with: do <objective>");
    return;
  }
  for (const lane of lanes) {
    const task = snapshot.tasks.find((candidate) => candidate.id === lane.taskId);
    if (!task) continue;
    const queued = snapshot.queue.filter(
      (id) => snapshot.tasks.find((candidate) => candidate.id === id)?.repositoryId === lane.repositoryId,
    ).length;
    const blocked = task.pendingQuestion ? ` — needs you: ${task.pendingQuestion}` : "";
    console.log(
      `${lane.repositoryId}\n  ${short(task.id)} ${task.state}${queued ? ` (+${queued} queued)` : ""} — ${task.spec.objective}${blocked}`,
    );
  }
}

async function dispatch(client: CliClient, repositoryId: string, objective: string): Promise<void> {
  const response = await client.request("command.execute", {
    command: {
      id: Bun.randomUUIDv7(),
      type: "task.submit",
      actor: "user",
      expectedRevision: null,
      payload: {
        repositoryId,
        objective,
        acceptanceCriteria: ["The requested change is implemented and verified"],
        constraints: [],
        attachmentIds: [],
        codingProfileId: null,
      },
    },
  });
  const result = (response.result ?? {}) as { status?: string; taskId?: string; explanation?: string };
  if (result.status === "accepted") {
    await client.refresh();
    const lanes = client.snapshot.lanes ?? [];
    const running = lanes.some((lane) => lane.taskId === result.taskId);
    console.log(
      `Dispatched ${short(result.taskId ?? "")} in ${repositoryId} — ${running ? "running now" : "queued behind that repository's agent"}`,
    );
    return;
  }
  console.log(`Rejected: ${result.explanation ?? response.error ?? "unknown error"}`);
}

async function runCommand(client: CliClient, line: string): Promise<boolean> {
  const [command, ...rest] = line.trim().split(/\s+/);
  const argument = rest.join(" ");
  switch (command) {
    case "":
      return true;
    case "help":
      console.log(helpText);
      return true;
    case "quit":
    case "exit":
      return false;
    case "repos": {
      await client.refresh();
      const lanes = client.snapshot.lanes ?? [];
      for (const path of client.workspaces) {
        const lane = lanes.find((candidate) => candidate.repositoryId === path);
        const marker = path === client.workspace ? "*" : " ";
        console.log(`${marker} ${path}${lane ? `  [agent ${short(lane.taskId)}]` : "  [idle]"}`);
      }
      return true;
    }
    case "worktree": {
      const [worktreeName, maybePath] = rest;
      if (!worktreeName) {
        console.log("worktree needs a name");
        return true;
      }
      const response = await client.request("workspace.createWorktree", {
        name: worktreeName,
        ...(maybePath ? { path: resolve(maybePath) } : {}),
      });
      if (!response.ok) {
        console.log(`Rejected: ${response.error}`);
        return true;
      }
      const created = response.result as { path: string; branch: string };
      console.log(`Added worktree on branch ${created.branch}: ${created.path}`);
      console.log(`Dispatch into it with: do ${created.path} <objective>`);
      return true;
    }
    case "add":
    case "focus":
    case "drop": {
      if (!argument) {
        console.log(`${command} needs a path`);
        return true;
      }
      const type =
        command === "add" ? "workspace.register" : command === "focus" ? "workspace.select" : "workspace.forget";
      const response = await client.request(type, { path: resolve(argument) });
      console.log(response.ok ? `${command} ${resolve(argument)}` : `Rejected: ${response.error}`);
      return true;
    }
    case "do": {
      if (!argument) {
        console.log("do needs an objective");
        return true;
      }
      // An explicit leading repository path targets another lane.
      const [maybePath, ...remainder] = rest;
      const registered = client.workspaces.find((path) => path === resolve(maybePath ?? ""));
      if (registered && remainder.length > 0) {
        await dispatch(client, registered, remainder.join(" "));
        return true;
      }
      await dispatch(client, client.workspace, argument);
      return true;
    }
    case "agents":
      await client.refresh();
      printAgents(client);
      return true;
    case "status": {
      await client.refresh();
      const task = argument ? client.task(argument) : undefined;
      const target = task ?? client.snapshot.tasks.at(-1);
      if (!target) {
        console.log("No tasks yet.");
        return true;
      }
      console.log(
        JSON.stringify(
          {
            id: target.id,
            repository: target.repositoryId,
            state: target.state,
            objective: target.spec.objective,
            pendingQuestion: target.pendingQuestion,
          },
          null,
          2,
        ),
      );
      return true;
    }
    case "answer": {
      await client.refresh();
      const [prefix, ...answerWords] = rest;
      const task = prefix ? client.task(prefix) : undefined;
      const question = (client.snapshot.questions ?? []).find(
        (candidate) => candidate.taskId === task?.id && candidate.state === "open",
      );
      if (!task || !question || answerWords.length === 0) {
        console.log("answer needs a task with an open question and some text");
        return true;
      }
      const response = await client.request("command.execute", {
        command: {
          id: Bun.randomUUIDv7(),
          type: "task.answerQuestion",
          actor: "user",
          expectedRevision: task.revision,
          payload: { taskId: task.id, questionId: question.id, answer: answerWords.join(" ") },
        },
      });
      console.log(response.ok ? "Answered." : `Rejected: ${response.error}`);
      return true;
    }
    case "approve":
    case "reject": {
      await client.refresh();
      const confirmation = client.snapshot.confirmations.find(
        (candidate) => candidate.state === "pending" && (candidate.id === argument || candidate.id.startsWith(argument)),
      );
      if (!confirmation) {
        console.log("No matching pending approval.");
        return true;
      }
      const task = client.task(confirmation.taskId);
      const response = await client.request("command.execute", {
        command: {
          id: Bun.randomUUIDv7(),
          type: "approval.resolve",
          actor: "user",
          expectedRevision: task?.revision ?? 1,
          payload: { confirmationId: confirmation.id, decision: command === "approve" ? "approve" : "reject" },
        },
      });
      console.log(response.ok ? `${command}d ${short(confirmation.id)}` : `Rejected: ${response.error}`);
      return true;
    }
    case "cancel": {
      await client.refresh();
      const task = client.task(argument);
      if (!task) {
        console.log("No matching task.");
        return true;
      }
      const response = await client.request("command.execute", {
        command: {
          id: Bun.randomUUIDv7(),
          type: "task.cancel",
          actor: "user",
          expectedRevision: task.revision,
          payload: { taskId: task.id, reason: "Cancelled from the terminal client" },
        },
      });
      console.log(response.ok ? `Cancelled ${short(task.id)}` : `Rejected: ${response.error}`);
      return true;
    }
    case "say": {
      if (!argument) {
        console.log("say needs text");
        return true;
      }
      await client.request("voice.mode", { mode: "text" });
      await client.request("voice.text", { text: argument });
      return true;
    }
    default:
      console.log(`Unknown command: ${command}. Type help.`);
      return true;
  }
}

export async function main(): Promise<void> {
  const client = new CliClient(readConnection());
  await client.ready();
  await client.refresh();
  console.log(`Connected to Mamachi. Focused repository: ${client.workspace}`);
  console.log(helpText);

  const input = createInterface({ input: process.stdin, terminal: false });
  for await (const line of input) {
    let keepGoing = true;
    try {
      keepGoing = await runCommand(client, line);
    } catch (error) {
      console.log(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!keepGoing) break;
  }
  client.close();
}

if (import.meta.main) await main();
