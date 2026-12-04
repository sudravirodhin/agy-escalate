#!/usr/bin/env python3
"""Escalate effort on demand via ephemeral inline `agy -p` runs or sibling Web UI threads."""

import argparse
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys

DEFAULT_INLINE_TIMEOUT = 300
DEFAULT_HTTP_TIMEOUT = 60
DEFAULT_CONFIG_PATH = "~/.config/agy-escalate/presets.json"
_IS_WINDOWS = os.name == "nt"

STARTER_CONFIG = {
    "default_preset": "deep",
    "presets": {
        "deep": {
            "label": "High-Reasoning Model",
            "model_id": "<replace-with-model-id-from-agy-models>",
            "modes": ["inline", "thread"],
            "settings": None,
            "description": "Default deep reasoning preset for read-only plans and sibling threads.",
        },
        "frontier": {
            "label": "Frontier Reasoning Model",
            "model_id": "<replace-with-model-id-from-agy-models>",
            "modes": ["inline", "thread"],
            "settings": None,
            "description": "Highest-capability model for architecture reviews and stubborn root causes.",
        },
    },
}


class UsageExitError(Exception):
    """Raised when an invocation fails validation with a specific exit code."""

    def __init__(self, message, exit_code=2):
        super().__init__(message)
        self.exit_code = exit_code


