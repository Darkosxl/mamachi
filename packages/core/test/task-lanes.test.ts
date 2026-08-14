import { describe, expect, test } from "bun:test";
import {
  isScoutSpec,
  looksLikeRateLimit,
  maxConcurrentAgents,
  normalizeTaskSpec,
  toolLooksMutating,
} from "../src/task-lanes.ts";

describe("task lanes", () => {
  test("treats fast profile as scout", () => {
    expect(isScoutSpec({ codingProfileId: "fast" })).toBe(true);
    expect(isScoutSpec({ codingProfileId: "primary" })).toBe(false);
  });

  test("injects pull_request authorization on normalize", () => {
    const spec = normalizeTaskSpec({
      repositoryId: "/tmp/repo",
      objective: "Ship it",
      acceptanceCriteria: ["PR exists"],
      constraints: [],
      attachmentIds: [],
      codingProfileId: null,
      delivery: "pull_request",
    });
    expect(spec.delivery).toBe("pull_request");
    expect(spec.constraints).toContain("allow_open_pull_request");
  });

  test("denies mutating scout tools structurally", () => {
    expect(toolLooksMutating("write", { path: "a.ts", content: "x" })).toBe(true);
    expect(toolLooksMutating("read", { path: "a.ts" })).toBe(false);
    expect(toolLooksMutating("bash", { command: "git status" })).toBe(false);
    expect(toolLooksMutating("bash", { command: "git commit -am x" })).toBe(true);
  });

  test("recognizes rate limits and concurrency budget defaults", () => {
    expect(looksLikeRateLimit("HTTP 429 too many requests")).toBe(true);
    expect(looksLikeRateLimit("syntax error")).toBe(false);
    const previous = process.env["MAMACHI_MAX_CONCURRENT_AGENTS"];
    delete process.env["MAMACHI_MAX_CONCURRENT_AGENTS"];
    expect(maxConcurrentAgents()).toBe(4);
    process.env["MAMACHI_MAX_CONCURRENT_AGENTS"] = "2";
    expect(maxConcurrentAgents()).toBe(2);
    if (previous === undefined) delete process.env["MAMACHI_MAX_CONCURRENT_AGENTS"];
    else process.env["MAMACHI_MAX_CONCURRENT_AGENTS"] = previous;
  });
});
