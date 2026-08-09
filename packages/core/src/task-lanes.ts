import type { TaskSpec } from "@mamachi/protocol";
import { ALLOW_OPEN_PULL_REQUEST_CONSTRAINT } from "./pull-request.ts";

export type TaskDelivery = "working_tree" | "commit" | "pull_request";

const DELIVERIES = new Set<TaskDelivery>(["working_tree", "commit", "pull_request"]);

/** Fast-profile jobs are read-only scouts and never take a mutating lane. */
export function isScoutSpec(spec: Pick<TaskSpec, "codingProfileId">): boolean {
  return spec.codingProfileId === "fast";
}

/** Caps parallel coding/scout sessions (env `MAMACHI_MAX_CONCURRENT_AGENTS`, default 4). */
export function maxConcurrentAgents(): number {
  const raw = process.env["MAMACHI_MAX_CONCURRENT_AGENTS"];
  const parsed = raw ? Number.parseInt(raw, 10) : 4;
  if (!Number.isFinite(parsed) || parsed < 1) return 4;
  return Math.min(parsed, 32);
}

export function looksLikeRateLimit(error: string): boolean {
  return /rate[- ]?limit|too many requests|\b429\b|overloaded|capacity|quota exceeded|resource exhausted/i
    .test(error);
}

export function taskDelivery(spec: Pick<TaskSpec, "delivery" | "constraints">): TaskDelivery {
  const raw = spec.delivery;
  if (typeof raw === "string" && DELIVERIES.has(raw as TaskDelivery)) {
    return raw as TaskDelivery;
  }
  return "working_tree";
}

/** Normalize delivery and inject PR authorization when delivery requests it. */
export function normalizeTaskSpec(spec: TaskSpec): TaskSpec {
  const delivery = taskDelivery(spec);
  const constraints = [...spec.constraints];
  const hasAllowPr = constraints.some(
    (constraint) => constraint.trim().toLowerCase() === ALLOW_OPEN_PULL_REQUEST_CONSTRAINT,
  );
  if (delivery === "pull_request" && !hasAllowPr) {
    constraints.push(ALLOW_OPEN_PULL_REQUEST_CONSTRAINT);
  }
  return {
    ...spec,
    delivery,
    constraints,
  };
}

const MUTATING_TOOLS = new Set(["edit", "write", "ast_edit", "apply_patch", "MultiEdit"]);
const SHELL_MUTATION =
  /\b(?:rm|rmdir|mv|cp|tee|truncate|chmod|chown|mkdir|touch|git\s+(?:add|commit|push|checkout|switch|restore|reset|clean|rebase|merge|cherry-pick|stash)|npm\s+install|bun\s+add|pnpm\s+add|yarn\s+add)\b|>{1,2}\s*\S/;

/** Structural write-deny for scout lanes (prose constraints are not enough). */
export function toolLooksMutating(toolName: string, input: unknown): boolean {
  if (MUTATING_TOOLS.has(toolName)) return true;
  if (toolName === "lsp" && typeof input === "object" && input !== null) {
    const details = input as Record<string, unknown>;
    if (
      details["apply"] === true &&
      ["rename", "rename_file", "code_actions"].includes(String(details["action"]))
    ) {
      return true;
    }
  }
  if (toolName === "bash" && typeof input === "object" && input !== null) {
    const command = typeof (input as Record<string, unknown>)["command"] === "string"
      ? String((input as Record<string, unknown>)["command"])
      : "";
    return SHELL_MUTATION.test(command);
  }
  return false;
}
