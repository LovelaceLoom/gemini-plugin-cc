#!/usr/bin/env node
// Stop-time review gate for the Antigravity CLI (`agy`) companion.
//
// Activated only when /gemini:setup --enable-review-gate has been run for
// the workspace identified by the hook's `cwd` field. On Stop, it asks
// agy whether the previous Claude turn actually shipped code changes
// and, if so, whether they should ship.
//
// Returns hook JSON in Claude Code's Stop-hook format:
//   (no output / empty)              → allow stop (default)
//   { "decision": "block", "reason": "..." } → block stop; reason shown to model
//
// Failure modes (agy missing, auth missing, parse error, timeout) all
// fall through as "allow" — the review gate is a soft suggestion gate, not
// a CI blocker. A broken agy install must not strand the user.

import fs from "node:fs";
import { spawn } from "node:child_process";
import { readConfig } from "./lib/state.mjs";
import { which, classifyAuthBlob, geminiBaseArgs, cleanGeminiEnv, CLI_BINARY, agyPrintTimeoutDuration, detectAgyPrintTimeout } from "./lib/gemini.mjs";
import { captureDiff } from "./lib/git.mjs";
import { buildStopGatePrompt } from "./lib/prompts.mjs";
import { parseVerdict } from "./lib/verdict.mjs";
import { terminateProcessTree } from "./lib/process.mjs";

const HOOK_TIMEOUT_MS = 12 * 60 * 1000;

// Strict mode: instead of fail-open on infrastructure errors (agy missing,
// auth failed, timeout, parse error), block the stop with an explanatory
// reason. Off by default — fail-open is the right UX so a broken agy
// install does not strand the user mid-session. Opt in by setting
// GEMINI_REVIEW_GATE_STRICT=1 in the env (e.g. ~/.claude/settings.json env).
const STRICT = process.env.GEMINI_REVIEW_GATE_STRICT === "1";

function emitAllow(reason = "") {
  if (reason) {
    process.stdout.write(JSON.stringify({ systemMessage: `gemini-plugin: ${reason}` }) + "\n");
  }
  process.exit(0);
}

function emitBlock(reason) {
  // Stop-hook block contract: { decision: "block", reason: "<text>" }.
  process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
  process.exit(0);
}

// In strict mode, infrastructure failures should block stop with a clear reason
// instead of allowing through. Used by every fallback path that previously
// called emitAllow on a non-no-diff failure.
function emitInfraFailure(reason) {
  if (STRICT) emitBlock(`agy review gate (strict): ${reason}`);
  else emitAllow(reason);
}

