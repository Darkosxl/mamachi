import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { MamachiIpcServer } from "../src/ipc-server.ts";
import type { EditorDocumentState } from "../src/workspace-guard.ts";

interface IpcResponse {
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

function request(socket: WebSocket, type: string, payload: Record<string, unknown>): Promise<IpcResponse> {
  const id = Bun.randomUUIDv7();
  const { promise, resolve, reject } = Promise.withResolvers<IpcResponse>();
  const onMessage = (data: WebSocket.RawData): void => {
    const message = JSON.parse(data.toString()) as { type?: unknown; payload?: unknown };
    if (message.type !== "response" || typeof message.payload !== "object" || message.payload === null) return;
    const response = message.payload as IpcResponse;
    if (response.requestId !== id) return;
    socket.off("message", onMessage);
    resolve(response);
  };
  socket.on("message", onMessage);
  socket.once("error", reject);
  socket.send(JSON.stringify({ version: 1, id, type, payload }));
  return promise;
}

test("IPC forwards strict editor state without document content", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "mamachi-ipc-editor-"));
  const path = join(workspace, "feature.ts");
  const canonicalWorkspace = realpathSync(workspace);
  const canonicalPath = join(canonicalWorkspace, "feature.ts");
  writeFileSync(path, "export {};\n");
  const editorStates: EditorDocumentState[] = [];
  const server = new MamachiIpcServer({
    token: "editor-test-token",
    port: 0,
    initialWorkspace: workspace,
    hooks: { onEditorState: (state) => editorStates.push(state) },
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { Authorization: "Bearer editor-test-token" },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });

    const accepted = await request(socket, "editor.state", {
      workspace,
      path,
      version: 7,
      dirty: true,
      open: true,
    });
    expect(accepted).toMatchObject({ ok: true, result: { accepted: true } });
    expect(editorStates).toEqual([
      { workspace: canonicalWorkspace, path: canonicalPath, version: 7, dirty: true, open: true },
    ]);

    const rejected = await request(socket, "editor.state", {
      workspace,
      path,
      version: 8,
      dirty: false,
      open: true,
      content: "must never cross this boundary",
    });
    expect(rejected).toMatchObject({ ok: false, error: "editor.state payload is invalid" });
    expect(editorStates).toHaveLength(1);
  } finally {
    socket.close();
    server.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("IPC removes captured context through the hook and broadcasts context.removed", async () => {
  const removed: string[] = [];
  const server = new MamachiIpcServer({
    token: "context-remove-token",
    port: 0,
    hooks: { onContextRemoved: (id) => removed.push(id) },
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { Authorization: "Bearer context-remove-token" },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const broadcasts: unknown[] = [];
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as { type?: unknown; payload?: unknown };
      if (message.type === "context.removed") broadcasts.push(message.payload);
    });

    const accepted = await request(socket, "context.remove", { id: "ctx_1" });
    expect(accepted).toMatchObject({ ok: true, result: { removed: true } });
    expect(removed).toEqual(["ctx_1"]);
    expect(broadcasts).toEqual([{ ids: ["ctx_1"] }]);

    const missingId = await request(socket, "context.remove", {});
    expect(missingId).toMatchObject({ ok: false, error: "context.remove requires one id string" });
    const wrongType = await request(socket, "context.remove", { id: 7 });
    expect(wrongType.ok).toBe(false);
    const extraKey = await request(socket, "context.remove", { id: "ctx_2", purge: true });
    expect(extraKey.ok).toBe(false);
    expect(removed).toEqual(["ctx_1"]);
    expect(broadcasts).toEqual([{ ids: ["ctx_1"] }]);
  } finally {
    socket.close();
    server.close();
  }
});

test("IPC validates voice engagement and forwards the playback cursor", async () => {
  const engagements: Array<{ engaged: boolean; playback: unknown }> = [];
  const server = new MamachiIpcServer({
    token: "engagement-token",
    port: 0,
    hooks: { onVoiceEngagement: (engaged, playback) => engagements.push({ engaged, playback }) },
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { Authorization: "Bearer engagement-token" },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });

    const engagedOnly = await request(socket, "voice.engagement", { engaged: true });
    expect(engagedOnly).toMatchObject({ ok: true, result: { engaged: true } });
    const withPlayback = await request(socket, "voice.engagement", {
      engaged: false,
      playback: { itemId: "item_9", contentIndex: 0, audioEndMs: 1200 },
    });
    expect(withPlayback).toMatchObject({ ok: true, result: { engaged: false } });
    expect(engagements).toEqual([
      { engaged: true, playback: null },
      { engaged: false, playback: { itemId: "item_9", contentIndex: 0, audioEndMs: 1200 } },
    ]);

    const missing = await request(socket, "voice.engagement", {});
    expect(missing).toMatchObject({ ok: false, error: "voice.engagement payload is invalid" });
    const wrongType = await request(socket, "voice.engagement", { engaged: "yes" });
    expect(wrongType.ok).toBe(false);
    const badCursor = await request(socket, "voice.engagement", { engaged: true, playback: { itemId: "" } });
    expect(badCursor).toMatchObject({ ok: false, error: "Playback cursor is invalid" });
    const extraKey = await request(socket, "voice.engagement", { engaged: true, mode: "voice" });
    expect(extraKey.ok).toBe(false);
    expect(engagements).toHaveLength(2);
  } finally {
    socket.close();
    server.close();
  }
});

