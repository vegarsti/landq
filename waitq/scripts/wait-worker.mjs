#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  cleanupStaleLock,
  ensureQueueDirs,
  listBucket,
  queueRoot,
  writeJsonAtomic,
} from "../lib/queue.mjs";
import { parseVerdict } from "../lib/verdict.mjs";

const root = queueRoot();
ensureQueueDirs(root);

const args = process.argv.slice(2);
const forceJobIdx = args.indexOf("--job");
const forceJobId = forceJobIdx >= 0 ? args[forceJobIdx + 1] : null;
const piBin = process.env.WAITQ_PI_BIN || join(homedir(), ".local", "bin", "pi");

const lockDir = join(root, "worker.lock");
const workerLogPath = join(root, "worker.log");

function log(line) {
  const entry = `[${new Date().toISOString()}] ${line}\n`;
  appendFileSync(workerLogPath, entry, "utf8");
}

function acquireLock() {
  cleanupStaleLock(lockDir);
  try {
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "pid"), `${process.pid}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

function releaseLock() {
  rmSync(lockDir, { recursive: true, force: true });
}

function buildSystemPrompt(job) {
  return [
    "You are running as a non-interactive waitq delayed verification agent.",
    "RULES:",
    "- Strictly READ-ONLY. Never modify files, git state, production databases, or external services.",
    "- Follow any OPERATIONS.md / AGENTS.md rules in the repository (e.g. bounded queries, no PII).",
    "- Verify the user's expectation against real production/live sources (logs, SQL, Sentry, GitHub Actions, etc.).",
    "- If the expected event (such as a cron run or pipeline flush) has not occurred yet because of normal scheduling delay, return verdict `retry` with a `retryAfter` duration (e.g. \"20m\" or \"1h\").",
    "- End your final response with a fenced JSON block tagged `waitq-verdict`:",
    "```waitq-verdict",
    '{"verdict": "pass" | "fail" | "retry", "summary": "1-2 concise sentences with key numbers/evidence", "retryAfter": "30m"}',
    "```",
    `Job ID: ${job.id}`,
    `Scheduled dueAt: ${job.dueAt}`,
    job.shas.length ? `Commits: ${job.shas.join(", ")}` : null,
    job.sourceSessionId ? `Originating Pi-Session: ${job.sourceSessionId}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function buildUserPrompt(job) {
  const lines = [
    `Delayed verification check: **${job.title}**`,
    "",
    "What to verify:",
    job.prompt,
  ];
  if (job.shas.length > 0) {
    lines.push("", `Related commit(s): ${job.shas.join(", ")}`);
  }
  if (job.attempts.length > 0) {
    lines.push(
      "",
      `Previous attempt(s) (${job.attempts.length}):`,
      ...job.attempts.map(
        (a, i) => `- Attempt ${i + 1} (${a.finishedAt}): ${a.verdict} — ${a.summary}`,
      ),
    );
  }
  lines.push(
    "",
    "Investigate thoroughly using read-only tools, then end with the required ```waitq-verdict``` JSON block.",
  );
  return lines.join("\n");
}

function runPiVerifier(job, jobLogPath) {
  return new Promise((resolvePromise) => {
    const piArgs = [
      "--print",
      "--session-id",
      job.verifySessionId,
      "--name",
      `waitq: ${job.title}`,
      "--exclude-tools",
      "edit,write",
      "--append-system-prompt",
      buildSystemPrompt(job),
    ];
    if (job.model) {
      piArgs.push("--model", job.model);
    }
    piArgs.push(buildUserPrompt(job));

    const child = spawn(piBin, piArgs, {
      cwd: job.cwd,
      env: {
        ...process.env,
        PATH: `${join(homedir(), ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stdout += s;
      appendFileSync(jobLogPath, s, "utf8");
    });
    child.stderr.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stderr += s;
      appendFileSync(jobLogPath, `[stderr] ${s}`, "utf8");
    });

    const timeoutMs = Number(process.env.WAITQ_JOB_TIMEOUT_MS || 10 * 60_000);
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, timeoutMs);

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ code: 1, signal: null, stdout, stderr: `${stderr}\n${err.message}` });
    });
  });
}

