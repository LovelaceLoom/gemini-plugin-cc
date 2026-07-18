# Changelog

## 0.6.2 — Repository and CI hardening (2026-07-18)

### Maintenance

- Replaced the abbreviated license notice with the canonical Apache-2.0
  license, added maintainer attribution, and synchronized package version,
  repository URLs, contributor/security guidance, and marketplace metadata.
- Replaced a hardware-sensitive 500ms parser microbenchmark with a subprocess
  test that enforces a hard three-second denial-of-service bound and verifies
  the exact verdict. Updated GitHub Actions to the current Node 24-based
  action majors.

## 0.6.1 — Post-ship audit findings from Gemini (and cross-checked by Codex + Grok)

After v0.6.0 shipped, the agy binary itself was asked to audit its own
plugin code via `/gemini:rescue`. Gemini surfaced 4 findings that nine
prior rounds of `/grok:aggregate-review` had missed. A fresh
cross-check (Codex + Gemini-adversarial + Grok in parallel) confirmed
two real bugs, agreed on an opt-in default for a third, and discovered
two additional issues. All four confirmed items are fixed in v0.6.1.

### Fixes

- **Case-insensitive `parseVerdict` decision** (Gemini self-audit
  Finding 1 — HIGH in STRICT mode, MEDIUM otherwise; cross-confirmed
  by Codex + Grok). `lib/verdict.mjs:179` was strictly
  `parsed.decision !== "allow" && parsed.decision !== "block"`. A
  model emitting `"ALLOW"`, `"Block"`, or any other casing returned
  null. In STRICT mode that null routed through `emitInfraFailure` →
  `emitBlock`, force-blocking a legitimate verdict; in normal mode it
  fail-opened. Fix: lowercase + trim the decision before validating.
  Added defensive type guard against non-string decisions.

- **TTY guard in `session-lifecycle-hook`** (Gemini Finding 2 —
  MEDIUM; cross-confirmed by Codex + Grok). `fs.readFileSync(0,
  "utf8")` at line 23 had no `process.stdin.isTTY` check. A developer
  running the hook manually for debugging would hang on the
  synchronous stdin read until Ctrl+D. Fix: early-return
  `process.cwd()` when stdin is a TTY (Claude Code always pipes a
  closed stream; TTY means manual).

- **Opt-in `agy --sandbox` for read-only paths via
  `GEMINI_PLUGIN_SANDBOX=1`** (Gemini Finding 3; Codex argued for
  on-by-default, Grok argued for off-by-default). No 2+ consensus
  either way → compromise: add the flag behind an env-var opt-in,
  default off. agy 1.0's `--sandbox` "Runs in a sandbox with terminal
  restrictions enabled" — hardening against prompt-injected tool
  calls reaching the user's shell. Documented tradeoff: false-
  positives (sandbox wrongly restricts a legitimate read) are
  invisible failures; false-negatives (no sandbox, prompt injection
  reaches shell) are the threat the flag defends against. Future
  release may flip the default once agy's sandbox behavior stabilizes.

- **`/gemini:review --json` exits non-zero on schema mismatch**
  (Codex NEW). v0.6.0 emitted a stderr warning + the payload + exit
  0 when `validateReviewSchemaShallow` rejected the parsed object —
  machine consumers (`| jq`, CI gates) silently treated a malformed
  envelope as a successful structured review. Fix: still emit the
  payload (downstream can inspect what came back), but exit 1 so
  pipelines fail loudly.

- **`terminateProcessTree` called on sentinel-detected timeout path**
  (Grok NEW A — security-adjacent). When `detectAgyPrintTimeout`
  fires (agy self-terminated via its own --print-timeout), v0.6.0
  set `timedOut = true` but never called `terminateProcessTree`.
  That helper was only wired into the Node-side `setTimeout` path.
  Tool descendants agy spawned (bash, git, etc.) survived past the
  job's apparent end, with the user's privileges and allowlisted env.
  Fixed in cmdAsk, runJob, and the stop-review-gate hook — sentinel
  detection now awaits `terminateProcessTree(proc.pid)` before
  emitting the timeout exit.

### Acknowledged but deferred to v0.6.2

- **Grok NEW B: unbounded on-disk job logs** (`runJob` writes every
  byte of agy stdout/stderr to `${id}.stdout.log` / `.stderr.log`
  with no size cap). A verbose adversarial task within the
  user-supplied `--timeout` window can fill the plugin data
  partition. Worth a per-job log size cap, but the existing
  `MAX_JOB_BUF` in-memory cap + `--print-timeout` already bound
  practical impact; deferring as a hygiene item.

- **Gemini self-audit Finding 4: `withConfigLock` reclaim race**.
  Gemini's own analysis labeled this "extremely low" probability
  (requires 10s+ stall between `openSync` and PID write). Already
  acknowledged in v0.5.11 design notes; the mtime + PID liveness
  guards together bound the practical exposure.

### Tests

6 new tests, total 137 → 143:
- `parseVerdict`: 3 new tests covering case-insensitivity (ALLOW /
  Allow / BLOCK / Block + whitespace), still-rejects unknown
  decisions even with case normalization, defensive non-string
  rejection.
- `geminiBaseArgs`: 3 new tests covering `GEMINI_PLUGIN_SANDBOX=1`
  on read-only adds `--sandbox`, write mode is unaffected, default
  off remains zero flags.

## 0.6.0 — Migration to Google Antigravity CLI (`agy`)

**Breaking.** Google released Antigravity 2.0 at I/O 2026 on 2026-05-19 and
announced that the consumer-tier Gemini CLI (`gemini`) sunsets on
2026-06-18. The new CLI is a Go binary called `agy`. This release migrates
the plugin from spawning `gemini` to spawning `agy`. Enterprise Gemini
Code Assist Standard/Enterprise customers can stay on the v0.5.x branch;
everyone else needs `agy` installed.

### What you need on your machine

- `agy` 1.0.0 or newer in `PATH` (install with the official curl/PowerShell
  one-liner from `antigravity.google/cli/`). The old `npm install -g
  @google/gemini-cli` step is no longer used.
- A completed `agy` sign-in (`!agy` once, finish the Google OAuth flow in
  the browser). `agy` stores credentials in the OS keyring;
  `GEMINI_API_KEY` is still honored as a fallback for enterprise setups.

### Flag translation table (internal — for plugin maintainers)

| Old gemini-cli flag (≤ v0.5.14) | New agy flag (≥ v0.6.0) | Notes |
|---|---|---|
| `gemini -p "<prompt>"` | `agy -p "<prompt>"` | identical surface |
| `--yolo` / `--approval-mode yolo` | `--dangerously-skip-permissions` | exact equivalent |
| `--approval-mode plan` (read-only) | (default, no flag) | agy is read-only by default |
| `--skip-trust` | (removed) | agy uses settings.json `trustedWorkspaces` |
| `-o json` | (removed) | agy has no JSON wrapper; the review prompt itself asks for fenced JSON, and companion.mjs strips the fence |
| `--model <id>` | (removed) | agy binds its model internally; the plugin's `effectiveModel()` is preserved for back-compat reporting only |
| `--include-directories X Y` | `--add-dir X --add-dir Y` | now flag-per-dir (not used yet in this release) |
| (none) | `--print-timeout 30s` | agy-side wait cap; used by the auth probe and complementary to Node's SIGTERM timer |

### What `/gemini:*` commands now do

All slash commands still start with the `gemini:` prefix (the plugin name
is unchanged; renaming would break marketplace links and muscle memory).
Under the hood they spawn `agy` instead of `gemini`:

- `/gemini:setup` — checks for `agy`, runs an auth probe (`agy -p "OK"
  --print-timeout 30s`), reports the result. Install hint now points at
  `antigravity.google/cli/` instead of npm.
- `/gemini:ask`, `/gemini:review`, `/gemini:adversarial-review`,
  `/gemini:task`, `/gemini:rescue` — all spawn `agy -p <prompt>` plus
  `--dangerously-skip-permissions` in write mode (`--write`, still gated
  by `GEMINI_PLUGIN_ALLOW_WRITE=1`).
- `/gemini:review --json` — agy has no `-o json` mode, so the wrapper
  unwrap logic was replaced by direct parsing with markdown-fence stripping
  on the raw stdout. Behavior is the same from the caller's POV.
- Stop-time review gate — same diff capture + prompt, just spawning `agy`.

### Env-var allowlist (no behavior change, but the docstrings are now
truthful)

`cleanGeminiEnv()` still scrubs the spawned process's environment to an
allowlist (PATH/HOME/locale/XDG/proxy/auth/NODE_EXTRA_CA_CERTS). The
`GEMINI_API_KEY`, `GOOGLE_GENAI_USE_*`, and Vertex variables stay in the
allowlist as no-op pass-throughs — agy uses the system keyring by default
but those env vars remain available for users on enterprise setups that
rely on them.

### Tests

105 tests pass (no net change in count from v0.5.14):

- `tests/gemini.test.mjs` — 4 new tests covering `CLI_BINARY`, the new
  `geminiBaseArgs` contract (empty for read-only, single
  `--dangerously-skip-permissions` for write), and back-compat acceptance
  of the legacy `model`/`jsonOutput` params (which produce no flags).
  `checkMinVersion` cases retargeted to agy 1.0.0; old gemini-cli 0.39.1
  case now intentionally fails the floor as it should.
- `tests/state.test.mjs` — silent-failure regression test fake binary
  renamed from `gemini` to `agy`. All other state tests carry over
  unchanged.

### Round-9 hardening — convergence (same v0.6.0, eighth aggregate-review pass)

Round-8 trajectory: 0 critical, 0 high across all 3 reviewers. Round-9
closes Gemini Important + Grok Medium and tidies the rest. Codex's two
P2s (re-opens of acknowledged deferrals + a theoretical matched-block
DoS concern) are accepted as v0.6.1 follow-ups — the 8MB review cap
and SCAN_MAX_DEPTH=8 already bound the practical worst case.

- **Quota-exhausted distinct UX in cmdSetup** (Gemini Important). A
  user whose agy reports `quota exhausted` was previously told to
  re-authenticate — re-running OAuth doesn't help. Round-9 adds a
  dedicated branch with a hint pointing at the AI Studio / Vertex AI
  quota dashboard.

- **Stop-gate hoist diff capture before binary check** (Grok Medium).
  In STRICT mode, a Stop hook on a turn that produced no diff was
  emitting a block ("agy review gate (strict): agy not installed")
  because `which(CLI_BINARY)` ran first. The no-diff fast-path is
  meant to silent-allow regardless of whether agy is installed —
  captureDiff is local (git only) and doesn't need agy. Reordered so
  the diff check runs first; the binary check only fires when there
  ARE code changes to review.

- **`extractFirstJsonObject` marked `@deprecated`** (Gemini nit). The
  back-compat alias preserves the name `First` even though semantics
  are last-wins since round-3. Removal scheduled for v0.7.0.

- **Model override label generalized** (Gemini nit). Was "via
  GEMINI_PLUGIN_MODEL"; now "user override, informational only — agy
  1.0 binds its own model and ignores --model". The override branch
  is reachable via either env var OR workspace config.activeModel,
  so the env-specific label was misleading.

### Accepted as v0.6.1 follow-ups (documented, not done)
- **Codex P2:** schema-aware first-vs-last in parseVerdict. Current
  last-wins is correct for "model thinking aloud → final verdict";
  schema filter already rejects non-verdict objects so impact is
  bounded.
- **Codex P2:** matched-block JSON.parse DoS theoretical concern.
  8MB review cap + SCAN_MAX_DEPTH=8 + JSON.parse's fast-fail-on-
  non-JSON together bound practical worst case to linear in input.
