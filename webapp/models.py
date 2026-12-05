#!/usr/bin/env python3
"""
Model management: caching, filesystem scanning, port assignment, and persistence.

This module maintains the in-memory model registry with thread-safe access.
"""

from __future__ import annotations

import json
import logging
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

from webapp.config import BASE_DIR, DEFAULTS, MODELS_DIR, MODELS_JSON, normalize_path_for_binary, resolve_model_path
from webapp.logit_bias import DEFAULT_OVERTHINKING_WORDS

# Thread-safe in-memory model cache
_models: dict[str, dict[str, Any]] = {}
_models_lock = threading.Lock()

log = logging.getLogger("llamaweb")


# ──────────────────────────────────────────────────────────────────────────────
# Exceptions
# ──────────────────────────────────────────────────────────────────────────────

class InvalidModeError(Exception):
    """Raised when attempting to use registry operations not supported in local mode."""
    
    def __init__(self, operation: str):
        super().__init__(
            f"Cannot perform '{operation}' via registry. "
            "Use processes module for local mode operations."
        )
        self.operation = operation


# ──────────────────────────────────────────────────────────────────────────────
# Model Data Class
# ──────────────────────────────────────────────────────────────────────────────

@dataclass
class Model:
    """Represents a model configuration."""
    name: str
    repo: str = ""
    filename: str = ""
    model_path: str = ""
    expected_size: int = 0
    port: int = 0
    threads: int = 16
    threads_batch: int = 22
    timeout: int = 3600
    mlock: bool = True
    flash_attn: str = "off"
    no_mmap: bool = True
    parallel: int = 4
    ubatch_size: int = 512
    file_exists: bool = False
    file_size_gb: Optional[float] = None
    # Agent/Tool parameters
    jinja: bool = True
    reasoning_preserve: bool = True
    # CPU-only optimizations
    gpu_layers: int = 0
    device: str = ""
    cpu_moe: bool = False
    n_cpu_moe: int = 0
    moe_cache_mib: int = 0
    cache_type_k: str = "f16"
    cache_type_v: str = "f16"
    numa: bool = True
    numa_value: str = "distribute"
    cpu_affinity: str = "auto"
    cpu_strict: bool = False
    batch_size: int = 512
    ctx_size: int = 4096
    # YaRN RoPE scaling
    rope_freq_base: float = 10000.0
    rope_freq_scale: float = 1.0
    rope_scaling_type: str = "none"
    rope_scale: float = 1.0
    yarn_orig_ctx: int = 0
    yarn_ext_factor: float = -1.0
    yarn_attn_factor: float = 1.0
    yarn_beta_slow: float = 1.0
    yarn_beta_fast: float = 32.0
    # Speculative decoding
    spec_type: str = "none"
    spec_draft_model: str = ""
    spec_draft_hf_repo: str = ""
    spec_draft_n_max: int = 3
    spec_draft_n_min: int = 0
    spec_draft_p_split: float = 0.10
    spec_draft_p_min: float = 0.00
    spec_draft_ngl: str = "auto"
    spec_draft_temp: float = 0.0
    spec_draft_top_p: float = 1.0
    spec_draft_min_p: float = 0.0
    spec_draft_typical: float = 1.0
    spec_ngram_size_n: int = 12
    spec_ngram_size_m: int = 48
    spec_ngram_min_hits: int = 1
    # Ngram-mod parameters
    spec_ngram_mod_n_match: int = 24
    spec_ngram_mod_n_min: int = 48
    spec_ngram_mod_n_max: int = 64
    # Draft model KV cache type
    spec_draft_type_k: str = "f16"
    spec_draft_type_v: str = "f16"
    # Warmup
    warmup_enabled: bool = False
    warmup_message: str = "Hello"
    warmup_max_tokens: int = 10
    # User ratings and comments
    comment: str = ""
    rating_speed: int = 0
    rating_coding: int = 0
    # Speculative decoding model flag
    speculative_decoding_model: bool = False
    # Slot KV Cache Persistence
    slot_save_path: str = ""
    cache_reuse: int = 4096
    keep: int = 0
    swa_full: bool = False
    # Logging
    log_verbosity: int = 3
    # Chat template
    chat_template_file: str = ""
    # Custom model start parameter string
    custom_model_start_param: str = ""
    # Multimodal projector parameters
    mmproj: str = ""
    mmproj_auto: bool = True
    mmproj_offload: bool = True
    # Generation / Sampling parameters
    use_generation_params: bool = True
    temperature: float = 0.7
    top_k: int = 40
    top_p: float = 0.9
    min_p: float = 0.05
    repeat_penalty: float = 1.1
    presence_penalty: float = 0.0
    reasoning: str = "auto"
    reasoning_effort: str = "default"
    reasoning_budget: int = -1
    reasoning_budget_message: str = ""
    # Overthinking logit penalty
    overthinking_penalty_enabled: bool = False
    overthinking_penalty_words: List[str] = None
    overthinking_penalty_bias: float = -2.0
    logit_bias: str = ""
    overthinking_penalty_cache: Optional[Dict] = None
    # llama.cpp platform and backend selection
    llama_cpp_platform: str = "auto"
    llama_cpp_backend: str = "auto"
    # Mnemonic Proxy configuration
    mnemonic_proxy_enabled: bool = False
    mnemonic_proxy_port: int = 8096
    mnemonic_proxy_data_dir: str = ""
    mnemonic_proxy_slot_dir: str = ""
    mnemonic_proxy_tokenizer_path: str = ""
    mnemonic_proxy_config_override: Optional[Dict] = None
    mnemonic_proxy_mcp_enabled: bool = False
    mnemonic_proxy_mcp_port: int = 8133

    def __post_init__(self):
        # Initialize list fields that default to None
        if self.overthinking_penalty_words is None:
            from webapp.logit_bias import DEFAULT_OVERTHINKING_WORDS
            self.overthinking_penalty_words = list(DEFAULT_OVERTHINKING_WORDS)

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "Model":
        """Create a Model instance from a dictionary."""
        # Handle overthinking_penalty_words specially
        overthinking_words = data.get("overthinking_penalty_words")
        if overthinking_words is not None and not isinstance(overthinking_words, list):
            overthinking_words = list(overthinking_words)
        
        return cls(
            name=data.get("name", ""),
            repo=data.get("repo", ""),
            filename=data.get("filename", ""),
            model_path=data.get("model_path", ""),
            expected_size=data.get("expected_size", 0),
            port=data.get("port", 0),
            threads=data.get("threads", 16),
            threads_batch=data.get("threads_batch", 22),
            timeout=data.get("timeout", 3600),
            mlock=data.get("mlock", True),
            flash_attn=data.get("flash_attn", "off"),
            no_mmap=data.get("no_mmap", True),
            parallel=data.get("parallel", 4),
            ubatch_size=data.get("ubatch_size", 512),
            file_exists=data.get("file_exists", False),
            file_size_gb=data.get("file_size_gb"),
            # Agent/Tool parameters
            jinja=data.get("jinja", True),
            reasoning_preserve=data.get("reasoning_preserve", True),
            # CPU-only optimizations
            gpu_layers=data.get("gpu_layers", 0),
            device=data.get("device", ""),
            cpu_moe=data.get("cpu_moe", False),
            n_cpu_moe=data.get("n_cpu_moe", 0),
            moe_cache_mib=data.get("moe_cache_mib", 0),
            cache_type_k=data.get("cache_type_k", "f16"),
            cache_type_v=data.get("cache_type_v", "f16"),
            numa=data.get("numa", True),
            numa_value=data.get("numa_value", "distribute"),
            cpu_affinity=data.get("cpu_affinity", "auto"),
            cpu_strict=data.get("cpu_strict", False),
            batch_size=data.get("batch_size", 512),
            ctx_size=data.get("ctx_size", 4096),
            # YaRN RoPE scaling
            rope_freq_base=data.get("rope_freq_base", 10000.0),
            rope_freq_scale=data.get("rope_freq_scale", 1.0),
            rope_scaling_type=data.get("rope_scaling_type", "none"),
            rope_scale=data.get("rope_scale", 1.0),
            yarn_orig_ctx=data.get("yarn_orig_ctx", 0),
            yarn_ext_factor=data.get("yarn_ext_factor", -1.0),
            yarn_attn_factor=data.get("yarn_attn_factor", 1.0),
            yarn_beta_slow=data.get("yarn_beta_slow", 1.0),
            yarn_beta_fast=data.get("yarn_beta_fast", 32.0),
            # Speculative decoding
            spec_type=data.get("spec_type", "none"),
            spec_draft_model=data.get("spec_draft_model", ""),
            spec_draft_hf_repo=data.get("spec_draft_hf_repo", ""),
            spec_draft_n_max=data.get("spec_draft_n_max", 3),
            spec_draft_n_min=data.get("spec_draft_n_min", 0),
            spec_draft_p_split=data.get("spec_draft_p_split", 0.10),
            spec_draft_p_min=data.get("spec_draft_p_min", 0.00),
            spec_draft_ngl=data.get("spec_draft_ngl", "auto"),
            spec_draft_temp=data.get("spec_draft_temp", 0.0),
            spec_draft_top_p=data.get("spec_draft_top_p", 1.0),
            spec_draft_min_p=data.get("spec_draft_min_p", 0.0),
            spec_draft_typical=data.get("spec_draft_typical", 1.0),
            spec_ngram_size_n=data.get("spec_ngram_size_n", 12),
            spec_ngram_size_m=data.get("spec_ngram_size_m", 48),
            spec_ngram_min_hits=data.get("spec_ngram_min_hits", 1),
            # Ngram-mod parameters
            spec_ngram_mod_n_match=data.get("spec_ngram_mod_n_match", 24),
            spec_ngram_mod_n_min=data.get("spec_ngram_mod_n_min", 48),
            spec_ngram_mod_n_max=data.get("spec_ngram_mod_n_max", 64),
            # Draft model KV cache type
            spec_draft_type_k=data.get("spec_draft_type_k", "f16"),
            spec_draft_type_v=data.get("spec_draft_type_v", "f16"),
            # Warmup
            warmup_enabled=data.get("warmup_enabled", False),
            warmup_message=data.get("warmup_message", "Hello"),
            warmup_max_tokens=data.get("warmup_max_tokens", 10),
            # User ratings and comments
            comment=data.get("comment", ""),
            rating_speed=data.get("rating_speed", 0),
            rating_coding=data.get("rating_coding", 0),
            # Speculative decoding model flag
            speculative_decoding_model=data.get("speculative_decoding_model", False),
            # Slot KV Cache Persistence
            slot_save_path=data.get("slot_save_path", ""),
            cache_reuse=data.get("cache_reuse", 4096),
            keep=data.get("keep", 0),
            swa_full=data.get("swa_full", False),
            # Logging
            log_verbosity=data.get("log_verbosity", 3),
            # Chat template
            chat_template_file=data.get("chat_template_file", ""),
            # Custom model start parameter string
            custom_model_start_param=data.get("custom_model_start_param", ""),
            # Multimodal projector parameters
            mmproj=data.get("mmproj", ""),
            mmproj_auto=data.get("mmproj_auto", True),
            mmproj_offload=data.get("mmproj_offload", True),
            # Generation / Sampling parameters
            use_generation_params=data.get("use_generation_params", True),
            temperature=data.get("temperature", 0.7),
            top_k=data.get("top_k", 40),
            top_p=data.get("top_p", 0.9),
            min_p=data.get("min_p", 0.05),
            repeat_penalty=data.get("repeat_penalty", 1.1),
            presence_penalty=data.get("presence_penalty", 0.0),
            reasoning=data.get("reasoning", "auto"),
            reasoning_effort=data.get("reasoning_effort", "default"),
            reasoning_budget=data.get("reasoning_budget", -1),
            reasoning_budget_message=data.get("reasoning_budget_message", ""),
            # Overthinking logit penalty
            overthinking_penalty_enabled=data.get("overthinking_penalty_enabled", False),
            overthinking_penalty_words=list(data["overthinking_penalty_words"]) if data.get("overthinking_penalty_words") is not None else list(DEFAULT_OVERTHINKING_WORDS),
            overthinking_penalty_bias=data.get("overthinking_penalty_bias", -2.0),
            logit_bias=data.get("logit_bias", ""),
            overthinking_penalty_cache=data.get("overthinking_penalty_cache"),
            # llama.cpp platform and backend selection
            llama_cpp_platform=data.get("llama_cpp_platform", "auto"),
            llama_cpp_backend=data.get("llama_cpp_backend", "auto"),
            # Mnemonic Proxy configuration
            mnemonic_proxy_enabled=data.get("mnemonic_proxy", {}).get("enabled", False),
            mnemonic_proxy_port=data.get("mnemonic_proxy", {}).get("port", 8096),
            mnemonic_proxy_data_dir=data.get("mnemonic_proxy", {}).get("data_dir", ""),
            mnemonic_proxy_slot_dir=data.get("mnemonic_proxy", {}).get("slot_dir", ""),
            mnemonic_proxy_tokenizer_path=data.get("mnemonic_proxy", {}).get("tokenizer_path", ""),
            mnemonic_proxy_config_override=data.get("mnemonic_proxy", {}).get("config_override"),
            mnemonic_proxy_mcp_enabled=data.get("mnemonic_proxy", {}).get("mcp_enabled", False),
            mnemonic_proxy_mcp_port=data.get("mnemonic_proxy", {}).get("mcp_port", 8133),
        )


