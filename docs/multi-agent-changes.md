# Multi-agent, multi-repository, and portability changes

A guide for developers reviewing or extending this work. It explains *why* each
change is shaped the way it is, not just what changed — the reasoning is the part
that is expensive to reconstruct from a diff.

**Scope:** 17 commits, 59 files, +5,676 / −253. Tests 134 → 201.

Read [`ARCHITECTURE.md`](./ARCHITECTURE.md) first if you have not; this document
assumes its vocabulary (controller, runs, evidence gate, workspace guard).

---

## 1. The one idea everything rests on

The two headline requirements — run multiple agents, and work in multiple
repositories at once — are **the same requirement**: more than one concurrent
mutating run. Building two mechanisms for one problem would have doubled the
invariants to reason about.

So the single global slot became **one lane per working tree**:

```ts
// before                              // after
activeTaskId: string | null            lanes: Map<string, string>  // repositoryId → taskId
```

The lane is keyed by working tree because **that** is the contended resource, not
the daemon. Two agents in one checkout would overwrite each other; agents in
different checkouts cannot interfere at all. Bounding concurrency there means no
new locking, no coordination protocol, and a rule you can state in one sentence.

Three consequences fall out for free:

- Multiple repositories run concurrently — each is its own lane.
- A git worktree is *also* its own lane, because lanes are keyed by path. That is
  how one repository hosts several agents, with no scheduler changes.
- A read-only task can be scheduled *outside* the lanes entirely, because it
  cannot collide with anything.

### Why every pre-existing test kept passing

`snapshot.activeTaskId` was retained as a derived value — the most recently
claimed lane. Single-repository behaviour is bit-identical, so the 134 existing
tests passed unchanged with no fixture rewrites. New state is additive
(`snapshot.lanes`, `snapshot.readOnlyRuns`).

This is worth copying as a technique: when replacing a scalar with a collection,
keep the scalar as a projection and the blast radius collapses.

**Files:** [`domain.ts`](../packages/core/src/domain.ts),
[`controller.ts`](../packages/core/src/controller.ts)

---

## 2. Scheduling

### Lane admission

`#admitQueuedEvents` starts every queued task whose lane is free, in queue order,
computing occupancy locally because the events are produced *before* any of them
is applied. It takes three hints:

| Hint | Meaning |
|---|---|
| `extraTasks` | Task created by this same decision, not yet in `#state` |
| `freeing` | Lanes released by earlier events in this decision |
| `releasingRuns` | Tasks whose *run* ends here but which keep their lane |

`releasingRuns` exists because of the concurrency budget below — a paused task
keeps its lane but stops consuming budget, and both facts are true mid-decision
before any event lands.

### Concurrency budget

Lane exclusivity bounds correctness, not load. Twenty registered repositories
would otherwise mean twenty child processes and twenty provider streams on one
account. Two independent budgets:

- `maxConcurrentAgents` (default 3) — mutating agents.
- `maxConcurrentReadOnlyAgents` (default 2) — lookups.

They are separate **in both directions** on purpose: answering "what does this
module do" must never be blocked by the coding work it is about, and a burst of
lookups must never starve the coder.

The budget counts only lanes with a **live run**. A task parked on an approval card
keeps its lane reserved for its own resume but frees its budget, because its
process is gone. Making that true required calling admission on the five paths
that end a run without ending the task (safe-boundary pause, coder question,
approval request, workspace conflict, rejected approval). A test asserted the
property first and caught that budget was only reclaimed at the next *finish* —
the guarantee is now the one the code claims.

### Recovery

`recoverAfterRestart` interrupts and pauses **every** lane, not whichever task
happened to own the global slot. An unknown in-flight tool call is still never
replayed.

---

## 3. Running the agents

`CodingRunner` and the backend runners beneath it are single-task by construction:
one child process, one session, one `#taskId`. Rather than make ~2,100 lines
re-entrant, [`coding-runner-pool.ts`](../packages/core/src/coding-runner-pool.ts)
puts a pool in front and routes by task. The runners are untouched.

Pool keys:

- Mutating task → `repositoryId`, reused by the next task in that lane.
- Read-only task → `read-only:<taskId>`, **retired on completion**.

The read-only key is not a detail. Keying a lookup by repository would have reused
— and torn down — the coding agent's own child process, since the pool disposes
and replaces per key. Per-task keys are also why they must be retired, or you
accumulate one runner per lookup.

---

## 4. Read-only tasks: enforced, not requested

`spec.mode === "read_only"` claims no lane and runs beside the repository's agent.

The safety of that concurrency rests **entirely** on read-only actually being
read-only. The delegated-lookup specs already carried a prose constraint
("Read-only inspection; do not modify workspace files") — and in live testing a
real model ignored it and attempted to write twice. Only the structural check
stopped it.

So it is enforced in `assessToolCall`. A read-only task gets exactly the automatic,
non-mutating subset; a write, publish, deploy, or out-of-repository read is
**rejected outright, never raised as an approval card**. That distinction is
deliberate: a user cannot meaningfully approve a second agent writing the tree the
first one is editing, so offering the choice would be worse than refusing.

