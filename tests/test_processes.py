#!/usr/bin/env python3
"""
Unit tests for the llama-server command line built by processes.build_cmd.

Focus: RoPE / YaRN parameter handling.

llama.cpp only applies the RoPE scaling parameters when a scaling method is
active. When a model's "RoPE Scaling Type" is "none", none of the other
rope/yarn parameters may be added to the model start command line.
"""

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent))

from webapp.processes import build_cmd


def _rope_flags(cmd: list[str]) -> set[str]:
    """Return the set of rope/yarn flags present in a command."""
    return {arg for arg in cmd if arg.startswith(("--rope", "--yarn"))}


class TestRopeScalingCommandLine(unittest.TestCase):
    """Test suite for RoPE/YaRN flag emission in build_cmd."""

    def setUp(self) -> None:
        """Ensure build_cmd runs in local mode for each test."""
        env_patch = patch.dict(os.environ, {})
        env_patch.start()
        self.addCleanup(env_patch.stop)
        os.environ.pop("REMOTE_MODE", None)

    def _meta(self, **overrides) -> dict:
        """Build a meta dict with defaults, overridden by the given kwargs."""
        meta = {
            "model_path": "models/test-model.gguf",
            "threads": 4,
            "threads_batch": 4,
            "timeout": 60,
            "rope_scaling_type": "none",
            "rope_freq_base": 10000.0,
            "rope_freq_scale": 1.0,
            "rope_scale": 1.0,
            "yarn_orig_ctx": 0,
            "yarn_ext_factor": -1.0,
            "yarn_attn_factor": 1.0,
            "yarn_beta_slow": 1.0,
            "yarn_beta_fast": 32.0,
        }
        meta.update(overrides)
        return meta

    def test_none_omits_all_rope_and_yarn_params(self) -> None:
        """No rope/yarn flag is emitted when the scaling type is none."""
        meta = self._meta(
            rope_scaling_type="none",
            rope_freq_base=10000000.0,
            rope_freq_scale=0.5,
            rope_scale=2.0,
            yarn_orig_ctx=32768,
            yarn_ext_factor=1.0,
            yarn_attn_factor=1.5,
            yarn_beta_slow=32.0,
            yarn_beta_fast=1.0,
        )
        cmd = build_cmd("test-model", 8080, meta)
        self.assertEqual(_rope_flags(cmd), set())
        self.assertNotIn("--rope-scaling", cmd)

    def test_none_omits_stale_yarn_params(self) -> None:
        """Leftover YaRN values from a previous config are not emitted."""
        meta = self._meta(
            rope_scaling_type="none",
            yarn_orig_ctx=32768,
            yarn_ext_factor=1.0,
            yarn_beta_slow=32.0,
            yarn_beta_fast=1.0,
        )
        cmd = build_cmd("test-model", 8080, meta)
        self.assertEqual(_rope_flags(cmd), set())

    def test_none_omits_rope_freq_params(self) -> None:
        """RoPE frequency parameters are omitted when scaling type is none."""
        meta = self._meta(
            rope_scaling_type="none",
            rope_freq_base=1000000.0,
            rope_freq_scale=0.25,
        )
        cmd = build_cmd("test-model", 8080, meta)
        self.assertEqual(_rope_flags(cmd), set())

    def test_missing_scaling_type_defaults_to_none(self) -> None:
        """A model without a scaling type is treated as none."""
        meta = self._meta(rope_scale=4.0, yarn_orig_ctx=32768)
        del meta["rope_scaling_type"]
        cmd = build_cmd("test-model", 8080, meta)
        self.assertEqual(_rope_flags(cmd), set())

    def test_scaling_type_is_case_and_whitespace_insensitive(self) -> None:
        """'NONE' / ' none ' are treated as none, 'YARN' as yarn."""
        for value in ("NONE", " none ", "None"):
            with self.subTest(value=value):
                cmd = build_cmd("test-model", 8080, self._meta(rope_scaling_type=value))
                self.assertEqual(_rope_flags(cmd), set())

        cmd = build_cmd("test-model", 8080, self._meta(rope_scaling_type="YARN"))
        self.assertEqual(cmd[cmd.index("--rope-scaling") + 1], "yarn")

    def test_yarn_adds_rope_and_yarn_params(self) -> None:
        """A yarn scaling type emits the rope and yarn parameters."""
        meta = self._meta(
            rope_scaling_type="yarn",
            rope_freq_base=1000000.0,
            rope_freq_scale=0.5,
            rope_scale=8.0,
            yarn_orig_ctx=32768,
            yarn_ext_factor=1.0,
            yarn_attn_factor=1.5,
            yarn_beta_slow=32.0,
            yarn_beta_fast=1.0,
        )
        cmd = build_cmd("test-model", 8080, meta)
        self.assertEqual(cmd[cmd.index("--rope-scaling") + 1], "yarn")
        self.assertEqual(
            _rope_flags(cmd),
            {
                "--rope-scaling",
                "--rope-freq-base",
                "--rope-freq-scale",
                "--rope-scale",
                "--yarn-orig-ctx",
                "--yarn-ext-factor",
                "--yarn-attn-factor",
                "--yarn-beta-slow",
                "--yarn-beta-fast",
            },
        )

    def test_linear_adds_rope_scaling_flag(self) -> None:
        """A linear scaling type emits the rope scaling flag and its params."""
        meta = self._meta(rope_scaling_type="linear", rope_scale=2.0)
        cmd = build_cmd("test-model", 8080, meta)
        self.assertEqual(cmd[cmd.index("--rope-scaling") + 1], "linear")
        self.assertEqual(_rope_flags(cmd), {"--rope-scaling", "--rope-scale"})


