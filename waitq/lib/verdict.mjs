import { parseDurationMs } from "./time.mjs";

const FENCED_VERDICT_RE = /```waitq-verdict\s*\n([\s\S]*?)```/gi;
const DEFAULT_RETRY_AFTER_MS = 30 * 60_000;
const MIN_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_MS = 24 * 3_600_000;

/**
 * Extract the last ```waitq-verdict ... ``` JSON block from a headless Pi run.
 * Returns { verdict: "pass" | "fail" | "retry", summary: string, retryAfterMs?: number }.
 */
export function parseVerdict(output) {
  const text = String(output ?? "");
  let lastBlock = null;
  for (const match of text.matchAll(FENCED_VERDICT_RE)) {
    lastBlock = match[1];
  }
  if (!lastBlock) {
    return {
      verdict: "fail",
      summary: "Verifier output did not include a ```waitq-verdict``` JSON block.",
      parseError: true,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(lastBlock.trim());
  } catch (error) {
    return {
      verdict: "fail",
      summary: `Invalid waitq-verdict JSON: ${error instanceof Error ? error.message : String(error)}`,
      parseError: true,
    };
  }
  const verdict = String(parsed?.verdict ?? "").toLowerCase();
  if (verdict !== "pass" && verdict !== "fail" && verdict !== "retry") {
    return {
      verdict: "fail",
      summary: `Unexpected waitq-verdict value: ${String(parsed?.verdict)}`,
      parseError: true,
    };
  }
  const summary =
    typeof parsed?.summary === "string" && parsed.summary.trim().length > 0
      ? parsed.summary.trim()
      : `Verifier returned ${verdict} with no summary.`;

  if (verdict === "retry") {
    const rawDelay = parsed?.retryAfter ?? parsed?.retry_after;
    const parsedMs = typeof rawDelay === "string" ? parseDurationMs(rawDelay) : null;
    const retryAfterMs = Math.min(
      MAX_RETRY_AFTER_MS,
      Math.max(MIN_RETRY_AFTER_MS, parsedMs ?? DEFAULT_RETRY_AFTER_MS),
    );
    return { verdict, summary, retryAfterMs };
  }

  return { verdict, summary };
}
