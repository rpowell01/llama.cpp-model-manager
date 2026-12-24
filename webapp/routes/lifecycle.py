"""Lifecycle management: start and stop models."""
import logging
import time
import threading
import signal
import psutil
from flask import Blueprint, jsonify, request, g
import subprocess
import os
from pathlib import Path

import webapp.config as config
from webapp.config import BASE_DIR, DEFAULTS, WINDOWS, WSL, convert_path_for_binary, Config
from webapp.models import ModelRegistry, InvalidModeError, get_models
from webapp.processes import (
    find_pid_by_port,
    find_pids_by_port,
    _kill_tree,
    check_port_active,
    _check_model_ready,
    warmup_model,
    build_cmd,
    pids_of_llama,
    get_server_host,
    wait_port_free,
    _port_has_listener,
    _get_intel_env,
)

def _get_hardware_info():
    """Lazy import to avoid circular import with system.py."""
    from webapp.routes.system import get_hardware_info
    return get_hardware_info()
from webapp.mnemonic_proxy import (
    create_proxy_manager,
    get_proxy_manager,
    list_proxy_managers,
    remove_proxy_manager,
    stop_all_proxies,
)
from webapp.state import (
    _recent_stops,
    _recent_stops_lock,
    _wsl_pids,
    _wsl_pids_lock,
    _start_timestamps,
    _start_timestamps_lock,
    log_event,
    add_log_entry,
)

log = logging.getLogger("llamaweb")

# How long a freshly started model may take to load and begin serving.
# A 16-30 GB GGUF from a cold page cache takes minutes, not seconds, so the
# readiness budget must be generous or a healthy load is reported as a failure.
MODEL_READY_TIMEOUT_SECONDS = 600.0

# Global model registry instance
_model_registry = None

# Lock to prevent concurrent start requests for the same model
# Max entries to prevent unbounded growth - LRU eviction enforced on access
_START_LOCKS_MAX_ENTRIES = 200
_start_locks: dict[str, threading.Lock] = {}
_start_locks_lock = threading.Lock()
# Track access order for LRU eviction (model -> last_access_time)
_start_locks_access: dict[str, float] = {}


def _get_start_lock(model: str) -> threading.Lock:
    """Get or create a lock for a specific model's start operation.
    
    Implements LRU eviction to prevent unbounded growth of the lock dictionary.
    When the max entry count is reached, the least recently used lock is evicted.
    
    Lock ordering: always acquire _start_timestamps_lock before _start_locks_lock
    to prevent deadlock with other code paths that only use _start_timestamps_lock.
    """
    import time
    now = time.time()
    # Acquire locks in consistent order: _start_timestamps_lock first
    with _start_timestamps_lock:
        with _start_locks_lock:
            # Update access time for LRU tracking
            _start_locks_access[model] = now
            
            if model not in _start_locks:
                # Enforce max entries before adding new lock
                if len(_start_locks) >= _START_LOCKS_MAX_ENTRIES:
                    # Find and remove least recently used entry
                    lru_model = min(_start_locks_access, key=_start_locks_access.get)
                    _start_locks.pop(lru_model, None)
                    _start_locks_access.pop(lru_model, None)
                    _start_timestamps.pop(lru_model, None)
                    log.debug(f"LRU eviction: removed start lock for model '{lru_model}'")
                
                _start_locks[model] = threading.Lock()
            return _start_locks[model]


def _cleanup_start_locks(registry) -> None:
    """Remove start locks for models that no longer exist.
    
    Call periodically or after model deletion to prevent unbounded growth
    of the _start_locks dictionary. Also enforces max entry limit via LRU.
    
    Lock ordering: always acquire _start_timestamps_lock before _start_locks_lock
    to prevent deadlock with other code paths that only use _start_timestamps_lock.
    """
    # Get existing models; on failure, skip stale-model removal but still enforce LRU cap
    try:
        existing_models = {m.name for m in registry.list_models()}
        have_registry = True
    except Exception:
        have_registry = False
        existing_models = set()
    
    # Acquire locks in consistent order: _start_timestamps_lock first
    with _start_timestamps_lock:
        with _start_locks_lock:
            # Remove locks for models that no longer exist (only if registry available)
            if have_registry:
                stale_models = set(_start_locks.keys()) - existing_models
                for model in stale_models:
                    _start_locks.pop(model, None)
                    _start_locks_access.pop(model, None)
                    _start_timestamps.pop(model, None)
            
            # Enforce max entries via LRU (least recently used)
            # This is a safety net in case _get_start_lock wasn't called recently
            if len(_start_locks) > _START_LOCKS_MAX_ENTRIES:
                sorted_models = sorted(_start_locks_access.keys(), key=lambda m: _start_locks_access.get(m, 0))
                to_remove = len(_start_locks) - _START_LOCKS_MAX_ENTRIES
                for model in sorted_models[:to_remove]:
                    _start_locks.pop(model, None)
                    _start_locks_access.pop(model, None)
                    _start_timestamps.pop(model, None)
                    log.debug(f"Cleanup LRU eviction: removed start lock for model '{model}'")


class _StartLock:
    """Context manager for model start lock."""
    def __init__(self, model: str):
        self.model = model
        self.lock = _get_start_lock(model)
        self.acquired = False
    
    def __enter__(self):
        if not self.lock.acquire(blocking=False):
            raise RuntimeError(f"Start operation already in progress for model '{self.model}'")
        self.acquired = True
        return self
    
    def __exit__(self, exc_type, exc_val, exc_tb):
        if self.acquired:
            self.lock.release()
        return False


def get_model_registry() -> ModelRegistry:
    """Get or create the model registry instance."""
    global _model_registry
    if _model_registry is None:
        _model_registry = ModelRegistry(Config())
    return _model_registry


def inject_registry_to_context():
    """Before request hook to inject ModelRegistry into request context."""
    g.registry = get_model_registry()


lifecycle_bp = Blueprint("lifecycle", __name__)

# Register before_request handlers
lifecycle_bp.before_request(inject_registry_to_context)


def _stop_model(model: str, port: int) -> tuple[bool, int | None]:
    """Stop a single model gracefully.
    
    Args:
        model: Model name
        port: Model port
        
    Returns:
        Tuple of (success, pid)
    """
    # A model's platform/backend can be edited while it is stopped, so the
    # process actually holding the port may live in the namespace of the
    # *previous* configuration. Resolution is therefore namespace-agnostic:
    # find every listener on the port in both namespaces and kill them all.
    from webapp.models import get_models
    model_meta = get_models().get(model, {})
    llama_cpp_platform = model_meta.get("llama_cpp_platform", "auto") or "auto"

    # Every PID listening on this port, tagged with its namespace.
    targets = find_pids_by_port(port)
    # Also consider the PID recorded when the model was started (a Windows
    # listener can be transiently invisible to netstat during startup).
    with _wsl_pids_lock:
        stored_pid = _wsl_pids.get(model)
    if stored_pid and all(stored_pid != p for p, _ in targets):
        targets.append((stored_pid, "windows" if WSL else "linux"))

    if not targets:
        # Nothing is listening. Only claim success if the port really is free,
        # otherwise fall through to the force-kill path below.
        if not _port_has_listener(port):
            with _recent_stops_lock:
                _recent_stops[model] = time.time()
            with _start_timestamps_lock:
                _start_timestamps.pop(model, None)
            if WSL and llama_cpp_platform == "windows":
                with _wsl_pids_lock:
                    _wsl_pids.pop(model, None)
            return True, None
        log.warning(
            f"No PID resolvable for {model} on port {port} but the port is "
            f"still occupied; escalating to force-kill"
        )

    pid = None
    for target_pid, target_platform in targets:
        log.info(f"Killing {model} listener pid={target_pid} (namespace={target_platform})")
        if _kill_tree(target_pid, model, target_platform):
            pid = target_pid
        else:
            log.warning(f"Kill reported failure for pid={target_pid} ({target_platform})")

    # The port is the ground truth. taskkill reports success long before a
    # llama-server holding a large mlock'd model has released its socket, so
    # poll (rather than sample once) before deciding the model is stopped.
    port_free = wait_port_free(port, timeout=20.0)

    # Last resort: force-kill only llama-server processes belonging to the
    # target model (port ownership verified), so other models are not killed
    # as collateral damage.
    if not port_free:
        log.warning(f"Port {port} still occupied after kill; force-killing llama-server processes for {model}")
        _force_kill_all_llama(model, port)
        port_free = wait_port_free(port, timeout=25.0)

    # A model is only stopped once nothing is listening on its port.
    success = port_free or not _port_has_listener(port)
    log.info(f"Stop result for {model}: pid={pid}, port_free={port_free}, success={success}")

    if WSL:
        with _wsl_pids_lock:
            old_pid = _wsl_pids.pop(model, None)
        log.info(f"Cleared stored PID for WSL model {model}: old_pid={old_pid}")

    with _recent_stops_lock:
        _recent_stops[model] = time.time()

    with _start_timestamps_lock:
        _start_timestamps.pop(model, None)

    return success, pid


def _stop_all_models(registry) -> dict[str, bool]:
    """Stop all running models gracefully.
    
    Returns:
        Dict mapping model name to success status.
    """
    results = {}
    models = registry.list_models()
    
    for m in models:
        model = m.name
        port = int(m.port)
        
        # Only attempt to stop if the model is actually running
        # Check if port has a listener (same logic as status endpoint)
        meta = get_models().get(model, {})
        llama_cpp_platform = meta.get("llama_cpp_platform", "auto") or "auto"
        
        # Check stored PID for WSL Windows models (same as status endpoint)
        is_wsl_windows = WSL and llama_cpp_platform == "windows"
        has_stored_pid = False
        if is_wsl_windows:
            with _wsl_pids_lock:
                has_stored_pid = model in _wsl_pids
        
        # Only attempt stop if port has listener or we have a stored PID
        if not _port_has_listener(port, llama_cpp_platform) and not has_stored_pid:
            results[model] = True  # Already stopped
            continue
            
        success, _ = _stop_model(model, port)
        results[model] = success
    
    return results