- **Grok low:** dead `if (probe.fallbackUsed)` block in cmdSetup
  (pure cleanup, no behavior impact).
- **Grok low:** module-scoped `_modelWarningEmitted` (not a bug,
  but could be a closure if the function is ever invoked from
  multiple places per process).

Test count unchanged: 137. No new test regressions; the round-9
fixes don't introduce new control-flow paths that need pinning
(quota UX is one new branch; ordering fix preserves existing
behavior for the dominant code-change path).

### Round-8 hardening (same v0.6.0, seventh aggregate-review pass)

Round-7: 1 of 3 reviewers APPROVED (Grok "ready to merge"), the other
2 found 1 Important / 1 P1 each. Round-8 closes them and tidies the
remaining cosmetics.

- **`SCAN_MAX_ATTEMPTS` counts ONLY unmatched braces** (Gemini #1
  Important). Round-7's cap was incremented unconditionally per `{`,
  so a legitimate model output with 300+ matched JSON blocks before
  the real verdict would prematurely abort. The actual O(n²) vector
  lives only in the UNMATCHED-brace branch (scan-to-end then
  advance 1 byte); matched blocks are O(n) per level. New regression
  test pins 300-matched-blocks-then-verdict.

- **Strict whole-string `JSON.parse` precedes fence extraction**
  (Codex P1). If the model returned valid top-level JSON whose
  string-valued fields contained an embedded ```json fence (e.g.,
  a findings[0].suggestion field that says "Consider returning
  ```json {...}```"), the round-7 extractor matched the inner
  fence first and parsed the example, corrupting the output.
  Round-8 adds a strategy-0 path that tries `JSON.parse(trimmed)`
  first and only falls through to fence/scan on failure. Cheap O(n)
  parse; no behavior change for prose-wrapped input. New regression
  test pins the embedded-fence-in-field case.

- **Defensive `return` after `emitInfraFailure("review gate timed
  out")`** (Gemini #2 nit). Matches the style of the other terminal
  branches (`emitAllow`, `emitBlock`) which already had explicit
  returns from round-6.

- **"Gemini" → "agy" in stop-hook strict-mode message** (Grok
  cosmetic). Minor wording inconsistency from the round-1 sweep —
  the strict-mode emitBlock string still said "Gemini review gate
  (strict)" while the other paths said "agy".

Deferred to v0.6.1 (acknowledged in reviews but not blocking):
- Schema-aware first-vs-last preference in parseVerdict (Codex
  round-7 P2 — current last-wins is correct for "model thinking
  aloud → final" but wrong for "verdict → commentary"; bounded
  impact because parseVerdict's schema filter already rejects
  non-verdict objects).
- Dead `if (probe.fallbackUsed)` block in cmdSetup (Grok round-7
  low — pure cleanup, no behavior impact since
  probeWithFallback always returns `fallbackUsed: null` in v0.6).

Test count: 137 (was 135). +2 net tests.

### Round-7 hardening (same v0.6.0, sixth aggregate-review pass)

Round-6 closed 4 prior findings but introduced 2 new criticals that
2/3 reviewers (Gemini + Grok BLOCK) flagged. Round-7 closes both.

- **Scanner skip-whole-block restored + recursive inner descent**
  (all 3 reviewers, critical). Round-6's `pos = start + 1` on
  JSON.parse failure dove correctly into nested JSON but broke the
  `SCAN_MAX_ATTEMPTS = 256` budget: each iteration advanced 1 byte
  instead of skipping past the whole block, so 256 attempts covered
  at most 256 bytes. Any JSON further into the buffer was silently
  dropped. Round-7 splits the concerns: outer loop restores
  `pos = end + 1` after every iteration (one attempt per balanced
  block, fast). On parse failure, recursively scan INSIDE the failed
  block's interior to find nested JSON. Depth-limited to
  `SCAN_MAX_DEPTH = 8` so adversarial nesting can't unbound work.
  Two new regression tests: 300-byte preamble before verdict (the
  exact scenario Grok flagged) + 1MB adversarial input completes
  under 500ms.

- **cmdSetup branches on the new probe.detail timeout case**
  (Gemini A critical + Grok F1 critical). Round-6's authProbe
  correctly detected agy's --print-timeout and returned
  `detail: "agy print timeout fired during probe"`. But the only
  consumer, cmdSetup, didn't branch on that detail and still emitted
  the generic "Authenticate Antigravity. Run !agy" hint — exactly
  the misleading UX the fix was supposed to eliminate. Round-7 adds
  a branch with a distinct nextSteps message: "agy was reachable
  but its first response exceeded the probe timeout — try again,
  or run `agy -p \"test\"` directly". Also matches the legacy
  "auth probe timed out" detail string from Node's ETIMEDOUT path.

- **Tail-buffer for sentinel detection on streams >256KB** (Codex
  round-6 high). cmdAsk, runJob, and the stop-review-gate hook all
  detected the timeout sentinel against the 256KB prefix outBuf. If
  agy streamed >256KB before its trailing sentinel line, outBuf was
  full of preamble and the sentinel never appeared in it (only in
  the on-disk log). Result: large timed-out runs got mis-classified
  as "completed" on exit 0. Round-7 maintains a rolling
  `outTail = (outTail + ds).slice(-TAIL_BUF_SIZE)` (4KB by default)
  independently from outBuf and runs detectAgyPrintTimeout against
  the tail. The sentinel anchored to end-of-string (round-6) always
  appears in the tail when it's the last line of output.

Test count: 135 (was 133). +2 net tests (300-byte preamble,
1MB adversarial DoS bound).

### Round-6 hardening (same v0.6.0, fifth aggregate-review pass)

Round-5 introduced 3 new findings, all flagged by all 3 reviewers in
round-6. All closed.

- **`detectAgyPrintTimeout` regex anchored to end-of-string** (3/3
  critical). Round-5's `/Error:\s*timed out waiting for response/i`
  was unanchored — a user asking about timeouts, or the model echoing
  the sentinel mid-output (e.g. when reviewing this very codebase),
  would have been mis-classified as timed-out and the real answer
  discarded. New regex anchors to `(?:^|\n)...$` (case-insensitive,
  multiline) so the sentinel must be the trailing line. Existing
  tests updated to assert the anchored contract, including the
  realistic false-positive scenarios all 3 reviewers raised.

- **`_scanLastBalancedJson` advances by ONE on parse failure**
  (Gemini #2). Round-5's `pos = end + 1` on parse failure skipped past
  the entire outer braced block, missing any nested valid JSON inside
  (e.g. `const result = { data: {"decision":"allow"} };` — the outer
  block is JS, not JSON; the inner object is the verdict). Round-6
  advances by ONE so the scanner dives in. The 256-attempt cap still
  bounds adversarial input. New regression test pins the nested case.

- **Auth probe surfaces `agy print timeout` distinctly** (Codex P3 +
  Gemini #5). When agy's --print-timeout fires during `/gemini:setup`,
  agy exits 0 with the sentinel on stdout. Round-5's authProbe fell
  through to "probe failed" with a misleading "re-authenticate" hint.
  Round-6 calls `detectAgyPrintTimeout(r.stdout)` before the auth-blob
  classifier and returns "agy print timeout fired during probe" so the
  user can investigate the upstream issue instead of re-running OAuth.

- **Explicit `return` after `emitAllow` / `emitBlock` in the stop-hook
  close handler** (Grok confused). The functions already
  `process.exit(0)`, so there was no real fall-through bug, but the
  static control flow was hard to read — Grok flagged it as a
  critical "fall-through" risk. Explicit `return` makes the intent
  obvious to readers and would catch a future refactor that drops the
  process.exit.

Test count: 133 (was 132). +1 net test (nested-JSON case). The two
`detectAgyPrintTimeout` tests were rewritten with more assertions to
cover the anchored regex contract.

### Round-5 hardening (same v0.6.0, fourth aggregate-review pass)

Round-4 closed Codex's prior P1/P2 (--print-timeout propagation, scan
past stray `{`). Round-5 closes the remaining cross-reviewer findings.

- **Go TLS + Linux keyring env vars** (Codex P2 + Gemini critical).
  agy is a Go binary; Go's crypto/tls reads `SSL_CERT_FILE` and
  `SSL_CERT_DIR` for the root trust store. `NODE_EXTRA_CA_CERTS` is
  Node-only and does not help corporate users behind TLS-intercepting
  proxies. On Linux desktops, agy's keyring access (libsecret) requires
  `DBUS_SESSION_BUS_ADDRESS` to reach the Secret Service API.
  All three added to `cleanGeminiEnv` allowlist. 2 new tests pin the
  contract.

- **agy --print-timeout exit observability** (Codex P2). agy exits 0
  with `Error: timed out waiting for response` on stdout when its
  inner cap fires. The close handler in `cmdAsk`/`runJob`/stop-hook
  would otherwise classify this as "completed" — user sees
  success-with-error-text instead of our normal timeout diagnostic
  + EXIT_TIMEOUT 124. New helper `detectAgyPrintTimeout(stdoutBuf)`
  in `lib/gemini.mjs`. All three close handlers retroactively label
  the run as `timed-out` when the sentinel appears with code 0 and
  Node's timer hasn't fired. 2 new tests cover the sentinel match
  and false-positive guards.

- **Multiple objects within a single winning ```json fence — last
  wins** (Grok critical). Round-3's `extractJsonObject` picked the
  FIRST balanced object inside the winning fence; a fence containing
  a draft followed by a final verdict returned the draft. Round-5
  factors the `_scanLastBalancedJson` helper out and reuses it for
  both fence content AND whole-text fallback — the "last wins" rule
  now holds recursively. 1 new test.

- **Quadratic-scan DoS cap** (Codex P2). My round-4 advance-by-one
  on stray `{` was O(n²) on adversarial input like `{{{{...{good}`.
  Hard cap `SCAN_MAX_ATTEMPTS = 256` bounds the worst case to ~50ms
  on 8 MB / 256 KB buffers. 2 new tests cover the cap (300 strays →
  null in <500ms) and the realistic 100-stray case (still finds the
  valid object).

- **`NODE_EXTRA_CA_CERTS` comment updated**. The round-1 comment
  still talked about "Node TLS" even though the spawned binary is now
  Go. New comment explains why we keep both NODE_EXTRA_CA_CERTS (for
  any Node wrapper helpers we might add later) and SSL_CERT_FILE /
  SSL_CERT_DIR (the Go equivalents agy actually consumes).

Test count: 132 (was 125). +7 tests covering the 5 fixes above.

### Round-4 hardening (same v0.6.0, third aggregate-review pass)

Round-3 left two findings still open from Codex. Gemini APPROVED in
round-3; Grok crashed on a unicode boundary (infrastructure failure on
Grok's side, not a verdict on this code). Round-4 closes the Codex
findings.

- **`--print-timeout` propagation (Codex P1).** Round-3's
  `geminiBaseArgs` returned no `--print-timeout`, so non-setup
  invocations of agy fell back to agy's documented 5-minute print-mode
  default. That silently capped `/gemini:review --timeout 20m`,
  `/gemini:rescue --timeout 15m`, the stop-review-gate (12m), and any
  `/gemini:task --timeout 0` (explicitly unbounded). New helper
  `agyPrintTimeoutDuration(timeoutMs)` in `lib/gemini.mjs` converts the
  companion's timeout to a Go duration string with a 5s stagger (agy
  fires slightly before Node's SIGTERM). Unbounded (`0`/NaN/negative)
  maps to `24h` — agy has no documented "no timeout" mode and the
  practical ceiling is the safest default. cmdAsk, cmdReview, cmdTask,
  and the stop-gate hook now all pass `--print-timeout <duration>` so
  the user's `--timeout` is honored end-to-end. 4 new unit tests.

- **Scan past stray `{` (Codex P2).** Round-3's
  `extractJsonObject` strategy-2 loop had `if (end < 0) break` — a
  stray unmatched `{` (e.g., a truncated code snippet earlier in the
  model's stream) used to halt the scan even when valid JSON appeared
  later, causing `/gemini:review --json` to exit unparseable and the
  stop-gate to fail-open/strict-block on usable verdicts. Fix: when
  `findBalancedJsonEnd` returns -1, advance past the unmatched `{`
  and continue scanning instead of returning early. 2 new unit tests
  cover the single-stray and multi-stray scenarios.

Test count: 125 (was 120). +5 tests.

### Round-3 hardening (same v0.6.0, second aggregate-review pass)

Round-2 returned 3/3 NEEDS_ATTENTION/BLOCK again with two new substantive
findings that the round-1 hardening missed. Round-3 closes them.

- **Stop-gate ordering bug (Codex, high severity).** The new round-1
  `classifyAuthBlob` regex matched the bare word `permission`. In
  `stop-review-gate-hook.mjs` the close handler called `classifyAuthBlob`
  BEFORE `parseVerdict`. So a legitimate model verdict like
  `{"decision":"block","reason":"missing permission checks before write
  mode"}` was misclassified as auth failure, routed to
  `emitInfraFailure`, and fail-opened (in non-strict mode) — exactly
  the kind of permission/trust-boundary finding the gate is supposed
  to block. Fix: reorder the close handler so `parseVerdict` runs
  first; a successful parse is unambiguous model intent and overrides
  any string-match heuristic. Only fall back to error classification
  when no parseable verdict exists. New regression test in
  `tests/stop-gate-verdict.test.mjs`.

- **Multi-fence JSON extractor (Grok, critical).** The round-1
  `extractFirstJsonObject` non-anchored fence regex grabbed the FIRST
  ``` fence's content. If the model emitted `prose + ```diff {...} ``` +
  ```json {real verdict} ```` (a realistic shape for code-review
  prompts), the extractor parsed garbage from the diff fence and the
  real verdict was lost. Two-stage strategy now: (1) collect all
  ```json fences, return the LAST one's parsed object (final answer
  wins over intermediate "thinking" drafts); (2) if no ```json fence
  or it fails to parse, scan the entire trimmed text for every
  balanced `{...}` and return the LAST one that JSON-parses (skips
  fenced non-JSON content whose braces don't form valid JSON). The
  function was renamed `extractJsonObject` (the old `First` name now
  lied); `extractFirstJsonObject` remains exported as a back-compat
  alias. 5 new tests cover the failure modes: json-fence-wins-over-
  diff-fence, last-json-fence-wins-over-earlier-draft, last-balanced-
  object-wins-over-thinking-snippet, malformed-fence-falls-back-to-
  scan, alias-still-works.

- **`AGY_CLI_DISABLE_AUTO_UPDATE` added to env allowlist (Codex nit).**
  Locked-down workstations (managed Macs, air-gapped CI, corporate
  DLP) need this to skip agy's background update check. Without it
  the CLI may hang or surface a warning that pollutes stdout. No
  AGY_* / ANTIGRAVITY_* auth vars were identified for the allowlist
  beyond this one.

- **README sign-in step clarified.** Round-2 phrasing
  ("run `agy install` once and sign in") conflated two unrelated
  steps. `agy install` configures PATH/shell aliases; the sign-in is
  triggered by the first run of `agy` itself. Updated to a clear
  two-step recipe with `agy --version` as the verification check.

### Round-2 hardening (same v0.6.0, addressing aggregate-review findings)

A fresh `/grok:aggregate-review` against the initial v0.6.0 commit
(`5156b17`) returned 3/3 reviewer NEEDS_ATTENTION / BLOCK verdicts. The
following are the substantive fixes applied before shipping (cosmetic
issues like the README install ordering also rolled into this commit):

- **JSON unwrap robustness.** The initial v0.6.0 fence stripper anchored
  to `^...$`, so any prose surrounding the model's JSON block (e.g.
  "Sure! Here is the JSON:\n```json\n{...}\n```\nLet me know.") would
  fail JSON.parse and fall through to "emit raw stdout". The new path
  factors out `extractFirstJsonObject` into `lib/verdict.mjs` (alongside
  the existing `findBalancedJsonEnd`), reuses the same robust extractor
  for both stop-gate and `/gemini:review --json`, and **exits 1 with a
  structured stderr warning** when no balanced JSON object is found —
  no more silently emitting garbage to pipelines like `| jq`.
- **Staggered auth-probe timeouts.** `--print-timeout` is now `25s`
  while Node's `spawnSync` timeout is raised to `35s`. The 10s buffer
  lets agy self-terminate gracefully before Node's SIGTERM races its
  own cleanup. The probe is the only synchronous spawn remaining in
  the plugin; primary job paths still use `terminateProcessTree`
  (SIGTERM → SIGKILL escalation) as in v0.5.x.
- **--model warning (no longer silent).** `geminiBaseArgs` now emits a
  one-time stderr message when the caller passes `--model` so users
  who set an override don't silently get the bundled agy model. The
  flag is still preserved on the public API for back-compat; the
  warning only fires when the value differs from `DEFAULT_MODEL`.
- **classifyAuthBlob test coverage.** The v0.6.0 commit extended the
  regex to cover agy auth messages ("not signed in", "sign-in required",
  "please run `agy install`", "authentication required") but had no
  tests asserting they actually match. 5 new assertions added.
- **`extractFirstJsonObject` test coverage.** 7 new tests pin the
  contract against the failure modes the aggregate-review specifically
  flagged: fenced object with leading prose + trailing commentary,
  object with prose and no fence, nested object with braces inside
  string values (string-aware balance check), unbalanced braces,
  multiple objects (deliberately picks the first).
- **README front-loads agy install.** Quick start now lists the curl/
  PowerShell install commands BEFORE the `/plugin marketplace add`
  step, so users hitting the README cold don't run `/gemini:setup`
  expecting it to bootstrap `agy` (it can't — agy ships as a
  curl-piped installer, not an npm package).

### Known follow-ups

- `--add-dir` is supported by agy but not yet exposed by any slash command.
  Future release could let `/gemini:review` / `/gemini:rescue` add
  extra workspace directories to agy's context (it has a 1M-token window
  to spare).
- The `effectiveModel()` / `MODEL_FALLBACK_CHAIN` / `setActiveModel`
  surface is now informational only. Future releases may drop it once
  downstream readers migrate. The new `--model` warning is the
  transitional step.
- Workspace-trust contract change. Pre-v0.6 the plugin passed
  `--skip-trust` on every gemini-cli spawn. agy has no equivalent
  non-interactive override; trust is governed by `trustedWorkspaces`
  in `~/.gemini/antigravity-cli/settings.json`. Empirically, agy in
  `-p` mode does not enforce a trust prompt, so this is not a blocker
  for the plugin paths — but a user running `!agy` interactively in
  an unfamiliar cwd may see one. Document in the setup output if real
  users report friction.

## 0.5.14 — Two findings from `/grok:aggregate-review` against the v0.5.13 fix

Ran `/grok:aggregate-review` (Codex + Gemini + Grok in parallel) against
the full v0.5.5..v0.5.13 robustness arc. Two real bugs surfaced that
seven prior single-reviewer rounds missed — both in `lib/git.mjs`, both
in the same area as issue #4 but different causes.

### Fix 1: branch diff failures are no longer silent (3/3 reviewer consensus)

The v0.5.13 fix closed the *"-- separator misparsed as pathspec"* failure
mode, but the same false-negative *"Nothing to review"* still appeared
for any **other** `git diff <ref>...HEAD` failure: shallow clones (no
merge base), unrelated histories (`--orphan`), ambiguous refs not on
the remote, etc. The old code collapsed all of those to
`{ kind: "branch", diff: "" }` and `cmdReview` printed *"Nothing to
review"* with exit 0 — identical to a legitimately empty branch.

When both `git diff <ref>...HEAD --` and the no-`--` fallback return
non-zero status, `captureDiff` now returns
`{ kind: "diff-failed", diff: "", base, error: <git stderr> }`.
`cmdReview` treats this like `bad-ref`/`no-base`: prints the actual
git error plus a hint about common causes (shallow, unrelated histories,
base not on remote) and exits 2.

### Fix 2: `spawnSync` 1 MB default `maxBuffer` silently truncated diffs (Codex)

Node's `spawnSync` defaults to a 1 MB stdout buffer. Without an explicit
`maxBuffer`, any `git diff` between 1 MB and `MAX_DIFF_BYTES = 4 MB`
returned `ENOBUFS` with stdout truncated at ~1 MB — and the plugin's
own `truncateDiff` (which adds a visible `[... diff truncated ...]`
marker) never ran. All five git-diff spawnSync sites in `captureDiff`
(branch primary + fallback, staged, unstaged, auto/working-tree) now
set `maxBuffer = MAX_DIFF_BYTES + 64 KB` so truncation decisions belong
to `truncateDiff`, never to Node's silent default.

### Tests

- 1 new regression test (100 total): orphan-branch repo where
  `git diff main...HEAD` returns `fatal: no merge base`. Asserts
  `kind === "diff-failed"` and `error` matches "no merge base".
  Would have caught both issue #4 and this v0.5.14 finding under the
  pre-v0.5.13 code.

### Notes for downstream wrappers

Same code shape exists in `LovelaceLoom/grok-plugin-cc` and likely
`openai/codex-plugin-cc`. Both findings should apply there too.

## 0.5.13 — Fix issue #4: `--scope branch` silently returned empty diff

A bug report (issue #4) flagged that `/gemini:review --base <ref> --scope
branch` always returned *"Nothing to review"* even when `git diff
<ref>...HEAD` showed substantial changes. Discovered while running
`/grok:aggregate-review` against grok-plugin-cc's diffs — Gemini was
the only reviewer not producing real output.

### Root cause

`lib/git.mjs:52` called `git diff -- ${ref}...HEAD`. The `--` separator
tells git that everything after is a **pathspec**, not a refspec. So
`git diff -- HEAD~1...HEAD` was interpreted as "diff the working tree
against itself, filtered by a path named `HEAD~1...HEAD`". That path
doesn't exist → empty stdout, exit status **0**. The fallback (to the
no-`--` form) only triggered on non-zero status, so the buggy form's
empty result was silently returned.

### Fix

Move `--` to come AFTER the refspec: `git diff <ref>...HEAD --`. The
trailing `--` still terminates option parsing (preserves the defense
intent of the original code — a ref that somehow slipped past
`isValidGitRef` + `rev-parse --verify` still can't be reinterpreted
as a flag), but the refspec is now in refspec position. The fallback
to the no-`--` form is preserved for older `git` versions (<2.5) that
may not accept the trailing `--` after the `A...B` refspec form.

### Test

One new regression test in `tests/git.test.mjs` (99 tests total):
spins up a temp git repo with two commits, calls `captureDiff({ scope:
"branch", base: "HEAD~1" })`, and asserts the returned diff contains
the actual added and removed lines. Would have caught the bug under
the old code.

### Downstream

The same code pattern was copied into `LovelaceLoom/grok-plugin-cc` (and
likely `openai/codex-plugin-cc` since both share the gemini-plugin-cc
heritage). The reporter explicitly cross-referenced this; the
companion repos need the same one-line fix.

Closes #4.

## 0.5.12 — Test-fidelity polish + convergence

Sixth (and final) `/grok:aggregate-review` pass against 0.5.10..0.5.11
caught a procedural issue and two trade-off discussions that are
inherent to file-based locking:

### Fixed
- **Test timeouts now outlast `CONFIG_LOCK_TIMEOUT_MS`** (Grok). Three
  `spawnSync(..., { timeout: 7000 })` calls in lock tests were
  hardcoded 7 s but `CONFIG_LOCK_TIMEOUT_MS` was raised to 12 s in
  0.5.11. The child was killed by spawnSync's external timeout before
  the internal lock loop could complete, so the assertion *"live
  holder's lock should not be reclaimed"* was passing for the wrong
  reason. Raised all three test timeouts to 20 s (12 s loop + 8 s
  slack). Test runtime jumps from ~6 s to ~13 s, but the lock tests
  now genuinely exercise the configured 12 s window.

### Acknowledged but not changed (inherent limitations)
- **Live writer descheduled >10 s between `openSync("wx")` and
  `writeSync(pid)` can have its lock stolen** (Codex). Real but
  extreme: requires 10 s of OS scheduling pressure between two
  immediately-adjacent syscalls. Closing this completely requires
  OS-level filesystem locking (`flock`/`fcntl`) which Node's stdlib
  doesn't expose. Documented as a known limitation.
- **Fresh dead-PID lock (writer wrote pid then crashed) needs ≥30 s
  for `tooOld` to fire, but `CONFIG_LOCK_TIMEOUT_MS` is 12 s** (Gemini).
  Means dead-pid recovery can require 2-3 retry attempts. Acceptable:
  setup commands are user-initiated and rare; retrying after a 12 s
  timeout is normal UX for crash recovery. Raising the timeout to
  >30 s would make every contended setup feel broken. Trade-off
  accepted.

### Convergence (formally declared)

Six rounds of `/grok:aggregate-review` over 0.5.5..0.5.11. Findings
trajectory:
- Round 1 (0.5.5 baseline): 5 architectural gaps (timeouts, security)
- Round 2 (0.5.7 vs 0.5.6): 4 real bugs in 0.5.6 fix
- Round 3 (0.5.8 vs 0.5.7): 5 real bugs + 2 regressions from 0.5.7
- Round 4 (0.5.9 vs 0.5.8): 2 NEW regressions from 0.5.9 (rolled back)
- Round 5 (0.5.11 vs 0.5.10): 1 math error (fixed)
- Round 6 (0.5.12 vs 0.5.11): 1 procedural issue (this fix) + 2
  inherent trade-offs

Each round converged to smaller, more specific findings. Round 6
remaining findings are not "broken code" claims; they're trade-offs
between competing properties (recovery latency vs scheduling tolerance,
unrecoverability windows vs UX). Further rounds would produce more
discussion but no new actionable bugs.

**Plugin is at production-quality stability for a personal/team tool.**
Open Source maturity (adoption, integration tests, demo media) is
still where the friend's 6.5/10 review put it — those are next-step
items separate from code correctness.

## 0.5.11 — One-line math fix: lock acquire timeout must exceed orphan window

Fifth and final `/grok:aggregate-review` pass (against 0.5.9..0.5.10)
caught a math error in the v0.5.10 rollback:

- v0.5.10 raised `CONFIG_LOCK_ORPHAN_MS` from 2 s to 10 s (to tolerate
  the open→writeSync scheduling gap), but kept `CONFIG_LOCK_TIMEOUT_MS`
  at 5 s. Result: a fresh 0-byte orphan lock is structurally
  unrecoverable in a single acquire attempt — the waiter gives up
  after 5 s of polling, but the orphan window doesn't open until 10 s.

### Fix

- `CONFIG_LOCK_TIMEOUT_MS` raised to 12 s (was 5 s). 2 s of polling
  slack past the 10 s orphan window, guaranteeing reclaim is reachable
  on the first acquire attempt.
- Added a comment block stating the invariant
  (`CONFIG_LOCK_TIMEOUT_MS > CONFIG_LOCK_ORPHAN_MS`) explicitly, so a
  future change to either constant has a visible reminder.

### Convergence note

Five rounds of `/grok:aggregate-review` over 0.5.5..0.5.10 with
adversarial framing. Round 5 produced no new bugs beyond the math
error this release fixes. The remaining reviewer comments are:
- "no integration test for `terminateProcessTree`" — true and fair,
  but adding real-process integration tests is its own work item;
  the function's call sites are well-defined and the unit tests for
  `isValidPid`/`isAlive` plus the dispatcher smoke tests cover the
  composition.
- ">10 s scheduling gap between open and write" — extreme corner
  (laptop sleep mid-syscall, SIGSTOP/SIGCONT, etc.). Genuine OS-level
  filesystem locking would be needed to close this; out of scope for
  a Claude Code plugin.

Declaring stable. Further adversarial review will produce trade-off
discussions but no new clear-cut bugs.

## 0.5.10 — Rollback v0.5.9's two unsafe optimizations

The fourth `/grok:aggregate-review` pass (against 0.5.8..0.5.9) found
that two of the three "optimizations" introduced in 0.5.9 were actually
regressions:

- The `closedPromise` short-circuit in `terminateProcessTree` skipped
  the SIGKILL group sweep when the leader exited cleanly on SIGTERM.
  The justifying comment claimed descendants would cascade-die from
  SIGHUP via the controlling tty — but `child_process.spawn` with pipe
  stdio doesn't allocate a PTY, so SIGTERM-ignoring descendants get
  reparented to init and run forever. All three reviewers (Codex,
  Gemini, Grok) independently flagged this as a regression vs 0.5.8.
- The 2 s `CONFIG_LOCK_ORPHAN_MS` for missing-pid locks introduced a
  real race: a legitimate writer can be OS-descheduled between
  `openSync("wx")` (which creates the visible 0-byte file) and the
  immediately-following `writeSync(fd, pid)` for >2 s under heavy load.
  A waiter would see the just-created lock as "orphaned" and steal it,
  letting both writers run the read-modify-write critical section
  concurrently.

### Reverted in 0.5.10

- `terminateProcessTree` no longer accepts `closedPromise`. Returns to
  the v0.5.8 behavior: always wait the full `graceMs` (2 s default),
  then SIGKILL the group. The 2 s wait is acceptable latency for a
  guaranteed cleanup; the UX nit it was meant to fix (visual pause
  between timeout message and exit) is far less harmful than leaking
  background processes.
- `cmdAsk`, `runJob`, and `stop-review-gate-hook` stop wiring up
  `closedPromise`. Same `await killPromise` pattern but the kill
  always completes its full sequence.
- `CONFIG_LOCK_ORPHAN_MS` raised from 2_000 to 10_000 (10 s). A
  middle ground between 2 s (too tight, missed the open/write
  scheduling gap) and 30 s (too slow for actual orphan recovery).
  10 s is comfortably above realistic scheduling latency on the
  target platforms.

### Kept from 0.5.9

- **Strict PID regex** (`PID_STAMP_PATTERN = /^[1-9]\d*$/` in
  `lib/state.mjs`). All three reviewers said this fix is sound — it
  correctly rejects `"123abc"`-style garbage stamps that `parseInt`
  would otherwise accept as `123`. No regression.

### Net effect

0.5.10 ≈ 0.5.8 + strict PID regex. The other "round 4" nits surfaced
trade-offs (latency vs cleanup safety, recovery speed vs scheduling
tolerance) where the safer choice is the slower one. Shipping safer.

### Convergence note

Four rounds of `/grok:aggregate-review` over 0.5.5..0.5.9. The
findings shrank from large architectural gaps (timeouts missing,
rescue stub) to specific nits to optimization trade-offs. v0.5.10
restores the 0.5.8 safety guarantees while keeping the round-4 PID
regex hardening. Further adversarial review will continue to find
trade-off discussions but no clear-cut "broken" claims remain.

## 0.5.9 — Robustness round 4: three nits from third `/grok:aggregate-review`

Third `/grok:aggregate-review` pass (against 0.5.7..0.5.8) found three
genuine UX/correctness gaps the prior round missed. Smaller than round 3
but all defensible.

### Fixes

- **PID regex now strict** (Codex).
  `parseInt("123abc", 10)` returns `123` — a half-written or
  corrupted lock stamp like `${pid}garbage` would parse as a valid pid,
  and if that integer happened to reference a live unrelated process,
  the lock would never be reclaimed. New `PID_STAMP_PATTERN = /^[1-9]\d*$/`
  requires the entire content to be a positive decimal pid.

- **`terminateProcessTree` can now skip the full 2 s grace when the
  child has already exited** (Gemini).
  When SIGTERM kills the child cleanly in <50 ms, the prior code still
  waited the full 2 s before letting the close handler proceed. User
  saw the timeout message instantly, then a 2 s blank pause, then any
  remaining child output. New optional `closedPromise` parameter lets
  callers signal that the child has closed; on signal, the grace timer
  cancels and the Promise resolves immediately. SIGKILL still fires
  via the normal path when the child genuinely ignores SIGTERM.
  Wired through `cmdAsk`, `runJob`, and `stop-review-gate-hook` — all
  three callers now construct a `closedResolve` Promise from their
  `proc.on("close")` handler.

- **0-byte / malformed lock window shortened to 2 s** (Gemini).
  v0.5.8 fell back to the 30 s `CONFIG_LOCK_STALE_MS` for the
  no-PID-stamp case, but a healthy writer cannot leave a 0-byte file
  for more than microseconds (writeSync is synchronous). So if a
  0-byte lock has been sitting for 2 s, the writer is definitely gone.
  New `CONFIG_LOCK_ORPHAN_MS = 2_000` for the missing-pid path; the
  full 30 s window is preserved for the dead-pid case where mtime
  alone can't distinguish a freshly-created lock from a stale one.

### Tests

- 98 tests unchanged; the v0.5.8 `withConfigLock: reclaims a 0-byte /
  malformed lock` test now runs ~28 s faster (mtime delta of 10 min
  still satisfies the 2 s window).

### Not changed (deliberate)

- `/gemini:cancel` and `session-lifecycle-hook` still gate on
  `isAlive(meta.pid)` rather than always calling `terminateProcessTree`.
  Codex flagged this as a residual gap for the dead-leader-live-group
  case via user-facing recovery commands. Out of scope for this round —
  it changes the cancel/reap UX semantics for a edge case that the
  runtime cleanup paths (runJob, cmdAsk, stop-hook) already handle.
  Tracked for a future round if the failure mode actually appears.

## 0.5.8 — Robustness round 3: five findings from second `/grok:aggregate-review`

Ran `/grok:aggregate-review` again, this time against the 0.5.6..0.5.7 diff
with `--adversarial`. Codex, Gemini, and Grok independently surfaced five
real issues, including two regressions introduced by 0.5.7 itself and one
0.5.5/0.5.7 oversight that none of the prior rounds caught.

### Fixes

- **`config.json` lock no longer deadlocks on empty/malformed lock files**
  (Codex + Gemini, two reviewers convergence).
  v0.5.7 introduced PID-stamped locks but parsed only well-formed
  `integer > 1`. A process killed between `openSync("wx")` and the
  immediately-following `writeSync` left a 0-byte lock that
  `readLockHolderPid` returned `null` for — `holderDead` then evaluated
  to `false` forever, no reclaim path fired, and the 5 s acquire loop
  timed out. **Strictly worse than v0.5.5's mtime-only logic**, which
  would have unlinked after 30 s. v0.5.8 restores the mtime fallback,
  but only when the PID stamp is missing/unparseable — well-formed live
  locks remain protected, well-formed dead locks reclaim by pid, and
  partially-written locks reclaim by age. New test in
  `tests/state.test.mjs` exercises the 0-byte case.

- **`runJob` (review / task / rescue) now awaits SIGKILL escalation**
  (Codex).
  v0.5.7 awaited the kill in `cmdAsk` and the stop-hook but missed the
  parallel fix in `runJob`. So review / task / rescue would still drop
  the inner 2 s SIGKILL when the leader closed on SIGTERM but
  descendants survived. v0.5.8 stores the kill Promise in the timer
  callback and awaits it in the close handler (now async) before
  closing fds and writing status.

- **`terminateProcessTree` no longer skips a still-needed group kill
  when the leader is already dead** (Codex).
  The top-of-function `if (!isAlive(pid)) return Promise.resolve()`
  short-circuited the entire kill sequence — but a dead leader can
  still have surviving descendants in the same process group. POSIX
  `kill(-pid, sig)` routes to all live group members regardless of
  leader liveness; ESRCH on an empty group is harmless. v0.5.8 attempts
  the group SIGTERM unconditionally for any valid pid, and only falls
  back to direct pid SIGTERM when the group kill itself fails.

- **Rescue's 15 m default is now runtime-enforced, not prompt-only**
  (Codex).
  v0.5.7's "rescue must add `--timeout 15m`" rule was an instruction in
  the agent + skill markdown. If the subagent forgot to add the flag
  (LLM behavior, not a guarantee), `DEFAULT_TASK_TIMEOUT_MS = 0` made
  the call unbounded again. v0.5.8 adds `GEMINI_RESCUE_MODE=1` as an
  env var the rescue agent / skill set when spawning the Bash call.
  When this env var is present, `DEFAULT_TASK_TIMEOUT_MS` resolves to
  15 min at module load. Direct `/gemini:task` callers don't set the
  var, so unbounded behavior is preserved for them. Belt-and-suspenders
  with the prompt rule.

- **`cmdAsk --timeout` user-facing message is now emitted synchronously
  in the timer callback** (Gemini).
  v0.5.7 wrote the *"ask timed out"* message inside the close handler,
  which awaits the kill Promise. With a 2 s SIGKILL grace + however
  long Gemini took to actually exit, the user could stare at a blank
  terminal for several seconds past the deadline before seeing any
  feedback. v0.5.8 emits the message synchronously the moment the
  timer fires (parallel to the runJob pattern that writes
  `meta.status = "timed-out"` synchronously), then awaits the kill in
  close and exits 124. Restores the snappy ETIMEDOUT UX the
  pre-v0.5.7 `spawnSync` path had.

### Tests

- 1 new test brings the suite to **98 total**:
  - `withConfigLock: reclaims a 0-byte / malformed lock after the stale window`
    — manually writes a 0-byte lock with backdated mtime and asserts a
    fresh acquirer succeeds. Regression guard against v0.5.7's
    pid-stamp-only stale check that left malformed locks permanently
    stranded.

### Not changed (deliberate)

- Direct `/gemini:task` callers still get `DEFAULT_TASK_TIMEOUT_MS = 0`
  (unbounded). The 15 m default only fires for rescue, where the
  synchronous-by-contract subagent makes unbounded behavior dangerous.
- The 5 s `CONFIG_LOCK_TIMEOUT_MS` is unchanged — the new fallback for
  malformed locks unblocks the worst case, so most acquires complete in
  microseconds and the 5 s cap is plenty.

## 0.5.7 — Robustness round 2: four findings from `/grok:aggregate-review`

Ran the multi-LLM `/grok:aggregate-review` (Codex + Gemini + Grok in parallel)
against the full 0.5.3..0.5.6 diff with adversarial framing. The aggregated
pass surfaced four real issues that earlier single-reviewer rounds missed,
including one new regression introduced by the 0.5.6 fix itself.

### Fixes

- **Rescue can no longer block the parent agent indefinitely** (regression from 0.5.6).
  Codex flagged: the 0.5.6 "always foreground" fix combined with
  `DEFAULT_TASK_TIMEOUT_MS = 0` meant a hung Gemini would strand the parent
  forever. The rescue subagent's contract was synchronous-by-design without
  any deadline.
  - `skills/gemini-cli-runtime/SKILL.md`: rescue MUST add `--timeout 15m`
    when the user didn't supply one. Users opt out of the cap with
    `--timeout 0` explicitly.
  - `agents/gemini-rescue.md`: same rule, mirrored. The previous "leave
    timeout alone" behavior is replaced by an explicit always-bound
    contract.
  - `task`'s built-in default (unbounded) is unchanged for direct
    `/gemini:task` callers — only rescue is bounded by default.

- **stop-hook SIGKILL escalation now actually fires** (Codex).
  The 0.5.5 fix called `terminateProcessTree(proc.pid).catch(() => {})`
  without awaiting it, and the close handler's `emitInfraFailure()` →
  `process.exit(0)` cancelled the pending 2 s SIGKILL timer before it
  could escalate. SIGTERM-ignoring children survived.
  - `stop-review-gate-hook.mjs`: timer now stores the kill Promise; the
    close handler is async and awaits it before exiting.
  - `lib/process.mjs:terminateProcessTree`: group SIGKILL is now
    unconditional when SIGTERM was sent to the group. The previous
    `if (isAlive(pid))` guard skipped SIGKILL when the leader died on
    SIGTERM but the group still had surviving descendants — exactly the
    case the escalation was meant to handle. ESRCH on an empty group is
    swallowed; pid-only-kill paths still gate on liveness as before.

- **`config.json` lock TOCTOU closed** (Codex + Gemini).
  The 0.5.5 lock used mtime-only stale detection, so two waiters could
  both see an aged lock, both unlink it, and the second unlink would
  destroy the fresh lock the first just created. Clock skew (NTP moving
  the wall clock backward) could also make a live holder's lock look
  stale.
  - `lib/state.mjs`: lock file now carries the holder's PID. Stale
    recovery checks `!isAlive(holderPid) AND age > stale_window` — both
    conditions required. Live holders survive aged-mtime cases.
  - Reclaim of a dead lock uses `renameSync` to a unique quarantine
    path instead of `unlinkSync`. First rename wins; concurrent
    reclaimers see ENOENT and loop back into the normal acquire path,
    which closes the old TOCTOU.

- **`cmdAsk --timeout` now does SIGTERM → SIGKILL escalation like
  every other timeout path** (Gemini).
  `cmdAsk` was the only timeout-bearing subcommand still using
  `spawnSync({ timeout })`, which kills only the direct child with
  SIGTERM and never escalates to SIGKILL. The README claimed uniform
  termination semantics that didn't hold for `ask`.
  - Rewrote `cmdAsk` to use async `spawn(..., { detached: true })`
    plus `terminateProcessTree` (matching `runJob` and the stop-hook).
    The timer callback also guards against the firing-after-clean-exit
    race that 0.5.5 introduced for `runJob`. Same exit code semantics
    (124 on timeout).
  - `case "ask"` in the dispatcher is now awaited.

### Tests

- 1 new test brings the suite to **97 total**:
  - `withConfigLock: a fresh lock can be reclaimed only after the
    holder pid dies` — two child-process scenarios:
    (a) live holder + aged mtime → waiter cannot reclaim;
    (b) dead pid + aged mtime → waiter reclaims successfully.

### Out of scope (deliberate)

- The 15 m rescue cap is opinionated. Tasks that genuinely need longer
  should use `/gemini:task --background "..."` directly from the main
  thread (no subagent involved), or pass `--timeout 0`. The rescue
  contract is "block the parent agent for a real answer" — unbounded
  blocking defeats the purpose.

## 0.5.6 — Fix issue #3: rescue subagent returns stub instead of real answer

A bug report (issue #3) flagged that `Agent({ subagent_type: "gemini:gemini-rescue", ... })` returned within seconds with text like *"task forwarded to Gemini, running in background"* instead of waiting for and returning Gemini's actual answer. The underlying job's log files were 0 bytes in the silent-failure case.

The report proposed three root causes; only one was correct, and the fix
location was not where the report suggested. Codex and Gemini both
independently verified the analysis below.

### What was actually wrong

- **Not the companion.** `runJob` resolves only on `proc.on("close")`;
  `cmdTask` does `await runJob(...)`. The companion is synchronous as
  written; `detached: true` is only for process-group kill on
  timeout/cancel.
- **Not the skill's `--wait` stripping.** `--wait` is in
  `COMMON_BOOL_FLAGS` but `cmdTask` never reads `flags.wait` — it's a
  no-op flag. Stripping it changes nothing.
- **The rescue subagent definition itself.** `agents/gemini-rescue.md`
  told the subagent to set `run_in_background: true` for "complicated /
  open-ended" tasks. Claude Code's Bash tool then returned its own
  "running in background" stub immediately, and the rescue wrapper's
  "return stdout exactly as-is" rule forwarded that stub instead of
  waiting for Gemini's real output.

### Fix

- **`agents/gemini-rescue.md`**: removed the "prefer background for long
  tasks" branch. The subagent must always run the Bash call in the
  foreground. Users who genuinely want background semantics call
  `/gemini:task --background "..."` directly from the main thread.
- **`commands/rescue.md`**: the `/gemini:rescue` slash command now
  defaults to foreground. `--background` still works as an explicit
  opt-out; `--wait` becomes a no-op (foreground is already the default).
- **`skills/gemini-cli-runtime/SKILL.md`**: added an explicit
  "foreground only" rule with a reference to issue #3 so future readers
  understand the constraint.

### Bonus: silent-failure diagnostic

When Gemini exits non-zero with **both** stdout and stderr empty **and**
no auth/quota match from `classifyAuthBlob`, `runJob` now writes a clear
stderr message naming the job ID and pointing at `/gemini:result <id>`.
Previously this case produced zero output — issue #3's "0-byte log file"
mode left the user with no signal at all.

### Notes for downstream wrappers

If you've copied the `gemini-rescue.md` / `gemini-cli-runtime` patterns
into another plugin (e.g., a Grok or other-LLM wrapper), apply the same
"foreground only" change. Mirror plugins inherit the bug verbatim.

## 0.5.5 — Close-out pass: every known follow-up from 0.5.3 and 0.5.4 fixed

The dual Codex+Gemini re-review of v0.5.4 surfaced two regressions I
introduced and confirmed three known-not-fixed items from the prior
release. This release closes all five so the version is genuinely done.

### Bugs introduced by 0.5.4 (now fixed)

- **`setTimeout` overflow on `--timeout` ≥ 25d**. `parseDuration("30d")`
  returns 2.59B ms, but Node's `setTimeout` silently truncates delays
  exceeding 2³¹−1 ms to ~1 ms (and prints a `TimeoutOverflowWarning`).
  So `--timeout 30d` would have fired immediately, mislabeling jobs as
  timed-out before they even started. `resolveTimeoutMs` now clamps to
  `MAX_SETTIMEOUT_MS = 2_147_483_647` and prints a stderr warning so the
  user knows the requested duration was reduced. `cmdAsk` also clamps the
  spawnSync `timeout` option as a defense in depth.
- **`review --json` 8 MB fallback silently emitted truncated payload with
  exit 0**. The over-cap path used `result.outBuf` (256 KB) as the JSON
  source, which is itself truncated. Downstream consumers had no way to
  distinguish a successful review from one with corrupted data. Now
  refuses explicitly: when `stat.size > MAX_REVIEW_JSON_BYTES`, the path
  exits with code 1 and a stderr message pointing to the full on-disk
  log and the `/gemini:result <id>` follow-up. The fallback is no longer
  silently lossy.
- **Timeout-vs-close race**. The runJob timeout callback wrote
  `status: timed-out` unconditionally; if `proc.close` and the timer
  callback landed in the same event-loop turn, a clean exit could be
  mislabeled. Now checks `proc.exitCode !== null || proc.signalCode !== null`
  and bails early if so.

### Known follow-ups from the 0.5.3 review (now fixed)

- **`config.json` race**. `setReviewGate` and `setActiveModel` were
  read-modify-write without locking; concurrent calls could clobber each
  other's fields despite the atomic file replacement. New
  `withConfigLock` helper uses `O_EXCL` lock files with stale-lock
  recovery (>30 s) and synchronous `Atomics.wait` polling — works
  cross-process, not just within one Node process.
- **Lifecycle-hook cwd**. `session-lifecycle-hook.mjs` used implicit
  `process.cwd()` while `stop-review-gate-hook.mjs` already read `cwd`
  from the hook input JSON. Now matches: hook input JSON's `cwd` field
  is the source of truth, with `process.cwd()` as the fallback.
  `listJobs`, `writeJobMeta`, and `pruneJobs` all receive the resolved
  `cwd` explicitly.
- **Stop-hook SIGKILL escalation**. The 12-min timeout previously sent
  only `proc.kill("SIGTERM")` to a non-detached child — a Gemini child
  that ignored SIGTERM never escalated, and any sub-children gemini
  spawned were orphaned. Now spawns with `detached: true` and uses
  `terminateProcessTree` (SIGTERM the group, SIGKILL after a 2 s grace).
  Stdin error handler added too, matching `runJob`.

### UX improvement that fell out of fixing the bugs

- `--timeout` validation now runs **before** the `which gemini` check in
  both `cmdAsk` and `cmdTask`. A typo in `--timeout` is a config error
  and should be reported as such, not masked behind a generic "not
  installed" message. The `--write` policy gate still fires first by
  design (policy refusals always precede environment checks).

### Tests

- 3 new tests bring the suite to **95 total**:
  - `setReviewGate: removes the lock file after the operation` —
    regression guard against a leftover `.lock` blocking subsequent
    writers.
  - `setReviewGate + setActiveModel concurrent calls preserve both
    fields` — exercises the lock path through two child-process
    invocations and asserts both updates land.
  - `--timeout overflow is clamped, not silently truncated` —
    dispatcher-level smoke test that invokes `companion.mjs ask
    --timeout 30d` with `PATH=/nonexistent` and asserts the clamp
    warning fires before the not-installed exit.

### Out of scope (deliberate)

- The 12-min stop-gate timeout itself is unchanged; `terminateProcessTree`
  ensures it now actually terminates within ~14 min worst-case rather
  than potentially hanging forever, but the duration is left as-is for
  large-diff reviews.
- `which gemini` still uses `spawnSync("which", ...)`. Gemini's review
  flagged this as wasteful, but converting every call site to
  ENOENT-on-spawn would touch five surfaces for marginal benefit.

## 0.5.4 — Robustness pass on the dual Codex+Gemini review of v0.5.3

A fresh Codex+Gemini review pass on v0.5.3 produced overlapping findings.
This release closes the top five.

- **Per-call timeouts**. `ask`, `review`, and `task` previously had no
  plugin-level timeout — a hung Gemini call could strand a session
  indefinitely. New `--timeout <duration>` flag (`30s` / `5m` / `1h` /
  `0`-to-disable) wired into all three. Defaults: ask=5m, review=20m,
  task=0 (unbounded by design — rescue work is open-ended; the user can
  always `/gemini:cancel`). On timeout, `runJob` writes a sticky
  `timed-out` status BEFORE termination so the close handler doesn't
  race-overwrite it with `failed`, and the job uses
  `terminateProcessTree` for SIGTERM→SIGKILL escalation. Exit code 124
  (matches GNU `timeout(1)`) so wrappers can distinguish timeouts from
  policy refusals (2) and missing-binary (127).
- **`runJob` stdin gets an error handler**. Without it, an EPIPE that
  occurs when Gemini exits before reading the stdin payload (auth fail,
  model unavailable, crash) became an unhandled stream error and tore
  down the whole companion process. Now swallowed; the close handler
  still surfaces the real reason via `classifyAuthBlob`.
- **`review --json` size-caps the JSON read**. The on-disk log is
  intentionally uncapped (raw bytes for debugging), but
  `JSON.parse(fs.readFileSync(...))` on a runaway multi-GB response would
  OOM the process. New `MAX_REVIEW_JSON_BYTES = 8 MB` cap; over-cap
  payloads fall back to the in-memory `outBuf` (capped at `MAX_JOB_BUF`)
  with a stderr warning.
- **`NODE_EXTRA_CA_CERTS` added to env allowlist**. Corporate
  TLS-intercepting proxies need a custom CA bundle path or Node TLS in
  the spawned `gemini` rejects the proxy's MITM certificate.
  `NODE_OPTIONS` is intentionally NOT added — it accepts
  `--require=evil.js` and would let a hostile env inject arbitrary code.
- **`parseVerdict` extracted to `lib/verdict.mjs`**. The stop-gate
  parser tests previously reimplemented the parser inline, so a parser
  regression in production code would not have failed CI. The hook and
  the test now both `import { parseVerdict }` from one source of truth.
- **Polish from the same review:**
  - `parseDuration` extracted from `companion.mjs` to `lib/args.mjs` and
    extended to accept explicit `ms` suffix (back-compat: bare integer
    still ms). Used by both `--older-than` and `--timeout`.
  - Setup's "no fallback-chain model available" message now reads from
    `MODEL_FALLBACK_CHAIN` instead of a hardcoded duplicate list.
  - README path corrected: `DEFAULT_MODEL` lives in
    `plugins/gemini/scripts/lib/gemini.mjs` (not `scripts/lib/...`)
    after the v0.5.3 restructure.
- **7 new tests (92 total).** `parseDuration` form coverage (s/m/h/d/ms,
  zero-disables, malformed, case), `cleanGeminiEnv` allowlist for
  `NODE_EXTRA_CA_CERTS` + drop of `NODE_OPTIONS`, and the
  stop-gate-verdict suite now imports the production parser.

### Known follow-ups (not addressed in 0.5.4)

- `setReviewGate` and `setActiveModel` still race on `config.json`
  read-modify-write. The atomic write prevents torn files but
  concurrent toggles can drop each other's fields. Low likelihood given
  setup is a one-shot user action.
- `session-lifecycle-hook.mjs` uses `process.cwd()` for cleanup while
  `stop-review-gate-hook.mjs` reads `cwd` from hook input. If Claude
  Code ever invokes lifecycle hooks from a different working directory,
  cleanup could target the wrong workspace. Worth aligning in a future
  pass.
- Stop-hook's 12-min timeout sends only SIGTERM; no SIGKILL escalation.
  Out of scope for this release; tracked for the next robustness pass.

## 0.5.3 — Restructure to plugins/gemini/ subdirectory (fix marketplace install)

Real install attempt surfaced a marketplace-schema validation error:

```
Failed to parse marketplace file: plugins.0.source: Invalid input
```

Claude Code's marketplace schema requires `plugins[].source` to be a path
to a subdirectory containing `.claude-plugin/plugin.json`, not the literal
`"."` we shipped in 0.4.5–0.5.2. The reference is `openai/codex-plugin-cc`,
which uses `"./plugins/codex"`.

This release restructures the repo to mirror that convention:

```
gemini-plugin-cc/
├── .claude-plugin/marketplace.json   ← marketplace metadata at repo root
└── plugins/gemini/
    ├── .claude-plugin/plugin.json    ← plugin manifest
    ├── agents/  commands/  hooks/
    ├── prompts/  schemas/  scripts/
    └── skills/
```

`marketplace.json` now has `"source": "./plugins/gemini"`. The plugin
itself is unchanged — same code, same companion.mjs, same slash commands.
Only the on-disk layout moved.

### What this fixes

- `/plugin marketplace add https://github.com/LovelaceLoom/gemini-plugin-cc`
  now passes schema validation. Followed by `/plugin install
  gemini@gemini-plugin-cc`, the plugin actually installs into
  `~/.claude/plugins/`.
- README's architecture diagram and `--plugin-dir` example are updated
  to match (`--plugin-dir ./gemini-plugin-cc/plugins/gemini`).
- CI workflow paths updated to point at `plugins/gemini/scripts/`.
- Test imports updated to `../plugins/gemini/scripts/lib/...`. 85/85
  pass after the restructure.

### What did NOT change

- Slash commands and their behavior (still 9 commands).
- `${CLAUDE_PLUGIN_ROOT}` resolves to wherever Claude Code installs the
  plugin, so command files that reference `${CLAUDE_PLUGIN_ROOT}/scripts/...`
  keep working without edit.
- Public API of every module.
- Test count (85) and behavior.

## 0.5.2 — Fix CI smoke test + cmdTask check order

Two bugs surfaced when the v0.5.1 CI run failed on a runner without
`gemini` installed.

- **`cmdTask` now refuses `--write` before checking whether `gemini`
  is installed.** Previously the order was `which("gemini") → exit 127`
  then write-gate check. On a system where the binary is missing and
  the user tries `--write`, that surfaced "Gemini CLI not installed"
  instead of the policy refusal — confusing for a user ("install...
  oh wait, refused for safety") and broken for CI (the smoke test
  could never observe exit 2). The write-mode gate is a policy
  decision about the local environment, not a question of whether
  Gemini is reachable; it should always fire first.
- **CI smoke test fixed.** The previous step piped node's output
  through `tee`, which masked node's exit code with tee's (always 0).
  The check `if [ "$rc" -ne 2 ]` was effectively comparing 0 against
  2 — it would have failed even if the underlying logic were correct.
  Now writes to a file directly, captures `$?` cleanly, and asserts
  there is no "not installed" string in the output (regression test
  for the order-bug above).
- **New unit test pins the order**. Spawns the dispatcher with
  `PATH=/nonexistent` so `which("gemini")` is guaranteed to fail, and
  asserts the write-refusal still wins. 85 tests total.

## 0.5.1 — Polish on the v0.5.0 review (8/10 reviewer follow-ups)

The v0.5.0 audit landed at 8/10 with five concrete polish items.
This release closes them.

- **Model fallback now persists.** Previously `probeWithFallback()` only
  affected setup's own report; later `/gemini:ask` / `/gemini:review` /
  `/gemini:task` calls would still try the unavailable `DEFAULT_MODEL`
  and re-fail. Setup now writes the working fallback to the workspace
  config (`activeModel`) via the new `setActiveModel()`. `effectiveModel()`
  reads it back as a third-priority tier between env and default.
  Precedence is now: caller `--model` → `GEMINI_PLUGIN_MODEL` env →
  `config.activeModel` → `DEFAULT_MODEL`. When the default works again
  on a later setup run, the persisted fallback is automatically cleared.
- **Stop-gate strict mode now covers the fatal catch.** The outer
  `try/catch` in `stop-review-gate-hook.mjs` previously called
  `emitAllow()` even in strict mode, contradicting the documented
  contract. Now routes through `emitInfraFailure()` so strict mode
  blocks here too.
- **Node version aligned across README, package.json, and CI.** README
  said 18+, `package.json` declared `>=20`, CI ran 20/22. Settled on
  Node 20+ everywhere.
- **Skill docs now mention `/gemini:purge` and the write gate.**
  `gemini-cli-runtime` documents that `--write` is gated by
  `GEMINI_PLUGIN_ALLOW_WRITE=1` and tells the rescue subagent to
  surface the refusal verbatim. `gemini-prompting` documents the new
  precedence chain and the write-mode contract.
- **2 new tests (84 total).** `state.test.mjs` covers `setActiveModel`
  roundtrip and rejection of malformed model ids (defense against
  config tampering: shell metacharacters, paths, oversize). The
  `effectiveModel` test in `gemini.test.mjs` is rewritten to verify
  the full four-tier precedence including the new config tier, with
  proper workspace isolation via `CLAUDE_PLUGIN_DATA`.

## 0.5.0 — Product-readiness pass

Closes the gap between "competent code" and "I'd let a teammate install
this." Driven by an external review that scored the plugin 7.5/10 for
architecture and 5.5–6/10 for product readiness — exactly right. This
release closes most of that gap.

### Hardening (P0)

- **`--write` requires explicit opt-in.** Previously `--write` flipped
  Gemini into `--approval-mode yolo` (it can modify files without
  per-action confirmation) on a single flag. Now refused unless
  `GEMINI_PLUGIN_ALLOW_WRITE=1` is set. The refusal message explains
  exactly what's at stake. When write mode is active, `[gemini-plugin]
  WRITE MODE ACTIVE` is emitted to stderr.
- **Stop-review-gate strict mode.** New `GEMINI_REVIEW_GATE_STRICT=1`
  flips the gate from fail-open (the default — a broken Gemini install
  must not strand the user mid-session) to fail-closed for
  infrastructure errors. Useful where "gate couldn't run" should mean
  "don't stop yet."
- **`safeJobLogPath` moved to `lib/state.mjs`** so it can be unit-tested
  in isolation, and now consistently used by `pruneJobs` too (was
  inlined there).

### Robustness (P1)

- **Model fallback chain.** New `MODEL_FALLBACK_CHAIN` and
  `probeWithFallback()`: at setup, if the pinned default
  (`gemini-3.1-pro-preview`) is not available for the user's account,
  the plugin probes `gemini-3-pro-preview` then `gemini-2.5-pro` and
  reports which one ended up working. An explicit `--model` or
  `GEMINI_PLUGIN_MODEL` always wins over the chain. `classifyAuthBlob`
  now detects `model unavailable` as its own category.
- **CLI version check.** Setup now compares the local `gemini --version`
  against `MIN_GEMINI_VERSION = 0.30.0` and surfaces an actionable
  upgrade message when the installed version is too old.
- **Real test suite.** 82 unit tests using Node's built-in
  `node:test` runner — zero external dev dependencies. Coverage:
  `args.mjs` (parsing, quoting, missing-value), `git.mjs`
  (`isValidGitRef` rejection cases), `state.mjs`
  (`isValidJobId`, `safeJobLogPath`, `purgeJobs` age filtering, atomic
  write, config persistence), `process.mjs` (`isValidPid` boundaries,
  `isAlive` for current/dead pids), `render.mjs` (`TerminalSanitizer`
  including streaming split-CSI / split-OSC and incomplete-tail
  drop-on-flush), `gemini.mjs` (`cleanGeminiEnv` dropping every secret
  category, `compareVersions`, `checkMinVersion`, `effectiveModel`
  precedence, expanded `classifyAuthBlob`), and the stop-gate verdict
  parser (prompt-injection guard, brace-in-reason handling, fenced
  JSON, malformed input).
- **GitHub Actions CI.** `.github/workflows/ci.yml` runs on Node 20 and
  22: syntax check on every `.mjs`, full test suite, plus a smoke job
  that verifies the dispatcher, status command, and the new
  write-refusal contract end-to-end.
- **`flush()` of `TerminalSanitizer` now drops the held tail entirely**
  (testing turned up that sanitizing-only would leak the bytes after an
  ESC byte from an incomplete sequence). Partial sequences are unsafe
  to emit at all.

### New (P2)

- **`/gemini:purge` subcommand.** Deletes recorded job metadata and log
  files from disk. Optional `--older-than <duration>` filter
  (`30d` / `12h` / `45m` / `60s`). Never touches still-running jobs.
  Useful when local logs may contain sensitive code excerpts.
- **Privacy / security section in the README.** Spells out exactly what
  is sent to Google, what stays local, the env-scrubbing allowlist,
  the write-mode gate, and the strict-mode toggle. The README was
  previously written for "developer who already knows what they're
  doing"; now it's also legible for someone deciding whether to install.

### Removed

- `--effort`, `--timeout-ms` and `lastTurnDiff()` were finally cleared
  out in 0.4.3 — listed here only because the audit reraised them.

### Known follow-ups

- A "previous turn" snapshot for the stop-review-gate. The hook still
  uses the working-tree diff as a proxy; faithfully limiting Gemini to
  files touched in the last Claude turn requires a UserPromptSubmit
  hook that snapshots HEAD/index state, which is real engineering work.
- Skill-doc parity with the v0.5.0 changes (the `gemini-prompting` and
  `gemini-cli-runtime` SKILLs do not yet mention `/gemini:purge` or the
  write gate).

## 0.4.5 — Marketplace manifest + env scrubbing

Closes the two issues a real install attempt surfaced:

- **`.claude-plugin/marketplace.json` added.** Without it, the install
  path advertised in the README (`/plugin marketplace add` →
  `/plugin install`) fails because Claude Code has no marketplace
  metadata to register. The new manifest declares this repo as a
  single-plugin marketplace named `gemini-plugin-cc` containing the
  plugin `gemini`. The README now spells out the exact install
  invocation: `/plugin install gemini@gemini-plugin-cc`.

- **Spawned `gemini` process gets a curated environment.**
  `lib/gemini.mjs:cleanGeminiEnv()` returns an allowlisted subset of
  env vars and is now passed to every `spawn`/`spawnSync` call that
  starts `gemini` (cmdAsk, runJob, authProbe, geminiVersion, the
  stop-review-gate hook). The allowlist covers exactly what gemini
  needs: `PATH`, `HOME`, `USER`, locale, terminal, temp dirs,
  XDG state dirs, Gemini/Google auth env vars, and proxy settings.
  Everything else — `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`,
  `OPENAI_API_KEY`, `AWS_*`, `SSH_AUTH_SOCK`, npm internals,
  arbitrary user secrets — is dropped. This narrows the blast radius
  if `@google/gemini-cli` (or any of its deps) is ever compromised by
  a supply-chain attack: the process still works, but secrets
  unrelated to its task no longer travel with it. Verified the
  existing OAuth flow still authenticates after scrubbing — gemini's
  config under `~/.gemini` is reachable via `HOME` alone.

## 0.4.4 — Refactor + ANSI/OSC sanitization

Closes the two follow-ups left over from v0.4.3 — the duplicated job-running
boilerplate and the deferred terminal-injection hardening.

- **Shared `runJob()` helper.** `cmdReview` and `cmdTask` used to duplicate
  ~40 lines of intricate background-job plumbing (fd setup, spawn,
  streaming, status transitions, cancellation race handling, error
  surfacing). The shared helper makes it impossible for one to drift
  away from the other in subtle ways — the missing `detached: true` on
  cmdReview that we fixed in v0.4.3 was a direct symptom of that drift.
  Both commands now delegate to one place. Callers receive `{ code,
  outBuf, errBuf }` and own only their own post-processing (JSON
  unwrapping for review, footer for task).
- **ANSI / OSC sanitization on terminal output.** A hostile diff or
  document fed into Gemini could trick it into echoing terminal control
  sequences — color codes, cursor moves, OSC title-bar updates, OSC 52
  clipboard writes — into the user's terminal. New
  `lib/render.mjs:TerminalSanitizer` strips:
    - CSI sequences (`ESC [ ... <0x40-0x7e>`)
    - OSC sequences (`ESC ] ... BEL` or `ESC \\`)
    - DCS / PM / APC / SOS strings
    - Single-shift / private 2-byte intros
    - Dangerous C0 control bytes (NUL, BS, BEL, VT, FF, SO/SI, DLE-SUB,
      ESC, FS-US, DEL). Tab, newline, and CR are kept.
  The sanitizer is **stream-aware** — it holds back any incomplete
  escape sequence at a chunk boundary and resumes parsing on the next
  chunk, so a sequence split across two reads cannot leak through.
  Wired into:
    - `cmdAsk` stdout/stderr (`spawnSync` result)
    - `runJob` live stdout streaming (review, task)
    - `cmdResult` stdout/stderr read-from-disk path
  Disk logs are **not** sanitized — raw bytes are kept for debugging.
  Only the live streams that hit the terminal are filtered.
- **Async dispatch.** `main()` is async and awaits the new
  `cmdReview` / `cmdTask` / `cmdCancel` promises so unhandled-promise
  warnings (or premature exits) cannot occur on subcommand failure.

## 0.4.3 — Bug-fix pass after dual Codex+Gemini review

Both Codex (via `codex:codex-rescue`) and Gemini (via this plugin's own
`task` runtime, dogfooded) produced independent reviews and converged on
the same top-3 high-impact bugs. This release fixes those plus a handful
of P1s caught by one or the other:

- **Cancel race fixed.** `terminateProcessTree` now returns a Promise that
  resolves only after the SIGKILL escalation step. `killJob` is async and
  awaited from `cmdCancel`; previously `process.exit(0)` was called
  synchronously after scheduling SIGKILL via `setTimeout`, so a Gemini
  process that ignored SIGTERM survived as an orphan while the job state
  was written as "cancelled". Also: `killJob` now writes the cancelled
  status BEFORE the kill so the close handler does not race-overwrite it
  with "failed". (`scripts/lib/process.mjs`, `scripts/companion.mjs`)
- **Review jobs now spawn detached.** `cmdReview` was missing
  `detached: true`, which made `process.kill(-pid)` fail with ESRCH on
  cancellation and orphan any grandchildren the Gemini CLI spawned. Now
  matches `cmdTask`. (`scripts/companion.mjs`)
- **JSON schema-mismatch fallback emits unwrapped payload.** When
  `validateReviewSchemaShallow` rejected Gemini's output, the previous
  code wrote the raw CLI wrapper `{ session_id, response, stats }` to
  stdout — guaranteed to break any downstream consumer that expected
  the review schema. Now writes the unwrapped `parsed` object. Also: the
  JSON path re-reads the full stdout from disk before parsing, so a
  payload near the in-memory 256KB cap no longer corrupts the parse.
  (`scripts/companion.mjs`)
- **Branch-review base errors now hard-fail.** A typo in `--base <ref>`
  used to silently produce a clean-review message. `cmdReview` now
  surfaces `no-base` and `bad-ref` as exit-2 errors with actionable
  messages. (`scripts/companion.mjs`)
- **`/gemini:result` confines log reads to the jobs directory.**
  New `safeJobLogPath()` helper rejects any `stdout_path`/`stderr_path`
  that resolves outside the workspace's jobs dir. Defense-in-depth
  against tampered job metadata.
- **`isAlive` distinguishes EPERM from ESRCH.** A process owned by a
  different uid no longer registers as dead, so the session-lifecycle
  hook stops reaping legitimate jobs in shared-fs setups.
  (`scripts/lib/process.mjs`)
- **Stop-review-gate hook caps its buffers.** Previously
  `stop-review-gate-hook.mjs` accumulated Gemini's stdout/stderr without
  a cap inside a 12-minute window — a runaway Gemini process could OOM
  the hook. Now capped at 256KB per stream.
- **Setup auth source no longer lies on failure.** `detectAuthSource()`
  used to claim `settings.json (oauth)` as a default whenever no env
  vars were set, even when no auth was configured at all. The setup
  output now omits the source when the probe fails.
- **Removed dead/misleading flags.** `--effort` and `--timeout-ms` were
  parsed but never forwarded to Gemini. Removed from `COMMON_VALUE_FLAGS`
  along with the corresponding paragraph in `gemini-prompting/SKILL.md`.
  Also removed `lastTurnDiff()` (exported but unused).
- **Quoting fix in `commands/setup.md`.** Was the only command file with
  unquoted `$ARGUMENTS`; brought into line with the others.
- **Argument hints updated.** `/gemini:review` now lists `--json` and
  `--wait`/`--background`; `/gemini:adversarial-review` now lists
  `staged`/`unstaged` scopes and `--wait`/`--background`.
- **Skill doc model guidance corrected.** `gemini-prompting/SKILL.md`
  used to tell rescue subagents "the CLI's default is fine" for model
  selection. The plugin actually pins `gemini-3.1-pro-preview` on every
  call. Updated to match reality.

## 0.4.2 — Broaden rescue agent's proactive trigger

- `agents/gemini-rescue.md` description now explicitly names long-form
  research reports and multi-domain analysis (security, gap analysis,
  code-quality audits) as triggers, plus a hint to prefer the shared
  runtime over invoking the Gemini CLI directly. Closes a gap where
  Claude Code, when asked to produce a long Gemini-backed report, would
  shell out to `gemini` directly instead of routing through the plugin.

## 0.4.1 — Pin to strongest Gemini model

- Plugin now passes `--model gemini-3.1-pro-preview` explicitly on every Gemini
  invocation (`lib/gemini.mjs:DEFAULT_MODEL`). This is the strongest publicly
  available Gemini Pro model as of 2026-04, verified against the live CLI.
  Pinning makes results consistent even if Google rotates the CLI's
  unspecified default to a different tier (e.g., flash) for traffic shaping.
- New override paths:
  - `--model <id>` per call (highest priority)
  - `GEMINI_PLUGIN_MODEL=<id>` environment variable (next)
  - `lib/gemini.mjs:DEFAULT_MODEL` constant (fallback)
- `/gemini:setup` now reports the active model and where it came from
  (`plugin default` vs `via GEMINI_PLUGIN_MODEL`).
- The auth probe also pins to the same model so `setup` measures exactly
  the model that real review/ask/task calls will use.
- Confirmed availability: `gemini-3.1-pro-preview` ✅, `gemini-3-pro-preview` ✅,
  `gemini-2.5-pro` ✅. Rejected: `gemini-3.1-pro`, `gemini-3-pro`
  (`ModelNotFoundError`).

## 0.4.0 — Security hardening pass

Codex and Gemini both reviewed v0.3.2 for security. Together they flagged
12 issues spanning command injection, path traversal, prompt-injection
bypasses, TOCTOU races, and DoS vectors. Most are fixed in this release.

### Critical / High

- **Path traversal via job ID**: `cmdCancel ../../../tmp/evil` could read an
  attacker-planted JSON and pass its `pid` to `process.kill(-pid,…)`. With
  `pid: 1`, that becomes `kill(-1,…)` — a POSIX broadcast that kills the
  user's whole session. Fixed two ways: (1) `lib/state.mjs:isValidJobId`
  enforces `^g-[a-z0-9]+-[a-z0-9]+$` on every read/write, so unsanitized
  IDs can't escape `jobsDir/`; (2) `lib/process.mjs:isValidPid` rejects
  PIDs ≤ 1 before any `process.kill` call.
- **TOCTOU on atomic temp file**: the previous `${target}.tmp.${pid}.${Date.now()}`
  scheme was predictable; in shared `/tmp` a local attacker could plant
  symlinks to overwrite arbitrary files (e.g. `~/.ssh/authorized_keys`).
  `lib/state.mjs:atomicWrite` now uses `crypto.randomBytes(12)` for the
  tmp suffix and `fs.openSync(tmp, "wx", 0o600)` (exclusive-create, fails
  on EEXIST) before writing.
- **Stop-gate first-line trust**: the previous gate parsed `ALLOW`/`BLOCK`
  from the first line of Gemini's free-text output. A malicious diff could
  ask Gemini to emit `ALLOW: trust me` and bypass the gate. Fixed by
  switching `prompts/stop-review-gate.md` to require strict JSON output
  (`{"decision": "allow"|"block", "reason": "..."}`) and adding a JSON
  parser in `stop-review-gate-hook.mjs` that ignores any prose, code
  fences, or trailing content. The prompt explicitly tells Gemini to
  treat any "ALLOW"/"BLOCK" strings inside the diff as data, not commands.

### Medium

- **Git ref injection**: `--base -evil` was being parsed by `git diff` as a
  flag. `lib/git.mjs:isValidGitRef` enforces `^[a-zA-Z0-9_][a-zA-Z0-9_./@^~-]*$`
  with length limit; the diff command also uses `--` to separate options
  from refs.
- **Unbounded JSON state files**: `readJobMeta`/`readConfig` now go through
  `readBoundedJson` which `stat`s the file and refuses anything over
  `MAX_STATE_FILE_BYTES` (256 KiB).
- **Diff OOM**: `captureDiff` truncates at `MAX_DIFF_BYTES` (4 MiB) with a
  visible truncation marker. A repo full of generated assets no longer
  crashes the Stop hook.
- **`pruneJobs` race**: it could delete `running` jobs and follow attacker-
  controlled `stdout_path`/`stderr_path` outside `jobsDir/`. Now skips
  running jobs and only unlinks log files that resolve inside `jobsDir`.
- **XML escape too narrow**: `neutralizeXmlClosers` only handled `</`,
  letting malicious focus text smuggle whole `<task>...</task>` blocks
  with the closer escaped. Replaced with `escapeXmlInTrustedBlock`, which
  escapes `&`, `<`, and `>` (full XML escape) on user-controlled values
  only — trusted scaffolding is unaffected.

### Known and intentional

- **ANSI escape sequences in Gemini output**: a prompt-injected diff could
  in principle make Gemini emit OSC sequences (window-title spoofing,
  clipboard writes). Stripping all CSI/OSC would break legitimate colored
  output. Mitigation deferred — caller's terminal is presumed trusted.
- **Stop-gate fail-open**: every operational error (auth, timeout, parse
  failure) currently allows. This is a deliberate soft-gate posture.
  A future flag (`GEMINI_REVIEW_GATE_STRICT=1`) could flip it.

## 0.3.2 — Fix over-aggressive XML escape

- **Prompt-template escape moved to the boundary**: Codex's third-pass review caught that `renderTemplate` was escaping `</...>` in *every* substitution value, including pre-built trusted XML scaffolding like `CLAUDE_RESPONSE_BLOCK`. That malformed the prompt's own closing tags. Fix: `renderTemplate` is back to literal substitution; `neutralizeXmlClosers` is now called only on user-controlled inputs (`USER_FOCUS`, `TARGET_LABEL`, `claudeResponse`) at the point of entry, *before* they're wrapped by the trusted scaffolding. Verified: trusted `</claude_response>`/`</repository_context>` remain intact, user-supplied closers become `&lt;/...>`.

## 0.3.1 — Post-review hardening

Codex's second-pass review caught seven concrete issues. All fixed:

- **Manifest version** corrected from `0.2.0` to `0.3.0` (now `0.3.1` after this pass).
- **`cmdCancel` guard**: cancelling a completed/failed job by ID now reports the current status and exits without overwriting the job to `cancelled`.
- **Stop-hook protocol**: switched to Claude Code's documented Stop-hook block format `{decision: "block", reason: "..."}` (was `{continue: false, stopReason: ...}`). Allow path now silent (default) or `{systemMessage: ...}` when a reason should be surfaced.
- **Hook stdin reader**: synchronous `fs.readFileSync(0, "utf8")` instead of an async-with-timeout reader. Eliminates partial-input hazards.
- **Hook cwd resolution**: `stop-review-gate-hook.mjs` reads `cwd` from the hook input JSON and passes it to `readConfig` and the gemini child, instead of relying on `process.cwd()`.
- **Atomic config + job writes**: `lib/state.mjs` now writes `config.json` and per-job metadata via write-temp-then-rename so concurrent toggles or cancellations can never produce torn files.
- **Prompt-template injection**: `lib/prompts.mjs` `renderTemplate` now neutralizes `</...>` sequences in user-controlled values before substitution. A user focus or transcript fragment containing `</repository_context>` (etc.) can no longer break out of its intended XML block.
- **Review job tracking**: `cmdReview` now writes job metadata at start and tees stdout to a log file, matching `commands/review.md`'s background-flow promise that `/gemini:status` will surface the run.
- **Shallow JSON-schema validation**: `review --json` now performs a top-level required-fields + verdict-enum check on the unwrapped JSON. Mismatches print a `[gemini-plugin] schema mismatch` warning to stderr while still emitting the raw output, so the caller can decide what to do.
- **Skill guidance** (`gemini-result-handling`) updated to honestly describe the validation level (top-level shape, not full schema).

## 0.3.0 — Architectural pass to match codex-plugin-cc

- **Modular `scripts/lib/`**: companion.mjs split into focused modules:
  `args.mjs`, `state.mjs`, `process.mjs`, `git.mjs`, `gemini.mjs`,
  `prompts.mjs`, `render.mjs`. companion.mjs is now a slim dispatcher.
- **Stop-time review gate**: `Stop` hook (`hooks/hooks.json`) +
  `scripts/stop-review-gate-hook.mjs`. When enabled, asks Gemini to do an
  adversarial review of the last turn's diff and may emit
  `{continue: false, stopReason}` to block premature stops. Failure modes
  (no auth, timeout, parse error) all fail-open.
- **Session lifecycle**: `SessionStart`/`SessionEnd` hooks +
  `scripts/session-lifecycle-hook.mjs`. Reaps orphan jobs from prior
  sessions, prunes the jobs directory, never blocks the user.
- **Per-workspace config**: `state.mjs` now stores `reviewGateEnabled` in a
  workspace-scoped `config.json` (parallel to `jobs/`).
  `setup --enable-review-gate` / `--disable-review-gate` toggles it.
- **Externalized prompts**: `prompts/review.md`, `prompts/adversarial-review.md`,
  `prompts/stop-review-gate.md`. Loaded via `lib/prompts.mjs` with
  `{{TARGET_LABEL}}`, `{{USER_FOCUS}}` substitution.
- **JSON review schema**: `schemas/review-output.schema.json`. `review --json`
  asks Gemini for schema-validated JSON, then strips Gemini's wrapper
  (`{session_id, response, stats}`) and any markdown fences before emitting
  clean JSON to stdout.
- **Skills**: `skills/gemini-cli-runtime/`, `skills/gemini-prompting/`,
  `skills/gemini-result-handling/`. The rescue agent now declares
  `skills: [gemini-cli-runtime, gemini-prompting]` for prompt-shaping
  guidance without inviting independent investigation.
- **Process-tree termination**: extracted to `lib/process.mjs`.
  `terminateProcessTree` SIGTERMs the process group (negative PID) with
  fallback to PID-only kill, then escalates to SIGKILL after a 2s grace.

## 0.2.0

- Add Node companion script (`scripts/companion.mjs`) with subcommands: `setup`, `ask`, `review`, `adversarial-review`, `task`, `status`, `result`, `cancel`.
- Add slash commands: `/gemini:adversarial-review`, `/gemini:rescue`, `/gemini:status`, `/gemini:result`, `/gemini:cancel`.
- Add `gemini-rescue` subagent for delegating tasks.
- All commands now invoke the companion via `${CLAUDE_PLUGIN_ROOT}` instead of inlining `gemini` shell calls.
- Background-job tracking under `${CLAUDE_PLUGIN_DATA}/state/<workspace>/jobs/`.
- Auth-failure classification with actionable hints from `setup`.

### Bug fixes after Codex review pass
- `splitRawArgumentString`: trailing backslashes are no longer dropped; empty quoted strings are preserved as tokens.
- `cmdResult`: refresh job status before filtering out running jobs, so a just-ended job is recoverable.
- Cancel/close race: the close handler re-reads metadata and preserves a `cancelled` status set by `killJob`, instead of overwriting it with `completed`/`failed`.
- `killJob`: child task is now spawned `detached: true` so its process group can be killed (`kill -pid`); falls back to PID-only kill if the group call fails.
- Review auth-error classification now scans both stdout and stderr (Gemini sometimes prints auth errors to stdout).

## 0.1.0

- Initial minimal plugin: `/gemini:setup`, `/gemini:ask`, `/gemini:review` invoking `gemini` CLI inline.
