// The Stop-review-gate hook parses Gemini's JSON verdict. The parser is the
// last line of defense against prompt-injection (a malicious diff cannot
// trick Gemini into emitting a free-form "ALLOW" — it must produce a
// strictly-shaped JSON). These tests pin the parser's contract by importing
// the production implementation directly, so a regression in lib/verdict.mjs
// fails the suite.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parseVerdict, extractJsonObject, extractFirstJsonObject } from "../plugins/gemini/scripts/lib/verdict.mjs";

const verdictModuleUrl = new URL("../plugins/gemini/scripts/lib/verdict.mjs", import.meta.url).href;

test("parseVerdict: clean allow", () => {
  const r = parseVerdict('{"decision":"allow","reason":"all green"}');
  assert.deepEqual(r, { decision: "allow", reason: "all green" });
});

test("parseVerdict: clean block", () => {
  const r = parseVerdict('{"decision":"block","reason":"missing tests"}');
  assert.deepEqual(r, { decision: "block", reason: "missing tests" });
});

test("parseVerdict: handles ```json fenced wrapping", () => {
  const r = parseVerdict('```json\n{"decision":"allow","reason":"ok"}\n```');
  assert.equal(r.decision, "allow");
});

test("parseVerdict: rejects free-form ALLOW (prompt-injection guard)", () => {
  // The whole point of the JSON contract: a malicious diff cannot bypass the
  // gate by tricking Gemini into emitting a literal word.
  assert.equal(parseVerdict("ALLOW"), null);
  assert.equal(parseVerdict("BLOCK because"), null);
});

test("parseVerdict: rejects unknown decision values", () => {
  assert.equal(parseVerdict('{"decision":"yolo","reason":"no"}'), null);
  assert.equal(parseVerdict('{"decision":true}'), null);
});

test("parseVerdict: handles braces inside reason string (string-aware balance)", () => {
  // Without string-aware balanced-brace tracking, the inner } would be
  // treated as the end of the JSON object and parsing would fail.
  const r = parseVerdict('{"decision":"block","reason":"got } unexpected token"}');
  assert.equal(r.decision, "block");
  assert.equal(r.reason, "got } unexpected token");
});

test("parseVerdict: rejects missing reason field gracefully (reason becomes empty)", () => {
  const r = parseVerdict('{"decision":"allow"}');
  assert.equal(r.decision, "allow");
  assert.equal(r.reason, "");
});

test("parseVerdict: rejects malformed JSON", () => {
  assert.equal(parseVerdict('{"decision":"allow",reason:"missing-quote"}'), null);
  assert.equal(parseVerdict("not json at all"), null);
  assert.equal(parseVerdict(""), null);
  assert.equal(parseVerdict(null), null);
});

test("parseVerdict: extracts first JSON object from leading prose", () => {
  // Gemini sometimes prefixes its verdict with a sentence even when asked not to.
  const r = parseVerdict('Here is my verdict: {"decision":"allow","reason":"clean"}');
  assert.equal(r.decision, "allow");
});

// extractJsonObject is the schema-agnostic core that parseVerdict
// (stop-gate) and companion.mjs (/gemini:review --json) both share since
// v0.6.0. The tests below pin its tolerance contract against the failure
// modes agy's free-form stdout exposes. extractFirstJsonObject is kept
// as a back-compat alias (renamed in round-3 because the old name lied
// after the "last wins" semantics fix).

test("extractJsonObject: bare object", () => {
  const r = extractJsonObject('{"a":1,"b":2}');
  assert.deepEqual(r, { a: 1, b: 2 });
});

test("extractJsonObject: fenced object with leading prose AND trailing commentary", () => {
  // The realistic agy --json failure case the aggregate-review flagged:
  // model emits 'Sure! Here\'s the JSON:\n```json\n{...}\n```\nLet me know if you need more.'
  // Pre-fix code anchored the fence regex to ^...$ and rejected this.
  const raw = "Sure! Here is the JSON:\n```json\n{\"verdict\":\"approve\",\"summary\":\"clean\"}\n```\nLet me know if you need anything else.";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { verdict: "approve", summary: "clean" });
});

test("extractJsonObject: object with leading prose and no fence", () => {
  const r = extractJsonObject('Here you go: {"x":42} — hope that helps!');
  assert.deepEqual(r, { x: 42 });
});

test("extractJsonObject: nested object with braces inside string values", () => {
  // findBalancedJsonEnd must be string-aware so a `}` inside "...}" doesn't
  // close the outer object prematurely.
  const r = extractJsonObject('{"reason":"hit a } unexpected","ok":true}');
  assert.deepEqual(r, { reason: "hit a } unexpected", ok: true });
});