# ──────────────────────────────────────────────────────────────────────────────
# Model Registry
# ──────────────────────────────────────────────────────────────────────────────

class ModelRegistry:
    """
    Model registry for local mode filesystem-based model management.
    """

    def __init__(self, config):
        """
        Initialize the ModelRegistry.
        
        Args:
            config: Config object
        """
        self._config = config
    
    @property
    def is_remote_mode(self) -> bool:
        """Always returns False since remote mode is removed."""
        return False
    
    def list_models(self) -> list[Model]:
        """
        List all models.
        
        Returns:
            List of Model objects from the local cache.
        """
        # Local mode: return from local cache
        with _models_lock:
            models = []
            for name, meta in _models.items():
                model = Model.from_dict({**meta, "name": name})
                models.append(model)
            return models
    
    def load_model(self, name: str) -> bool:
        """
        Load a model. In local mode, this raises InvalidModeError.
        Use processes module for local model loading.
        
        Args:
            name: Model name to load
            
        Returns:
            True if successful
            
        Raises:
            InvalidModeError: Always raised in local mode (use processes module for local mode)
        """
        raise InvalidModeError("load_model via registry - use processes module for local mode")
    
    def unload_model(self, name: str) -> bool:
        """
        Unload a model. In local mode, this raises InvalidModeError.
        Use processes module for local model unloading.
        
        Args:
            name: Model name to unload
            
        Returns:
            True if successful
            
        Raises:
            InvalidModeError: Always raised in local mode (use processes module for local mode)
        """
        raise InvalidModeError("unload_model via registry - use processes module for local mode")
    
    def get_model(self, name: str) -> Optional[Model]:
        """
        Get a specific model by name.
        
        Args:
            name: Model name to retrieve
            
        Returns:
            Model object if found, None otherwise
        """
        with _models_lock:
            meta = _models.get(name)
            if meta:
                return Model.from_dict({**meta, "name": name})
            return None
    
    def close(self) -> None:
        """Close the registry and release resources."""
        if self._remote_client:
            self._remote_client.close()