test("IPC rejects task attachments that are missing from the selected workspace", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "mamachi-ipc-attachment-"));
  const server = new MamachiIpcServer({
    token: "attachment-test-token",
    port: 0,
    initialWorkspace: workspace,
  });
  try {
    const result = await server.executeCommand({
      id: Bun.randomUUIDv7(),
      type: "task.submit",
      actor: "voice",
      expectedRevision: null,
      payload: {
        repositoryId: realpathSync(workspace),
        objective: "Use the captured editor selection",
        acceptanceCriteria: ["The selected behavior is implemented"],
        constraints: [],
        attachmentIds: [Bun.randomUUIDv7()],
        codingProfileId: null,
      },
    });
    expect(result).toMatchObject({
      status: "rejected",
      code: "attachment_mismatch",
    });
    expect(server.snapshot().tasks).toEqual([]);
  } finally {
    server.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("IPC correlates explicit editor capture requests and reports timeout without silent capture", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "mamachi-ipc-voice-capture-"));
  const path = join(workspace, "feature.ts");
  writeFileSync(path, "export const value = 1;\n");
  const server = new MamachiIpcServer({
    token: "voice-capture-token",
    port: 0,
    initialWorkspace: workspace,
    editorContextTimeoutMs: 20,
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { Authorization: "Bearer voice-capture-token" },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const responseSent = Promise.withResolvers<void>();
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as { type?: unknown; payload?: unknown };
      if (message.type !== "editor.context.request" || typeof message.payload !== "object" || message.payload === null) return;
      const payload = message.payload as { requestId: string };
      void request(socket, "editor.context.response", {
        requestId: payload.requestId,
        captures: [{ kind: "selection", payload: { path, language: "typescript", selection: "value = 1" } }],
        errors: [],
      }).then(() => responseSent.resolve());
    });
    const captured = await server.captureEditorContext(["selection"]);
    await responseSent.promise;
    expect(captured.errors).toEqual([]);
    expect(captured.artifacts).toHaveLength(1);
    expect(server.getArtifacts([captured.artifacts[0]!.id])[0]?.payload["selection"]).toBe("value = 1");

    const stale = await request(socket, "editor.context.response", {
      requestId: "stale-request",
      captures: [],
      errors: [],
    });
    expect(stale).toMatchObject({ ok: false, error: "Editor context response is stale or does not match the request" });
  } finally {
    socket.close();
    server.close();
    rmSync(workspace, { recursive: true, force: true });
  }

  const timeoutWorkspace = mkdtempSync(join(tmpdir(), "mamachi-ipc-voice-timeout-"));
  const timeoutServer = new MamachiIpcServer({
    token: "voice-timeout-token",
    port: 0,
    initialWorkspace: timeoutWorkspace,
    editorContextTimeoutMs: 5,
  });
  try {
    await expect(timeoutServer.captureEditorContext(["diagnostics"])).rejects.toThrow(
      "No connected VS Code client can capture editor context",
    );
  } finally {
    timeoutServer.close();
    rmSync(timeoutWorkspace, { recursive: true, force: true });
  }
});

