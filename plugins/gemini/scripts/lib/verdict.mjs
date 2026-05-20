// Stop-gate verdict parser. Extracted as a module so the unit tests can
// import the production implementation directly instead of maintaining a
// shadow copy that drifts silently from the hook script.

// Find the end-index of the first balanced JSON object starting at `start`,
// taking string boundaries into account. Without string-awareness, a `}`
// inside a `reason` value (e.g. "closes block}") causes a premature match
// and fail-open in the caller.
export function findBalancedJsonEnd(s, start) {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (escape) { escape = false; continue; }
    if (inString) {
      if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Scan `s` for every balanced { ... } position and return the LAST one
// that successfully JSON-parses, or null if none.
//
// Two budgets bound the worst case:
//   - SCAN_MAX_ATTEMPTS — top-level balanced-block tries. Each
//     iteration advances past the whole block (the round-7 invariant:
//     restoring round-5's `pos = end + 1` after a successful parse OR
//     failed parse, so 256 attempts cover ~256 blocks of any size).
//   - SCAN_MAX_DEPTH — recursive descent into a failed outer block
//     to find nested JSON (e.g. `const result = { data: {"x":1} }` —
//     outer braces aren't valid JSON, inner are). The recursion is
//     budget-limited per level by the same SCAN_MAX_ATTEMPTS and
//     bounded vertically by SCAN_MAX_DEPTH = 8. Combined cost is
//     SCAN_MAX_ATTEMPTS^SCAN_MAX_DEPTH worst-case parse attempts,
//     each on a strictly-smaller substring; the per-level
//     SCAN_MAX_ATTEMPTS cap dominates in practice.
//
// Round history:
//   - round-4: introduced `pos = start + 1` on stray `{` (no balanced
//     close). Correct, no DoS exposure.
//   - round-5: hard cap SCAN_MAX_ATTEMPTS = 256 against adversarial
//     `{` spam.
//   - round-6: changed `pos = end + 1` to `pos = start + 1` on parse
//     failure so the scanner could dive into JS-like wrappers
//     (`{ data: {"x":1} }`). That broke the SCAN_MAX_ATTEMPTS budget:
//     each failed attempt advanced 1 byte instead of ~block-size,
//     so 256 attempts covered at most 256 bytes — any JSON past that
//     was silently dropped. All 3 reviewers flagged in round-6.
//   - round-7: split the concerns. Outer loop restores
//     skip-whole-block (one attempt per balanced block, fast). On
//     parse failure we recurse INTO the block to find nested JSON.
//     Depth-limited so adversarial nesting can't spin forever.
const SCAN_MAX_ATTEMPTS = 256;
const SCAN_MAX_DEPTH = 8;

function _scanLastBalancedJson(s, depth = 0) {
  if (depth >= SCAN_MAX_DEPTH) return null;
  let result = null;
  let pos = 0;
  let unmatchedAttempts = 0;
  // SCAN_MAX_ATTEMPTS bounds the O(n²) vector that lives only in the
  // UNMATCHED-brace branch (each iteration scans-to-end for a `}` that
  // never comes, then advances by 1 byte). Matched blocks advance by
  // their full length so they're O(n) overall — counting them against
  // the cap would prematurely abort on legitimate outputs with many
  // matched blocks before the verdict. Gemini round-7 #1.
  while (pos < s.length && unmatchedAttempts < SCAN_MAX_ATTEMPTS) {
    const start = s.indexOf("{", pos);
    if (start < 0) break;
    const end = findBalancedJsonEnd(s, start);
    if (end < 0) {
      unmatchedAttempts++;
      pos = start + 1;
      continue;
    }
    try {
      result = JSON.parse(s.slice(start, end + 1));
    } catch {
      // Outer parse failed. The block's interior may still contain
      // valid JSON (Gemini round-5 finding: a JS-like outer wrapper
      // around a real verdict). Recurse into the interior (exclusive
      // of the outer braces). Depth-bounded so adversarial nesting
      // can't unbound the work. Per-level attempts cap is preserved.
      const inner = _scanLastBalancedJson(s.slice(start + 1, end), depth + 1);
      if (inner !== null) result = inner;
    }
    pos = end + 1;
  }
  return result;
}

// Extract a JSON object from a raw string emitted by the model, tolerant
// of leading/trailing prose, ```json ... ``` fences, AND interleaved
// non-JSON code fences (```diff, ```js, ```sh that happen to contain
// braces). When multiple balanced objects are present, the **last** one
// wins — that's almost always the model's final answer after intermediate
// "thinking aloud" snippets. When `prefer.lastJsonFence` is set (default),
// an explicit ```json fence takes priority over inline braces.
//
// Shared by parseVerdict (stop-gate) and the /gemini:review --json unwrap
// in companion.mjs. agy 1.0 has no `-o json` mode, so the model's JSON
// response is embedded in free-form stdout that may include preamble
// ("Sure, here's the JSON:"), code fences, and trailing commentary. A
// naive `JSON.parse(stdout.trim())` would fail on all of those shapes.
//
// Round-2 aggregate-review (Grok) flagged the prior implementation:
// non-anchored single-fence match grabbed the FIRST fence's content, so
// `prose + ```diff {...} ``` + ```json {real} ```` parsed garbage from
// the diff. Two-stage strategy below closes that hole.
export function extractJsonObject(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();

  // Strategy 0 (round-8): try parsing the whole trimmed string as JSON
  // directly. agy commonly returns just the JSON object with no prose
  // wrapper when the prompt is explicit. This must come BEFORE the fence
  // strategy because a top-level JSON whose string-valued fields contain
  // a markdown ```json snippet (e.g., a "reason" field that says
  // "consider returning ```json {...}```") would otherwise get its inner
  // fence matched first and parsed instead of the outer object — flagged
  // by Codex round-7 P1. Cheap O(n) JSON.parse; on failure we fall
  // through to the fence/scan strategies that handle prose-wrapped input.
  if (trimmed.startsWith("{")) {
    try { return JSON.parse(trimmed); } catch {}
  }

  // Strategy 1: explicit ```json fences. If multiple exist, the LAST one
  // wins — models that emit intermediate thinking JSON before their final
  // answer almost always put the final answer in the last fence.
  // Within the winning fence, we still run the last-balanced scan rather
  // than picking the first object: round-4 reviewer (Grok) flagged the
  // realistic case where a single fence contains a draft object followed
  // by the final verdict. The same "last wins" rule applies recursively.
  let lastJsonFenceContent = null;
  const jsonFenceRe = /```json\s*([\s\S]*?)\s*```/g;
  for (const m of trimmed.matchAll(jsonFenceRe)) {
    lastJsonFenceContent = m[1];
  }
  if (lastJsonFenceContent !== null) {
    const parsed = _scanLastBalancedJson(lastJsonFenceContent);
    if (parsed !== null) return parsed;
    // Fence existed but didn't parse — fall through to whole-text scan.
  }

  // Strategy 2: scan the entire trimmed text for every balanced { ... }
  // object and return the LAST one that JSON-parses. Catches inline JSON
  // without a fence, and naturally skips fenced non-JSON content (a
  // ```js snippet whose braces don't form valid JSON returns null from
  // JSON.parse and we move on).
  return _scanLastBalancedJson(trimmed);
}

// Back-compat alias. The function used to be named extractFirstJsonObject
// when the contract was "first balanced object wins"; v0.6.0 round-3
// flipped to last-wins (the prior behavior was a bug — a model that
// emitted a "thinking" JSON snippet before its real answer had the wrong
// object picked). Old name is kept exported so older importers don't
// break mid-migration; new callers should use extractJsonObject.
// @deprecated Removal scheduled for v0.7.0 — name lies about behavior.
export const extractFirstJsonObject = extractJsonObject;

// Extract the JSON object from Gemini's output and validate it has our
// expected stop-gate shape. Returns null if the output is not parseable
// as our verdict format. Caller treats null as fail-open "allow"
// (or fail-closed in STRICT mode).
export function parseVerdict(raw) {
  const parsed = extractJsonObject(raw);
  if (!parsed || typeof parsed !== "object") return null;
  // Case-insensitive comparison. v0.6.0 was strictly `"allow"` / `"block"`,
  // so a model emitting `"ALLOW"`, `"Block"`, or any other casing returned
  // null. In STRICT mode that null routed through emitInfraFailure →
  // emitBlock, force-blocking a legitimate verdict; in normal mode it
  // fail-opened. Confirmed by Codex + Grok + Gemini (self-audit) for
  // v0.6.1. trim() handles trailing whitespace from messy LLM output.
  if (typeof parsed.decision !== "string") return null;
  const decision = parsed.decision.trim().toLowerCase();
  if (decision !== "allow" && decision !== "block") return null;
  return {
    decision,
    reason: typeof parsed.reason === "string" ? parsed.reason : ""
  };
}