def _kill_all_llama_processes() -> int:
    """Force kill all remaining llama-server processes.
    
    Returns:
        Number of processes killed.
    """
    killed = 0
    for proc in psutil.process_iter(['pid', 'name', 'cmdline']):
        try:
            name = proc.info.get('name', '')
            cmdline = proc.info.get('cmdline', [])
            if 'llama-server' in name or (cmdline and any('llama-server' in c for c in cmdline)):
                try:
                    proc.kill()
                    killed += 1
                    log.info(f"Force killed llama-server process: pid={proc.info['pid']}")
                except (psutil.NoSuchProcess, psutil.AccessDenied):
                    pass
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            pass
    return killed


def _force_kill_all_llama(model: str = "", port: int = 0) -> int:
    """Force kill only llama-server processes belonging to the target model.

    Used as a last resort when a port is still occupied after a targeted kill.
    Unlike a blanket kill-all, this only kills processes that own the target
    port and belong to the target model, so other models' llama-server
    processes are not killed as collateral damage.

    Args:
        model: Model name to match against the _wsl_pids mapping / cmdline.
        port: Port whose ownership is verified before killing a process.

    Returns:
        Number of processes killed.
    """
    killed = 0

    # PIDs known to belong to the target model (WSL Windows model -> pid map).
    model_pids: set[int] = set()
    with _wsl_pids_lock:
        if model and model in _wsl_pids:
            model_pids.add(_wsl_pids[model])

    def _belongs_to_model(pid: int) -> bool:
        if not model:
            return True
        if pid in model_pids:
            return True
        # Linux: best-effort match of the model name in the process cmdline.
        try:
            cmdline = psutil.Process(pid).cmdline()
            if any(model in str(arg) for arg in cmdline):
                return True
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass
        return False

    def _owns_port(pid: int) -> bool:
        if not port:
            return True
        return _find_pid_by_port_unix(port) == pid or _windows_port_listener_pid(port) == pid

    # Windows processes (only meaningful when running under WSL)
    if WSL:
        cmd_path = "/mnt/c/Windows/System32/cmd.exe"
        if os.path.exists(cmd_path):
            for image in ("llama-server.exe", "llama-server"):
                try:
                    result = subprocess.run(
                        [cmd_path, "/c", f'tasklist /FO CSV /NH /FI "IMAGENAME eq {image}" 2>&1'],
                        capture_output=True, text=True, timeout=15,
                    )
                    for line in result.stdout.strip().splitlines():
                        parts = [p.strip('"') for p in line.split(",")]
                        if len(parts) >= 2 and parts[1].isdigit():
                            win_pid = int(parts[1])
                            if not _belongs_to_model(win_pid):
                                continue
                            if not _owns_port(win_pid):
                                continue
                            try:
                                subprocess.run(
                                    [cmd_path, "/c", f"taskkill /F /PID {win_pid} 2>&1"],
                                    capture_output=True, text=True, timeout=10,
                                )
                                killed += 1
                                log.info(f"Force killed {model or 'unknown'} Windows pid={win_pid}")
                            except Exception as e:
                                log.warning(f"Force kill of Windows pid {win_pid} failed: {e}")
                except Exception as e:
                    log.warning(f"Force kill all {image} failed: {e}")

    # Linux processes
    for pid in pids_of_llama():
        if not _belongs_to_model(pid):
            continue
        if not _owns_port(pid):
            continue
        try:
            _kill_tree(pid, model, "linux")
            killed += 1
            log.info(f"Force killed {model or 'unknown'} Linux pid={pid}")
        except Exception as e:
            log.warning(f"Force kill of Linux pid {pid} failed: {e}")

    return killed