test("IPC artifact getters enforce task ownership", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "mamachi-ipc-artifact-owner-"));
  const server = new MamachiIpcServer({
    token: "artifact-owner-token",
    port: 0,
    initialWorkspace: workspace,
  });
  try {
    const submitted = await server.executeCommand({
      id: Bun.randomUUIDv7(),
      type: "task.submit",
      actor: "voice",
      expectedRevision: null,
      payload: {
        repositoryId: realpathSync(workspace),
        objective: "Change a file",
        acceptanceCriteria: ["The change is verified"],
        constraints: [],
        attachmentIds: [],
        codingProfileId: null,
      },
    });
    if (submitted.status !== "accepted" || !submitted.taskId) throw new Error("Task submission failed");
    const task = server.snapshot().tasks.find((candidate) => candidate.id === submitted.taskId);
    if (!task?.activeRunId) throw new Error("Task did not start");
    const artifact = await server.recordToolEvidence({
      taskId: task.id,
      runId: task.activeRunId,
      repository: workspace,
      toolCallId: "tool-1",
      toolName: "bash",
      input: { command: "bun test focused" },
      result: "passed",
      isError: false,
    });
    expect(server.getTaskArtifact(task.id, artifact.id)?.id).toBe(artifact.id);
    expect(server.getTaskArtifact("different-task", artifact.id)).toBeNull();
    expect(server.getTaskArtifact(task.id, "missing-artifact")).toBeNull();
  } finally {
    server.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("IPC registers extra repositories and dispatches to each concurrently", async () => {
  const alpha = realpathSync(mkdtempSync(join(tmpdir(), "mamachi-repo-alpha-")));
  const beta = realpathSync(mkdtempSync(join(tmpdir(), "mamachi-repo-beta-")));
  const server = new MamachiIpcServer({
    token: "multi-repo-token",
    port: 0,
    initialWorkspace: alpha,
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { Authorization: "Bearer multi-repo-token" },
  });
  // Closing the server can reset an open socket; without a permanent listener
  // that becomes an unhandled 'error' event that fails an unrelated test.
  socket.on("error", () => {});
  const submit = (repositoryId: string) =>
    request(socket, "command.execute", {
      command: {
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "voice",
        expectedRevision: null,
        payload: {
          repositoryId,
          objective: `Change behavior in ${repositoryId}`,
          acceptanceCriteria: ["The changed behavior is verified"],
          constraints: [],
          attachmentIds: [],
          codingProfileId: null,
        },
      },
    });

  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });

    // An unregistered repository is refused.
    const unregistered = await submit(beta);
    expect((unregistered.result as { status?: string; code?: string }).code).toBe("workspace_mismatch");

    // Registering beta must not steal focus from alpha.
    const registered = await request(socket, "workspace.register", { path: beta });
    expect(registered.ok).toBe(true);
    expect((registered.result as { workspaces: string[] }).workspaces).toEqual([alpha, beta]);
    expect(server.workspace).toBe(alpha);

    expect((await submit(alpha)).ok).toBe(true);
    expect((await submit(beta)).ok).toBe(true);

    // Both repositories hold a lane, so both agents run at once.
    const lanes = server.snapshot().lanes ?? [];
    expect(lanes.map((lane) => lane.repositoryId).sort()).toEqual([alpha, beta].sort());
    expect(server.snapshot().queue).toEqual([]);
    expect(server.snapshot().tasks.filter((task) => task.state === "running")).toHaveLength(2);

    // A repository with a live agent cannot be dropped.
    const forgotten = await request(socket, "workspace.forget", { path: beta });
    expect(forgotten.ok).toBe(false);
    expect(forgotten.error).toContain("still running");
  } finally {
    socket.close();
    server.close();
    rmSync(alpha, { recursive: true, force: true });
    rmSync(beta, { recursive: true, force: true });
  }
});

test("IPC creates a worktree so one repository hosts two concurrent agents", async () => {
  const repository = realpathSync(mkdtempSync(join(tmpdir(), "mamachi-wt-repo-")));
  writeFileSync(join(repository, "app.ts"), "export {};\n");
  for (const args of [
    ["git", "init", "-q", "-b", "main", "."],
    ["git", "config", "user.email", "test@example.com"],
    ["git", "config", "user.name", "Test"],
    ["git", "add", "-A"],
    ["git", "commit", "-qm", "init"],
  ]) {
    const child = Bun.spawn(args, { cwd: repository, stdout: "pipe", stderr: "pipe" });
    if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
  }

  const server = new MamachiIpcServer({
    token: "worktree-token",
    port: 0,
    initialWorkspace: repository,
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { Authorization: "Bearer worktree-token" },
  });
  socket.on("error", () => {});
  const submit = (repositoryId: string) =>
    request(socket, "command.execute", {
      command: {
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "voice",
        expectedRevision: null,
        payload: {
          repositoryId,
          objective: `Work in ${repositoryId}`,
          acceptanceCriteria: ["Verified"],
          constraints: [],
          attachmentIds: [],
          codingProfileId: null,
        },
      },
    });

  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });

    const created = await request(socket, "workspace.createWorktree", { name: "second-agent" });
    expect(created.ok).toBe(true);
    const worktree = created.result as { path: string; branch: string; repository: string };
    expect(worktree.branch).toBe("second-agent");
    expect(worktree.repository).toBe(repository);
    // The worktree is registered automatically and is a distinct path.
    expect(worktree.path).not.toBe(repository);
    expect((created.result as { workspaces: string[] }).workspaces).toContain(worktree.path);

    // Two agents now run against the same repository, in separate checkouts.
    expect((await submit(repository)).ok).toBe(true);
    expect((await submit(worktree.path)).ok).toBe(true);
    const lanes = server.snapshot().lanes ?? [];
    expect(lanes).toHaveLength(2);
    expect(lanes.map((lane) => lane.repositoryId).sort()).toEqual([repository, worktree.path].sort());
    expect(server.snapshot().queue).toEqual([]);

    // A worktree can only be created for a repository Mamachi already knows.
    const unknown = await request(socket, "workspace.createWorktree", {
      name: "nope",
      path: tmpdir(),
    });
    expect(unknown.ok).toBe(false);
  } finally {
    socket.close();
    server.close();
    rmSync(repository, { recursive: true, force: true });
    rmSync(`${repository}-worktrees`, { recursive: true, force: true });
  }
});
