import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { enqueueJob, findJob, listAllJobs, removeJob } from "../lib/queue.mjs";
import { formatRelativeTime, parseDurationMs, parseWhen } from "../lib/time.mjs";
import { parseVerdict } from "../lib/verdict.mjs";

describe("time parsing", () => {
  const now = new Date("2026-12-14T15:00:00.000Z");

  it("parses relative durations", () => {
    assert.equal(parseDurationMs("+30m"), 30 * 60_000);
    assert.equal(parseDurationMs("6h"), 6 * 3_600_000);
    assert.equal(parseDurationMs("+1d12h"), 36 * 3_600_000);
    assert.equal(parseWhen("+6h", now).toISOString(), "2026-12-14T21:00:00.000Z");
  });

  it("parses UTC time-of-day as next occurrence", () => {
    assert.equal(parseWhen("10:30Z", now).toISOString(), "2026-12-15T10:30:00.000Z");
    assert.equal(parseWhen("18:00Z", now).toISOString(), "2026-12-14T18:00:00.000Z");
  });

  it("parses tomorrow UTC and ISO timestamps", () => {
    assert.equal(parseWhen("tomorrow 10:30Z", now).toISOString(), "2026-12-15T10:30:00.000Z");
    assert.equal(parseWhen("2026-12-15T10:30Z", now).toISOString(), "2026-12-15T10:30:00.000Z");
  });

  it("formats relative times", () => {
    assert.equal(formatRelativeTime("2026-12-14T15:30:00.000Z", now), "in 30m");
    assert.equal(formatRelativeTime("2026-12-14T21:30:00.000Z", now), "in 6h30m");
  });
});

describe("verdict parsing", () => {
  it("extracts pass, fail, and retry verdicts from fenced blocks", () => {
    const pass = parseVerdict(
      'Checked DB.\n```waitq-verdict\n{"verdict":"pass","summary":"Watermark is 2026-12-15"}\n```',
    );
    assert.deepEqual(pass, { verdict: "pass", summary: "Watermark is 2026-12-15" });

    const retry = parseVerdict(
      'Cron not run yet.\n```waitq-verdict\n{"verdict":"retry","summary":"Waiting for 10:20 cron","retryAfter":"20m"}\n```',
    );
    assert.deepEqual(retry, {
      verdict: "retry",
      summary: "Waiting for 10:20 cron",
      retryAfterMs: 20 * 60_000,
    });

    const missing = parseVerdict("No verdict block here.");
    assert.equal(missing.verdict, "fail");
    assert.equal(missing.parseError, true);
  });
});

describe("queue lifecycle", () => {
  it("enqueues, finds by prefix, lists, and removes jobs", () => {
    const dir = mkdtempSync(join(tmpdir(), "waitq-test-"));
    try {
      const job = enqueueJob(
        {
          dueAt: new Date("2026-12-15T10:30:00.000Z"),
          prompt: "Check openrouter-daily-accounting-rollup",
          title: "openrouter rollup",
          cwd: "/tmp/repo",
          repo: "/tmp/repo",
          shas: ["52a04ab68"],
        },
        dir,
      );
      assert.equal(listAllJobs(dir).length, 1);
      const found = findJob(job.id.slice(0, 12), dir);
      assert.equal(found?.job.id, job.id);
      assert.equal(found?.bucket, "scheduled");

      const removed = removeJob(job.id, dir);
      assert.equal(removed?.job.id, job.id);
      assert.equal(listAllJobs(dir).length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