@lifecycle_bp.route("/api/start", methods=["POST"])
def api_start():
    """Start a model."""
    registry = g.registry
    
    # Periodic cleanup of stale start locks (also enforces LRU max entries)
    _cleanup_start_locks(registry)
    
    start_success = False
    model = None
    proc = None
    try:
        data = request.get_json(force=True) or {}
        model = data.get("model", "").strip()
        if not model:
            return jsonify({"error": "Missing 'model'"}), 400
        
        # Refresh model cache to pick up any recent changes before starting
        from webapp.models import refresh_models_cache
        refresh_models_cache()
        
        # Get models from registry (local mode uses local cache)
        models = registry.list_models()
        model_dict = None
        for m in models:
            if m.name == model:
                model_dict = m
                break
        
        if not model_dict:
            return jsonify({"error": f"Unknown model '{model}'"}), 404
        
        port = int(model_dict.port)
        meta = {
            "port": model_dict.port,
            "model_path": model_dict.model_path if hasattr(model_dict, 'model_path') else "",
            "threads": model_dict.threads,
            "threads_batch": model_dict.threads_batch,
            "timeout": model_dict.timeout,
            "mlock": model_dict.mlock,
            "flash_attn": model_dict.flash_attn,
            "no_mmap": model_dict.no_mmap,
            "load_mode": getattr(model_dict, 'load_mode', 'auto'),
            "parallel": model_dict.parallel,
            "ubatch_size": model_dict.ubatch_size,
            # Platform/Backend selection for llama.cpp binary
            "llama_cpp_platform": getattr(model_dict, 'llama_cpp_platform', 'auto'),
            "llama_cpp_backend": getattr(model_dict, 'llama_cpp_backend', 'auto'),
            # Agent/Tool parameters
            "jinja": getattr(model_dict, 'jinja', True),
            "reasoning_preserve": getattr(model_dict, 'reasoning_preserve', True),
            # CPU-only optimizations
            "gpu_layers": getattr(model_dict, 'gpu_layers', 0),
            "device": getattr(model_dict, 'device', ''),
            "cpu_moe": getattr(model_dict, 'cpu_moe', False),
            "n_cpu_moe": getattr(model_dict, 'n_cpu_moe', 0),
            "moe_cache_mib": getattr(model_dict, 'moe_cache_mib', 0),
            "moe_cache_fit": getattr(model_dict, 'moe_cache_fit', False),
            "fit": getattr(model_dict, 'fit', 'on'),
            "fit_target": getattr(model_dict, 'fit_target', '1024'),
            "cache_type_k": getattr(model_dict, 'cache_type_k', 'fp16'),
            "cache_type_v": getattr(model_dict, 'cache_type_v', 'fp16'),
            "numa": getattr(model_dict, 'numa', True),
            "numa_value": getattr(model_dict, 'numa_value', 'distribute'),
            "cpu_affinity": getattr(model_dict, 'cpu_affinity', 'auto'),
            "cpu_strict": getattr(model_dict, 'cpu_strict', False),
            "batch_size": getattr(model_dict, 'batch_size', 512),
            "ctx_size": getattr(model_dict, 'ctx_size', 4096),
            # YaRN RoPE scaling
            "rope_freq_base": getattr(model_dict, 'rope_freq_base', 10000.0),
            "rope_freq_scale": getattr(model_dict, 'rope_freq_scale', 1.0),
            "rope_scaling_type": getattr(model_dict, 'rope_scaling_type', 'none'),
            "rope_scale": getattr(model_dict, 'rope_scale', 1.0),
            "yarn_orig_ctx": getattr(model_dict, 'yarn_orig_ctx', 0),
            "yarn_ext_factor": getattr(model_dict, 'yarn_ext_factor', -1.0),
            "yarn_attn_factor": getattr(model_dict, 'yarn_attn_factor', 1.0),
            "yarn_beta_slow": getattr(model_dict, 'yarn_beta_slow', 1.0),
            "yarn_beta_fast": getattr(model_dict, 'yarn_beta_fast', 32.0),
            # Speculative decoding parameters
            "spec_type": getattr(model_dict, 'spec_type', 'none'),
            "spec_draft_model": getattr(model_dict, 'spec_draft_model', ''),
            "spec_draft_hf_repo": getattr(model_dict, 'spec_draft_hf_repo', ''),
            "spec_draft_n_max": getattr(model_dict, 'spec_draft_n_max', 3),
            "spec_draft_n_min": getattr(model_dict, 'spec_draft_n_min', 0),
            "spec_draft_p_split": getattr(model_dict, 'spec_draft_p_split', 0.10),
            "spec_draft_p_min": getattr(model_dict, 'spec_draft_p_min', 0.00),
            "spec_draft_ngl": getattr(model_dict, 'spec_draft_ngl', 'auto'),
            "spec_ngram_size_n": getattr(model_dict, 'spec_ngram_size_n', 12),
            "spec_ngram_size_m": getattr(model_dict, 'spec_ngram_size_m', 48),
            "spec_ngram_min_hits": getattr(model_dict, 'spec_ngram_min_hits', 1),
            # Ngram-mod parameters
            "spec_ngram_mod_n_match": getattr(model_dict, 'spec_ngram_mod_n_match', 24),
            "spec_ngram_mod_n_min": getattr(model_dict, 'spec_ngram_mod_n_min', 48),
            "spec_ngram_mod_n_max": getattr(model_dict, 'spec_ngram_mod_n_max', 64),
            # Draft model KV cache type
            "spec_draft_type_k": getattr(model_dict, 'spec_draft_type_k', 'fp16'),
            "spec_draft_type_v": getattr(model_dict, 'spec_draft_type_v', 'fp16'),
            # Warmup parameters
            "warmup_enabled": getattr(model_dict, 'warmup_enabled', False),
            "warmup_message": getattr(model_dict, 'warmup_message', 'Hello'),
            "warmup_max_tokens": getattr(model_dict, 'warmup_max_tokens', 10),
            # Slot KV Cache Persistence
            "slot_save_path": getattr(model_dict, 'slot_save_path', ''),
            "cache_reuse": getattr(model_dict, 'cache_reuse', 4096),
            "swa_full": getattr(model_dict, 'swa_full', False),
            "keep": getattr(model_dict, 'keep', 0),
            # Memory Management
            "lazy_mode": getattr(model_dict, 'lazy_mode', 'auto'),
            "ple": getattr(model_dict, 'ple', ''),
            # Logging
            "log_verbosity": getattr(model_dict, 'log_verbosity', 3),
            # Chat template
            "chat_template_file": getattr(model_dict, 'chat_template_file', ''),
            # Custom model start parameter string
            "custom_model_start_param": getattr(model_dict, 'custom_model_start_param', ''),
            # Multimodal projector parameters
            "mmproj": getattr(model_dict, 'mmproj', ''),
            "mmproj_auto": getattr(model_dict, 'mmproj_auto', True),
            "mmproj_offload": getattr(model_dict, 'mmproj_offload', True),
            # Generation / Sampling parameters
            "use_generation_params": getattr(model_dict, 'use_generation_params', True),
            "temperature": getattr(model_dict, 'temperature', 0.7),
            "top_k": getattr(model_dict, 'top_k', 40),
            "top_p": getattr(model_dict, 'top_p', 0.9),
            "min_p": getattr(model_dict, 'min_p', 0.05),
            "repeat_penalty": getattr(model_dict, 'repeat_penalty', 1.1),
            "presence_penalty": getattr(model_dict, 'presence_penalty', 0.0),
            "reasoning": getattr(model_dict, 'reasoning', 'auto'),
            "reasoning_effort": getattr(model_dict, 'reasoning_effort', 'default'),
            "reasoning_budget": getattr(model_dict, 'reasoning_budget', -1),
            "reasoning_budget_message": getattr(model_dict, 'reasoning_budget_message', ''),
            # Overthinking logit penalty
            "overthinking_penalty_enabled": getattr(model_dict, 'overthinking_penalty_enabled', False),
            "overthinking_penalty_words": getattr(model_dict, 'overthinking_penalty_words', None) or list(DEFAULTS["overthinking_penalty_words"]),
            "overthinking_penalty_bias": getattr(model_dict, 'overthinking_penalty_bias', -2.0),
            "logit_bias": getattr(model_dict, 'logit_bias', ''),
            "overthinking_penalty_cache": getattr(model_dict, 'overthinking_penalty_cache', None),
        }

        # Check if already running (outside lock - read-only)
        # Use the model's own platform selection (not the global config) to
        # resolve PIDs in the correct process namespace.
        model_platform = meta.get("llama_cpp_platform", "auto") or "auto"
        is_wsl_windows_model = WSL and model_platform == "windows"

        active = check_port_active(port)
        if active:
            if is_wsl_windows_model:
                pid = _wsl_pids.get(model)
                if pid:
                    return jsonify({"status": "running", "pid": pid, "port": port})
            else:
                pid = find_pid_by_port(port, model_platform)
                if pid:
                    return jsonify({"status": "running", "pid": pid, "port": port})
            # Port active but no PID found - verify model is actually loaded
            from webapp.processes import _check_model_ready
            if _check_model_ready(port, model):
                return jsonify({"status": "running", "pid": None, "port": port})
            else:
                # Port occupied by stale process - clean it up (ownership-aware)
                log.warning(f"Port {port} active but model '{model}' not loaded; cleaning up stale process")
                # Inline cleanup: kill any process on this port unless owned by another model
                try:
                    targets = find_pids_by_port(port)
                    for target_pid, target_platform in targets:
                        # Check if this port is owned by another running model
                        # Reuse the ownership check logic from _kill_port_listeners
                        owned_by_other = False
                        for other in registry.list_models():
                            if other.name == model:
                                continue
                            other_port = int(other.port)
                            if other_port == port:
                                # Another model is configured for this port
                                other_manager = get_proxy_manager(other.name)
                                if other_manager and other_manager._pid and other_manager._process_alive():
                                    owned_by_other = True
                                    break
                        if not owned_by_other:
                            _kill_listener_process(target_pid, target_platform)
                except Exception as e:
                    log.warning(f"Could not clean up stale process on port {port}: {e}")
                # Continue with startup after cleanup
        
        # Acquire lock for the ENTIRE start process (prevents concurrent starts)
        with _StartLock(model):
            # Double-check inside lock (in case another request started the model)
            active = check_port_active(port)
            if active:
                if is_wsl_windows_model:
                    pid = _wsl_pids.get(model)
                    if pid:
                        return jsonify({"status": "running", "pid": pid, "port": port})
                else:
                    pid = find_pid_by_port(port, model_platform)
                    if pid:
                        return jsonify({"status": "running", "pid": pid, "port": port})
                # Port active but no PID found - verify model is actually loaded
                if _check_model_ready(port, model):
                    return jsonify({"status": "running", "pid": None, "port": port})
                else:
                    # Port occupied by stale process - clean it up (ownership-aware)
                    log.warning(f"Port {port} active but model '{model}' not loaded; cleaning up stale process")
                    try:
                        targets = find_pids_by_port(port)
                        for target_pid, target_platform in targets:
                            # Check if this port is owned by another running model
                            owned_by_other = False
                            for other in registry.list_models():
                                if other.name == model:
                                    continue
                                other_port = int(other.port)
                                if other_port == port:
                                    other_manager = get_proxy_manager(other.name)
                                    if other_manager and other_manager._pid and other_manager._process_alive():
                                        owned_by_other = True
                                        break
                            if not owned_by_other:
                                _kill_listener_process(target_pid, target_platform)
                    except Exception as e:
                        log.warning(f"Could not clean up stale process on port {port}: {e}")
                    # Continue with startup after cleanup

            # Mark startup timestamp
            with _start_timestamps_lock:
                _start_timestamps[model] = time.time()

            # Ensure slot_save_path directory exists if configured
            slot_save_path = meta.get("slot_save_path", "")
            if slot_save_path:
                try:
                    slot_path = Path(slot_save_path)
                    slot_path.mkdir(parents=True, exist_ok=True)
                    log.info(f"Ensured slot_save_path directory exists: {slot_path}")
                except Exception as e:
                    log.warning(f"Failed to create slot_save_path directory '{slot_save_path}': {e}")
                    add_log_entry(f"Warning: Could not create slot_save_path directory: {e}", "yellow")

            # Build command
            cmd = build_cmd(model, port, meta)
            env = os.environ.copy()
            
            # Intel Vulkan ICD setup for Intel GPU with Vulkan backend
            # Check if model uses Vulkan backend and Intel GPU is detected
            model_backend = meta.get("llama_cpp_backend", "auto") or "auto"
            if model_backend == "vulkan":
                # Check if Intel GPU is detected in hardware info
                hardware_info = _get_hardware_info()
                if hardware_info.get("has_intel_gpu", False):
                    # Get Intel Vulkan ICD path from _get_intel_env (which detects Intel Vulkan ICD)
                    intel_env = _get_intel_env()
                    if "VK_ICD_FILENAMES" in intel_env:
                        env["VK_ICD_FILENAMES"] = intel_env["VK_ICD_FILENAMES"]
                        log.info(f"Intel Vulkan ICD detected, setting VK_ICD_FILENAMES={intel_env['VK_ICD_FILENAMES']}")
            
            # WSL + Windows binary workaround: use wrapper batch file to ensure
            # environment variables are properly set in Windows process context.
            # build_cmd() already resolved the binary from the model's platform/backend,
            # so prefer cmd[0] and only fall back to the global config.
            llama_server = Path(cmd[0]) if cmd else None
            if llama_server is None:
                llama_server = config.LLAMA_SERVER
            if llama_server is None:
                llama_server = Path("/mnt/c/llama.cpp-sycl/bin/llama-server.exe")
                log.warning(f"No binary determined by build_cmd; using fallback: {llama_server}")
            
            log.info(f"Debug: WSL={WSL}, llama_server={llama_server}, platform={model_platform}")
            if WSL and str(llama_server).endswith('.exe'):
                wrapper_path = BASE_DIR / "webapp" / "scripts" / "llama-server-wrapper.ps1"
                if wrapper_path.exists():
                    # Convert WSL path to Windows path for PowerShell (use forward slashes)
                    wrapper_windows = str(wrapper_path).replace("/mnt/c/", "C:/").replace("/", "/")
                    llama_server_windows = str(llama_server).replace("/mnt/c/", "C:/").replace("/", "/")
                    # Build command with llama-server path as first argument to PowerShell script
                    cmd_win = list(cmd)
                    cmd_win[0] = llama_server_windows
                    # Build the full command string for powershell.exe
                    wrapper_cmd = f'powershell.exe -ExecutionPolicy Bypass -File "{wrapper_windows}" ' + ' '.join(cmd_win)
                    cmd = wrapper_cmd
                    log.info(f"Using wrapper PowerShell script for Windows binary: {wrapper_windows}")
                    log.info(f"Full command: {wrapper_cmd}")
            
            # Ensure Intel GPU uses OpenCL backend (needed for some Intel GPUs)
            # Set multiple environment variables to force OpenCL backend over Level Zero
            # Use direct assignment (not setdefault) to override any existing values
            env["ONEAPI_DEVICE_SELECTOR"] = "opencl:gpu"
            env["SYCL_DEVICE_FILTER"] = "opencl:gpu"
            # Disable Level Zero API in llama.cpp SYCL backend
            env["GGML_SYCL_USE_LEVEL_ZERO_API"] = "0"
            
        # Intel Vulkan ICD setup for Intel GPU with Vulkan backend
        # Check if model uses Vulkan backend and Intel GPU is detected
        model_backend = meta.get("llama_cpp_backend", "auto") or "auto"
        if model_backend == "vulkan":
            # Check if Intel GPU is detected in hardware info
            hardware_info = _get_hardware_info()
            if hardware_info.get("has_intel_gpu", False):
                # Get Intel Vulkan ICD path from _get_intel_env (which detects Intel Vulkan ICD)
                intel_env = _get_intel_env()
                if "VK_ICD_FILENAMES" in intel_env:
                    env["VK_ICD_FILENAMES"] = intel_env["VK_ICD_FILENAMES"]
                    log.info(f"Intel Vulkan ICD detected, setting VK_ICD_FILENAMES={intel_env['VK_ICD_FILENAMES']}")
        
        # WSL + Windows binary workaround: use wrapper batch file to ensure
        # environment variables are properly set in Windows process context.
        # build_cmd() already resolved the binary from the model's platform/backend,
        # so prefer cmd[0] and only fall back to the global config.
        llama_server = Path(cmd[0]) if cmd else None
        if llama_server is None:
            llama_server = config.LLAMA_SERVER
        if llama_server is None:
            llama_server = Path("/mnt/c/llama.cpp-sycl/bin/llama-server.exe")
            log.warning(f"No binary determined by build_cmd; using fallback: {llama_server}")
        
        log.info(f"Debug: WSL={WSL}, llama_server={llama_server}, platform={model_platform}")
        if WSL and str(llama_server).endswith('.exe'):
            wrapper_path = BASE_DIR / "webapp" / "scripts" / "llama-server-wrapper.ps1"
            if wrapper_path.exists():
                # Convert WSL path to Windows path for PowerShell (use forward slashes)
                wrapper_windows = str(wrapper_path).replace("/mnt/c/", "C:/").replace("/", "/")
                llama_server_windows = str(llama_server).replace("/mnt/c/", "C:/").replace("/", "/")
                # Build command with llama-server path as first argument to PowerShell script
                cmd_win = list(cmd)
                cmd_win[0] = llama_server_windows
                # Build the full command string for powershell.exe
                wrapper_cmd = f'powershell.exe -ExecutionPolicy Bypass -File "{wrapper_windows}" ' + ' '.join(cmd_win)
                cmd = wrapper_cmd
                log.info(f"Using wrapper PowerShell script for Windows binary: {wrapper_windows}")
                log.info(f"Full command: {wrapper_cmd}")
        
        # Ensure Intel GPU uses OpenCL backend (needed for some Intel GPUs)
        # Set multiple environment variables to force OpenCL backend over Level Zero
        # Use direct assignment (not setdefault) to override any existing values
        env["ONEAPI_DEVICE_SELECTOR"] = "opencl:gpu"
        env["SYCL_DEVICE_FILTER"] = "opencl:gpu"
        # Disable Level Zero API in llama.cpp SYCL backend
        env["GGML_SYCL_USE_LEVEL_ZERO_API"] = "0"
        
        # Log relevant environment variables for debugging GPU device selection
        log.info(f"Environment for {model}: ONEAPI_DEVICE_SELECTOR={env.get('ONEAPI_DEVICE_SELECTOR')}, "
                 f"SYCL_DEVICE_FILTER={env.get('SYCL_DEVICE_FILTER')}, "
                 f"GGML_SYCL_USE_LEVEL_ZERO_API={env.get('GGML_SYCL_USE_LEVEL_ZERO_API')}, "
                 f"OCL_ICD_FILENAMES={env.get('OCL_ICD_FILENAMES')}")
        
        # Convert cmd to string if it's a list (for logging and Popen with shell)
        cmd_str = cmd if isinstance(cmd, str) else ' '.join(cmd)
        
        # Launch process
        log.info(f"Starting model {model}: {cmd_str}")
        add_log_entry(f"▶ Start: {model} on port {port}", "green")
        add_log_entry(f"Command: {cmd_str}", "cyan")
        try:
            # Capture stdout/stderr for real-time logging
            proc = subprocess.Popen(
                cmd_str,
                env=env,
                cwd=BASE_DIR,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,  # Merge stderr into stdout
                text=True,
                bufsize=1,  # Line buffered
                shell=True,  # Use shell to execute cmd.exe command string
                creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if WINDOWS else 0,
            )
            pid = proc.pid
            if is_wsl_windows_model:
                with _wsl_pids_lock:
                    _wsl_pids[model] = pid
            
            # Start a thread to read subprocess output and stream to log buffer
            def _stream_output():
                try:
                    for line in proc.stdout:
                        line = line.rstrip()
                        if line:
                            add_log_entry(f"[{model}] {line}", "inherit")
                except Exception:
                    pass  # Ignore errors when reading from closed pipe
            
            output_thread = threading.Thread(target=_stream_output, daemon=True)
            output_thread.start()
        except Exception as e:
            with _start_timestamps_lock:
                _start_timestamps.pop(model, None)
            log.exception("Failed to start model %s", model)
            return jsonify({"error": "Failed to start server"}), 500

        if not pid:
            with _start_timestamps_lock:
                _start_timestamps.pop(model, None)
            return jsonify({"error": "Failed to start server: could not get PID"}), 500

        # Check if process is still running and model is ready to serve requests.
        # We check port activity AND the health endpoint for all platforms to
        # ensure the server is actually listening and ready.
        #
        # The budget is deliberately generous: loading a 16-30 GB GGUF from a
        # cold page cache (e.g. right after another backend evicted it) can take
        # minutes, and the old 40-second cap reported "Server exited
        # immediately" for a process that was still loading perfectly fine.
        from webapp.processes import _check_model_ready
        is_running = False
        process_died = False
        readiness_deadline = time.monotonic() + MODEL_READY_TIMEOUT_SECONDS
        last_progress_log = 0.0
        while time.monotonic() < readiness_deadline:
            if proc and proc.poll() is not None:
                # The process really did exit - stop waiting and report it.
                process_died = True
                log.warning(
                    f"Process for {model} exited during startup with code {proc.returncode}"
                )
                break

            # Process is alive, now check if the model is ready (port + health)
            if check_port_active(port) and _check_model_ready(port, model):
                is_running = True
                break

            # Heartbeat so a long load doesn't look like a hang
            if time.monotonic() - last_progress_log >= 15.0:
                last_progress_log = time.monotonic()
                elapsed = MODEL_READY_TIMEOUT_SECONDS - (readiness_deadline - time.monotonic())
                log.info(
                    f"Still waiting for {model} to become ready "
                    f"({elapsed:.0f}s / {MODEL_READY_TIMEOUT_SECONDS:.0f}s)"
                )
            time.sleep(0.5)

        if not is_running and not process_died:
            log.warning(
                f"Model {model} did not become ready within "
                f"{MODEL_READY_TIMEOUT_SECONDS:.0f}s (still loading or failed to bind)"
            )

        # If model is running, verify n_ctx matches expected ctx_size before proceeding
        # This ensures the proxy gets the correct window size
        if is_running:
            expected_ctx_size = meta.get("ctx_size", DEFAULTS["ctx_size"])
            log.info(f"Verifying n_ctx matches expected ctx_size={expected_ctx_size} for {model}")
            add_log_entry(f"🔍 Verifying context size: expected={expected_ctx_size}", "cyan")
            
            # Wait up to 30 seconds for n_ctx to match (model may need time to fully initialize)
            ctx_verified = False
            for attempt in range(60):  # 30 seconds max
                if proc and proc.poll() is not None:
                    log.warning(f"Process exited during n_ctx verification for {model}")
                    is_running = False
                    break
                
                try:
                    import requests
                    # Try multiple hosts (WSL+Windows mode)
                    hosts_to_try = []
                    if is_wsl_windows_model:
                        wsl_host = get_server_host()
                        if wsl_host and wsl_host != "127.0.0.1":
                            hosts_to_try.append(wsl_host)
                        hosts_to_try.append("127.0.0.1")
                    else:
                        hosts_to_try.append(get_server_host())
                    
                    for host in hosts_to_try:
                        try:
                            resp = requests.get(f"http://{host}:{port}/props", timeout=2.0)
                            if resp.status_code == 200:
                                props = resp.json()
                                # n_ctx is nested in default_generation_settings in llama-server /props response
                                actual_n_ctx = props.get("default_generation_settings", {}).get("n_ctx")
                                if actual_n_ctx is not None:
                                    # Allow small tolerance for llama-server rounding (e.g., 65000 -> 65024)
                                    tolerance = max(256, int(expected_ctx_size * 0.01))
                                    if abs(actual_n_ctx - expected_ctx_size) <= tolerance:
                                        ctx_verified = True
                                        log.info(f"n_ctx verified: {actual_n_ctx} ≈ {expected_ctx_size} (tolerance ±{tolerance}) for {model}")
                                        add_log_entry(f"✓ Context size verified: n_ctx={actual_n_ctx}", "green")
                                        break
                                    else:
                                        log.debug(f"n_ctx mismatch: got {actual_n_ctx}, expected {expected_ctx_size} ±{tolerance} (attempt {attempt+1}/60)")
                                break  # Got response, don't try other hosts
                        except Exception as e:
                            log.debug(f"Failed to check /props on {host}:{port}: {e}")
                            continue
                    
                    if ctx_verified:
                        break
                        
                    time.sleep(0.5)
                except Exception as e:
                    log.debug(f"Error during n_ctx verification: {e}")
                    time.sleep(0.5)
            
            if not ctx_verified:
                log.warning(f"n_ctx verification timed out for {model} (expected {expected_ctx_size})")
                add_log_entry(f"⚠ Context size verification timed out (expected {expected_ctx_size})", "orange")
                # Don't fail startup - model is running, just n_ctx didn't match in time
                # Proxy will use whatever n_ctx is actually set
            
            # Fetch the actual n_ctx from llama-server for proxy config
            actual_n_ctx = expected_ctx_size  # default fallback
            try:
                import requests
                hosts_to_try = []
                if is_wsl_windows_model:
                    wsl_host = get_server_host()
                    if wsl_host and wsl_host != "127.0.0.1":
                        hosts_to_try.append(wsl_host)
                    hosts_to_try.append("127.0.0.1")
                else:
                    hosts_to_try.append(get_server_host())
                
                for host in hosts_to_try:
                    try:
                        resp = requests.get(f"http://{host}:{port}/props", timeout=2.0)
                        if resp.status_code == 200:
                            props = resp.json()
                            # n_ctx is nested in default_generation_settings in llama-server /props response
                            actual_n_ctx = props.get("default_generation_settings", {}).get("n_ctx", expected_ctx_size)
                            log.info(f"Actual n_ctx from llama-server: {actual_n_ctx} for {model}")
                            break
                    except Exception as e:
                        log.debug(f"Failed to fetch /props from {host}:{port}: {e}")
                        continue
            except Exception as e:
                log.debug(f"Error fetching actual n_ctx: {e}")

        if is_running:
            start_success = True
            with _recent_stops_lock:
                _recent_stops.pop(model, None)
            # Clear start timestamp since model is confirmed running
            with _start_timestamps_lock:
                _start_timestamps.pop(model, None)
            # On WSL with Windows binary, the stored PID is a Linux subprocess PID,
            # but we need the actual Windows process PID for killing.
            # Look up the Windows PID from the port and update the stored PID.
            # Retry briefly: the listener may take a moment to appear in netstat.
            if is_wsl_windows_model:
                windows_pid = None
                for _ in range(20):
                    windows_pid = find_pid_by_port(port, model_platform)
                    if windows_pid:
                        break
                    time.sleep(0.25)
                if windows_pid:
                    log.info(f"Updating WSL PID for {model}: Linux PID={pid} -> Windows PID={windows_pid}")
                    with _wsl_pids_lock:
                        _wsl_pids[model] = windows_pid
                    pid = windows_pid
                else:
                    log.warning(
                        f"Could not resolve Windows PID for {model} on port {port}; "
                        f"keeping wrapper PID {pid} (stop will re-resolve it)"
                    )

            # Run warmup if enabled
            if meta.get("warmup_enabled", False):
                warmup_message = meta.get("warmup_message", "Hello")
                warmup_max_tokens = meta.get("warmup_max_tokens", 10)
                log.info(f"Running warmup for {model} on port {port}")
                add_log_entry(f"🔥 Warmup: {model} on port {port}", "yellow")
                warmup_success = warmup_model(port, warmup_message, warmup_max_tokens)
                if warmup_success:
                    add_log_entry(f"✓ Warmup successful: {model}", "green")
                else:
                    add_log_entry(f"⚠ Warmup failed: {model}", "orange")

            # Start mnemonic-proxy if enabled for this model
            # Model has individual mnemonic_proxy_* fields, construct config dict
            mnemonic_proxy_enabled = getattr(model_dict, 'mnemonic_proxy_enabled', False)
            if mnemonic_proxy_enabled:
                proxy_port = getattr(model_dict, 'mnemonic_proxy_port', 8096)
                data_dir = getattr(model_dict, 'mnemonic_proxy_data_dir', '')
                slot_dir = getattr(model_dict, 'mnemonic_proxy_slot_dir', '')
                tokenizer_path = getattr(model_dict, 'mnemonic_proxy_tokenizer_path', '')
                # Convert path fields for the target platform/backend
                is_windows_binary_for_paths = WSL and model_platform == "windows"
                if data_dir:
                    data_dir = convert_path_for_binary(Path(data_dir), is_windows_binary_for_paths)
                if slot_dir:
                    slot_dir = convert_path_for_binary(Path(slot_dir), is_windows_binary_for_paths)
                if tokenizer_path:
                    tokenizer_path = convert_path_for_binary(Path(tokenizer_path), is_windows_binary_for_paths)
                config_override = getattr(model_dict, 'mnemonic_proxy_config_override', {})
                mcp_enabled = getattr(model_dict, 'mnemonic_proxy_mcp_enabled', False)
                mcp_port = getattr(model_dict, 'mnemonic_proxy_mcp_port', 8133)
                
                log.info(f"Starting mnemonic-proxy for {model} on port {proxy_port}")
                add_log_entry(f"🔗 mnemonic-proxy: {model} on port {proxy_port}", "blue")
                
                proxy_manager = create_proxy_manager(
                    model_name=model,
                    llama_port=port,
                    proxy_port=proxy_port,
                    data_dir=data_dir,
                    slot_dir=slot_dir,
                    tokenizer_path=tokenizer_path,
                    config_override=config_override,
                    mcp_enabled=mcp_enabled,
                    mcp_port=mcp_port,
                )
                
                proxy_started = proxy_manager.start()
                if proxy_started:
                    add_log_entry(f"✓ mnemonic-proxy started: {model} on port {proxy_port}", "green")
                    log.info(f"mnemonic-proxy started successfully for {model} on port {proxy_port}")
                    
                    # Auto-start MCP server if enabled
                    if mcp_enabled:
                        log.info(f"Auto-starting mnemonic-mcp for {model} on port {mcp_port}")
                        add_log_entry(f"🔗 mnemonic-mcp: {model} on port {mcp_port}", "blue")
                        mcp_started = proxy_manager.start_mcp()
                        if mcp_started:
                            add_log_entry(f"✓ mnemonic-mcp started: {model} on port {mcp_port}", "green")
                            log.info(f"mnemonic-mcp started successfully for {model} on port {mcp_port}")
                        else:
                            add_log_entry(
                                f"⚠ mnemonic-mcp failed to start: {model} (see {proxy_manager._resolve_data_dir() / 'mnemonic-mcp.log'})",
                                "orange",
                            )
                            log.warning(f"mnemonic-mcp failed to start for {model} on port {mcp_port}")
                else:
                    add_log_entry(
                        f"⚠ mnemonic-proxy failed to start: {model} (see {proxy_manager.log_path})",
                        "orange",
                    )
                    log.warning(
                        f"mnemonic-proxy failed to start for {model} on port {proxy_port} "
                        f"(log: {proxy_manager.log_path})"
                    )

            log.info(f"Start successful: model={model}, pid={pid}, port={port}, is_running={is_running}")
            log_event("start", model, port, pid, "running")
            return jsonify({"status": "running", "pid": pid, "port": port})
        else:
            log_event("start", model, port, pid, "exited_early")
            if process_died:
                detail = f"server process exited during startup (code {proc.returncode if proc else 'unknown'})"
            else:
                # Port occupied by something we could not kill means the model
                # was started against an in-use port (classic "couldn't bind").
                blocker = _port_has_listener(port)
                if blocker:
                    detail = (
                        f"port {port} is already in use - stop the model that is "
                        f"still bound to it, then start again"
                    )
                else:
                    detail = (
                        f"model did not become ready within "
                        f"{MODEL_READY_TIMEOUT_SECONDS:.0f}s"
                    )
            add_log_entry(f"✗ Start failed: {model} - {detail}", "red")
            return jsonify({"error": detail, "status": "exited"}), 500
    except Exception as e:
        log.exception("Failed to start server for %s", model)
        return jsonify({"error": f"Failed to start server: {str(e)}"}), 500
    finally:
        if not start_success:
            with _start_timestamps_lock:
                _start_timestamps.pop(model, None)


