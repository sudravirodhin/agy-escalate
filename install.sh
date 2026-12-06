#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
SKILL_SRC="${SCRIPT_DIR}/skills/escalate"

GEMINI_DIR="${AGY_GEMINI_DIR:-${HOME}/.gemini}"
TARGET_DIR=""
INSTALL_PLUGIN=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install the `escalate` skill or `agy-escalate` Antigravity plugin.

Options:
  --install-plugin    Install plugin bundle to ~/.gemini/config/plugins/agy-escalate
  --target-dir <dir>  Install skill under <dir>/escalate (e.g. .agents/skills or .claude/skills)
  --dry-run           Print planned actions without writing files
  -h, --help          Show this help message

Default (no target flag): installs global skill to ~/.gemini/config/skills/escalate.
EOF
}

while (($# > 0)); do
  case "$1" in
    --install-plugin)
      INSTALL_PLUGIN=1
      shift
      ;;
    --target-dir)
      if (($# < 2)) || [[ -z "$2" ]]; then
        echo "Error: --target-dir requires a non-empty path." >&2
        exit 2
      fi
      TARGET_DIR="$2"
      shift 2
      ;;
    --target-dir=*)
      TARGET_DIR="${1#*=}"
      if [[ -z "$TARGET_DIR" ]]; then
        echo "Error: --target-dir requires a non-empty path." >&2
        exit 2
      fi
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option '$1'." >&2
      usage >&2
      exit 2
      ;;
  esac
done

SKILL_DEST="${GEMINI_DIR}/config/skills/escalate"
if [[ -n "$TARGET_DIR" ]]; then
  SKILL_DEST="${TARGET_DIR%/}/escalate"
fi
PLUGIN_DEST="${GEMINI_DIR}/config/plugins/agy-escalate"

if (( DRY_RUN == 1 )); then
  echo "Dry run — no files modified:"
  if (( INSTALL_PLUGIN == 1 )); then
    echo "  Install plugin: ${SCRIPT_DIR} -> ${PLUGIN_DEST}"
  else
    echo "  Install skill:  ${SKILL_SRC} -> ${SKILL_DEST}"
  fi
  exit 0
fi

if (( INSTALL_PLUGIN == 1 )); then
  mkdir -p "${PLUGIN_DEST}/skills"
  cp "${SCRIPT_DIR}/plugin.json" "${SCRIPT_DIR}/README.md" "${SCRIPT_DIR}/LICENSE" "${PLUGIN_DEST}/"
  rm -rf "${PLUGIN_DEST}/assets" "${PLUGIN_DEST}/skills/escalate"
  cp -R "${SCRIPT_DIR}/assets" "${PLUGIN_DEST}/assets"
  cp -R "${SKILL_SRC}" "${PLUGIN_DEST}/skills/escalate"
  chmod 755 "${PLUGIN_DEST}/skills/escalate/scripts/"*.mjs
  echo "Installed plugin: ${PLUGIN_DEST}"
else
  mkdir -p "$(dirname "${SKILL_DEST}")"
  rm -rf "${SKILL_DEST}"
  cp -R "${SKILL_SRC}" "${SKILL_DEST}"
  chmod 755 "${SKILL_DEST}/scripts/"*.mjs
  echo "Installed skill: ${SKILL_DEST}"
fi

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "Tip: 'node' was not found on PATH. These scripts require Node.js >= 22."
else
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  if (( NODE_MAJOR < 22 )); then
    echo ""
    echo "Tip: Detected Node.js v${NODE_MAJOR}; Node.js >= 22 is recommended."
  fi
fi
