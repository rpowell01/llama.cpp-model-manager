#!/usr/bin/env python3
"""
Background scheduler service that periodically exports metrics for all running models.

This module provides a Scheduler class that runs as a background thread, periodically
checking for running models and exporting metrics for each one via the exporter module.
It also handles scheduled benchmark execution.

Features:
- Configurable interval (default 60 seconds, minimum 1 second)
- Thread-safe operation
- Graceful error handling (logs but continues)
- Proper cleanup on shutdown
- Integration with Flask application context
- Scheduled benchmark execution
"""

import logging
import threading
from typing import Optional
from datetime import datetime, timezone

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
    load_scheduled_benchmarks,
)

log = logging.getLogger("llamaweb.scheduler")


class Scheduler:
    """
    Background scheduler that periodically exports metrics for running models.

    The scheduler runs as a daemon thread and periodically:
    1. Gets the list of model configurations
    2. Checks which models are currently running (port active)
    3. Exports metrics for each running model via the exporter module
    4. Logs successes and failures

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
            self._thread = threading.Thread(target=self._run, daemon=True)
            self._thread.start()
            self._running = True
            log.info("Scheduler started with %d-second interval", self.interval)

    def stop(self) -> None:
        """Stop the scheduler background thread."""
        with self._lock:
            if not self._running:
                return

            self._stop_event.set()
            # Wait for thread to finish with a short fixed timeout (daemon thread will be terminated at exit)
            if self._thread is not None:
                self._thread.join(timeout=10)
            self._running = False
            log.info("Scheduler stopped")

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

        import time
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
        """
        try:
            with self.app.app_context():
                from webapp.routes.system import _calculate_next_run
                from webapp.optimizer import BenchmarkOptimizer
                import webapp.config as config
                
                schedules = load_scheduled_benchmarks()
                now = datetime.now(timezone.utc)
                
                for schedule_id, schedule in schedules.items():
                    if self._stop_event.is_set():
                        break
                    
                    # Skip disabled schedules
                    if not schedule.get("enabled", True):
                        continue
                    
                    # Skip if status is not scheduled
                    if schedule.get("status") != "scheduled":
                        continue
                    
                    # Check next_run
                    next_run_str = schedule.get("next_run")
                    if not next_run_str:
                        continue
                    
                    try:
                        next_run = datetime.fromisoformat(next_run_str.replace('Z', '+00:00'))
                        if next_run.tzinfo is None:
                            next_run = next_run.replace(tzinfo=timezone.utc)
                    except (ValueError, AttributeError):
                        continue
                    
                    # Check if it's time to run
                    if next_run <= now:
                        log.info(f"Scheduled benchmark {schedule_id} for model '{schedule.get('model')}' is due, executing")
                        
                        # Execute benchmark asynchronously
                        import threading
                        thread = threading.Thread(
                            target=self._execute_scheduled_benchmark,
                            args=(schedule_id, schedule),
                            daemon=True
                        )
                        thread.start()
                        
                        # Update schedule immediately to prevent duplicate runs
                        schedule["status"] = "running"
                        schedule["last_run"] = datetime.now(timezone.utc).isoformat()
                        
                        # Recalculate next run
                        next_run = _calculate_next_run(schedule["schedule_type"], schedule["run_at"])
                        schedule["next_run"] = next_run.isoformat() if next_run else None
                        schedule["updated_at"] = datetime.now(timezone.utc).isoformat()
                        
                        # Save updated schedule
                        from webapp.config import save_scheduled_benchmarks
                        save_scheduled_benchmarks(schedules)
                        
        except Exception as e:
            log.error("Error checking scheduled benchmarks: %s", e, exc_info=True)

    def _execute_scheduled_benchmark(self, schedule_id: str, schedule: dict) -> None:
        """
        Execute a scheduled benchmark in a background thread.
        
        This method runs within a Flask app context.
        """
        from webapp.optimizer import BenchmarkOptimizer
        import webapp.config as config
        from webapp.config import save_scheduled_benchmarks, load_scheduled_benchmarks
        from webapp.routes.system import get_models
        from webapp.config import resolve_model_path
        
        def run_in_context():
            with self.app.app_context():
                model_name = schedule.get("model")
                models = get_models()
                model_info = models.get(model_name)
                
                if not model_info:
                    log.error(f"Model '{model_name}' not found for schedule {schedule_id}")
                    self._update_schedule_after_run(schedule_id, {
                        "status": "failed",
                        "last_run": datetime.now(timezone.utc).isoformat(),
                        "last_result": {"error": f"Model '{model_name}' not found"},
                    })
                    return
                
                model_path_str = model_info.get("model_path", "")
                if not model_path_str:
                    log.error(f"Model '{model_name}' has no associated file path")
                    self._update_schedule_after_run(schedule_id, {
                        "status": "failed",
                        "last_run": datetime.now(timezone.utc).isoformat(),
                        "last_result": {"error": f"Model '{model_name}' has no associated file path"},
                    })
                    return
                
                # Resolve model path
                try:
                    model_path = resolve_model_path(model_path_str)
                    if not model_path.exists():
                        log.error(f"Model file not found: {model_path}")
                        self._update_schedule_after_run(schedule_id, {
                            "status": "failed",
                            "last_run": datetime.now(timezone.utc).isoformat(),
                            "last_result": {"error": f"Model file not found: {model_path}"},
                        })
                        return
                except Exception as e:
                    log.error(f"Failed to resolve model path for '{model_name}': {e}")
                    self._update_schedule_after_run(schedule_id, {
                        "status": "failed",
                        "last_run": datetime.now(timezone.utc).isoformat(),
                        "last_result": {"error": f"Failed to resolve model path: {e}"},
                    })
                    return
                
                # Check if model is running and run_when_idle is True
                if schedule.get("run_when_idle", False):
                    from webapp.routes.status import get_status_registry
                    from webapp.processes import _check_model_ready
                    registry = get_status_registry()
                    model_obj = registry.get_model(model_name)
                    port = getattr(model_obj, 'port', 0) if model_obj else model_info.get("port", 0)
                    if port and _check_model_ready(port, model_name):
                        log.info(f"Model '{model_name}' is currently serving requests, skipping scheduled benchmark (run_when_idle=True)")
                        self._update_schedule_after_run(schedule_id, {
                            "status": "scheduled",
                            "last_run": datetime.now(timezone.utc).isoformat(),
                            "last_result": {"skipped": True, "reason": "model_serving_requests"},
                        })
                        return
                
                # Update status to running
                self._update_schedule_after_run(schedule_id, {
                    "status": "running",
                    "last_run": datetime.now(timezone.utc).isoformat(),
                })
                
                try:
                    log.info(f"Starting scheduled benchmark for '{model_name}' (schedule: {schedule_id})")
                    
                    # Create optimizer
                    optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
                    
                    # Run optimization with schedule config
                    max_duration_sec = schedule.get("max_duration_sec", config.SCHEDULED_BENCHMARK_MAX_DURATION)
                    optimization_target = schedule.get("optimization_target", "balanced")
                    
                    result = optimizer.optimize(
                        str(model_path),
                        max_duration_sec=max_duration_sec,
                        optimization_target=optimization_target,
                    )
                    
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
                        "cached": result.get("cached", False),
                        "fallback_reason": result.get("fallback_reason"),
                    }
                    
                    # Determine final status
                    if len(successful_results) > 0:
                        final_status = "completed"
                    else:
                        final_status = "failed"
                        last_result["error"] = "No successful benchmark configurations"
                    
                    log.info(f"Scheduled benchmark for '{model_name}' completed (schedule: {schedule_id}, status: {final_status})")
                    
                    self._update_schedule_after_run(schedule_id, {
                        "status": final_status,
                        "last_run": datetime.now(timezone.utc).isoformat(),
                        "last_result": last_result,
                        "run_count": schedule.get("run_count", 0) + 1,
                    })
                    
                except Exception as e:
                    log.exception(f"Scheduled benchmark failed for '{model_name}' (schedule: {schedule_id})")
                    self._update_schedule_after_run(schedule_id, {
                        "status": "failed",
                        "last_run": datetime.now(timezone.utc).isoformat(),
                        "last_result": {"error": str(e)},
                    })
        
        thread = threading.Thread(target=run_in_context, daemon=True)
        thread.start()

    def _update_schedule_after_run(self, schedule_id: str, updates: dict) -> None:
        """Update a schedule after a benchmark run."""
        try:
            with self.app.app_context():
                from webapp.config import load_scheduled_benchmarks, save_scheduled_benchmarks
                from webapp.routes.system import _calculate_next_run
                
                schedules = load_scheduled_benchmarks()
                
                if schedule_id not in schedules:
                    return
                
                schedule = schedules[schedule_id]
                schedule.update(updates)
                schedule["updated_at"] = datetime.now(timezone.utc).isoformat()
                
                # For enabled schedules, recalculate next_run
                if schedule.get("enabled", True):
                    next_run = _calculate_next_run(schedule["schedule_type"], schedule["run_at"])
                    schedule["next_run"] = next_run.isoformat() if next_run else None
                    if schedule.get("status") == "running":
                        schedule["status"] = "scheduled"
                elif not schedule.get("enabled", True):
                    schedule["status"] = "disabled"
                
                save_scheduled_benchmarks(schedules)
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