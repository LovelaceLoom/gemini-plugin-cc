---
description: Check whether the local Antigravity CLI (`agy`) is ready and optionally toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate] [--json]'
allowed-tools: Bash(node:*), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/companion.mjs" setup --json "$ARGUMENTS"
```

If the result says `agy` is unavailable:
- Use `AskUserQuestion` exactly once to ask whether the user wants the install instructions surfaced now.
- The plugin does NOT auto-install agy. Google's installer is a curl-piped shell script from `antigravity.google/cli/` and downloads a Go binary; that is a deliberate user action, not something the plugin should ever run on the user's behalf.
- Use these two options:
  - `Show install instructions (Recommended)`
  - `Skip for now`
- If the user chooses install, surface the exact one-liner verbatim (do NOT execute it):

```
# macOS / Linux
curl -fsSL https://antigravity.google/cli/install.sh | bash

# Windows (PowerShell)
irm https://antigravity.google/cli/install.ps1 | iex
```

- Tell the user to re-run `/gemini:setup` after the install finishes.

If `agy` is installed but not authenticated, the JSON `nextSteps` will spell out the options. Present them verbatim. The two valid options are:

1. Run `!agy` once and complete the Google sign-in flow in the browser (agy stores credentials in the system keyring).
2. Set `GEMINI_API_KEY` (free key from https://aistudio.google.com/app/apikey) — either inline (`export GEMINI_API_KEY=...`) or in `~/.claude/settings.json` under `env`. agy honors this as a fallback for enterprise setups.

Output rules:
- Present the parsed setup output as a short status block to the user.
- If `actionsTaken` is non-empty (review gate was toggled), surface that.
- If `nextSteps` is non-empty, surface it.
- If `ready: true` and no actions/steps, just confirm success.