`toolMayMutate` is exported from the workspace guard and used by both it and the
policy, so write-detection and write-attribution cannot drift apart.

**Files:** [`policy.ts`](../packages/core/src/policy.ts),
[`workspace-guard.ts`](../packages/core/src/workspace-guard.ts)

---

## 5. Worktrees

Because lanes are keyed by path, a linked worktree is already a second lane. The
missing pieces were creating one and getting commits right inside it.

The subtle part: in a linked worktree `.git` is a **file**, and a commit writes to
the worktree's own git directory *and* the main repository's shared object/ref
store — both outside the working tree. The runner previously granted
`<repositoryId>/.git` as the sole writable root, which in a worktree is that file,
so a commit-authorizing task would have been sandboxed out of committing.
`gitWritableRoots` resolves both real directories from `git rev-parse`; the test
performs an actual commit inside a worktree to prove it.

Worktrees are created as siblings of the main checkout — nesting one inside the
repository would put one agent's tree inside another's.

**File:** [`worktree.ts`](../packages/core/src/worktree.ts)

---

## 6. Cross-repository changes

`spec.linkGroupId` ties tasks that form one change. `submit_linked_tasks`
dispatches one per repository; two entries targeting the same repository are
refused rather than silently queued, which is what "linked" would otherwise
degrade into.

Sibling awareness rides in the accepted spec's **constraints**, so it reaches the
coding agent through the existing prompt path with **no runner changes at all**.

Pull-request URLs are recovered from recorded evidence (`gh pr create` prints them,
and that output lands in evidence), never from a model claiming a PR exists — a
failed `gh pr create` records nothing. `link_pull_requests` then comments each PR
with links to its siblings by **dispatching a task**, not by calling `gh` from the
daemon: a comment is an external publication and must pass the same approval card
as any other.

**File:** [`pull-request.ts`](../packages/core/src/pull-request.ts)

---

## 7. Steering every backend

`askCoder` / `steer` / `followUp` returned `false` for Codex and Claude, so whether
you could talk to a running agent depended on which backend you had picked.

OMP is embedded and steers its live session in-turn. Codex and Claude are driven
non-interactively: each process reads its prompt from stdin **once**, and neither
CLI's hook contract carries text *into* a running turn — the PreToolUse rendezvous
can only allow or deny. Smuggling a clarification in as a denial reason was
possible and rejected: it burns a legitimate tool call and kills the process anyway.

Instead, steering queues a `TurnContinuation` delivered as the next turn's prompt
on the same persisted session. Wrappers mirror the OMP runner's wording so a
clarification means the same thing everywhere.

Three timing details that are easy to get wrong:

1. A follow-up is delivered **before completion is reported**, so a queued addition
   cannot be lost by the task finishing first.
2. A steer also kills the process at its next boundary. That makes the exit code
   non-zero, so the steering check must sit **above the error branch**, next to the
   pause checks — otherwise a steer is misreported as a failed run. The interrupted
   turn's changed files are still recorded as evidence.
3. A question is answered in the summary of the turn it is delivered *into*, not the
   one it was asked during, so the `coder.answered` relay is armed on delivery.

Also adds the `steer_coder` and `follow_up_coder` voice tools — the daemon wired
those callbacks but no tool ever called them, so both were unreachable on **every**
backend, including OMP.

---

## 8. Rate limits

Concurrent agents multiply provider load: a 429 that never appeared with one agent
becomes routine with several. A transient limit now waits a clamped, bounded delay
and resumes the same session on all three backends. Limits that will not clear on
their own — spent quota, billing, plan ceilings — are excluded and still fail fast,
since retrying those would loop and tell the user nothing.

A provider `retry-after` hint is honoured but clamped, so a hostile or malformed
hint cannot stall a lane.

**File:** [`rate-limit.ts`](../packages/core/src/rate-limit.ts)

---

## 9. Grok voice engine

xAI's Voice Agent implements OpenAI's Realtime protocol, so it needed **no new
bridge** — `RealtimeBridge` gained `providerLabel` and `cumulativeInputTranscripts`
and is constructed against `wss://api.x.ai/v1/realtime`. The one documented
divergence is that xAI sends cumulative input transcripts on
`...input_audio_transcription.updated` rather than deltas on `.delta`; the bridge
emits only the newly added tail.

If you are adding a provider that speaks the Realtime protocol, do this rather than
writing a bridge. `CONTRIBUTING.md` now says so.

Selectable in onboarding and Settings with its own Keychain-stored xAI key. Each
engine asks only for its own provider's credential — Grok does not use an OpenAI
key.

---

## 10. Portability

The daemon is portable Bun/TypeScript, but the coding path was not. The PreToolUse
hook was a POSIX shell one-liner around `/usr/bin/curl`. On Windows the hook shell
is `cmd.exe`, `$(...)` and `$VAR` are not expanded, and that binary does not exist
— and because the hook **fails closed**, this did not degrade gracefully: every
tool call would have been denied, making both external backends unusable.

