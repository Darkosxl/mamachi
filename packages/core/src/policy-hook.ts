/// The PreToolUse hook Codex and Claude invoke before every tool call.
///
/// This used to be a POSIX shell one-liner calling `/usr/bin/curl`. That works on
/// macOS and nowhere else: on Windows the hook shell is `cmd.exe`, `$(...)` and
/// `$VAR` are not expanded, and `/usr/bin/curl` does not exist. Because the hook
/// **fails closed**, that did not degrade gracefully — every tool call would have
/// been denied, making the coding backends unusable off macOS.
///
/// Running the daemon's own binary instead removes the shell and the curl
/// dependency, so the same code path serves every platform.
const failClosed = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "Mamachi policy service was unavailable; the tool was blocked",
  },
});

export const policyHookFlag = "--mamachi-policy-hook";

/// Shell command string the coding CLIs are configured with.
///
/// Both CLIs take a *command line*, so it has to be quoted for whatever shell they
/// use. Double quotes are honoured by `sh` and `cmd.exe` alike, which is what makes
/// one form work on both.
///
/// When the daemon runs from source `execPath` is the Bun runtime, so the entry
/// script must be passed too; in the packaged app the daemon is compiled into a
/// single-file executable that needs only the flag.
export function policyHookCommand(execPath: string, mainScript: string): string {
  const runtime = /(?:^|[\\/])bun(?:\.exe)?$/i.test(execPath);
  const parts = runtime ? [execPath, mainScript, policyHookFlag] : [execPath, policyHookFlag];
  return parts.map((part) => `"${part}"`).join(" ");
}

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/// Forwards the CLI's hook payload to the local policy service and echoes its
/// verdict. Any failure — unreachable service, missing configuration, bad response
/// — prints the deny verdict, because a tool call must never proceed unchecked.
export async function runPolicyHook(): Promise<void> {
  try {
    const url = process.env["MAMACHI_POLICY_URL"];
    const token = process.env["MAMACHI_POLICY_TOKEN"];
    if (!url || !token) {
      process.stdout.write(failClosed);
      return;
    }
    const body = await readStdin();
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(35_000),
    });
    if (!response.ok) {
      process.stdout.write(failClosed);
      return;
    }
    process.stdout.write(await response.text());
  } catch {
    process.stdout.write(failClosed);
  }
}
