#!/usr/bin/env python3
"""
Configuration and platform detection for llama.cpp web frontend.

This module centralizes all constants, paths, and platform-specific logic.
"""

from __future__ import annotations

import json
import logging
import os
import platform
import sys
from pathlib import Path
from typing import Any

from webapp.logit_bias import DEFAULT_OVERTHINKING_WORDS

# Module logger
log = logging.getLogger("llamaweb.config")

# ──────────────────────────────────────────────────────────────────────────────
# Platform detection
# ──────────────────────────────────────────────────────────────────────────────
WINDOWS = platform.system() == "Windows"

# Check for WSL (Windows Subsystem for Linux)
WSL = False
if not WINDOWS:
    try:
        proc_version = Path("/proc/version")
        if proc_version.exists() and "microsoft" in proc_version.read_text().lower():
            WSL = True
    except Exception:
        pass


def _convert_windows_path_to_wsl(path: Path) -> Path:
    """
    Convert a Windows absolute path to a WSL mount path.
    
    Args:
        path: Windows Path (e.g., C:\\Users\\...)
        
    Returns:
        WSL Path (e.g., /mnt/c/Users/...) if conversion applies, otherwise original path
    """
    if not WSL:
        return path
    
    path_str = str(path)
    # Check if it's a Windows absolute path (e.g., C:\..., D:/...)
    # Windows paths can use backslash or forward slash
    if len(path_str) >= 3 and path_str[1] == ':' and path_str[2] in ('\\', '/'):
        drive = path_str[0].lower()
        # Convert to WSL mount path: /mnt/c/...
        # path_str[3:] gives us everything after C: (including the separator)
        # Normalize backslashes to forward slashes
        rest = path_str[3:].replace('\\', '/')
        # Ensure leading slash for the rest of the path
        if rest and not rest.startswith('/'):
            rest = '/' + rest
        wsl_path = f"/mnt/{drive}{rest}"
        return Path(wsl_path)
    
    return path


def _is_windows_absolute_path(path_str: str) -> bool:
    """Check if a string is a Windows absolute path (e.g., C:\\..., D:/...)."""
    if len(path_str) >= 3 and path_str[1] == ':' and path_str[2] in ('\\', '/'):
        return True
    return False


# ──────────────────────────────────────────────────────────────────────────────
# Paths
# ──────────────────────────────────────────────────────────────────────────────
BASE_DIR = Path(__file__).resolve().parent.parent

# ──────────────────────────────────────────────────────────────────────────────
# Mnemonic Proxy Config Override Defaults (loaded from JSON file)
# ──────────────────────────────────────────────────────────────────────────────
MNEMONIC_DEFAULT_CONFIG_OVERRIDE_FILE = BASE_DIR / "webapp" / "data" / "mnemonic_default_config_override.json"


def load_mnemonic_default_config_override() -> dict[str, Any]:
    """Load the default mnemonic proxy config override from the JSON file.
    
    Returns:
        Dictionary with config override defaults. Falls back to hard-coded
        minimal defaults if the file is missing or invalid.
    """
    fallback = {
        "mask_anchor": True,
        "autosave": True,
        "window_estimate_slack": 0.15
    }
    
    try:
        if MNEMONIC_DEFAULT_CONFIG_OVERRIDE_FILE.exists():
            import json
            with open(MNEMONIC_DEFAULT_CONFIG_OVERRIDE_FILE, 'r') as f:
                return json.load(f)
    except Exception as e:
        log.warning("Failed to load mnemonic default config override from %s: %s",
                    MNEMONIC_DEFAULT_CONFIG_OVERRIDE_FILE, e)
    
    return fallback


def save_mnemonic_default_config_override(config: dict[str, Any]) -> None:
    """Save the mnemonic proxy config override to the JSON file.
    
    Args:
        config: Dictionary with config override values to save.
    """
    try:
        with open(MNEMONIC_DEFAULT_CONFIG_OVERRIDE_FILE, 'w') as f:
            json.dump(config, f, indent=2)
        # Update module-level variable to reflect changes immediately
        global MNEMONIC_DEFAULT_CONFIG_OVERRIDE
        MNEMONIC_DEFAULT_CONFIG_OVERRIDE = load_mnemonic_default_config_override()
    except Exception as e:
        log.error("Failed to save mnemonic default config override to %s: %s",
                  MNEMONIC_DEFAULT_CONFIG_OVERRIDE_FILE, e)
        raise

# Load the default config override at module import time
MNEMONIC_DEFAULT_CONFIG_OVERRIDE = load_mnemonic_default_config_override()

ENV_FILE = BASE_DIR / ".env"

# Load environment variables from .env file if available
try:
    from dotenv import load_dotenv
    load_dotenv(ENV_FILE, override=False)
except ImportError:
    pass

# MODEL_DIR can be overridden via .env to point to an external models directory
MODEL_DIR_ENV = os.getenv("MODEL_DIR")
if MODEL_DIR_ENV:
    model_dir_path = Path(MODEL_DIR_ENV)
    # Convert Windows paths to WSL paths when running in WSL
    model_dir_path = _convert_windows_path_to_wsl(model_dir_path)
    MODELS_DIR = model_dir_path
else:
    MODELS_DIR = BASE_DIR / "models"

MODELS_JSON = BASE_DIR / "webapp" / "data" / "models.json"
LOG_FILE = BASE_DIR / "logs" / "running_models.log"

# ──────────────────────────────────────────────────────────────────────────────
# Default server parameters
# CPU-optimized defaults for llama.cpp server

def _get_cpu_count() -> int:
    """Get logical CPU count for thread defaults."""
    try:
        return os.cpu_count() or 16
    except Exception:
        return 16

