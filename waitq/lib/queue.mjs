import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export const BUCKETS = ["scheduled", "active", "done", "failed"];

export function queueRoot() {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return process.env.WAITQ_DIR || join(agentDir, "wait-queue");
}

export function ensureQueueDirs(root = queueRoot()) {
  for (const dir of [...BUCKETS, "logs"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  return root;
}

export function resolveRepoRoot(cwd = process.cwd()) {
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const absCommon = resolve(cwd, commonDir);
    if (basename(absCommon) === ".git") {
      return resolve(absCommon, "..");
    }
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return resolve(cwd);
  }
}

export function makeJobId(dueAt) {
  const compact = dueAt
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `${compact}-${randomBytes(3).toString("hex")}`;
}

export function writeJsonAtomic(filePath, value) {
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(3).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

export function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function enqueueJob(
  {
    dueAt,
    prompt,
    title,
    cwd = process.cwd(),
    repo = resolveRepoRoot(cwd),
    shas = [],
    sourceSessionId = process.env.PI_SESSION_ID || null,
    model = null,
    maxRetries = 3,
    notifyRex = true,
  },
  root = queueRoot(),
) {
  ensureQueueDirs(root);
  const dueDate = dueAt instanceof Date ? dueAt : new Date(dueAt);
  const id = makeJobId(dueDate);
  const derivedTitle =
    (title && title.trim()) ||
    prompt
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 52);

  const job = {
    id,
    createdAt: new Date().toISOString(),
    dueAt: dueDate.toISOString(),
    repo: resolve(repo),
    cwd: resolve(cwd),
    title: derivedTitle,
    prompt: prompt.trim(),
    shas: shas.filter(Boolean),
    sourceSessionId: sourceSessionId || null,
    verifySessionId: `waitq-${id}`,
    model: model || null,
    maxRetries: Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 3,
    attempts: [],
    notifyRex: Boolean(notifyRex),
  };

  const target = join(root, "scheduled", `${id}.job.json`);
  writeJsonAtomic(target, job);
  return job;
}

export function listBucket(bucket, root = queueRoot()) {
  const dir = join(root, bucket);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".job.json"))
    .sort();
  const entries = [];
  for (const file of files) {
    const job = readJsonSafe(join(dir, file));
    if (!job) continue;
    const resultPath = join(dir, `${job.id}.result.json`);
    const result = existsSync(resultPath) ? readJsonSafe(resultPath) : null;
    entries.push({ bucket, job, result });
  }
  return entries;
}

export function listAllJobs(root = queueRoot()) {
  return BUCKETS.flatMap((bucket) => listBucket(bucket, root));
}

export function findJob(idOrPrefix, root = queueRoot()) {
  const all = listAllJobs(root);
  const exact = all.find((e) => e.job.id === idOrPrefix);
  if (exact) return exact;
  const matches = all.filter((e) => e.job.id.startsWith(idOrPrefix) || e.job.id.includes(idOrPrefix));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous job id "${idOrPrefix}" (matches ${matches.map((m) => m.job.id).join(", ")})`,
    );
  }
  return null;
}

export function removeJob(idOrPrefix, root = queueRoot()) {
  const found = findJob(idOrPrefix, root);
  if (!found) return null;
  if (found.bucket === "active") {
    throw new Error(`Job ${found.job.id} is currently active and cannot be removed.`);
  }
  const dir = join(root, found.bucket);
  for (const suffix of [".job.json", ".result.json", ".output.md"]) {
    const p = join(dir, `${found.job.id}${suffix}`);
    if (existsSync(p)) unlinkSync(p);
  }
  return found;
}

export function workerPid(root = queueRoot()) {
  const pidPath = join(root, "worker.lock", "pid");
  if (!existsSync(pidPath)) return null;
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

export function spawnWorkerDetached(workerScriptPath, args = []) {
  const child = spawn(process.execPath, [workerScriptPath, ...args], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  return child.pid;
}

export function cleanupStaleLock(lockDir) {
  if (!existsSync(lockDir)) return;
  const pidPath = join(lockDir, "pid");
  if (existsSync(pidPath)) {
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return; // still alive
      } catch {
        // stale
      }
    }
  }
  rmSync(lockDir, { recursive: true, force: true });
}
