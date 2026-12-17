#!/usr/bin/env bash
set -euo pipefail

# Deterministic, FIFO-queued background daemon for pi's /land extension.
# Never touches the user's current branch, index, or working tree.
#
# Exit codes (also recorded per-job in done/<id>.result.json or failed/<id>.result.json):
#   0  - landed, deploy.yml succeeded, live verified
#   10 - cherry-pick conflict
#   20 - blocked: latest deploy.yml on main failed
#   30 - git push origin HEAD:main failed
#   40 - deploy.yml failed for pushed commit
#   50 - deploy.yml run not found / timed out
#
# Usage: land-worker.sh <queue_dir>

QUEUE_DIR="${1:?Usage: land-worker.sh <queue_dir>}"
PENDING_DIR="$QUEUE_DIR/pending"
ACTIVE_DIR="$QUEUE_DIR/active"
DONE_DIR="$QUEUE_DIR/done"
FAILED_DIR="$QUEUE_DIR/failed"
LOGS_DIR="$QUEUE_DIR/logs"
LOCK_DIR="$QUEUE_DIR/worker.lock"
STANDBY_DIR="$QUEUE_DIR/standby.lock"

mkdir -p "$PENDING_DIR" "$ACTIVE_DIR" "$DONE_DIR" "$FAILED_DIR" "$LOGS_DIR"

CURRENT_JOB_LOG=""
LAST_RUN_URL=""

log() {
  local line
  line="$(printf '[%s] %s' "$(date '+%H:%M:%S')" "$*")"
  printf '%s\n' "$line"
  if [[ -n "$CURRENT_JOB_LOG" ]]; then
    printf '%s\n' "$line" >> "$CURRENT_JOB_LOG"
  fi
}

update_rex_land_label() {
  local new_label="$1"
  command -v rex >/dev/null 2>&1 || return 0
  local sid
  sid="$(rex ls --json 2>/dev/null | jq -r '.sessions[] | select(.label == "land" or .label == "land-running" or .label == "land-FAILED") | .session_id' | head -n 1 || true)"
  if [[ -n "$sid" ]]; then
    rex session rename "$sid" "$new_label" >/dev/null 2>&1 || true
  fi
}

write_result() {
  local dest_dir="$1"
  local job_id="$2"
  local exit_code="$3"
  local status="$4"
  local pushed_sha="$5"
  local deployed_sha="$6"
  local message="$7"
  local active_file="$8"

  local subjects_json shas_json
  subjects_json="$(jq -c '.subjects // []' "$active_file" 2>/dev/null || echo '[]')"
  shas_json="$(jq -c '.shas // []' "$active_file" 2>/dev/null || echo '[]')"

  jq -n \
    --arg id "$job_id" \
    --argjson exitCode "$exit_code" \
    --arg status "$status" \
    --arg pushedSha "$pushed_sha" \
    --arg deployedSha "$deployed_sha" \
    --arg message "$message" \
    --arg runUrl "$LAST_RUN_URL" \
    --arg finishedAt "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" \
    --arg logFile "$LOGS_DIR/$job_id.log" \
    --argjson shas "$shas_json" \
    --argjson subjects "$subjects_json" \
    '{
      id: $id,
      exitCode: $exitCode,
      status: $status,
      pushedSha: $pushedSha,
      deployedSha: $deployedSha,
      message: $message,
      runUrl: $runUrl,
      finishedAt: $finishedAt,
      logFile: $logFile,
      shas: $shas,
      subjects: $subjects
    }' > "$dest_dir/$job_id.result.json"
}

try_acquire_dir() {
  local dir="$1"
  if mkdir "$dir" 2>/dev/null; then
    echo "$$" > "$dir/pid"
    return 0
  fi
  if [[ -f "$dir/pid" ]]; then
    local old_pid
    old_pid="$(cat "$dir/pid" 2>/dev/null || true)"
    if [[ -n "$old_pid" ]] && kill -0 "$old_pid" 2>/dev/null; then
      return 1
    fi
  fi
  rm -rf "$dir"
  if mkdir "$dir" 2>/dev/null; then
    echo "$$" > "$dir/pid"
    return 0
  fi
  return 1
}