class TestContextSizeUnits(unittest.TestCase):
    """Context-related flags are passed to llama-server in tokens."""

    def setUp(self) -> None:
        """Ensure build_cmd runs in local mode for each test."""
        env_patch = patch.dict(os.environ, {})
        env_patch.start()
        self.addCleanup(env_patch.stop)
        os.environ.pop("REMOTE_MODE", None)

    def _meta(self, **overrides) -> dict:
        """Build a meta dict with defaults, overridden by the given kwargs."""
        meta = {
            "model_path": "models/test-model.gguf",
            "threads": 4,
            "threads_batch": 4,
            "timeout": 60,
            "rope_scaling_type": "none",
            "rope_freq_base": 10000.0,
            "rope_freq_scale": 1.0,
            "rope_scale": 1.0,
            "yarn_orig_ctx": 0,
            "yarn_ext_factor": -1.0,
            "yarn_attn_factor": 1.0,
            "yarn_beta_slow": 1.0,
            "yarn_beta_fast": 32.0,
        }
        meta.update(overrides)
        return meta

    def test_ctx_size_is_passed_in_tokens(self) -> None:
        """-c must be the persisted token count, not bytes."""
        meta = self._meta(ctx_size=131072)
        cmd = build_cmd("test-model", 8080, meta)
        self.assertEqual(cmd[cmd.index("-c") + 1], "131072")

    def test_ctx_size_is_not_scaled(self) -> None:
        """A 128K token context must not become 134217728."""
        meta = self._meta(ctx_size=131072)
        cmd = build_cmd("test-model", 8080, meta)
        self.assertNotIn("134217728", cmd)

    def test_non_standard_ctx_size_is_passed_through(self) -> None:
        """Arbitrary persisted token counts are passed through unchanged."""
        meta = self._meta(ctx_size=128000)
        cmd = build_cmd("test-model", 8080, meta)
        self.assertEqual(cmd[cmd.index("-c") + 1], "128000")

    def test_yarn_orig_ctx_is_passed_in_tokens(self) -> None:
        """--yarn-orig-ctx must be the persisted token count, not bytes."""
        meta = self._meta(rope_scaling_type="yarn", yarn_orig_ctx=32768)
        cmd = build_cmd("test-model", 8080, meta)
        self.assertEqual(cmd[cmd.index("--yarn-orig-ctx") + 1], "32768")

    def test_yarn_orig_ctx_zero_is_omitted(self) -> None:
        """A zero yarn original context means 'use the model default'."""
        meta = self._meta(rope_scaling_type="yarn", yarn_orig_ctx=0)
        cmd = build_cmd("test-model", 8080, meta)
        self.assertNotIn("--yarn-orig-ctx", cmd)


