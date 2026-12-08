#!/usr/bin/env python3
"""
Background scheduler service that periodically exports metrics for all running models.

This module provides a Scheduler class that runs as a background thread, periodically
checking for running models and exporting metrics for each one via the exporter module.
It also handles scheduled benchmark execution with cron-like scheduling, system idle
detection, and retry logic.

Features:
- Configurable interval (default 60 seconds, minimum 1 second)
- Thread-safe operation
- Graceful error handling (logs but continues)
- Proper cleanup on shutdown
- Integration with Flask application context
- Scheduled benchmark execution with cron-like scheduling
- System idle detection (CPU/memory usage, user activity)
- Retry logic with exponential backoff (max 3 retries)
- Graceful shutdown handling for running benchmarks
"""

import logging
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Optional, Callable, Any
from enum import Enum

try:
    import psutil
    PSUTIL_AVAILABLE = True
except ImportError:
    PSUTIL_AVAILABLE = False
    log = logging.getLogger("llamaweb.scheduler")
    log.warning("psutil not available - system idle detection disabled")

try:
    from croniter import croniter
    CRONITER_AVAILABLE = True
except ImportError:
    CRONITER_AVAILABLE = False
    log = logging.getLogger("llamaweb.scheduler")
    log.warning("croniter not available - cron-like scheduling disabled, using simple time-based scheduling")

from webapp.models import get_models, load_models_cache
from webapp.routes.status import get_status_registry
from webapp.processes import check_port_active, _check_model_ready
from webapp.routes.lifecycle import _cleanup_start_locks

from webapp.config import (
    METRICS_EXPORT_ENABLED,
    METRICS_EXPORT_INTERVAL_SECONDS,
    METRICS_EXPORT_MODELS,
    METRICS_EXPORT_RETENTION_DAYS,
    SCHEDULED_BENCHMARK_ENABLED,
    SCHEDULED_BENCHMARK_NOTIFICATIONS_ENABLED,
    SCHEDULED_BENCHMARK_WEBHOOK_URL,
    SCHEDULED_BENCHMARK_NOTIFY_ON_START,
    SCHEDULED_BENCHMARK_NOTIFY_ON_COMPLETE,
    SCHEDULED_BENCHMARK_NOTIFY_ON_FAILURE,
    SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS,
    SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE,
    load_scheduled_benchmarks,
    save_scheduled_benchmarks,
)

log = logging.getLogger("llamaweb.scheduler")


class JobStatus(Enum):
    """Status of a scheduled benchmark job."""
    PENDING = "pending"
    SCHEDULED = "scheduled"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    SKIPPED = "skipped"
    DISABLED = "disabled"
    RETRYING = "retrying"