test("extractJsonObject: returns null when no JSON object present", () => {
  assert.equal(extractJsonObject("just words, no braces here"), null);
  assert.equal(extractJsonObject(""), null);
  assert.equal(extractJsonObject(null), null);
  assert.equal(extractJsonObject(undefined), null);
});

test("extractJsonObject: returns null when braces are unbalanced", () => {
  assert.equal(extractJsonObject("{not really json"), null);
  assert.equal(extractJsonObject("{\"a\":1,"), null);
});

test("extractJsonObject: takes the LAST balanced object (final answer wins over thinking snippet)", () => {
  // Round-3 semantics flip (was: first wins). Models commonly emit an
  // intermediate "thinking" JSON snippet before their final answer; the
  // last balanced object is far more likely to be the answer. Reviewers
  // (Grok round-2) called out the first-wins behavior as a real bug.
  const r = extractJsonObject('{"first":1} and later {"second":2}');
  assert.deepEqual(r, { second: 2 });
});

test("extractJsonObject: ```json fence wins over earlier non-JSON fence with braces inside", () => {
  // Round-2 reviewer scenario: model emits a ```diff or ```js fence
  // first (whose content contains braces but isn't JSON), then a
  // ```json fence with the real verdict. Pre-round-3 extractor grabbed
  // the first fence content and either parsed garbage or returned null.
  // New strategy: ```json fences always win, even if they appear later.
  const raw = "Here is what changed:\n```diff\n- const x = { a: 1 };\n+ const x = { a: 2 };\n```\nVerdict:\n```json\n{\"verdict\":\"approve\",\"summary\":\"trivial change\"}\n```";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { verdict: "approve", summary: "trivial change" });
});

test("extractJsonObject: ```json fence wins over earlier inline non-JSON object literal", () => {
  // Even when a JS-style object literal appears before the json fence,
  // the strategy-1 path picks up the explicit json fence first.
  const raw = "Example: { a: 1 } (this is JS, not JSON).\n```json\n{\"decision\":\"block\",\"reason\":\"missing tests\"}\n```";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { decision: "block", reason: "missing tests" });
});

test("extractJsonObject: last ```json fence wins when multiple json fences present", () => {
  // Models sometimes emit a draft JSON first ("here's my initial take")
  // then a revised one. The LAST one is the final answer.
  const raw = "Initial thoughts:\n```json\n{\"draft\":true,\"decision\":\"allow\"}\n```\nOn reflection:\n```json\n{\"draft\":false,\"decision\":\"block\",\"reason\":\"missed a case\"}\n```";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { draft: false, decision: "block", reason: "missed a case" });
});

test("extractJsonObject: malformed ```json fence falls back to scan-all (still finds inline object)", () => {
  // If the explicit ```json fence contains invalid JSON, the extractor
  // should still try the scan-all strategy and find a valid inline object.
  const raw = "Bad fence:\n```json\nnot valid json at all\n```\nbut also: {\"good\":true}";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { good: true });
});

test("extractJsonObject: extractFirstJsonObject alias still exported (back-compat)", () => {
  // Renamed in round-3 because the old "first" wording lied after the
  // semantics flipped to "last wins". Old import sites should not break.
  assert.equal(typeof extractFirstJsonObject, "function");
  assert.deepEqual(extractFirstJsonObject('{"alias":"works"}'), { alias: "works" });
});

test("extractJsonObject: stray unmatched { does not abort scan (round-4 regression)", () => {
  // Round-3 reviewer (Codex P2) flagged that the strategy-2 scan used
  // `if (end < 0) break` — a stray unmatched `{` from a truncated code
  // snippet earlier in the stream would stop the entire scan, even when
  // a valid JSON object appeared later. Fix: advance past the unmatched
  // `{` and keep scanning. This test pins the contract.
  const raw = "Earlier truncated snippet: { name: \"oops\", unclosed... and later a real verdict: {\"decision\":\"block\",\"reason\":\"clean\"}";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { decision: "block", reason: "clean" });
});

test("extractJsonObject: top-level JSON wins over a ```json fence inside one of its string values (round-8 Codex P1)", () => {
  // Realistic case for /gemini:review --json: the model returns the
  // outer review JSON, and the `findings[0].suggestion` field contains
  // an example ```json fence as text. The round-7 extractor matched
  // the inner fence first and parsed the example, returning corrupted
  // output. Round-8 tries JSON.parse on the whole trimmed stdout
  // before falling through to the fence/scan strategies.
  const raw = '{"verdict":"approve","summary":"clean","findings":[{"suggestion":"Consider returning ```json {\\"key\\":\\"value\\"} ```"}],"next_steps":[]}';
  const r = extractJsonObject(raw);
  assert.equal(r.verdict, "approve");
  assert.equal(r.summary, "clean");
  assert.equal(r.findings[0].suggestion, "Consider returning ```json {\"key\":\"value\"} ```");
});