class TestLazyModeAndPleValidation(unittest.TestCase):
    """lazy_mode must be one of auto/on/off (case-insensitive); ple path must not
    contain commas/newlines or start with '-' (upstream --ple is comma-split and a
    leading '-' would be parsed as a flag)."""

    def setUp(self) -> None:
        """Ensure build_cmd runs in local mode for each test."""
        env_patch = patch.dict(os.environ, {})
        env_patch.start()
        self.addCleanup(env_patch.stop)
        os.environ.pop("REMOTE_MODE", None)

    def _meta(self, **overrides) -> dict:
        """Build a meta dict with defaults, overridden by the given kwargs."""
        meta = {
            "model_path": "models/test-model.gguf",
            "threads": 4,
            "threads_batch": 4,
            "timeout": 60,
            "rope_scaling_type": "none",
            "rope_freq_base": 10000.0,
            "rope_freq_scale": 1.0,
            "rope_scale": 1.0,
            "yarn_orig_ctx": 0,
            "yarn_ext_factor": -1.0,
            "yarn_attn_factor": 1.0,
            "yarn_beta_slow": 1.0,
            "yarn_beta_fast": 32.0,
        }
        meta.update(overrides)
        return meta

    # --- lazy_mode ---

    def test_lazy_mode_auto_omits_flag(self) -> None:
        """'auto' (the default) means --lazy-mode is not emitted."""
        for value in ("auto", "AUTO", " Auto "):
            with self.subTest(value=value):
                cmd = build_cmd("test-model", 8080, self._meta(lazy_mode=value))
                self.assertNotIn("--lazy-mode", cmd)

    def test_lazy_mode_missing_omits_flag(self) -> None:
        """A missing lazy_mode key defaults to auto and omits --lazy-mode."""
        cmd = build_cmd("test-model", 8080, self._meta())
        self.assertNotIn("--lazy-mode", cmd)

    def test_lazy_mode_empty_omits_flag(self) -> None:
        """An empty lazy_mode is falsy and omits --lazy-mode."""
        cmd = build_cmd("test-model", 8080, self._meta(lazy_mode=""))
        self.assertNotIn("--lazy-mode", cmd)

    def test_lazy_mode_none_omits_flag(self) -> None:
        """A None lazy_mode is falsy and omits --lazy-mode."""
        cmd = build_cmd("test-model", 8080, self._meta(lazy_mode=None))
        self.assertNotIn("--lazy-mode", cmd)

    def test_lazy_mode_on_and_off_are_emitted(self) -> None:
        """'on' and 'off' are emitted lower-cased, with case/whitespace normalized."""
        cmd = build_cmd("test-model", 8080, self._meta(lazy_mode="ON"))
        self.assertEqual(cmd[cmd.index("--lazy-mode") + 1], "on")

        cmd = build_cmd("test-model", 8080, self._meta(lazy_mode=" off "))
        self.assertEqual(cmd[cmd.index("--lazy-mode") + 1], "off")

    def test_lazy_mode_invalid_raises(self) -> None:
        """Anything other than auto/on/off is rejected defensively."""
        for value in ("bogus", "offextra", "autox", "maybe", 123):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    build_cmd("test-model", 8080, self._meta(lazy_mode=value))

    # --- ple ---

    def test_ple_path_is_emitted(self) -> None:
        """A non-empty ple path is passed to --ple."""
        cmd = build_cmd("test-model", 8080, self._meta(ple="models/ple.gguf"))
        self.assertEqual(cmd[cmd.index("--ple") + 1], "models/ple.gguf")

    def test_ple_empty_is_omitted(self) -> None:
        """An empty (or whitespace-only) ple path is not emitted."""
        for value in ("", "   "):
            with self.subTest(value=value):
                cmd = build_cmd("test-model", 8080, self._meta(ple=value))
                self.assertNotIn("--ple", cmd)

    def test_ple_missing_omits_flag(self) -> None:
        """A missing ple key defaults to empty and omits --ple."""
        cmd = build_cmd("test-model", 8080, self._meta())
        self.assertNotIn("--ple", cmd)

    def test_ple_invalid_raises(self) -> None:
        """Commas, newlines, and leading '-' are rejected defensively."""
        for value in ("a,b.gguf", "a\nb.gguf", "-flag.gguf", " -x.gguf"):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    build_cmd("test-model", 8080, self._meta(ple=value))

    def test_ple_wsl_path_converted_to_windows(self) -> None:
        """A /mnt/c/... ple path is converted to C:/... for a Windows binary."""
        with patch("webapp.config.LLAMA_SERVER_TYPE", "windows"):
            cmd = build_cmd("test-model", 8080, self._meta(ple="/mnt/c/models/ple.gguf"))
        self.assertEqual(cmd[cmd.index("--ple") + 1], "C:/models/ple.gguf")


if __name__ == "__main__":
    unittest.main()