@dataclass
class ScheduledBenchmarkJob:
    """
    Represents a scheduled benchmark job with cron-like scheduling support.
    
    This class extends the basic schedule dictionary with job execution logic,
    retry handling, and system idle detection.
    """
    schedule_id: str
    model: str
    schedule_type: str  # "once", "daily", "weekly", "monthly", "cron"
    run_at: str  # ISO datetime for "once", cron expression for "cron", or time spec for others
    benchmark_config: dict = field(default_factory=dict)
    run_when_idle: bool = False
    max_duration_sec: int = 3600
    optimization_target: str = "balanced"
    enabled: bool = True
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    updated_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    last_run: Optional[str] = None
    next_run: Optional[str] = None
    status: str = "scheduled"
    run_count: int = 0
    last_result: Optional[dict] = None
    retry_count: int = 0
    max_retries: int = 3
    _cron_iter: Any = field(default=None, init=False, repr=False)
    
    def __post_init__(self):
        """Initialize cron iterator if using cron schedule."""
        if self.schedule_type == "cron" and CRONITER_AVAILABLE:
            try:
                base_time = datetime.now(timezone.utc)
                self._cron_iter = croniter(self.run_at, base_time)
            except Exception as e:
                log.warning(f"Failed to initialize cron iterator for schedule {self.schedule_id}: {e}")
    
    def calculate_next_run(self) -> Optional[datetime]:
        """Calculate the next run time based on schedule type."""
        now = datetime.now(timezone.utc)
        
        if self.schedule_type == "once":
            try:
                run_dt = datetime.fromisoformat(self.run_at.replace('Z', '+00:00'))
                if run_dt.tzinfo is None:
                    run_dt = run_dt.replace(tzinfo=timezone.utc)
                return run_dt if run_dt > now else None
            except (ValueError, AttributeError):
                return None
        
        elif self.schedule_type == "cron" and CRONITER_AVAILABLE and self._cron_iter:
            try:
                return self._cron_iter.get_next(datetime)
            except Exception:
                return None
        
        elif self.schedule_type == "daily":
            try:
                hour, minute = map(int, self.run_at.split(":"))
                next_run = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
                if next_run <= now:
                    from datetime import timedelta
                    next_run += timedelta(days=1)
                return next_run
            except (ValueError, IndexError):
                return None
        
        elif self.schedule_type == "weekly":
            try:
                parts = self.run_at.split()
                if len(parts) == 2:
                    day_str, time_str = parts
                    hour, minute = map(int, time_str.split(":"))
                    day_map = {"mon": 0, "tue": 1, "wed": 2, "thu": 3, "fri": 4, "sat": 5, "sun": 6}
                    if day_str.lower() in day_map:
                        target_weekday = day_map[day_str.lower()]
                    else:
                        target_weekday = int(day_str)
                    from datetime import timedelta
                    next_run = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
                    days_ahead = target_weekday - next_run.weekday()
                    if days_ahead < 0:
                        days_ahead += 7
                    next_run += timedelta(days=days_ahead)
                    # If the target day is today but the time has already passed, schedule for next week
                    if next_run <= now:
                        next_run += timedelta(days=7)
                    return next_run
            except (ValueError, IndexError):
                return None
        
        elif self.schedule_type == "monthly":
            try:
                parts = self.run_at.split()
                if len(parts) == 2:
                    day_str, time_str = parts
                    hour, minute = map(int, time_str.split(":"))
                    target_day = int(day_str)
                    import calendar
                    next_run = now.replace(day=min(target_day, 28), hour=hour, minute=minute, second=0, microsecond=0)
                    try:
                        next_run = next_run.replace(day=target_day)
                    except ValueError:
                        last_day = calendar.monthrange(next_run.year, next_run.month)[1]
                        next_run = next_run.replace(day=last_day)
                    if next_run <= now:
                        if next_run.month == 12:
                            next_run = next_run.replace(year=next_run.year + 1, month=1)
                        else:
                            next_run = next_run.replace(month=next_run.month + 1)
                        try:
                            next_run = next_run.replace(day=target_day)
                        except ValueError:
                            last_day = calendar.monthrange(next_run.year, next_run.month)[1]
                            next_run = next_run.replace(day=last_day)
                    return next_run
            except (ValueError, IndexError):
                return None
        
        return None
    
    def is_due(self) -> bool:
        """Check if the job is due to run."""
        if not self.enabled:
            return False
        if self.status not in ("scheduled", "pending"):
            return False
        if not self.next_run:
            return False
        try:
            next_run = datetime.fromisoformat(self.next_run.replace('Z', '+00:00'))
            if next_run.tzinfo is None:
                next_run = next_run.replace(tzinfo=timezone.utc)
            return next_run <= datetime.now(timezone.utc)
        except (ValueError, AttributeError):
            return False
    
    def to_dict(self) -> dict:
        """Convert job to dictionary for persistence."""
        return {
            "schedule_id": self.schedule_id,
            "model": self.model,
            "schedule_type": self.schedule_type,
            "run_at": self.run_at,
            "benchmark_config": self.benchmark_config,
            "run_when_idle": self.run_when_idle,
            "max_duration_sec": self.max_duration_sec,
            "optimization_target": self.optimization_target,
            "enabled": self.enabled,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "last_run": self.last_run,
            "next_run": self.next_run,
            "status": self.status,
            "run_count": self.run_count,
            "last_result": self.last_result,
            "retry_count": self.retry_count,
            "max_retries": self.max_retries,
        }
    
    @classmethod
    def from_dict(cls, data: dict) -> 'ScheduledBenchmarkJob':
        """Create job from dictionary."""
        job = cls(
            schedule_id=data.get("schedule_id", ""),
            model=data.get("model", ""),
            schedule_type=data.get("schedule_type", "once"),
            run_at=data.get("run_at", ""),
            benchmark_config=data.get("benchmark_config", {}),
            run_when_idle=data.get("run_when_idle", False),
            max_duration_sec=data.get("max_duration_sec", 3600),
            optimization_target=data.get("optimization_target", "balanced"),
            enabled=data.get("enabled", True),
            created_at=data.get("created_at", datetime.now(timezone.utc).isoformat()),
            updated_at=data.get("updated_at", datetime.now(timezone.utc).isoformat()),
            last_run=data.get("last_run"),
            next_run=data.get("next_run"),
            status=data.get("status", "scheduled"),
            run_count=data.get("run_count", 0),
            last_result=data.get("last_result"),
            retry_count=data.get("retry_count", 0),
            max_retries=data.get("max_retries", 3),
        )
        return job


class SystemIdleDetector:
    """
    Detects system idle state for "run when idle" scheduling.
    
    Checks:
    - CPU usage < 20%
    - Memory usage < 80%
    - No active user sessions (on Linux)
    - No active model serving requests (existing check)
    """
    
    # Thresholds for idle detection
    CPU_IDLE_THRESHOLD = 20.0  # CPU usage percentage
    MEMORY_IDLE_THRESHOLD = 80.0  # Memory usage percentage
    CHECK_INTERVAL = 60  # seconds between checks
    
    def __init__(self):
        self._last_check = 0.0
        self._cached_result = None
    
    def is_system_idle(self) -> tuple[bool, str]:
        """
        Check if system is idle enough to run benchmarks.
        
        Returns:
            Tuple of (is_idle, reason)
        """
        if not PSUTIL_AVAILABLE:
            return True, "psutil not available - assuming idle"
        
        now = time.time()
        # Cache result for CHECK_INTERVAL seconds
        if now - self._last_check < self.CHECK_INTERVAL and self._cached_result is not None:
            return self._cached_result
        
        try:
            # Check CPU usage (average over 1 second)
            cpu_percent = psutil.cpu_percent(interval=1.0)
            if cpu_percent >= self.CPU_IDLE_THRESHOLD:
                self._cached_result = (False, f"CPU usage {cpu_percent:.1f}% >= {self.CPU_IDLE_THRESHOLD}%")
                self._last_check = now
                return self._cached_result
            
            # Check memory usage
            memory = psutil.virtual_memory()
            memory_percent = memory.percent
            if memory_percent >= self.MEMORY_IDLE_THRESHOLD:
                self._cached_result = (False, f"Memory usage {memory_percent:.1f}% >= {self.MEMORY_IDLE_THRESHOLD}%")
                self._last_check = now
                return self._cached_result
            
            # Check for active user sessions on Linux
            if hasattr(psutil, 'users'):
                users = psutil.users()
                # Filter out system/service accounts
                active_users = [u for u in users if u.name not in ('root', 'systemd', 'daemon')]
                if active_users:
                    user_names = ", ".join(u.name for u in active_users)
                    self._cached_result = (False, f"Active user sessions: {user_names}")
                    self._last_check = now
                    return self._cached_result
            
            self._cached_result = (True, "System is idle")
            self._last_check = now
            return self._cached_result
            
        except Exception as e:
            log.warning(f"Error checking system idle state: {e}")
            # On error, assume idle to not block benchmarks
            self._cached_result = (True, f"Error checking idle state: {e}")
            self._last_check = now
            return self._cached_result
    
    def is_model_serving(self, model_name: str, model_info: dict) -> tuple[bool, str]:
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


