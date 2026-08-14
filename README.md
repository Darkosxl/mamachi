# Mamachi

**A local-first, voice-first coordination layer for coding agents.**

Mamachi lets you talk to your machine about repository work while a real coding
agent — [Oh My Pi](https://www.npmjs.com/package/@oh-my-pi/pi-coding-agent),
[Codex CLI](https://github.com/openai/codex), or
[Claude Code](https://docs.anthropic.com/en/docs/claude-code) — does the actual
coding. A realtime speech model handles the conversation. A deterministic local
daemon owns task state, permissions, and evidence. The two never mix.

Everything runs on your own machine. Your source never leaves it except through
the coding agent you already use, to the provider you already pay. The full
voice experience is the macOS menu-bar app; Windows and Linux get the same daemon
driven by a [terminal client](#windows-and-linux-terminal-client).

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
- **Queue depth.** One mutating job runs at a time *per repository*. Register
  several repositories and their agents run concurrently; a second request
  against a repository that is already busy stacks up in a queue you can reorder
  by voice. Substantive coding work automatically jumps ahead of queued research
  and lookup tasks.

- **Several repositories at once.** `add`/*Add Repositories* registers each
  checkout you want in play. Dispatch into each by name and they proceed in
  parallel — including landing changes and opening a pull request in each one,
  every publishing step still gated by its own approval card.
- **Status without trace-reading.** "How's it going" returns phase, changed
  files, verification state, and evidence — derived from the event log, not from
  the model's memory of what it said earlier.
- **Course correction that doesn't corrupt the run.** A consequential amendment
  pauses at the next safe tool boundary, records a new versioned task spec, and
  resumes the *same* backend session under it. Prior revisions are preserved.
- **Answering the coder.** When the agent asks a question, Mamachi relays it
  verbatim and will only forward an answer copied verbatim from your actual
  turn — no paraphrase, no invented reassurance.
- **Delegated lookups that run *while* it codes.** `inspect_workspace` and
  `research_web` spawn read-only tasks that hold no lane, so "what does this module
  do" is answered by a second agent working alongside the one making changes,
  instead of queueing behind it. Read-only is enforced by policy, not requested in
  prose: a write, a publish, or a read outside the repository is rejected outright
  rather than raising an approval card, because you cannot safely approve a second
  agent writing the tree the first one is editing. Lookups have their own small
  budget (`MAMACHI_MAX_CONCURRENT_LOOKUPS`, default 2) so answering a question can
  never be blocked by the coding work it is about.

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
   codegen'd; the VS Code extension and the terminal client are the first two
   consumers. A native Windows voice client (audio capture, overlay) is still
   open.
3. **In-turn external steering.** Steering now reaches every backend, but Codex
   and Claude apply it at the next turn boundary on the same session rather than
   mid-turn, because neither CLI exposes an input channel while a turn runs.
4. **More backends and more engines.** Both are documented extension points —
   see [`CONTRIBUTING.md`](CONTRIBUTING.md).

Explicit non-goals: cloud workspaces, hosted accounts or billing, *two agents
mutating one working tree*, automatic branches/commits/PRs, always-on background
recording, and active reviewer agents that steer the coder behind your back.

---

## Repository layout

| Path | What it is |
|---|---|
| `packages/protocol/` | Canonical JSON Schemas for every command and event, plus generated TypeScript and Swift bindings. Hand-written duplicate DTOs are prohibited. |
| `packages/core/` | The Bun/TypeScript daemon: controller, SQLite event store, policy, evidence gate, observer, workspace guard, voice bridges, per-repository coding-agent runner pool, and the cross-platform terminal client. |
| `apps/macos/` | SwiftUI menu-bar app: overlay, task drawer, audio, Keychain, onboarding, daemon supervision, packaging. |
| `apps/vscode/` | VS Code extension for workspace identity and *explicit* editor context capture. |
| `docs/` | [Architecture](docs/ARCHITECTURE.md), [product requirements](docs/product-requirements.md), [status](docs/status.md), [multi-agent changes](docs/multi-agent-changes.md), [live provider tests](docs/live-provider-tests.md). |

---

## Requirements

- **macOS 14.0+** (Sonoma) for the app
- **Bun 1.3.14+**
- **Swift 6.0 toolchain** (Xcode 16+) for the macOS app
- At least one authenticated coding agent: `omp`, `codex`, or `claude`
- A voice credential for whichever engine you pick: an **OpenAI API key** for
  the `realtime` engine, an OpenAI **and** **ElevenLabs** key for `cascade`, or an
  **xAI API key** for `grok`.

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

### Work in several repositories at once

Mamachi runs **one mutating agent per repository**, concurrently. The working
tree is the contended resource, so two agents never share one checkout, while
agents in different checkouts cannot interfere with each other.

Register each repository you want in play — in the app under *Add Repositories*,
or from the terminal client:

```
add ~/code/api
add ~/code/web
do ~/code/api Add a retry to the payments client
do ~/code/web  Surface the retry state in the dashboard
agents
```

Both dispatches start immediately in their own lanes. A second task aimed at a
repository that is already busy queues behind that repository's agent and starts
the moment it frees. Each repository lands its own changes and opens its own pull
request; `git push` and `gh pr create` still raise an approval card per
repository, so nothing is published without you.

**Two agents on one repository.** A lane is one *working tree*, so a git worktree
is a second lane for the same repository — which is how you parallelise work in a
single repo:

```
worktree retry-logic          # adds a worktree on a new branch, and registers it
agents
```

In the app that is *Add Worktree…*, or say "spin up a second agent on this repo".
Worktrees are created as siblings of the main checkout, never nested inside it.

**One change across several repositories.** For work that spans repos — altering
an API and updating the client that calls it — the voice tool
`submit_linked_tasks` dispatches one task per repository under a shared change id.
They run in parallel, each agent is told which sibling repositories belong to the
same change, and `get_link_group` reports whether the whole change has landed,
including each repository's pull request.

Pull-request URLs are read back out of recorded evidence — `gh pr create` prints
them — so Mamachi never claims a pull request exists on a model's word. Once at
least two repositories have one, `link_pull_requests` comments each pull request
with links to its siblings. That comment is an external publication, so it is
dispatched as a task and raises its own approval card rather than being posted
behind your back.

**Concurrency budget.** Lanes stop two agents sharing a checkout, but every live
agent is another coding process and another provider stream on one account, so
total concurrency is capped (default 3, `MAMACHI_MAX_CONCURRENT_AGENTS`).
Registering twenty repositories does not start twenty agents. The budget counts
agents that are actually running: a task parked on an approval card keeps its lane
but frees its budget, so queued work elsewhere proceeds. A transient provider rate
limit is waited out and the run resumes on any backend, rather than failing a run
you would have to redo; a limit that will not clear on its own — spent quota,
billing, a plan ceiling — still fails immediately and says so.

### Windows and Linux terminal client

The daemon is portable Bun/TypeScript. Everything platform-bound lives in the
macOS app (overlay, audio capture, Keychain, wake gesture) or behind the
computer-control tools, which reject with `unsupported_platform` off macOS. The
policy hook the coding CLIs call is the daemon's own binary rather than a shell
pipeline, so tool authorization works the same on every platform — that matters
because the hook fails closed, and a hook that cannot run would deny every tool
call. So off-macOS you run the daemon and drive it in text mode:

```bash
bun run daemon      # in one terminal
bun run client      # in another
```

The client speaks the same authenticated WebSocket protocol as the Swift app and
needs no native audio stack. It finds the daemon through
`MAMACHI_CONNECTION_PATH`, or `MAMACHI_PORT` plus `MAMACHI_TOKEN`. Type `help`
for the command list. Voice input and the overlay remain macOS-only.

### Choosing a voice engine

Pick the engine in Settings → Voice, or during onboarding: `realtime` (OpenAI
speech-to-speech), `cascade` (ElevenLabs STT → GPT-5.5 → ElevenLabs TTS), or
`grok` (xAI's Grok Voice Agent, `grok-voice-latest`). Each engine asks only for
its own provider's key — Grok needs an xAI key and does not use an OpenAI one —
and stores it in the Keychain like the others.

Grok's realtime API is OpenAI-compatible, so it reuses the same bridge against
`wss://api.x.ai/v1/realtime`. Headless, set `XAI_API_KEY`; override the model with
`MAMACHI_GROK_MODEL` and the voice (`ara`, `rex`, `sal`, `eve`, `leo`) with
`MAMACHI_GROK_VOICE`.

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
   returns immediately. It starts at once if that repository's lane is free,
   otherwise it queues behind that repository's agent. The coding agent starts
   independently; the voice model stays free to talk.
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