DEFAULTS: dict[str, Any] = {
    "host": "0.0.0.0",
    "port": 9931,
    "reuse_port": True,
    "bind_host": "0.0.0.0",  # Bind address for llama-server (0.0.0.0 = all interfaces, 127.0.0.1 = localhost only)
    "threads": 16,  # Override to 16 threads
    "threads_batch": 16,  # Override to 16 batch threads
    "timeout": 3600,
    "mlock": True,  # Prevent swapping - critical for CPU performance
    "flash_attn": "on",  # Enable flash attention explicitly
    "no_mmap": False,  # Disable mmap on CPU for better performance
    "parallel": 1,  # Override to single parallel sequence (value 1)
    "ubatch_size": 4096,
    # Agent/Tool parameters
    "jinja": True,  # Enable Jinja tool parsing for agent loops (Claude Code/OpenAI tool schemas)
    "reasoning_preserve": True,  # Preserve reasoning/thinking inner monologue across tool steps
    # CPU-only optimizations
    "gpu_layers": 99,  # 0 = CPU-only (no GPU offload)
    "device": "",  # GPU device to use (empty = auto, "none" = disable GPU/SYCL entirely)
    "cpu_moe": False,  # Keep all Mixture of Experts (MoE) weights in CPU
    "n_cpu_moe": 0,  # Keep MoE weights of first N layers in CPU (when cpu_moe is False)
    "moe_cache_mib": 0,  # GPU cache size in MiB for MoE experts kept in CPU (0 = disabled)
    "cache_type_k": "fp16",  # KV cache type: fp16, q4_0, q8_0
    "cache_type_v": "fp16",  # KV cache type for V
    "numa": True,  # Enable NUMA awareness
    "numa_value": "distribute",  # NUMA mode: distribute, isolate, numactl
    "cpu_affinity": "auto",  # CPU core pinning: "auto", "none", or comma-separated core IDs
    "cpu_strict": True,  # Strict CPU mode (disable GPU ops)
    "batch_size": 32768,  # Override to 32768 batch size
    "ctx_size": 131072,  # Context window size
    "rope_freq_base": 10000.0,  # RoPE frequency base
    "rope_freq_scale": 1.0,  # RoPE frequency scaling
    # YaRN RoPE scaling
    "rope_scaling_type": "none",  # RoPE scaling method: none, linear, yarn
    "rope_scale": 1.0,  # RoPE context scaling factor (expands context by N)
    "yarn_orig_ctx": 0,  # YaRN: original context size of model (0 = auto from model)
    "yarn_ext_factor": -1.0,  # YaRN: extrapolation mix factor (-1 = default)
    "yarn_attn_factor": 1.0,  # YaRN: attention magnitude scaling factor
    "yarn_beta_slow": 1.0,  # YaRN: high correction dim (alpha)
    "yarn_beta_fast": 32.0,  # YaRN: low correction dim (beta)
    # Speculative decoding parameters
    "spec_type": "ngram-mod",
    "spec_draft_model": "",
    "spec_draft_hf_repo": "",
    "spec_draft_n_max": 8,
    "spec_draft_n_min": 3,
    "spec_draft_p_split": 0.10,
    "spec_draft_p_min": 0.00,
    "spec_draft_ngl": "auto",
    "spec_draft_temp": 0.0,
    "spec_draft_top_p": 1.0,
    "spec_draft_min_p": 0.0,
    "spec_draft_typical": 1.0,
    "spec_ngram_size_n": 12,
    "spec_ngram_size_m": 48,
    "spec_ngram_min_hits": 1,
    # Ngram-mod specific parameters
    "spec_ngram_mod_n_match": 24,
    "spec_ngram_mod_n_min": 48,
    "spec_ngram_mod_n_max": 64,
    # Draft model KV cache type
    "spec_draft_type_k": "f16",
    "spec_draft_type_v": "f16",
    # Intel/AMD GPU Options
    "sycl": False,
    "grp_attn": False,
    "grp_attn_n": 8,
    # Feature flags
    # Model warmup
    "warmup_enabled": False,
    "warmup_message": "// TODO: add two numbers def add(a, b):",
    "warmup_max_tokens": 10,
    # Slot KV Cache Persistence
    "slot_save_path": "./data/<model name>/slots",
    "cache_reuse": 32768,
    "keep": 32768,
    "log_verbosity": 4,
    "cache_ram": 8192,
    "swa_full": False,
    # llama.cpp lazy mode and prompt lookup embedding
    "lazy_mode": "auto",
    "ple": "",
    # Chat template
    "chat_template_file": "",
    # Multimodal projector parameters
    "mmproj": "",  # Path to multimodal projector file (default empty)
    "mmproj_auto": True,  # Whether to use multimodal projector file (enabled if file path not empty)
    "mmproj_offload": True,  # Whether to enable GPU offloading for multimodal projector
    # Custom HTTP Header for Kilo Code Config
    "custom_header_key": "",
    "custom_header_value": "",
    # Custom model start parameter
    "custom_model_start_param": "",
    # Generation / Sampling parameters
    "use_generation_params": False,
    "temperature": 0.7,
    "top_k": 40,
    "top_p": 0.9,
    "min_p": 0.05,
    "repeat_penalty": 1.1,
    "presence_penalty": 0.0,
    "reasoning": "auto",
    "reasoning_effort": "default",
    "reasoning_budget": -1,
    "reasoning_budget_message": "",
    # Overthinking logit penalty (token IDs are resolved per GGUF model)
    "overthinking_penalty_enabled": False,
    "overthinking_penalty_words": DEFAULT_OVERTHINKING_WORDS,
    "overthinking_penalty_bias": -2.0,
    "logit_bias": "",
    # Mnemonic Proxy defaults
    "mnemonic_proxy": {
        "enabled": False,
        "port": 8096,
        "data_dir": "",
        "slot_dir": "./data/<model name>/slots",
        "tokenizer_path": "",
        "mcp_enabled": False,
        "mcp_port": 8133,
        "config_override": MNEMONIC_DEFAULT_CONFIG_OVERRIDE,
    },
    # llama.cpp platform and backend selection
    "llama_cpp_platform": "auto",  # "auto", "windows", "linux"
    "llama_cpp_backend": "auto",   # "auto", "vulkan", "sycl", "openvino"
}

# Flask server port (set by main.py at runtime)
FLASK_PORT: int = 5000

# ──────────────────────────────────────────────────────────────────────────────
# llama-server binary location
# ──────────────────────────────────────────────────────────────────────────────
# LLAMA_SERVER points to the binary/executable
# For Windows: llama-server.exe
# For Linux (llama.cpp installed via llama): llama (with 'serve' subcommand)
# For Linux (llama.cpp SYCL build): llama-server (no subcommand)
LLAMA_SERVER = None
LLAMA_SERVER_TYPE = None  # "windows" or "linux"
LLAMA_SERVER_USES_SERVE = False  # True for old "llama serve", False for "llama-server" direct

# Check if user wants to prefer Linux binary in WSL (can be overridden at runtime)
PREFER_LINUX_BINARY = os.getenv("PREFER_LINUX_BINARY", "").strip().lower() in ("true", "1", "yes", "on")
LLAMA_SERVER_DIR_LINUX = os.getenv("LLAMA_SERVER_DIR_LINUX", "").strip()

# Default Linux binary directory (home directory)
DEFAULT_LINUX_BIN_DIR = Path.home() / "llama.cpp" / "bin"

# Runtime-configurable binary preference (persisted in config file)
# None = auto-detect (default), True = prefer Linux, False = prefer Windows
_binary_preference_override: bool | None = None

# Config file path for persisting binary preference
CONFIG_FILE = BASE_DIR / "webapp" / "data" / ".llama-web-config.json"

def _load_binary_preference():
    """Load binary preference from config file."""
    global _binary_preference_override
    try:
        if CONFIG_FILE.exists():
            import json
            with open(CONFIG_FILE) as f:
                config = json.load(f)
            if "prefer_linux_binary" in config:
                _binary_preference_override = bool(config["prefer_linux_binary"])
                log.info(f"Loaded binary preference from config: prefer_linux_binary={_binary_preference_override}")
    except Exception as e:
        log.warning(f"Failed to load binary preference config: {e}")

def _save_binary_preference(prefer_linux: bool | None):
    """Save binary preference to config file."""
    try:
        import json
        config = {}
        if CONFIG_FILE.exists():
            with open(CONFIG_FILE) as f:
                config = json.load(f)
        if prefer_linux is None:
            config.pop("prefer_linux_binary", None)
        else:
            config["prefer_linux_binary"] = prefer_linux
        with open(CONFIG_FILE, "w") as f:
            json.dump(config, f)
        log.info(f"Saved binary preference to config: prefer_linux_binary={prefer_linux}")
    except Exception as e:
        log.error(f"Failed to save binary preference config: {e}")

def get_effective_binary_preference() -> bool | None:
    """Get the effective binary preference (override or env default)."""
    return _binary_preference_override if _binary_preference_override is not None else PREFER_LINUX_BINARY

def get_llama_server_type() -> str | None:
    """Get the type of llama server binary currently configured."""
    return LLAMA_SERVER_TYPE

def set_binary_preference(prefer_linux: bool | None) -> bool:
    """Set the runtime binary preference and reload the binary."""
    global _binary_preference_override, LLAMA_SERVER, LLAMA_SERVER_TYPE
    _binary_preference_override = prefer_linux
    _save_binary_preference(prefer_linux)
    # Force reload of LLAMA_SERVER
    LLAMA_SERVER = None
    LLAMA_SERVER_TYPE = None
    LLAMA_SERVER = find_llama_server_binary()
    return LLAMA_SERVER is not None

