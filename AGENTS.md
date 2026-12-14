# Opening a landq tab in Rex

When asked for a landq tab, run this from the repository whose queue the user
wants to monitor. Linked worktrees share the same queue.

```sh
rex window new -s "$REX_SESSION" landq -c "$PWD" -- landq watch
```

Use `landq watch`, not a loop around `landq`. Both show queue status, but only
`watch` signals an error to Rex when the latest result is an unacknowledged
failure. Successful jobs stay silent. Run `landq ack` in the same repository
to clear the alert without retrying the job.

Use `landq session` only when the user wants a separate persistent Rex session
with a log pane, not a tab in the current session.
