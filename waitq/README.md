# waitq

Local delayed verification queue, paired with [`landq`](..) and `pi`.

Schedule a read-only post-deploy check for later (*"verify tomorrow at 10:30 UTC that the rollup cron succeeded"*) and forget about it. A lightweight local `launchd` ticker wakes up every 60 seconds (and catches up automatically after laptop sleep), runs a headless read-only `pi` session in the repository using your local credentials, and:

- **`PASS`:** archives the verdict + evidence (`done/`) and opens a non-focused Rex tab titled `READY: <title>` showing `waitq show <id>` (ready to resume with `waitq open <id>`).
- **`RETRY`:** reschedules automatically (e.g. if a Cloudflare cron fired late).
- **`FAIL`:** archives the verdict (`failed/`), sets Rex OSC 7501 error status, and opens a non-focused Rex tab titled `HOLD: <title>` showing the failure — ready to resume interactively with `waitq open <id>`.

## Install

```sh
./install.sh
waitq daemon install
```

## CLI

```sh
waitq                                         # status for current repo
waitq ls --all                                # list checks across all repos
waitq add 2026-12-15T10:30Z "Verify rollup" --sha 52a04ab68 --title "rollup backfill"
waitq add +6h "Confirm reconcile.gave_up dropped to 0"
waitq add tomorrow 10:30Z "Verify daily alerts"
waitq show <id>                               # full verdict & verifier output
waitq run <id>                                # run immediately (ignore dueAt)
waitq open <id>                               # resume the verifier's pi session interactively
waitq log [-f] [id]                           # view worker.log or a job's log
waitq rm <id|--all>                           # cancel scheduled check(s)
waitq watch --rex                             # live dashboard tab with Rex OSC 7501 status
waitq ack                                     # acknowledge failure in Rex dashboard
waitq daemon install|uninstall|status         # manage macOS launchd 60s ticker
```

## Pi Extension (`/wait`)

Symlinked to `~/.pi/agent/extensions/wait.ts`:

- `/wait <when> <prompt>` — schedule a check directly from Pi
- `/wait ls` / `/wait show <id>` / `/wait rm <id>` / `/wait run <id>`
- Registers `waitq_schedule` and `waitq_list` tools so the agent can propose and enqueue checks at the end of a session.

## Queue Directory

```text
~/.pi/agent/wait-queue/
├── scheduled/<id>.job.json
├── active/<id>.job.json
├── done/<id>.job.json + <id>.result.json + <id>.output.md
├── failed/<id>.job.json + <id>.result.json + <id>.output.md
├── logs/<id>.log
├── worker.log
├── worker.lock/pid
└── acked_at
```
