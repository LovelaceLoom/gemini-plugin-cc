// The Stop-review-gate hook parses Gemini's JSON verdict. The parser is the
// last line of defense against prompt-injection (a malicious diff cannot
// trick Gemini into emitting a free-form "ALLOW" — it must produce a
// strictly-shaped JSON). These tests pin the parser's contract by importing
// the production implementation directly, so a regression in lib/verdict.mjs
// fails the suite.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseVerdict, extractFirstJsonObject } from "../plugins/gemini/scripts/lib/verdict.mjs";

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

// extractFirstJsonObject is the schema-agnostic core that parseVerdict
// (stop-gate) and companion.mjs (/gemini:review --json) both share since
// v0.6.0. The tests below pin its tolerance contract against the failure
// modes agy's free-form stdout exposes.

test("extractFirstJsonObject: bare object", () => {
  const r = extractFirstJsonObject('{"a":1,"b":2}');
  assert.deepEqual(r, { a: 1, b: 2 });
});

test("extractFirstJsonObject: fenced object with leading prose AND trailing commentary", () => {
  // The realistic agy --json failure case the aggregate-review flagged:
  // model emits 'Sure! Here\'s the JSON:\n```json\n{...}\n```\nLet me know if you need more.'
  // Pre-fix code anchored the fence regex to ^...$ and rejected this.
  const raw = "Sure! Here is the JSON:\n```json\n{\"verdict\":\"approve\",\"summary\":\"clean\"}\n```\nLet me know if you need anything else.";
  const r = extractFirstJsonObject(raw);
  assert.deepEqual(r, { verdict: "approve", summary: "clean" });
});

test("extractFirstJsonObject: object with leading prose and no fence", () => {
  const r = extractFirstJsonObject('Here you go: {"x":42} — hope that helps!');
  assert.deepEqual(r, { x: 42 });
});

test("extractFirstJsonObject: nested object with braces inside string values", () => {
  // findBalancedJsonEnd must be string-aware so a `}` inside "...}" doesn't
  // close the outer object prematurely.
  const r = extractFirstJsonObject('{"reason":"hit a } unexpected","ok":true}');
  assert.deepEqual(r, { reason: "hit a } unexpected", ok: true });
});

test("extractFirstJsonObject: returns null when no JSON object present", () => {
  assert.equal(extractFirstJsonObject("just words, no braces here"), null);
  assert.equal(extractFirstJsonObject(""), null);
  assert.equal(extractFirstJsonObject(null), null);
  assert.equal(extractFirstJsonObject(undefined), null);
});

test("extractFirstJsonObject: returns null when braces are unbalanced", () => {
  assert.equal(extractFirstJsonObject("{not really json"), null);
  assert.equal(extractFirstJsonObject("{\"a\":1,"), null);
});

test("extractFirstJsonObject: takes the first object, ignoring subsequent ones", () => {
  // Documenting the current behavior. If the model emits multiple JSON
  // blocks, we deliberately pick the first — the review prompt explicitly
  // asks for a single object, so multiple objects almost always means
  // the model emitted an intermediate "thinking" snippet before the final
  // answer. Picking the first is wrong only if the model emits prose
  // first then JSON; that's why we strip the fence non-anchored above.
  const r = extractFirstJsonObject('{"first":1} and later {"second":2}');
  assert.deepEqual(r, { first: 1 });
});