def find_llama_server_binary():
    global LLAMA_SERVER, LLAMA_SERVER_TYPE, LLAMA_SERVER_USES_SERVE
    # Use effective preference (runtime override or env default)
    prefer_linux = get_effective_binary_preference()
    # Check if preference is explicitly set (not auto)
    explicit_preference = _binary_preference_override is not None
    
    llama_server_dir_env = os.getenv("LLAMA_SERVER_DIR")
    
    # If in WSL and we want to prefer Linux binary
    if WSL and prefer_linux and LLAMA_SERVER_DIR_LINUX:
        linux_dir = Path(LLAMA_SERVER_DIR_LINUX)
        # New SYCL version uses llama-server (matching Windows naming without .exe)
        candidate = linux_dir / "llama-server"
        if candidate.exists():
            LLAMA_SERVER_TYPE = "linux"
            LLAMA_SERVER_USES_SERVE = False
            return candidate
        # Also check for llama (old llama.cpp with serve subcommand)
        candidate = linux_dir / "llama"
        if candidate.exists():
            LLAMA_SERVER_TYPE = "linux"
            LLAMA_SERVER_USES_SERVE = True
            return candidate
    
    # Check for LLAMA_SERVER_DIR environment variable first (highest priority)
    if llama_server_dir_env:
        llama_server_dir = Path(llama_server_dir_env)
        # Convert Windows paths to WSL paths when running in WSL
        llama_server_dir = _convert_windows_path_to_wsl(llama_server_dir)
        if WINDOWS:
            candidate = llama_server_dir / "llama-server.exe"
            if candidate.exists():
                LLAMA_SERVER_TYPE = "windows"
                return candidate
            candidate = llama_server_dir / "llama-server"
            if candidate.exists():
                LLAMA_SERVER_TYPE = "windows"
                return candidate
        elif WSL:
            if prefer_linux:
                # Prefer Linux binary in WSL if requested
                # New SYCL version uses llama-server (matching Windows naming without .exe)
                candidate = llama_server_dir / "llama-server"
                if candidate.exists():
                    LLAMA_SERVER_TYPE = "linux"
                    LLAMA_SERVER_USES_SERVE = False
                    return candidate
                candidate = llama_server_dir / "llama"
                if candidate.exists():
                    LLAMA_SERVER_TYPE = "linux"
                    LLAMA_SERVER_USES_SERVE = True
                    return candidate
                # Only fall back to Windows if not explicit preference
                if not explicit_preference:
                    candidate = llama_server_dir / "llama-server.exe"
                    if candidate.exists():
                        LLAMA_SERVER_TYPE = "windows"
                        return candidate
            else:
                # On WSL, prefer Windows binary for better compatibility by default
                candidate = llama_server_dir / "llama-server.exe"
                if candidate.exists():
                    LLAMA_SERVER_TYPE = "windows"
                    return candidate
                # Only fall back to Linux if not explicit preference
                if not explicit_preference:
                    candidate = llama_server_dir / "llama"
                    if candidate.exists():
                        LLAMA_SERVER_TYPE = "linux"
                        LLAMA_SERVER_USES_SERVE = True
                        return candidate
                    candidate = llama_server_dir / "llama-server"
                    if candidate.exists():
                        LLAMA_SERVER_TYPE = "linux"
                        LLAMA_SERVER_USES_SERVE = False
                        return candidate
        else:
            candidate = llama_server_dir / "llama-server"
            if candidate.exists():
                LLAMA_SERVER_TYPE = "linux"
                LLAMA_SERVER_USES_SERVE = False
                return candidate
            candidate = llama_server_dir / "llama"
            if candidate.exists():
                LLAMA_SERVER_TYPE = "linux"
                LLAMA_SERVER_USES_SERVE = True
                return candidate
            candidate = llama_server_dir / "llama-server.exe"
            if candidate.exists():
                LLAMA_SERVER_TYPE = "windows"
                return candidate

    # Fallback to searching in BASE_DIR
    if WINDOWS:
        candidate = BASE_DIR / "llama-server.exe"
        if candidate.exists():
            LLAMA_SERVER_TYPE = "windows"
            return candidate
        candidate = BASE_DIR / "llama-server"
        if candidate.exists():
            LLAMA_SERVER_TYPE = "windows"
            return candidate
    elif WSL:
        if prefer_linux:
            # Prefer Linux binary in WSL if requested
            # First check DEFAULT_LINUX_BIN_DIR
            if DEFAULT_LINUX_BIN_DIR.exists():
                candidate = DEFAULT_LINUX_BIN_DIR / "llama-server"
                if candidate.exists():
                    LLAMA_SERVER_TYPE = "linux"
                    LLAMA_SERVER_USES_SERVE = False
                    return candidate
                candidate = DEFAULT_LINUX_BIN_DIR / "llama"
                if candidate.exists():
                    LLAMA_SERVER_TYPE = "linux"
                    LLAMA_SERVER_USES_SERVE = True
                    return candidate
            # Then check BASE_DIR
            # New SYCL version uses llama-server (matching Windows naming without .exe)
            candidate = BASE_DIR / "llama-server"
            if candidate.exists():
                LLAMA_SERVER_TYPE = "linux"
                LLAMA_SERVER_USES_SERVE = False
                return candidate
            candidate = BASE_DIR / "llama"
            if candidate.exists():
                LLAMA_SERVER_TYPE = "linux"
                LLAMA_SERVER_USES_SERVE = True
                return candidate
            # Only fall back to Windows if not explicit preference
            if not explicit_preference:
                candidate = BASE_DIR / "llama-server.exe"
                if candidate.exists():
                    LLAMA_SERVER_TYPE = "windows"
                    return candidate
        else:
            # On WSL, prefer Windows binary for better compatibility by default
            candidate = BASE_DIR / "llama-server.exe"
            if candidate.exists():
                LLAMA_SERVER_TYPE = "windows"
                return candidate
            # Only fall back to Linux if not explicit preference
            if not explicit_preference:
                candidate = BASE_DIR / "llama"
                if candidate.exists():
                    LLAMA_SERVER_TYPE = "linux"
                    LLAMA_SERVER_USES_SERVE = True
                    return candidate
                candidate = BASE_DIR / "llama-server"
                if candidate.exists():
                    LLAMA_SERVER_TYPE = "linux"
                    LLAMA_SERVER_USES_SERVE = False
                    return candidate
    else:
        # On Linux, check for native binary first, then Windows binary
        # New SYCL version uses llama-server (matching Windows naming without .exe)
        candidate = BASE_DIR / "llama-server"
        if candidate.exists():
            LLAMA_SERVER_TYPE = "linux"
            LLAMA_SERVER_USES_SERVE = False
            return candidate
        candidate = BASE_DIR / "llama"
        if candidate.exists():
            LLAMA_SERVER_TYPE = "linux"
            LLAMA_SERVER_USES_SERVE = True
            return candidate
        candidate = BASE_DIR / "llama-server.exe"
        if candidate.exists():
            LLAMA_SERVER_TYPE = "windows"
            return candidate

    # Last resort: check PATH for 'llama-server' first, then 'llama' binary (Linux) - only if not explicitly preferring Windows
    if (WSL or (not WINDOWS and not WSL)) and not (explicit_preference and prefer_linux is False):
        import shutil
        # Check for llama-server first (new SYCL version naming)
        llama_server_in_path = shutil.which("llama-server")
        if llama_server_in_path:
            LLAMA_SERVER_TYPE = "linux"
            LLAMA_SERVER_USES_SERVE = False
            return Path(llama_server_in_path)
        # Fall back to llama (old llama.cpp with serve subcommand)
        llama_in_path = shutil.which("llama")
        if llama_in_path:
            LLAMA_SERVER_TYPE = "linux"
            LLAMA_SERVER_USES_SERVE = True
            return Path(llama_in_path)
    
    return None