function notifyRexResult(job, result) {
  if (!job.notifyRex) return;
  try {
    const rexBin = execFileSync("which", ["rex"], { encoding: "utf8" }).trim();
    if (!rexBin) return;
    const raw = execFileSync(rexBin, ["ls", "--json"], { encoding: "utf8" });
    const parsed = JSON.parse(raw);
    const sessions = parsed?.sessions ?? [];
    if (!sessions.length) return;
    const target =
      sessions.find((s) => s.label === "waitq") ||
      sessions.find((s) => s.attached) ||
      sessions[0];
    if (!target?.session_id) return;
    const prefix = result.verdict === "pass" ? "READY" : "HOLD";
    const winTitle = `${prefix}: ${job.title.slice(0, 28)}`;
    // Open a non-focused Rex tab showing the verdict & ready to resume the Pi session.
    execFileSync(
      rexBin,
      [
        "window",
        "new",
        "-s",
        target.session_id,
        winTitle,
        "--focus=false",
        "-c",
        job.cwd,
        "--",
        "sh",
        "-lc",
        `waitq show ${JSON.stringify(job.id)}; echo ""; echo "Resume with: waitq open ${job.id}"; exec $SHELL -l`,
      ],
      { stdio: "ignore" },
    );
    log(`Opened Rex tab "${winTitle}" for ${result.verdict} job ${job.id}`);
  } catch (err) {
    log(`Rex notification skipped for ${job.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function processJob(job, sourceBucket) {
  const srcPath = join(root, sourceBucket, `${job.id}.job.json`);
  const activePath = join(root, "active", `${job.id}.job.json`);
  if (!existsSync(srcPath)) return;
  renameSync(srcPath, activePath);
  // Clean up any stale result/output from an earlier failed run if re-running.
  for (const suffix of [".result.json", ".output.md"]) {
    const old = join(root, sourceBucket, `${job.id}${suffix}`);
    if (existsSync(old)) unlinkSync(old);
  }

  const jobLogPath = join(root, "logs", `${job.id}.log`);
  const startedAt = new Date().toISOString();
  log(`Starting job ${job.id} (${job.title}) in ${job.cwd}`);
  appendFileSync(jobLogPath, `\n=== Attempt ${job.attempts.length + 1} started ${startedAt} ===\n`, "utf8");

  const run = await runPiVerifier(job, jobLogPath);
  const finishedAt = new Date().toISOString();

  let parsed;
  if (run.code !== 0 && !run.stdout.includes("```waitq-verdict")) {
    parsed = {
      verdict: "fail",
      summary: `pi exited with code ${run.code}${run.signal ? ` (${run.signal})` : ""}: ${run.stderr.trim().slice(0, 200) || "no output"}`,
    };
  } else {
    parsed = parseVerdict(run.stdout);
  }

  const attempt = {
    startedAt,
    finishedAt,
    exitCode: run.code,
    verdict: parsed.verdict,
    summary: parsed.summary,
  };
  job.attempts.push(attempt);

  if (parsed.verdict === "retry" && job.attempts.length <= job.maxRetries) {
    const nextDue = new Date(Date.now() + parsed.retryAfterMs);
    job.dueAt = nextDue.toISOString();
    writeJsonAtomic(join(root, "scheduled", `${job.id}.job.json`), job);
    if (existsSync(activePath)) unlinkSync(activePath);
    log(`Rescheduled job ${job.id} for ${job.dueAt} (${parsed.summary})`);
    return;
  }

  const finalVerdict = parsed.verdict === "pass" ? "pass" : "fail";
  const destBucket = finalVerdict === "pass" ? "done" : "failed";
  const result = {
    id: job.id,
    verdict: finalVerdict,
    summary:
      parsed.verdict === "retry"
        ? `Retries exhausted (${job.attempts.length}): ${parsed.summary}`
        : parsed.summary,
    startedAt,
    finishedAt,
    attempts: job.attempts.length,
    verifySessionId: job.verifySessionId,
  };

  writeJsonAtomic(join(root, destBucket, `${job.id}.job.json`), job);
  writeJsonAtomic(join(root, destBucket, `${job.id}.result.json`), result);
  writeFileSync(join(root, destBucket, `${job.id}.output.md`), run.stdout || run.stderr || "", "utf8");
  if (existsSync(activePath)) unlinkSync(activePath);

  log(`Finished job ${job.id}: ${finalVerdict.toUpperCase()} — ${result.summary}`);
  notifyRexResult(job, result);
}

async function main() {
  if (!acquireLock()) {
    process.exit(0);
  }
  try {
    if (forceJobId) {
      for (const bucket of ["scheduled", "failed", "done"]) {
        const entry = listBucket(bucket, root).find(
          (e) => e.job.id === forceJobId || e.job.id.startsWith(forceJobId),
        );
        if (entry) {
          await processJob(entry.job, bucket);
          return;
        }
      }
      log(`Forced job ${forceJobId} not found.`);
      return;
    }

    const nowMs = Date.now();
    const due = listBucket("scheduled", root).filter((e) => Date.parse(e.job.dueAt) <= nowMs);
    for (const entry of due) {
      await processJob(entry.job, "scheduled");
    }
  } finally {
    releaseLock();
  }
}

main().catch((err) => {
  log(`Worker fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  releaseLock();
  process.exit(1);
});
