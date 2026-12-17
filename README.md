# landq

Local merge queue, delayed verification queue (`waitq/`), and unified dashboard (`q`).

A filesystem-backed FIFO queue and background worker that lands commits onto `origin/main` one job at a time without ever touching your current branch, index, or working tree.

This repository contains:
- **`landq`** — merge queue and `/land` Pi extension (`bin/landq`, `scripts/land-worker.sh`, `extension/land.ts`)
- **`waitq`** — delayed read-only verification queue and `/wait` Pi extension (`waitq/`)
- **`q`** — unified CLI/Rex dashboard for both queues (`bin/q`)

## How it works

Each git repository gets its own queue directory under `~/.pi/agent/land-queue/<repo>-<sha1>/` (keyed by the main worktree root, so linked worktrees share one queue).

When a job is enqueued, `scripts/land-worker.sh` runs detached in the background (coordinated via `worker.lock` + `standby.lock` so only one worker drains a repo at a time and jobs enqueued during shutdown aren't orphaned):

1. Waits for any in-progress `.github/workflows/deploy.yml` run on `main` to finish.
2. Fetches `origin/main` and creates a temporary detached worktree (`/tmp/pi-land-XXXXXX`).
3. Cherry-picks the job's commits in order and pushes `HEAD:main`.
4. Watches `deploy.yml` for the pushed SHA (following newer runs if superseded/cancelled).
5. Writes a `.result.json` record into `done/` or `failed/` and cleans up the temp worktree.

**Failure handling:**
- **Job-local failures** (e.g. cherry-pick conflict, exit `10`): marks the job failed and continues draining independent queued jobs.
- **Unhealthy `main` deploy** (`exit 20` or `40`): stops draining and leaves remaining jobs in `pending/` so nothing else piles onto a broken `main`. Land a fix first (`/landfix`) or resume manually (`landq resume`).
- **Auto-triage**: on `conflict` or `deploy_failed`, `land-worker.sh` enqueues an immediate read-only `waitq` job (`waitq add now ... --retries 0` and `waitq tick --detach`) to diagnose the run logs and open a `HOLD:` Rex tab. Disable with `LANDQ_AUTO_TRIAGE=0`.
- **Auto-prune worktrees**: after a job is verified live, `land-worker.sh` removes clean linked worktrees whose commits were just landed and have no remaining unlanded commits. Disable with `LANDQ_AUTO_PRUNE_WORKTREES=0`.

## Queue interface

Producers and tools interact through the queue directory:

```text
~/.pi/agent/land-queue/<repo>-<sha1>/
├── pending/<id>.job            # FIFO-ordered JSON jobs (sorted by filename)
├── active/<id>.job             # Currently running job
├── done/<id>.job               # Completed job + <id>.result.json
├── failed/<id>.job             # Failed job + <id>.result.json
├── logs/<id>.log               # Per-job log
├── worker.log                  # Combined daemon log
├── worker.lock/pid             # Active daemon lock
└── standby.lock/pid            # Single standby waiter lock
```

A `.job` file is JSON:

```json
{
  "id": "1796911109701-ba590b",
  "createdAt": "2026-12-10T14:58:29.701Z",
  "repo": "/path/to/repo",
  "shas": ["4b5356fd4..."],
  "subjects": ["4b5356fd4 feat(client): ..."],
  "verifyRadius": false
}
```

Any tool can enqueue work by writing `<id>.job` into `pending/` and spawning `land-worker.sh <queue_dir>`.

## `landq` CLI

Run from anywhere inside a git repository (or any of its worktrees):

```sh
landq                    # daemon status, active/pending queue, and recent jobs
landq ls                 # list active/pending jobs (TSV when piped)
landq log [-f] [id|sha]  # show or follow daemon/job log
landq wait [id|sha]      # wait for a job (default: latest) and exit with its code
landq rm <id|sha|--all>  # remove pending job(s)
landq front <id|sha>     # move a pending job to the front of the queue
landq resume             # start daemon to drain a paused pending queue
landq retry [id|sha]     # re-enqueue a failed job and start daemon
landq ack                # acknowledge latest failure (clears Rex label & status)
landq session            # create/ensure persistent Rex "land" monitor session
```

`bin/unlanded` is a companion CLI (`unlanded [--all]`) that lists unlanded commits across `main` and all linked worktrees using `git cherry` patch-id matching. Use `unlanded --prune [-n] [--force]` to remove clean linked worktrees whose commits are all on `origin/main`.

### Exit codes (`landq wait`)

| Code | Status | Meaning |
| ---: | --- | --- |
| `0` | `live` | Landed, deploy succeeded, live verified |
| `10` | `conflict` | Cherry-pick conflict |
| `20` | `blocked` | Blocked on `main` deploy |
| `30` | `push_failed` | `git push origin HEAD:main` failed |
| `40` | `deploy_failed` | `deploy.yml` failed for pushed commit |
| `50` | `run_timeout` | `deploy.yml` run not found / timed out |

## Pi `/land` & `/landfix` extension

`extension/land.ts` is a Pi extension that acts as the interactive front-end to `landq`:

```text
/land                    # suggest & multi-select commit(s) to land
/land <description>      # suggest commit(s) matching description & multi-select
/land <sha> [sha2...]    # land specific commit(s) in order
/land <oldest>..<newest> # land a commit range
/land fix [args]         # jump a fix commit to the front of the queue & resume
/landfix [args]          # shorthand for /land fix
/land status             # show daemon status, queue, and recent exit codes
/land unlanded           # show unlanded commits across main & recent worktrees
/land logs               # show tail of worker.log
/land clear              # clear pending queue items
```

### How `/land` hooks into `landq`

1. **Discovery & dedup:** Scans `main` and recent linked worktrees for commits ahead of `origin/main`, filtering out commits already landed or queued via `git patch-id`.
2. **Selection:** For bare `/land` or natural-language hints, asks `radius/deepseek-v4.1-flash` (using the current session + `Pi-Session` trailers) which commits you mean and opens an interactive multi-select checklist with those pre-checked. Explicit SHAs/ranges skip the LLM and prompt for confirmation directly.
3. **Enqueue:** Writes a `.job` file into the repo's `pending/` directory:
   - Normal `/land`: appends to `pending/`. If the queue is paused after a deploy failure (pending jobs exist and no daemon is running), it queues behind them without starting the worker.
   - `/landfix` (`/land fix`): writes a job ID sorted ahead of all existing pending jobs and starts `land-worker.sh` immediately so the fix lands first and unblocks the queue.

## Unified dashboard (`q`)

`bin/q` combines every `landq` repo queue and the `waitq` queue into one status view and one Rex dashboard tab:

```sh
q                   # combined status across all landq repos and waitq
q watch --rex       # live unified Rex tab (OSC 7501 status + title)
q pane              # open a non-focused `q watch --rex` tab in current Rex session
q ack               # acknowledge failures across all landq repos and waitq
q open [id]         # open latest failed waitq check in pi
```

## Delayed verification queue (`waitq/`)

`waitq` is a local `launchd`-backed, read-only delayed verification queue paired with `landq`. Schedule checks from Pi with `/wait` or the `waitq_schedule` tool, or from the CLI with `waitq add <when> <prompt>`. See [`waitq/README.md`](waitq/README.md) for CLI details and `/wait` extension usage.

## Using with Rex

`landq` uses [Rex](https://www.superlogical.com/rex)'s native **Program Status Protocol (`OSC 7501`)** so landing status surfaces in Rex's Activity View.

Open a dedicated dashboard tab from the repository you want to monitor:

```sh
rex window new -s "$REX_SESSION" landq --focus=false -c "$PWD" -- landq watch --rex
```

The tab shows the active SHA and queued count, or the last live SHA. Open it
for queue details, recent results and the worker log. Activity reports paused
and failed jobs. Working and successful jobs update the tab title silently.
An unacknowledged failure takes priority
in Activity; `landq ack` clears it without retrying.

Plain `landq watch` reports only failures and never renames the tab. For a
separate persistent session with a log pane, use `landq session` instead.

## macOS tip: copy-on-write worktrees

`landq` pairs well with running parallel branches/agents in linked `git worktree`s:

- All linked worktrees share the same per-repo queue (resolved from the main worktree root), and `land-worker.sh` cherry-picks in its own temporary detached worktree—so landing from one worktree never disturbs any other worktree's branch or dirty files.
- `unlanded` and `/land` automatically scan `main` and all recent linked worktrees (grouped by branch, sorted by commit date, deduplicated by `git patch-id`), giving you a single outbox without stacking unrelated features on local `main`.
- On macOS (APFS), cloning `node_modules`, `.env`/`.env.local`, and nested package dependencies into a new worktree with `cp -cRP` (APFS copy-on-write via `clonefile(2)`, with `-P` preserving symlinks) takes ~1–2s, uses ~0 extra disk space until files diverge, and keeps each worktree isolated.

## Install

```sh
./install.sh
```

Symlinks:
- `bin/landq` → `~/.local/bin/landq` (and `~/.local/bin/land-wait`)
- `bin/unlanded` → `~/.local/bin/unlanded`
- `bin/q` → `~/.local/bin/q`
- `waitq/bin/waitq` → `~/.local/bin/waitq`
- `extension/land.ts` → `~/.pi/agent/extensions/land.ts`
- `waitq/extension/wait.ts` → `~/.pi/agent/extensions/wait.ts`
- `scripts/land-worker.sh` → `~/.pi/agent/scripts/land-worker.sh`
- `waitq/scripts/wait-worker.mjs` → `~/.pi/agent/scripts/wait-worker.mjs`

After moving `waitq` into this repo, re-run `waitq daemon install` if you use the macOS `launchd` ticker so its plist points at the new `waitq/scripts/wait-worker.mjs` path.