# Load preference from config file on startup
_load_binary_preference()

LLAMA_SERVER = find_llama_server_binary()

# ──────────────────────────────────────────────────────────────────────────────
# llama-bench and llama-batched-bench binary locations
# ──────────────────────────────────────────────────────────────────────────────
LLAMA_BENCH = None
LLAMA_BATCHED_BENCH = None

def _find_bench_binary(bench_dir: Path, name: str) -> Path | None:
    """Find benchmark binary in directory, preferring .exe on Windows/WSL."""
    if WINDOWS or WSL:
        candidate = bench_dir / f"{name}.exe"
        if candidate.exists():
            return candidate
    candidate = bench_dir / name
    if candidate.exists():
        return candidate
    return None

# Determine effective binary preference for benchmarks
prefer_linux_bench = get_effective_binary_preference()

# Check for LLAMA_SERVER_DIR environment variable first (highest priority)
llama_server_dir_env = os.getenv("LLAMA_SERVER_DIR")
if llama_server_dir_env:
    bench_dir = Path(llama_server_dir_env)
    bench_dir = _convert_windows_path_to_wsl(bench_dir)
    LLAMA_BENCH = _find_bench_binary(bench_dir, "llama-bench")
    LLAMA_BATCHED_BENCH = _find_bench_binary(bench_dir, "llama-batched-bench")

# If in WSL and prefer Linux, also check LLAMA_SERVER_DIR_LINUX and default Linux path
if WSL and prefer_linux_bench:
    linux_dirs = []
    if LLAMA_SERVER_DIR_LINUX:
        linux_dirs.append(Path(LLAMA_SERVER_DIR_LINUX))
    linux_dirs.append(DEFAULT_LINUX_BIN_DIR)
    
    for linux_dir in linux_dirs:
        if LLAMA_BENCH is None:
            candidate = linux_dir / "llama-bench"
            if candidate.exists():
                LLAMA_BENCH = candidate
        if LLAMA_BATCHED_BENCH is None:
            candidate = linux_dir / "llama-batched-bench"
            if candidate.exists():
                LLAMA_BATCHED_BENCH = candidate

# Fallback to searching in BASE_DIR
if LLAMA_BENCH is None or LLAMA_BATCHED_BENCH is None:
    if WINDOWS:
        LLAMA_BENCH = _find_bench_binary(BASE_DIR, "llama-bench")
        LLAMA_BATCHED_BENCH = _find_bench_binary(BASE_DIR, "llama-batched-bench")
    elif WSL:
        if prefer_linux_bench:
            # On WSL with Linux preference, check BASE_DIR for Linux binaries first
            LLAMA_BENCH = _find_bench_binary(BASE_DIR, "llama-bench")
            LLAMA_BATCHED_BENCH = _find_bench_binary(BASE_DIR, "llama-batched-bench")
            # If not found, fall back to Windows
            if LLAMA_BENCH is None:
                LLAMA_BENCH = _find_bench_binary(BASE_DIR, "llama-bench.exe")
            if LLAMA_BATCHED_BENCH is None:
                LLAMA_BATCHED_BENCH = _find_bench_binary(BASE_DIR, "llama-batched-bench.exe")
        else:
            # On WSL, prefer Windows binary for better compatibility
            LLAMA_BENCH = _find_bench_binary(BASE_DIR, "llama-bench")
            LLAMA_BATCHED_BENCH = _find_bench_binary(BASE_DIR, "llama-batched-bench")
    else:
        # On Linux, check for native binary first
        LLAMA_BENCH = _find_bench_binary(BASE_DIR, "llama-bench")
        LLAMA_BATCHED_BENCH = _find_bench_binary(BASE_DIR, "llama-batched-bench")

# ──────────────────────────────────────────────────────────────────────────────
# llama-cli binary location (for GGUF metadata inspection)
# ──────────────────────────────────────────────────────────────────────────────
LLAMA_CLI = None

# Check for LLAMA_SERVER_DIR environment variable first (highest priority)
if llama_server_dir_env:
    LLAMA_CLI = _find_bench_binary(bench_dir, "llama-cli")

# If in WSL and prefer Linux, also check LLAMA_SERVER_DIR_LINUX and default Linux path
if WSL and prefer_linux_bench:
    linux_dirs = []
    if LLAMA_SERVER_DIR_LINUX:
        linux_dirs.append(Path(LLAMA_SERVER_DIR_LINUX))
    linux_dirs.append(DEFAULT_LINUX_BIN_DIR)
    
    for linux_dir in linux_dirs:
        if LLAMA_CLI is None:
            candidate = linux_dir / "llama-cli"
            if candidate.exists():
                LLAMA_CLI = candidate
                break

# Fallback to searching in BASE_DIR
if LLAMA_CLI is None:
    if WINDOWS:
        LLAMA_CLI = _find_bench_binary(BASE_DIR, "llama-cli")
    elif WSL:
        if prefer_linux_bench:
            # On WSL with Linux preference, check BASE_DIR for Linux binaries first
            LLAMA_CLI = _find_bench_binary(BASE_DIR, "llama-cli")
            if LLAMA_CLI is None:
                LLAMA_CLI = _find_bench_binary(BASE_DIR, "llama-cli.exe")
        else:
            # On WSL, prefer Windows binary for better compatibility
            LLAMA_CLI = _find_bench_binary(BASE_DIR, "llama-cli")
    else:
        # On Linux, check for native binary first
        LLAMA_CLI = _find_bench_binary(BASE_DIR, "llama-cli")

PYTHON = sys.executable


# ──────────────────────────────────────────────────────────────────────────────
# Utility functions
# ──────────────────────────────────────────────────────────────────────────────

def _convert_windows_path_to_wsl(path: Path) -> Path:
    """
    Convert a Windows absolute path to a WSL mount path.
    
    Args:
        path: Windows Path (e.g., C:\\Users\\...)
        
    Returns:
        WSL Path (e.g., /mnt/c/Users/...) if conversion applies, otherwise original path
    """
    if not WSL:
        return path
    
    path_str = str(path)
    # Check if it's a Windows absolute path (e.g., C:\..., D:/...)
    # Windows paths can use backslash or forward slash
    if len(path_str) >= 3 and path_str[1] == ':' and path_str[2] in ('\\', '/'):
        drive = path_str[0].lower()
        # Convert to WSL mount path: /mnt/c/...
        # path_str[3:] gives us everything after C: (including the separator)
        # Normalize backslashes to forward slashes
        rest = path_str[3:].replace('\\', '/')
        # Ensure leading slash for the rest of the path
        if rest and not rest.startswith('/'):
            rest = '/' + rest
        wsl_path = f"/mnt/{drive}{rest}"
        return Path(wsl_path)
    
    return path


def _is_windows_absolute_path(path_str: str) -> bool:
    """Check if a string is a Windows absolute path (e.g., C:\\..., D:/...)."""
    if len(path_str) >= 3 and path_str[1] == ':' and path_str[2] in ('\\', '/'):
        return True
    return False


