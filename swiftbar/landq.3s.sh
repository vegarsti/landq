#!/usr/bin/env bash
# <swiftbar.hideAbout>true</swiftbar.hideAbout>
# <swiftbar.hideRunInTerminal>true</swiftbar.hideRunInTerminal>
# <swiftbar.hideLastUpdated>true</swiftbar.hideLastUpdated>
# <swiftbar.hideDisablePlugin>true</swiftbar.hideDisablePlugin>
# <swiftbar.hideSwiftBar>true</swiftbar.hideSwiftBar>

export PATH="/opt/homebrew/bin:/Users/vegard/.local/bin:/usr/local/bin:/usr/bin:/bin"

QDIR="$(ls -d "$HOME/.pi/agent/land-queue"/radius-* 2>/dev/null | head -n 1 || true)"
if [[ -z "$QDIR" || ! -d "$QDIR" ]]; then
  echo "land"
  echo "---"
  echo "No land queue yet"
  exit 0
fi

active_count="$(find "$QDIR/active" -maxdepth 1 -name '*.job' 2>/dev/null | wc -l | tr -d ' ')"
pending_count="$(find "$QDIR/pending" -maxdepth 1 -name '*.job' 2>/dev/null | wc -l | tr -d ' ')"

latest_res="$(find "$QDIR/done" "$QDIR/failed" -maxdepth 1 -name '*.result.json' -print0 2>/dev/null \
  | xargs -0 -I{} sh -c 'printf "%s\t%s\n" "$(basename "$1")" "$1"' _ {} \
  | sort -r | head -n 1 | cut -f2 || true)"

latest_exit=0
latest_failed_unacked=0
if [[ -n "$latest_res" ]]; then
  latest_exit="$(jq -r '.exitCode // 0' "$latest_res" 2>/dev/null || echo 0)"
  if [[ "$latest_exit" -ne 0 ]]; then
    res_mtime="$(stat -f %m "$latest_res" 2>/dev/null || echo 0)"
    ack_ts="$(cat "$QDIR/acked_at" 2>/dev/null || echo 0)"
    if [[ "$res_mtime" -gt "$ack_ts" ]]; then
      latest_failed_unacked=1
    fi
  fi
fi

daemon_running=0
if [[ -f "$QDIR/worker.lock/pid" ]]; then
  dpid="$(cat "$QDIR/worker.lock/pid" 2>/dev/null || true)"
  if [[ -n "$dpid" ]] && kill -0 "$dpid" 2>/dev/null; then
    daemon_running=1
  fi
fi

# Menu bar pill
if [[ "$daemon_running" -eq 1 && ( "$active_count" -gt 0 || "$pending_count" -gt 0 ) ]]; then
  if [[ "$pending_count" -gt 0 ]]; then
    echo "⟳ land ${active_count}+${pending_count}"
  else
    echo "⟳ land"
  fi
elif [[ "$daemon_running" -eq 0 && "$pending_count" -gt 0 ]]; then
  echo "⏸ land (${pending_count}) | color=red"
elif [[ "$latest_failed_unacked" -eq 1 ]]; then
  echo "✗ land | color=red"
else
  echo "✓ land"
fi

echo "---"

# Active & pending
for bucket in pending active; do
  while IFS= read -r f; do
    [[ -z "$f" ]] && continue
    id="$(jq -r '.id | split("-") | last' "$f")"
    subj="$(jq -r '(.subjects[0] // "") | sub("^[0-9a-f]{7,40} "; "") | .[0:60]' "$f")"
    if [[ "$bucket" == "active" ]]; then
      echo "⟳ [$id] $subj | href=file://$QDIR/worker.log"
    else
      echo "… [$id] $subj (pending)"
    fi
  done < <(find "$QDIR/$bucket" -maxdepth 1 -name '*.job' 2>/dev/null | sort -r)
done

if [[ "$active_count" -gt 0 || "$pending_count" -gt 0 ]]; then
  echo "---"
fi

# Recent results
while IFS= read -r f; do
  [[ -z "$f" ]] && continue
  status="$(jq -r '.status // "unknown"' "$f")"
  code="$(jq -r '.exitCode // 0' "$f")"
  sha="$(jq -r 'if (.deployedSha // "") != "" then .deployedSha[0:9] elif (.pushedSha // "") != "" then .pushedSha[0:9] elif ((.shas // []) | length) > 0 then .shas[0][0:9] else "-" end' "$f")"
  subj="$(jq -r '((.subjects[0] // .id) | sub("^[0-9a-f]{7,40} "; "")) | .[0:58]' "$f")"
  url="$(jq -r '.runUrl // ""' "$f")"
  logfile="$(jq -r '.logFile // ""' "$f")"
  target="${url:-file://$logfile}"
  if [[ "$code" -eq 0 ]]; then
    echo "✓ $sha $subj | href=$target"
  else
    echo "✗ ($status) $sha $subj | color=red href=$target"
  fi
done < <(find "$QDIR/done" "$QDIR/failed" -maxdepth 1 -name '*.result.json' -print0 2>/dev/null \
  | xargs -0 -I{} sh -c 'printf "%s\t%s\n" "$(basename "$1")" "$1"' _ {} \
  | sort -r | head -n 6 | cut -f2)

echo "---"
if [[ "$daemon_running" -eq 0 && "$pending_count" -gt 0 ]]; then
  echo "Resume paused queue (${pending_count} pending) | bash=/Users/vegard/.local/bin/landq param1=resume terminal=false refresh=true"
fi
if [[ "$latest_failed_unacked" -eq 1 ]]; then
  echo "Acknowledge failure | bash=/Users/vegard/.local/bin/landq param1=ack terminal=false refresh=true"
fi
echo "Open worker.log | href=file://$QDIR/worker.log"
echo "Refresh | refresh=true"