def add_model_entry(
    name: str,
    repo: str,
    filename: str,
    expected_size: int,
    port: int,
    threads: int = 16,
    threads_batch: int = 22,
    timeout: int = 3600,
    mlock: bool = True,
    flash_attn: str = "off",
    no_mmap: bool = True,
    parallel: int = 4,
    ubatch_size: int = 512,
    # Agent/Tool parameters
    jinja: bool = True,
    reasoning_preserve: bool = True,
    # CPU-only optimizations
    gpu_layers: int = 0,
    device: str = "",
    cpu_moe: bool = False,
    n_cpu_moe: int = 0,
    moe_cache_mib: int = 0,
    cache_type_k: str = "f16",
    cache_type_v: str = "f16",
    numa: bool = True,
    numa_value: str = "distribute",
    cpu_affinity: str = "auto",
    cpu_strict: bool = False,
    batch_size: int = 512,
    ctx_size: int = 131072,
    rope_freq_base: float = 10000.0,
    rope_freq_scale: float = 1.0,
    rope_scaling_type: str = "none",
    rope_scale: float = 1.0,
    yarn_orig_ctx: int = 0,
    yarn_ext_factor: float = -1.0,
    yarn_attn_factor: float = 1.0,
    yarn_beta_slow: float = 1.0,
    yarn_beta_fast: float = 32.0,
    # Speculative decoding parameters
    spec_type: str = "none",
    spec_draft_model: str = "",
    spec_draft_hf_repo: str = "",
    spec_draft_n_max: int = 3,
    spec_draft_n_min: int = 0,
    spec_draft_p_split: float = 0.10,
    spec_draft_p_min: float = 0.00,
    spec_draft_ngl: str = "auto",
    spec_draft_temp: float = 0.0,
    spec_draft_top_p: float = 1.0,
    spec_draft_min_p: float = 0.0,
    spec_draft_typical: float = 1.0,
    spec_ngram_size_n: int = 12,
    spec_ngram_size_m: int = 48,
    spec_ngram_min_hits: int = 1,
    # Ngram-mod parameters
    spec_ngram_mod_n_match: int = 24,
    spec_ngram_mod_n_min: int = 48,
    spec_ngram_mod_n_max: int = 64,
    # Draft model KV cache type
    spec_draft_type_k: str = "f16",
    spec_draft_type_v: str = "f16",
    # Warmup parameters
    warmup_enabled: bool = False,
    warmup_message: str = "Hello",
    warmup_max_tokens: int = 10,
    # Slot KV Cache Persistence
    slot_save_path: str = "",
    cache_reuse: int = 32768,
    keep: int = 32768,
    swa_full: bool = False,
    log_verbosity: int = 4,
    # Network
    reuse_port: bool = True,
    # Chat template
    chat_template_file: str = "",
    # Multimodal projector parameters
    mmproj: str = "",
    mmproj_auto: bool = True,
    mmproj_offload: bool = True,
    # Custom HTTP Header for Kilo Code Config
    custom_header_key: str = "",
    custom_header_value: str = "",
    # Generation / Sampling parameters
    use_generation_params: bool = False,
    temperature: float = 0.7,
    top_k: int = 40,
    top_p: float = 0.9,
    min_p: float = 0.05,
    repeat_penalty: float = 1.1,
    presence_penalty: float = 0.0,
    reasoning: str = "auto",
    reasoning_effort: str = "default",
    reasoning_budget: int = -1,
    reasoning_budget_message: str = "",
    # Overthinking logit penalty
    overthinking_penalty_enabled: bool = False,
    overthinking_penalty_words: Optional[list[str]] = None,
    overthinking_penalty_bias: float = -2.0,
    # Intel/AMD GPU Options
    sycl: bool = False,
    grp_attn: bool = False,
    grp_attn_n: int = 8,
    # Mnemonic Proxy configuration
    mnemonic_proxy_enabled: bool = False,
    mnemonic_proxy_port: int = 8096,
    mnemonic_proxy_data_dir: str = "",
    mnemonic_proxy_slot_dir: str = "",
    mnemonic_proxy_tokenizer_path: str = "",
    mnemonic_proxy_config_override: Optional[dict] = None,
    mnemonic_proxy_mcp_enabled: bool = False,
    mnemonic_proxy_mcp_port: int = 8133,
    # llama.cpp platform and backend selection
    llama_cpp_platform: str = "auto",  # "auto", "windows", "linux"
    llama_cpp_backend: str = "auto",   # "auto", "vulkan", "sycl", "openvino"
) -> bool:
    """Add a new model entry to models.json and reserve directory."""
    try:
        models = get_models()
        # Case-insensitive check for existing model
        if any(k.lower() == name.lower() for k in models):
            return False  # already exists
        # Ensure model directory exists
        model_dir = MODELS_DIR / name.lower().replace(" ", "-")
        model_dir.mkdir(parents=True, exist_ok=True)
        model_path = model_dir / filename
        # Try to make path relative to BASE_DIR, fall back to absolute path
        try:
            rel_path = model_path.relative_to(BASE_DIR)
        except ValueError:
            # Model is outside BASE_DIR, store absolute path
            rel_path = model_path
        models[name] = {
            "model_path": str(rel_path),
            "repo": repo,
            "filename": filename,
            "expected_size": expected_size,
            "port": port,
            "threads": threads,
            "threads_batch": threads_batch,
            "timeout": timeout,
            "mlock": mlock,
            "flash_attn": flash_attn,
            "no_mmap": no_mmap,
            "parallel": parallel,
            "ubatch_size": ubatch_size,
            # Agent/Tool parameters
            "jinja": jinja,
            "reasoning_preserve": reasoning_preserve,
            # CPU-only optimizations
            "gpu_layers": gpu_layers,
            "device": device,
            "cpu_moe": cpu_moe,
            "n_cpu_moe": n_cpu_moe,
            "moe_cache_mib": moe_cache_mib,
            "cache_type_k": cache_type_k,
            "cache_type_v": cache_type_v,
            "numa": numa,
            "numa_value": numa_value,
            "cpu_affinity": cpu_affinity,
            "cpu_strict": cpu_strict,
            "batch_size": batch_size,
            "ctx_size": ctx_size,
            "rope_freq_base": rope_freq_base,
            "rope_freq_scale": rope_freq_scale,
            "rope_scaling_type": rope_scaling_type,
            "rope_scale": rope_scale,
            "yarn_orig_ctx": yarn_orig_ctx,
            "yarn_ext_factor": yarn_ext_factor,
            "yarn_attn_factor": yarn_attn_factor,
            "yarn_beta_slow": yarn_beta_slow,
            "yarn_beta_fast": yarn_beta_fast,
            # Speculative decoding parameters
            "spec_type": spec_type,
            "spec_draft_model": spec_draft_model,
            "spec_draft_hf_repo": spec_draft_hf_repo,
            "spec_draft_n_max": spec_draft_n_max,
            "spec_draft_n_min": spec_draft_n_min,
            "spec_draft_p_split": spec_draft_p_split,
            "spec_draft_p_min": spec_draft_p_min,
            "spec_draft_ngl": spec_draft_ngl,
            "spec_draft_temp": spec_draft_temp,
            "spec_draft_top_p": spec_draft_top_p,
            "spec_draft_min_p": spec_draft_min_p,
            "spec_draft_typical": spec_draft_typical,
            "spec_ngram_size_n": spec_ngram_size_n,
            "spec_ngram_size_m": spec_ngram_size_m,
            "spec_ngram_min_hits": spec_ngram_min_hits,
            # Ngram-mod parameters
            "spec_ngram_mod_n_match": spec_ngram_mod_n_match,
            "spec_ngram_mod_n_min": spec_ngram_mod_n_min,
            "spec_ngram_mod_n_max": spec_ngram_mod_n_max,
            # Draft model KV cache type
            "spec_draft_type_k": spec_draft_type_k,
            "spec_draft_type_v": spec_draft_type_v,
            # Warmup parameters
            "warmup_enabled": warmup_enabled,
            "warmup_message": warmup_message,
            "warmup_max_tokens": warmup_max_tokens,
            # Slot KV Cache Persistence
            "slot_save_path": slot_save_path.replace("<model name>", name) if slot_save_path else DEFAULTS["slot_save_path"].replace("<model name>", name),
            "cache_reuse": cache_reuse,
            "keep": keep,
            "swa_full": swa_full,
            "log_verbosity": log_verbosity,
            # Network
            "reuse_port": reuse_port,
            # Chat template
            "chat_template_file": chat_template_file,
            # Multimodal projector parameters
            "mmproj": mmproj,
            "mmproj_auto": mmproj_auto,
            "mmproj_offload": mmproj_offload,
            # Custom HTTP Header for Kilo Code Config
            "custom_header_key": custom_header_key,
            "custom_header_value": custom_header_value,
            # Generation / Sampling parameters
            "use_generation_params": use_generation_params,
            "temperature": temperature,
            "top_k": top_k,
            "top_p": top_p,
            "min_p": min_p,
            "repeat_penalty": repeat_penalty,
            "presence_penalty": presence_penalty,
            "reasoning": reasoning,
            "reasoning_effort": reasoning_effort,
            "reasoning_budget": reasoning_budget,
            "reasoning_budget_message": reasoning_budget_message,
            # Overthinking logit penalty
            "overthinking_penalty_enabled": overthinking_penalty_enabled,
            "overthinking_penalty_words": list(overthinking_penalty_words) if overthinking_penalty_words is not None else list(DEFAULTS["overthinking_penalty_words"]),
            "overthinking_penalty_bias": overthinking_penalty_bias,
            "logit_bias": "",
            # User rating fields
            "comment": "",
            "rating_speed": 0,
            "rating_coding": 0,
            # Intel/AMD GPU Options
            "sycl": sycl,
            "grp_attn": grp_attn,
            "grp_attn_n": grp_attn_n,
            # Mnemonic Proxy configuration
            "mnemonic_proxy": {
                "enabled": mnemonic_proxy_enabled,
                "port": mnemonic_proxy_port,
                "data_dir": mnemonic_proxy_data_dir,
                "slot_dir": mnemonic_proxy_slot_dir.replace("<model name>", name) if mnemonic_proxy_slot_dir else DEFAULTS["mnemonic_proxy"]["slot_dir"].replace("<model name>", name),
                "tokenizer_path": mnemonic_proxy_tokenizer_path,
                "config_override": mnemonic_proxy_config_override or DEFAULTS["mnemonic_proxy"]["config_override"],
                "mcp_enabled": mnemonic_proxy_mcp_enabled,
                "mcp_port": mnemonic_proxy_mcp_port,
            },
            # llama.cpp platform and backend selection
            "llama_cpp_platform": llama_cpp_platform,
            "llama_cpp_backend": llama_cpp_backend,
        }
        save_models(models)
        return True
    except Exception:
        log.exception("Failed to add model %s", name)
        return False