def _kill_listener_process(pid: int, platform: str = 'auto') -> bool:
    """Kill a process listening on a service port and wait for it to exit.

    Used as a fallback when the in-memory proxy manager no longer owns the
    process (e.g. after a Flask restart) but the listener is still alive.
    """
    try:
        killed = _kill_tree(pid, platform=platform)
    except Exception as exc:
        log.warning("Failed to kill lingering service pid=%s: %s", pid, exc)
        return False
    if killed:
        log.info("Killed lingering service pid=%s (platform=%s)", pid, platform)
    return killed


def _kill_lingering_service_listeners(model: str) -> None:
    """Kill any lingering mnemonic-proxy/MCP listeners for a model.

    The in-memory manager can lose ownership of a service (Flask restart,
    unclean exit) while the process keeps holding its port. Such zombies
    interfere with starting the proxy for another model, so the ports are
    always verified after a stop request.

    The lookup is namespace-agnostic on purpose: a model's configured platform
    can be edited while it is stopped, so the surviving listener may live in
    the *other* namespace than the one currently configured.
    """
    try:
        registry = g.registry
        model_dict = None
        for m in registry.list_models():
            if m.name == model:
                model_dict = m
                break
    except Exception as exc:
        log.warning("Could not resolve model '%s' for listener cleanup: %s", model, exc)
        return

    if model_dict is None:
        return

    proxy_port = int(getattr(model_dict, 'mnemonic_proxy_port', 8096) or 8096)
    mcp_enabled = bool(getattr(model_dict, 'mnemonic_proxy_mcp_enabled', False))
    mcp_port = int(getattr(model_dict, 'mnemonic_proxy_mcp_port', 8133) or 8133)

    # The proxy/MCP ports are shared defaults across models. Do not kill a
    # service that another still-running model owns.
    def _port_owned_by_other_model(port: int, kind: str) -> bool:
        try:
            for other in registry.list_models():
                if other.name == model:
                    continue
                if kind == "proxy":
                    if not getattr(other, 'mnemonic_proxy_enabled', False):
                        continue
                    other_port = int(getattr(other, 'mnemonic_proxy_port', 8096) or 8096)
                else:
                    if not getattr(other, 'mnemonic_proxy_mcp_enabled', False):
                        continue
                    other_port = int(getattr(other, 'mnemonic_proxy_mcp_port', 8133) or 8133)
                if other_port != port:
                    continue
                other_manager = get_proxy_manager(other.name)
                if other_manager is None:
                    continue
                # Prefer the tracked process liveness over the health probe:
                # the health endpoint can time out while the proxy itself is
                # still serving requests, which must not cause us to kill a
                # proxy that belongs to a different model.
                try:
                    if other_manager._pid and other_manager._process_alive():
                        return True
                except Exception:
                    if other_manager.is_running():
                        return True
        except Exception as exc:
            log.warning("Could not determine ownership of port %s: %s", port, exc)
        return False

    def _kill_port_listeners(port: int, label: str, kind: str) -> None:
        if _port_owned_by_other_model(port, kind):
            log.info(
                "Skipping %s cleanup on port %s: owned by another running model",
                label, port,
            )
            return
        try:
            targets = find_pids_by_port(port)
        except Exception as exc:
            log.warning("Could not resolve listeners on port %s: %s", port, exc)
            return
        for pid, namespace in targets:
            _kill_listener_process(pid, namespace)
            add_log_entry(
                f"🔧 killed lingering {label} pid={pid} on port {port} ({namespace})",
                "blue",
            )

    if mcp_enabled:
        _kill_port_listeners(mcp_port, "mnemonic-mcp", "mcp")

    _kill_port_listeners(proxy_port, "mnemonic-proxy", "proxy")