function readStdinSync() {
  // Synchronously read all of fd 0. Claude Code closes stdin after writing
  // the hook input JSON, so this returns promptly on EOF.
  // TTY guard (v0.6.1 round-2 Gemini cross-check): if invoked manually
  // (no piped input), `readFileSync(0)` blocks indefinitely waiting for
  // Ctrl+D. Same fix pattern as session-lifecycle-hook.mjs.
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function resolveHookCwd(hookInput) {
  try {
    const parsed = JSON.parse(hookInput || "{}");
    if (typeof parsed.cwd === "string" && parsed.cwd) return parsed.cwd;
  } catch {}
  return process.cwd();
}

function extractClaudeResponse(hookInput) {
  try {
    const parsed = JSON.parse(hookInput || "{}");
    return parsed.last_message || parsed.transcript_snippet || "";
  } catch {
    return "";
  }
}

function main() {
  const hookInput = readStdinSync();
  const cwd = resolveHookCwd(hookInput);

  const cfg = readConfig(cwd);
  if (!cfg.reviewGateEnabled) {
    emitAllow();
  }

  // Round-9 Grok Medium: hoist diff capture BEFORE the binary check.
  // captureDiff is local (git only) — no agy needed — and the no-diff
  // case must always silent-allow regardless of whether agy is
  // installed. Pre-round-9 ordering ran `which(CLI_BINARY)` first, so
  // STRICT mode on a turn with no diff would emit a block ("agy review
  // gate (strict): agy not installed") instead of the intended silent
  // allow. The whole point of the no-diff fast-path is to never invoke
  // the model at all.
  const claudeResponse = extractClaudeResponse(hookInput);
  const diffResult = captureDiff({ scope: "auto", cwd });
  if (!diffResult.diff || !diffResult.diff.trim()) {
    emitAllow("no code changes detected in last turn");
  }

  // Binary check only runs when there ARE code changes to review.
  if (!which(CLI_BINARY)) {
    emitInfraFailure("agy not installed — review gate skipped");
  }

  const prompt = buildStopGatePrompt({ claudeResponse });

  let outBuf = "";
  let outTail = "";   // rolling last N bytes for sentinel detection on streams >MAX_HOOK_BUF
  let errBuf = "";
  let timedOut = false;

  // Hard cap on hook buffers. The verdict JSON is tiny — a runaway agy
  // process emitting GBs of output during the 12-min hook window would
  // otherwise OOM Node and kill the Stop hook entirely.
  const MAX_HOOK_BUF = 256 * 1024;
  // Rolling tail buffer (last N bytes) — used by detectAgyPrintTimeout.
  // Decoupled from MAX_HOOK_BUF so the timeout sentinel is detected even
  // when agy streams >256KB before its trailing "Error: timed out..."
  // line (Codex round-6 high finding).
  const TAIL_BUF_SIZE = 4 * 1024;

  const proc = spawn(CLI_BINARY, [
    "-p", prompt,
    "--print-timeout", agyPrintTimeoutDuration(HOOK_TIMEOUT_MS),
    ...geminiBaseArgs({ readOnly: true })
  ], {
    stdio: ["pipe", "pipe", "pipe"],
    // detached=true gives the child its own process group so we can SIGTERM
    // it (and any descendants agy spawned) via terminateProcessTree
    // without also killing this hook script. Without this flag, kill(-pid)
    // would target our own group and tear down the hook before it could
    // emit a verdict.
    detached: true,
    cwd,
    env: cleanGeminiEnv()
  });

  // Without this, an EPIPE on stdin (agy exits before reading the diff)
  // crashes the hook entirely. Same hardening as runJob in companion.mjs.
  proc.stdin.on("error", () => {});

  proc.stdin.write(diffResult.diff);
  proc.stdin.end();

  proc.stdout.on("data", d => {
    const ds = d.toString();
    if (outBuf.length < MAX_HOOK_BUF) {
      outBuf += ds.slice(0, MAX_HOOK_BUF - outBuf.length);
    }
    outTail = (outTail + ds).slice(-TAIL_BUF_SIZE);
  });
  proc.stderr.on("data", d => {
    if (errBuf.length < MAX_HOOK_BUF) {
      errBuf += d.toString().slice(0, MAX_HOOK_BUF - errBuf.length);
    }
  });

  // Hold the kill promise so the close handler can await it before exiting.
  // Without this, emitInfraFailure() → process.exit() cancels the pending
  // SIGKILL timer inside terminateProcessTree, and SIGTERM-ignoring children
  // survive past the supposed cleanup. The await guarantees the group-kill
  // sequence completes before we relinquish control.
  let killPromise = null;
  const timer = setTimeout(() => {
    timedOut = true;
    killPromise = terminateProcessTree(proc.pid).catch(() => {});
  }, HOOK_TIMEOUT_MS);

  proc.on("close", async code => {
    clearTimeout(timer);
    if (killPromise) {
      await killPromise;
    }
    // Inner-timer detection: agy's --print-timeout may fire before our
    // 12-minute Node timer. agy exits 0 with "Error: timed out..." on
    // stdout, which would otherwise be parsed as a (missing) verdict and
    // fail-open. Route through the same emitInfraFailure path as the
    // Node-timer case so STRICT mode blocks consistently. Round-4
    // Codex P2; round-7 checks the rolling tail so we still detect the
    // sentinel when agy streamed >MAX_HOOK_BUF bytes before the
    // trailing sentinel line.
    if (!timedOut && code === 0 && detectAgyPrintTimeout(outTail)) {
      timedOut = true;
      // Sentinel-detected: agy self-terminated, but any tool children
      // it spawned during the 12-min hook window are still alive in
      // the process group. terminateProcessTree was only wired into
      // the setTimeout path. Without this call, descendants survive
      // past hook exit with the user's allowlisted env. v0.6.1 Grok
      // new A.
      await terminateProcessTree(proc.pid).catch(() => {});
    }
    if (timedOut) {
      emitInfraFailure("review gate timed out");
      return;  // defensive: emitInfraFailure process.exit()s, but matches the style of the other terminal branches.
    }
    // Verdict-first ordering. parseVerdict is strict (closed JSON shape +
    // decision in {"allow","block"}), so a successful parse is unambiguous
    // model intent and must override the error classifiers below. The
    // previous ordering (classifyAuthBlob → exit-code → parseVerdict) had
    // a fail-open bug: a legitimate `{"decision":"block","reason":"missing
    // permission checks before write mode"}` would be matched by
    // classifyAuthBlob's `permission` regex as "auth rejected (403)" and
    // routed to emitInfraFailure → fail-open (in non-strict mode), which
    // is exactly the kind of finding the gate is supposed to block.
    // Flagged by Codex round-2 aggregate-review.
    const verdict = parseVerdict(outBuf);
    if (verdict) {
      if (verdict.decision === "block") {
        emitBlock(`agy review gate blocked stop: ${verdict.reason || "(no reason supplied)"}`);
        return;  // defensive: emitBlock process.exit()s, but the explicit return makes the control flow obvious to readers (and would catch a future refactor that drops the exit).
      }
      emitAllow(verdict.reason || "review gate allowed");
      return;  // same defensive return after emitAllow.
    }
    // No parseable verdict — fall back to error classification. Order
    // matters here too: exit-code is the most specific signal, then
    // auth-blob (covers OAuth/quota/permission strings that the CLI
    // emitted before any verdict JSON could appear), then the
    // catch-all "unparseable" with a stdout preview.
    if (code !== 0) {
      emitInfraFailure(`review gate skipped (agy exit ${code})`);
    }
    const why = classifyAuthBlob(outBuf + "\n" + errBuf);
    if (why) {
      emitInfraFailure(`review gate skipped (${why})`);
    }
    emitInfraFailure(`review gate verdict unparseable (raw: ${(outBuf || "").trim().slice(0, 80)})`);
  });

  proc.on("error", err => {
    clearTimeout(timer);
    emitInfraFailure(`review gate error: ${err.message}`);
  });
}

try {
  main();
} catch (err) {
  process.stderr.write(`stop-review-gate-hook fatal: ${err.message}\n`);
  // Route through emitInfraFailure so STRICT mode actually blocks here.
  // Previously this catch unconditionally allowed even in strict mode,
  // which contradicts the strict-mode contract documented in the README.
  emitInfraFailure(`review gate fatal error: ${err.message}`);
}
