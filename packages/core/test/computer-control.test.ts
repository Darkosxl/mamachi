import { describe, expect, test } from "bun:test";
import {
  controlMacComputer,
  parseComputerControlRequest,
} from "../src/computer-control.ts";
import type {
  ProcessResult,
  ProcessRunOptions,
  ProcessRunner,
} from "../src/computer-control.ts";

function successful(stdout = ""): ProcessResult {
  return { exitCode: 0, stdout, stderr: "", timedOut: false };
}

describe("controlMacComputer", () => {
  test("opens legacy and arbitrary application targets without invoking a shell", async () => {
    const calls: string[][] = [];
    const run: ProcessRunner = async (argv) => {
      calls.push([...argv]);
      return successful();
    };
    const options = {
      capabilities: ["applications"] as const,
      platform: "darwin" as const,
      run,
    };

    await expect(controlMacComputer({ action: "open_chrome" }, options)).resolves.toEqual({
      status: "ok",
      action: "open_chrome",
      target: "Google Chrome",
    });
    await expect(
      controlMacComputer(
        { action: "open_application", application: 'Safari"; do shell script "touch /tmp/bad' },
        options,
      ),
    ).resolves.toMatchObject({ status: "ok", action: "open_application" });
    expect(calls).toEqual([
      ["/usr/bin/open", "-b", "com.google.Chrome"],
      ["/usr/bin/open", "-a", 'Safari"; do shell script "touch /tmp/bad'],
    ]);
  });

  test("falls through canonical aliases when the bundle lookup fails", async () => {
    const calls: string[][] = [];
    const run: ProcessRunner = async (argv) => {
      calls.push([...argv]);
      return calls.length === 3
        ? successful()
        : { exitCode: 1, stdout: "", stderr: "not found", timedOut: false };
    };

    await expect(
      controlMacComputer(
        { action: "open_application", application: "Outlook" },
        { capabilities: ["applications"], platform: "darwin", run },
      ),
    ).resolves.toEqual({
      status: "ok",
      action: "open_application",
      target: "Microsoft Outlook",
    });
    expect(calls).toEqual([
      ["/usr/bin/open", "-b", "com.microsoft.Outlook"],
      ["/usr/bin/open", "-a", "Outlook"],
      ["/usr/bin/open", "-a", "Microsoft Outlook"],
    ]);
  });

  test("inspects and activates named accessibility elements without coordinates", async () => {
    const calls: string[][] = [];
    const run: ProcessRunner = async (argv) => {
      calls.push([...argv]);
      return successful(argv[2]?.includes("outputRows") ? "AXButton\tReload\tbutton" : "ok");
    };

    await expect(
      controlMacComputer(
        { action: "inspect_ui", application: "Chrome" },
        { capabilities: ["screen_observation"], platform: "darwin", run },
      ),
    ).resolves.toEqual({
      status: "ok",
      action: "inspect_ui",
      target: "Chrome",
      output: "AXButton\tReload\tbutton",
    });
    await expect(
      controlMacComputer(
        { action: "click_ui_element", application: "Chrome", label: "Reload", role: "AXButton" },
        { capabilities: ["keyboard"], platform: "darwin", run },
      ),
    ).resolves.toEqual({
      status: "ok",
      action: "click_ui_element",
      target: "Reload",
      output: "ok",
    });
    expect(calls[0]?.[2]).toContain("entire contents of front window");
    expect(calls[0]?.[2]).toContain('attribute "AXLabel"');
    expect(calls[1]?.[2]).toContain('application process "Google Chrome"');
    expect(calls[1]?.[2]).toContain('perform action "AXPress" of candidate');
    expect(calls[1]?.[2]).toContain('attribute "AXLabel"');
  });

  test("toggles the first running supported media app", async () => {
    const calls: string[][] = [];
    const run: ProcessRunner = async (argv) => {
      calls.push([...argv]);
      const command = argv.join(" ");
      if (command.includes('application "Spotify" is running')) return successful("false");
      if (command.includes('application "Music" is running')) return successful("true");
      return successful();
    };

    await expect(
      controlMacComputer(
        { action: "media_play_pause" },
        { capabilities: ["applications"], platform: "darwin", run },
      ),
    ).resolves.toEqual({
      status: "ok",
      action: "media_play_pause",
      target: "Music",
    });
    expect(calls).toEqual([
      ["/usr/bin/osascript", "-e", 'application "Spotify" is running'],
      ["/usr/bin/osascript", "-e", 'application "Music" is running'],
      ["/usr/bin/osascript", "-e", 'tell application "Music" to playpause'],
    ]);
  });

  test("blocks disabled capabilities before launching a process", async () => {
    let called = false;
    const run: ProcessRunner = async () => {
      called = true;
      return successful();
    };

    await expect(
      controlMacComputer(
        { action: "run_shell_command", command: "echo should-not-run" },
        { capabilities: ["applications"], platform: "darwin", run },
      ),
    ).resolves.toEqual({
      status: "rejected",
      action: "run_shell_command",
      code: "capability_disabled",
      explanation: "shell computer access is disabled in Mamachi Settings",
    });
    expect(called).toBe(false);
  });

  test("runs raw shell commands only through the explicit shell capability", async () => {
    const calls: Array<{ argv: string[]; options: ProcessRunOptions | undefined }> = [];
    const run: ProcessRunner = async (argv, options) => {
      calls.push({ argv: [...argv], options });
      return successful("done");
    };

    await expect(
      controlMacComputer(
        {
          action: "run_shell_command",
          command: "printf done",
          cwd: "/tmp",
          timeoutSeconds: 7,
        },
        { capabilities: ["shell"], platform: "darwin", run },
      ),
    ).resolves.toEqual({
      status: "ok",
      action: "run_shell_command",
      target: "shell",
      output: "done",
    });
    expect(calls).toEqual([{
      argv: ["/bin/zsh", "-lc", "printf done"],
      options: { cwd: "/tmp", timeoutMs: 7_000 },
    }]);
  });

  test("builds bounded keyboard shortcuts and rejects malformed tool payloads", async () => {
    const calls: string[][] = [];
    const run: ProcessRunner = async (argv) => {
      calls.push([...argv]);
      return successful();
    };

    await expect(
      controlMacComputer(
        { action: "keyboard_shortcut", keys: ["command", "shift", "p"] },
        { capabilities: ["keyboard"], platform: "darwin", run },
      ),
    ).resolves.toMatchObject({ status: "ok", action: "keyboard_shortcut" });
    expect(calls[0]?.[2]).toBe(
      'tell application "System Events" to keystroke "p" using {command down, shift down}',
    );
    expect(() =>
      parseComputerControlRequest({ action: "pointer_click", x: 1, y: 2, surprise: true })
    ).toThrow("does not accept surprise");
  });
});