@lifecycle_bp.route("/api/stop", methods=["POST"])
def api_stop():
    """Stop a model."""
    registry = g.registry
    
    # Periodic cleanup of stale start locks (also enforces LRU max entries)
    _cleanup_start_locks(registry)
    
    data = request.get_json(force=True) or {}
    model = data.get("model", "").strip()
    if not model:
        return jsonify({"error": "Missing 'model'"}), 400
    models = registry.list_models()
    model_dict = None
    for m in models:
        if m.name == model:
            model_dict = m
            break
    if not model_dict:
        return jsonify({"error": f"Unknown model '{model}'"}), 404
    port = int(model_dict.port)

    success, pid = _stop_model(model, port)
    
    # Stop mnemonic-proxy and MCP if enabled for this model
    if getattr(model_dict, 'mnemonic_proxy_enabled', False):
        mcp_enabled = bool(getattr(model_dict, 'mnemonic_proxy_mcp_enabled', False))

        proxy_manager = get_proxy_manager(model)
        if proxy_manager:
            # Stop MCP server first (if running)
            if mcp_enabled:
                proxy_manager.stop_mcp()
                add_log_entry(f"🔗 mnemonic-mcp stopped: {model}", "blue")
            # Stop proxy (remove_proxy_manager calls manager.stop())
            remove_proxy_manager(model)
            add_log_entry(f"🔗 mnemonic-proxy stopped: {model}", "blue")

        # Always verify the service ports are free afterwards. The manager may
        # have tracked a stale PID while a different process still owns the
        # port (e.g. after a Flask restart or unclean exit). Leaving such a
        # listener alive interferes with starting the proxy for another model.
        _kill_lingering_service_listeners(model)

    return jsonify({"status": "stopped", "pid": pid, "success": success})


