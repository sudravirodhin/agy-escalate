#!/usr/bin/env python3
"""Unit tests for the generalized agy-escalate CLI."""

import argparse
import contextlib
import http.server
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = REPO_ROOT / "skills" / "escalate" / "scripts"
SCRIPT_PATH = SCRIPTS_DIR / "escalate.py"

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import escalate  # noqa: E402


class EscalateTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self.tmp.name)
        self.config_path = self.tmp_dir / "presets.json"

    def tearDown(self):
        self.tmp.cleanup()

    def _run_cli(self, *args, env_overrides=None, stdin_text=None):
        env = os.environ.copy()
        env.pop("AGY_ESCALATE_CONFIG", None)
        if env_overrides:
            for k, v in env_overrides.items():
                if v is None:
                    env.pop(k, None)
                else:
                    env[k] = v
        return subprocess.run(
            [sys.executable, str(SCRIPT_PATH), *args],
            input=stdin_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
        )

    def test_init_config_lifecycle_and_presets_missing_vs_loaded(self):
        missing_res = self._run_cli("presets", "--config", str(self.config_path), "--json")
        self.assertEqual(missing_res.returncode, 0, missing_res.stderr)
        missing_data = json.loads(missing_res.stdout)
        self.assertFalse(missing_data["exists"])
        self.assertEqual(missing_data["presets"], {})

        init_res = self._run_cli("init-config", "--config", str(self.config_path))
        self.assertEqual(init_res.returncode, 0, init_res.stderr)
        self.assertTrue(self.config_path.exists())

        dup_res = self._run_cli("init-config", "--config", str(self.config_path))
        self.assertNotEqual(dup_res.returncode, 0)
        self.assertIn("--force", dup_res.stderr)

        force_res = self._run_cli("init-config", "--config", str(self.config_path), "--force")
        self.assertEqual(force_res.returncode, 0, force_res.stderr)

        loaded_res = self._run_cli("presets", "--config", str(self.config_path), "--json")
        self.assertEqual(loaded_res.returncode, 0, loaded_res.stderr)
        loaded_data = json.loads(loaded_res.stdout)
        self.assertTrue(loaded_data["exists"])
        self.assertTrue(loaded_data["default_preset_valid"])
        self.assertEqual(loaded_data["default_preset"], "deep")
        self.assertFalse(loaded_data["presets"]["deep"]["configured"])

    def test_config_precedence_env_and_xdg_fallback(self):
        env_cfg = self.tmp_dir / "from_env.json"
        env_cfg.write_text(
            json.dumps(
                {
                    "default_preset": "custom",
                    "presets": {
                        "custom": {"label": "From Env", "model_id": "env-model-id", "modes": ["inline"]}
                    },
                }
            ),
            encoding="utf-8",
        )
        res_env = self._run_cli(
            "presets",
            "--json",
            env_overrides={"AGY_ESCALATE_CONFIG": str(env_cfg)},
        )
        self.assertEqual(res_env.returncode, 0, res_env.stderr)
        data_env = json.loads(res_env.stdout)
        self.assertEqual(Path(data_env["config_path"]).resolve(), env_cfg.resolve())
        self.assertTrue(data_env["presets"]["custom"]["configured"])

        # Explicit --config wins over AGY_ESCALATE_CONFIG.
        other_cfg = self.tmp_dir / "explicit.json"
        res_explicit = self._run_cli(
            "presets",
            "--config",
            str(other_cfg),
            "--json",
            env_overrides={"AGY_ESCALATE_CONFIG": str(env_cfg)},
        )
        self.assertEqual(res_explicit.returncode, 0, res_explicit.stderr)
        data_exp = json.loads(res_explicit.stdout)
        self.assertFalse(data_exp["exists"])
        self.assertEqual(Path(data_exp["config_path"]).resolve(), other_cfg.resolve())

        # POSIX XDG_CONFIG_HOME fallback when neither --config nor AGY_ESCALATE_CONFIG is set.
        xdg_root = self.tmp_dir / "xdg_home"
        with mock.patch.object(escalate, "_IS_WINDOWS", False):
            with mock.patch.dict(
                escalate.os.environ,
                {"XDG_CONFIG_HOME": str(xdg_root), "AGY_ESCALATE_CONFIG": ""},
                clear=False,
            ):
                resolved = escalate.resolve_config_path("")
        self.assertEqual(resolved, (xdg_root / "agy-escalate" / "presets.json").resolve())

    def test_inline_direct_model_dry_run_and_placeholder_rejection(self):
        res = self._run_cli(
            "inline",
            "--model",
            "my-reasoning-model",
            "--label",
            "Reasoning Tier",
            "--prompt",
            "Review cache invalidation logic",
            "--dry-run",
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("Model  : my-reasoning-model", res.stdout)
        self.assertIn('"--mode", "plan", "--model", "my-reasoning-model", "--output-format", "json"', res.stdout)

        self._run_cli("init-config", "--config", str(self.config_path))
        bad_res = self._run_cli(
            "inline",
            "--config",
            str(self.config_path),
            "--preset",
            "deep",
            "--prompt",
            "Should fail",
            "--dry-run",
        )
        self.assertNotEqual(bad_res.returncode, 0)
        self.assertIn("agy models", bad_res.stderr)

    def test_inline_preset_with_ephemeral_settings_and_empty_modes(self):
        cfg = {
            "default_preset": "missing-default",
            "presets": {
                "multi-phase": {
                    "label": "Multi-Phase Deep Review",
                    "model_id": "custom-orchestrator-model",
                    "modes": ["inline"],
                    "settings": {"planner": {"effort": "high"}, "executor": {"effort": "medium"}},
                    "description": "Inline-only preset with ephemeral settings.",
                },
                "disabled": {
                    "label": "Disabled Preset",
                    "model_id": "some-model",
                    "modes": [],
                },
            },
        }
        self.config_path.write_text(json.dumps(cfg), encoding="utf-8")

        presets_res = self._run_cli("presets", "--config", str(self.config_path), "--json")
        self.assertEqual(presets_res.returncode, 0, presets_res.stderr)
        pdata = json.loads(presets_res.stdout)
        self.assertFalse(pdata["default_preset_valid"])
        self.assertEqual(pdata["presets"]["disabled"]["modes"], [])

        res = self._run_cli(
            "inline",
            "--config",
            str(self.config_path),
            "--preset",
            "multi-phase",
            "--prompt",
            "Audit migration script",
            "--dry-run",
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("Target : multi-phase (Multi-Phase Deep Review)", res.stdout)
        self.assertIn('"--settings"', res.stdout)
        self.assertIn("custom-orchestrator-model", res.stdout)

        thread_err = self._run_cli(
            "thread",
            "--config",
            str(self.config_path),
            "--preset",
            "multi-phase",
            "--prompt",
            "Should exit 2",
            "--dry-run",
        )
        self.assertEqual(thread_err.returncode, 2)
        self.assertIn("inline-only", thread_err.stderr)

    def test_prompt_sources_transcript_and_validation_errors(self):
        # Stdin prompt (`--prompt -`) + `--include-transcript`
        stdin_res = self._run_cli(
            "inline",
            "--model",
            "my-reasoning-model",
            "--prompt",
            "-",
            "--include-transcript",
            "--source-id",
            "conv-abc-123",
            "--dry-run",
            stdin_text="Inspect race condition from stdin\n",
            env_overrides={"ANTIGRAVITY_CONVERSATION_ID": "", "ANTIGRAVITY_APP_DATA_DIR": str(self.tmp_dir)},
        )
        self.assertEqual(stdin_res.returncode, 0, stdin_res.stderr)
        self.assertIn("transcript.jsonl", stdin_res.stdout)
        self.assertIn("Inspect race condition from stdin", stdin_res.stdout)

        # `--prompt-file`
        brief = self.tmp_dir / "brief.md"
        brief.write_text("Multi-line prompt from file\nLine 2\n", encoding="utf-8")
        file_res = self._run_cli(
            "inline",
            "--model",
            "my-reasoning-model",
            "--prompt-file",
            str(brief),
            "--dry-run",
        )
        self.assertEqual(file_res.returncode, 0, file_res.stderr)
        self.assertIn("Multi-line prompt from file", file_res.stdout)

        # Missing source-id with `--include-transcript` fails.
        no_src = self._run_cli(
            "inline",
            "--model",
            "my-reasoning-model",
            "--prompt",
            "Hello",
            "--include-transcript",
            "--dry-run",
            env_overrides={"ANTIGRAVITY_CONVERSATION_ID": ""},
        )
        self.assertNotEqual(no_src.returncode, 0)
        self.assertIn("ANTIGRAVITY_CONVERSATION_ID", no_src.stderr)

        # Invalid `--settings-json` fails cleanly.
        bad_json = self._run_cli(
            "inline",
            "--model",
            "my-reasoning-model",
            "--settings-json",
            "[1, 2, 3]",
            "--prompt",
            "Hello",
            "--dry-run",
        )
        self.assertNotEqual(bad_json.returncode, 0)
        self.assertIn("JSON object", bad_json.stderr)

        # Malformed presets.json fails cleanly.
        self.config_path.write_text("{not-json", encoding="utf-8")
        bad_cfg = self._run_cli("presets", "--config", str(self.config_path))
        self.assertNotEqual(bad_cfg.returncode, 0)
        self.assertIn("Invalid JSON", bad_cfg.stderr)

    def test_thread_direct_model_dry_run_read_only_and_execute(self):
        res_ro = self._run_cli(
            "thread",
            "--model",
            "my-reasoning-model",
            "--source-id",
            "conv-source-123",
            "--prompt",
            "Inspect auth session race",
            "--dry-run",
            env_overrides={"ANTIGRAVITY_CONVERSATION_ID": ""},
        )
        self.assertEqual(res_ro.returncode, 0, res_ro.stderr)
        json_start = res_ro.stdout.index("{")
        payload_ro = json.loads(res_ro.stdout[json_start:])
        self.assertEqual(payload_ro["model"], "my-reasoning-model")
        self.assertEqual(payload_ro["tags"], ["escalated", "my-reasoning-model"])
        prompt_text_ro = payload_ro["prompt"][0]["text"]
        self.assertIn("Read-Only Until Confirmed", prompt_text_ro)
        self.assertIn("conv-source-123", prompt_text_ro)

        res_exec = self._run_cli(
            "thread",
            "--model",
            "my-reasoning-model",
            "--execute",
            "--prompt",
            "Apply approved fix",
            "--dry-run",
        )
        self.assertEqual(res_exec.returncode, 0, res_exec.stderr)
        payload_exec = json.loads(res_exec.stdout[res_exec.stdout.index("{") :])
        self.assertIn("Proceed directly with executing this task", payload_exec["prompt"][0]["text"])

    def test_resolve_agy_binary_windows_localappdata_fallback(self):
        fake_localappdata = self.tmp_dir / "LocalAppData"
        fake_agy = fake_localappdata / "agy" / "bin" / "agy.exe"
        fake_agy.parent.mkdir(parents=True)
        fake_agy.write_text("stub", encoding="utf-8")

        with (
            mock.patch.object(escalate.shutil, "which", return_value=None),
            mock.patch.object(escalate, "_IS_WINDOWS", True),
            mock.patch.object(escalate.os, "access", return_value=True),
            mock.patch.dict(escalate.os.environ, {"LOCALAPPDATA": str(fake_localappdata)}, clear=False),
        ):
            resolved = escalate.resolve_agy_binary("")
        self.assertEqual(Path(resolved), fake_agy)

    def test_cmd_inline_mocked_subprocess_success_and_error_paths(self):
        base_args = argparse.Namespace(
            config="",
            model="test-model",
            preset="",
            label="Test Tier",
            settings_json=None,
            prompt="Check lock behavior",
            prompt_file=None,
            include_transcript=False,
            source_id="",
            project="",
            add_dir=[],
            cwd=str(self.tmp_dir),
            timeout=60,
            agy_bin="",
            json=False,
            dry_run=False,
        )

        # Success JSON summary
        ok_proc = subprocess.CompletedProcess(
            args=["agy"],
            returncode=0,
            stdout=json.dumps(
                {
                    "status": "SUCCESS",
                    "duration_seconds": 3.2,
                    "usage": {"total_tokens": 512},
                    "response": "Looks safe after adding lock.",
                }
            ),
            stderr="",
        )
        buf = io.StringIO()
        with (
            mock.patch.object(escalate, "resolve_agy_binary", return_value="agy"),
            mock.patch.object(escalate.subprocess, "run", return_value=ok_proc),
            contextlib.redirect_stdout(buf),
        ):
            escalate.cmd_inline(base_args)
        out = buf.getvalue()
        self.assertIn("Escalated Inline Result — Test Tier | duration=3.2s | tokens=512", out)
        self.assertIn("Looks safe after adding lock.", out)

        # Sandbox read-only error detection
        ro_proc = subprocess.CompletedProcess(
            args=["agy"],
            returncode=1,
            stdout="",
            stderr="open ~/.gemini/state.json: read-only file system",
        )
        with (
            mock.patch.object(escalate, "resolve_agy_binary", return_value="agy"),
            mock.patch.object(escalate.subprocess, "run", return_value=ro_proc),
        ):
            with self.assertRaises(RuntimeError) as ctx:
                escalate.cmd_inline(base_args)
        self.assertIn("BypassSandbox: true", str(ctx.exception))

        # Non-SUCCESS status
        fail_status_proc = subprocess.CompletedProcess(
            args=["agy"],
            returncode=0,
            stdout=json.dumps({"status": "ERROR", "error": "quota exceeded"}),
            stderr="",
        )
        with (
            mock.patch.object(escalate, "resolve_agy_binary", return_value="agy"),
            mock.patch.object(escalate.subprocess, "run", return_value=fail_status_proc),
        ):
            with self.assertRaises(RuntimeError) as ctx2:
                escalate.cmd_inline(base_args)
        self.assertIn("quota exceeded", str(ctx2.exception))

    def test_cmd_thread_with_mock_http_server_and_pin(self):
        calls = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                calls.append((self.path, self.headers.get("x-antigravity-csrf-token"), body))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                if self.path.endswith("/CreateConversation"):
                    self.wfile.write(json.dumps({"conversation": {"id": "conv-new-777"}}).encode("utf-8"))
                else:
                    self.wfile.write(json.dumps({"conversation": {"id": "conv-new-777"}}).encode("utf-8"))

            def log_message(self, format, *args):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            args = argparse.Namespace(
                config="",
                model="test-model",
                preset="",
                label="Frontier Tier",
                title="Mock Thread",
                project_id="proj-123",
                source_id="conv-orig-1",
                prompt="Investigate regression",
                prompt_file=None,
                execute=False,
                pin=True,
                timeout=10,
                dry_run=False,
            )
            buf = io.StringIO()
            with (
                mock.patch.dict(
                    escalate.os.environ,
                    {
                        "ANTIGRAVITY_LS_ADDRESS": f"127.0.0.1:{port}",
                        "ANTIGRAVITY_CSRF_TOKEN": "csrf-secret-xyz",
                    },
                    clear=False,
                ),
                contextlib.redirect_stdout(buf),
            ):
                escalate.cmd_thread(args)
            out = buf.getvalue()
            self.assertIn("Conversation ID : conv-new-777", out)
            self.assertIn("Pinned          : True", out)
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][0], "/product.v1.ConversationService/CreateConversation")
            self.assertEqual(calls[0][1], "csrf-secret-xyz")
            self.assertEqual(calls[0][2]["projectId"], "proj-123")
            self.assertEqual(calls[1][0], "/product.v1.ConversationService/UpdateConversation")
            self.assertEqual(calls[1][2], {"conversationId": "conv-new-777", "annotations": {"pinned": True}})
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
