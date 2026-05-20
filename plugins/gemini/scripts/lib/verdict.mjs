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
// that successfully JSON-parses, or null if none. Skips stray unmatched
// `{` (advances by one and continues, fixed in v0.6.0 round-4 after a
// `if (end < 0) break` aborted on the first stray brace).
//
// Hard caps iterations and bytes scanned to keep the worst-case O(n^2)
// on adversarial input (`{{{{...{good}`) from hanging /gemini:review
// or the stop hook past sane bounds. Flagged by Codex round-4. The
// 8 MB review cap / 256 KB hook buffer mean ~10k strays max in legit
// payloads; 256 attempts is well clear of that while bounding
// adversarial CPU under ~50ms even on slow hardware.
const SCAN_MAX_ATTEMPTS = 256;

function _scanLastBalancedJson(s) {
  let result = null;
  let pos = 0;
  let attempts = 0;
  while (pos < s.length && attempts < SCAN_MAX_ATTEMPTS) {
    const start = s.indexOf("{", pos);
    if (start < 0) break;
    attempts++;
    const end = findBalancedJsonEnd(s, start);
    if (end < 0) {
      pos = start + 1;
      continue;
    }
    try {
      result = JSON.parse(s.slice(start, end + 1));
      // Successful parse: advance past the whole block. The "last wins"
      // rule still applies on subsequent iterations.
      pos = end + 1;
    } catch {
      // Parse failed at this position. This can happen for two reasons:
      // (a) the outer braces are a JS object literal with unquoted keys
      //     (e.g. `{ a: 1 }`) and the REAL JSON is nested inside
      //     (e.g. `const result = { data: {"decision":"allow"} };`).
      // (b) the braces enclose a markdown snippet or other non-JSON text.
      // Advance by ONE position rather than past the whole block so the
      // scanner can dive into the outer braces and find any nested
      // JSON. Gemini round-5 finding: round-4's `pos = end + 1` skipped
      // legitimate nested verdicts.
      pos = start + 1;
    }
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
export const extractFirstJsonObject = extractJsonObject;

// Extract the JSON object from Gemini's output and validate it has our
// expected stop-gate shape. Returns null if the output is not parseable
// as our verdict format. Caller treats null as fail-open "allow"
// (or fail-closed in STRICT mode).
export function parseVerdict(raw) {
  const parsed = extractJsonObject(raw);
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.decision !== "allow" && parsed.decision !== "block") return null;
  return {
    decision: parsed.decision,
    reason: typeof parsed.reason === "string" ? parsed.reason : ""
  };
}