# ──────────────────────────────────────────────────────────────────────────────
# Mnemonic Proxy Lifecycle API Endpoints
# ──────────────────────────────────────────────────────────────────────────────

@lifecycle_bp.route("/api/proxy/status/<model>", methods=["GET"])
def api_proxy_status(model):
    """Get mnemonic-proxy status for a model."""
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400
    
    registry = g.registry
    models = registry.list_models()
    model_dict = None
    for m in models:
        if m.name == model:
            model_dict = m
            break
    if not model_dict:
        return jsonify({"error": f"Unknown model '{model}'"}), 404
    
    # Probe the actual services directly. The in-memory manager may have a
    # stale PID after Flask restarts or unclean service exits, so its state is
    # not authoritative for whether the service is currently running.
    from webapp.routes.status import _probe_mcp_health, _probe_proxy_health

    mnemonic_proxy_enabled = getattr(model_dict, 'mnemonic_proxy_enabled', False)
    if not mnemonic_proxy_enabled:
        return jsonify({
            "model_name": model,
            "running": False,
            "enabled": False,
            "message": "mnemonic-proxy not enabled for this model"
        })

    proxy_port = int(getattr(model_dict, 'mnemonic_proxy_port', 8096) or 8096)
    mcp_enabled = bool(getattr(model_dict, 'mnemonic_proxy_mcp_enabled', False))
    mcp_port = int(getattr(model_dict, 'mnemonic_proxy_mcp_port', 8133) or 8133)

    proxy_health = _probe_proxy_health(proxy_port)
    mcp_health = _probe_mcp_health(mcp_port) if mcp_enabled else {
        "running": False,
        "message": "mnemonic-mcp not enabled",
    }

    proxy_manager = get_proxy_manager(model)
    manager_status = proxy_manager.get_status() if proxy_manager else {}
    manager_mcp = manager_status.get("mcp", {}) or {}

    return jsonify({
        "model_name": model,
        "running": bool(proxy_health.get("running")),
        "enabled": True,
        "message": proxy_health.get("message", "mnemonic-proxy not running"),
        "pid": manager_status.get("pid") if proxy_health.get("running") else None,
        "uptime_seconds": manager_status.get("uptime_seconds", 0) if proxy_health.get("running") else 0,
        "proxy_port": proxy_port,
        "llama_port": int(model_dict.port),
        "mcp_enabled": mcp_enabled,
        "mcp_port": mcp_port if mcp_enabled else None,
        "mcp": {
            "enabled": mcp_enabled,
            "running": bool(mcp_health.get("running")),
            "message": mcp_health.get("message", "mnemonic-mcp not running"),
            "port": mcp_port if mcp_enabled else None,
            "pid": manager_mcp.get("pid") if mcp_health.get("running") else None,
            "uptime_seconds": manager_mcp.get("uptime_seconds", 0) if mcp_health.get("running") else 0,
        },
    })


@lifecycle_bp.route("/api/proxy/start/<model>", methods=["POST"])
def api_proxy_start(model):
    """Start mnemonic-proxy for a model."""
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400
    
    registry = g.registry
    models = registry.list_models()
    model_dict = None
    for m in models:
        if m.name == model:
            model_dict = m
            break
    if not model_dict:
        return jsonify({"error": f"Unknown model '{model}'"}), 404
    
    # Check if mnemonic-proxy is enabled for this model
    mnemonic_proxy_enabled = getattr(model_dict, 'mnemonic_proxy_enabled', False)
    if not mnemonic_proxy_enabled:
        return jsonify({"error": "mnemonic-proxy not enabled for this model"}), 400
    
    # Get llama-server port
    llama_port = int(model_dict.port)
    
    # Resolve the model's platform so WSL+Windows models use the right host set
    model_platform = getattr(model_dict, 'llama_cpp_platform', 'auto') or "auto"
    is_wsl_windows_model = WSL and model_platform == "windows"
    
    # Get proxy config from model
    proxy_port = getattr(model_dict, 'mnemonic_proxy_port', 8096)
    data_dir = getattr(model_dict, 'mnemonic_proxy_data_dir', '')
    slot_dir = getattr(model_dict, 'mnemonic_proxy_slot_dir', '')
    tokenizer_path = getattr(model_dict, 'mnemonic_proxy_tokenizer_path', '')
    config_override = getattr(model_dict, 'mnemonic_proxy_config_override', {})
    mcp_enabled = getattr(model_dict, 'mnemonic_proxy_mcp_enabled', False)
    mcp_port = getattr(model_dict, 'mnemonic_proxy_mcp_port', 8133)
    
    # Fetch actual n_ctx from llama-server for proxy config
    actual_n_ctx = 32768  # default fallback
    try:
        import requests
        hosts_to_try = []
        if is_wsl_windows_model:
            wsl_host = get_server_host()
            if wsl_host and wsl_host != "127.0.0.1":
                hosts_to_try.append(wsl_host)
            hosts_to_try.append("127.0.0.1")
        else:
            hosts_to_try.append(get_server_host())
        
        for host in hosts_to_try:
            try:
                resp = requests.get(f"http://{host}:{llama_port}/props", timeout=2.0)
                if resp.status_code == 200:
                    props = resp.json()
                    # n_ctx is nested in default_generation_settings in llama-server /props response
                    actual_n_ctx = props.get("default_generation_settings", {}).get("n_ctx", 32768)
                    log.info(f"Actual n_ctx from llama-server for proxy: {actual_n_ctx}")
                    break
            except Exception as e:
                log.debug(f"Failed to fetch /props from {host}:{llama_port}: {e}")
                continue
    except Exception as e:
        log.debug(f"Error fetching actual n_ctx for proxy: {e}")
    
    # Create and start proxy manager
    # v0.3.24+: proxy auto-discovers window from engine, no need to pass verified_ctx_size
    proxy_manager = create_proxy_manager(
        model_name=model,
        llama_port=llama_port,
        proxy_port=proxy_port,
        data_dir=data_dir,
        slot_dir=slot_dir,
        tokenizer_path=tokenizer_path,
        config_override=config_override,
        mcp_enabled=mcp_enabled,
        mcp_port=mcp_port,
    )
    
    success = proxy_manager.start()
    if success:
        add_log_entry(f"🔗 mnemonic-proxy started: {model} on port {proxy_port}", "green")
        return jsonify({"status": "started", "model": model, "proxy_port": proxy_port})
    else:
        add_log_entry(
            f"⚠ mnemonic-proxy failed to start: {model} (see {proxy_manager.log_path})",
            "orange",
        )
        return jsonify({
            "error": "Failed to start mnemonic-proxy",
            "model": model,
            "log": str(proxy_manager.log_path),
        }), 500


