/**
 * Pi `/wait` extension — interactive front-end and agent tools for `waitq`,
 * the local delayed verification queue paired with `landq`.
 *
 * Usage:
 *   /wait <when> <prompt>     - schedule a delayed read-only verification check
 *   /wait ls [--all]          - list scheduled, active, and recent checks
 *   /wait show <id>           - show verdict & full output for a check
 *   /wait rm <id>             - remove/cancel a scheduled check
 *   /wait run <id>            - trigger a check immediately (detached)
 *
 * Also registers `waitq_schedule` and `waitq_list` tools so the agent can
 * schedule or inspect delayed checks directly during a session.
 */

import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

function waitqBin(): string {
  return process.env.WAITQ_BIN || path.join(os.homedir(), ".local", "bin", "waitq");
}

function runWaitq(args: string[], cwd: string): { ok: boolean; output: string } {
  try {
    const stdout = execFileSync(waitqBin(), args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: stdout.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
    return { ok: false, output: combined || "waitq failed" };
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "waitq_schedule",
    label: "waitq schedule",
    description:
      "Schedule a local delayed read-only verification check in waitq (runs a headless Pi session at the scheduled time, retries if the event hasn't happened yet, and opens a Rex tab on failure).",
    parameters: Type.Object({
      when: Type.String({
        description:
          'When to run: relative (+6h, +30m, +2d), UTC time (10:30Z), "tomorrow 10:30Z", or ISO 8601 timestamp (2026-12-15T10:30Z).',
      }),
      prompt: Type.String({
        description:
          "Clear description of what to verify in production/live sources and what counts as pass vs fail vs retry.",
      }),
      title: Type.Optional(Type.String({ description: "Short display title for waitq ls and Rex tabs." })),
      shas: Type.Optional(
        Type.Array(Type.String(), { description: "Related git commit SHAs to include as context." }),
      ),
      model: Type.Optional(Type.String({ description: "Optional model override for the headless verifier." })),
      retries: Type.Optional(Type.Number({ description: "Max retry attempts if verifier returns retry (default 3)." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cliArgs = ["add", params.when];
      if (params.title) cliArgs.push("--title", params.title);
      for (const sha of params.shas ?? []) cliArgs.push("--sha", sha);
      if (params.model) cliArgs.push("--model", params.model);
      if (params.retries !== undefined) cliArgs.push("--retries", String(Math.floor(params.retries)));
      cliArgs.push(params.prompt);

      const res = runWaitq(cliArgs, ctx.cwd);
      return {
        content: [{ type: "text", text: res.output }],
        isError: !res.ok,
      };
    },
  });

  pi.registerTool({
    name: "waitq_list",
    label: "waitq list",
    description: "List scheduled, running, passed, and failed waitq delayed verification checks.",
    parameters: Type.Object({
      all: Type.Optional(Type.Boolean({ description: "Include checks from all repositories (default: current repo)." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cliArgs = ["ls"];
      if (params.all) cliArgs.push("--all");
      const res = runWaitq(cliArgs, ctx.cwd);
      return {
        content: [{ type: "text", text: res.output }],
        isError: !res.ok,
      };
    },
  });

  pi.registerCommand("wait", {
    description: "Schedule or inspect waitq delayed verification checks (/wait <when> <prompt> | ls | show | rm | run)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      if (!trimmed || trimmed === "ls" || trimmed === "status") {
        const res = runWaitq(["ls"], ctx.cwd);
        ctx.ui.notify(res.output, res.ok ? "info" : "error");
        return;
      }

      const tokens = trimmed.split(/\s+/);
      const sub = tokens[0];
      if (sub === "ls" || sub === "show" || sub === "rm" || sub === "ack") {
        const res = runWaitq(tokens, ctx.cwd);
        ctx.ui.notify(res.output, res.ok ? "info" : "error");
        return;
      }

      if (sub === "run" && tokens[1]) {
        const child = spawn(waitqBin(), ["run", tokens[1]], {
          cwd: ctx.cwd,
          detached: true,
          stdio: "ignore",
        });
        child.unref();
        ctx.ui.notify(`Started waitq check ${tokens[1]} in background (pid ${child.pid})`, "info");
        return;
      }

      // Otherwise treat as `/wait <when> <prompt...>`
      let when = tokens[0];
      let promptTokens = tokens.slice(1);
      if (when.toLowerCase() === "tomorrow" && tokens.length >= 3) {
        when = `${tokens[0]} ${tokens[1]}`;
        promptTokens = tokens.slice(2);
      }
      if (!promptTokens.length) {
        ctx.ui.notify("Usage: /wait <when> <prompt>  (e.g. /wait 10:30Z check rollup backfill)", "warning");
        return;
      }
      const res = runWaitq(["add", when, promptTokens.join(" ")], ctx.cwd);
      ctx.ui.notify(res.output, res.ok ? "info" : "error");
    },
  });
}