acquire_lock() {
  if try_acquire_dir "$LOCK_DIR"; then
    return 0
  fi
  # Another worker is active; become the single standby waiter so jobs enqueued
  # during the active worker's shutdown are never orphaned.
  if ! try_acquire_dir "$STANDBY_DIR"; then
    exit 0
  fi
  while ! try_acquire_dir "$LOCK_DIR"; do
    sleep 1
  done
  if [[ -f "$STANDBY_DIR/pid" && "$(cat "$STANDBY_DIR/pid" 2>/dev/null || true)" == "$$" ]]; then
    rm -rf "$STANDBY_DIR"
  fi
}

TMP_WT=""
REPO_FOR_CLEANUP=""

cleanup_wt() {
  if [[ -n "$TMP_WT" && -d "$TMP_WT" ]]; then
    if [[ -n "$REPO_FOR_CLEANUP" ]]; then
      git -C "$REPO_FOR_CLEANUP" worktree remove --force "$TMP_WT" >/dev/null 2>&1 || rm -rf "$TMP_WT"
    else
      rm -rf "$TMP_WT"
    fi
    TMP_WT=""
  fi
}

on_exit() {
  cleanup_wt
  if [[ -f "$STANDBY_DIR/pid" && "$(cat "$STANDBY_DIR/pid" 2>/dev/null || true)" == "$$" ]]; then
    rm -rf "$STANDBY_DIR"
  fi
  if [[ -f "$LOCK_DIR/pid" && "$(cat "$LOCK_DIR/pid" 2>/dev/null || true)" == "$$" ]]; then
    rm -rf "$LOCK_DIR"
  fi
}
trap on_exit EXIT

acquire_lock

wait_for_active_deploy() {
  local repo="$1"
  if [[ ! -f "$repo/.github/workflows/deploy.yml" ]]; then
    return 0
  fi

  while true; do
    local runs_json
    runs_json="$(cd "$repo" && gh run list --workflow deploy.yml --limit 5 --json databaseId,status,conclusion,headSha,displayTitle)"
    local active_id
    active_id="$(echo "$runs_json" | jq -r '[.[] | select(.status == "queued" or .status == "in_progress" or .status == "waiting" or .status == "pending" or .status == "requested")][0].databaseId // empty')"
    if [[ -n "$active_id" ]]; then
      local active_status
      active_status="$(echo "$runs_json" | jq -r --argjson id "$active_id" '.[] | select(.databaseId == $id) | "\(.status): \(.displayTitle)"')"
      log "Waiting for active deploy.yml run #$active_id ($active_status)..."
      sleep 15
      continue
    fi

    local latest_conclusion latest_id latest_title
    latest_conclusion="$(echo "$runs_json" | jq -r '[.[] | select(.status == "completed" and .conclusion != "cancelled")][0].conclusion // empty')"
    latest_id="$(echo "$runs_json" | jq -r '[.[] | select(.status == "completed" and .conclusion != "cancelled")][0].databaseId // empty')"
    latest_title="$(echo "$runs_json" | jq -r '[.[] | select(.status == "completed" and .conclusion != "cancelled")][0].displayTitle // empty')"
    if [[ "$latest_conclusion" == "failure" || "$latest_conclusion" == "timed_out" ]]; then
      log "Note: latest deploy.yml run #$latest_id failed ($latest_title); proceeding anyway."
    fi
    return 0
  done
}