@lifecycle_bp.route("/api/proxy/stop/<model>", methods=["POST"])
def api_proxy_stop(model):
    """Stop mnemonic-proxy (and its MCP server) for a model."""
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400

    success = remove_proxy_manager(model)
    if success:
        add_log_entry(f"🔗 mnemonic-proxy stopped: {model}", "blue")
    else:
        add_log_entry(f"🔗 mnemonic-proxy was not managed in this process: {model}", "orange")

    # Also ensure no lingering listener survives on the configured ports.
    _kill_lingering_service_listeners(model)

    return jsonify({"status": "stopped", "model": model, "success": success})


@lifecycle_bp.route("/api/proxy/logs/<model>", methods=["GET"])
def api_proxy_logs(model):
    """Get mnemonic-proxy logs for a model."""
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400
    
    # Get lines parameter (default 100)
    lines = request.args.get("lines", 100, type=int)
    
    proxy_manager = get_proxy_manager(model)
    if not proxy_manager:
        return jsonify({"error": "mnemonic-proxy not running for this model", "model": model}), 404
    
    logs = proxy_manager.get_logs(lines=lines)
    return jsonify({"model": model, "logs": logs})


@lifecycle_bp.route("/api/proxy/metrics/<model>", methods=["GET"])
def api_proxy_metrics(model):
    """Get mnemonic-proxy metrics for a model."""
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400
    
    proxy_manager = get_proxy_manager(model)
    if not proxy_manager:
        return jsonify({"error": "mnemonic-proxy not running for this model", "model": model}), 404
    
    # Get proxy port from manager
    proxy_port = proxy_manager.proxy_port
    
    try:
        import requests
        # Increased timeout to 15s as proxy metrics endpoint can be slow
        resp = requests.get(f"http://127.0.0.1:{proxy_port}/metrics", timeout=15)
        if resp.status_code == 200:
            # Parse Prometheus metrics format
            metrics = parse_prometheus_metrics(resp.text)
            return jsonify({"model": model, "metrics": metrics, "raw": resp.text})
        else:
            return jsonify({"error": f"Failed to fetch metrics: {resp.status_code}", "model": model}), 502
    except requests.exceptions.Timeout:
        return jsonify({"error": "Proxy metrics endpoint timed out (15s)", "model": model}), 504
    except Exception as e:
        return jsonify({"error": f"Failed to fetch metrics: {str(e)}", "model": model}), 502


def parse_prometheus_metrics(text: str) -> dict:
    """Parse Prometheus metrics text format into a structured dict."""
    metrics = {}
    for line in text.strip().split('\n'):
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        # Format: metric_name{labels} value
        if ' ' in line:
            metric_part, value_str = line.rsplit(' ', 1)
            try:
                value = float(value_str)
            except ValueError:
                continue
            # Parse metric name and labels
            if '{' in metric_part:
                name, labels_part = metric_part.split('{', 1)
                labels_part = labels_part.rstrip('}')
                labels = {}
                for label in labels_part.split(','):
                    if '=' in label:
                        k, v = label.split('=', 1)
                        labels[k] = v.strip('"')
            else:
                name = metric_part
                labels = {}
            if name not in metrics:
                metrics[name] = []
            metrics[name].append({"labels": labels, "value": value})
    return metrics


