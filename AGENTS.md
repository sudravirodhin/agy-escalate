# AGENTS.md — agy-escalate

Zero-dependency Node.js ESM (`>= 22.0.0`) CLI, skill, and plugin for ephemeral inline (`agy -p --mode plan`) and sibling Web UI (`CreateConversation` / `UpdateConversation`) reasoning escalation without mutating `settings.json`.

---

## 1. Token-Efficiency & Reuse Rules (PRIORITY #1)

1. **Read `.cache/` FIRST**: Open `.cache/codebase_index.md` before scanning source files.
2. **Scope searches strictly**: Search inside `skills/`, `tools/`, `tests/`, and `.cache/`.
3. **Read targeted line ranges**: Use `sym:Line` pointers from `.cache/codebase_index.md` to inspect specific functions in `skills/escalate/scripts/escalate.mjs`.
4. **Reuse Before Creating**: Reuse existing path/config/HTTP helpers in `escalate.mjs` before introducing parallel config parsers or RPC clients.
5. **Batch parallel calls**: Group independent reads/edits in parallel; never repeat unchanged reads.
6. **Refresh cache after source edits**: Run `node tools/refresh_cache.mjs` (or `npm run cache:refresh`).

## 2. Cache Index

| Cache File | Purpose | Open When |
|---|---|---|
| `.cache/codebase_index.md` | Module map and symbol line pointers (`sym:Line`) | **Start of every code/audit task** |

## 3. Build, Verify & Constraints

- **Verify**: `node --test tests/*.test.mjs`
- **Hard Constraints**:
  - Zero external npm dependencies; pure Node.js ESM (`>= 22.0.0`) using built-ins only.
  - Never hardcode vendor/proprietary model IDs in public repo defaults — load user presets from `~/.config/agy-escalate/presets.json` (`AGY_ESCALATE_CONFIG` / `XDG_CONFIG_HOME`).
  - Bypass shell HTTP proxies (`agent: false` on `node:http`); never retry non-idempotent `CreateConversation`.
  - Never commit AI watermarks, private paths, or company-specific strings.
