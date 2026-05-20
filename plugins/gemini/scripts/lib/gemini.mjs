// CLI wrapper — version detection, auth probing, arg construction,
// and a curated environment for the spawned CLI process.
//
// Migration note (v0.6.0): this module targets Google's Antigravity CLI
// (`agy`, Go-based, released 2026-05-19) which supersedes Gemini CLI for
// consumer accounts. File and export names retain the `gemini` prefix
// for back-compat with importers and the public API surface; the
// underlying binary, flags, and version constants now refer to `agy`.

import { spawnSync } from "node:child_process";
import { readConfig } from "./state.mjs";

// Two-tier timeout for the auth probe. The inner cap (--print-timeout 25s)
// lets agy self-terminate gracefully if the upstream call hangs. The
// outer cap (Node's spawnSync timeout, 35s) only fires if agy fails to
// honor its own print-timeout — at which point Node SIGTERMs the child.
// A 10s buffer between them avoids the failure mode where both fire
// simultaneously and the SIGTERM races agy's own cleanup. The probe
// is the only synchronous spawn left in the plugin; primary job paths
// use async spawn + terminateProcessTree (SIGTERM → SIGKILL escalation).
export const AUTH_PROBE_TIMEOUT_MS = 35_000;
const AUTH_PROBE_PRINT_TIMEOUT = "25s";

// The binary we spawn. agy 1.0+ is the canonical target. Exported for
// callers (companion.mjs, stop-review-gate-hook.mjs) so they need not
// hard-code the string in multiple places.
export const CLI_BINARY = "agy";

// Defense-in-depth: the spawned CLI binary inherits this Node process's
// full environment by default, which inside Claude Code includes
// ANTHROPIC_API_KEY, GITHUB_TOKEN, AWS_*, SSH_AUTH_SOCK, and anything else
// the user has exported. A compromised `agy` (supply-chain attack or a
// malicious dep) would exfiltrate every secret. cleanGeminiEnv() returns
// an allowlisted subset that is sufficient for the CLI to function —
// auth, locale, terminal, proxy — and nothing else. Adding to the
// allowlist requires an explicit reason in the diff.
const ALLOWED_ENV_KEYS = new Set([
  // Process basics
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD",
  // Locale
  "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
  // Terminal
  "TERM", "COLORTERM", "TERM_PROGRAM", "NO_COLOR", "FORCE_COLOR",
  // Temp dirs
  "TMPDIR", "TMP", "TEMP",
  // XDG base dirs (CLI tools store state under these)
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  // Google / Gemini auth. agy uses a system-keyring login by default,
  // but these env vars stay in the allowlist as no-op pass-throughs for
  // enterprise setups that still rely on them, and so the env-stripping
  // itself does not regress when a user reverts to gemini-cli.
  "GEMINI_API_KEY", "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT", "VERTEXAI_PROJECT", "VERTEXAI_LOCATION",
  // agy-specific. AGY_CLI_DISABLE_AUTO_UPDATE lets users on locked-down
  // workstations (managed Macs, air-gapped CI, corporate DLP) skip agy's
  // background update check; without it the CLI tries to phone home on
  // every spawn and can either hang or surface a warning that pollutes
  // stdout. Identified by Codex round-2 aggregate-review as a concrete
  // var worth preserving.
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  // Proxy (corporate networks)
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  // Custom CA bundle for corporate TLS-intercepting proxies.
  //   - `SSL_CERT_FILE` / `SSL_CERT_DIR` — Go's crypto/tls (used by agy)
  //     consults these for the root trust store. Without them, agy fails
  //     TLS handshakes against any host going through a MITM corporate
  //     proxy with a custom CA. Added in v0.6.0 round-5 after both Codex
  //     and Gemini flagged that the round-1 allowlist still only had the
  //     Node variable from the gemini-cli era.
  //   - `NODE_EXTRA_CA_CERTS` — kept for callers who run this plugin in
  //     environments where the spawned process tree still includes Node
  //     (e.g. a future Node-wrapper helper). Harmless to pass to agy.
  // NOT adding NODE_OPTIONS — that one accepts `--require=path.js` and
  // would let a hostile env inject arbitrary code into the CLI process.
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  // Linux keyring access. agy stores credentials in the OS keyring;
  // on Linux desktops the Secret Service API is reached via D-Bus, and
  // libsecret / gnome-keyring / kwallet need DBUS_SESSION_BUS_ADDRESS
  // exported by the user's session. Stripping it makes `agy` report
  // "secret service not available" / "authentication required" even
  // when the user has completed sign-in. Flagged by Gemini round-4 as
  // a Linux-only blocker. Harmless on macOS (no D-Bus).
  "DBUS_SESSION_BUS_ADDRESS"
]);
// LC_* covers all locale category overrides (LC_NUMERIC, LC_TIME, etc.).
const ALLOWED_PREFIXES = ["LC_"];

