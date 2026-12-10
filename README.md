# landq

Deterministic, FIFO-queued landing pipeline for Pi's `/land` workflow.

## Components

- `bin/landq` — Unix-style CLI for inspecting and controlling the per-repo land queue (`status`, `ls`, `log`, `wait`, `rm`, `front`, `resume`, `retry`, `ack`, `session`).
- `bin/unlanded` — Lists unlanded commits across `main` and linked git worktrees using patch-id matching (`git cherry`).
- `extension/land.ts` — Pi `/land` extension with fast-LLM commit suggestion (`radius/deepseek-v4.1-flash`) and interactive multi-select.
- `scripts/land-worker.sh` — Background FIFO queue worker that cherry-picks into a temporary detached worktree, pushes to `origin/main`, watches `.github/workflows/deploy.yml`, and optionally verifies live deployment.
- `swiftbar/landq.3s.sh` — macOS SwiftBar menu bar plugin for live queue status, resuming paused queues, and acknowledging failures.

## Install

```sh
./install.sh
```

This symlinks each component into `~/.local/bin`, `~/.pi/agent`, and `~/.config/swiftbar`.

## Usage

```sh
landq                    # daemon status, active/pending queue, and recent jobs
landq ls                 # list active/pending jobs (TSV when piped)
landq log [-f] [id|sha]  # show or follow daemon/job log
landq wait [id|sha]      # wait for a job (default: latest) and exit with its code
landq rm <id|sha|--all>  # remove pending job(s)
landq front <id|sha>     # move a pending job to the front of the queue
landq resume             # start daemon to drain a paused pending queue
landq retry [id|sha]     # re-enqueue a failed job and start daemon
landq ack                # acknowledge latest failure (clears menu bar & Rex label)
landq session            # create/ensure persistent Rex "land" monitor session
```

### Exit codes (`landq wait`)

| Code | Meaning |
| ---: | --- |
| `0` | `live` — landed, deploy succeeded, live verified |
| `10` | `conflict` — cherry-pick conflict |
| `20` | `blocked` — blocked on main deploy |
| `30` | `push_failed` — `git push origin HEAD:main` failed |
| `40` | `deploy_failed` — `deploy.yml` failed for pushed commit |
| `50` | `run_timeout` — `deploy.yml` run not found / timed out |