test("a targeted UI action bounds its accessibility scan", async () => {
  const calls: string[][] = [];
  const run = async (argv: readonly string[]): Promise<ProcessResult> => {
    calls.push([...argv]);
    return { exitCode: 0, stdout: "AXButton: New Note", stderr: "", timedOut: false };
  };

  const result = await controlMacComputer(
    { action: "click_ui_element", application: "Notes", label: "New Note" },
    { capabilities: ["keyboard"], platform: "darwin", run },
  );
  expect(result.status).toBe("ok");

  const script = calls[0]?.[2] ?? "";
  // `entire contents` of a real window is thousands of nodes at six Apple
  // Events reads each. Unbounded, the script outlives its timeout and the
  // action reports "timed out" instead of "not found".
  expect(script).toContain("entire contents of front window");
  expect(script).toContain("set scannedCount to 0");
  expect(script).toContain("exit repeat");
  // Hitting the bound must be distinguishable from a genuine miss, so the
  // caller knows to narrow the search rather than assume the element is gone.
  expect(script).toContain("narrow the search with an application or role");

  // The read-only inspector was already bounded; the two must not drift.
  await controlMacComputer(
    { action: "inspect_ui", application: "Notes" },
    { capabilities: ["screen_observation"], platform: "darwin", run },
  );
  expect(calls[1]?.[2] ?? "").toContain("exit repeat");
});

test("keyboard actions reach the application the caller named", async () => {
  const scripts: string[] = [];
  const run = async (argv: readonly string[]): Promise<ProcessResult> => {
    scripts.push(argv[2] ?? "");
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };

  const targeted = await controlMacComputer(
    { action: "keyboard_shortcut", application: "Notes", keys: ["command", "n"] },
    { capabilities: ["keyboard"], platform: "darwin", run },
  );
  // Without focusing the target first, the keystroke lands on whatever is
  // frontmost — usually Mamachi's own overlay — and still exits 0, so the
  // action reports success while nothing happened in the target application.
  expect(scripts[0]).toContain('application process "Notes"');
  expect(scripts[0]).toContain("set frontmost of targetProcess to true");
  expect(scripts[0]).toContain("keystroke");
  // The result must name the application, not a generic "keyboard", so a
  // caller can tell where the keystroke went.
  expect(targeted).toMatchObject({ status: "ok", target: "Notes" });

  await controlMacComputer(
    { action: "type_text", application: "Notes", text: "exposure" },
    { capabilities: ["keyboard"], platform: "darwin", run },
  );
  expect(scripts[1]).toContain("set frontmost of targetProcess to true");

  // No application named means "the current window" — a legitimate request
  // that must not be redirected anywhere.
  await controlMacComputer(
    { action: "key_press", key: "escape" },
    { capabilities: ["keyboard"], platform: "darwin", run },
  );
  expect(scripts[2]).not.toContain("set frontmost of targetProcess to true");
  expect(scripts[2]).toContain("System Events");
});

test("a targeted UI action falls back to a partial label match", async () => {
  const scripts: string[] = [];
  const run = async (argv: readonly string[]): Promise<ProcessResult> => {
    scripts.push(argv[2] ?? "");
    return { exitCode: 0, stdout: "AXButton (partial match): New Note", stderr: "", timedOut: false };
  };

  await controlMacComputer(
    { action: "click_ui_element", application: "Notes", label: "New Note" },
    { capabilities: ["keyboard"], platform: "darwin", run },
  );
  const script = scripts[0] ?? "";
  // An exact label is a guess about someone else's interface, and it is wrong
  // the moment the system runs in another language — macOS in Turkish labels
  // the same control "Yeni Not". Exact still wins when it exists.
  expect(script).toContain("set fallbackCandidate to missing value");
  expect(script).toContain('candidateName contains "New Note"');
  expect(script).toContain("if fallbackCandidate is not missing value then");
  const exactIndex = script.indexOf('candidateName is "New Note"');
  const partialIndex = script.indexOf('candidateName contains "New Note"');
  expect(exactIndex).toBeGreaterThan(-1);
  expect(exactIndex).toBeLessThan(partialIndex);
});
