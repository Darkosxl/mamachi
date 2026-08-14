import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree, gitLayout, gitWritableRoots, listWorktrees } from "../src/worktree.ts";

const created: string[] = [];

async function run(cwd: string, ...args: string[]): Promise<void> {
  const child = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error(stderr);
}

async function makeRepository(): Promise<string> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "mamachi-worktree-")));
  created.push(directory);
  writeFileSync(join(directory, "app.ts"), "export {};\n");
  await run(directory, "git", "init", "-q", "-b", "main", ".");
  await run(directory, "git", "config", "user.email", "test@example.com");
  await run(directory, "git", "config", "user.name", "Test");
  await run(directory, "git", "add", "-A");
  await run(directory, "git", "commit", "-qm", "init");
  return directory;
}

afterAll(() => {
  for (const directory of created) rmSync(directory, { recursive: true, force: true });
  for (const directory of created) rmSync(`${directory}-worktrees`, { recursive: true, force: true });
});

describe("git worktrees", () => {
  test("a main checkout writes git metadata inside its own .git", async () => {
    const repository = await makeRepository();
    const layout = await gitLayout(repository);

    expect(layout.root).toBe(repository);
    expect(layout.isLinkedWorktree).toBe(false);
    expect(layout.gitDir).toBe(layout.commonDir);
    expect(gitWritableRoots(layout)).toEqual([join(repository, ".git")]);
  });

  test("creating a worktree yields a second working tree on its own branch", async () => {
    const repository = await makeRepository();
    const worktree = await createWorktree(repository, "retry-work");

    expect(worktree.branch).toBe("retry-work");
    expect(worktree.path).toBe(join(`${repository}-worktrees`, "retry-work"));
    // A second working tree means a second lane: a different path for the same
    // repository, so two agents never share a checkout.
    expect(worktree.path).not.toBe(repository);

    const worktrees = await listWorktrees(repository);
    expect(worktrees[0]?.isMain).toBe(true);
    expect(worktrees[0]?.path).toBe(repository);
    expect(worktrees.map((entry) => entry.path)).toContain(worktree.path);
    expect(worktrees.find((entry) => entry.path === worktree.path)?.branch).toBe("retry-work");
  });

  test("a linked worktree must be able to write both git directories to commit", async () => {
    const repository = await makeRepository();
    const worktree = await createWorktree(repository, "commit-work");
    const layout = await gitLayout(worktree.path);

    // `.git` in a linked worktree is a file, and the real storage lives outside
    // the working tree — so granting `<root>/.git` alone would break commits.
    expect(layout.isLinkedWorktree).toBe(true);
    expect(layout.gitDir).not.toBe(layout.commonDir);
    expect(layout.gitDir).toContain("worktrees");

    const roots = gitWritableRoots(layout);
    expect(roots).toEqual([layout.gitDir, layout.commonDir]);
    expect(roots).not.toContain(join(worktree.path, ".git"));

    // A commit in the worktree really does succeed with only these directories
    // outside the tree involved.
    writeFileSync(join(worktree.path, "app.ts"), "export const retry = true;\n");
    await run(worktree.path, "git", "add", "-A");
    await run(worktree.path, "git", "-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-qm", "change");
  });

  test("an existing branch is reused rather than reset", async () => {
    const repository = await makeRepository();
    await run(repository, "git", "branch", "feature-x");
    const worktree = await createWorktree(repository, "feature-x");

    expect(worktree.branch).toBe("feature-x");
    expect((await listWorktrees(repository)).some((entry) => entry.path === worktree.path)).toBe(true);
  });

  test("a duplicate worktree is refused and unusable names are rejected", async () => {
    const repository = await makeRepository();
    await createWorktree(repository, "dupe");

    await expect(createWorktree(repository, "dupe")).rejects.toThrow("already exists");
    await expect(createWorktree(repository, "   ")).rejects.toThrow("usable character");
  });

  test("a directory outside any repository has no layout", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "mamachi-not-a-repo-")));
    created.push(directory);
    await expect(gitLayout(directory)).rejects.toThrow();
  });
});