def delete_model_entry(name: str, delete_files: bool = False) -> bool:
    """Remove model from models.json and optionally delete its files."""
    try:
        models = get_models()
        # Normalize name for lookup (lowercase + spaces to hyphens)
        normalized_name = name.lower().replace(" ", "-")
        model_key = None
        for k in models:
            if k.lower().replace(" ", "-") == normalized_name:
                model_key = k
                break
        if model_key is None:
            return False
        meta = models[model_key]
        if delete_files:
            model_path_str = meta.get("model_path", "")
            if model_path_str:
                model_path = resolve_model_path(model_path_str)
                if model_path.exists():
                    model_path.unlink()
                # Optionally remove directory if empty
                model_dir = model_path.parent
                try:
                    if model_dir.exists() and not any(model_dir.iterdir()):
                        model_dir.rmdir()
                except Exception:
                    pass
        
        # Clean up metrics export CSV file for this model
        # CSV files are stored in BASE_DIR/metrics_exports/{safe_name}_metrics.csv
        # where safe_name = model_key.replace('/', '_').replace(' ', '_') (matching exporter)
        try:
            csv_dir = BASE_DIR / "metrics_exports"
            safe_name = model_key.replace('/', '_').replace(' ', '_')
            csv_path = csv_dir / f"{safe_name}_metrics.csv"
            if csv_path.exists():
                csv_path.unlink()
                log.info(f"Deleted metrics export CSV for model '{model_key}': {csv_path}")
            # Remove metrics_exports directory if empty
            try:
                if csv_dir.exists() and not any(csv_dir.iterdir()):
                    csv_dir.rmdir()
                    log.info(f"Removed empty metrics_exports directory: {csv_dir}")
            except Exception:
                pass
        except Exception as e:
            log.warning(f"Failed to clean up metrics export CSV for model '{model_key}': {e}")
        
        del models[model_key]
        save_models(models)
        # Refresh the in-memory cache
        load_models_cache()
        return True
    except Exception:
        log.exception("Failed to delete model %s", name)
        return False


