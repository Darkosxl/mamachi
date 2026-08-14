import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import WebSocket from "ws";
import { WorkspaceRegistryStore } from "../src/workspace-registry-store.ts";
import { MamachiIpcServer } from "../src/ipc-server.ts";

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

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

describe("WorkspaceRegistryStore", () => {
  test("registers, focuses, and lists workspaces durably", () => {
    const directory = mkdtempSync(join(tmpdir(), "mamachi-registry-"));
    temporaryDirectories.push(directory);
    const repoA = realpathSync(mkdtempSync(join(directory, "repo-a-")));
    const repoB = realpathSync(mkdtempSync(join(directory, "repo-b-")));
    const dbPath = join(directory, "state.sqlite");

    const store = new WorkspaceRegistryStore(dbPath);
    store.register(repoA, "Alpha");
    store.register(repoB);
    expect(store.paths().sort()).toEqual([repoA, repoB].sort());
    expect(store.get(repoA)?.label).toBe("Alpha");
    store.focus(repoB);
    expect(store.list()[0]?.path).toBe(repoB);
    store.close();

    const reopened = new WorkspaceRegistryStore(dbPath);
    expect(reopened.paths().sort()).toEqual([repoA, repoB].sort());
    reopened.close();
  });
});

describe("IPC multi-repo registry", () => {
  test("registers a second workspace and accepts submit against it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "mamachi-ipc-registry-"));
    temporaryDirectories.push(directory);
    const focused = realpathSync(mkdtempSync(join(directory, "focused-")));
    const other = realpathSync(mkdtempSync(join(directory, "other-")));
    const dbPath = join(directory, "state.sqlite");
    const token = "registry-test-token";

    const server = new MamachiIpcServer({
      token,
      port: 0,
      databasePath: dbPath,
      initialWorkspace: focused,
    });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", reject);
      });

      const registered = await request(socket, "workspace.register", { path: other });
      expect(registered.ok).toBe(true);
      expect([...server.availableWorkspaces].sort()).toEqual([focused, other].sort());

      const rejected = await server.executeCommand({
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "user",
        expectedRevision: null,
        payload: {
          repositoryId: join(directory, "missing-repo"),
          objective: "Should reject",
          acceptanceCriteria: ["done"],
          constraints: [],
          attachmentIds: [],
          codingProfileId: null,
        },
      });
      expect(rejected).toMatchObject({ status: "rejected", code: "workspace_mismatch" });

      const accepted = await server.executeCommand({
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "user",
        expectedRevision: null,
        payload: {
          repositoryId: other,
          objective: "Work in the non-focused repo",
          acceptanceCriteria: ["done"],
          constraints: [],
          attachmentIds: [],
          codingProfileId: null,
        },
      });
      expect(accepted.status).toBe("accepted");
    } finally {
      socket.close();
      server.close();
    }
  });
});
