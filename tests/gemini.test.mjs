import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanGeminiEnv,
  classifyAuthBlob,
  compareVersions,
  checkMinVersion,
  effectiveModel,
  geminiBaseArgs,
  agyPrintTimeoutDuration,
  detectAgyPrintTimeout,
  DEFAULT_MODEL,
  MIN_GEMINI_VERSION,
  CLI_BINARY
} from "../plugins/gemini/scripts/lib/gemini.mjs";

test("cleanGeminiEnv: drops Anthropic / GitHub / OpenAI / AWS / SSH secrets", () => {
  const fake = {
    PATH: "/usr/bin",
    HOME: "/Users/test",
    GEMINI_API_KEY: "geminisecret",
    ANTHROPIC_API_KEY: "claudesecret",
    GITHUB_TOKEN: "ghsecret",
    GH_TOKEN: "ghsecret2",
    OPENAI_API_KEY: "oaisecret",
    AWS_ACCESS_KEY_ID: "awssecret",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock"
  };
  const cleaned = cleanGeminiEnv(fake);
  assert.equal(cleaned.GEMINI_API_KEY, "geminisecret");
  assert.equal(cleaned.PATH, "/usr/bin");
  assert.equal(cleaned.HOME, "/Users/test");
  assert.equal("ANTHROPIC_API_KEY" in cleaned, false);
  assert.equal("GITHUB_TOKEN" in cleaned, false);
  assert.equal("GH_TOKEN" in cleaned, false);
  assert.equal("OPENAI_API_KEY" in cleaned, false);
  assert.equal("AWS_ACCESS_KEY_ID" in cleaned, false);
  assert.equal("SSH_AUTH_SOCK" in cleaned, false);
});

test("cleanGeminiEnv: keeps locale, terminal, and proxy", () => {
  const fake = {
    LANG: "en_US.UTF-8",
    LC_TIME: "C",
    LC_NUMERIC: "C",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    HTTP_PROXY: "http://proxy:8080",
    HTTPS_PROXY: "http://proxy:8080",
    NO_PROXY: "localhost"
  };
  const cleaned = cleanGeminiEnv(fake);
  assert.equal(cleaned.LANG, "en_US.UTF-8");
  assert.equal(cleaned.LC_TIME, "C");
  assert.equal(cleaned.LC_NUMERIC, "C");
  assert.equal(cleaned.TERM, "xterm-256color");
  assert.equal(cleaned.COLORTERM, "truecolor");
  assert.equal(cleaned.HTTP_PROXY, "http://proxy:8080");
});

test("cleanGeminiEnv: keeps NODE_EXTRA_CA_CERTS but drops NODE_OPTIONS", () => {
  // NODE_EXTRA_CA_CERTS is needed for corporate TLS-intercepting proxies.
  // NODE_OPTIONS accepts `--require=path.js` and would let a hostile env
  // inject arbitrary code into the gemini process — must stay dropped.
  const fake = {
    PATH: "/u",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca-bundle.crt",
    NODE_OPTIONS: "--require=/tmp/evil.js"
  };
  const cleaned = cleanGeminiEnv(fake);
  assert.equal(cleaned.NODE_EXTRA_CA_CERTS, "/etc/ssl/corp-ca-bundle.crt");
  assert.equal("NODE_OPTIONS" in cleaned, false);
});

