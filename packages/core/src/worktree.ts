import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface WorktreeResult {
  ok: boolean;
  path?: string;
  error?: string;
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

function absoluteGitPath(repositoryId: string, raw: string): string {
  return isAbsolute(raw) ? resolve(raw) : resolve(repositoryId, raw);
}

/**
 * Real git dirs Codex may write for metadata. Linked worktrees use a `.git`
 * *file*, so the common object store lives outside the worktree root.
 */
export function gitWritableRoots(repositoryId: string): string[] {
  const root = resolve(repositoryId);
  const roots = new Set<string>();
  for (const flag of ["--git-common-dir", "--git-dir"] as const) {
    const withAbsolute = runGit(root, ["rev-parse", "--path-format=absolute", flag]);
    const parsed = withAbsolute.ok
      ? withAbsolute
      : runGit(root, ["rev-parse", flag]);
    if (parsed.ok && parsed.stdout) roots.add(absoluteGitPath(root, parsed.stdout));
  }
  if (roots.size === 0) roots.add(join(root, ".git"));
  return [...roots];
}

function sanitizeName(name: string): string {
  const cleaned = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 48) || "lane";
}

/** Add a linked worktree beside the repository: `../<repo>-<name>`. */
export function spinWorktree(repositoryId: string, name: string, branch?: string | null): WorktreeResult {
  const root = resolve(repositoryId);
  const label = sanitizeName(name);
  const path = join(dirname(root), `${basename(root)}-${label}`);
  const args = ["worktree", "add"];
  if (branch && branch.trim()) {
    args.push("-b", branch.trim(), path);
  } else {
    args.push(path);
  }
  const result = runGit(root, args);
  if (!result.ok) {
    return { ok: false, error: result.stderr || result.stdout || "git worktree add failed" };
  }
  return { ok: true, path };
}

export function removeWorktree(repositoryId: string, worktreePath: string): WorktreeResult {
  const root = resolve(repositoryId);
  const target = resolve(worktreePath);
  const result = runGit(root, ["worktree", "remove", "--force", target]);
  if (!result.ok) {
    return { ok: false, error: result.stderr || result.stdout || "git worktree remove failed" };
  }
  return { ok: true, path: target };
}