test("extractJsonObject: 300 matched balanced JSON blocks before verdict still finds it (round-8 Gemini Important)", () => {
  // Gemini round-7 #1: SCAN_MAX_ATTEMPTS=256 was counting matched
  // blocks too, prematurely aborting on legitimate outputs with many
  // matched blocks (e.g., a diff context that quotes many objects).
  // Round-8 only counts UNMATCHED braces — the actual O(n²) vector —
  // so 300+ matched blocks before the verdict is fine.
  const matched = '{"draft":true}'.repeat(300);  // 300 valid JSON objects in sequence
  const raw = matched + '{"decision":"block","reason":"final"}';
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { decision: "block", reason: "final" });
});

test("extractJsonObject: 300-byte preamble before verdict JSON still finds it (round-7 Grok+Gemini)", () => {
  // Round-6 broke this by making the parse-failure path advance by 1 byte
  // — 256 outer attempts covered only the first 256 bytes of input.
  // Anything past that was silently dropped. Round-7 restores the
  // skip-whole-block outer loop + inner recursive scan for nested JSON.
  const preamble = "lorem ipsum ".repeat(30);  // 360 bytes of plain prose, no `{`
  const raw = preamble + '{"decision":"block","reason":"found despite preamble"}';
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { decision: "block", reason: "found despite preamble" });
});

test("extractJsonObject: 1MB adversarial input remains bounded (round-7 DoS regression)", () => {
  // Combination of round-5 SCAN_MAX_ATTEMPTS DoS cap + round-7's skip-
  // whole-block restore. Constructs a 1MB input with mixed garbage,
  // pathological non-JSON braces, and a real verdict at the end.
  // The recursive depth limit (SCAN_MAX_DEPTH=8) and unmatched-brace attempt
  // cap together must keep this under sane CPU bounds.
  // Run the synchronous parser in an isolated process so the OS-enforced
  // deadline can terminate a true CPU hang. This avoids a flaky sub-second
  // wall-clock assertion while keeping a hard denial-of-service bound.
  const program = `
    import { extractJsonObject } from ${JSON.stringify(verdictModuleUrl)};
    const garbageBlock = "{ noisy: 'JS but not JSON, with strings { and braces }' }";
    const padding = garbageBlock.repeat(20_000);
    const raw = padding + '{"decision":"allow","reason":"final"}';
    console.log(JSON.stringify(extractJsonObject(raw)));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", program], {
    encoding: "utf8",
    timeout: 3_000,
  });

  assert.notEqual(child.error?.code, "ETIMEDOUT", "parser exceeded the 3s hard deadline");
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  assert.deepEqual(JSON.parse(child.stdout), { decision: "allow", reason: "final" });
});

test("extractJsonObject: finds nested JSON inside a non-JSON outer braced block (round-6 Gemini)", () => {
  // Gemini round-5: if a model emits a JS-like outer block whose braces
  // aren't valid JSON but whose interior contains valid JSON, the
  // round-5 scanner skipped past the WHOLE block (pos = end + 1) on
  // parse failure, missing the nested verdict. Round-6 advances by ONE
  // on parse failure so the scanner can dive in.
  const raw = "const result = { data: {\"decision\":\"allow\",\"reason\":\"nested ok\"} };";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { decision: "allow", reason: "nested ok" });
});

test("extractJsonObject: multiple objects INSIDE one winning ```json fence — LAST in fence wins (round-5 Grok)", () => {
  // Round-4 Grok finding: my code used _tryParseFirstBalanced on the
  // winning fence's content, so a single fence containing draft + final
  // returned the draft. Round-5 reuses the scan-last helper for both
  // fence content AND whole-text fallback. This test pins the new
  // semantics.
  const raw = "Here is my final verdict:\n```json\n{\"decision\":\"allow\",\"reason\":\"draft thought\"}\n{\"decision\":\"block\",\"reason\":\"final on reflection\"}\n```";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { decision: "block", reason: "final on reflection" });
});