def resolve_model_path(model_path_str: str) -> Path:
    """
    Resolve a model path string to an absolute Path.
    
    Handles three cases:
    1. Absolute path (Linux or Windows) - return as-is (with WSL conversion if needed)
    2. Relative path starting with "models/" - resolve relative to MODELS_DIR (respects MODEL_DIR env var)
    3. Other relative paths - resolve relative to BASE_DIR
    
    Args:
        model_path_str: Model path string from models.json
        
    Returns:
        Resolved absolute Path
    """
    if not model_path_str:
        return BASE_DIR
    
    # Check for Windows absolute path first (not detected by Path.is_absolute() on Linux)
    if _is_windows_absolute_path(model_path_str):
        model_path = Path(model_path_str)
        return _convert_windows_path_to_wsl(model_path)
    
    model_path = Path(model_path_str)
    if model_path.is_absolute():
        # Convert Windows paths to WSL paths when running in WSL
        return _convert_windows_path_to_wsl(model_path)
    
    # If path starts with "models/", resolve relative to MODELS_DIR
    # This respects the MODEL_DIR environment variable
    try:
        rel_to_models = model_path.relative_to("models")
        return MODELS_DIR / rel_to_models
    except ValueError:
        # Not under "models/", fall back to BASE_DIR
        return BASE_DIR / model_path


def convert_path_for_binary(path: Path, is_windows_binary: bool | None = None) -> str:
    r"""Convert path for the binary being used.

    On Linux with Windows binary (WSL), convert /mnt/c/... to C:/...
    On Linux with Linux binary (WSL), convert C:/... to /mnt/c/...
    Windows APIs accept forward slashes, so we use C:/... format.

    This applies to ANY Windows binary (.exe) - llama-server, llama-bench,
    llama-batched-bench, llama-cli, etc.

    Args:
        path: The Path object to convert
        is_windows_binary: If True, convert WSL paths to Windows paths.
                          If False, convert Windows paths to WSL paths.
                          If None, auto-detect from LLAMA_SERVER_TYPE.

    Returns:
        String representation of the path, converted if necessary
    """
    path_str = str(path)
    # Check if we're using a Windows binary (via LLAMA_SERVER_TYPE or explicit parameter)
    if is_windows_binary is None:
        is_windows_binary = LLAMA_SERVER_TYPE == "windows"
    
    if is_windows_binary and path_str.startswith('/mnt/'):
        # Convert /mnt/X/... to X:/...
        # Windows APIs accept forward slashes, avoiding backslash escaping issues
        parts = path_str.split('/')
        if len(parts) >= 3 and parts[1] == 'mnt':
            drive = parts[2].upper()
            # Use forward slashes - Windows APIs accept this format
            windows_path = drive + ':/' + '/'.join(parts[3:])
            return windows_path
    elif not is_windows_binary and _is_windows_absolute_path(path_str):
        # Convert C:/... to /mnt/c/... for Linux binary in WSL
        drive = path_str[0].lower()
        rest = path_str[3:].replace('\\', '/')
        # Ensure leading slash for the rest of the path
        if rest and not rest.startswith('/'):
            rest = '/' + rest
        wsl_path = f"/mnt/{drive}{rest}"
        return wsl_path
    return path_str


def normalize_path_for_binary(path_str: str) -> str:
    r"""Normalise a model path to the form the llama.cpp binary expects.

    llama-server.exe runs in a Windows context even when the app itself runs
    under WSL, so a path handed to it must use Windows form (C:/...) rather
    than the WSL mount form (/mnt/c/...).

    - Windows absolute paths (C:/..., C:\...) are kept in Windows form with
      forward slashes (Windows APIs accept forward slashes).
    - Any other path is resolved (relative paths against MODELS_DIR/BASE_DIR)
      and converted with ``convert_path_for_binary``.

    Args:
        path_str: The path string as stored in models.json

    Returns:
        The path in the form expected by the llama.cpp binary
    """
    if not path_str:
        return path_str
    text = str(path_str)
    if _is_windows_absolute_path(text):
        return text.replace("\\", "/")
    return convert_path_for_binary(resolve_model_path(text))


# ──────────────────────────────────────────────────────────────────────────────
# Benchmark optimization configuration
# ──────────────────────────────────────────────────────────────────────────────

# BENCHMARK_MAX_DURATION: Maximum time (seconds) to spend on empirical benchmark optimization
# Valid range: 10-3600 seconds. Default: 300 seconds (5 minutes).
try:
    BENCHMARK_MAX_DURATION = int(os.getenv("BENCHMARK_MAX_DURATION", "300"))
except ValueError:
    BENCHMARK_MAX_DURATION = 300
if BENCHMARK_MAX_DURATION < 10:
    BENCHMARK_MAX_DURATION = 10
elif BENCHMARK_MAX_DURATION > 3600:
    BENCHMARK_MAX_DURATION = 3600

# BENCHMARK_CACHE_DIR: Directory to store benchmark cache files
# Default: ~/.cache/llama-web/benchmarks/
BENCHMARK_CACHE_DIR = os.getenv("BENCHMARK_CACHE_DIR")
if BENCHMARK_CACHE_DIR:
    BENCHMARK_CACHE_DIR = BENCHMARK_CACHE_DIR.strip()
if BENCHMARK_CACHE_DIR:
    BENCHMARK_CACHE_DIR = Path(BENCHMARK_CACHE_DIR).expanduser()
else:
    BENCHMARK_CACHE_DIR = Path.home() / ".cache" / "llama-web" / "benchmarks"

# BENCHMARK_ENABLED: Enable/disable empirical benchmark optimization
# Default: true
BENCHMARK_ENABLED_STR = os.getenv("BENCHMARK_ENABLED", "true").strip().lower()
BENCHMARK_ENABLED = BENCHMARK_ENABLED_STR in ("true", "1", "yes", "on")

# BENCHMARK_HISTORY_MAX_RUNS: Maximum number of historical benchmark runs to retain per model
# Valid range: 1-100. Default: 10
try:
    BENCHMARK_HISTORY_MAX_RUNS = int(os.getenv("BENCHMARK_HISTORY_MAX_RUNS", "10"))
except ValueError:
    BENCHMARK_HISTORY_MAX_RUNS = 10
if BENCHMARK_HISTORY_MAX_RUNS < 1:
    BENCHMARK_HISTORY_MAX_RUNS = 1
elif BENCHMARK_HISTORY_MAX_RUNS > 100:
    BENCHMARK_HISTORY_MAX_RUNS = 100

# BENCHMARK_HISTORY_TTL_DAYS: Time-to-live for historical benchmark runs in days
# Valid range: 1-365. Default: 30
try:
    BENCHMARK_HISTORY_TTL_DAYS = int(os.getenv("BENCHMARK_HISTORY_TTL_DAYS", "30"))
except ValueError:
    BENCHMARK_HISTORY_TTL_DAYS = 30
if BENCHMARK_HISTORY_TTL_DAYS < 1:
    BENCHMARK_HISTORY_TTL_DAYS = 1
elif BENCHMARK_HISTORY_TTL_DAYS > 365:
    BENCHMARK_HISTORY_TTL_DAYS = 365

# ──────────────────────────────────────────────────────────────────────────────
# Metrics export configuration
#
# Automatic periodic metrics export for running models is handled by the
# background scheduler (scheduler.py). These settings control whether export
# runs, how often, which models are included, and how long to retain CSV files.
# ──────────────────────────────────────────────────────────────────────────────

# METRICS_EXPORT_ENABLED: Enable/disable automatic metrics export
# Default: true
METRICS_EXPORT_ENABLED_STR = os.getenv("METRICS_EXPORT_ENABLED", "true").strip().lower()
METRICS_EXPORT_ENABLED = METRICS_EXPORT_ENABLED_STR in ("true", "1", "yes", "on")

# METRICS_EXPORT_INTERVAL_SECONDS: Interval between export cycles in seconds
# Valid range: 1-3600. Default: 60
try:
    METRICS_EXPORT_INTERVAL_SECONDS = int(os.getenv("METRICS_EXPORT_INTERVAL_SECONDS", "60"))
except ValueError:
    METRICS_EXPORT_INTERVAL_SECONDS = 60
if METRICS_EXPORT_INTERVAL_SECONDS < 1:
    METRICS_EXPORT_INTERVAL_SECONDS = 1
