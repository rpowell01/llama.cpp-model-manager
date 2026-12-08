# Global state and logging utilities
# This module holds shared runtime state and the log_event function.

import threading
import time
import json
import logging
import queue
from pathlib import Path
from collections import deque
from dataclasses import dataclass
from typing import Optional, Tuple
from webapp.config import BASE_DIR, LOG_FILE

try:
    import psutil
    PSUTIL_AVAILABLE = True
except ImportError:
    PSUTIL_AVAILABLE = False

log = logging.getLogger("llamaweb")

# Track recent stop operations to avoid race conditions
_recent_stops: dict[str, float] = {}  # model_name -> timestamp
_recent_stops_lock = threading.Lock()

# Track PIDs for WSL models (since PowerShell can't see Windows process info from Linux)
_wsl_pids: dict[str, int] = {}  # model_name -> pid
_wsl_pids_lock = threading.Lock()

# Track models that are currently starting
_start_timestamps: dict[str, float] = {}
_start_timestamps_lock = threading.Lock()

# Log buffer for real-time streaming (SSE)
# Stores tuples of (timestamp, message, color)
_log_buffer: deque = deque(maxlen=5000)
_log_buffer_lock = threading.Lock()

# Deduplication: track recent log entries to prevent duplicates
# Key: message_hash, Value: last_seen_timestamp (float)
# Max entries to prevent unbounded growth - cleanup runs on every addition
_LOG_DEDUP_MAX_ENTRIES = 1000
_log_dedup_cache: dict = {}
_log_dedup_lock = threading.Lock()

# SSE client connections for log streaming
_sse_clients: list = []
_sse_clients_lock = threading.Lock()


# ==============================================================================
# System Idle Detection Utilities
# ==============================================================================

@dataclass
class IdleThresholds:
    """Thresholds for determining system idle state."""
    cpu_idle_threshold: float = 20.0      # CPU usage percentage
    memory_idle_threshold: float = 80.0   # Memory usage percentage
    check_interval: int = 60              # seconds between checks


class SystemIdleDetector:
    """
    Detects system idle state for "run when idle" scheduling.
    
    Checks:
    - CPU usage < threshold (default 20%)
    - Memory usage < threshold (default 80%)
    - No active user sessions (on Linux/WSL)
    """
    
    def __init__(self, thresholds: Optional[IdleThresholds] = None):
        self.thresholds = thresholds or IdleThresholds()
        self._last_check = 0.0
        self._cached_result: Optional[Tuple[bool, str]] = None
        self._lock = threading.Lock()
    
    def is_system_idle(self) -> Tuple[bool, str]:
        """
        Check if system is idle enough to run benchmarks.
        
        Returns:
            Tuple of (is_idle, reason)
        """
        if not PSUTIL_AVAILABLE:
            return True, "psutil not available - assuming idle"
        
        now = time.time()
        # Cache result for CHECK_INTERVAL seconds
        with self._lock:
            if now - self._last_check < self.thresholds.check_interval and self._cached_result is not None:
                return self._cached_result
        
        try:
            # Check CPU usage (average over 1 second)
            cpu_percent = psutil.cpu_percent(interval=1.0)
            if cpu_percent >= self.thresholds.cpu_idle_threshold:
                result = (False, f"CPU usage {cpu_percent:.1f}% >= {self.thresholds.cpu_idle_threshold}%")
                with self._lock:
                    self._cached_result = result
                    self._last_check = now
                return result
            
            # Check memory usage
            memory = psutil.virtual_memory()
            memory_percent = memory.percent
            if memory_percent >= self.thresholds.memory_idle_threshold:
                result = (False, f"Memory usage {memory_percent:.1f}% >= {self.thresholds.memory_idle_threshold}%")
                with self._lock:
                    self._cached_result = result
                    self._last_check = now
                return result
            
            # Check for active user sessions
            if hasattr(psutil, 'users'):
                users = psutil.users()
                # Filter out system/service accounts
                active_users = [u for u in users if u.name not in ('root', 'systemd', 'daemon')]
                if active_users:
                    user_names = ", ".join(u.name for u in active_users)
                    result = (False, f"Active user sessions: {user_names}")
                    with self._lock:
                        self._cached_result = result
                        self._last_check = now
                    return result
            
            result = (True, "System is idle")
            with self._lock:
                self._cached_result = result
                self._last_check = now
            return result
            
        except Exception as e:
            log.warning(f"Error checking system idle state: {e}")
            # On error, assume idle to not block benchmarks
            result = (True, f"Error checking idle state: {e}")
            with self._lock:
                self._cached_result = result
                self._last_check = now
            return result
    
    def is_model_serving(self, model_name: str, model_info: dict) -> Tuple[bool, str]:
        """
        Check if a specific model is currently serving requests.
        
        This is the existing check for run_when_idle.
        """
        try:
            from webapp.routes.status import get_status_registry
            from webapp.processes import _check_model_ready
            
            registry = get_status_registry()
            model_obj = registry.get_model(model_name)
            port = getattr(model_obj, 'port', 0) if model_obj else model_info.get("port", 0)
            
            if port and _check_model_ready(port, model_name):
                return True, "model_serving_requests"
            
            return False, "model_not_serving"
        except Exception as e:
            log.warning(f"Error checking if model {model_name} is serving: {e}")
            return False, f"check_error: {e}"


