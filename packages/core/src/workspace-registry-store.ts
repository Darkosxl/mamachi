import { Database } from "bun:sqlite";
import { realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { migrateStorage } from "./storage-schema.ts";

export interface RegisteredWorkspace {
  path: string;
  label: string | null;
  addedAt: string;
  lastFocusedAt: string;
}

interface WorkspaceRegistryRow {
  path: string;
  label: string | null;
  added_at: string;
  last_focused_at: string;
}

/// Durable list of repositories Mamachi may target. The focused workspace is
/// still tracked in IPC memory; this store answers "available" and gates
/// multi-repo task submission.
export class WorkspaceRegistryStore {
  readonly #db: Database;

  constructor(databasePath: string) {
    this.#db = new Database(databasePath);
    migrateStorage(this.#db);
  }

  register(rawPath: string, label?: string | null): RegisteredWorkspace {
    const path = this.#resolveDirectory(rawPath);
    const now = new Date().toISOString();
    const normalizedLabel = label?.trim() ? label.trim() : null;
    const existing = this.get(path);
    if (existing) {
      this.#db.query(
        `UPDATE workspace_registry
         SET label = COALESCE(?, label), last_focused_at = ?
         WHERE path = ?`,
      ).run(normalizedLabel, now, path);
      return this.#required(path);
    }
    this.#db.query(
      `INSERT INTO workspace_registry(path, label, added_at, last_focused_at)
       VALUES (?, ?, ?, ?)`,
    ).run(path, normalizedLabel, now, now);
    return this.#required(path);
  }

  focus(rawPath: string): RegisteredWorkspace {
    return this.register(rawPath);
  }

  unregister(rawPath: string): boolean {
    const path = this.#resolveDirectory(rawPath);
    return this.#db.query("DELETE FROM workspace_registry WHERE path = ?").run(path).changes === 1;
  }

  get(path: string): RegisteredWorkspace | null {
    const row = this.#db.query<WorkspaceRegistryRow, [string]>(
      `SELECT path, label, added_at, last_focused_at FROM workspace_registry WHERE path = ?`,
    ).get(path);
    return row ? this.#fromRow(row) : null;
  }

  list(): RegisteredWorkspace[] {
    return this.#db.query<WorkspaceRegistryRow, []>(
      `SELECT path, label, added_at, last_focused_at
       FROM workspace_registry
       ORDER BY last_focused_at DESC, path ASC`,
    ).all().map((row) => this.#fromRow(row));
  }

  paths(): string[] {
    return this.list().map((entry) => entry.path);
  }

  isRegistered(rawPath: string): boolean {
    try {
      const path = this.#resolveDirectory(rawPath);
      return this.get(path) !== null;
    } catch {
      return false;
    }
  }

  close(): void {
    this.#db.close();
  }

  #resolveDirectory(rawPath: string): string {
    const path = realpathSync(rawPath);
    if (!statSync(path).isDirectory()) throw new Error("Workspace path is not a directory");
    return path;
  }

  #required(path: string): RegisteredWorkspace {
    const entry = this.get(path);
    if (!entry) throw new Error(`Workspace registry missing ${path}`);
    return entry;
  }

  #fromRow(row: WorkspaceRegistryRow): RegisteredWorkspace {
    return {
      path: row.path,
      label: row.label ?? basename(row.path),
      addedAt: row.added_at,
      lastFocusedAt: row.last_focused_at,
    };
  }
}