def get_models() -> dict[str, dict[str, Any]]:
    """Get cached models (thread-safe)."""
    with _models_lock:
        return _models.copy()


def load_models_cache() -> None:
    """Load models from disk into cache (called at startup and after modifications)."""
    global _models
    models = {}

    # Load from models.json
    if MODELS_JSON.exists():
        try:
            with open(MODELS_JSON, "r", encoding="utf-8") as fh:
                models = json.load(fh)
        except (json.JSONDecodeError, IOError) as e:
            log.warning(f"Failed to load models.json: {e}")

    # Merge with filesystem scan
    filesystem_models = scan_models_directory()
    for model_name, fs_meta in filesystem_models.items():
        # Normalize names for comparison (lowercase, replace spaces/underscores/dots with hyphens)
        def normalize(name: str) -> str:
            return name.lower().replace(" ", "-").replace("_", "-").replace(".", "-")
        normalized_fs_name = normalize(model_name)
        existing_key = None
        for key in models:
            if normalize(key) == normalized_fs_name:
                existing_key = key
                break

        if existing_key is None:
            # New model from filesystem
            models[model_name] = fs_meta
        else:
            # Update existing model with filesystem info
            existing = models[existing_key]
            existing["file_exists"] = True
            existing["file_size_gb"] = fs_meta.get("file_size_gb")
            # Always use filesystem expected_size if available
            if fs_meta.get("expected_size"):
                existing["expected_size"] = fs_meta["expected_size"]
            # Ensure filename is set
            if fs_meta.get("filename"):
                existing["filename"] = fs_meta["filename"]
            # Ensure model_path is set
            if fs_meta.get("model_path"):
                existing["model_path"] = fs_meta["model_path"]
            # Ensure repo is set
            if existing.get("repo") is None:
                existing["repo"] = ""

    # Apply defaults to all models for any missing fields
    _apply_defaults_to_models(models)

    # llama-server.exe runs in a Windows context, so stored draft model paths
    # are kept in Windows form (C:/...) rather than the WSL mount form.
    for meta in models.values():
        draft_model = meta.get("spec_draft_model")
        if draft_model:
            meta["spec_draft_model"] = normalize_path_for_binary(draft_model)

    # assign_ports(models)  # Disabled: use port from models.json (default 9931)
    with _models_lock:
        _models = models


