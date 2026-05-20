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

// Extract the first balanced JSON object found in a raw string, tolerant
// of leading/trailing prose and optional ```json ... ``` fencing. Returns
// the parsed object or null if no parseable JSON object is found.
//
// Shared by parseVerdict (stop-gate) and the /gemini:review --json unwrap
// in companion.mjs. agy 1.0 has no `-o json` mode, so the model's JSON
// response is embedded in free-form stdout that may include preamble
// ("Sure, here's the JSON:"), code fences, and trailing commentary.
// A naive `JSON.parse(stdout.trim())` would fail on all of those shapes.
export function extractFirstJsonObject(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  // Non-anchored fence match — handles leading prose like "Here is the JSON:\n```json\n{...}\n```\nAnything else?".
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  const candidate = fenced ? fenced[1] : trimmed;
  const start = candidate.indexOf("{");
  if (start < 0) return null;
  const end = findBalancedJsonEnd(candidate, start);
  if (end < 0) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

// Extract the first JSON object from Gemini's output and validate it has
// our expected stop-gate shape. Returns null if the output is not
// parseable as our verdict format — caller treats that as fail-open
// "allow".
export function parseVerdict(raw) {
  const parsed = extractFirstJsonObject(raw);
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.decision !== "allow" && parsed.decision !== "block") return null;
  return {
    decision: parsed.decision,
    reason: typeof parsed.reason === "string" ? parsed.reason : ""
  };
}