The hook now invokes the daemon's own binary with `--mamachi-policy-hook`, reading
the payload from stdin and POSTing to the loopback policy service.
`policyHookCommand` passes the entry script when `execPath` is the Bun runtime and
omits it for the packaged single-file build, quoting every part so the string
survives `sh` and `cmd.exe` alike. It is tested by **executing the generated string
through a shell**, not merely asserting its shape.

Backend discovery also looks for the `.cmd`/`.exe` shims npm creates on Windows.

[`cli-client.ts`](../packages/core/src/cli-client.ts) is a dependency-free terminal
client speaking the same authenticated WebSocket protocol as the Swift app, in text
mode, needing no native audio stack (`bun run client`).

---

## 11. Correctness and security fixes found on the way

| Fix | Why it mattered |
|---|---|
| `gh pr create` / `gh pr merge` / PR and issue comments were assessed `routine` | A pull request could be opened, merged, or commented with **no approval card**, contradicting the documented guarantee. Now `external_publication`; reading state stays automatic. |
| Drawer controls targeted the wrong agent | Pause/Resume/Cancel called `controlActiveTask`, which resolves to whichever agent started *last*. With several agents, pressing Pause on one card would have paused a different one. |
| Attention and approvals only scanned one lane | Another lane's approval card would have been unreachable, deadlocking that agent. |
| Commit sandbox broken in worktrees | See §5. |
| `MAMACHI_FAST_MODEL` missing | Fast routing serves every read-only lookup and defaulted to a model authenticating through a Codex subscription, so an API-key-only deployment had working code changes and failing lookups. |
| `ws` unhandled-error flake | Closing a server resets an open socket; without a permanent `error` listener that became an unhandled event failing whichever unrelated test was in flight. |

---

## 12. Protocol changes

Two optional `TaskSpec` fields, so existing submissions are unaffected:

```ts
mode?: "mutating" | "read_only" | null
linkGroupId?: string | null
```

Bindings are codegen'd — run `bun run --cwd packages/protocol bindings:generate`
and commit all four outputs (protocol TS + Swift, VS Code TS, macOS Swift).
`bun run protocol:check` fails on drift. No new commands or events were added.

---

## 13. Invariants

`assertStateInvariants` runs after **every** event. New rules:

- Each lane holder targets the repository whose lane it holds, holds at most one
  lane, and is not simultaneously queued.
- A **mutating** task with a live run must hold its lane.
- A **read-only** task with a live run must be in `readOnlyRuns` and must *not*
  hold a lane.
- Everything in `readOnlyRuns` exists, is read-only, and is in a live state.

If you add scheduling behaviour, add the invariant first. Two of the bugs above
were caught by an invariant or a test written ahead of the fix.

---

## 14. Testing

`bun test` is offline and deterministic — mock servers, injected clocks, process
seams. Keep it that way; nothing in it may touch a network or a credential.

Live provider verification is opt-in and separate: `bun run live:check`, documented
in [`live-provider-tests.md`](./live-provider-tests.md). It exists because one
thing mocks structurally cannot prove: OpenAI validates Realtime tool schemas
server-side and fails the session if any is malformed. A live session accepted all
30 tools.

Real-provider runs also confirmed, against a real model rather than a fixture that
behaves: completion is evidence-backed (two tasks were *rejected* by the evidence
gate for running no verification), the no-commit sandbox holds, and read-only
enforcement blocks a model that genuinely tries to write.

### Not covered by anything

Audio and the wake gesture (need hardware), Grok's live endpoint (needs an xAI
key), the Codex and Claude CLIs (neither installed in the dev environment, so their
steering and the hook's real setting are fake-CLI-only), Windows and Linux (fixed
and unit-tested, never run), and `swift test` (XCTest needs full Xcode).

---

## 15. Configuration

| Variable | Default | Purpose |
|---|---|---|
| `MAMACHI_MAX_CONCURRENT_AGENTS` | 3 | Mutating agents at once |
| `MAMACHI_MAX_CONCURRENT_LOOKUPS` | 2 | Read-only lookups alongside them |
| `MAMACHI_CODING_MODEL` | — | Primary coding model |
| `MAMACHI_FAST_MODEL` | `openai-codex/*` | Research, lookups, all read-only tasks |
| `XAI_API_KEY` | — | Grok engine |
| `MAMACHI_GROK_MODEL` / `MAMACHI_GROK_VOICE` | `grok-voice-latest` / `ara` | Grok overrides |

---

## 16. Where to start reading

1. [`domain.ts`](../packages/core/src/domain.ts) — lanes, read-only runs, invariants.
2. [`controller.ts`](../packages/core/src/controller.ts) — `#admitQueuedEvents` is the scheduler.
3. [`coding-runner-pool.ts`](../packages/core/src/coding-runner-pool.ts) — how one runner per lane is arranged.
4. [`policy.ts`](../packages/core/src/policy.ts) — read-only enforcement and publication gating.
5. `packages/core/test/controller-lanes.test.ts` and `read-only-tasks.test.ts` — the scheduling contract, executable.