def _apply_defaults_to_models(models: dict[str, dict[str, Any]]) -> None:
    """Apply default values to models for any missing fields."""
    default_fields = {
        "threads": DEFAULTS["threads"],
        "threads_batch": DEFAULTS["threads_batch"],
        "timeout": DEFAULTS["timeout"],
        "mlock": DEFAULTS["mlock"],
        "flash_attn": DEFAULTS["flash_attn"],
        "no_mmap": DEFAULTS["no_mmap"],
        "parallel": DEFAULTS["parallel"],
        "ubatch_size": DEFAULTS["ubatch_size"],
        "jinja": DEFAULTS["jinja"],
        "reasoning_preserve": DEFAULTS["reasoning_preserve"],
        "gpu_layers": DEFAULTS["gpu_layers"],
        "device": DEFAULTS["device"],
        "cpu_moe": DEFAULTS["cpu_moe"],
        "n_cpu_moe": DEFAULTS["n_cpu_moe"],
        "moe_cache_mib": DEFAULTS["moe_cache_mib"],
        "cache_type_k": DEFAULTS["cache_type_k"],
        "cache_type_v": DEFAULTS["cache_type_v"],
        "numa": DEFAULTS["numa"],
        "numa_value": DEFAULTS["numa_value"],
        "cpu_affinity": DEFAULTS["cpu_affinity"],
        "cpu_strict": DEFAULTS["cpu_strict"],
        "batch_size": DEFAULTS["batch_size"],
        "ctx_size": DEFAULTS["ctx_size"],
        "rope_freq_base": DEFAULTS["rope_freq_base"],
        "rope_freq_scale": DEFAULTS["rope_freq_scale"],
        "rope_scaling_type": DEFAULTS["rope_scaling_type"],
        "rope_scale": DEFAULTS["rope_scale"],
        "yarn_orig_ctx": DEFAULTS["yarn_orig_ctx"],
        "yarn_ext_factor": DEFAULTS["yarn_ext_factor"],
        "yarn_attn_factor": DEFAULTS["yarn_attn_factor"],
        "yarn_beta_slow": DEFAULTS["yarn_beta_slow"],
        "yarn_beta_fast": DEFAULTS["yarn_beta_fast"],
        # Speculative decoding parameters
        "spec_type": DEFAULTS["spec_type"],
        "spec_draft_model": DEFAULTS["spec_draft_model"],
        "spec_draft_hf_repo": DEFAULTS["spec_draft_hf_repo"],
        "spec_draft_n_max": DEFAULTS["spec_draft_n_max"],
        "spec_draft_n_min": DEFAULTS["spec_draft_n_min"],
        "spec_draft_p_split": DEFAULTS["spec_draft_p_split"],
        "spec_draft_p_min": DEFAULTS["spec_draft_p_min"],
        "spec_draft_ngl": DEFAULTS["spec_draft_ngl"],
        "spec_draft_temp": DEFAULTS["spec_draft_temp"],
        "spec_draft_top_p": DEFAULTS["spec_draft_top_p"],
        "spec_draft_min_p": DEFAULTS["spec_draft_min_p"],
        "spec_draft_typical": DEFAULTS["spec_draft_typical"],
        "spec_ngram_size_n": DEFAULTS["spec_ngram_size_n"],
        "spec_ngram_size_m": DEFAULTS["spec_ngram_size_m"],
        "spec_ngram_min_hits": DEFAULTS["spec_ngram_min_hits"],
        # Warmup parameters
        "warmup_enabled": DEFAULTS["warmup_enabled"],
        "warmup_message": DEFAULTS["warmup_message"],
        "warmup_max_tokens": DEFAULTS["warmup_max_tokens"],
        # Slot KV Cache Persistence
        "slot_save_path": DEFAULTS["slot_save_path"],
        "cache_reuse": DEFAULTS["cache_reuse"],
        "keep": DEFAULTS["keep"],
        "swa_full": DEFAULTS["swa_full"],
        # Network
        "reuse_port": DEFAULTS["reuse_port"],
        # Chat template
        "chat_template_file": DEFAULTS["chat_template_file"],
        # Multimodal projector
        "mmproj": DEFAULTS["mmproj"],
        "mmproj_auto": DEFAULTS["mmproj_auto"],
        "mmproj_offload": DEFAULTS["mmproj_offload"],
        # Overthinking logit penalty
        "overthinking_penalty_enabled": DEFAULTS["overthinking_penalty_enabled"],
        "overthinking_penalty_bias": DEFAULTS["overthinking_penalty_bias"],
        "logit_bias": DEFAULTS["logit_bias"],
        # llama.cpp platform and backend selection
        "llama_cpp_platform": DEFAULTS.get("llama_cpp_platform", "auto"),
        "llama_cpp_backend": DEFAULTS.get("llama_cpp_backend", "auto"),
    }
    for model in models.values():
        for field, default_value in default_fields.items():
            if field not in model:
                model[field] = default_value
        if "overthinking_penalty_words" not in model:
            model["overthinking_penalty_words"] = list(DEFAULTS["overthinking_penalty_words"])
        # Add mnemonic_proxy defaults if missing
        if "mnemonic_proxy" not in model:
            model["mnemonic_proxy"] = {
                "enabled": False,
                "port": 8096,
                "data_dir": "",
                "slot_dir": "",
                "tokenizer_path": "",
                "config_override": {
                    "mask_anchor": True,
                    "autosave": True,
                    "window_estimate_slack": 0.15
                },
                "mcp_enabled": False,
                "mcp_port": 8133,
            }


