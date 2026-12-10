/**
 * Async, deterministic, FIFO-queued `/land` daemon extension with fast-LLM
 * commit suggestion (`radius/deepseek-v4.1-flash`) and interactive multi-select.
 *
 * - Bare `/land` or natural-language `/land <description>`: fetches `origin/main`,
 *   asks `radius/deepseek-v4.1-flash` (given the current session + `Pi-Session` trailers)
 *   which unpushed commit(s) you mean, and opens a multi-select checklist with those
 *   commits pre-checked (Space to toggle, a for all, Enter to land).
 * - Explicit `/land <sha> [sha2...]` or `/land <oldest>..<newest>`: resolves exact
 *   SHAs directly and confirms cherry-pick order.
 * - Enqueues into `~/.pi/agent/land-queue/<repo>/` and runs via a detached background
 *   daemon (`~/.pi/agent/scripts/land-worker.sh`) — no Rex pane, $0 deploy-watch cost.
 *
 * Usage:
 *   /land                    - suggest & multi-select commit(s) to land
 *   /land fix [sha|desc]     - jump a fix commit to the FRONT of the queue and start daemon
 *   /land <description>      - suggest commit(s) matching description & multi-select
 *   /land <sha> [sha2...]    - land specific commit(s) in order
 *   /land <oldest>..<newest> - land a commit range
 *   /land status             - show daemon status, queue, and recent exit codes
 *   /land unlanded           - show unlanded commits across main & all recent worktrees
 *   /land logs               - show the tail of worker.log
 *   /land clear              - clear pending queue items
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, openSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Message, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

type CommitInfo = {
	sha: string;
	shortSha: string;
	subject: string;
	sessionIds: string[];
	branch?: string;
	branchDirtyCount?: number;
};

type CommitGroup = {
	branch: string;
	worktreePath: string;
	isCurrent: boolean;
	latestCommitTs: number;
	dirtyCount: number;
	commits: CommitInfo[];
};

type LandJob = {
	id: string;
	createdAt: string;
	repo: string;
	shas: string[];
	subjects: string[];
	verifyRadius: boolean;
};

type LandResult = {
	id: string;
	exitCode: number;
	status: string;
	pushedSha: string;
	deployedSha: string;
	message: string;
	finishedAt: string;
	logFile: string;
	shas: string[];
	subjects: string[];
};

type SuggestionResult = {
	shas: string[];
	reason: string;
	modelLabel: string;
};

type WorktreeUnlandedSummary = {
	path: string;
	branch: string;
	count: number;
	dirtyCount: number;
	subjects: string[];
};

const SUGGEST_PROVIDER = "radius";
const SUGGEST_MODEL_ID = "deepseek-v4.1-flash";

const SUGGEST_SYSTEM_PROMPT = `You select which unpushed git commits should be landed on origin/main based on the user's current coding session and optional request hint.

Rules:
- Choose commits from the provided unpushed commit list ONLY.
- Use the conversation context first: commits created, amended, reviewed, or discussed in this session belong even if another session wrote them.
- Use the Pi-Session trailer match as a strong signal when the conversation doesn't narrow it down.
- If the user provided a hint (e.g. "the stripe commits", "just the fix"), honor it strictly.
- Match by the commit subject/content (and Pi-Session trailer), NOT just the branch name. Never select an unrelated ancestor commit on a branch just because the branch name matches — if the session's actual changes appear to be uncommitted or missing from the list, return an empty "shas" array and explain why.
- If the session is empty or ambiguous and no commit clearly matches, return an empty "shas" array rather than guessing all commits.
- Return ONLY a single JSON object (no markdown fences, no commentary):
  {"shas": ["<shortSha>", ...], "reason": "<one concise sentence explaining the selection>"}`;

function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

function getWorkerScriptPath(): string {
	return path.join(getAgentDir(), "scripts", "land-worker.sh");
}

function getQueueDir(repoRoot: string): string {
	const hash = crypto.createHash("sha1").update(repoRoot).digest("hex").slice(0, 12);
	const base = path.basename(repoRoot).replace(/[^a-zA-Z0-9._-]/g, "_");
	return path.join(getAgentDir(), "land-queue", `${base}-${hash}`);
}

function getEffectiveCwd(ctx: ExtensionContext): string {
	let wtPath: string | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === "session-worktree") {
			const data = entry.data as { active?: boolean; path?: string } | undefined;
			wtPath = data?.active ? data.path : undefined;
		}
	}
	return wtPath && existsSync(wtPath) ? wtPath : ctx.cwd;
}

function getCurrentSessionId(ctx: ExtensionContext): string {
	const sm = ctx.sessionManager as { getSessionId?: () => string; getSessionFile?: () => string | undefined };
	if (typeof sm.getSessionId === "function") {
		const id = sm.getSessionId();
		if (id) return id;
	}
	const file = sm.getSessionFile?.();
	if (file) {
		const m = /_([0-9a-f-]{36})\.jsonl$/i.exec(file);
		if (m) return m[1];
	}
	return process.env.PI_SESSION_ID || "";
}

function buildCompactSessionContext(ctx: ExtensionContext): string {
	const lines: string[] = [];
	const branch = ctx.sessionManager.getBranch();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const msg = entry.message as { role?: string; content?: unknown };
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		let text = "";
		if (typeof msg.content === "string") {
			text = msg.content;
		} else if (Array.isArray(msg.content)) {
			text = msg.content
				.filter((c): c is { type: string; text?: string } => typeof c === "object" && c !== null && (c as { type?: string }).type === "text")
				.map((c) => c.text || "")
				.join("\n");
		}
		const trimmed = text.trim();
		if (!trimmed) continue;
		const clipped = trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed;
		lines.push(`[${msg.role}]: ${clipped}`);
	}
	const tail = lines.slice(-14).join("\n\n");
	return tail.length > 6000 ? tail.slice(-6000) : tail;
}

async function isWorkerAlive(queueDir: string): Promise<number | null> {
	const pidFile = path.join(queueDir, "worker.lock", "pid");
	try {
		const raw = (await fs.readFile(pidFile, "utf8")).trim();
		const pid = Number(raw);
		if (!Number.isInteger(pid) || pid <= 0) return null;
		process.kill(pid, 0);
		return pid;
	} catch {
		return null;
	}
}

async function getRepoInfo(
	pi: ExtensionAPI,
	cwd: string,
): Promise<{ repoRoot: string; queueKeyRoot: string; verifyRadius: boolean } | null> {
	const top = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
	if (top.code !== 0) return null;
	const repoRoot = top.stdout.trim();

	const wtList = await pi.exec("git", ["worktree", "list", "--porcelain"], { cwd: repoRoot });
	const firstWt = wtList.stdout
		.split("\n")
		.find((line) => line.startsWith("worktree "))
		?.slice("worktree ".length)
		.trim();
	const queueKeyRoot = firstWt || repoRoot;

	const remote = await pi.exec("git", ["remote", "get-url", "origin"], { cwd: repoRoot });
	const verifyRadius = remote.code === 0 && /earendil-works\/radius(\.git)?$/i.test(remote.stdout.trim());
	return { repoRoot, queueKeyRoot, verifyRadius };
}

async function getPatchIdsForShas(pi: ExtensionAPI, repoRoot: string, shas: string[]): Promise<Map<string, string>> {
	const result = new Map<string, string>();
	if (shas.length === 0) return result;
	// Compute stable git patch-ids in one pipeline so rebased/cherry-picked copies match.
	const res = await pi.exec(
		"sh",
		[
			"-c",
			'git show --format="commit %H" --patch "$@" 2>/dev/null | git patch-id --stable',
			"--",
			...shas,
		],
		{ cwd: repoRoot },
	);
	if (res.code !== 0 || !res.stdout.trim()) return result;
	for (const line of res.stdout.trim().split("\n")) {
		const [patchId, sha] = line.trim().split(/\s+/);
		if (patchId && sha && !/^0+$/.test(patchId)) {
			result.set(sha, patchId);
		}
	}
	return result;
}

async function getAlreadyLandedOrQueued(
	pi: ExtensionAPI,
	repoRoot: string,
	queueDir: string,
): Promise<{ shas: Set<string>; patchIds: Set<string> }> {
	const shas = new Set<string>();
	const [active, pending, done] = await Promise.all([
		readJobsInDir(path.join(queueDir, "active")),
		readJobsInDir(path.join(queueDir, "pending")),
		readResultsInDir(path.join(queueDir, "done")),
	]);
	for (const j of [...active, ...pending]) {
		for (const sha of j.shas) shas.add(sha);
	}
	// Include recent done jobs (last 40) so patch-id computation stays fast
	for (const r of done.slice(-40)) {
		if (r.exitCode === 0) {
			for (const sha of r.shas) shas.add(sha);
			if (r.pushedSha) shas.add(r.pushedSha);
			if (r.deployedSha) shas.add(r.deployedSha);
		}
	}
	const patchIdMap = await getPatchIdsForShas(pi, repoRoot, [...shas]);
	return { shas, patchIds: new Set(patchIdMap.values()) };
}

function formatRelativeAge(unixSec: number): string {
	if (!unixSec) return "";
	const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
	if (diff < 60) return "just now";
	if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
	if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
	return `${Math.floor(diff / 86400)}d ago`;
}

async function listUnpushedCommitsForWorktree(
	pi: ExtensionAPI,
	wtPath: string,
	branch: string,
	landedShas: Set<string>,
): Promise<{ commits: CommitInfo[]; latestCommitTs: number }> {
	const [logRes, cherryRes] = await Promise.all([
		pi.exec(
			"git",
			[
				"log",
				"--reverse",
				"--format=%H%x1f%h%x1f%ct%x1f%s%x1f%(trailers:key=Pi-Session,valueonly,separator=,)",
				"origin/main..HEAD",
			],
			{ cwd: wtPath },
		),
		pi.exec("git", ["cherry", "origin/main", "HEAD"], { cwd: wtPath }),
	]);
	if (logRes.code !== 0 || !logRes.stdout.trim()) return { commits: [], latestCommitTs: 0 };

	const patchMatchedOnOrigin = new Set<string>();
	if (cherryRes.code === 0 && cherryRes.stdout.trim()) {
		for (const line of cherryRes.stdout.trim().split("\n")) {
			if (line.startsWith("- ")) {
				patchMatchedOnOrigin.add(line.slice(2).trim());
			}
		}
	}

	let latestCommitTs = 0;
	const commits: CommitInfo[] = [];
	for (const line of logRes.stdout.trim().split("\n").filter(Boolean)) {
		const [sha, shortSha, tsRaw, subject, trailers = ""] = line.split("\x1f");
		if (patchMatchedOnOrigin.has(sha) || landedShas.has(sha)) continue;
		const ts = Number(tsRaw || "0");
		if (ts > latestCommitTs) latestCommitTs = ts;
		const sessionIds = trailers
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		commits.push({ sha, shortSha, subject, sessionIds, branch });
	}
	return { commits, latestCommitTs };
}

type WorktreeMeta = {
	path: string;
	head: string;
	branch: string;
	tipTs: number;
	isCurrent: boolean;
};

async function listRecentWorktrees(
	pi: ExtensionAPI,
	mainRoot: string,
	currentRepoRoot: string,
	includeCurrent = true,
): Promise<WorktreeMeta[]> {
	const wtListRes = await pi.exec("git", ["worktree", "list", "--porcelain"], { cwd: mainRoot });
	if (wtListRes.code !== 0) return [];

	const raw: Array<{ path: string; head: string; branch: string }> = [];
	let cur: { path?: string; head?: string; branch?: string } = {};
	for (const line of `${wtListRes.stdout}\n`.split("\n")) {
		if (line.startsWith("worktree ")) {
			cur = { path: line.slice("worktree ".length).trim() };
		} else if (line.startsWith("HEAD ")) {
			cur.head = line.slice("HEAD ".length).trim();
		} else if (line.startsWith("branch refs/heads/")) {
			cur.branch = line.slice("branch refs/heads/".length).trim();
		} else if (line === "" && cur.path) {
			if (existsSync(cur.path) && cur.head) {
				raw.push({
					path: cur.path,
					head: cur.head,
					branch: cur.branch || path.basename(cur.path),
				});
			}
			cur = {};
		}
	}
	if (raw.length === 0) return [];

	// Single git call to get tip commit timestamps for all worktrees (~20ms for 30+ worktrees),
	// so we skip stale worktrees before ever running `git cherry` or `git status` on them.
	const uniqueHeads = [...new Set(raw.map((r) => r.head))];
	const tsRes = await pi.exec("git", ["show", "-s", "--format=%H %ct", ...uniqueHeads], { cwd: mainRoot });
	const tsMap = new Map<string, number>();
	if (tsRes.code === 0 && tsRes.stdout.trim()) {
		for (const line of tsRes.stdout.trim().split("\n")) {
			const [sha, ts] = line.split(" ");
			if (sha && ts) tsMap.set(sha, Number(ts));
		}
	}

	const resolvedCurrent = path.resolve(currentRepoRoot);
	const resolvedMain = path.resolve(mainRoot);
	const staleCutoffSec = Math.floor(Date.now() / 1000) - 30 * 86400;

	return raw
		.map((r) => ({
			...r,
			tipTs: tsMap.get(r.head) ?? 0,
			isCurrent: path.resolve(r.path) === resolvedCurrent,
		}))
		.filter((w) => {
			if (!includeCurrent && w.isCurrent) return false;
			if (w.isCurrent || path.resolve(w.path) === resolvedMain) return true;
			return w.tipTs >= staleCutoffSec;
		});
}

async function listGroupedUnpushedCommits(
	pi: ExtensionAPI,
	mainRoot: string,
	currentRepoRoot: string,
	queueDir: string,
): Promise<CommitGroup[]> {
	const [worktrees, landed] = await Promise.all([
		listRecentWorktrees(pi, mainRoot, currentRepoRoot, true),
		getAlreadyLandedOrQueued(pi, mainRoot, queueDir),
	]);

	const rawGroups: CommitGroup[] = [];

	await Promise.all(
		worktrees.map(async (wt) => {
			const [statusRes, { commits, latestCommitTs }] = await Promise.all([
				pi.exec("git", ["status", "--porcelain"], { cwd: wt.path }),
				listUnpushedCommitsForWorktree(pi, wt.path, wt.branch, landed.shas),
			]);
			if (commits.length === 0) return;
			if (!wt.isCurrent && commits.length > 50) return;
			const dirtyCount = statusRes.stdout.trim() ? statusRes.stdout.trim().split("\n").length : 0;
			for (const c of commits) {
				c.branch = wt.branch;
				c.branchDirtyCount = dirtyCount;
			}
			rawGroups.push({
				branch: wt.branch,
				worktreePath: wt.path,
				isCurrent: wt.isCurrent,
				latestCommitTs: latestCommitTs || wt.tipTs,
				dirtyCount,
				commits,
			});
		}),
	);

	// Also filter out rebased/cherry-picked copies of queued or recently landed commits by patch-id.
	const allCandidateShas = [...new Set(rawGroups.flatMap((g) => g.commits.map((c) => c.sha)))];
	const candidatePatchIds =
		landed.patchIds.size > 0 ? await getPatchIdsForShas(pi, mainRoot, allCandidateShas) : new Map<string, string>();

	// Sort: current worktree first, then by most recent commit timestamp descending.
	rawGroups.sort((a, b) => {
		if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
		return b.latestCommitTs - a.latestCommitTs || a.branch.localeCompare(b.branch);
	});

	// Deduplicate commits across worktrees (by SHA and patch-id, keeping under highest-priority group).
	const seenShas = new Set<string>();
	const seenPatchIds = new Set<string>();
	const deduped: CommitGroup[] = [];
	for (const g of rawGroups) {
		const unique = g.commits.filter((c) => {
			if (seenShas.has(c.sha)) return false;
			const pid = candidatePatchIds.get(c.sha);
			if (pid && (landed.patchIds.has(pid) || seenPatchIds.has(pid))) return false;
			seenShas.add(c.sha);
			if (pid) seenPatchIds.add(pid);
			return true;
		});
		if (unique.length > 0) {
			deduped.push({ ...g, commits: unique });
		}
	}
	return deduped;
}

async function tryResolveExactCommitArgs(
	pi: ExtensionAPI,
	repoRoot: string,
	rawArgs: string,
): Promise<CommitInfo[] | null> {
	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return null;

	const commits: CommitInfo[] = [];
	const seen = new Set<string>();

	for (const token of tokens) {
		if (token.includes("..")) {
			const res = await pi.exec("git", ["rev-list", "--reverse", token], { cwd: repoRoot });
			if (res.code !== 0 || !res.stdout.trim()) return null;
			for (const sha of res.stdout.trim().split("\n").filter(Boolean)) {
				if (seen.has(sha)) continue;
				seen.add(sha);
				const meta = await pi.exec("git", ["show", "-s", "--format=%h%x1f%s", sha], { cwd: repoRoot });
				const [shortSha, subject = ""] = meta.stdout.trim().split("\x1f");
				commits.push({ sha, shortSha: shortSha || sha.slice(0, 9), subject, sessionIds: [] });
			}
		} else {
			const res = await pi.exec("git", ["rev-parse", "--verify", `${token}^{commit}`], { cwd: repoRoot });
			if (res.code !== 0) return null;
			const sha = res.stdout.trim();
			if (seen.has(sha)) continue;
			seen.add(sha);
			const meta = await pi.exec("git", ["show", "-s", "--format=%h%x1f%s", sha], { cwd: repoRoot });
			const [shortSha, subject = ""] = meta.stdout.trim().split("\x1f");
			commits.push({ sha, shortSha: shortSha || sha.slice(0, 9), subject, sessionIds: [] });
		}
	}

	return commits.length > 0 ? commits : null;
}

function fallbackPreselection(
	allCommits: CommitInfo[],
	defaultCommit: CommitInfo | undefined,
	sessionId: string,
	currentDirtyCount: number,
): SuggestionResult {
	if (sessionId) {
		const matched = allCommits.filter((c) => c.sessionIds.includes(sessionId));
		if (matched.length > 0) {
			return {
				shas: matched.map((c) => c.sha),
				reason: "Matched Pi-Session trailer from this session",
				modelLabel: "trailer",
			};
		}
	}
	if (currentDirtyCount > 0) {
		return {
			shas: [],
			reason: `⚠ ${currentDirtyCount} uncommitted file(s) on ${defaultCommit?.branch || "worktree"} — nothing auto-selected`,
			modelLabel: "dirty",
		};
	}
	return {
		shas: defaultCommit ? [defaultCommit.sha] : [],
		reason: defaultCommit?.branch ? `Defaulted to latest on ${defaultCommit.branch}` : "Defaulted to HEAD",
		modelLabel: "default",
	};
}

async function suggestCommitsWithFastLlm(
	ctx: ExtensionCommandContext,
	unpushed: CommitInfo[],
	sessionId: string,
	hint: string,
	signal: AbortSignal,
): Promise<SuggestionResult | null> {
	const fastModel = ctx.modelRegistry.find(SUGGEST_PROVIDER, SUGGEST_MODEL_ID) ?? ctx.model;
	if (!fastModel) return null;

	const modelLabel = `${fastModel.provider}/${fastModel.id}`;
	const commitListText = unpushed
		.map((c, idx) => {
			const dirtyNote = c.branchDirtyCount ? `, ${c.branchDirtyCount} UNCOMMITTED FILES` : "";
			const branchTag = c.branch ? `[${c.branch}${dirtyNote}] ` : "";
			const matchTag = sessionId && c.sessionIds.includes(sessionId) ? " [THIS SESSION TRAILER]" : "";
			return `${idx + 1}. ${branchTag}${c.shortSha} ${c.subject}${matchTag}`;
		})
		.join("\n");

	const convoText = buildCompactSessionContext(ctx);
	const userPrompt = [
		`Current Pi-Session ID: ${sessionId || "(unknown)"}`,
		hint ? `User's /land hint: ${hint}` : "User's /land hint: (none — infer from this session)",
		"",
		"Unpushed commits ahead of origin/main (oldest -> newest):",
		commitListText,
		"",
		"Recent conversation from this session:",
		convoText || "(empty session)",
	].join("\n");

	try {
		const userMessage: Message = {
			role: "user",
			content: [{ type: "text", text: userPrompt }],
			timestamp: Date.now(),
		};
		const response = await ctx.modelRegistry.complete(
			fastModel,
			{ systemPrompt: SUGGEST_SYSTEM_PROMPT, messages: [userMessage] },
			{
				signal,
				cacheRetention: "none",
				sessionId: uuidv7(),
			},
		);
		if (signal.aborted || response.stopReason === "aborted") return null;

		const raw = response.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			.join("\n");

		const jsonMatch = /\{[\s\S]*\}/.exec(raw);
		const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : raw) as { shas?: string[]; reason?: string };
		const suggestedFullShas: string[] = [];
		for (const candidate of parsed.shas ?? []) {
			const norm = String(candidate).trim().toLowerCase();
			if (!norm) continue;
			const found = unpushed.find(
				(c) => c.sha.toLowerCase().startsWith(norm) || c.shortSha.toLowerCase() === norm,
			);
			if (found && !suggestedFullShas.includes(found.sha)) {
				suggestedFullShas.push(found.sha);
			}
		}
		if (Array.isArray(parsed.shas)) {
			return {
				shas: suggestedFullShas,
				reason: parsed.reason?.trim() || "Suggested from session context",
				modelLabel,
			};
		}
	} catch {
		// Fall back silently to instant heuristic selection
	}

	return null;
}

async function scanOtherWorktreesUnlanded(
	pi: ExtensionAPI,
	mainRoot: string,
	currentRepoRoot: string,
	queueDir: string,
	includeCurrent = false,
): Promise<WorktreeUnlandedSummary[]> {
	const [worktrees, landed] = await Promise.all([
		listRecentWorktrees(pi, mainRoot, currentRepoRoot, includeCurrent),
		getAlreadyLandedOrQueued(pi, mainRoot, queueDir),
	]);
	const landedShas = landed.shas;
	const summaries: WorktreeUnlandedSummary[] = [];

	await Promise.all(
		worktrees.map(async (wt) => {
			const [cherryRes, statusRes] = await Promise.all([
				pi.exec("git", ["cherry", "origin/main", "HEAD"], { cwd: wt.path }),
				pi.exec("git", ["status", "--porcelain"], { cwd: wt.path }),
			]);
			const dirtyCount = statusRes.stdout.trim() ? statusRes.stdout.trim().split("\n").length : 0;
			const unlandedShas = cherryRes.stdout
				.split("\n")
				.filter((l) => l.startsWith("+ "))
				.map((l) => l.slice(2).trim())
				.filter((sha) => sha && !landedShas.has(sha));

			if (unlandedShas.length === 0 && dirtyCount === 0) return;
			if (!wt.isCurrent && unlandedShas.length > 50) return;

			const subjects: string[] = [];
			if (includeCurrent && unlandedShas.length > 0) {
				const subRes = await pi.exec("git", ["show", "-s", "--format=%h %s", ...unlandedShas.slice(0, 6)], {
					cwd: wt.path,
				});
				if (subRes.code === 0 && subRes.stdout.trim()) {
					subjects.push(...subRes.stdout.trim().split("\n"));
				}
			}

			summaries.push({
				path: wt.path,
				branch: wt.branch,
				count: unlandedShas.length,
				dirtyCount,
				subjects,
			});
		}),
	);

	return summaries.sort((a, b) => a.branch.localeCompare(b.branch));
}

async function showMultiSelectCommitPicker(
	ctx: ExtensionCommandContext,
	groups: CommitGroup[],
	initialSuggestion: SuggestionResult,
	sessionId: string,
	asyncSuggestionPromise: Promise<SuggestionResult | null> | null,
	abortController: AbortController,
): Promise<CommitInfo[] | null> {
	type DisplayRow =
		| { type: "header"; group: CommitGroup }
		| { type: "commit"; commit: CommitInfo; commitIndex: number };

	const commits = groups.flatMap((g) => g.commits);
	const rows: DisplayRow[] = [];
	let commitIndex = 0;
	for (const group of groups) {
		rows.push({ type: "header", group });
		for (const commit of group.commits) {
			rows.push({ type: "commit", commit, commitIndex: commitIndex++ });
		}
	}

	return ctx.ui.custom<CommitInfo[] | null>((tui, theme, _kb, done) => {
		const selected = new Set<string>(initialSuggestion.shas);
		let suggestion = initialSuggestion;
		let llmPending = asyncSuggestionPromise !== null;
		let userTouched = false;
		let closed = false;
		let cursor = Math.max(
			0,
			commits.findIndex((c) => selected.has(c.sha)),
		);
		const topBorder = new DynamicBorder((s) => theme.fg("accent", s));
		const bottomBorder = new DynamicBorder((s) => theme.fg("accent", s));

		const finish = (result: CommitInfo[] | null) => {
			if (closed) return;
			closed = true;
			abortController.abort();
			done(result);
		};

		if (asyncSuggestionPromise) {
			void asyncSuggestionPromise.then((llmResult) => {
				llmPending = false;
				if (closed) return;
				if (llmResult && !userTouched) {
					selected.clear();
					for (const sha of llmResult.shas) selected.add(sha);
					suggestion = llmResult;
					const firstIdx = commits.findIndex((c) => selected.has(c.sha));
					if (firstIdx >= 0) cursor = firstIdx;
				}
				tui.requestRender();
			});
		}

		return {
			render(width: number): string[] {
				const lines: string[] = [];
				lines.push(...topBorder.render(width));
				lines.push(
					truncateToWidth(
						theme.fg(
							"accent",
							theme.bold(` Land commits to origin/main (oldest → newest per branch)  [${selected.size} selected]`),
						),
						width,
					),
				);
				const statusNote = llmPending
					? `${suggestion.reason} • refining with ${SUGGEST_MODEL_ID}…`
					: `${suggestion.reason} (${suggestion.modelLabel})`;
				lines.push(truncateToWidth(theme.fg("dim", ` ${statusNote}`), width));
				lines.push("");

				const maxVisible = 18;
				const cursorRowIdx = rows.findIndex((r) => r.type === "commit" && r.commitIndex === cursor);
				let start = Math.max(
					0,
					Math.min(cursorRowIdx - Math.floor(maxVisible / 2), Math.max(0, rows.length - maxVisible)),
				);
				if (start > 0 && rows[start - 1]?.type === "header") start -= 1;
				const end = Math.min(rows.length, start + maxVisible);

				if (start > 0) {
					lines.push(theme.fg("dim", `  … ${start} line(s) above`));
				}

				for (let i = start; i < end; i++) {
					const row = rows[i];
					if (row.type === "header") {
						const g = row.group;
						const metaParts: string[] = [];
						if (g.isCurrent) metaParts.push("current");
						const age = formatRelativeAge(g.latestCommitTs);
						if (age) metaParts.push(age);
						if (g.dirtyCount > 0) metaParts.push(`${g.dirtyCount} dirty`);
						const meta = metaParts.length > 0 ? theme.fg("dim", ` (${metaParts.join(", ")})`) : "";
						lines.push(truncateToWidth(` ${theme.bold(g.branch)}${meta}`, width));
					} else {
						const c = row.commit;
						const isCursor = row.commitIndex === cursor;
						const isChecked = selected.has(c.sha);
						const pointer = isCursor ? theme.fg("accent", "▸") : " ";
						const box = isChecked ? theme.fg("success", "[x]") : theme.fg("dim", "[ ]");
						const shaPart = isCursor ? theme.fg("accent", c.shortSha) : theme.fg("warning", c.shortSha);
						const sessionTag =
							sessionId && c.sessionIds.includes(sessionId) ? theme.fg("dim", " (session)") : "";
						const text = `   ${pointer} ${box} ${shaPart} ${c.subject}${sessionTag}`;
						lines.push(truncateToWidth(text, width));
					}
				}

				if (end < rows.length) {
					lines.push(theme.fg("dim", `  … ${rows.length - end} line(s) below`));
				}

				lines.push("");
				lines.push(
					truncateToWidth(
						theme.fg("dim", " ↑/↓ move • Space toggle • a all/none • Enter land selected • Esc cancel"),
						width,
					),
				);
				lines.push(...bottomBorder.render(width));
				return lines;
			},
			handleInput(data: string) {
				if (matchesKey(data, Key.up) || data === "k") {
					cursor = cursor > 0 ? cursor - 1 : commits.length - 1;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.down) || data === "j") {
					cursor = cursor < commits.length - 1 ? cursor + 1 : 0;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.space) || data === " ") {
					userTouched = true;
					const sha = commits[cursor]?.sha;
					if (sha) {
						if (selected.has(sha)) selected.delete(sha);
						else selected.add(sha);
					}
					tui.requestRender();
					return;
				}
				if (data === "a" || data === "A") {
					userTouched = true;
					if (selected.size === commits.length) {
						selected.clear();
					} else {
						for (const c of commits) selected.add(c.sha);
					}
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.enter)) {
					const chosen = commits.filter((c) => selected.has(c.sha));
					if (chosen.length === 0) {
						return;
					}
					finish(chosen);
					return;
				}
				if (matchesKey(data, Key.escape) || data === "q" || data === "\x03") {
					finish(null);
				}
			},
			invalidate() {
				topBorder.invalidate();
				bottomBorder.invalidate();
			},
		};
	});
}

async function readJobsInDir(dir: string): Promise<LandJob[]> {
	try {
		const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".job")).sort();
		const jobs: LandJob[] = [];
		for (const f of files) {
			try {
				jobs.push(JSON.parse(await fs.readFile(path.join(dir, f), "utf8")) as LandJob);
			} catch {
				// Ignore malformed file
			}
		}
		return jobs;
	} catch {
		return [];
	}
}

async function readResultsInDir(dir: string): Promise<LandResult[]> {
	try {
		const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".result.json")).sort();
		const results: LandResult[] = [];
		for (const f of files) {
			try {
				results.push(JSON.parse(await fs.readFile(path.join(dir, f), "utf8")) as LandResult);
			} catch {
				// Ignore malformed file
			}
		}
		return results;
	} catch {
		return [];
	}
}

async function ensureDaemonRunning(
	repoRoot: string,
	queueDir: string,
): Promise<{ alreadyRunning: boolean; pid?: number; logPath: string }> {
	const logPath = path.join(queueDir, "worker.log");
	const alivePid = await isWorkerAlive(queueDir);

	// Always spawn land-worker.sh even if an active worker PID exists: the worker's
	// standby lock guarantees zero shutdown-race orphans, and exits immediately if
	// both an active worker and a standby waiter are already running.
	await fs.mkdir(queueDir, { recursive: true });
	const outFd = openSync(logPath, "a");
	const child = spawn(getWorkerScriptPath(), [queueDir], {
		cwd: repoRoot,
		stdio: ["ignore", outFd, outFd],
		detached: true,
	});
	child.unref();
	return { alreadyRunning: Boolean(alivePid), pid: alivePid ?? child.pid, logPath };
}

export default function landExtension(pi: ExtensionAPI) {
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	const watchedJobIds = new Set<string>();

	function stopPolling() {
		if (pollTimer) {
			clearInterval(pollTimer);
			pollTimer = null;
		}
	}

	function startWatching(queueDir: string, ctx: ExtensionContext) {
		if (!ctx.hasUI || pollTimer) return;

		const tick = async () => {
			const [active, pending, done, failed] = await Promise.all([
				readJobsInDir(path.join(queueDir, "active")),
				readJobsInDir(path.join(queueDir, "pending")),
				readResultsInDir(path.join(queueDir, "done")),
				readResultsInDir(path.join(queueDir, "failed")),
			]);

			const completedById = new Map<string, LandResult>();
			for (const r of [...done, ...failed]) {
				completedById.set(r.id, r);
			}

			for (const id of [...watchedJobIds]) {
				const res = completedById.get(id);
				if (!res) continue;
				watchedJobIds.delete(id);
				const sha = (res.deployedSha || res.pushedSha || "").slice(0, 9);
				const subjects = res.subjects.length > 0 ? res.subjects.join(", ") : sha || id;
				if (res.exitCode === 0) {
					ctx.ui.notify(`✓ Landed & live on origin/main (${sha}): ${subjects}`, "info");
				} else {
					ctx.ui.notify(`✗ Land failed (exit ${res.exitCode} — ${res.status}): ${res.message} [${subjects}]`, "error");
				}
			}

			if (active.length === 0 && pending.length === 0 && watchedJobIds.size === 0) {
				stopPolling();
			}
		};

		void tick();
		pollTimer = setInterval(() => {
			void tick();
		}, 4000);
	}

	pi.on("session_shutdown", () => {
		stopPolling();
	});

	const handleLandCommand = async (args: string, ctx: ExtensionCommandContext) => {
			const trimmed = args.trim();
			const effectiveCwd = getEffectiveCwd(ctx);
			const repoInfo = await getRepoInfo(pi, effectiveCwd);
			if (!repoInfo) {
				ctx.ui.notify("Not inside a git repository.", "error");
				return;
			}
			const { repoRoot, queueKeyRoot, verifyRadius } = repoInfo;
			const queueDir = getQueueDir(queueKeyRoot);
			const logPath = path.join(queueDir, "worker.log");

			if (trimmed === "status") {
				const [pid, active, pending, done, failed] = await Promise.all([
					isWorkerAlive(queueDir),
					readJobsInDir(path.join(queueDir, "active")),
					readJobsInDir(path.join(queueDir, "pending")),
					readResultsInDir(path.join(queueDir, "done")),
					readResultsInDir(path.join(queueDir, "failed")),
				]);
				const lines = [
					`Land daemon: ${pid ? `running (PID ${pid})` : "idle"}`,
					`Queue: ${active.length} active, ${pending.length} pending`,
				];
				for (const j of active) lines.push(`  [active]  ${j.id}  ${j.subjects.join(" ; ")}`);
				for (const j of pending) lines.push(`  [pending] ${j.id}  ${j.subjects.join(" ; ")}`);
				const recent = [...done, ...failed]
					.sort((a, b) => a.finishedAt.localeCompare(b.finishedAt))
					.slice(-4);
				if (recent.length > 0) {
					lines.push("Recent:");
					for (const r of recent) {
						const sha = (r.deployedSha || r.pushedSha || "").slice(0, 9) || "—";
						lines.push(`  [${r.status} exit=${r.exitCode}] ${sha}  ${r.subjects[0] || r.id}`);
					}
				}
				lines.push(`Logs: tail -f ${logPath}`);
				ctx.ui.notify(lines.join("\n"), failed.length > 0 && !pid ? "warning" : "info");
				return;
			}

			if (trimmed === "unlanded") {
				const summaries = await scanOtherWorktreesUnlanded(pi, queueKeyRoot, repoRoot, queueDir, true);
				if (summaries.length === 0) {
					ctx.ui.notify("No recent unlanded commits across worktrees.", "info");
					return;
				}
				const lines: string[] = [];
				for (const w of summaries) {
					const dirty = w.dirtyCount > 0 ? `, ${w.dirtyCount} dirty` : "";
					lines.push(`${w.branch} (${w.path.replace(os.homedir(), "~")}${dirty}):`);
					for (const s of w.subjects) lines.push(`  + ${s}`);
					if (w.count > w.subjects.length) lines.push(`  … +${w.count - w.subjects.length} more`);
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (trimmed === "logs") {
				try {
					const raw = await fs.readFile(logPath, "utf8");
					const tail = raw.trim().split("\n").slice(-20).join("\n");
					ctx.ui.notify(`${tail}\n\nLive tail: landq log -f`, "info");
				} catch {
					ctx.ui.notify(`No log yet at ${logPath}`, "info");
				}
				return;
			}

			if (trimmed === "clear") {
				const pendingDir = path.join(queueDir, "pending");
				const pending = await readJobsInDir(pendingDir);
				for (const j of pending) {
					await fs.unlink(path.join(pendingDir, `${j.id}.job`)).catch(() => {});
				}
				ctx.ui.notify(`Cleared ${pending.length} pending land job(s).`, "info");
				return;
			}

			if (!existsSync(getWorkerScriptPath())) {
				ctx.ui.notify(`Missing worker script: ${getWorkerScriptPath()}`, "error");
				return;
			}

			let jumpToFront = false;
			let effectiveArgs = trimmed;
			if (trimmed === "fix" || trimmed.startsWith("fix ")) {
				jumpToFront = true;
				effectiveArgs = trimmed.slice(3).trim();
			}

			let selected: CommitInfo[] = [];

			// If the user passed explicit SHAs/ranges, resolve directly without an LLM call.
			const exactCommits = effectiveArgs ? await tryResolveExactCommitArgs(pi, repoRoot, effectiveArgs) : null;
			if (exactCommits) {
				const landed = await getAlreadyLandedOrQueued(pi, queueKeyRoot, queueDir);
				const exactPatchIds =
					landed.patchIds.size > 0
						? await getPatchIdsForShas(
								pi,
								queueKeyRoot,
								exactCommits.map((c) => c.sha),
							)
						: new Map<string, string>();
				const dupes = exactCommits.filter((c) => {
					const pid = exactPatchIds.get(c.sha);
					return landed.shas.has(c.sha) || Boolean(pid && landed.patchIds.has(pid));
				});
				if (dupes.length > 0) {
					ctx.ui.notify(
						`Already queued or landed: ${dupes.map((c) => `${c.shortSha} ${c.subject}`).join(", ")}`,
						"warning",
					);
					return;
				}
				selected = exactCommits;
				if (ctx.hasUI) {
					const summary = selected.map((c, i) => `${i + 1}. ${c.shortSha} ${c.subject}`).join("\n");
					const ok = await ctx.ui.confirm(
						`Land ${selected.length} commit(s) to origin/main (in this order)?`,
						summary,
					);
					if (!ok) {
						ctx.ui.notify("Cancelled.", "info");
						return;
					}
				}
			} else {
				if (!ctx.hasUI) {
					ctx.ui.notify("Usage: /land <sha> [sha2...] (interactive picker requires TUI)", "error");
					return;
				}
				// Open immediately using local origin/main across main + all recent worktrees (grouped by branch).
				const groups = await listGroupedUnpushedCommits(pi, queueKeyRoot, repoRoot, queueDir);
				const unpushed = groups.flatMap((g) => g.commits);
				if (unpushed.length === 0) {
					ctx.ui.notify("No unpushed commits ahead of local origin/main across recent worktrees.", "info");
					return;
				}

				const sessionId = getCurrentSessionId(ctx);
				const currentGroup = groups.find((g) => g.isCurrent);
				const topGroup = currentGroup ?? groups[0];
				const defaultCommit = topGroup.commits[topGroup.commits.length - 1];
				const currentStatusRes = await pi.exec("git", ["status", "--porcelain"], { cwd: repoRoot });
				const currentDirtyCount = currentStatusRes.stdout.trim()
					? currentStatusRes.stdout.trim().split("\n").length
					: 0;
				const dirtyCount = currentDirtyCount || topGroup.dirtyCount;
				const initialSuggestion =
					unpushed.length === 1 && !effectiveArgs && dirtyCount === 0
						? {
								shas: [unpushed[0].sha],
								reason: "Only unpushed commit ahead of origin/main",
								modelLabel: "single",
							}
						: fallbackPreselection(unpushed, defaultCommit, sessionId, dirtyCount);

				const abortController = new AbortController();
				const shouldQueryLlm = unpushed.length > 1 || Boolean(effectiveArgs);
				const asyncSuggestion = shouldQueryLlm
					? suggestCommitsWithFastLlm(ctx, unpushed, sessionId, effectiveArgs, abortController.signal)
					: null;

				const picked = await showMultiSelectCommitPicker(
					ctx,
					groups,
					initialSuggestion,
					sessionId,
					asyncSuggestion,
					abortController,
				);
				if (!picked || picked.length === 0) {
					ctx.ui.notify("Cancelled.", "info");
					return;
				}
				selected = picked;
			}

			if (selected.length === 0) return;

			const pendingDir = path.join(queueDir, "pending");
			await fs.mkdir(pendingDir, { recursive: true });
			const rand = crypto.randomBytes(3).toString("hex");
			const id = jumpToFront ? `0000000000000-${Date.now()}-${rand}` : `${Date.now()}-${rand}`;
			const existingPending = await readJobsInDir(pendingDir);
			const wasPaused = !(await isWorkerAlive(queueDir)) && existingPending.length > 0;
			const job: LandJob = {
				id,
				createdAt: new Date().toISOString(),
				repo: repoRoot,
				shas: selected.map((c) => c.sha),
				subjects: selected.map((c) => `${c.shortSha} ${c.subject}`),
				verifyRadius,
			};
			await fs.writeFile(path.join(pendingDir, `${id}.job`), `${JSON.stringify(job, null, 2)}\n`, "utf8");

			watchedJobIds.add(id);
			const commitList = selected.map((c) => `${c.shortSha} ${c.subject}`).join(", ");
			if (wasPaused && !jumpToFront) {
				ctx.ui.notify(
					`Queued ${selected.length} commit(s) [job ${id}]: ${commitList}\nQueue is paused (${existingPending.length + 1} pending after deploy failure). Run /land fix to land a fix first, or \`landq resume\`.`,
					"warning",
				);
				return;
			}

			const daemon = await ensureDaemonRunning(repoRoot, queueDir);
			startWatching(queueDir, ctx);

			const frontNote = jumpToFront ? " (front of queue)" : "";
			const daemonMsg = daemon.alreadyRunning
				? `Queued${frontNote} behind active daemon (PID ${daemon.pid}).`
				: `Started background daemon${frontNote} (PID ${daemon.pid ?? "?"}).`;
			ctx.ui.notify(
				`Landing ${selected.length} commit(s) [job ${id}]: ${commitList}\n${daemonMsg} Tail: landq log -f`,
				"info",
			);
	};

	pi.registerCommand("land", {
		description: "Suggest & multi-select commit(s) to land on origin/main via a background daemon",
		handler: handleLandCommand,
	});

	pi.registerCommand("landfix", {
		description: "Jump a fix commit to the front of the land queue and resume paused jobs",
		handler: async (args, ctx) => {
			await handleLandCommand(`fix ${args}`.trim(), ctx);
		},
	});
}