elif METRICS_EXPORT_INTERVAL_SECONDS > 3600:
    METRICS_EXPORT_INTERVAL_SECONDS = 3600

# METRICS_EXPORT_MODELS: Optional comma-separated list of model names to export.
# Empty (default) = export metrics for all running models.
METRICS_EXPORT_MODELS_ENV = os.getenv("METRICS_EXPORT_MODELS", "").strip()
if METRICS_EXPORT_MODELS_ENV:
    METRICS_EXPORT_MODELS = [m.strip() for m in METRICS_EXPORT_MODELS_ENV.split(",") if m.strip()]
else:
    METRICS_EXPORT_MODELS = []

# METRICS_EXPORT_RETENTION_DAYS: Delete CSV files older than this many days.
# Default: 7. Valid range: 1-365. Set to 0 to disable automatic cleanup.
try:
    METRICS_EXPORT_RETENTION_DAYS = int(os.getenv("METRICS_EXPORT_RETENTION_DAYS", "7"))
except ValueError:
    METRICS_EXPORT_RETENTION_DAYS = 7
if METRICS_EXPORT_RETENTION_DAYS < 0:
    METRICS_EXPORT_RETENTION_DAYS = 0
elif METRICS_EXPORT_RETENTION_DAYS > 365:
    METRICS_EXPORT_RETENTION_DAYS = 365

# ──────────────────────────────────────────────────────────────────────────────
# llama.cpp platform/backend directory configuration
#
# Global configuration for llama-server directory paths per platform/backend
# combination. This allows per-model selection of platform (windows/linux) and
# backend (vulkan/sycl/openvino) with each combination mapping to a
# specific llama-server directory.
# ──────────────────────────────────────────────────────────────────────────────

# Config file for platform/backend directory mappings
PLATFORM_BACKEND_CONFIG_FILE = BASE_DIR / "webapp" / "data" / ".llama-platform-config.json"

# Default platform/backend combinations (10 total)
PLATFORM_BACKEND_COMBINATIONS = [
    "windows-vulkan",
    "windows-sycl", 
    "windows-openvino",
    "windows-cuda",
    "windows-directml",
    "linux-vulkan",
    "linux-sycl",
    "linux-openvino",
    "linux-cuda",
    "linux-rocm",
]

# Default empty configuration
_DEFAULT_PLATFORM_BACKEND_CONFIG = {combo: "" for combo in PLATFORM_BACKEND_COMBINATIONS}
_DEFAULT_PLATFORM_BACKEND_CONFIG["global_default"] = ""
_DEFAULT_PLATFORM_BACKEND_CONFIG["llama_release"] = ""

# Cache for platform/backend config
_platform_backend_config: dict[str, str] | None = None


