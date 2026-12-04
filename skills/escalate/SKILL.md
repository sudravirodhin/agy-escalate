---
name: escalate
description: >-
  Escalate reasoning effort on demand without mutating settings.json. Use
  whenever the user invokes /escalate or asks for a boosted second opinion,
  deep read-only plan/review in the current thread (inline), or a high-effort
  sibling Web UI conversation (thread).
---

# On-Demand Effort Escalation (`/escalate`)

Escalate a single turn or spin up a high-effort sibling thread via [escalate.py](./scripts/escalate.py) without modifying `~/.gemini/antigravity-cli/settings.json`.

## 1. When to Use Which Mode

| Mode | Backing Mechanism | Best For | Mutates Files / Tools? |
|---|---|---|---|
| `inline` *(default)* | Headless `agy -p --mode plan` with ephemeral `--model` / `--settings` | Deep read-only planning, second opinions, architecture/security reviews, SQL & rollback design returned directly inside the current conversation | **No** (strictly read-only `--mode plan`) |
| `thread` | `ConversationService/CreateConversation` in the active project | Interactive multi-file edits, deep debugging, or offloading heavy execution into a sibling Web UI tab while keeping the main thread free | **No by default** (read-only handoff until operator confirms; `--execute` opts in) |

Choose **`inline`** when you want deeper reasoning folded right back into this thread. Choose **`thread`** when the task will need back-and-forth approvals, file edits, or separate context.

## 2. Models & User-Defined Presets

`escalate.py` does not hardcode provider model IDs. Discover available model IDs on your workstation with `agy models`, then either:

1. **Pass `--model <model-id>` directly** (zero config required), or
2. **Initialize personal presets** at `~/.config/agy-escalate/presets.json` (override with `AGY_ESCALATE_CONFIG` or `--config`):

```bash
# Create starter template at ~/.config/agy-escalate/presets.json
# (Use `python` on Windows instead of `python3`; for plugin installs use
#  ~/.gemini/config/plugins/agy-escalate/skills/escalate/scripts/escalate.py)
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py init-config

# Populate model_id values from `agy models`, then verify configured presets
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py presets
```

Each preset entry supports:
- `label`: human-readable display name shown in summaries (always report human-readable names rather than raw internal IDs in user-facing responses)
- `model_id`: exact model ID from `agy models`
- `modes`: `["inline", "thread"]` (or `["inline"]` for presets that pass ephemeral `--settings`)
- `settings`: optional JSON object passed via `agy --settings` for `inline` mode only (`null` for standard single-model presets)
- `description`: brief purpose shown by `escalate.py presets`

## 3. Invocation Recipes

### Inline read-only escalation (`inline`)

```bash
# Zero-config direct model invocation
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py inline \
  --model "<model-id-from-agy-models>" \
  --label "Frontier Reasoning" \
  --prompt "Review the proposed auth session transition for race conditions and missing edge cases."

# Using your configured default_preset (or --preset <name>) with a transcript pointer
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py inline \
  --preset deep \
  --include-transcript \
  --prompt "Audit the full remediation plan against AGENTS.md and identify any blind spots."

# Ephemeral --settings override for multi-phase or custom configs (inline only)
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py inline \
  --model "<model-id-from-agy-models>" \
  --settings-json '{"reasoningEffort":"high"}' \
  --prompt "Map all callers of AuthSessionStore and outline a safe cache-invalidation refactor plan."

# Multi-line brief via file (recommended when passing file lists or constraints;
# on Windows pass a scratch file path such as $env:TEMP\escalate_brief.md)
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py inline \
  --preset frontier \
  --prompt-file ./scratch/escalate_brief.md

# Zero-quota dry-run preview
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py inline \
  --model example-reasoning-model \
  --include-transcript \
  --prompt "Smoke test" \
  --dry-run
```

Useful optional flags on `inline`:
- `--add-dir <path>` (repeatable) to mount sibling repositories alongside `--project`.
- `--timeout <seconds>` (default `300`) for longer deep-reasoning passes.
- `--json` to inspect raw structured output (usage, duration, status).

### Sibling Web UI thread escalation (`thread`)

```bash
# Default: read-only handoff in the current project using direct --model
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py thread \
  --model "<model-id-from-agy-models>" \
  --prompt "Root-cause the connection pool lock regression and propose a fix branch plan."

# Using a configured preset, pinned with a custom title
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py thread \
  --preset frontier \
  --title "[Deep Review] Database Migration Rollback Design" \
  --pin \
  --prompt-file ./scratch/escalate_brief.md

# Direct-execution handoff (only when the operator explicitly wants the new thread to start editing immediately)
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py thread \
  --preset deep \
  --execute \
  --prompt "Implement the approved fix on branch fix/123-slug and run the test suite."

# Zero-quota dry-run preview of the CreateConversation JSON payload
python3 ~/.gemini/config/skills/escalate/scripts/escalate.py thread \
  --model example-reasoning-model \
  --prompt "Smoke test" \
  --dry-run
```

## 4. Context Handoff Best Practices

Keep escalation prompts tight and high-signal:
1. **State the exact goal and question** (what decision, risk audit, or plan you need back).
2. **List concrete file paths, line ranges, or symbols** already discovered instead of making the escalated model re-discover the workspace from scratch.
3. **Carry critical guardrails forward** (e.g., workspace `AGENTS.md` multi-tenancy, SQL `WHERE` / rollback safety rules, formatting, or review gates).
4. **Use `--include-transcript`** (on `inline`) or let `thread` include the automatic `conversation://` + `transcript.jsonl` pointer rather than stuffing huge logs or full files into `--prompt`. For multi-paragraph briefs, write to a scratch file and pass `--prompt-file`.

## 5. Hard Guardrails

- **Never mutate `~/.gemini/antigravity-cli/settings.json`:** `/escalate` must remain strictly ephemeral per invocation or per spawned thread.
- **Keep `inline` strictly read-only:** `escalate.py inline` enforces `--mode plan` and never passes `--dangerously-skip-permissions`.
- **Sandbox execution rule:** Dry-runs (`--dry-run`), `init-config`, and `presets` run inside the sandbox. Live `inline` (`agy -p`) and live `thread` (`http://$ANTIGRAVITY_LS_ADDRESS/...`) calls require running outside a restricted terminal sandbox (`BypassSandbox: true`); elevate **only** that single `escalate.py` command and never chain it with other commands.
- **Read-only thread default:** Leave `--execute` off unless the user explicitly instructs the spawned thread to begin editing or running commands without pausing for review.
- **Quota discipline:** High-reasoning and frontier models burn significantly more quota than daily-driver models. Scope briefs tightly and avoid `--include-transcript` when a focused 10-line summary is enough.
- **Human-readable reporting:** In your final response to the user, report human-readable model labels rather than raw internal model IDs when a label is configured.
