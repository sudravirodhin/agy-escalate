# agy-escalate

Antigravity skill/plugin and zero-dependency Node.js ESM (`>= 22`) CLI for escalating reasoning effort on demand via ephemeral read-only `agy -p --mode plan` runs (`inline`) or sibling Web UI threads (`thread`) without mutating `~/.gemini/antigravity-cli/settings.json`.

## Modes

| Mode | Backing Mechanism | Best For | Mutates Files / Tools? |
|---|---|---|---|
| `inline` | Headless `agy -p --mode plan` with ephemeral `--model` / `--settings` | Deep read-only planning, second opinions, architecture/security audits folded directly into the current turn | **No** (strictly `--mode plan`) |
| `thread` | `ConversationService/CreateConversation` in the active project | Interactive multi-file edits, deep debugging, or heavy execution in a sibling Web UI tab | **No by default** (read-only handoff until operator confirms; `--execute` opts in) |

## Included Files

- **`skills/escalate/SKILL.md`** — Usage recipes, context handoff practices, and guardrails (`/escalate`)
- **`skills/escalate/scripts/escalate.mjs`** — Standalone Node.js ESM CLI (`init-config`, `presets`, `inline`, `thread`)
- **`tests/escalate.test.mjs`** — `node:test` suite covering config precedence, validation, binary discovery, dry runs, and mocked `inline` / `thread` execution

## Installation

### Option 1 — Antigravity Plugin

```bash
agy plugin install https://github.com/sudravirodhin/agy-escalate
```

> On older `agy` CLI versions that only accept a local directory or marketplace target, clone the repo and run `agy plugin install .` inside it (or use Option 2).

### Option 2 — Global Skill or Project Skill Directory

**Linux / macOS / WSL:**
```bash
git clone https://github.com/sudravirodhin/agy-escalate.git
cd agy-escalate
./install.sh                     # installs to ~/.gemini/config/skills/escalate
# Or install as a plugin bundle:
# ./install.sh --install-plugin
```

**Windows (PowerShell):**
```powershell
git clone https://github.com/sudravirodhin/agy-escalate.git
cd agy-escalate
.\install.ps1                    # installs to ~\.gemini\config\skills\escalate
# Or install as a plugin bundle:
# .\install.ps1 -InstallPlugin
```

Both installers also accept `--target-dir` / `-TargetDir` and `--dry-run` / `-DryRun`.

## Configuration & Usage

> All scripts use Node.js `>= 22.0.0` built-ins only and run identically across POSIX and Windows.

`escalate.mjs` **does not hardcode provider model IDs**. Discover available model IDs on your account with `agy models`, then either pass `--model <model-id>` directly or create a personal preset file at `~/.config/agy-escalate/presets.json` (overridable via `--config`, `AGY_ESCALATE_CONFIG`, or POSIX `XDG_CONFIG_HOME`):

```bash
# Discover model IDs on your workstation
agy models

# Optional: initialize ~/.config/agy-escalate/presets.json and fill in model_id values
node skills/escalate/scripts/escalate.mjs init-config
node skills/escalate/scripts/escalate.mjs presets

# Zero-config dry-run smoke checks
node skills/escalate/scripts/escalate.mjs inline \
  --model example-reasoning-model \
  --prompt "Review cache invalidation logic" \
  --dry-run

node skills/escalate/scripts/escalate.mjs thread \
  --model example-reasoning-model \
  --prompt "Root-cause connection pool lock regression" \
  --dry-run
```

## Running Tests

```bash
node --test tests/*.test.mjs
```

---

## Development Methodology & AI Disclosure

> **Disclosure — AI-Assisted Development:**  
> AI / LLMs were used in the development of this tool. I'm a developer by trade and worked on this with an LLM in my free time alongside testing and polish. Included here for transparency — the full skill definition, scripts, and tests are open to inspect.