@lifecycle_bp.route("/api/proxy/strata-context/<model>", methods=["GET"])
def api_proxy_strata_context(model):
    """Get current Strata context from mnemonic-proxy.

    Query parameters:
    - conversation_id: Optional conversation ID to get context for specific conversation.
      If not provided, returns the most recent conversation's context.
    """
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400

    proxy_manager = get_proxy_manager(model)
    if not proxy_manager:
        return jsonify({"error": "mnemonic-proxy not running for this model", "model": model}), 404

    proxy_port = proxy_manager.proxy_port

    # Get optional conversation_id from query params
    conversation_id = request.args.get("conversation_id", "").strip()

    try:
        import json
        import os
        from pathlib import Path

        import requests

        def _candidate_journal_paths(manager):
            """Resolve candidate journal.jsonl paths for a proxy.

            The Flask app and mnemonic-proxy may run with different CWDs, so a
            relative data_dir can point to different locations. Probe the
            manager's resolved path, the process CWD (via /proc/<pid>/cwd), and
            common roots for the configured relative path.
            """
            candidates = []

            def add(p):
                try:
                    rp = Path(p).resolve()
                except Exception:
                    rp = Path(p)
                if rp not in candidates:
                    candidates.append(rp)

            try:
                add(manager._resolve_data_dir() / "journal.jsonl")
            except Exception:
                pass

            raw_dir = getattr(manager, "data_dir", "") or ""
            raw_path = Path(raw_dir) if raw_dir else None
            if raw_path and raw_path.is_absolute():
                add(raw_path / "journal.jsonl")
            elif raw_path:
                add(BASE_DIR / raw_path / "journal.jsonl")
                pid = getattr(manager, "_pid", None) or getattr(getattr(manager, "_process", None), "pid", None)
                if pid:
                    try:
                        cwd = Path(f"/proc/{pid}/cwd").resolve()
                        add(cwd / raw_path / "journal.jsonl")
                    except Exception:
                        pass
                # Fallback: repo root above a worktree-style app cwd.
                try:
                    add(BASE_DIR.parent.parent / raw_path / "journal.jsonl")
                except Exception:
                    pass

            return candidates

        def _has_live_data(live):
            if not live:
                return False
            return any(
                live.get(k) is not None
                for k in ("active_tokens", "active_tokens_est", "virtual_tokens", "cached_tokens", "segment", "mode")
            ) or (live.get("recalls", 0) > 0)

        def parse_journal_for_conversation(journal_path, conv_id):
            """Parse journal.jsonl for the latest request event and recall counts for a conversation."""
            live = {
                "active_tokens": None,
                "active_tokens_est": None,
                "virtual_tokens": None,
                "cached_tokens": None,
                "segment": None,
                "mode": None,
                "recalls": 0,
            }
            if not journal_path or not os.path.exists(journal_path):
                return live

            try:
                with open(journal_path, "r", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            event = json.loads(line)
                        except json.JSONDecodeError:
                            continue

                        if event.get("conv") != conv_id:
                            continue

                        ev_type = event.get("event")
                        if ev_type == "request":
                            live["active_tokens"] = event.get("prompt_tokens")
                            live["active_tokens_est"] = event.get("est_tokens")
                            live["virtual_tokens"] = event.get("virtual_tokens")
                            live["cached_tokens"] = event.get("reused")
                            live["segment"] = event.get("seg")
                            live["mode"] = event.get("mode")
                        elif ev_type in ("recall", "recall_use", "auto_recall"):
                            live["recalls"] += 1
            except Exception:
                pass
            return live

        def find_latest_conversation_id(journal_paths):
            """Return the most recent conversation id seen in journal files."""
            latest_conv = None
            for journal_path in journal_paths:
                if not journal_path or not os.path.exists(journal_path):
                    continue
                try:
                    with open(journal_path, "r", encoding="utf-8") as f:
                        for line in f:
                            line = line.strip()
                            if not line:
                                continue
                            try:
                                event = json.loads(line)
                            except json.JSONDecodeError:
                                continue
                            conv = event.get("conv")
                            if conv:
                                latest_conv = conv
                except Exception:
                    continue
            return latest_conv

        def find_journal_for_conversation(journal_paths, conv_id):
            for journal_path in journal_paths:
                live = parse_journal_for_conversation(journal_path, conv_id)
                if _has_live_data(live):
                    return journal_path, live
            for journal_path in journal_paths:
                if journal_path and os.path.exists(journal_path):
                    return journal_path, parse_journal_for_conversation(journal_path, conv_id)
            return (journal_paths[0] if journal_paths else None), {
                "active_tokens": None,
                "active_tokens_est": None,
                "virtual_tokens": None,
                "cached_tokens": None,
                "segment": None,
                "mode": None,
                "recalls": 0,
            }

        def get_store_stats(port, conv_id):
            try:
                resp = requests.get(
                    f"http://127.0.0.1:{port}/v1/strata/conversations/{conv_id}",
                    timeout=10,
                    headers={"Accept": "application/json"},
                )
                if resp.status_code == 200:
                    return resp.json()
            except Exception:
                pass
            return None

        def list_conversations(port):
            try:
                resp = requests.get(
                    f"http://127.0.0.1:{port}/v1/strata/conversations",
                    timeout=10,
                    headers={"Accept": "application/json"},
                )
                if resp.status_code == 200:
                    return resp.json()
            except Exception:
                pass
            return None

        def build_strata_context(conv_id, journal_paths, store_data=None):
            journal_path, live_data = find_journal_for_conversation(journal_paths, conv_id)
            if store_data is None:
                store_data = get_store_stats(proxy_port, conv_id)

            strata = {
                "conversation_id": conv_id,
                "source": "live+store" if store_data else "live",
            }

            if store_data:
                strata.update({
                    "archived": store_data.get("archived", 0),
                    "archived_tokens": store_data.get("archived_tokens", 0),
                    "masked": store_data.get("masked", 0),
                    "masked_tokens": store_data.get("masked_tokens", 0),
                    "segments": store_data.get("segments", 0),
                    "segment_list": store_data.get("segment_list", []),
                })
            else:
                strata.update({
                    "archived": 0,
                    "archived_tokens": 0,
                    "masked": 0,
                    "masked_tokens": 0,
                    "segments": 0,
                    "segment_list": [],
                })

            strata.update({
                "active_tokens": live_data.get("active_tokens"),
                "active_tokens_est": live_data.get("active_tokens_est"),
                "virtual_tokens": live_data.get("virtual_tokens"),
                "cached_tokens": live_data.get("cached_tokens"),
                "segment": live_data.get("segment"),
                "mode": live_data.get("mode"),
                "recalls": live_data.get("recalls", 0),
            })
            return strata

        journal_paths = _candidate_journal_paths(proxy_manager)

        # If conversation_id provided, use it directly
        if conversation_id:
            strata_context = build_strata_context(conversation_id, journal_paths)
            return jsonify({
                "model": model,
                "strata_context": strata_context,
                "status_code": 200,
                "conversation_id": conversation_id,
            })

        # Otherwise, get the most recent conversation from the proxy store API.
        conv_list = list_conversations(proxy_port)
        strata_context = None
        if conv_list:
            conversations = conv_list.get("conversations", [])
            if conversations:
                latest = conversations[0]
                conv_id = latest.get("conversation")
                if conv_id:
                    strata_context = build_strata_context(conv_id, journal_paths)

        # Fallback: derive the latest conversation from journal.jsonl directly.
        # /v1/strata/conversations may be unavailable in some proxy builds.
        if strata_context is None:
            latest_conv_id = find_latest_conversation_id(journal_paths)
            if latest_conv_id:
                strata_context = build_strata_context(latest_conv_id, journal_paths)

        return jsonify({
            "model": model,
            "strata_context": strata_context,
            "status_code": 200 if strata_context else 404,
            "conversation_id": strata_context.get("conversation_id") if strata_context else None,
        })
    except Exception as e:
        return jsonify({"error": f"Failed to fetch Strata context: {str(e)}", "model": model}), 502

@lifecycle_bp.route("/api/proxy/list", methods=["GET"])
def api_proxy_list():
    """List all mnemonic-proxy instances with their status."""
    proxies = list_proxy_managers()
    return jsonify({"proxies": proxies})


# ──────────────────────────────────────────────────────────────────────────────
# Mnemonic Proxy MCP Server API Endpoints
# ──────────────────────────────────────────────────────────────────────────────

@lifecycle_bp.route("/api/proxy/mcp/start/<model>", methods=["POST"])
def api_proxy_mcp_start(model):
    """Start mnemonic-mcp server for a model."""
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400
    
    proxy_manager = get_proxy_manager(model)
    if not proxy_manager:
        return jsonify({"error": "mnemonic-proxy not running for this model", "model": model}), 404
    
    if not proxy_manager.mcp_enabled:
        return jsonify({"error": "MCP server not enabled for this model"}), 400
    
    success = proxy_manager.start_mcp()
    if success:
        add_log_entry(f"🔗 mnemonic-mcp started: {model} on port {proxy_manager.mcp_port}", "green")
        return jsonify({"status": "started", "model": model, "mcp_port": proxy_manager.mcp_port})
    else:
        add_log_entry(f"⚠ mnemonic-mcp failed to start: {model}", "orange")
        return jsonify({"error": "Failed to start mnemonic-mcp", "model": model}), 500


@lifecycle_bp.route("/api/proxy/mcp/stop/<model>", methods=["POST"])
def api_proxy_mcp_stop(model):
    """Stop mnemonic-mcp server for a model and clean up lingering listeners."""
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400

    proxy_manager = get_proxy_manager(model)
    if proxy_manager:
        success = proxy_manager.stop_mcp()
        if success:
            add_log_entry(f"🔗 mnemonic-mcp stopped: {model}", "blue")
        else:
            add_log_entry(f"🔗 mnemonic-mcp was not running: {model}", "orange")
    else:
        # Manager not present – kill any process still listening on the model's MCP port.
        success = False

    _kill_lingering_service_listeners(model)

    return jsonify({"status": "stopped", "model": model, "success": success})


@lifecycle_bp.route("/api/proxy/mcp/status/<model>", methods=["GET"])
def api_proxy_mcp_status(model):
    """Get mnemonic-mcp server status for a model.

    The service is probed directly so this endpoint remains accurate after a
    Flask restart or when the in-memory manager's tracked PID is stale.
    """
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400

    registry = g.registry
    models = registry.list_models()
    model_dict = None
    for m in models:
        if m.name == model:
            model_dict = m
            break
    if not model_dict:
        return jsonify({"error": f"Unknown model '{model}'"}), 404

    mcp_enabled = bool(getattr(model_dict, 'mnemonic_proxy_mcp_enabled', False))
    if not mcp_enabled:
        return jsonify({
            "model_name": model,
            "enabled": False,
            "running": False,
            "port": None,
            "pid": None,
            "uptime_seconds": 0,
            "message": "mnemonic-mcp not enabled for this model",
        })

    from webapp.routes.status import _probe_mcp_health

    mcp_port = int(getattr(model_dict, 'mnemonic_proxy_mcp_port', 8133) or 8133)
    mcp_health = _probe_mcp_health(mcp_port)
    proxy_manager = get_proxy_manager(model)
    manager_mcp = proxy_manager.get_mcp_status() if proxy_manager else {}

    return jsonify({
        "model_name": model,
        "enabled": True,
        "running": bool(mcp_health.get("running")),
        "port": mcp_port,
        "pid": manager_mcp.get("pid") if mcp_health.get("running") else None,
        "uptime_seconds": manager_mcp.get("uptime_seconds", 0) if mcp_health.get("running") else 0,
        "message": mcp_health.get("message", "mnemonic-mcp not running"),
    })


# ──────────────────────────────────────────────────────────────────────────────
# Mnemonic Proxy Archive API Endpoints
# ──────────────────────────────────────────────────────────────────────────────

@lifecycle_bp.route("/api/proxy/archive/conversations/<model>", methods=["GET"])
def api_proxy_archive_conversations(model):
    """List conversations from mnemonic-proxy archive for a model.
    
    Query parameters:
    - limit: Maximum number of conversations to return (default 50, max 1000)
    """
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400
    
    limit = request.args.get("limit", 50, type=int)
    limit = max(1, min(limit, 1000))  # Clamp to 1-1000
    
    proxy_manager = get_proxy_manager(model)
    if not proxy_manager:
        return jsonify({"error": "mnemonic-proxy not running for this model", "model": model}), 404
    
    proxy_port = proxy_manager.proxy_port
    
    try:
        import requests
        resp = requests.get(
            f"http://127.0.0.1:{proxy_port}/v1/strata/conversations",
            params={"limit": limit},
            timeout=10,
            headers={"Accept": "application/json"},
        )
        if resp.status_code == 200:
            upstream_data = resp.json()
            # Upstream returns {"conversations": [...], ...} - extract the list
            conversations = upstream_data.get("conversations", []) if isinstance(upstream_data, dict) else []
            return jsonify({"model": model, "conversations": conversations})
        else:
            return jsonify({"error": f"Failed to fetch conversations: {resp.status_code}", "model": model}), 502
    except requests.exceptions.Timeout:
        return jsonify({"error": "Archive conversations request timed out", "model": model}), 504
    except Exception as e:
        return jsonify({"error": f"Failed to fetch conversations: {str(e)}", "model": model}), 502


@lifecycle_bp.route("/api/proxy/archive/journal/<model>", methods=["GET"])
def api_proxy_archive_journal(model):
    """Fetch recent journal events from mnemonic-proxy for a model.
    
    Query parameters:
    - limit: Maximum number of events to return (default 100, max 1000)
    - event_type: Filter by event type (e.g., request, mask, guard, compress, error, warn)
    - conversation_id: Filter by conversation ID
    """
    model = model.strip()
    if not model:
        return jsonify({"error": "Missing model name"}), 400
    
    limit = request.args.get("limit", 100, type=int)
    limit = max(1, min(limit, 1000))  # Clamp to 1-1000
    event_type = request.args.get("event_type", "").strip()
    conversation_id = request.args.get("conversation_id", "").strip()
    
    proxy_manager = get_proxy_manager(model)
    if not proxy_manager:
        return jsonify({"error": "mnemonic-proxy not running for this model", "model": model}), 404
    
    proxy_port = proxy_manager.proxy_port
    
    try:
        import requests
        params = {"limit": limit}
        if event_type:
            params["event_type"] = event_type
        if conversation_id:
            params["conversation_id"] = conversation_id
            
        resp = requests.get(
            f"http://127.0.0.1:{proxy_port}/v1/strata/journal",
            params=params,
            timeout=10,
            headers={"Accept": "application/json"},
        )
        if resp.status_code == 200:
            upstream_data = resp.json()
            # Upstream may return an array directly or an envelope {"events": [...]}
            if isinstance(upstream_data, dict) and "events" in upstream_data:
                events = upstream_data.get("events", [])
            elif isinstance(upstream_data, list):
                events = upstream_data
            else:
                events = []
            return jsonify({"model": model, "events": events})
        else:
            return jsonify({"error": f"Failed to fetch journal: {resp.status_code}", "model": model}), 502
    except requests.exceptions.Timeout:
        return jsonify({"error": "Journal request timed out", "model": model}), 504
    except Exception as e:
        return jsonify({"error": f"Failed to fetch journal: {str(e)}", "model": model}), 502
