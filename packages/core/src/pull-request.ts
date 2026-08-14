import { createHash } from "node:crypto";
import { basename } from "node:path";

export const ALLOW_OPEN_PULL_REQUEST_CONSTRAINT = "allow_open_pull_request";

/** Append sibling PR URLs already opened in the same link group. */
export function withLinkedPullRequestCrossRefs(
  body: string,
  siblings: ReadonlyArray<{ repositoryId: string; url: string; title: string }>,
): string {
  if (siblings.length === 0) return body;
  const lines = siblings.map(
    (sibling) => `- ${basename(sibling.repositoryId)}: ${sibling.url} (${sibling.title})`,
  );
  return `${body.trimEnd()}\n\n## Related pull requests\n${lines.join("\n")}\n`;
}

export interface OpenPullRequestInput {
  repositoryId: string;
  title: string;
  body: string;
  baseBranch: string | null;
  headBranch: string | null;
  draft: boolean;
}

export type OpenPullRequestResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

export type OpenPullRequestExecutor = (input: OpenPullRequestInput) => OpenPullRequestResult;

export function taskAllowsOpenPullRequest(constraints: readonly string[]): boolean {
  return constraints.some((constraint) =>
    constraint.trim().toLowerCase() === ALLOW_OPEN_PULL_REQUEST_CONSTRAINT
  );
}

export function taskAllowsOpenPullRequestFromSpec(spec: {
  constraints: readonly string[];
  delivery?: "working_tree" | "commit" | "pull_request";
}): boolean {
  return spec.delivery === "pull_request" || taskAllowsOpenPullRequest(spec.constraints);
}

export function pullRequestEffectFingerprint(input: Omit<OpenPullRequestInput, "repositoryId">): string {
  return createHash("sha256")
    .update(JSON.stringify({
      title: input.title,
      body: input.body,
      baseBranch: input.baseBranch,
      headBranch: input.headBranch,
      draft: input.draft,
    }))
    .digest("hex");
}

/// Structured `gh pr create` — no shell interpolation of model prose beyond
/// validated argv fields; cwd is the task repository.
export function createGithubPullRequest(input: OpenPullRequestInput): OpenPullRequestResult {
  const args = ["pr", "create", "--title", input.title, "--body", input.body];
  if (input.baseBranch) args.push("--base", input.baseBranch);
  if (input.headBranch) args.push("--head", input.headBranch);
  if (input.draft) args.push("--draft");
  const result = Bun.spawnSync(["gh", ...args], {
    cwd: input.repositoryId,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = result.stdout.toString().trim();
  const stderr = result.stderr.toString().trim();
  if (result.exitCode !== 0) {
    return { ok: false, error: stderr || stdout || `gh exited with code ${result.exitCode}` };
  }
  const url = stdout.split(/\s+/).find((token) => /^https?:\/\//.test(token)) ?? stdout;
  if (!url) return { ok: false, error: "gh did not return a pull request URL" };
  return { ok: true, url };
}
