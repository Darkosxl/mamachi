# Mamachi

**A local-first, voice-first coordination layer for coding agents.**

Mamachi lets you talk to your machine about repository work while a real coding
agent — [Oh My Pi](https://www.npmjs.com/package/@oh-my-pi/pi-coding-agent),
[Codex CLI](https://github.com/openai/codex), or
[Claude Code](https://docs.anthropic.com/en/docs/claude-code) — does the actual
coding. A realtime speech model handles the conversation. A deterministic local
daemon owns task state, permissions, and evidence. The two never mix.

Everything runs on your Mac. Your source never leaves it except through the
coding agent you already use, to the provider you already pay.

> **Status: pre-1.0.** The full loop works end to end and is dogfooded daily,
> but there are no signed release binaries yet — you build it yourself.
> See [`docs/status.md`](docs/status.md) for an honest capability matrix,
> including the parts of the design that are not implemented.

---

## Why this exists

Every coding agent couples conversation to its coding loop. You ask a question,
the loop stops. You want a status update, you read a tool trace. You change your
mind mid-task, you interrupt and lose the thread.

Mamachi splits those concerns apart:

```mermaid
flowchart LR
  U[You] <--> V[Voice model<br/>conversation only]
  V <--> C[Controller<br/>authoritative state]
  C <--> A[Coding agent<br/>OMP / Codex / Claude]
  A <--> R[(Your repository)]
  C --> O[Passive observer<br/>read-only, no tools]
  O --> C
```

- The **voice model** optimizes for low-latency conversation. It has no shell,
  no filesystem, no git, no edit tools. It cannot code, and it is told so twice
  in its own instructions.
- The **coding agent** optimizes for correct repository work and keeps running
  while you talk about something else.
- The **controller** is the only thing that can change task state. Model prose
  never does. Completion requires persisted evidence, not a claim.
- The **passive observer** turns bounded evidence into readable progress. It is
  structurally incapable of calling a tool or mutating state.

The practical result: you can ask "what's it doing?" and get an answer grounded
in what actually happened on disk, while the coding agent never pauses to answer
you.

---

## How we use it internally

Mamachi is not a replacement for Codex, Claude Code, or OMP. We still drive
those CLIs directly when we want to sit in a terminal and watch a diff land.

Mamachi is what we reach for when we *don't* want to sit there:

- **Dispatch without context-switching.** Describe a change out loud while
  reviewing something else. The task is queued against a pinned repository with
  an immutable identity; you keep your editor focus.
- **One agent per repository, several at once.** Each repository runs at most
  one mutating agent, so two agents never race in the same working tree — but
  different repositories run in parallel, and you can talk to any of them.
  Requests for a busy repository stack up in a queue you can reorder by voice.
  Substantive coding work automatically jumps ahead of queued research and
  lookup tasks.
- **Several repositories in one turn.** Repositories you select stay
  registered, so "add the same rate limiter to the API and the worker" becomes
  one task per repository, each running its own agent against its own
  acceptance criteria.
- **Delivery you choose.** A task stops at verified working-tree edits by
  default; ask for a commit, or for a pull request, and the agent branches,
  commits, pushes, and opens it — with the push and the PR each raising their
  own permission card.
- **Status without trace-reading.** "How's it going" returns phase, changed
  files, verification state, and evidence for every running agent — derived
  from the event log, not from the model's memory of what it said earlier.
- **Course correction that doesn't corrupt the run.** A consequential amendment
  pauses at the next safe tool boundary, records a new versioned task spec, and
  resumes the *same* backend session under it. Prior revisions are preserved.
- **Answering the coder.** When the agent asks a question, Mamachi relays it
  verbatim and will only forward an answer copied verbatim from your actual
  turn — no paraphrase, no invented reassurance.
- **Delegated lookups.** `inspect_workspace` and `research_web` spawn read-only
  fast tasks so "what does this module do" doesn't consume the mutating slot.

What we deliberately do *not* use it for: unattended work. Mamachi never
switches branches, publishes, deploys, or opens a PR unless the accepted task
explicitly authorizes that exact effect. Commits likewise require an explicit
task constraint; ordinary work edits the working tree and stops.

---

## Where this is going

Near-term direction, roughly in order:

1. **Published, clean-machine releases.** Versioned Developer ID packaging,
   notarization, icons, checksums, and a manual update policy are implemented;
   production-provider and fresh-machine acceptance remain release gates.
2. **Editor-neutral clients.** The protocol is already editor-agnostic and
   codegen'd; the VS Code extension is just the first consumer.
3. **External-backend live steering.** Codex and Claude sessions persist and
   resume, but in-turn `askCoder` / `steer` / `followUp` remain OMP-only.
4. **More backends and more engines.** Both are documented extension points —
   see [`CONTRIBUTING.md`](CONTRIBUTING.md).

Explicit non-goals: Windows/Linux clients, cloud workspaces, hosted accounts or
billing, multiple simultaneous mutating jobs, automatic branches/commits/PRs,
always-on background recording, and active reviewer agents that steer the coder
behind your back.

---

## Repository layout

| Path | What it is |
|---|---|
| `packages/protocol/` | Canonical JSON Schemas for every command and event, plus generated TypeScript and Swift bindings. Hand-written duplicate DTOs are prohibited. |
| `packages/core/` | The Bun/TypeScript daemon: controller, SQLite event store, policy, evidence gate, observer, workspace guard, voice bridges, coding-agent runners. |
| `apps/macos/` | SwiftUI menu-bar app: overlay, task drawer, audio, Keychain, onboarding, daemon supervision, packaging. |
| `apps/vscode/` | VS Code extension for workspace identity and *explicit* editor context capture. |
| `docs/` | [Architecture](docs/ARCHITECTURE.md), [product requirements](docs/product-requirements.md), [status](docs/status.md). |

---

## Requirements

- **macOS 14.0+** (Sonoma) for the app
- **Bun 1.3.14+**
- **Swift 6.0 toolchain** (Xcode 16+) for the macOS app
- At least one authenticated coding agent: `omp`, `codex`, or `claude`
- An **OpenAI API key** for voice. The cascade engine additionally needs an
  **ElevenLabs API key**.

Coding credentials are optional: Mamachi reuses your existing CLI logins and
never copies their tokens.

---

## Quick start

```bash
bun install
bun run typecheck
bun run test
```

### Run the daemon headless

```bash
bun run daemon
```

It prints a single JSON line on stdout — `{"type":"mamachi.ready","port":…,"token":…}` —
and serves `ws://127.0.0.1:47821/ws` behind `Authorization: Bearer <token>`.
State lands in `.mamachi/demo.sqlite` under the working directory. Copy
[`.env.example`](.env.example) to `.env` to override any of that.

There is also a scripted state-machine walkthrough with no providers attached:

```bash
bun run demo
```

### Build and run the macOS app

```bash
bun run macos:build      # → apps/macos/dist/Mamachi.app
bun run macos:run        # build, then open
```

The build compiles the Swift app, bundles the VS Code extension, compiles the
daemon into a single Bun executable, assembles the bundle, and signs it.

> **Sign with a persistent identity if you can.** In the default `auto` mode the
> script picks up a Developer ID or Apple Development identity automatically. If
> it finds neither, it warns and ad-hoc signs — and because an ad-hoc rebuild
> changes the code hash, macOS will re-prompt for Keychain access to
> `com.mamachi.app` items on every single rebuild.

```bash
MAMACHI_SIGN_MODE=developer-id \
MAMACHI_SIGN_IDENTITY="Developer ID Application: …" \
  bun run macos:build
```

### Updates

Mamachi has no background updater and makes no update-check requests. Until
signed binaries are published, update manually: fetch the desired tagged
revision, rebuild with `bun run macos:build`, quit Mamachi, and replace the old
application bundle. State and credentials remain in Application Support and the
Keychain, outside the bundle.

Published archives will include a sibling `.sha256` file. Verify one before
installing with `shasum -a 256 -c Mamachi-<version>-macos.zip.sha256`.

Maintainers create the signed, notarized archive and checksum in one command:

```bash
MAMACHI_SIGN_IDENTITY="Developer ID Application: …" \
MAMACHI_NOTARY_PROFILE="mamachi-notary" \
  bun run macos:release
```

### First run

Onboarding walks through microphone, notifications, Accessibility, VS Code,
the voice credential, and the coding backend. It will not let you finish without
a working coding agent, and it can install the bundled VS Code extension for you.

The wake gesture defaults to the **Fn / Globe** key: double-tap for hands-free,
hold for push-to-talk, tap again to barge in or sleep the mic. Bare modifiers
were chosen because they keep working under terminal Secure Keyboard Entry,
where combo hotkeys are swallowed. **⌥Space** is the fallback and needs no
Accessibility permission.

If macOS has the Globe key bound to emoji, input-source switching, or dictation,
Settings detects it and links straight to the relevant System Settings pane.

---

## How a task actually flows

1. You speak. The voice model collects intent — it never dispatches from
   hypotheticals or side conversation.
2. `submit_task` creates a durable task pinned to a repository identity and
   returns immediately. The coding agent starts independently; the voice model
   stays free to talk.
3. Every tool the agent runs passes through a risk policy *before* it executes.
   Routine work proceeds; destructive, publishing, deploying, purchasing, or
   out-of-repository effects raise a visual approval card; credential access and
   catastrophic commands are hard-rejected and recorded.
4. A workspace guard fingerprints the tree, tracks who wrote what, and blocks
   the agent from overwriting files you were already editing.
5. Each tool call becomes an evidence row. Completion requires persisted
   evidence from *that run*, and if any file changed, a successful verification
   command must have run *after* the last change. Otherwise the completion is
   rejected as `verification_incomplete`.
6. You get a spoken brief with the result, the verification, the caveat, and
   what to review. The drawer shows changed files, evidence, revisions, and
   deep links into VS Code.

Crash in the middle? On restart the run is marked interrupted, the recovery
boundary is recorded, the task lands `paused`, and nothing resumes until you
say so. An unknown in-flight tool call is never replayed.

---

## Privacy

- Raw microphone audio is never persisted.
- Text transcripts stay local and are bounded to 30 days, 1,000 entries, and
  1 MB of text; you can clear them immediately at any time.
- Event payloads, commands, artifacts, evidence, observer notes, memories,
  queued briefs, and native transcripts are AES-256-GCM encrypted at rest,
  bound per row and column. The app uses a Keychain-backed key; a headless
  daemon creates a private persistent key beside its SQLite file unless
  `MAMACHI_ALLOW_PLAINTEXT=1` is explicitly set.
- Credentials live in the macOS Keychain or their coding CLI's own login store.
  Known secrets are removed before children spawn; external backends receive no
  unrelated provider keys.
- Diagnostics export is preview-first and allowlisted: no source, no
  transcripts, no prompts, no tool arguments, no credentials, no audio.
- The daemon accepts editor *metadata* by default. File contents, selections,
  diagnostics, and terminal excerpts cross over only on an explicit capture.

See [`SECURITY.md`](SECURITY.md) for the threat model and how to report issues.

---

## Contributing

Yes, please. [`CONTRIBUTING.md`](CONTRIBUTING.md) documents the three sanctioned
extension points — **a new coding backend**, **a new voice engine**, **a new
editor client** — with the exact files to touch for each, plus the protocol
codegen rules you must follow.

Start with [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). It is written for
someone who has never opened this repo.

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

---

## License

[MIT](LICENSE). Third-party notices for components redistributed inside the
macOS bundle are in `apps/macos/Resources/THIRD_PARTY_NOTICES.txt`.
