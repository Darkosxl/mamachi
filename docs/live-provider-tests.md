# Live provider tests

`bun test` is deliberately offline and deterministic — mock servers, injected
clocks, process seams — so it can never depend on a network, a credential, or a
provider's mood. That is the right default, and these tests do **not** join it.

This file covers the gap that design cannot: whether real providers accept what
Mamachi actually sends, and whether the guarantees hold against a real model rather
than a fixture that does what the test wants.

Everything here is opt-in, costs real money (cents), and reads credentials from the
environment only. No credential is written to a file, committed, or logged.

---

## 1. Realtime voice check (scripted)

```bash
OPENAI_API_KEY=sk-... bun run live:check
```

Three assertions, in `scripts/live-provider-check.ts`:

| Check | Why a mock cannot prove it |
|---|---|
| The Realtime session is accepted with Mamachi's full tool surface | OpenAI validates every tool schema **server-side** and fails the whole session if one is malformed. A local mock accepts anything, so only a live session proves the tools are usable at all. |
| A text turn completes with a real model response | Exercises the real socket, session negotiation, and turn lifecycle. |
| The model invokes a Mamachi tool and grounds its answer in the result | Proves the tool-execution path works with a real model, not just that the schema parses. |

Sends no repository content: the workspace is a throwaway temporary directory and
every prompt is a fixed string in the script.

### Result — 9 August 2026, `gpt-realtime-2.1`

```
PASS  Realtime session accepts Mamachi's full tool surface — 30 tool schemas validated by OpenAI
PASS  Text turn completes with a real model response — "READY"
PASS  Model invokes a Mamachi tool and grounds its answer in the result — cited the real workspace path
3/3 live checks passed
```

All 30 tools were accepted, including the ones added for multi-agent work
(`list_agents`, `add_worktree`, `submit_linked_tasks`, `get_link_group`,
`link_pull_requests`, `steer_coder`, `follow_up_coder`).

---

## 2. Real coding run (manual)

Not scripted, because it writes to a real repository. Reproduce with a throwaway
git repo and:

```bash
OPENAI_API_KEY=sk-... \
MAMACHI_CODING_MODEL=openai/gpt-4o-mini \
MAMACHI_FAST_MODEL=openai/gpt-4o-mini \
MAMACHI_ALLOW_PLAINTEXT=1 MAMACHI_WORKSPACE=/path/to/scratch/repo \
  bun run daemon
# then, in another terminal
bun run client
```

### Result — 9 August 2026, OMP backend, `openai/gpt-4o-mini`

**Single task, one repository.** Objective: add a `multiply` function and a test.

- Completed. `math.ts` and `math.test.ts` really changed on disk, and `bun test`
  passed independently afterwards — the completion claim was true, not merely
  asserted.
- The agent made **no commit**. The task did not authorize one, and the no-commit
  sandbox held against a real model.
- Event trail observed: `task.started` → `coder.sessionBound` →
  `policy.decisionRecorded` → `coder.tool_started/finished` → `artifact.created`
  → `task.completed`.

**Two repositories plus a concurrent lookup.** Two mutating tasks (one per repo)
and one read-only lookup in the first repo, dispatched together.

- All three started immediately: 2 mutating lanes + 1 read-only slot, **0 queued**.
  The concurrency claim holds with real agents, not just fixtures.
- Each mutating agent changed only its own repository. No cross-contamination.
- **Read-only enforcement fired against a real model.** The lookup attempted to
  write **twice** and was blocked both times by policy, then completed by
  reporting instead — its summary reads "Completed the task as specified without
  modifying any files."

  This is the result worth keeping. The spec also carries a prose constraint
  saying not to modify files, and the model ignored it. Only the structural
  policy check stopped it. Enforcing rather than requesting is what makes running
  a lookup beside a writing agent safe.

- Both mutating tasks were **rejected by the evidence gate**:
  `A successful verification command must run after the latest file change`.
  This is correct behavior, not a defect: those objectives named no verification
  and `gpt-4o-mini` ran none, so the controller refused to accept an unverified
  completion, retried, then failed the task. The earlier single task succeeded
  precisely because its constraint said `Run bun test to verify`.

---

## What these runs changed in the product

`MAMACHI_FAST_MODEL` was added because of this exercise. `MAMACHI_CODING_MODEL`
only sets the *primary* model; fast routing — which serves research, lookups and
**every read-only task** — kept the default `openai-codex/*`, which authenticates
through a Codex subscription rather than an API key. A deployment holding only an
API key therefore had coding work while every lookup failed with
`No API key found for openai-codex`. Set both.

---

## Still not covered by anything

- **Audio.** Microphone capture, playback, barge-in truncation, and the wake
  gesture need physical hardware and the macOS app.
- **Grok.** Tested against a mock shaped like xAI's documented API, never the live
  endpoint. Needs an xAI key.
- **Codex and Claude backends.** Neither CLI is installed in the development
  environment used here, so the external-CLI paths — including the cross-platform
  policy hook in its real setting, and turn-boundary steering — are covered by
  fake CLIs only.
- **Windows and Linux.** The identified blockers are fixed and unit-tested, but no
  run on either platform has happened.