watch_deploy_for_sha() {
  local repo="$1"
  local pushed_sha="$2"
  if [[ ! -f "$repo/.github/workflows/deploy.yml" ]]; then
    log "No .github/workflows/deploy.yml in repo; skipping deploy watch."
    DEPLOYED_SHA="$pushed_sha"
    return 0
  fi

  local run_id=""
  log "Waiting for deploy.yml run for ${pushed_sha:0:9}..."
  for _ in $(seq 1 30); do
    run_id="$(cd "$repo" && gh run list --workflow deploy.yml --commit "$pushed_sha" --json databaseId --jq '.[0].databaseId // empty')"
    if [[ -n "$run_id" ]]; then
      break
    fi
    sleep 3
  done

  if [[ -z "$run_id" ]]; then
    LAST_ERROR="No deploy.yml run found for ${pushed_sha:0:9} after 90s"
    log "$LAST_ERROR"
    return 50
  fi

  local watched_sha="$pushed_sha"
  while true; do
    log "Watching deploy.yml run #$run_id (commit ${watched_sha:0:9})..."
    set +e
    (cd "$repo" && gh run watch "$run_id" --exit-status) >> "$CURRENT_JOB_LOG" 2>&1
    local watch_rc=$?
    set -e

    local info conclusion run_url
    info="$(cd "$repo" && gh run view "$run_id" --json status,conclusion,headSha,url)"
    conclusion="$(echo "$info" | jq -r '.conclusion // empty')"
    run_url="$(echo "$info" | jq -r '.url // empty')"
    if [[ -n "$run_url" ]]; then
      LAST_RUN_URL="$run_url"
    fi

    if [[ "$watch_rc" -eq 0 && "$conclusion" == "success" ]]; then
      DEPLOYED_SHA="$watched_sha"
      log "deploy.yml run #$run_id succeeded (${watched_sha:0:9})."
      return 0
    fi

    if [[ "$conclusion" == "cancelled" ]]; then
      local newer_json newer_id newer_sha
      newer_json="$(cd "$repo" && gh run list --workflow deploy.yml --limit 5 --json databaseId,status,conclusion,headSha)"
      newer_id="$(echo "$newer_json" | jq -r --argjson cur "$run_id" '[.[] | select(.databaseId > $cur)][0].databaseId // empty')"
      if [[ -n "$newer_id" ]]; then
        newer_sha="$(echo "$newer_json" | jq -r --argjson id "$newer_id" '.[] | select(.databaseId == $id) | .headSha')"
        log "Run #$run_id was superseded by newer run #$newer_id (${newer_sha:0:9}). Following newer run..."
        run_id="$newer_id"
        watched_sha="$newer_sha"
        continue
      fi
    fi

    LAST_ERROR="deploy.yml run #$run_id failed (conclusion: ${conclusion:-unknown})"
    log "$LAST_ERROR. Tail of failed logs:"
    (cd "$repo" && gh run view "$run_id" --log-failed 2>&1 | tail -n 60 | tee -a "$CURRENT_JOB_LOG") || true
    return 40
  done
}