export function cleanGeminiEnv(parent = process.env) {
  const out = Object.create(null);
  for (const k of Object.keys(parent)) {
    const v = parent[k];
    if (typeof v !== "string") continue;
    if (ALLOWED_ENV_KEYS.has(k) || ALLOWED_PREFIXES.some(p => k.startsWith(p))) {
      out[k] = v;
    }
  }
  return out;
}

// Placeholder model identifier reported by /gemini:setup. agy 1.0 binds
// the underlying model internally and does not accept --model, so this
// string is informational only. Kept on the public API for back-compat
// with existing tests and external dashboards that read it.
export const DEFAULT_MODEL = "agy-default";

// Legacy fallback chain — retained as an empty list for back-compat with
// callers/tests that read it. agy has no --model flag, so there is no
// alternative to walk if the bundled model is unavailable.
export const MODEL_FALLBACK_CHAIN = [];

// Minimum agy version we have actually validated. The 1.0.0 floor matches
// the public GA release on 2026-05-19; older internal previews do not
// implement --add-dir, --print-timeout, or the stable -p semantics.
export const MIN_GEMINI_VERSION = "1.0.0";

// Precedence for model selection (highest wins):
//   1. callerModel argument (per-call --model flag)
//   2. GEMINI_PLUGIN_MODEL env var (global override)
//   3. workspace config.activeModel (legacy — agy has no model selection)
//   4. DEFAULT_MODEL
//
// agy 1.0 does not accept --model, so the user override no longer reaches
// the CLI. effectiveModel() is preserved so /gemini:setup can surface
// which override (if any) the user has set — useful when debugging stale
// environment, and to keep the API stable for downstream readers.
export function effectiveModel(callerModel, cwd) {
  if (callerModel) return callerModel;
  if (process.env.GEMINI_PLUGIN_MODEL) return process.env.GEMINI_PLUGIN_MODEL;
  if (cwd !== undefined) {
    try {
      const cfg = readConfig(cwd);
      if (cfg && typeof cfg.activeModel === "string" && cfg.activeModel) {
        return cfg.activeModel;
      }
    } catch {}
  } else {
    try {
      const cfg = readConfig(process.cwd());
      if (cfg && typeof cfg.activeModel === "string" && cfg.activeModel) {
        return cfg.activeModel;
      }
    } catch {}
  }
  return DEFAULT_MODEL;
}

// Compare two semver-like strings ("1.0.0" vs "0.30.0"). Returns -1 / 0 / 1.
// Tolerates trailing labels ("1.0.0-rc.2" → numeric core only).
export function compareVersions(a, b) {
  const parse = s => String(s || "0.0.0").match(/(\d+)\.(\d+)\.(\d+)/) || [];
  const pa = parse(a), pb = parse(b);
  for (let i = 1; i <= 3; i++) {
    const ai = parseInt(pa[i] || "0", 10);
    const bi = parseInt(pb[i] || "0", 10);
    if (ai < bi) return -1;
    if (ai > bi) return 1;
  }
  return 0;
}

export function checkMinVersion(currentRaw) {
  const current = (currentRaw || "").trim();
  const m = current.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return { ok: false, reason: "could not parse version", current };
  const cleaned = m[0];
  if (compareVersions(cleaned, MIN_GEMINI_VERSION) < 0) {
    return { ok: false, reason: `installed ${cleaned} < required ${MIN_GEMINI_VERSION}`, current: cleaned };
  }
  return { ok: true, current: cleaned };
}