class Scheduler:
    """
    Background scheduler that periodically exports metrics for running models
    and executes scheduled benchmarks.
    
    The scheduler runs as a daemon thread and periodically:
    1. Gets the list of model configurations
    2. Checks which models are currently running (port active)
    3. Exports metrics for each running model via the exporter module
    4. Checks and executes scheduled benchmarks with cron-like scheduling
    5. Handles retries with exponential backoff
    6. Supports graceful shutdown
    
    Usage:
        scheduler = Scheduler(app, interval=60)
        scheduler.start()
        # ... later ...
        scheduler.stop()
    """
    
    def __init__(self, app, interval: Optional[int] = None):
        """
        Initialize the scheduler.
        
        Args:
            app: Flask application instance
            interval: Export interval in seconds. Defaults to the
                METRICS_EXPORT_INTERVAL_SECONDS config value (default 60).
                Minimum 1 second.
        """
        self.app = app
        # Whether automatic metrics export is enabled at all
        self.enabled = METRICS_EXPORT_ENABLED
        # Resolve interval: explicit argument > config value > 60 default
        if interval is None:
            interval = METRICS_EXPORT_INTERVAL_SECONDS
        # Validate interval - enforce 1-3600 second range
        if interval < 1:
            log.warning("Interval %d is less than 1 second, defaulting to 60", interval)
            interval = 60
        elif interval > 3600:
            log.warning("Interval %d is greater than 3600 seconds, clamping to 3600", interval)
            interval = 3600
        self.interval = interval
        # Optional allowlist of models to export (empty = all running models)
        self.export_models = set(METRICS_EXPORT_MODELS)
        # Retention period for CSV cleanup (days). 0 = disabled.
        self.retention_days = METRICS_EXPORT_RETENTION_DAYS
        # Cleanup runs daily (86400 seconds)
        self.cleanup_interval = 86400
        self._last_cleanup = 0.0
        self._thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._lock = threading.Lock()
        self._running = False
        # Track running benchmark threads for graceful shutdown
        self._benchmark_threads: list[threading.Thread] = []
        self._benchmark_threads_lock = threading.Lock()
        # Idle detector for run_when_idle
        self._idle_detector = SystemIdleDetector()
        # Shutdown flag
        self._shutting_down = False
    
    def start(self) -> None:
        """Start the scheduler background thread."""
        if not self.enabled:
            log.info("Metrics export is disabled; scheduler will not run")
            return
        
        with self._lock:
            if self._running:
                log.warning("Scheduler is already running")
                return
            
            self._stop_event.clear()
            self._shutting_down = False
            self._thread = threading.Thread(target=self._run, daemon=True)
            self._thread.start()
            self._running = True
            log.info("Scheduler started with %d-second interval", self.interval)
    
    def stop(self, wait_for_benchmarks: bool = True, timeout: int = 30) -> None:
        """
        Stop the scheduler background thread.
        
        Args:
            wait_for_benchmarks: If True, wait for running benchmarks to complete
            timeout: Maximum time to wait for benchmarks to finish (seconds)
        """
        with self._lock:
            if not self._running:
                return
            
            self._shutting_down = True
            self._stop_event.set()
            
            # Wait for scheduler thread to finish
            if self._thread is not None:
                self._thread.join(timeout=10)
            
            self._running = False
            log.info("Scheduler thread stopped")
        
        # Wait for benchmark threads if requested
        if wait_for_benchmarks:
            self._wait_for_benchmarks(timeout)
        
        log.info("Scheduler stopped")
    
    def _wait_for_benchmarks(self, timeout: int) -> None:
        """Wait for running benchmark threads to complete."""
        start_time = time.time()
        
        while True:
            with self._benchmark_threads_lock:
                # Filter out finished threads
                active_threads = [t for t in self._benchmark_threads if t.is_alive()]
                self._benchmark_threads = active_threads
                
                if not active_threads:
                    log.info("All benchmark threads completed")
                    break
            
            if time.time() - start_time >= timeout:
                log.warning(f"Timeout waiting for {len(active_threads)} benchmark threads to complete")
                break
            
            time.sleep(1)
    
    def _register_benchmark_thread(self, thread: threading.Thread) -> None:
        """Register a benchmark thread for tracking."""
        with self._benchmark_threads_lock:
            self._benchmark_threads.append(thread)
    
    def _unregister_benchmark_thread(self, thread: threading.Thread) -> None:
        """Unregister a completed benchmark thread."""
        with self._benchmark_threads_lock:
            if thread in self._benchmark_threads:
                self._benchmark_threads.remove(thread)
    
    def _run(self) -> None:
        """Main scheduler loop running in a background thread."""
        log.info("Scheduler thread started")
        
        try:
            # Initialize models cache within the app context
            with self.app.app_context():
                load_models_cache()
            
            while not self._stop_event.is_set():
                try:
                    self._export_cycle()
                    self._maybe_cleanup()
                    # Clean up scheduled benchmark history
                    if SCHEDULED_BENCHMARK_ENABLED:
                        self._cleanup_scheduled_benchmark_history()
                    # Check and execute scheduled benchmarks
                    if SCHEDULED_BENCHMARK_ENABLED:
                        self._check_scheduled_benchmarks()
                except Exception as e:
                    log.error("Error in scheduler export cycle: %s", e, exc_info=True)
                
                # Wait for next cycle, but check stop_event periodically
                self._stop_event.wait(timeout=self.interval)
        
        finally:
            # Ensure _running flag is reset even if thread exits unexpectedly
            with self._lock:
                self._running = False
            log.info("Scheduler thread exiting")
    
    def _maybe_cleanup(self) -> None:
        """Run CSV cleanup if retention is enabled and enough time has passed."""
        if self.retention_days <= 0:
            return
        
        now = time.time()
        if now - self._last_cleanup >= self.cleanup_interval:
            try:
                with self.app.app_context():
                    from webapp.exporter import cleanup_metrics_exports
                    result = cleanup_metrics_exports(self.retention_days)
                    if result.get("deleted"):
                        log.info("Scheduled cleanup removed %d old CSV files", len(result["deleted"]))
                    if result.get("errors"):
                        log.warning("Scheduled cleanup errors: %s", result["errors"])
            except Exception as e:
                log.error("Error during scheduled metrics cleanup: %s", e, exc_info=True)
            finally:
                self._last_cleanup = now
    
    def _send_webhook_notification(self, payload: dict) -> bool:
        """
        Send a webhook notification.
        
        Supports Discord and Slack webhook formats (auto-detected by URL).
        Falls back to generic JSON POST for other webhooks.
        
        Args:
            payload: The notification payload to send
            
        Returns:
            True if successful, False otherwise
        """
        if not SCHEDULED_BENCHMARK_NOTIFICATIONS_ENABLED:
            return False
        
        webhook_url = SCHEDULED_BENCHMARK_WEBHOOK_URL
        if not webhook_url:
            return False
        
        try:
            import requests
            
            # Detect webhook type by URL
            is_discord = "discord.com/api/webhooks" in webhook_url or "discordapp.com/api/webhooks" in webhook_url
            is_slack = "hooks.slack.com/services" in webhook_url
            
            if is_discord:
                # Discord webhook format
                discord_payload = {
                    "content": payload.get("content", ""),
                    "embeds": payload.get("embeds", []),
                    "username": payload.get("username", "llama.cpp Model Manager"),
                    "avatar_url": payload.get("avatar_url", ""),
                }
                # Remove empty fields
                discord_payload = {k: v for k, v in discord_payload.items() if v}
                response = requests.post(webhook_url, json=discord_payload, timeout=10)
            elif is_slack:
                # Slack webhook format
                slack_payload = {
                    "text": payload.get("content", ""),
                    "blocks": payload.get("blocks", []),
                    "username": payload.get("username", "llama.cpp Model Manager"),
                    "icon_url": payload.get("avatar_url", ""),
                }
                # Remove empty fields
                slack_payload = {k: v for k, v in slack_payload.items() if v}
                response = requests.post(webhook_url, json=slack_payload, timeout=10)
            else:
                # Generic JSON webhook
                response = requests.post(webhook_url, json=payload, timeout=10)
            
            response.raise_for_status()
            log.debug("Webhook notification sent successfully")
            return True
            
        except Exception as e:
            log.warning("Failed to send webhook notification: %s", e)
            return False
    
    def _send_benchmark_start_notification(self, schedule_id: str, model_name: str, schedule: dict) -> None:
        """Send notification when a scheduled benchmark starts."""
        if not SCHEDULED_BENCHMARK_NOTIFY_ON_START:
            return
        
        schedule_type = schedule.get("schedule_type", "once")
        run_at = schedule.get("run_at", "")
        optimization_target = schedule.get("optimization_target", "balanced")
        max_duration = schedule.get("max_duration_sec", 3600)
        
        content = f"🚀 **Scheduled Benchmark Started**\n**Model:** {model_name}\n**Schedule:** {schedule_id[:8]}... ({schedule_type} at {run_at})\n**Target:** {optimization_target}\n**Max Duration:** {max_duration}s"
        
        embed = {
            "title": "Scheduled Benchmark Started",
            "color": 0x3498db,  # Blue
            "fields": [
                {"name": "Model", "value": model_name, "inline": True},
                {"name": "Schedule ID", "value": schedule_id, "inline": True},
                {"name": "Type", "value": schedule_type, "inline": True},
                {"name": "Run At", "value": run_at, "inline": True},
                {"name": "Optimization Target", "value": optimization_target, "inline": True},
                {"name": "Max Duration", "value": f"{max_duration}s", "inline": True},
            ],
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        
        self._send_webhook_notification({
            "content": content,
            "embeds": [embed],
        })
    
    def _send_benchmark_complete_notification(self, schedule_id: str, model_name: str, schedule: dict, result: dict) -> None:
        """Send notification when a scheduled benchmark completes successfully."""
        if not SCHEDULED_BENCHMARK_NOTIFY_ON_COMPLETE:
            return
        
        successful_configs = result.get("configs_successful", 0)
        total_configs = result.get("configs_tested", 0)
        optimal_settings = result.get("optimal_settings", {})
        duration = result.get("duration_sec", 0)
        cached = result.get("cached", False)
        attempt = result.get("attempt", 1)
        
        # Extract key settings for summary
        gpu_layers = optimal_settings.get("n_gpu_layers", optimal_settings.get("gpu_layers", "N/A"))
        threads = optimal_settings.get("threads", "N/A")
        batch_size = optimal_settings.get("batch_size", "N/A")
        
        content = f"✅ **Scheduled Benchmark Completed**\n**Model:** {model_name}\n**Schedule:** {schedule_id[:8]}...\n**Configs Tested:** {total_configs} ({successful_configs} successful)\n**Duration:** {duration:.1f}s\n**Cached:** {'Yes' if cached else 'No'}\n**Attempt:** {attempt}"
        
        if successful_configs > 0:
            content += f"\n**Best Config:** GPU Layers: {gpu_layers}, Threads: {threads}, Batch: {batch_size}"
        
        embed = {
            "title": "Scheduled Benchmark Completed",
            "color": 0x2ecc71,  # Green
            "fields": [
                {"name": "Model", "value": model_name, "inline": True},
                {"name": "Schedule ID", "value": schedule_id, "inline": True},
                {"name": "Configs Tested", "value": str(total_configs), "inline": True},
                {"name": "Successful", "value": str(successful_configs), "inline": True},
                {"name": "Duration", "value": f"{duration:.1f}s", "inline": True},
                {"name": "Attempt", "value": str(attempt), "inline": True},
            ],
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        
        if successful_configs > 0:
            embed["fields"].extend([
                {"name": "GPU Layers", "value": str(gpu_layers), "inline": True},
                {"name": "Threads", "value": str(threads), "inline": True},
                {"name": "Batch Size", "value": str(batch_size), "inline": True},
            ])
        
        self._send_webhook_notification({
            "content": content,
            "embeds": [embed],
        })
    
    def _send_benchmark_failure_notification(self, schedule_id: str, model_name: str, schedule: dict, error: str, attempt: int, max_retries: int, will_retry: bool) -> None:
        """Send notification when a scheduled benchmark fails."""
        if not SCHEDULED_BENCHMARK_NOTIFY_ON_FAILURE:
            return
        
        content = f"❌ **Scheduled Benchmark Failed**\n**Model:** {model_name}\n**Schedule:** {schedule_id[:8]}...\n**Error:** {error}\n**Attempt:** {attempt}/{max_retries + 1}"
        
        if will_retry:
            content += f"\n**Status:** Will retry (attempt {attempt + 1})"
        else:
            content += f"\n**Status:** All retries exhausted"
        
        embed = {
            "title": "Scheduled Benchmark Failed",
            "color": 0xe74c3c,  # Red
            "fields": [
                {"name": "Model", "value": model_name, "inline": True},
                {"name": "Schedule ID", "value": schedule_id, "inline": True},
                {"name": "Error", "value": error[:1000], "inline": False},
                {"name": "Attempt", "value": f"{attempt}/{max_retries + 1}", "inline": True},
                {"name": "Will Retry", "value": "Yes" if will_retry else "No", "inline": True},
            ],
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        
        self._send_webhook_notification({
            "content": content,
            "embeds": [embed],
        })
    
    def _cleanup_scheduled_benchmark_history(self) -> None:
        """Clean up old scheduled benchmark execution history based on retention config."""
        if SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS <= 0:
            return
        
        try:
            with self.app.app_context():
                schedules = load_scheduled_benchmarks()
                now = datetime.now(timezone.utc)
                cutoff = now.timestamp() - (SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS * 86400)
                cleaned = 0
                
                for schedule_id, schedule in schedules.items():
                    # Clean up old history entries
                    history = schedule.get("history", [])
                    if history:
                        original_len = len(history)
                        # Keep entries newer than cutoff, up to max history per schedule
                        filtered = [
                            h for h in history
                            if h.get("timestamp", 0) > cutoff
                        ][-SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE:]
                        if len(filtered) < original_len:
                            schedule["history"] = filtered
                            cleaned += original_len - len(filtered)
                    
                    # Also enforce max history limit on last_result if it exists
                    # (last_result is the most recent run, keep it but trim history)
                
                if cleaned > 0:
                    save_scheduled_benchmarks(schedules)
                    log.info("Cleaned up %d old scheduled benchmark history entries", cleaned)
                    
        except Exception as e:
            log.error("Error cleaning up scheduled benchmark history: %s", e, exc_info=True)
    
    def _export_cycle(self) -> None:
        """One cycle: check running models and export metrics for each.
        
        Returns immediately when automatic export is disabled, so toggling
        ``enabled`` at runtime stops further exports without stopping the
        thread itself. However, start lock cleanup runs regardless of export
        enabled state to prevent unbounded growth of _start_locks.
        """
        # Use Flask app context for cleanup (runs regardless of export enabled)
        with self.app.app_context():
            # Get model registry
            registry = get_status_registry()
            
            # Clean up stale start locks periodically (always runs)
            _cleanup_start_locks(registry)
        
        if not self.enabled:
            return
        # Use Flask app context for metrics export
        with self.app.app_context():
            # Get all models
            models = get_models()
            model_names = list(models.keys())
            
            if not model_names:
                return
            
            # Check which models are running
            running_models = self._get_running_models(registry, model_names)
            
            # Export metrics for each running model
            # Respect the configured model allowlist, if any
            if self.export_models:
                running_models = [m for m in running_models if m in self.export_models]
            
            for model_name in running_models:
                if self._stop_event.is_set():
                    break
                try:
                    self._export_model_metrics(model_name)
                except Exception as e:
                    # A model can go down between the port-activity check and the
                    # metrics fetch (race condition), or its /metrics endpoint can
                    # be briefly unresponsive. These are expected operational events,
                    # not bugs — the scheduler retries on the next cycle. Log at
                    # WARNING without a traceback to avoid noisy console spam.
                    log.warning(
                        "Failed to export metrics for model '%s': %s",
                        model_name, e,
                    )
    
    def _get_running_models(self, registry, model_names: list[str]) -> list[str]:
        """Check which models from the list are currently running."""
        running = []
        
        for model_name in model_names:
            if self._stop_event.is_set():
                break
            
            # Get model metadata - use registry for both local and remote modes
            model = registry.get_model(model_name)
            if model is None:
                # Fallback to local cache if registry doesn't have it
                models = get_models()
                if model_name not in models:
                    continue
                meta = models[model_name]
                port = meta.get("port", 0)
            else:
                # Use port from the Model object (works for both local and remote)
                port = getattr(model, 'port', 0)
            
            if not port:
                continue
            
            # Check if port is active AND the specific model is running on it
            if _check_model_ready(port, model_name):
                running.append(model_name)
        
        return running
    
    def _export_model_metrics(self, model_name: str) -> dict:
        """
        Export metrics for a single model using the exporter module.
        
        Calls :func:`exporter.export_metrics_for_model` in-process instead of
        making an HTTP round-trip to ``/api/export-metrics``. This keeps the
        periodic export independent of the UI/Flask request stack and avoids
        the overhead of an HTTP request per model per cycle.
        
        Args:
            model_name: Name of the model to export metrics for.
        
        Returns:
            The result dict returned by :func:`exporter.export_metrics_for_model`.
        
        Raises:
            Any exception raised by the exporter (for example when the model
            is not running or its metrics endpoint is unreachable). These are
            caught and logged by :meth:`_export_cycle`.
        """
        # Imported locally to keep the exporter module optional at import time
        # and to avoid any import-order coupling with the Flask app.
        from webapp.exporter import export_metrics_for_model
        
        result = export_metrics_for_model(model_name)
        log.debug(
            "Exported metrics for model '%s': %s",
            model_name,
            result.get("status"),
        )
        return result
    
    def _check_scheduled_benchmarks(self) -> None:
        """
        Check for scheduled benchmarks that are due to run and execute them.
        
        This method runs within the scheduler loop and checks all enabled
        scheduled benchmarks to see if their next_run time has passed.
        Handles retry logic with exponential backoff.
        """
        try:
            with self.app.app_context():
                schedules_data = load_scheduled_benchmarks()
                now = datetime.now(timezone.utc)
                
                for schedule_id, schedule_data in schedules_data.items():
                    if self._stop_event.is_set() or self._shutting_down:
                        break
                    
                    # Convert to job object for easier handling
                    job = ScheduledBenchmarkJob.from_dict(schedule_data)
                    
                    # Skip disabled schedules
                    if not job.enabled:
                        continue
                    
                    # Skip if status is not scheduled or pending
                    if job.status not in ("scheduled", "pending"):
                        continue
                    
                    # Check if it's time to run
                    if not job.is_due():
                        continue
                    
                    # Check run_when_idle condition
                    if job.run_when_idle:
                        models = get_models()
                        model_info = models.get(job.model)
                        if model_info:
                            is_serving, reason = self._idle_detector.is_model_serving(job.model, model_info)
                            if is_serving:
                                log.info(f"Model '{job.model}' is currently serving requests, skipping scheduled benchmark (run_when_idle=True)")
                                job.status = "scheduled"
                                job.last_run = datetime.now(timezone.utc).isoformat()
                                job.last_result = {"skipped": True, "reason": reason}
                                # Recalculate next run
                                next_run = job.calculate_next_run()
                                job.next_run = next_run.isoformat() if next_run else None
                                job.updated_at = datetime.now(timezone.utc).isoformat()
                                # Save updated schedule
                                schedules_data[schedule_id] = job.to_dict()
                                save_scheduled_benchmarks(schedules_data)
                                continue
                            
                            # Also check system idle state
                            is_idle, idle_reason = self._idle_detector.is_system_idle()
                            if not is_idle:
                                log.info(f"System not idle, deferring scheduled benchmark {schedule_id}: {idle_reason}")
                                job.status = "pending"
                                job.updated_at = datetime.now(timezone.utc).isoformat()
                                schedules_data[schedule_id] = job.to_dict()
                                save_scheduled_benchmarks(schedules_data)
                                continue
                    
                    log.info(f"Scheduled benchmark {schedule_id} for model '{job.model}' is due, executing")
                    
                    # Send start notification
                    self._send_benchmark_start_notification(schedule_id, job.model, job.to_dict())
                    
                    # Execute benchmark asynchronously with retry logic
                    thread = threading.Thread(
                        target=self._execute_scheduled_benchmark_with_retry,
                        args=(schedule_id, job, schedules_data),
                        daemon=True
                    )
                    self._register_benchmark_thread(thread)
                    thread.start()
                    
                    # Update schedule immediately to prevent duplicate runs
                    job.status = "running"
                    job.last_run = datetime.now(timezone.utc).isoformat()
                    job.updated_at = datetime.now(timezone.utc).isoformat()
                    schedules_data[schedule_id] = job.to_dict()
                    save_scheduled_benchmarks(schedules_data)
        
        except Exception as e:
            log.error("Error checking scheduled benchmarks: %s", e, exc_info=True)
    
    def _execute_scheduled_benchmark_with_retry(self, schedule_id: str, job: ScheduledBenchmarkJob, schedules_data: dict) -> None:
        """
        Execute a scheduled benchmark with retry logic (exponential backoff).
        
        This method runs within a Flask app context (called from a thread).
        """
        try:
            with self.app.app_context():
                self._execute_benchmark_job(schedule_id, job, schedules_data)
        finally:
            # Unregister this thread (the calling thread, not a wrapper)
            self._unregister_benchmark_thread(threading.current_thread())
    
    def _execute_benchmark_job(self, schedule_id: str, job: ScheduledBenchmarkJob, schedules_data: dict) -> None:
        """
        Execute the actual benchmark for a job with retry logic.
        
        This runs within a Flask app context.
        """
        from webapp.optimizer import BenchmarkOptimizer
        import webapp.config as config
        from webapp.config import resolve_model_path
        from webapp.routes.system import get_models
        
        max_retries = job.max_retries
        base_delay = 60  # seconds
        
        for attempt in range(max_retries + 1):
            if self._stop_event.is_set() or self._shutting_down:
                log.info(f"Benchmark {schedule_id} cancelled due to shutdown")
                job.status = "pending"
                job.updated_at = datetime.now(timezone.utc).isoformat()
                schedules_data[schedule_id] = job.to_dict()
                save_scheduled_benchmarks(schedules_data)
                return
            
            if attempt > 0:
                # Exponential backoff: 60s, 120s, 240s, ...
                delay = base_delay * (2 ** (attempt - 1))
                log.info(f"Retrying benchmark {schedule_id} (attempt {attempt + 1}/{max_retries + 1}) after {delay}s delay")
                job.status = "retrying"
                job.retry_count = attempt
                job.updated_at = datetime.now(timezone.utc).isoformat()
                schedules_data[schedule_id] = job.to_dict()
                save_scheduled_benchmarks(schedules_data)
                
                # Wait with periodic shutdown checks
                for _ in range(delay):
                    if self._stop_event.is_set() or self._shutting_down:
                        log.info(f"Benchmark {schedule_id} cancelled during retry wait")
                        job.status = "pending"
                        job.updated_at = datetime.now(timezone.utc).isoformat()
                        schedules_data[schedule_id] = job.to_dict()
                        save_scheduled_benchmarks(schedules_data)
                        return
                    time.sleep(1)
            
            try:
                model_name = job.model
                models = get_models()
                model_info = models.get(model_name)
                
                if not model_info:
                    log.error(f"Model '{model_name}' not found for schedule {schedule_id}")
                    raise ValueError(f"Model '{model_name}' not found")
                
                model_path_str = model_info.get("model_path", "")
                if not model_path_str:
                    raise ValueError(f"Model '{model_name}' has no associated file path")
                
                # Resolve model path
                model_path = resolve_model_path(model_path_str)
                if not model_path.exists():
                    raise FileNotFoundError(f"Model file not found: {model_path}")
                
                # Update status to running
                job.status = "running"
                job.last_run = datetime.now(timezone.utc).isoformat()
                job.updated_at = datetime.now(timezone.utc).isoformat()
                schedules_data[schedule_id] = job.to_dict()
                save_scheduled_benchmarks(schedules_data)
                
                log.info(f"Starting scheduled benchmark for '{model_name}' (schedule: {schedule_id}, attempt: {attempt + 1})")
                
                # Record start time for total duration calculation
                benchmark_start_time = time.time()
                
                # Create optimizer
                optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
                
                # Run optimization with schedule config
                max_duration_sec = job.max_duration_sec
                optimization_target = job.optimization_target
                # Get platform and backend from schedule's benchmark_config
                benchmark_config = job.benchmark_config or {}
                platform = benchmark_config.get("platform")
                backend = benchmark_config.get("backend")
                
                result = optimizer.optimize(
                    str(model_path),
                    max_duration_sec=max_duration_sec,
                    optimization_target=optimization_target,
                    platform=platform,
                    backend=backend,
                )
                
                # Calculate total duration from start to finish
                total_duration_sec = time.time() - benchmark_start_time
                
                # Extract key results
                optimal_settings = result.get("optimal_settings", {})
                benchmark_results = result.get("benchmark_results", [])
                successful_results = [r for r in benchmark_results if r.get("success", False)]
                
                last_result = {
                    "success": len(successful_results) > 0,
                    "configs_tested": len(benchmark_results),
                    "configs_successful": len(successful_results),
                    "optimal_settings": optimal_settings,
                    "optimization_target": optimization_target,
                    "duration_sec": result.get("duration_sec", 0),
                    "total_duration_sec": total_duration_sec,
                    "cached": result.get("cached", False),
                    "fallback_reason": result.get("fallback_reason"),
                    "attempt": attempt + 1,
                }
                
                # Determine final status
                if len(successful_results) > 0:
                    final_status = "completed"
                else:
                    final_status = "failed"
                    last_result["error"] = "No successful benchmark configurations"
                
                log.info(f"Scheduled benchmark for '{model_name}' completed (schedule: {schedule_id}, status: {final_status}, attempt: {attempt + 1})")
                
                # Send completion/failure notification
                if final_status == "completed":
                    self._send_benchmark_complete_notification(schedule_id, model_name, job.to_dict(), last_result)
                else:
                    self._send_benchmark_failure_notification(
                        schedule_id, model_name, job.to_dict(),
                        last_result.get("error", "Unknown error"),
                        attempt + 1, max_retries, False
                    )
                
                # Update schedule with results
                job.status = final_status
                job.last_run = datetime.now(timezone.utc).isoformat()
                job.last_result = last_result
                job.run_count = job.run_count + 1
                job.retry_count = 0  # Reset retry count on success
                
                # Add to execution history
                history_entry = {
                    "timestamp": datetime.now(timezone.utc).timestamp(),
                    "status": final_status,
                    "result": last_result,
                    "attempt": attempt + 1,
                }
                if "history" not in schedules_data[schedule_id]:
                    schedules_data[schedule_id]["history"] = []
                schedules_data[schedule_id]["history"].append(history_entry)
                # Trim history to max limit
                max_history = SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE
                if len(schedules_data[schedule_id]["history"]) > max_history:
                    schedules_data[schedule_id]["history"] = schedules_data[schedule_id]["history"][-max_history:]
                
                # Recalculate next run for enabled schedules
                if job.enabled:
                    next_run = job.calculate_next_run()
                    job.next_run = next_run.isoformat() if next_run else None
                    # For recurring jobs (not "once"), always reschedule even if this run failed
                    # This ensures periodic benchmarks continue running (mirrors exception path logic)
                    if job.schedule_type != "once":
                        job.status = "scheduled" if next_run else "failed"
                    else:
                        # For "once" jobs, keep the final_status (completed or failed)
                        job.status = final_status
                elif not job.enabled:
                    job.status = "disabled"
                
                job.updated_at = datetime.now(timezone.utc).isoformat()
                schedules_data[schedule_id] = job.to_dict()
                save_scheduled_benchmarks(schedules_data)
                
                # Success - exit retry loop
                return
                
            except Exception as e:
                log.exception(f"Scheduled benchmark attempt {attempt + 1} failed for '{job.model}' (schedule: {schedule_id})")
                
                if attempt == max_retries:
                    # All retries exhausted
                    error_msg = str(e)
                    job.last_run = datetime.now(timezone.utc).isoformat()
                    job.last_result = {"error": error_msg, "attempts": attempt + 1}
                    job.updated_at = datetime.now(timezone.utc).isoformat()
                    
                    # Send failure notification (no more retries)
                    self._send_benchmark_failure_notification(
                        schedule_id, job.model, job.to_dict(),
                        error_msg, attempt + 1, max_retries, False
                    )
                    
                    # For enabled recurring jobs, reschedule for next run (don't stay "failed")
                    if job.enabled and job.schedule_type != "once":
                        next_run = job.calculate_next_run()
                        job.next_run = next_run.isoformat() if next_run else None
                        job.status = "scheduled" if next_run else "failed"
                        log.info(f"Benchmark {schedule_id} failed after {max_retries + 1} attempts, rescheduled for next run: {job.next_run}")
                    else:
                        job.status = "failed"
                    
                    # Add to execution history
                    history_entry = {
                        "timestamp": datetime.now(timezone.utc).timestamp(),
                        "status": "failed",
                        "result": job.last_result,
                        "attempt": attempt + 1,
                    }
                    if "history" not in schedules_data[schedule_id]:
                        schedules_data[schedule_id]["history"] = []
                    schedules_data[schedule_id]["history"].append(history_entry)
                    # Trim history to max limit
                    max_history = SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE
                    if len(schedules_data[schedule_id]["history"]) > max_history:
                        schedules_data[schedule_id]["history"] = schedules_data[schedule_id]["history"][-max_history:]
                    
                    schedules_data[schedule_id] = job.to_dict()
                    save_scheduled_benchmarks(schedules_data)
                else:
                    # Send failure notification (will retry)
                    self._send_benchmark_failure_notification(
                        schedule_id, job.model, job.to_dict(),
                        str(e), attempt + 1, max_retries, True
                    )
                # Otherwise, loop continues for retry
    
    def _update_schedule_after_run(self, schedule_id: str, updates: dict) -> None:
        """Update a schedule after a benchmark run (legacy method for compatibility)."""
        try:
            with self.app.app_context():
                schedules_data = load_scheduled_benchmarks()
                
                if schedule_id not in schedules_data:
                    return
                
                schedule = schedules_data[schedule_id]
                schedule.update(updates)
                schedule["updated_at"] = datetime.now(timezone.utc).isoformat()
                
                # For enabled schedules, recalculate next_run
                job = ScheduledBenchmarkJob.from_dict(schedule)
                if job.enabled:
                    next_run = job.calculate_next_run()
                    schedule["next_run"] = next_run.isoformat() if next_run else None
                    if schedule.get("status") == "running":
                        schedule["status"] = "scheduled"
                elif not job.enabled:
                    schedule["status"] = "disabled"
                
                save_scheduled_benchmarks(schedules_data)
        except Exception as e:
            log.error(f"Failed to update schedule {schedule_id}: {e}")
    
    def get_config(self) -> dict:
        """Return the current export configuration as a plain dict."""
        with self._lock:
            enabled = self.enabled
            interval = self.interval
            models = sorted(self.export_models)
            retention_days = self.retention_days
        return {
            "enabled": enabled,
            "interval_seconds": interval,
            "models": models,
            "retention_days": retention_days,
        }
    
    def update_config(
        self,
        enabled: Optional[bool] = None,
        interval_seconds: Optional[int] = None,
        models: Optional[list[str]] = None,
        retention_days: Optional[int] = None,
    ) -> dict:
        """
        Update the live export configuration.
        
        Changes to ``interval_seconds`` take effect on the next scheduler
        cycle because the wait timeout is re-read each loop. Changes to the
        model allowlist take effect on the next cycle as well.
        
        The ``enabled`` flag is persisted immediately and a running scheduler
        stops exporting as soon as it is toggled off (the background thread
        becomes a no-op). Starting a scheduler that was disabled at
        initialization requires restarting the application.
        
        All mutations are performed under ``self._lock`` so concurrent reads
        from the scheduler thread see a consistent state.
        
        Args:
            enabled: Whether automatic export is enabled.
            interval_seconds: Export interval in seconds (1-3600).
            models: Allowlist of model names to export (empty = all running).
            retention_days: CSV file retention period in days (0-365, 0 = disabled).
        
        Returns:
            The updated configuration dict.
        
        Raises:
            ValueError: If interval_seconds is not a valid integer, or if
                models is not a list of model names.
        """
        if models is not None and not isinstance(models, list):
            raise ValueError("models must be a list of model names")
        
        with self._lock:
            if enabled is not None:
                self.enabled = bool(enabled)
            
            if interval_seconds is not None:
                try:
                    interval = int(interval_seconds)
                except (TypeError, ValueError):
                    raise ValueError("interval_seconds must be an integer")
                if interval < 1:
                    interval = 1
                elif interval > 3600:
                    interval = 3600
                self.interval = interval
            
            if models is not None:
                self.export_models = set(m.strip() for m in models if m.strip())
            
            if retention_days is not None:
                try:
                    retention = int(retention_days)
                except (TypeError, ValueError):
                    raise ValueError("retention_days must be an integer")
                if retention < 0:
                    retention = 0
                elif retention > 365:
                    retention = 365
                self.retention_days = retention
        
        return self.get_config()
    
    def get_benchmark_status(self) -> dict:
        """Get status of scheduled benchmarks and running threads."""
        with self._benchmark_threads_lock:
            active_benchmarks = len([t for t in self._benchmark_threads if t.is_alive()])
        
        return {
            "scheduler_running": self._running,
            "active_benchmark_threads": active_benchmarks,
            "shutting_down": self._shutting_down,
        }


# Convenience function to create and start a scheduler with a Flask app
def init_scheduler(app, interval: int = 60) -> Scheduler:
    """
    Create and start a scheduler for the given Flask application.
    
    Args:
        app: Flask application instance
        interval: Export interval in seconds (default 60, minimum 1)
    
    Returns:
        Scheduler instance
    """
    scheduler = Scheduler(app, interval=interval)
    scheduler.start()
    return scheduler