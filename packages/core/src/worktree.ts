/// Git worktree support, which is how one repository gets more than one agent.
///
/// A lane is keyed by path, and a linked worktree is a different path with its
/// own working tree, so registering one is all it takes for two agents to work
/// on the same repository without sharing a checkout. This module creates and
/// describes those worktrees, and resolves the git directories a commit-
/// authorizing task needs write access to.
import { isAbsolute, join, resolve } from "node:path";

export interface GitLayout {
  /// `git rev-parse --show-toplevel`: the working-tree root.
  root: string;
  /// `--absolute-git-dir`: this tree's git directory. For a linked worktree it
  /// is `<main>/.git/worktrees/<name>`, not `<root>/.git`.
  gitDir: string;
  /// `--git-common-dir`: the shared git directory. Equals `gitDir` in a main
  /// checkout; points at the main repository's `.git` from a linked worktree.
  commonDir: string;
  /// True when `root` is a linked worktree rather than the main checkout.
  isLinkedWorktree: boolean;
}

export interface WorktreeSummary {
  path: string;
  branch: string | null;
  isMain: boolean;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(stderr.trim() || `git ${args[0]} failed in ${cwd}`);
  return stdout.trim();
}

/// Resolves the git directories for a checkout. Throws when `path` is not
/// inside a git repository.
export async function gitLayout(path: string): Promise<GitLayout> {
  const output = await git(
    path,
    "rev-parse",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-common-dir",
  );
  const [root, gitDir, commonDirRaw] = output.split("\n").map((line) => line.trim());
  if (!root || !gitDir || !commonDirRaw) throw new Error(`Could not resolve git layout for ${path}`);
  // `--git-common-dir` may come back relative to the working directory.
  const commonDir = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(path, commonDirRaw);
  return { root, gitDir, commonDir, isLinkedWorktree: gitDir !== commonDir };
}

/// Every directory a commit-authorizing task must be able to write to.
///
/// In a main checkout that is just `<root>/.git`. In a linked worktree, `.git`
/// is a *file*, and a commit writes to the worktree's own git directory **and**
/// to the shared object and ref store in the main repository — both of which sit
/// outside the working tree, so both must be granted explicitly or the agent's
/// sandbox rejects the commit.
export function gitWritableRoots(layout: GitLayout): string[] {
  if (!layout.isLinkedWorktree) return [join(layout.root, ".git")];
  return [layout.gitDir, layout.commonDir];
}

/// Lists the worktrees of the repository containing `path`, main first.
export async function listWorktrees(path: string): Promise<WorktreeSummary[]> {
  const output = await git(path, "worktree", "list", "--porcelain");
  const summaries: WorktreeSummary[] = [];
  let current: { path?: string; branch?: string | null } = {};
  const flush = (): void => {
    if (!current.path) return;
    summaries.push({
      path: current.path,
      branch: current.branch ?? null,
      isMain: summaries.length === 0,
    });
    current = {};
  };
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      current.path = line.slice("worktree ".length).trim();
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      current.branch = null;
    }
  }
  flush();
  return summaries;
}

export interface CreateWorktreeResult {
  path: string;
  branch: string;
  layout: GitLayout;
}

/// Adds a linked worktree on a new branch so a second agent can work on the
/// same repository concurrently.
///
/// `name` becomes both the branch name and the directory name. The directory is
/// created as a sibling of the main checkout, because nesting a worktree inside
/// the repository would put one agent's tree inside another agent's tree — the
/// exact interference lanes exist to prevent.
export async function createWorktree(
  repositoryPath: string,
  name: string,
  options: { branch?: string; parentDirectory?: string } = {},
): Promise<CreateWorktreeResult> {
  const slug = name.trim().replace(/[^A-Za-z0-9._/-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) throw new Error("A worktree name must contain a usable character");
  const layout = await gitLayout(repositoryPath);
  const mainRoot = layout.isLinkedWorktree
    ? await git(layout.commonDir, "rev-parse", "--show-toplevel").catch(() => layout.root)
    : layout.root;
  const branch = options.branch?.trim() || slug;
  const parent = options.parentDirectory ?? `${mainRoot}-worktrees`;
  const path = join(parent, slug);

  const existing = await listWorktrees(repositoryPath);
  if (existing.some((worktree) => worktree.path === path)) {
    throw new Error(`A worktree already exists at ${path}`);
  }

  const branchExists = await git(mainRoot, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)
    .then(() => true)
    .catch(() => false);
  // `-B` would reset an existing branch and silently discard commits, so an
  // existing branch is checked out as-is and only a new one is created.
  await git(mainRoot, "worktree", "add", ...(branchExists ? [] : ["-b", branch]), path, ...(branchExists ? [branch] : []));

  return { path, branch, layout: await gitLayout(path) };
}