export function which(cmd) {
  const r = spawnSync("which", [cmd], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

export function geminiVersion() {
  const r = spawnSync(CLI_BINARY, ["--version"], { encoding: "utf8", env: cleanGeminiEnv() });
  return r.status === 0 ? r.stdout.trim() : null;
}

export function classifyAuthBlob(blob) {
  if (/GEMINI_API_KEY|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_GENAI_USE_GCA|set an Auth method|not signed in|sign[- ]?in required|please run.*agy.*install|authentication required/i.test(blob)) {
    return "no auth method configured";
  }
  if (/quota|RESOURCE_EXHAUSTED/i.test(blob)) return "quota exhausted";
  if (/permission|forbidden|403/i.test(blob)) return "auth rejected (403)";
  if (/ModelNotFoundError|model.*not.*found|model.*not.*available|invalid.*model/i.test(blob)) return "model unavailable";
  return null;
}

export function detectAuthSource() {
  if (process.env.GEMINI_API_KEY) return "GEMINI_API_KEY env";
  if (process.env.GOOGLE_GENAI_USE_VERTEXAI) return "Vertex AI";
  if (process.env.GOOGLE_GENAI_USE_GCA) return "GCA";
  // agy's default. The CLI stores credentials in the system keyring after
  // an interactive browser sign-in; nothing on disk to enumerate beyond
  // that, so we report the source as a category rather than a path.
  return "agy keyring (Google sign-in)";
}

// Probe whether the CLI is authenticated by issuing a tiny non-interactive
// prompt. agy returns plain stdout (no JSON wrapper), so we look for the
// expected sentinel directly. --print-timeout caps agy's own wait (inner
// tier); Node's spawnSync `timeout` (outer tier, 10s longer) only fires
// if agy fails to honor its own print-timeout.
export function authProbe(_model) {
  const r = spawnSync(
    CLI_BINARY,
    [
      "-p", "Reply with exactly the word: OK",
      "--print-timeout", AUTH_PROBE_PRINT_TIMEOUT
    ],
    { encoding: "utf8", timeout: AUTH_PROBE_TIMEOUT_MS, env: cleanGeminiEnv() }
  );
  const blob = (r.stdout || "") + "\n" + (r.stderr || "");
  if (r.status === 0 && /\bOK\b/i.test(r.stdout || "")) {
    return { ok: true, detail: "responsive", model: DEFAULT_MODEL };
  }
  if (r.error?.code === "ETIMEDOUT") {
    return { ok: false, detail: "auth probe timed out", model: DEFAULT_MODEL };
  }
  // Inner-cap fired: agy's --print-timeout (25s) triggered before Node's
  // 35s spawnSync timeout. agy exits 0 with the sentinel on stdout, so
  // status === 0 + no "OK" sentinel falls through to "probe failed" with
  // a misleading "re-authenticate" hint to the user. Round-5 reviewers
  // (Codex P3 + Gemini #5) flagged this gap. Surface as "agy print
  // timeout fired during probe" — the user is more likely to need to
  // retry / check upstream than to re-auth.
  if (detectAgyPrintTimeout(r.stdout || "")) {
    return { ok: false, detail: "agy print timeout fired during probe", model: DEFAULT_MODEL };
  }
  const why = classifyAuthBlob(blob);
  return { ok: false, detail: why || "probe failed", raw: blob.slice(0, 400), model: DEFAULT_MODEL };
}

// agy 1.0 has a single bundled model with no --model flag, so the model
// fallback chain that the pre-v0.6 plugin walked is a no-op. The function
// is preserved on the public API so callers (cmdSetup) need not branch on
// version; it always returns the single-shot probe result with
// fallbackUsed: null.
export function probeWithFallback() {
  const first = authProbe();
  return { ...first, fallbackUsed: null };
}

// Build the CLI flag tail appended after `-p <prompt>`. agy is far
// simpler than gemini-cli: there is no --model, no -o text|json, no
// --approval-mode, no --skip-trust. Only --dangerously-skip-permissions
// (write mode) is a real flag knob from the plugin's perspective.
//
// The `model` and `jsonOutput` parameters are accepted for back-compat
// with existing callers but currently produce no flags. The review
// prompt itself instructs the model to emit JSON when `jsonOutput` is
// set; companion.mjs's response parser handles fence stripping.
//
// If the caller passes an explicit `model`, surface a one-time stderr
// warning rather than silently dropping it — silent acceptance of a
// flag the user typed is worse UX than telling them their override has
// no effect under agy. The warning is suppressed if `model` matches
// DEFAULT_MODEL (the legacy auto-pinned value, not a user override).
let _modelWarningEmitted = false;
export function geminiBaseArgs({ readOnly = true, model, jsonOutput = false } = {}) {
  void jsonOutput;
  if (model && model !== DEFAULT_MODEL && !_modelWarningEmitted) {
    _modelWarningEmitted = true;
    process.stderr.write(
      `[gemini-plugin] --model ${model} accepted but ignored: agy 1.0 binds its model internally and does not expose --model. The override is preserved on the public API for back-compat only.\n`
    );
  }
  const args = [];
  if (!readOnly) {
    args.push("--dangerously-skip-permissions");
  } else if (process.env.GEMINI_PLUGIN_SANDBOX === "1") {
    // Opt-in agy --sandbox for read-only invocations. Codex round-1 of
    // v0.6.1 wanted this on-by-default (high-severity hardening against
    // prompt-injected tool calls); Grok pushed back, citing
    // under-documented agy 1.0 sandbox semantics and silent-failure
    // risk on legitimate read-only tool calls. Compromise (no 2+
    // consensus either way): default off, opt-in via env var. Documented
    // tradeoff in README. Once agy's sandbox behavior stabilizes,
    // future release may flip the default.
    args.push("--sandbox");
  }
  return args;
}

// Test-only hook so unit tests can re-exercise the one-shot warning
// without forking a child process. Resets the module-scoped flag.
export function _resetModelWarningForTest() { _modelWarningEmitted = false; }

// Stagger between the Node-side SIGTERM timer and agy's own
// --print-timeout. agy fires slightly earlier so it can self-terminate
// gracefully before Node SIGTERMs the child. The 5s buffer is shorter
// than the auth probe's 10s because primary job paths already use
// terminateProcessTree (SIGTERM → SIGKILL escalation) — the agy-side
// timeout is the inner cap, the Node-side process-tree teardown is
// the outer cap.
const PRINT_TIMEOUT_STAGGER_SEC = 5;

// agy 1.0's --print-timeout defaults to 5m. Any companion-timeout >5m
// would silently get capped at 5m unless we forward --print-timeout
// explicitly. Convert the companion's timeout (ms, 0 = unbounded) into
// a Go duration string for agy. For unbounded jobs we pass "24h" — agy
// has no documented "no timeout" mode, so this is the practical ceiling.
// Round-3 reviewer (Codex P1) flagged the silent 5m cap.
//
// Stagger contract: for user timeouts ≥ 65s the returned duration is
// `companion_secs - 5`, so agy fires ~5s before Node and can
// self-terminate gracefully before SIGTERM escalation. For shorter
// inputs (the floor case below) the stagger collapses — Node's timer
// fires first, terminateProcessTree owns cleanup. Either way the
// detectAgyPrintTimeout sentinel in companion.mjs/stop-hook converts
// agy's "exit 0 + 'Error: timed out'" output back into our
// EXIT_TIMEOUT 124 + timeout-diagnostic contract, so the observability
// is correct regardless of which timer fires first.
export function agyPrintTimeoutDuration(companionTimeoutMs) {
  if (!Number.isFinite(companionTimeoutMs) || companionTimeoutMs <= 0) {
    return "24h";
  }
  // Floor so agy fires before Node. Minimum 60s — anything tighter is
  // an obvious typo on the user's side that the companion already
  // surfaces via "ask timed out after Xms" / EXIT_TIMEOUT.
  const secs = Math.max(60, Math.floor(companionTimeoutMs / 1000) - PRINT_TIMEOUT_STAGGER_SEC);
  return `${secs}s`;
}

// agy's --print-timeout fires with exit code 0 and "Error: timed out
// waiting for response" on stdout (verified empirically against
// agy 1.0.0). Without detection the close handler would mis-classify
// the run as "completed" rather than "timed-out", and the user would
// see a vague success-with-error-text instead of our normal timeout
// diagnostic + EXIT_TIMEOUT 124 path. Round-4 reviewer (Codex P2)
// flagged the mis-classification. Caller (cmdAsk, runJob, stop-hook)
// invokes this from the close handler when its own Node timer never
// fired but exit code is 0.
//
// Anchored to start-of-line + end-of-string (round-5 review feedback:
// all 3 reviewers flagged the prior unanchored regex as a false-
// positive risk — a user asking about timeouts, or the model quoting
// the sentinel while reviewing this very codebase, would wrongly
// trigger the timeout path). agy emits the sentinel as a complete
// trailing line on stdout, so we require it to appear on its own
// line (start with newline or string start) and reach end-of-buffer
// (allowing only trailing whitespace).
const AGY_PRINT_TIMEOUT_SENTINEL = /(?:^|\n)Error:\s*timed out waiting for response\s*$/i;
export function detectAgyPrintTimeout(stdoutBuf) {
  return AGY_PRINT_TIMEOUT_SENTINEL.test(stdoutBuf || "");
}