test("extractJsonObject: adversarial { spam doesn't exceed SCAN_MAX_ATTEMPTS (round-5 Codex P2 DoS guard)", () => {
  // Round-4 Codex P2: my advance-by-one on stray { was O(n²) worst
  // case on adversarial input. SCAN_MAX_ATTEMPTS=256 in verdict.mjs
  // caps the attempts so /gemini:review --json or the stop hook can't
  // be made to hang on a 256KB/8MB payload of stray opens.
  // We construct an input with 300 stray { before a valid JSON to
  // verify (a) the cap kicks in (we DON'T find the JSON because it's
  // beyond the cap), (b) the function returns null promptly rather
  // than spinning. Time budget: <100ms even on slow CI.
  const stray = "{".repeat(300);
  const raw = stray + "{\"good\":true}";
  const start = Date.now();
  const r = extractJsonObject(raw);
  const elapsed = Date.now() - start;
  assert.equal(r, null, "expected null because the valid object is past SCAN_MAX_ATTEMPTS=256");
  assert.ok(elapsed < 500, `expected <500ms even adversarially, got ${elapsed}ms`);
});

test("extractJsonObject: 100 stray { before valid JSON still finds it (well under SCAN_MAX_ATTEMPTS)", () => {
  // Realistic case: a model emits some malformed text then a valid
  // verdict. Should still find the verdict.
  const raw = "{".repeat(100) + "{\"decision\":\"allow\",\"reason\":\"ok\"}";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { decision: "allow", reason: "ok" });
});

test("extractJsonObject: multiple consecutive stray { still finds JSON eventually", () => {
  // Stronger version of the above: multiple unbalanced { in sequence
  // (e.g., output from a tool that interleaves opens) must not halt
  // the scan. The valid JSON at the end must still be returned.
  const raw = "{ first stray\n{ second stray\n{\"good\":true}";
  const r = extractJsonObject(raw);
  assert.deepEqual(r, { good: true });
});

test("parseVerdict: case-insensitive decision values (v0.6.1)", () => {
  // v0.6.0 was strictly `"allow"` / `"block"`. A model that emitted any
  // other casing returned null. In STRICT mode that null routed through
  // emitInfraFailure → emitBlock, force-blocking a legitimate verdict.
  // Confirmed by Codex + Grok + Gemini (self-audit) for v0.6.1.
  assert.deepEqual(parseVerdict('{"decision":"ALLOW","reason":"ok"}'), { decision: "allow", reason: "ok" });
  assert.deepEqual(parseVerdict('{"decision":"Allow","reason":""}'), { decision: "allow", reason: "" });
  assert.deepEqual(parseVerdict('{"decision":"BLOCK","reason":"no"}'), { decision: "block", reason: "no" });
  assert.deepEqual(parseVerdict('{"decision":"Block","reason":"X"}'), { decision: "block", reason: "X" });
  // Tolerant of trailing whitespace too.
  assert.deepEqual(parseVerdict('{"decision":"  ALLOW  ","reason":"ok"}'), { decision: "allow", reason: "ok" });
});

test("parseVerdict: still rejects unknown decision values even with case normalization", () => {
  // Defense-in-depth: lowercasing doesn't turn "yolo" or "approve" into
  // valid decisions; only the canonical two are accepted.
  assert.equal(parseVerdict('{"decision":"YOLO","reason":"x"}'), null);
  assert.equal(parseVerdict('{"decision":"approve","reason":"x"}'), null);
});

test("parseVerdict: rejects non-string decision (defensive)", () => {
  // typeof guard prevents .toLowerCase() throwing on boolean/number.
  assert.equal(parseVerdict('{"decision":true,"reason":"x"}'), null);
  assert.equal(parseVerdict('{"decision":1,"reason":"x"}'), null);
  assert.equal(parseVerdict('{"decision":null,"reason":"x"}'), null);
});

test("parseVerdict: legitimate block verdict containing the word 'permission' is honored, not misclassified as auth failure", () => {
  // Round-2 reviewer (Codex high-severity) found that classifyAuthBlob's
  // `permission` regex was matching the word inside a legitimate block
  // verdict reason ("missing permission checks before write mode"),
  // causing the stop-gate to fail-open (treat the verdict as auth
  // failure and emitInfraFailure → allow). The stop-gate hook was
  // reordered in round-3 to parse the verdict FIRST so legitimate
  // verdicts always override the auth-blob heuristic. This unit test
  // pins the parser side of that: a "permission"-containing reason
  // parses successfully and remains a block verdict.
  const raw = '{"decision":"block","reason":"missing permission checks before write mode"}';
  const r = parseVerdict(raw);
  assert.deepEqual(r, { decision: "block", reason: "missing permission checks before write mode" });
});