test("cleanGeminiEnv: keeps SSL_CERT_FILE + SSL_CERT_DIR (Go TLS) and DBUS_SESSION_BUS_ADDRESS (Linux keyring) — v0.6.0 round-5", () => {
  // Round-4 reviewer findings (Codex + Gemini): agy is a Go binary, so
  // Go's crypto/tls reads SSL_CERT_FILE / SSL_CERT_DIR for the root
  // trust store (NODE_EXTRA_CA_CERTS does NOT help). On Linux desktops,
  // agy's keyring access (libsecret) requires DBUS_SESSION_BUS_ADDRESS
  // to reach the Secret Service API; stripping it broke auth even
  // post-sign-in.
  const fake = {
    PATH: "/u",
    SSL_CERT_FILE: "/etc/ssl/corp/cabundle.crt",
    SSL_CERT_DIR: "/etc/ssl/corp/certs",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus"
  };
  const cleaned = cleanGeminiEnv(fake);
  assert.equal(cleaned.SSL_CERT_FILE, "/etc/ssl/corp/cabundle.crt");
  assert.equal(cleaned.SSL_CERT_DIR, "/etc/ssl/corp/certs");
  assert.equal(cleaned.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus");
});

test("cleanGeminiEnv: keeps AGY_CLI_DISABLE_AUTO_UPDATE for locked-down workstations", () => {
  // Codex round-2 concrete finding. Without this var on the allowlist,
  // a managed Mac / air-gapped CI agy hangs on background update checks.
  const cleaned = cleanGeminiEnv({ PATH: "/u", AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
  assert.equal(cleaned.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
});

test("cleanGeminiEnv: drops random unknown vars", () => {
  const fake = { PATH: "/u", SECRET_THING: "leak", npm_config_cache: "/foo" };
  const cleaned = cleanGeminiEnv(fake);
  assert.equal("SECRET_THING" in cleaned, false);
  assert.equal("npm_config_cache" in cleaned, false);
});

test("cleanGeminiEnv: ignores non-string values (defensive)", () => {
  const fake = { PATH: "/u", BROKEN: 12345, OTHER: { a: 1 } };
  const cleaned = cleanGeminiEnv(fake);
  assert.equal(cleaned.PATH, "/u");
  assert.equal("BROKEN" in cleaned, false);
});

test("classifyAuthBlob: detects no-auth", () => {
  assert.equal(classifyAuthBlob("Please set an Auth method (GEMINI_API_KEY...)"), "no auth method configured");
  assert.equal(classifyAuthBlob("error: GEMINI_API_KEY not found"), "no auth method configured");
});

test("classifyAuthBlob: detects agy-specific auth messages (v0.6.0)", () => {
  // New patterns added when migrating to agy. Cover the strings the agy
  // binary is documented to emit when no sign-in session is active or
  // the user hasn't completed `agy install`.
  assert.equal(classifyAuthBlob("Error: not signed in. Run agy install."), "no auth method configured");
  assert.equal(classifyAuthBlob("authentication required to continue"), "no auth method configured");
  assert.equal(classifyAuthBlob("sign-in required"), "no auth method configured");
  assert.equal(classifyAuthBlob("sign in required"), "no auth method configured");
  assert.equal(classifyAuthBlob("please run `agy install` first"), "no auth method configured");
});

test("classifyAuthBlob: detects quota exhausted", () => {
  assert.equal(classifyAuthBlob("RESOURCE_EXHAUSTED: quota exceeded"), "quota exhausted");
});

test("classifyAuthBlob: detects 403 / forbidden", () => {
  assert.equal(classifyAuthBlob("HTTP 403 forbidden"), "auth rejected (403)");
  assert.equal(classifyAuthBlob("permission denied"), "auth rejected (403)");
});

test("classifyAuthBlob: detects model unavailable (added in 0.5.0)", () => {
  assert.equal(classifyAuthBlob("ModelNotFoundError: gemini-3.1-pro"), "model unavailable");
  assert.equal(classifyAuthBlob("the model is not available for this account"), "model unavailable");
  assert.equal(classifyAuthBlob("invalid model id"), "model unavailable");
});

test("classifyAuthBlob: returns null for unrelated errors", () => {
  assert.equal(classifyAuthBlob("network connection refused"), null);
  assert.equal(classifyAuthBlob(""), null);
});

test("compareVersions", () => {
  assert.equal(compareVersions("0.39.1", "0.30.0"), 1);
  assert.equal(compareVersions("0.30.0", "0.30.0"), 0);
  assert.equal(compareVersions("0.29.0", "0.30.0"), -1);
  assert.equal(compareVersions("1.0.0", "0.99.99"), 1);
  assert.equal(compareVersions("0.39.1-rc.2", "0.39.1"), 0); // pre-release stripped
});

test("checkMinVersion: ok for current agy CLI shape", () => {
  const r = checkMinVersion("1.0.0");
  assert.equal(r.ok, true);
  assert.equal(r.current, "1.0.0");
});

test("checkMinVersion: ok for newer agy", () => {
  const r = checkMinVersion("1.2.3");
  assert.equal(r.ok, true);
  assert.equal(r.current, "1.2.3");
});

test("checkMinVersion: fails clearly for old gemini-cli version (pre-agy)", () => {
  const r = checkMinVersion("0.39.1");
  assert.equal(r.ok, false);
  assert.match(r.reason, /< required/);
});

test("checkMinVersion: handles unparseable string", () => {
  const r = checkMinVersion("totally-not-a-version");
  assert.equal(r.ok, false);
});

test("effectiveModel: honors caller arg, then env, then workspace config, then default", async () => {
  // Isolate workspace state to a tmp dir so we don't read the host's real config.
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-plugin-test-em-"));
  process.env.CLAUDE_PLUGIN_DATA = tmpData;
  delete process.env.GEMINI_PLUGIN_MODEL;

  // Pure default: no caller, no env, no config.
  assert.equal(effectiveModel(undefined, tmpData), DEFAULT_MODEL);

  // Caller arg wins over everything.
  process.env.GEMINI_PLUGIN_MODEL = "env-model";
  assert.equal(effectiveModel("caller-model", tmpData), "caller-model");

  // Env wins over config + default.
  assert.equal(effectiveModel(undefined, tmpData), "env-model");
  delete process.env.GEMINI_PLUGIN_MODEL;

  // Config wins over default when env is unset.
  const { setActiveModel } = await import("../plugins/gemini/scripts/lib/state.mjs");
  setActiveModel(tmpData, "config-model");
  assert.equal(effectiveModel(undefined, tmpData), "config-model");

  // Clearing config falls back to default.
  setActiveModel(tmpData, null);
  assert.equal(effectiveModel(undefined, tmpData), DEFAULT_MODEL);
});

test("MIN_GEMINI_VERSION is sane", () => {
  assert.match(MIN_GEMINI_VERSION, /^\d+\.\d+\.\d+$/);
});

test("CLI_BINARY is exported and points at agy", () => {
  assert.equal(CLI_BINARY, "agy");
});

test("geminiBaseArgs: read-only produces empty arg list (agy has no flag knobs to set)", () => {
  const args = geminiBaseArgs({ readOnly: true });
  assert.deepEqual(args, []);
});

test("geminiBaseArgs: write mode emits --dangerously-skip-permissions only", () => {
  const args = geminiBaseArgs({ readOnly: false });
  assert.deepEqual(args, ["--dangerously-skip-permissions"]);
});

test("geminiBaseArgs: GEMINI_PLUGIN_SANDBOX=1 enables --sandbox on read-only paths (v0.6.1 opt-in)", () => {
  // v0.6.1 compromise: Codex wanted --sandbox on-by-default (high-severity
  // hardening against prompt-injected tool calls); Grok pushed back, citing
  // under-documented agy 1.0 sandbox semantics and silent-failure risk on
  // legitimate read-only tool calls. No 2+ consensus → opt-in via env var.
  // Documented tradeoff: false-positives (sandbox wrongly restricts a
  // legitimate read) are invisible failures; false-negatives (no sandbox,
  // prompt injection reaches shell) are the threat --sandbox defends against.
  const orig = process.env.GEMINI_PLUGIN_SANDBOX;
  process.env.GEMINI_PLUGIN_SANDBOX = "1";
  try {
    assert.deepEqual(geminiBaseArgs({ readOnly: true }), ["--sandbox"]);
  } finally {
    if (orig === undefined) delete process.env.GEMINI_PLUGIN_SANDBOX;
    else process.env.GEMINI_PLUGIN_SANDBOX = orig;
  }
});

test("geminiBaseArgs: GEMINI_PLUGIN_SANDBOX=1 does NOT add --sandbox to write mode (write mode is already explicit)", () => {
  // Write mode is gated by GEMINI_PLUGIN_ALLOW_WRITE; under that gate the
  // user has explicitly opted IN to --dangerously-skip-permissions. Adding
  // --sandbox on top would be contradictory (sandbox restricts the very
  // tools the user just authorized). Write mode takes precedence.
  const orig = process.env.GEMINI_PLUGIN_SANDBOX;
  process.env.GEMINI_PLUGIN_SANDBOX = "1";
  try {
    assert.deepEqual(geminiBaseArgs({ readOnly: false }), ["--dangerously-skip-permissions"]);
  } finally {
    if (orig === undefined) delete process.env.GEMINI_PLUGIN_SANDBOX;
    else process.env.GEMINI_PLUGIN_SANDBOX = orig;
  }
});

test("geminiBaseArgs: GEMINI_PLUGIN_SANDBOX unset → no --sandbox (default off)", () => {
  // Confirms the default-off contract: even on read-only, the flag must
  // not appear unless the user explicitly set the env var.
  const orig = process.env.GEMINI_PLUGIN_SANDBOX;
  delete process.env.GEMINI_PLUGIN_SANDBOX;
  try {
    assert.deepEqual(geminiBaseArgs({ readOnly: true }), []);
  } finally {
    if (orig !== undefined) process.env.GEMINI_PLUGIN_SANDBOX = orig;
  }
});

test("geminiBaseArgs: model/jsonOutput parameters are accepted but emit no flags (back-compat)", () => {
  // agy 1.0 has no --model and no -o json; these legacy params are
  // accepted by the function for back-compat with existing callers but
  // intentionally produce zero flags. The prompt-level JSON instruction
  // in buildReviewPrompt handles the jsonOutput case instead.
  const args = geminiBaseArgs({ readOnly: true, model: "gemini-3.1-pro-preview", jsonOutput: true });
  assert.deepEqual(args, []);
});

test("agyPrintTimeoutDuration: converts ms to Go duration with 5s stagger", () => {
  // 20-minute companion timeout → 20*60-5 = 1195s for agy.
  assert.equal(agyPrintTimeoutDuration(20 * 60 * 1000), "1195s");
  // 5-minute companion timeout → 5*60-5 = 295s for agy.
  assert.equal(agyPrintTimeoutDuration(5 * 60 * 1000), "295s");
  // 12-minute hook timeout (used by stop-review-gate-hook) → 12*60-5 = 715s.
  assert.equal(agyPrintTimeoutDuration(12 * 60 * 1000), "715s");
});

test("agyPrintTimeoutDuration: unbounded (0/negative/NaN) returns '24h'", () => {
  // Round-3 reviewer (Codex P1) flagged that agy's default --print-timeout
  // is 5m. For /gemini:task --timeout 0 (explicit unbounded) we want agy
  // to also be unbounded; agy has no documented "no timeout" so 24h is
  // the practical ceiling.
  assert.equal(agyPrintTimeoutDuration(0), "24h");
  assert.equal(agyPrintTimeoutDuration(-1), "24h");
  assert.equal(agyPrintTimeoutDuration(NaN), "24h");
  assert.equal(agyPrintTimeoutDuration(undefined), "24h");
});

test("detectAgyPrintTimeout: matches agy's exact sentinel as a trailing line (v0.6.0 round-6 anchored)", () => {
  // Round-4 Codex P2: agy emits "Error: timed out waiting for response"
  // on stdout with exit code 0 when --print-timeout fires.
  // Round-6 (all 3 reviewers): the regex must be anchored to end-of-
  // string so a user asking about timeouts or the model echoing the
  // sentinel mid-output doesn't false-positive.
  assert.equal(detectAgyPrintTimeout("Error: timed out waiting for response"), true);
  // Trailing newline / whitespace OK.
  assert.equal(detectAgyPrintTimeout("Error: timed out waiting for response\n"), true);
  assert.equal(detectAgyPrintTimeout("Error: timed out waiting for response   "), true);
  // Preceded by prose then the sentinel on its own line at the end.
  assert.equal(detectAgyPrintTimeout("agy was thinking...\nError: timed out waiting for response"), true);
  // Case-insensitive (be defensive against future agy text-style changes).
  assert.equal(detectAgyPrintTimeout("ERROR: TIMED OUT WAITING FOR RESPONSE"), true);
  // Tolerate extra whitespace in the colon-space gap.
  assert.equal(detectAgyPrintTimeout("Error:  timed out waiting for response"), true);
});

test("detectAgyPrintTimeout: does NOT match the sentinel embedded mid-output (round-6 false-positive guard)", () => {
  // All 3 round-5 reviewers flagged this: a user reviewing this very
  // codebase, asking about agy's timeout behavior, or just receiving
  // a model that quotes the sentinel string would have been mis-
  // classified as "timed-out" by the round-5 unanchored regex. Round-6
  // anchors the regex to end-of-string so trailing prose disqualifies.
  assert.equal(detectAgyPrintTimeout("Error: timed out waiting for response\nbut here is the real answer: 42"), false);
  assert.equal(detectAgyPrintTimeout("Tell me about request timeouts"), false);
  assert.equal(detectAgyPrintTimeout("The server timed out yesterday"), false);
  // Not at line start (mid-word match).
  assert.equal(detectAgyPrintTimeout("some-Error: timed out waiting for response"), false);
  assert.equal(detectAgyPrintTimeout(""), false);
  assert.equal(detectAgyPrintTimeout(null), false);
  assert.equal(detectAgyPrintTimeout(undefined), false);
});

test("agyPrintTimeoutDuration: clamps to 60s minimum (typo guard)", () => {
  // Anything tighter than 60s is almost certainly a user typo
  // (--timeout 5 instead of --timeout 5m); the companion already
  // surfaces "ask timed out after Xms" / EXIT_TIMEOUT so we don't
  // need agy to fire earlier than 60s on the inner cap.
  assert.equal(agyPrintTimeoutDuration(1000), "60s");
  assert.equal(agyPrintTimeoutDuration(30_000), "60s");
  assert.equal(agyPrintTimeoutDuration(64_500), "60s");
  // 65s actually clamps higher: 65 - 5 = 60 → "60s".
  assert.equal(agyPrintTimeoutDuration(65_000), "60s");
});

test("geminiBaseArgs: emits a one-time stderr warning when --model is passed (v0.6.0)", async () => {
  // Silent acceptance of a flag the user typed is worse UX than telling
  // them the override has no effect. We assert: (a) warning fires on
  // first call, (b) warning suppressed on subsequent calls (one-shot),
  // (c) no warning when model is undefined OR equals DEFAULT_MODEL.
  const { _resetModelWarningForTest } = await import("../plugins/gemini/scripts/lib/gemini.mjs");
  _resetModelWarningForTest();
  const orig = process.stderr.write.bind(process.stderr);
  let captured = "";
  process.stderr.write = (chunk) => { captured += String(chunk); return true; };
  try {
    geminiBaseArgs({ readOnly: true, model: "user-override-id" });
    geminiBaseArgs({ readOnly: true, model: "user-override-id" });   // should NOT re-warn
    geminiBaseArgs({ readOnly: true });                                // no model → no warning
    geminiBaseArgs({ readOnly: true, model: DEFAULT_MODEL });          // legacy default → no warning
  } finally {
    process.stderr.write = orig;
  }
  const occurrences = (captured.match(/--model user-override-id accepted but ignored/g) || []).length;
  assert.equal(occurrences, 1, `expected exactly one warning, got ${occurrences}. Captured: ${captured}`);
});
