import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { policyHookCommand, policyHookFlag } from "../src/policy-hook.ts";

const daemonEntry = resolve(import.meta.dir, "../src/daemon.ts");

/// Runs the hook exactly as a coding CLI would: this binary, in hook mode, with
/// the payload on stdin and the policy service in the environment.
async function runHook(
  payload: string,
  environment: Record<string, string>,
): Promise<{ stdout: string; exitCode: number }> {
  const child = Bun.spawn([process.execPath, daemonEntry, policyHookFlag], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...environment },
  });
  child.stdin.write(payload);
  await child.stdin.end();
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { stdout, exitCode };
}

function denied(stdout: string): boolean {
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecision?: string } };
  return parsed.hookSpecificOutput?.permissionDecision === "deny";
}

describe("the policy hook command", () => {
  test("passes the entry script when run from the Bun runtime", () => {
    const command = policyHookCommand("/opt/homebrew/bin/bun", "/repo/packages/core/src/daemon.ts");
    expect(command).toBe(`"/opt/homebrew/bin/bun" "/repo/packages/core/src/daemon.ts" "${policyHookFlag}"`);
  });

  test("omits the script for the packaged single-file daemon", () => {
    const command = policyHookCommand("/Applications/Mamachi.app/Contents/Resources/mamachi-daemon", "/whatever");
    expect(command).toBe(`"/Applications/Mamachi.app/Contents/Resources/mamachi-daemon" "${policyHookFlag}"`);
  });

  test("recognizes a Windows Bun runtime, so the script is not dropped there", () => {
    const command = policyHookCommand("C:\\Users\\me\\.bun\\bin\\bun.exe", "C:\\repo\\daemon.ts");
    expect(command).toContain("C:\\repo\\daemon.ts");
  });

  test("quotes every part so paths containing spaces survive either shell", () => {
    const command = policyHookCommand("/Applications/My App/mamachi-daemon", "/x");
    expect(command).toBe(`"/Applications/My App/mamachi-daemon" "${policyHookFlag}"`);
  });
});

describe("the policy hook subprocess", () => {
  test("forwards the payload and echoes the policy verdict", async () => {
    // One record so TypeScript does not narrow these to `null` across the handler.
    const observed: { received: unknown; authorization: string | null } = {
      received: null,
      authorization: null,
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        observed.authorization = request.headers.get("authorization");
        observed.received = await request.json();
        return Response.json({});
      },
    });
    try {
      const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "pwd" }, tool_use_id: "call-1" });
      const result = await runHook(payload, {
        MAMACHI_POLICY_URL: `http://127.0.0.1:${server.port}/authorize`,
        MAMACHI_POLICY_TOKEN: "hook-token",
      });

      expect(result.exitCode).toBe(0);
      expect(observed.authorization).toBe("Bearer hook-token");
      expect(observed.received).toEqual({ tool_name: "Bash", tool_input: { command: "pwd" }, tool_use_id: "call-1" });
      // An empty object is the allow verdict, echoed verbatim.
      expect(JSON.parse(result.stdout)).toEqual({});
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("relays a denial so the agent sees the reason", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "Mamachi blocked bash: policy",
          },
        }),
    });
    try {
      const result = await runHook("{}", {
        MAMACHI_POLICY_URL: `http://127.0.0.1:${server.port}/authorize`,
        MAMACHI_POLICY_TOKEN: "hook-token",
      });
      expect(denied(result.stdout)).toBe(true);
      expect(result.stdout).toContain("Mamachi blocked bash: policy");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("fails closed when the policy service is unreachable", async () => {
    // Nothing is listening on this port.
    const result = await runHook("{}", {
      MAMACHI_POLICY_URL: "http://127.0.0.1:1/authorize",
      MAMACHI_POLICY_TOKEN: "hook-token",
    });
    expect(result.exitCode).toBe(0);
    expect(denied(result.stdout)).toBe(true);
  }, 30_000);

  test("fails closed when the service rejects the request", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("forbidden", { status: 403 }),
    });
    try {
      const result = await runHook("{}", {
        MAMACHI_POLICY_URL: `http://127.0.0.1:${server.port}/authorize`,
        MAMACHI_POLICY_TOKEN: "wrong",
      });
      expect(denied(result.stdout)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("the generated command string is executable by a shell, quoting and all", async () => {
    // The CLIs hand this string to a shell, so the quoting has to survive that —
    // testing the argv form alone would miss a quoting mistake entirely.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ viaShell: true }),
    });
    try {
      const command = policyHookCommand(process.execPath, daemonEntry);
      const child = Bun.spawn(["sh", "-c", command], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          MAMACHI_POLICY_URL: `http://127.0.0.1:${server.port}/authorize`,
          MAMACHI_POLICY_TOKEN: "hook-token",
        },
      });
      child.stdin.write(JSON.stringify({ tool_name: "Bash", tool_input: {} }));
      await child.stdin.end();
      const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);

      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toEqual({ viaShell: true });
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("fails closed when it is not configured at all", async () => {
    const result = await runHook("{}", { MAMACHI_POLICY_URL: "", MAMACHI_POLICY_TOKEN: "" });
    expect(denied(result.stdout)).toBe(true);
  }, 30_000);
});