# Global idle detector instance
_idle_detector = SystemIdleDetector()


def get_idle_detector() -> SystemIdleDetector:
    """Get the global system idle detector instance."""
    return _idle_detector


def is_system_idle() -> Tuple[bool, str]:
    """Convenience function to check system idle state."""
    return _idle_detector.is_system_idle()


def is_model_serving(model_name: str, model_info: dict) -> Tuple[bool, str]:
    """Convenience function to check if model is serving requests."""
    return _idle_detector.is_model_serving(model_name, model_info)


def log_event(action: str, model: str, port: int | str, pid: int | str | None, status: str) -> None:
    """Append a structured event to the log file and emit an INFO log."""
    ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    entry = json.dumps({"time": ts, "action": action, "model": model, "port": port, "pid": pid, "status": status})
    with open(LOG_FILE, "a", encoding="utf-8") as fh:
        fh.write(entry + "\n")
    # Note: The logger instance will be obtained from the caller's module; do not log here.


def add_log_entry(message: str, color: str = "inherit") -> None:
    """Add a log entry to the buffer and notify SSE clients.
    
    Deduplicates identical messages within a 5-second window to prevent
    duplicate log entries from logger propagation or multiple handlers.
    Normalizes messages by stripping model process timestamps (e.g., "0.34.971.838")
    so that semantically identical messages are deduplicated.
    """
    ts = time.strftime("%H:%M:%S", time.localtime())
    # Normalize message for deduplication: strip model process timestamps like "0.34.971.838"
    import re
    normalized_message = re.sub(r'\b\d+\.\d+\.\d+\.\d+\b', '<timestamp>', message)
    # Create a dedup key from normalized message hash
    import hashlib
    msg_hash = hashlib.md5(normalized_message.encode()).hexdigest()[:16]
    now = time.time()
    
    # Check if this message was already logged recently (within 5 seconds)
    with _log_dedup_lock:
        last_seen = _log_dedup_cache.get(msg_hash, 0)
        if now - last_seen < 5.0:
            return  # Skip duplicate
        _log_dedup_cache[msg_hash] = now
        # Clean up old entries (keep only last 30 seconds)
        cutoff = now - 30.0
        keys_to_remove = [k for k, v in _log_dedup_cache.items() if v < cutoff]
        for k in keys_to_remove:
            del _log_dedup_cache[k]
        # Enforce max entries to prevent unbounded growth
        if len(_log_dedup_cache) > _LOG_DEDUP_MAX_ENTRIES:
            # Remove oldest entries (by timestamp)
            sorted_items = sorted(_log_dedup_cache.items(), key=lambda x: x[1])
            to_remove = len(_log_dedup_cache) - _LOG_DEDUP_MAX_ENTRIES
            for k, _ in sorted_items[:to_remove]:
                del _log_dedup_cache[k]
    
    entry = {"timestamp": ts, "message": message, "color": color}
    
    with _log_buffer_lock:
        _log_buffer.append(entry)
    
    # Notify SSE clients
    _notify_sse_clients(entry)


def _notify_sse_clients(entry: dict) -> None:
    """Send log entry to all connected SSE clients."""
    import json
    data = f"data: {json.dumps(entry)}\n\n"
    
    with _sse_clients_lock:
        # Remove closed connections
        active_clients = []
        for client_queue in _sse_clients:
            try:
                client_queue.put_nowait(data)
                active_clients.append(client_queue)
            except Exception:
                pass  # Client disconnected
        _sse_clients[:] = active_clients


def register_sse_client() -> "queue.Queue":
    """Register a new SSE client and return its queue."""
    client_queue = queue.Queue(maxsize=2000)
    with _sse_clients_lock:
        _sse_clients.append(client_queue)
    return client_queue


def unregister_sse_client(client_queue: "queue.Queue") -> None:
    """Unregister an SSE client."""
    with _sse_clients_lock:
        if client_queue in _sse_clients:
            _sse_clients.remove(client_queue)


def get_recent_logs(limit: int = 100) -> list:
    """Get recent log entries from buffer."""
    with _log_buffer_lock:
        return list(_log_buffer)[-limit:]