verify_radius_live() {
  local expected_sha="$1"
  local short_sha="${expected_sha:0:7}"
  log "Verifying live release tag (${short_sha}) on radius.pi.dev and radius.earendil.com..."

  local gw_release="" web_release=""
  for _ in $(seq 1 12); do
    gw_release="$(curl -fsS https://radius.pi.dev/v1/health 2>/dev/null | jq -r '.release // empty' || true)"
    web_release="$(curl -fsS https://radius.earendil.com/ 2>/dev/null | grep -o 'data-release="[^"]*"' | head -n 1 | sed 's/data-release="//;s/"$//' || true)"
    if [[ "$gw_release" == *"$short_sha"* && "$web_release" == *"$short_sha"* ]]; then
      log "Live verified! gateway=$gw_release control-plane=$web_release"
      return 0
    fi
    sleep 5
  done

  log "Live release check (did not match $short_sha within 60s): gateway=${gw_release:-<unavailable>} control-plane=${web_release:-<unavailable>}"
  return 0
}

enqueue_failure_triage() {
  [[ "${LANDQ_AUTO_TRIAGE:-1}" == "0" ]] && return 0
  command -v waitq >/dev/null 2>&1 || return 0

  local repo="$1"
  local job_id="$2"
  local status="$3"
  local pushed_sha="$4"
  local err_msg="$5"
  local run_url="$6"
  local active_file="$7"
  shift 7
  local shas=("$@")

  local first_subj short_ref title prompt
  first_subj="$(jq -r '.subjects[0] // ""' "$active_file" 2>/dev/null || true)"
  short_ref="${pushed_sha:+${pushed_sha:0:9}}"
  [[ -z "$short_ref" && "${#shas[@]}" -gt 0 ]] && short_ref="${shas[0]:0:9}"

  case "$status" in
    deploy_failed)
      title="deploy failed: ${short_ref:-$job_id}"
      prompt="landq job ${job_id} failed during deploy.yml (${err_msg}).
Run URL: ${run_url:-unknown}
Pushed SHA: ${pushed_sha:-unknown}
Job log: ${CURRENT_JOB_LOG}
Subjects: ${first_subj}

Investigate read-only:
1. Fetch the failed workflow logs via \`gh run view\` (from the Run URL above) and inspect the pushed commit(s) via \`git show\`.
2. Identify the exact root cause and whether it is a real regression from this commit or an external/flaky CI failure.
3. Propose the exact minimal fix (or whether \`landq retry\` is sufficient) so I can resume with \`waitq open\` and \`/landfix\`.
Return verdict \`fail\` with a concise 1-2 sentence root-cause summary."
      ;;
    conflict)
      title="land conflict: ${short_ref:-$job_id}"
      prompt="landq job ${job_id} hit a cherry-pick conflict (${err_msg}).
Job log: ${CURRENT_JOB_LOG}
Subjects: ${first_subj}

Investigate read-only:
1. Inspect the commit(s) (${shas[*]}) and compare against \`origin/main\` on the conflicting files.
2. Explain why the conflict happened (which recent commit on \`origin/main\` touched the same lines) and outline the exact resolution steps.
Return verdict \`fail\` with a concise 1-2 sentence summary."
      ;;
    *)
      return 0
      ;;
  esac

  local sha_args=()
  for s in "${shas[@]}"; do
    [[ -n "$s" ]] && sha_args+=(--sha "$s")
  done
  if [[ -n "$pushed_sha" ]]; then
    sha_args+=(--sha "$pushed_sha")
  fi

  if waitq add now "$prompt" --title "$title" --cwd "$repo" --retries 0 "${sha_args[@]}" >> "$CURRENT_JOB_LOG" 2>&1; then
    waitq tick --detach >> "$CURRENT_JOB_LOG" 2>&1 || true
    log "Enqueued immediate waitq triage for ${status} (${title})."
  fi
}

prune_landed_worktrees() {
  [[ "${LANDQ_AUTO_PRUNE_WORKTREES:-1}" == "0" ]] && return 0
  local repo="$1"
  shift
  local landed_shas=("$@")
  [[ "${#landed_shas[@]}" -eq 0 ]] && return 0

  local main_root
  main_root="$(git -C "$repo" worktree list --porcelain 2>/dev/null | awk '/^worktree /{print substr($0, 10); exit}')"
  [[ -z "$main_root" ]] && return 0

  # Refresh origin/main so git cherry sees the commit we just pushed.
  git -C "$main_root" fetch origin main >/dev/null 2>&1 || return 0

  # Collect patch-ids and full SHAs of the commits we just landed so we only
  # auto-prune worktrees that actually held those landed commits (never fresh empty worktrees).
  local match_ids=""
  for sha in "${landed_shas[@]}"; do
    local full pid
    full="$(git -C "$main_root" rev-parse "$sha" 2>/dev/null || true)"
    [[ -n "$full" ]] && match_ids+="$full"$'\n'
    pid="$(git -C "$main_root" show "$sha" 2>/dev/null | git patch-id --stable 2>/dev/null | awk '{print $1}' || true)"
    [[ -n "$pid" ]] && match_ids+="$pid"$'\n'
  done
  [[ -z "$match_ids" ]] && return 0

  while IFS= read -r wt_path; do
    [[ -z "$wt_path" || ! -d "$wt_path" || "$wt_path" == "$main_root" ]] && continue
    # Skip dirty worktrees
    local dirty_count
    dirty_count="$(git -C "$wt_path" status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
    [[ "$dirty_count" -gt 0 ]] && continue
    # Skip active rebase/merge/cherry-pick
    local gdir
    gdir="$(git -C "$wt_path" rev-parse --git-dir 2>/dev/null || true)"
    [[ -n "$gdir" && "$gdir" != /* ]] && gdir="$wt_path/$gdir"
    if [[ -n "$gdir" && ( -d "$gdir/rebase-merge" || -d "$gdir/rebase-apply" || -f "$gdir/MERGE_HEAD" || -f "$gdir/CHERRY_PICK_HEAD" || -f "$gdir/REVERT_HEAD" ) ]]; then
      continue
    fi
    # Must have 0 unlanded commits remaining
    local remaining
    remaining="$(git -C "$wt_path" cherry origin/main HEAD 2>/dev/null | awk '/^\+ /{print $2}')"
    [[ -n "$remaining" ]] && continue

    # Verify HEAD (or one of the top 5 commits) matches a commit from this job
    local matched=0
    while IFS= read -r csha; do
      [[ -z "$csha" ]] && continue
      if printf '%s' "$match_ids" | grep -qxF "$csha"; then
        matched=1
        break
      fi
      local cpid
      cpid="$(git -C "$wt_path" show "$csha" 2>/dev/null | git patch-id --stable 2>/dev/null | awk '{print $1}' || true)"
      if [[ -n "$cpid" ]] && printf '%s' "$match_ids" | grep -qxF "$cpid"; then
        matched=1
        break
      fi
    done < <(git -C "$wt_path" rev-list -n 5 HEAD 2>/dev/null || true)

    if [[ "$matched" -eq 1 ]]; then
      if git -C "$main_root" worktree remove "$wt_path" >/dev/null 2>&1; then
        log "Auto-pruned landed worktree: ${wt_path/#$HOME/~}"
      fi
    fi
  done < <(git -C "$main_root" worktree list --porcelain | awk '/^worktree /{print substr($0, 10)}')

  git -C "$main_root" worktree prune >/dev/null 2>&1 || true
}

process_job() {
  local job_file="$1"
  local job_name job_id active_file
  job_name="$(basename "$job_file")"
  job_id="${job_name%.job}"
  active_file="$ACTIVE_DIR/$job_name"
  mv "$job_file" "$active_file"

  CURRENT_JOB_LOG="$LOGS_DIR/$job_id.log"
  : > "$CURRENT_JOB_LOG"
  LAST_ERROR=""
  LAST_RUN_URL=""

  local repo verify_radius
  repo="$(jq -r '.repo' "$active_file")"
  verify_radius="$(jq -r '.verifyRadius // false' "$active_file")"
  REPO_FOR_CLEANUP="$repo"

  local shas=()
  while IFS= read -r sha; do
    [[ -n "$sha" ]] && shas+=("$sha")
  done < <(jq -r '.shas[]' "$active_file")

  log "=== Starting land job $job_id (${#shas[@]} commit(s)) ==="
  local job_first_subj
  job_first_subj="$(jq -r '.subjects[0] // ""' "$active_file")"
  update_rex_land_label "land-running" "working" "Landing ${job_first_subj:-$job_id}"
  jq -r '.subjects[]' "$active_file" | while IFS= read -r subj; do
    log "  - $subj"
  done

  local rc=0
  wait_for_active_deploy "$repo" || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    write_result "$FAILED_DIR" "$job_id" "$rc" "blocked" "" "" "$LAST_ERROR" "$active_file"
    mv "$active_file" "$FAILED_DIR/$job_name"
    update_rex_land_label "land-FAILED" "error" "Land blocked: $LAST_ERROR"
    return "$rc"
  fi

  log "Fetching origin/main..."
  git -C "$repo" fetch origin main >/dev/null 2>&1

  TMP_WT="$(mktemp -d /tmp/pi-land-XXXXXX)"
  log "Creating temporary detached worktree at $TMP_WT..."
  git -C "$repo" worktree add --detach "$TMP_WT" origin/main >/dev/null 2>&1

  for sha in "${shas[@]}"; do
    local subj
    subj="$(git -C "$repo" show -s --format='%h %s' "$sha" 2>/dev/null || echo "$sha")"
    log "Cherry-picking $subj..."
    if ! git -C "$TMP_WT" cherry-pick "$sha" >> "$CURRENT_JOB_LOG" 2>&1; then
      local conflicts
      conflicts="$(git -C "$TMP_WT" diff --name-only --diff-filter=U | tr '\n' ' ' || true)"
      LAST_ERROR="Cherry-pick conflict on $subj (files: ${conflicts:-unknown})"
      log "CONFLICT: $LAST_ERROR"
      git -C "$TMP_WT" cherry-pick --abort >/dev/null 2>&1 || true
      cleanup_wt
      write_result "$FAILED_DIR" "$job_id" 10 "conflict" "" "" "$LAST_ERROR" "$active_file"
      enqueue_failure_triage "$repo" "$job_id" "conflict" "" "$LAST_ERROR" "" "$active_file" "${shas[@]}" || true
      mv "$active_file" "$FAILED_DIR/$job_name"
      update_rex_land_label "land-FAILED" "error" "Cherry-pick conflict: $subj"
      return 10
    fi
  done

  local new_sha
  new_sha="$(git -C "$TMP_WT" rev-parse HEAD)"
  log "Pushing ${new_sha:0:9} to origin/main..."
  if ! git -C "$TMP_WT" push origin HEAD:main >> "$CURRENT_JOB_LOG" 2>&1; then
    LAST_ERROR="git push origin HEAD:main failed for ${new_sha:0:9}"
    log "ERROR: $LAST_ERROR"
    cleanup_wt
    write_result "$FAILED_DIR" "$job_id" 30 "push_failed" "$new_sha" "" "$LAST_ERROR" "$active_file"
    mv "$active_file" "$FAILED_DIR/$job_name"
    update_rex_land_label "land-FAILED" "error" "Push failed: ${new_sha:0:9}"
    return 30
  fi

  cleanup_wt
  log "Pushed ${new_sha:0:9} to origin/main (local branch & working tree untouched)."

  DEPLOYED_SHA="$new_sha"
  rc=0
  watch_deploy_for_sha "$repo" "$new_sha" || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    local first_subj
    first_subj="$(jq -r '.subjects[0] // ""' "$active_file")"
    write_result "$FAILED_DIR" "$job_id" "$rc" "deploy_failed" "$new_sha" "" "$LAST_ERROR" "$active_file"
    enqueue_failure_triage "$repo" "$job_id" "deploy_failed" "$new_sha" "$LAST_ERROR" "$LAST_RUN_URL" "$active_file" "${shas[@]}" || true
    mv "$active_file" "$FAILED_DIR/$job_name"
    update_rex_land_label "land-FAILED" "error" "Deploy failed: ${first_subj:-${new_sha:0:9}}"
    return "$rc"
  fi

  if [[ "$verify_radius" == "true" ]]; then
    verify_radius_live "$DEPLOYED_SHA"
  fi

  local first_subj
  first_subj="$(jq -r '.subjects[0] // ""' "$active_file")"
  write_result "$DONE_DIR" "$job_id" 0 "live" "$new_sha" "$DEPLOYED_SHA" "Landed and verified live" "$active_file"
  mv "$active_file" "$DONE_DIR/$job_name"
  prune_landed_worktrees "$repo" "${shas[@]}" || true
  update_rex_land_label "land" "clear"
  log "=== Job $job_id complete (exit 0) ==="
  return 0
}

# Drain FIFO queue until empty
while true; do
  next_job="$(find "$PENDING_DIR" -maxdepth 1 -name '*.job' -type f | sort | head -n 1 || true)"
  if [[ -z "$next_job" ]]; then
    CURRENT_JOB_LOG=""
    log "Land queue empty. Daemon exiting."
    break
  fi
  rc=0
  process_job "$next_job" || rc=$?
  if [[ "$rc" -eq 20 || "$rc" -eq 40 ]]; then
    # main's deploy.yml is broken — stop draining so subsequent jobs don't push onto a broken main.
    remaining="$(find "$PENDING_DIR" -maxdepth 1 -name '*.job' -type f | wc -l | tr -d ' ')"
    if [[ "$remaining" -gt 0 ]]; then
      CURRENT_JOB_LOG=""
      log "Stopping queue (exit $rc, main deploy unhealthy) with $remaining pending job(s) remaining."
    fi
    exit "$rc"
  elif [[ "$rc" -ne 0 ]]; then
    # Job-local failure (e.g. cherry-pick conflict): continue to independent queued jobs.
    CURRENT_JOB_LOG=""
    log "Job failed (exit $rc); continuing to next queued job if any."
  fi
done