def refresh_models_cache() -> None:
    """Force refresh of the models cache."""
    load_models_cache()


def scan_models_directory() -> dict[str, dict[str, Any]]:
    """Scan the models directory and return a dictionary of models with their metadata."""
    models = {}
    if not MODELS_DIR.exists():
        return models

    # Recursively find all .gguf files
    for model_file in MODELS_DIR.rglob("*.gguf"):
        try:
            # Use the parent directory name as model name
            model_name = model_file.parent.name
            file_size = model_file.stat().st_size
            file_size_gb = round(file_size / (1024**3), 2)

            # Try to make path relative to BASE_DIR, fall back to absolute path
            try:
                model_path_str = str(model_file.relative_to(BASE_DIR))
            except ValueError:
                # Model is outside BASE_DIR, store absolute path
                model_path_str = str(model_file)

            models[model_name] = {
                "model_path": model_path_str,
                "repo": "",
                "filename": model_file.name,
                "expected_size": file_size,
                "port": 0,
                "threads": DEFAULTS["threads"],
                "threads_batch": DEFAULTS["threads_batch"],
                "timeout": DEFAULTS["timeout"],
                "mlock": DEFAULTS["mlock"],
                "flash_attn": DEFAULTS["flash_attn"],
                "no_mmap": DEFAULTS["no_mmap"],
                "parallel": DEFAULTS["parallel"],
                "ubatch_size": DEFAULTS["ubatch_size"],
                # Speculative decoding defaults
                "spec_type": DEFAULTS["spec_type"],
                "spec_draft_model": DEFAULTS["spec_draft_model"],
                "spec_draft_hf_repo": DEFAULTS["spec_draft_hf_repo"],
                "spec_draft_n_max": DEFAULTS["spec_draft_n_max"],
                "spec_draft_n_min": DEFAULTS["spec_draft_n_min"],
                "spec_draft_p_split": DEFAULTS["spec_draft_p_split"],
                "spec_draft_p_min": DEFAULTS["spec_draft_p_min"],
                "spec_draft_ngl": DEFAULTS["spec_draft_ngl"],
                "spec_draft_temp": DEFAULTS["spec_draft_temp"],
                "spec_draft_top_p": DEFAULTS["spec_draft_top_p"],
                "spec_draft_min_p": DEFAULTS["spec_draft_min_p"],
                "spec_draft_typical": DEFAULTS["spec_draft_typical"],
                "spec_ngram_size_n": DEFAULTS["spec_ngram_size_n"],
                "spec_ngram_size_m": DEFAULTS["spec_ngram_size_m"],
                "spec_ngram_min_hits": DEFAULTS["spec_ngram_min_hits"],
                # Warmup defaults
                "warmup_enabled": DEFAULTS["warmup_enabled"],
                "warmup_message": DEFAULTS["warmup_message"],
                "warmup_max_tokens": DEFAULTS["warmup_max_tokens"],
                # Slot KV Cache Persistence
                "cache_reuse": DEFAULTS["cache_reuse"],
                "keep": DEFAULTS["keep"],
                # Network
                "reuse_port": DEFAULTS["reuse_port"],
                # Intel/AMD GPU Options
                "sycl": DEFAULTS["sycl"],
                "grp_attn": DEFAULTS["grp_attn"],
                "grp_attn_n": DEFAULTS["grp_attn_n"],
                # MoE CPU offloading
                "moe_cache_mib": DEFAULTS["moe_cache_mib"],
                # Multimodal projector defaults
                "mmproj": DEFAULTS["mmproj"],
                "mmproj_auto": DEFAULTS["mmproj_auto"],
                "mmproj_offload": DEFAULTS["mmproj_offload"],
                # Mnemonic Proxy defaults
                "mnemonic_proxy": {
                    "enabled": False,
                    "port": 8096,
                    "data_dir": "",
                    "slot_dir": "",
                    "tokenizer_path": "",
                    "config_override": DEFAULTS["mnemonic_proxy"]["config_override"],
                    "mcp_enabled": False,
                    "mcp_port": 8133,
                },
                # Multimodal projector defaults
                "mmproj": DEFAULTS["mmproj"],
                "mmproj_auto": DEFAULTS["mmproj_auto"],
                "mmproj_offload": DEFAULTS["mmproj_offload"],
                # llama.cpp platform and backend selection
                "llama_cpp_platform": DEFAULTS.get("llama_cpp_platform", "auto"),
                "llama_cpp_backend": DEFAULTS.get("llama_cpp_backend", "auto"),
                "file_size_gb": file_size_gb,
                "file_exists": True,
            }
        except OSError:
            continue

    return models