def _load_platform_backend_config() -> dict[str, str]:
    """Load platform/backend directory configuration from file."""
    global _platform_backend_config
    if _platform_backend_config is not None:
        return _platform_backend_config
    
    config = _DEFAULT_PLATFORM_BACKEND_CONFIG.copy()
    try:
        if PLATFORM_BACKEND_CONFIG_FILE.exists():
            import json
            with open(PLATFORM_BACKEND_CONFIG_FILE, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            # Merge with defaults, keeping only known keys
            for key in PLATFORM_BACKEND_COMBINATIONS:
                if key in loaded:
                    config[key] = loaded[key]
            # Load global_default if present
            if "global_default" in loaded:
                config["global_default"] = loaded["global_default"]
            # Load the currently-installed llama.cpp release tag if present
            if "llama_release" in loaded:
                config["llama_release"] = loaded["llama_release"]
    except Exception as e:
        log.warning(f"Failed to load platform/backend config: {e}")
    
    _platform_backend_config = config
    return config


def _save_platform_backend_config(config: dict[str, str]) -> None:
    """Save platform/backend directory configuration to file."""
    global _platform_backend_config
    try:
        import json
        # Only save known keys (combinations + global_default + llama_release)
        allowed_keys = PLATFORM_BACKEND_COMBINATIONS + ["global_default", "llama_release"]
        save_config = {k: v for k, v in config.items() if k in allowed_keys}
        with open(PLATFORM_BACKEND_CONFIG_FILE, "w", encoding="utf-8") as f:
            json.dump(save_config, f, indent=2)
        _platform_backend_config = save_config
        log.info("Saved platform/backend config")
    except Exception as e:
        log.error(f"Failed to save platform/backend config: {e}")


def get_platform_backend_dir(platform: str, backend: str) -> str:
    """
    Get the llama-server directory for a platform/backend combination.
    
    Args:
        platform: "windows" or "linux"
        backend: "vulkan", "sycl", or "openvino"
        
    Returns:
        Directory path string, or empty string if not configured
    """
    config = _load_platform_backend_config()
    key = f"{platform}-{backend}"
    return config.get(key, "")


def set_platform_backend_dir(platform: str, backend: str, directory: str) -> None:
    """
    Set the llama-server directory for a platform/backend combination.
    
    Args:
        platform: "windows" or "linux"
        backend: "vulkan", "sycl", or "openvino"
        directory: Directory path (empty string to clear)
    """
    config = _load_platform_backend_config()
    key = f"{platform}-{backend}"
    if key in config:
        config[key] = directory
        _save_platform_backend_config(config)


def get_all_platform_backend_dirs() -> dict[str, str]:
    """Get all platform/backend directory mappings."""
    return _load_platform_backend_config().copy()


def set_all_platform_backend_dirs(dirs: dict[str, str]) -> None:
    """Set all platform/backend directory mappings at once."""
    config = _load_platform_backend_config()
    for key in PLATFORM_BACKEND_COMBINATIONS:
        if key in dirs:
            config[key] = dirs[key]
    # Also handle global_default if provided
    if "global_default" in dirs:
        config["global_default"] = dirs["global_default"]
    _save_platform_backend_config(config)


def get_global_default_platform_backend() -> str:
    """Get the global default platform/backend combination.
    
    Returns:
        The combo key (e.g. "linux-vulkan") or empty string if not set.
    """
    config = _load_platform_backend_config()
    return config.get("global_default", "")


def get_llama_release() -> str:
    """
    Get the currently-installed llama.cpp release tag (e.g. "b12189").
    
    Returns:
        The release tag string, or empty string if not set.
    """
    config = _load_platform_backend_config()
    return config.get("llama_release", "")


def set_llama_release(tag: str) -> None:
    """
    Persist the currently-installed llama.cpp release tag.
    
    Args:
        tag: The release tag string (e.g. "b12189").
    """
    config = _load_platform_backend_config()
    config["llama_release"] = tag
    _save_platform_backend_config(config)


def get_platform_backend_dir(platform: str, backend: str) -> str:
    """
    Get the llama-server directory for a platform/backend combination.
    
    Args:
        platform: "windows" or "linux"
        backend: "vulkan", "sycl", or "openvino"
        
    Returns:
        Directory path string, or empty string if not configured
    """
    config = _load_platform_backend_config()
    # If auto is requested and a global default is set, use the global default
    if platform == "auto" or backend == "auto":
        global_default = config.get("global_default", "")
        if global_default:
            parts = global_default.split(":")
            if len(parts) == 2:
                platform = parts[0]
                backend = parts[1]
    key = f"{platform}-{backend}"
    return config.get(key, "")


def _find_bench_binary_in_dir(bench_dir: Path, name: str) -> Path | None:
    """Find benchmark binary in directory, preferring .exe on Windows/WSL."""
    if WINDOWS or WSL:
        candidate = bench_dir / f"{name}.exe"
        if candidate.exists():
            return candidate
    candidate = bench_dir / name
    if candidate.exists():
        return candidate
    return None


def get_benchmark_binaries(platform: str | None = None, backend: str | None = None) -> dict[str, Path | None]:
    """
    Get benchmark binaries (llama-bench, llama-batched-bench) for a platform/backend combination.
    
    Args:
        platform: "windows" or "linux" (None = use global preference)
        backend: "vulkan", "sycl", "openvino", "cuda", "rocm", "directml" (None = use global preference)
        
    Returns:
        Dictionary with 'llama_bench', 'llama_batched_bench', and 'llama_cli' keys
        mapping to Path objects or None if not found.
    """
    # Track whether platform/backend were explicitly provided (not None)
    explicit_platform = platform is not None
    explicit_backend = backend is not None
    
    # Resolve platform/backend to actual values
    if platform is None or backend is None:
        # Use global default
        config = _load_platform_backend_config()
        global_default = config.get("global_default", "")
        if global_default:
            parts = global_default.split(":")
            if len(parts) == 2:
                platform = platform or parts[0]
                backend = backend or parts[1]
    
    # If still not resolved, fall back to global preference
    if platform is None:
        platform = "linux" if get_effective_binary_preference() else "windows"
    if backend is None:
        # Default backend based on platform
        if platform == "windows":
            backend = "cuda"  # Default to CUDA on Windows
        else:
            backend = "vulkan"  # Default to Vulkan on Linux
    
    # Get the directory for this platform/backend combination
    bench_dir_str = get_platform_backend_dir(platform, backend)
    
    # If no specific directory configured for this platform/backend, fall back to global default directory
    if not bench_dir_str:
        config = _load_platform_backend_config()
        global_default = config.get("global_default", "")
        if global_default:
            parts = global_default.split(":")
            if len(parts) == 2:
                global_platform, global_backend = parts[0], parts[1]
                # Only use global default directory if it matches the requested platform
                if global_platform == platform:
                    bench_dir_str = get_platform_backend_dir(global_platform, global_backend)
    
    # If platform and backend were explicitly requested (not None), ONLY search in the configured directory
    # Do NOT fall back to other backends/platforms
    if explicit_platform and explicit_backend:
        search_dirs = []
        if bench_dir_str:
            bench_dir = Path(bench_dir_str)
            # Convert Windows paths to WSL paths when running in WSL
            bench_dir = _convert_windows_path_to_wsl(bench_dir)
            search_dirs.append(bench_dir)
        # Do NOT add standard search paths - only search the explicitly requested platform/backend
    else:
        # Fallback behavior for auto-detection: search configured dir + standard paths
        # BUT: if global_default is set, respect it and don't search other backends
        config = _load_platform_backend_config()
        global_default = config.get("global_default", "")
        has_global_default = bool(global_default)
        
        search_dirs = []
        
        if bench_dir_str:
            bench_dir = Path(bench_dir_str)
            # Convert Windows paths to WSL paths when running in WSL
            bench_dir = _convert_windows_path_to_wsl(bench_dir)
            search_dirs.append(bench_dir)
        
        # Only add standard search paths if NO global default is configured
        # If global_default is set, respect it and don't search other backends
        if not has_global_default:
            # Add standard search paths
            llama_server_dir_env = os.getenv("LLAMA_SERVER_DIR")
            if llama_server_dir_env:
                search_dirs.append(_convert_windows_path_to_wsl(Path(llama_server_dir_env)))
            
            if WSL and get_effective_binary_preference():
                if LLAMA_SERVER_DIR_LINUX:
                    search_dirs.append(Path(LLAMA_SERVER_DIR_LINUX))
                search_dirs.append(DEFAULT_LINUX_BIN_DIR)
            
            search_dirs.append(BASE_DIR)
    
    # Search for binaries
    llama_bench = None
    llama_batched_bench = None
    llama_cli = None
    
    for search_dir in search_dirs:
        if llama_bench is None:
            llama_bench = _find_bench_binary_in_dir(search_dir, "llama-bench")
        if llama_batched_bench is None:
            llama_batched_bench = _find_bench_binary_in_dir(search_dir, "llama-batched-bench")
        if llama_cli is None:
            llama_cli = _find_bench_binary_in_dir(search_dir, "llama-cli")
        if llama_bench and llama_batched_bench and llama_cli:
            break
    
    return {
        "llama_bench": llama_bench,
        "llama_batched_bench": llama_batched_bench,
        "llama_cli": llama_cli,
    }


# ──────────────────────────────────────────────────────────────────────────────
# Scheduled benchmark configuration
# ──────────────────────────────────────────────────────────────────────────────

# SCHEDULED_BENCHMARK_FILE: Path to the scheduled benchmarks JSON file
SCHEDULED_BENCHMARK_FILE = BASE_DIR / "webapp" / "data" / "scheduled_benchmarks.json"

# SCHEDULED_BENCHMARK_ENABLED: Enable/disable scheduled benchmarks
# Default: true
SCHEDULED_BENCHMARK_ENABLED_STR = os.getenv("SCHEDULED_BENCHMARK_ENABLED", "true").strip().lower()
SCHEDULED_BENCHMARK_ENABLED = SCHEDULED_BENCHMARK_ENABLED_STR in ("true", "1", "yes", "on")

# SCHEDULED_BENCHMARK_MAX_DURATION: Maximum time (seconds) for a scheduled benchmark run
# Valid range: 10-7200 seconds. Default: 3600 seconds (1 hour).
try:
    SCHEDULED_BENCHMARK_MAX_DURATION = int(os.getenv("SCHEDULED_BENCHMARK_MAX_DURATION", "3600"))
except ValueError:
    SCHEDULED_BENCHMARK_MAX_DURATION = 3600
if SCHEDULED_BENCHMARK_MAX_DURATION < 10:
    SCHEDULED_BENCHMARK_MAX_DURATION = 10
elif SCHEDULED_BENCHMARK_MAX_DURATION > 7200:
    SCHEDULED_BENCHMARK_MAX_DURATION = 7200

# ──────────────────────────────────────────────────────────────────────────────
# Scheduled benchmark notification configuration
# ──────────────────────────────────────────────────────────────────────────────

# SCHEDULED_BENCHMARK_NOTIFICATIONS_ENABLED: Enable/disable notifications for scheduled benchmarks
# Default: false
SCHEDULED_BENCHMARK_NOTIFICATIONS_ENABLED_STR = os.getenv("SCHEDULED_BENCHMARK_NOTIFICATIONS_ENABLED", "false").strip().lower()
SCHEDULED_BENCHMARK_NOTIFICATIONS_ENABLED = SCHEDULED_BENCHMARK_NOTIFICATIONS_ENABLED_STR in ("true", "1", "yes", "on")

# SCHEDULED_BENCHMARK_WEBHOOK_URL: Webhook URL for notifications (Discord, Slack, generic)
# Supports Discord and Slack webhook formats automatically detected
# Default: empty (disabled)
SCHEDULED_BENCHMARK_WEBHOOK_URL = os.getenv("SCHEDULED_BENCHMARK_WEBHOOK_URL", "").strip()

# SCHEDULED_BENCHMARK_NOTIFY_ON_START: Send notification when benchmark starts
# Default: true
SCHEDULED_BENCHMARK_NOTIFY_ON_START_STR = os.getenv("SCHEDULED_BENCHMARK_NOTIFY_ON_START", "true").strip().lower()
SCHEDULED_BENCHMARK_NOTIFY_ON_START = SCHEDULED_BENCHMARK_NOTIFY_ON_START_STR in ("true", "1", "yes", "on")

# SCHEDULED_BENCHMARK_NOTIFY_ON_COMPLETE: Send notification when benchmark completes successfully
# Default: true
SCHEDULED_BENCHMARK_NOTIFY_ON_COMPLETE_STR = os.getenv("SCHEDULED_BENCHMARK_NOTIFY_ON_COMPLETE", "true").strip().lower()
SCHEDULED_BENCHMARK_NOTIFY_ON_COMPLETE = SCHEDULED_BENCHMARK_NOTIFY_ON_COMPLETE_STR in ("true", "1", "yes", "on")

# SCHEDULED_BENCHMARK_NOTIFY_ON_FAILURE: Send notification when benchmark fails
# Default: true
SCHEDULED_BENCHMARK_NOTIFY_ON_FAILURE_STR = os.getenv("SCHEDULED_BENCHMARK_NOTIFY_ON_FAILURE", "true").strip().lower()
SCHEDULED_BENCHMARK_NOTIFY_ON_FAILURE = SCHEDULED_BENCHMARK_NOTIFY_ON_FAILURE_STR in ("true", "1", "yes", "on")

# SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS: Retention period for scheduled benchmark execution history
# Valid range: 1-365 days. Default: 30 days. Set to 0 to disable cleanup.
try:
    SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS = int(os.getenv("SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS", "30"))
except ValueError:
    SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS = 30
if SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS < 0:
    SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS = 0
elif SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS > 365:
    SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS = 365

# SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE: Maximum number of execution history entries per schedule
# Valid range: 1-1000. Default: 50
try:
    SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE = int(os.getenv("SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE", "50"))
except ValueError:
    SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE = 50
if SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE < 1:
    SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE = 1
elif SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE > 1000:
    SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE = 1000


# ──────────────────────────────────────────────────────────────────────────────
# Scheduled benchmark helper functions
# ──────────────────────────────────────────────────────────────────────────────

import threading

_scheduled_benchmarks_lock = threading.Lock()

def load_scheduled_benchmarks() -> dict:
    """Load scheduled benchmarks from JSON file."""
    with _scheduled_benchmarks_lock:
        if not SCHEDULED_BENCHMARK_FILE.exists():
            return {}
        try:
            with open(SCHEDULED_BENCHMARK_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        except (json.JSONDecodeError, IOError) as e:
            log.warning(f"Failed to load scheduled_benchmarks.json: {e}")
            return {}


def save_scheduled_benchmarks(benchmarks: dict) -> None:
    """Save scheduled benchmarks to JSON file."""
    with _scheduled_benchmarks_lock:
        try:
            with open(SCHEDULED_BENCHMARK_FILE, "w", encoding="utf-8") as f:
                json.dump(benchmarks, f, indent=2)
        except IOError as e:
            log.error(f"Failed to save scheduled_benchmarks.json: {e}")
            raise


def validate_schedule_time(run_at: str, schedule_type: str) -> tuple[bool, str]:
    """
    Validate a schedule time.
    
    Args:
        run_at: ISO 8601 datetime string for 'once', or cron expression for recurring
        schedule_type: 'once', 'daily', 'weekly', 'monthly'
        
    Returns:
        Tuple of (is_valid, error_message)
    """
    from datetime import datetime, timezone
    
    now = datetime.now(timezone.utc)
    
    if schedule_type == "once":
        try:
            run_dt = datetime.fromisoformat(run_at.replace('Z', '+00:00'))
            if run_dt.tzinfo is None:
                run_dt = run_dt.replace(tzinfo=timezone.utc)
            if run_dt <= now:
                return False, "run_at time must be in the future"
            # Limit to 1 year in the future
            max_future = now.replace(year=now.year + 1)
            if run_dt > max_future:
                return False, "run_at time cannot be more than 1 year in the future"
            return True, ""
        except ValueError:
            return False, "Invalid run_at format. Use ISO 8601 format (e.g., 2026-12-08T14:30:00Z)"
    
    elif schedule_type in ("daily", "weekly", "monthly"):
        # For recurring schedules, validate cron-like format or time-of-day
        # Accept formats: 
        #   daily: "HH:MM"
        #   weekly: "DAY HH:MM" where DAY is Mon,Tue,Wed,Thu,Fri,Sat,Sun or 0-6
        #   monthly: "DD HH:MM" where DD is 1-31
        #   or full cron expression (5 fields)
        try:
            # Try parsing as simple time "HH:MM" (daily only)
            time_parts = run_at.split(":")
            if len(time_parts) == 2 and schedule_type == "daily":
                hour = int(time_parts[0])
                minute = int(time_parts[1])
                if not (0 <= hour <= 23 and 0 <= minute <= 59):
                    return False, "Invalid time format. Use HH:MM (00:00-23:59)"
                return True, ""
            
            # Try parsing as "DAY HH:MM" for weekly
            if schedule_type == "weekly":
                parts = run_at.split()
                if len(parts) == 2:
                    day_str, time_str = parts
                    # Validate time
                    hour, minute = map(int, time_str.split(":"))
                    if not (0 <= hour <= 23 and 0 <= minute <= 59):
                        return False, "Invalid time format. Use HH:MM (00:00-23:59)"
                    # Validate day
                    day_map = {"mon": 0, "tue": 1, "wed": 2, "thu": 3, "fri": 4, "sat": 5, "sun": 6}
                    if day_str.lower() not in day_map:
                        try:
                            day_num = int(day_str)
                            if not (0 <= day_num <= 6):
                                return False, "Invalid day. Use Mon-Sun or 0-6"
                        except ValueError:
                            return False, "Invalid day. Use Mon-Sun or 0-6"
                    return True, ""
            
            # Try parsing as "DD HH:MM" for monthly
            if schedule_type == "monthly":
                parts = run_at.split()
                if len(parts) == 2:
                    day_str, time_str = parts
                    # Validate time
                    hour, minute = map(int, time_str.split(":"))
                    if not (0 <= hour <= 23 and 0 <= minute <= 59):
                        return False, "Invalid time format. Use HH:MM (00:00-23:59)"
                    # Validate day (1-31)
                    try:
                        day_num = int(day_str)
                        if not (1 <= day_num <= 31):
                            return False, "Invalid day. Use 1-31"
                    except ValueError:
                        return False, "Invalid day. Use 1-31"
                    return True, ""
            
            # Otherwise treat as cron expression (5 fields)
            cron_parts = run_at.split()
            if len(cron_parts) == 5:
                # Basic cron validation - could be more thorough
                return True, ""
            
            if schedule_type == "daily":
                return False, "Invalid schedule format. Use HH:MM or 5-field cron expression"
            elif schedule_type == "weekly":
                return False, "Invalid schedule format. Use 'DAY HH:MM' (e.g., 'Mon 14:30') or 5-field cron expression"
            elif schedule_type == "monthly":
                return False, "Invalid schedule format. Use 'DD HH:MM' (e.g., '15 14:30') or 5-field cron expression"
        except (ValueError, IndexError):
            if schedule_type == "daily":
                return False, "Invalid schedule format. Use HH:MM or 5-field cron expression"
            elif schedule_type == "weekly":
                return False, "Invalid schedule format. Use 'DAY HH:MM' (e.g., 'Mon 14:30') or 5-field cron expression"
            elif schedule_type == "monthly":
                return False, "Invalid schedule format. Use 'DD HH:MM' (e.g., '15 14:30') or 5-field cron expression"
    
    return False, f"Invalid schedule_type: {schedule_type}"


# ──────────────────────────────────────────────────────────────────────────────
# Remote configuration support
class Config:
    """Configuration for local mode."""

    def __init__(self) -> None:
        self._load()

    def _load(self) -> None:
        """Load configuration from environment variables."""
        pass

    @property
    def is_remote_mode(self) -> bool:
        """Always returns False since remote mode is removed."""
        return False

    @property
    def remote_url(self) -> str:
        """Return empty string since remote mode is removed."""
        return ""