def configure_stdio():
    """Ensure stdout and stderr handle UTF-8 cleanly across consoles."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except AttributeError:
            pass


def resolve_config_path(explicit_path=""):
    """Resolve presets config path: --config > AGY_ESCALATE_CONFIG > XDG_CONFIG_HOME (POSIX) > default."""
    raw = (explicit_path or "").strip() or os.environ.get("AGY_ESCALATE_CONFIG", "").strip()
    if not raw and not _IS_WINDOWS:
        xdg_home = os.environ.get("XDG_CONFIG_HOME", "").strip()
        if xdg_home:
            return (Path(xdg_home).expanduser() / "agy-escalate" / "presets.json").resolve()
    return Path(raw or DEFAULT_CONFIG_PATH).expanduser().resolve()


def load_config(config_path):
    """Load and validate presets JSON from disk, returning None if absent."""
    if not config_path.exists():
        return None
    try:
        raw_text = config_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RuntimeError(f"Could not read config file {config_path}: {exc}") from exc

    try:
        data = json.loads(raw_text)
    except ValueError as exc:
        raise RuntimeError(f"Invalid JSON in config file {config_path}: {exc}") from exc

    if not isinstance(data, dict):
        raise RuntimeError(f"Config file {config_path} must contain a JSON object.")

    presets = data.get("presets")
    if presets is None:
        presets = {}
    if not isinstance(presets, dict):
        raise RuntimeError(f"'presets' in {config_path} must be a JSON object.")

    return {
        "default_preset": str(data.get("default_preset") or "").strip(),
        "presets": presets,
    }


def is_placeholder_model_id(model_id):
    """Return True if model_id is empty or an unedited `<...>` template placeholder."""
    text = (model_id or "").strip()
    return not text or (text.startswith("<") and text.endswith(">"))


def validate_model_id(model_id, source_hint):
    """Reject empty or template placeholder model IDs with actionable guidance."""
    text = (model_id or "").strip()
    if is_placeholder_model_id(text):
        raise ValueError(
            f"Model ID in {source_hint} is not configured ({text or 'empty'}). "
            "Run `agy models` to inspect available model IDs, then update your presets config "
            "or pass `--model <model-id>` directly."
        )
    return text


def slugify_tag(value):
    """Normalize a preset name or model ID into a clean tag string."""
    slug = re.sub(r"[^a-z0-9._-]+", "-", (value or "").strip().lower()).strip("-")
    return slug or "custom"


def resolve_target(args, mode):
    """Resolve `(target_name, label, model_id, settings_obj)` from CLI args and optional presets config."""
    config_path = resolve_config_path(getattr(args, "config", ""))
    explicit_model = (getattr(args, "model", None) or "").strip()
    explicit_preset = (getattr(args, "preset", None) or "").strip()
    explicit_label = (getattr(args, "label", None) or "").strip()
    settings_json_raw = getattr(args, "settings_json", None)

    override_settings = None
    if settings_json_raw is not None:
        try:
            override_settings = json.loads(settings_json_raw)
        except ValueError as exc:
            raise ValueError(f"--settings-json must be valid JSON: {exc}") from exc
        if not isinstance(override_settings, dict):
            raise ValueError("--settings-json must decode to a JSON object.")

    if explicit_model:
        model_id = validate_model_id(explicit_model, "--model")
        label = explicit_label or model_id
        tag = slugify_tag(model_id)
        return tag, label, model_id, override_settings

    config = load_config(config_path)
    preset_name = explicit_preset
    if not preset_name:
        if config is None or not config["default_preset"]:
            raise ValueError(
                f"No --model or --preset specified and no default_preset found at {config_path}. "
                "Pass `--model <model-id>` (see `agy models`) or run `escalate.py init-config` first."
            )
        preset_name = config["default_preset"]

    if config is None:
        raise RuntimeError(
            f"Presets config not found at {config_path}. "
            "Run `escalate.py init-config` and populate model IDs from `agy models`, "
            "or pass `--model <model-id>` directly."
        )

    presets = config["presets"]
    if preset_name not in presets:
        available = ", ".join(sorted(presets.keys())) or "(none)"
        raise ValueError(
            f"Preset '{preset_name}' not found in {config_path}. Available presets: {available}"
        )

    spec = presets[preset_name]
    if not isinstance(spec, dict):
        raise RuntimeError(f"Preset '{preset_name}' in {config_path} must be a JSON object.")

    raw_modes = spec.get("modes")
    if raw_modes is None:
        modes = ["inline", "thread"]
    elif isinstance(raw_modes, list):
        modes = [str(m).strip() for m in raw_modes]
    else:
        raise RuntimeError(f"Preset '{preset_name}' field 'modes' in {config_path} must be a list.")

    preset_settings = spec.get("settings")
    if preset_settings is not None and not isinstance(preset_settings, dict):
        raise RuntimeError(f"Preset '{preset_name}' field 'settings' in {config_path} must be an object or null.")

    effective_settings = override_settings if override_settings is not None else preset_settings

    if mode == "thread" and ("thread" not in modes or effective_settings is not None):
        raise UsageExitError(
            f"Preset '{preset_name}' is inline-only because ConversationService/CreateConversation "
            "accepts a single model ID and cannot pass ephemeral `--settings` overrides.\n"
            f"Use `inline --preset {preset_name}` or pick a preset/model supporting `thread`.",
            exit_code=2,
        )

    if mode not in modes:
        raise UsageExitError(
            f"Preset '{preset_name}' does not support mode '{mode}' (allowed: {', '.join(modes) or 'none'}).",
            exit_code=2,
        )

    model_id = validate_model_id(str(spec.get("model_id") or ""), f"preset '{preset_name}' ({config_path})")
    label = explicit_label or str(spec.get("label") or "").strip() or model_id
    return slugify_tag(preset_name), label, model_id, effective_settings


def resolve_agy_binary(explicit_path):
    """Locate the agy CLI executable."""
    if explicit_path:
        expanded = os.path.abspath(os.path.expanduser(explicit_path))
        if os.path.isfile(expanded) and os.access(expanded, os.X_OK):
            return expanded
        raise RuntimeError(f"Specified agy binary is not executable: {expanded}")

    found = shutil.which("agy")
    if found:
        return found

    candidates = []
    if _IS_WINDOWS:
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            candidates.append(os.path.join(local_app_data, "agy", "bin", "agy.exe"))
        candidates.append(os.path.expanduser("~/.local/bin/agy.exe"))
    candidates.append(os.path.expanduser("~/.local/bin/agy"))

    for candidate in candidates:
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate

    checked = ", ".join(candidates)
    raise RuntimeError(f"Could not find 'agy' on PATH or at ({checked}). Pass --agy-bin explicitly.")


def read_prompt_arg(prompt_text, prompt_file):
    """Resolve prompt text from --prompt, stdin ('-'), or --prompt-file."""
    if prompt_file:
        path = os.path.abspath(os.path.expanduser(prompt_file))
        try:
            with open(path, encoding="utf-8") as handle:
                content = handle.read()
        except OSError as exc:
            raise RuntimeError(f"Could not read prompt file {path}: {exc}") from exc
    elif prompt_text == "-":
        content = sys.stdin.read()
    else:
        content = prompt_text or ""

    content = content.strip()
    if not content:
        raise ValueError("Escalation prompt cannot be empty.")
    return content


def get_transcript_path(conversation_id):
    """Build the transcript.jsonl path for a local conversation ID."""
    app_data_dir = os.environ.get("ANTIGRAVITY_APP_DATA_DIR", "").strip() or os.path.expanduser(
        "~/.gemini/antigravity-cli"
    )
    return os.path.join(
        os.path.abspath(os.path.expanduser(app_data_dir)),
        "brain",
        conversation_id,
        ".system_generated",
        "logs",
        "transcript.jsonl",
    )


def call_conversation_service(method, payload, timeout=DEFAULT_HTTP_TIMEOUT):
    """Send a proxy-bypassing Connect HTTP+JSON request to ConversationService."""
    addr = os.environ.get("ANTIGRAVITY_LS_ADDRESS", "").strip()
    token = os.environ.get("ANTIGRAVITY_CSRF_TOKEN", "").strip()
    if not addr or not token:
        raise RuntimeError(
            "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is not set in this shell. "
            "Run from inside an Antigravity agent shell (outside sandbox if localhost is blocked)."
        )

    if _IS_WINDOWS and addr.lower().startswith("localhost:"):
        addr = "127.0.0.1:" + addr.split(":", 1)[1]

    path = f"/product.v1.ConversationService/{method}"
    url = f"http://{addr}{path}"
    body_bytes = json.dumps(payload).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": token,
    }

    conn = http.client.HTTPConnection(addr, timeout=timeout)
    try:
        conn.request("POST", path, body=body_bytes, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status < 200 or resp.status >= 300:
            err_body = raw.decode("utf-8", errors="replace")
            raise RuntimeError(f"ConversationService/{method} returned HTTP {resp.status}: {err_body}")
        return json.loads(raw.decode("utf-8"))
    except (TimeoutError, socket.timeout) as exc:
        raise RuntimeError(
            f"ConversationService/{method} timed out after {timeout}s against {url}. "
            "Re-run with a larger --timeout value."
        ) from exc
    except (OSError, http.client.HTTPException) as exc:
        raise RuntimeError(
            f"Could not connect to {url}: {exc}. "
            "If running inside a restricted terminal sandbox, re-run outside the sandbox."
        ) from exc
    finally:
        conn.close()


def cmd_init_config(args):
    """Write a starter presets.json template without hardcoding provider model IDs."""
    config_path = resolve_config_path(args.config)
    if config_path.exists() and not args.force:
        raise RuntimeError(
            f"Config file already exists at {config_path}. Pass --force to overwrite."
        )

    config_path.parent.mkdir(parents=True, exist_ok=True)
    if not _IS_WINDOWS:
        try:
            os.chmod(config_path.parent, 0o700)
        except OSError:
            pass

    content = json.dumps(STARTER_CONFIG, indent=2) + "\n"
    config_path.write_text(content, encoding="utf-8")
    if not _IS_WINDOWS:
        try:
            os.chmod(config_path, 0o600)
        except OSError:
            pass

    print(f"Wrote starter presets template: {config_path}")
    print("Next steps:")
    print("  1. Run `agy models` to inspect available model IDs on your account.")
    print(f"  2. Replace the `<replace-with-model-id-from-agy-models>` placeholders in {config_path}.")
    print("  3. Run `escalate.py presets` to verify your configured presets.")


def cmd_presets(args):
    """Print configured presets or instructions when no config file exists yet."""
    config_path = resolve_config_path(args.config)
    config = load_config(config_path)

    if config is None:
        if args.json:
            print(
                json.dumps(
                    {
                        "config_path": str(config_path),
                        "exists": False,
                        "default_preset": "",
                        "presets": {},
                    },
                    indent=2,
                )
            )
            return
        print(f"No presets config found at {config_path}.")
        py_cmd = "python" if _IS_WINDOWS else "python3"
        print("You can either:")
        print(f"  1. Initialize a starter config: {py_cmd} scripts/escalate.py init-config")
        print("     (then populate model IDs from `agy models`), OR")
        print("  2. Pass `--model <model-id>` directly to `inline` or `thread` with zero config.")
        return

    default_name = config["default_preset"]
    presets = config["presets"]
    default_preset_valid = (not default_name) or (default_name in presets)

    def _norm_modes(spec_obj):
        raw_modes = spec_obj.get("modes")
        if raw_modes is None:
            return ["inline", "thread"]
        if isinstance(raw_modes, list):
            return [str(m).strip() for m in raw_modes if str(m).strip()]
        return [str(raw_modes).strip()]

    if args.json:
        payload = {
            "config_path": str(config_path),
            "exists": True,
            "default_preset": default_name,
            "default_preset_valid": default_preset_valid,
            "presets": {
                name: {
                    "label": str(spec.get("label") or name),
                    "model_id": str(spec.get("model_id") or ""),
                    "configured": not is_placeholder_model_id(str(spec.get("model_id") or "")),
                    "modes": _norm_modes(spec),
                    "uses_ephemeral_settings": spec.get("settings") is not None,
                    "description": str(spec.get("description") or ""),
                }
                for name, spec in presets.items()
                if isinstance(spec, dict)
            },
        }
        print(json.dumps(payload, indent=2))
        return

    print(f"Configured presets ({config_path}):\n")
    if not default_preset_valid:
        print(f"  Warning: default_preset '{default_name}' is not defined in `presets`.\n")
    if not presets:
        print("  (none configured — pass `--model <model-id>` directly or add entries to `presets`)")
        return

    for name, spec in presets.items():
        if not isinstance(spec, dict):
            continue
        modes_list = _norm_modes(spec)
        modes = ", ".join(modes_list) if modes_list else "(none)"
        default_tag = " (default)" if name == default_name else ""
        model_id = str(spec.get("model_id") or "")
        label = str(spec.get("label") or model_id or name)
        status = "needs model_id" if is_placeholder_model_id(model_id) else f"model_id={model_id}"
        print(f"  {name:18s}{default_tag} -> {label} [{status}; modes: {modes}]")
        if spec.get("description"):
            print(f"      {spec['description']}")


def build_inline_prompt(raw_prompt, include_transcript, source_id):
    """Optionally prepend a read-only transcript pointer to an inline prompt."""
    if not include_transcript:
        return raw_prompt

    conv_id = (source_id or "").strip()
    if not conv_id:
        raise ValueError(
            "--include-transcript requires ANTIGRAVITY_CONVERSATION_ID or an explicit --source-id."
        )
    transcript_path = get_transcript_path(conv_id)
    return (
        f"Context: if needed, inspect the parent conversation transcript read-only via `read_file` "
        f"(tail first for latest state, head for initial goal) at: {transcript_path}\n\n"
        f"{raw_prompt}"
    )


def cmd_inline(args):
    """Execute a read-only escalated turn via headless `agy -p` without touching settings.json."""
    if args.timeout <= 0:
        raise ValueError("--timeout must be a positive integer.")

    target_name, label, model_id, settings_obj = resolve_target(args, mode="inline")
    raw_prompt = read_prompt_arg(args.prompt, args.prompt_file)
    final_prompt = build_inline_prompt(raw_prompt, args.include_transcript, args.source_id)
    cwd = os.path.abspath(os.path.expanduser(args.cwd))
    if not os.path.isdir(cwd):
        raise ValueError(f"--cwd directory does not exist: {cwd}")

    agy_bin = "agy" if (args.dry_run and not args.agy_bin) else resolve_agy_binary(args.agy_bin)

    cmd = [
        agy_bin,
        "--mode",
        "plan",
        "--model",
        model_id,
        "--output-format",
        "json",
        "--print-timeout",
        f"{args.timeout}s",
    ]
    if settings_obj is not None:
        cmd.extend(["--settings", json.dumps(settings_obj, separators=(",", ":"))])

    project_id = (args.project or "").strip()
    if project_id:
        cmd.extend(["--project", project_id])

    for extra_dir in args.add_dir:
        expanded_dir = os.path.abspath(os.path.expanduser(extra_dir))
        cmd.extend(["--add-dir", expanded_dir])

    cmd.extend(["-p", final_prompt])

    if args.dry_run:
        preview = final_prompt if len(final_prompt) <= 400 else final_prompt[:400] + "\n...[truncated]"
        print("Dry run — inline read-only escalation:")
        print(f"  Target : {target_name} ({label})")
        print(f"  Model  : {model_id}")
        print(f"  Cwd    : {cwd}")
        print(f"  Cmd    : {json.dumps(cmd[:-1] + ['<PROMPT>'])}")
        print(f"  Prompt :\n{preview}")
        return

    try:
        proc = subprocess.run(
            cmd,
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=args.timeout + 30,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(
            f"Inline escalation timed out after {args.timeout + 30}s (model={label})."
        ) from exc

    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()

    if "read-only file system" in stderr.lower() or "read-only file system" in stdout.lower():
        raise RuntimeError(
            "agy could not write runtime files inside the terminal sandbox (read-only file system). "
            "Re-run ONLY this escalate.py command with BypassSandbox: true.\n"
            f"Details:\n{stderr or stdout}"
        )

    parsed = None
    if stdout:
        try:
            parsed = json.loads(stdout)
        except ValueError:
            parsed = None

    if proc.returncode != 0:
        detail = ""
        if isinstance(parsed, dict) and parsed.get("error"):
            detail = str(parsed.get("error"))
        elif stderr:
            detail = stderr
        elif stdout:
            detail = stdout
        raise RuntimeError(
            f"Inline escalation failed (exit {proc.returncode}, model={label}): {detail}"
        )

    if args.json:
        if parsed is not None:
            print(json.dumps(parsed, indent=2))
        else:
            print(stdout)
        return

    if isinstance(parsed, dict):
        status = parsed.get("status", "")
        if status and status != "SUCCESS":
            err_msg = parsed.get("error") or parsed.get("response") or stdout
            raise RuntimeError(
                f"Inline escalation returned status={status} (model={label}): {err_msg}"
            )
        duration = parsed.get("duration_seconds")
        usage = parsed.get("usage") or {}
        total_tokens = usage.get("total_tokens")
        meta_parts = [f"Escalated Inline Result — {label}"]
        if duration is not None:
            meta_parts.append(f"duration={duration}s")
        if total_tokens is not None:
            meta_parts.append(f"tokens={total_tokens}")
        print(" | ".join(meta_parts))
        print("-" * 60)
        print((parsed.get("response") or "").rstrip())
        return

    if stdout:
        print(f"Escalated Inline Result — {label}")
        print("-" * 60)
        print(stdout)
    elif stderr:
        raise RuntimeError(f"Inline escalation produced no stdout. stderr:\n{stderr}")


def derive_thread_title(explicit_title, target_name, raw_prompt):
    """Build a concise default Web UI title when --title is omitted."""
    if explicit_title and explicit_title.strip():
        return explicit_title.strip()
    single_line = " ".join(raw_prompt.split())
    snippet = single_line[:60].rstrip()
    if len(single_line) > 60:
        snippet += "..."
    return f"[Escalated: {target_name}] {snippet}"


def build_thread_handoff_prompt(raw_prompt, source_id, execute):
    """Build the initial prompt for an escalated sibling Web UI conversation."""
    sections = []
    conv_id = (source_id or "").strip()
    if conv_id:
        transcript_path = get_transcript_path(conv_id)
        sections.append(
            f"This conversation was escalated from [source conversation](conversation://{conv_id}) "
            f"(Conversation ID: `{conv_id}`).\n"
            f"If you need prior context beyond the brief below, inspect `{transcript_path}` read-only "
            "via `read_file` (check the tail for latest state and the head for the initial goal)."
        )

    sections.append(f"## Escalated Task & Brief\n\n{raw_prompt}")

    if execute:
        sections.append(
            "## Handoff Mode\n\n"
            "Proceed directly with executing this task while following all active workspace `AGENTS.md` "
            "and safety rules."
        )
    else:
        sections.append(
            "## Handoff Mode (Read-Only Until Confirmed)\n\n"
            "1. Inspect the source transcript/files and verify assumptions read-only.\n"
            "2. Reply with your analysis and concrete plan (or diffs/SQL proposals).\n"
            "3. Strictly do NOT run mutating commands, file edits, external posts, or deploys until I confirm."
        )

    return "\n\n".join(sections)


def cmd_thread(args):
    """Spawn a sibling interactive Web UI thread via ConversationService/CreateConversation."""
    if args.timeout <= 0:
        raise ValueError("--timeout must be a positive integer.")

    target_name, label, model_id, _ = resolve_target(args, mode="thread")
    raw_prompt = read_prompt_arg(args.prompt, args.prompt_file)
    title = derive_thread_title(args.title, target_name, raw_prompt)
    handoff_prompt = build_thread_handoff_prompt(raw_prompt, args.source_id, args.execute)

    payload = {
        "title": title,
        "model": model_id,
        "tags": ["escalated", target_name],
        "prompt": [{"text": handoff_prompt}],
    }
    project_id = (args.project_id or "").strip()
    if project_id:
        payload["projectId"] = project_id

    if args.dry_run:
        print("Dry run — ConversationService/CreateConversation payload:")
        print(f"  Target : {target_name} ({label})")
        print(f"  Pin    : {bool(args.pin)}")
        print(f"  Execute: {bool(args.execute)}")
        print(json.dumps(payload, indent=2))
        return

    resp = call_conversation_service("CreateConversation", payload, timeout=args.timeout)
    conv = resp.get("conversation", resp)
    new_id = conv.get("id", "")
    if not new_id:
        raise RuntimeError(f"CreateConversation did not return a conversation id: {resp}")

    if args.pin:
        call_conversation_service(
            "UpdateConversation",
            {"conversationId": new_id, "annotations": {"pinned": True}},
            timeout=args.timeout,
        )

    print("Escalated sibling thread created:")
    print(f"  Conversation ID : {new_id}")
    print(f"  Model           : {label}")
    print(f"  Project ID      : {project_id or '(default)'}")
    print(f"  Mode            : {'execute' if args.execute else 'read-only handoff until confirmed'}")
    print(f"  Pinned          : {bool(args.pin)}")
    print(f"  Link            : [{title}](conversation://{new_id})")


def add_prompt_args(parser):
    """Attach mutually exclusive --prompt and --prompt-file options."""
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument(
        "--prompt",
        help="Concise brief/task description (pass '-' to read from stdin)",
    )
    group.add_argument(
        "--prompt-file",
        help="Path to a text/Markdown file containing the prompt brief",
    )


def add_target_args(parser, include_settings=False):
    """Attach config, model/preset selection, and optional display label flags."""
    parser.add_argument(
        "--config",
        default="",
        help=f"Path to presets JSON (default: $AGY_ESCALATE_CONFIG or {DEFAULT_CONFIG_PATH})",
    )
    target_group = parser.add_mutually_exclusive_group()
    target_group.add_argument(
        "--model",
        default="",
        help="Explicit model ID from `agy models` (works without a presets config file)",
    )
    target_group.add_argument(
        "--preset",
        default="",
        help="Named preset from presets config (default: config `default_preset`)",
    )
    parser.add_argument(
        "--label",
        default="",
        help="Human-readable model label for summary headers",
    )
    if include_settings:
        parser.add_argument(
            "--settings-json",
            default=None,
            help="Optional ephemeral JSON object passed to `agy --settings`",
        )


def build_parser():
    """Construct CLI parser."""
    parser = argparse.ArgumentParser(
        description="Escalate effort on demand without mutating settings.json."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_init = sub.add_parser(
        "init-config",
        help=f"Write a starter presets template to {DEFAULT_CONFIG_PATH}",
    )
    p_init.add_argument(
        "--config",
        default="",
        help=f"Target config file path (default: $AGY_ESCALATE_CONFIG or {DEFAULT_CONFIG_PATH})",
    )
    p_init.add_argument(
        "--force",
        action="store_true",
        help="Overwrite an existing config file",
    )
    p_init.set_defaults(func=cmd_init_config)

    p_presets = sub.add_parser("presets", help="List configured escalation presets")
    p_presets.add_argument(
        "--config",
        default="",
        help=f"Presets config path (default: $AGY_ESCALATE_CONFIG or {DEFAULT_CONFIG_PATH})",
    )
    p_presets.add_argument("--json", action="store_true", help="Output presets as JSON")
    p_presets.set_defaults(func=cmd_presets)

    p_inline = sub.add_parser(
        "inline",
        help="Run a read-only high-effort turn via headless `agy -p --mode plan`",
    )
    add_target_args(p_inline, include_settings=True)
    add_prompt_args(p_inline)
    p_inline.add_argument(
        "--include-transcript",
        action="store_true",
        help="Include a read-only pointer to the current conversation's transcript.jsonl",
    )
    p_inline.add_argument(
        "--source-id",
        default=os.environ.get("ANTIGRAVITY_CONVERSATION_ID", ""),
        help="Conversation ID for --include-transcript (default: $ANTIGRAVITY_CONVERSATION_ID)",
    )
    p_inline.add_argument(
        "--project",
        default=os.environ.get("ANTIGRAVITY_PROJECT_ID", ""),
        help="Project ID or name for `agy -p` (default: $ANTIGRAVITY_PROJECT_ID)",
    )
    p_inline.add_argument(
        "--add-dir",
        action="append",
        default=[],
        help="Additional directory to pass to `agy --add-dir` (repeatable)",
    )
    p_inline.add_argument(
        "--cwd",
        default=os.getcwd(),
        help="Working directory for the `agy -p` subprocess (default: current directory)",
    )
    p_inline.add_argument(
        "--timeout",
        type=int,
        default=DEFAULT_INLINE_TIMEOUT,
        help=f"Print-mode timeout in seconds (default: {DEFAULT_INLINE_TIMEOUT})",
    )
    p_inline.add_argument(
        "--agy-bin",
        default="",
        help="Explicit path to the agy binary (default: auto-detect)",
    )
    p_inline.add_argument("--json", action="store_true", help="Emit raw JSON response from agy")
    p_inline.add_argument("--dry-run", action="store_true", help="Preview command without running agy")
    p_inline.set_defaults(func=cmd_inline)

    p_thread = sub.add_parser(
        "thread",
        help="Spawn a high-effort sibling Web UI thread via ConversationService",
    )
    add_target_args(p_thread, include_settings=False)
    add_prompt_args(p_thread)
    p_thread.add_argument("--title", default="", help="Custom title for the new Web UI thread")
    p_thread.add_argument(
        "--project-id",
        default=os.environ.get("ANTIGRAVITY_PROJECT_ID", ""),
        help="Target project UUID (default: $ANTIGRAVITY_PROJECT_ID)",
    )
    p_thread.add_argument(
        "--source-id",
        default=os.environ.get("ANTIGRAVITY_CONVERSATION_ID", ""),
        help="Source conversation ID for transcript handoff (default: $ANTIGRAVITY_CONVERSATION_ID)",
    )
    p_thread.add_argument(
        "--execute",
        action="store_true",
        help="Allow the new thread to proceed directly instead of pausing in read-only handoff",
    )
    p_thread.add_argument("--pin", action="store_true", help="Pin the spawned Web UI thread")
    p_thread.add_argument(
        "--timeout",
        type=int,
        default=DEFAULT_HTTP_TIMEOUT,
        help=f"HTTP timeout in seconds (default: {DEFAULT_HTTP_TIMEOUT})",
    )
    p_thread.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview CreateConversation JSON payload without calling the server",
    )
    p_thread.set_defaults(func=cmd_thread)

    return parser


def main():
    configure_stdio()
    parser = build_parser()
    args = parser.parse_args()
    try:
        args.func(args)
    except UsageExitError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(exc.exit_code)
    except (ValueError, RuntimeError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