def _get_seen_ports() -> set[int]:
    """Get ports already in use by external processes (llama-server or other).
    
    Uses ss/lsof for efficient port scanning instead of iterating through
    all possible ports with individual process lookups.
    """
    import shutil
    
    seen = set()
    
    # Use ss to get all listening ports at once (much faster than iterating)
    try:
        ss_path = shutil.which("ss")
        if ss_path:
            result = subprocess.run(
                [ss_path, "-tlnp"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            for line in result.stdout.splitlines():
                # Parse lines like: LISTEN 0 511 127.0.0.1:11001 0.0.0.0:*
                parts = line.split()
                if len(parts) >= 4 and parts[0] == "LISTEN":
                    # Extract port from local address (format: IP:PORT)
                    local_addr = parts[3]
                    if ":" in local_addr:
                        port_str = local_addr.rsplit(":", 1)[1]
                        if port_str.isdigit():
                            seen.add(int(port_str))
            return seen
    except Exception:
        pass
    
    # Fallback: check for llama-server processes and skip port lookup
    # (port assignment will handle conflicts if they occur)
    return seen


def assign_ports(models: dict[str, dict[str, Any]]) -> None:
    """Assign sequential ports to models starting from 11000, ensuring uniqueness."""
    sorted_names = sorted(models.keys())
    used_ports = set()
    seen_ports = _get_seen_ports()  # Ports in use by external processes
    # Assign unique ports only if needed
    for i, model_name in enumerate(sorted_names):
        port = models[model_name].get("port", 0)
        # Reassign if: port is invalid (<=0), or is a duplicate within batch,
        # or is already in use by an external process
        if port <= 0 or port in used_ports or port in seen_ports:
            # Find next available port
            new_port = 11000 + i * 10
            while new_port in used_ports or new_port in seen_ports:
                new_port += 10
            models[model_name]["port"] = new_port
            used_ports.add(new_port)
        else:
            used_ports.add(port)


def save_models(models: dict[str, dict[str, Any]]) -> None:
    """Save models to disk and update in-memory cache."""
    with open(MODELS_JSON, "w", encoding="utf-8") as fh:
        json.dump(models, fh, indent=2)
    # Also update the in-memory cache
    with _models_lock:
        global _models
        _models = models.copy()
