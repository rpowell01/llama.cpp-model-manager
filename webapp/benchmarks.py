#!/usr/bin/env python3
"""
Benchmark runner module for llama.cpp benchmarks.

This module provides functionality to execute llama-bench and llama-batched-bench
benchmarks, parse their output, and return structured metrics.

Supports both Windows (.exe) and Linux binaries. Handles subprocess execution
with timeout, error capture, and resource cleanup.
"""

from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

import webapp.config as config
from webapp.config import WSL, WINDOWS, BASE_DIR
from webapp.processes import _get_intel_env

log = logging.getLogger("llamaweb.benchmarks")


@dataclass
class BenchmarkResult:
    """Structured result from a benchmark run."""
    success: bool
    metrics: dict[str, Any] = field(default_factory=dict)
    error: str | None = None
    raw_output: str = ""
    duration_sec: float = 0.0
    command: list[str] = field(default_factory=list)


@dataclass
class BenchmarkConfig:
    """Configuration for benchmark execution."""
    # Model parameters
    model_path: str

    # Core llama.cpp server parameters
    n_gpu_layers: int = 99
    batch_size: int = 4096
    ubatch_size: int = 1024
    threads: int = 16
    threads_batch: int = 16

    # Cache parameters
    cache_type_k: str = "q4_0"
    cache_type_v: str = "q4_0"
    flash_attn: str = "auto"
    cache_reuse: int = 4096
    cache_ram: int = 8192
    swa_full: bool = False

    # NUMA and CPU affinity
    numa: bool = True
    numa_value: str = "distribute"
    cpu_affinity: str = "auto"
    cpu_strict: bool = False

    # Context and parallel
    ctx_size: int = 128000
    parallel: int | str = 1
    spec_type: str = "none"
    spec_draft_n_max: int = 8

    # MoE CPU offloading
    n_cpu_moe: int = 0

    from typing import Optional
# Prompt/Generation lengths (for -p/-n parameters)
    n_prompt: int = 512  # Default prompt size
    n_gen: int = 128     # Default generation size

    # Benchmark-specific
    repetitions: int = 3
    timeout_sec: Optional[int] = None  # None = no timeout
    output_format: str = "json"

    # Additional parameters (passed through to binary)
    extra_args: list[str] = field(default_factory=list)


class BenchmarkError(Exception):
    """Exception raised for benchmark execution errors."""


class BinaryNotFoundError(BenchmarkError):
    """Exception raised when benchmark binary is not found."""


class BenchmarkRunner:
    """
    Runner for llama-bench and llama-batched-bench benchmarks.

    Locates benchmark binaries, executes them with given configuration,
    and parses structured output metrics.
    """

    def __init__(
        self,
        llama_server_dir: str | Path | None = None,
        platform: str | None = None,
        backend: str | None = None,
        cancel_callback=None,
    ) -> None:
        """
        Initialize BenchmarkRunner.

        Args:
            llama_server_dir: Directory containing llama.cpp binaries.
                If None, uses LLAMA_SERVER_DIR env var or config.BASE_DIR.
            platform: "windows" or "linux" to override binary selection
            backend: "vulkan", "sycl", "openvino", "cuda", "rocm", "directml" to override binary selection
            cancel_callback: Optional callback function to signal cancellation.
        """
        self._llama_server_dir = self._resolve_server_dir(llama_server_dir)
        self._platform = platform
        self._backend = backend
        
        # Resolve binaries based on platform/backend
        binaries = config.get_benchmark_binaries(platform, backend)
        self._bench_binary = binaries["llama_bench"]
        self._batched_bench_binary = binaries["llama_batched_bench"]
        self._cli_binary = binaries["llama_cli"]
        
        # Store cancel callback for process termination
        self._cancel_callback = cancel_callback
        self._cancelled = False
        
        # Log what we found
        if self._bench_binary:
            log.info(f"Found llama-bench: {self._bench_binary}")
        else:
            log.warning("llama-bench not found")
        if self._batched_bench_binary:
            log.info(f"Found llama-batched-bench: {self._batched_bench_binary}")
        else:
            log.warning("llama-batched-bench not found")

        # Locate wrapper scripts for Windows binaries on WSL
        self._bench_wrapper_ps1 = BASE_DIR / "webapp" / "scripts" / "llama-bench-wrapper.ps1"
        self._bench_wrapper_sh = BASE_DIR / "webapp" / "scripts" / "llama-bench-sycl-wrapper.sh"

    def _build_wrapped_command(self, binary: Path, cmd: list[str]) -> tuple[list[str] | str, Path | None, dict | None]:
        """
        Build command with wrapper script for Windows binaries on WSL.
        
        Returns:
            (wrapped_cmd, cwd, env) - wrapped command (list or string for shell), working directory, environment
        """
        binary_str = str(binary)
        
        # If not WSL or not a Windows binary, return original command
        if not WSL or not binary_str.endswith('.exe'):
            return cmd, binary.parent if WSL and binary_str.endswith('.exe') else None, None
        
        # Use PowerShell wrapper on Windows (for .exe files) - same pattern as llama-server wrapper
        if self._bench_wrapper_ps1.exists():
            wrapper_path = self._bench_wrapper_ps1
            # Convert paths to Windows format with FORWARD SLASHES (PowerShell accepts them)
            # Match llama-server wrapper pattern exactly
            wrapper_windows = str(wrapper_path).replace("/mnt/c/", "C:/").replace("/", "/")
            binary_windows = binary_str.replace("/mnt/c/", "C:/").replace("/", "/")
            
            # Build command: powershell.exe -ExecutionPolicy Bypass -File "wrapper.ps1" "binary.exe" args...
            # The wrapper uses explicit positional parameter for binary path + ValueFromRemainingArguments for args
            # Parameter names (ExePath, Args, OneApiRoot, Ver, Architecture, VisualStudio) don't conflict with benchmark flags
            cmd_win = [binary_windows] + cmd[1:]
            wrapper_cmd = f'powershell.exe -ExecutionPolicy Bypass -File "{wrapper_windows}" ' + ' '.join(f'"{arg}"' if ' ' in arg else arg for arg in cmd_win)
            
            log.info(f"Using PowerShell wrapper for Windows binary: {wrapper_windows}")
            log.info(f"Full command: {wrapper_cmd}")
            
            # Use binary's directory as working directory
            cwd = binary.parent
            return wrapper_cmd, cwd, None  # String command for shell=True
        
        # Fallback to bash wrapper (for Linux binaries on WSL)
        elif self._bench_wrapper_sh.exists():
            wrapper_path = self._bench_wrapper_sh
            binary_linux = binary_str  # Already in Linux format
            
            # Build command: /path/to/wrapper.sh /path/to/binary args...
            cmd_linux = [binary_linux] + cmd[1:]
            wrapper_cmd = [str(wrapper_path)] + cmd_linux
            
            log.info(f"Using bash wrapper for binary: {wrapper_path}")
            log.info(f"Full command: {' '.join(wrapper_cmd)}")
            
            cwd = binary.parent
            return wrapper_cmd, cwd, None
        
        # No wrapper found, fall back to direct execution with env vars
        log.warning(f"No wrapper script found for {binary}, using direct execution with env vars")
        return cmd, binary.parent, None

    def _resolve_server_dir(self, llama_server_dir: str | Path | None) -> Path:
        """Resolve the llama.cpp server directory."""
        if llama_server_dir:
            return Path(llama_server_dir)

        # Check environment variable
        env_dir = os.getenv("LLAMA_SERVER_DIR")
        if env_dir:
            path = Path(env_dir)
            if WSL and config._is_windows_absolute_path(str(path)):
                path = config._convert_windows_path_to_wsl(path)
            return path

        # Fall back to BASE_DIR
        return config.BASE_DIR

    @property
    def has_llama_bench(self) -> bool:
        """Check if llama-bench binary is available."""
        return self._bench_binary is not None

    @property
    def has_llama_batched_bench(self) -> bool:
        """Check if llama-batched-bench binary is available."""
        return self._batched_bench_binary is not None

    def find_bench_binaries(self) -> dict[str, Path | None]:
        """
        Locate llama-bench and llama-batched-bench binaries.

        Returns:
            Dictionary with 'llama_bench' and 'llama_batched_bench' keys
            mapping to Path objects or None if not found.
        """
        return {
            "llama_bench": self._bench_binary,
            "llama_batched_bench": self._batched_bench_binary,
        }

    def _convert_path_for_binary(self, path: Path) -> str:
        """Convert path for the binary being used (WSL Windows binary support)."""
        return config.convert_path_for_binary(path)

    def _build_bench_command(
        self,
        binary: Path,
        config: BenchmarkConfig,
        is_batched: bool = False,
    ) -> list[str]:
        """
        Build command line for benchmark binary.

        Args:
            binary: Path to benchmark binary
            config: Benchmark configuration
            is_batched: Whether this is for llama-batched-bench

        Returns:
            List of command arguments
        """
        cmd = [str(binary)]

        # Model path - convert for binary if needed
        model_path = self._convert_path_for_binary(Path(config.model_path))
        cmd.extend(["-m", model_path])

        # Common parameters supported by both llama-bench and llama-batched-bench
        cmd.extend(["-ngl", str(config.n_gpu_layers)])
        cmd.extend(["-b", str(config.batch_size)])
        cmd.extend(["-ub", str(config.ubatch_size)])
        cmd.extend(["-t", str(config.threads)])
        # Cache types: llama-bench uses short forms -ctk/-ctv, batched-bench uses --cache-type-k/v
        # Normalize cache type: accept both "fp16" and "f16" (some models saved with old name)
        cache_k = "f16" if config.cache_type_k == "fp16" else config.cache_type_k
        cache_v = "f16" if config.cache_type_v == "fp16" else config.cache_type_v
        if is_batched:
            cmd.extend(["--cache-type-k", cache_k])
            cmd.extend(["--cache-type-v", cache_v])
        else:
            cmd.extend(["-ctk", cache_k])
            cmd.extend(["-ctv", cache_v])
        # Flash attention - use long form for both
        cmd.extend(["--flash-attn", config.flash_attn])

        # MoE CPU offloading (n-cpu-moe)
        if config.n_cpu_moe and config.n_cpu_moe > 0:
            cmd.extend(["-ncmoe", str(config.n_cpu_moe)])

        if is_batched:
            # threads_batch (-tb) is a llama-server/llama-batched-bench parameter
            cmd.extend(["-tb", str(config.threads_batch)])
            # Context size (-c) is required for batched bench
            cmd.extend(["-c", str(config.ctx_size)])
            # Load mode - mmap+mlock for better performance
            cmd.extend(["--load-mode", "mmap+mlock"])
            # CPU affinity/mask
            if config.cpu_affinity and config.cpu_affinity != "auto":
                cmd.extend(["--cpu-affinity", config.cpu_affinity])
            if config.cpu_strict:
                cmd.append("--cpu-strict")
            # Parallel sequences (batched bench uses -np for parallel)
            if isinstance(config.parallel, int) and config.parallel > 1:
                cmd.extend(["-np", str(config.parallel)])
            elif config.parallel == "auto":
                cmd.append("--kv-unified")
            # Batched bench uses comma-separated lists for sweep parameters
            # n_prompt: comma-separated prompt sizes
            if isinstance(config.n_prompt, list):
                cmd.extend(["-npp", ",".join(str(x) for x in config.n_prompt)])
            else:
                cmd.extend(["-npp", str(config.n_prompt)])
            # n_gen: comma-separated generation sizes
            if isinstance(config.n_gen, list):
                cmd.extend(["-ntg", ",".join(str(x) for x in config.n_gen)])
            else:
                cmd.extend(["-ntg", str(config.n_gen)])
            # Parallel levels: comma-separated list
            if isinstance(config.parallel, list):
                cmd.extend(["-npl", ",".join(str(x) for x in config.parallel)])
            # Prompt shared across parallel sequences
            if getattr(config, "pps", False):
                cmd.append("-pps")
            # Speculative decoding
            if config.spec_type and config.spec_type != "none":
                cmd.extend(["--spec-type", config.spec_type])
                if config.spec_draft_n_max > 0:
                    cmd.extend(["--spec-draft-n-max", str(config.spec_draft_n_max)])
            # SWA full cache
            if config.swa_full:
                cmd.append("--swa-full")
        else:
            # For llama-bench: use -p for n_prompt, -n for n_gen
            # NUMA is supported by both
            if config.numa:
                cmd.extend(["--numa", config.numa_value])
            # CPU affinity/mask (llama-bench uses -C for cpu-mask)
            if config.cpu_affinity and config.cpu_affinity != "auto":
                cmd.extend(["-C", config.cpu_affinity])
            if config.cpu_strict:
                cmd.extend(["--cpu-strict", "1"])
            # Prompt length (llama-bench uses -p for n_prompt)
            cmd.extend(["-p", str(config.n_prompt)])
        
        # Generation length (supported by both) - use -n for n_gen
        if not is_batched:
            cmd.extend(["-n", str(config.n_gen)])
        
        # Output format (llama-bench uses --output, batched bench uses --output-format)
        if is_batched:
            if config.output_format == "json":
                cmd.extend(["--output-format", "jsonl"])
        else:
            if config.output_format == "json":
                cmd.extend(["--output", "json"])
        
        # Extra args
        cmd.extend(config.extra_args)

        return cmd

    def cancel(self) -> None:
        """
        Signal cancellation of any running benchmark process.
        
        This method:
        1. Sets the internal cancellation flag
        2. Calls the cancel_callback if provided
        3. Terminates any active subprocess
        """
        self._cancelled = True
        
        if self._cancel_callback:
            self._cancel_callback()
        
        # Terminate the active subprocess immediately
        self._cancel()
        
        log.info("Cancellation requested for benchmark")

    def _cancel(self) -> None:
        """
        Internal method to cancel the currently running benchmark process.
        
        Terminates the active subprocess if one is running.
        On Windows with shell=True, uses taskkill to terminate the entire process tree.
        """
        if hasattr(self, '_active_process') and self._active_process is not None:
            try:
                if self._active_process.poll() is None:  # Still running
                    pid = self._active_process.pid
                    
                    # On Windows, use taskkill to terminate entire process tree
                    if WINDOWS:
                        import subprocess as sp
                        log.info(f"Terminating benchmark process tree (PID: {pid})")
                        try:
                            # taskkill /T terminates the process and all child processes
                            sp.run(["taskkill", "/T", "/F", "/PID", str(pid)], 
                                   capture_output=True, timeout=10)
                            log.info(f"Terminated benchmark process tree: {pid}")
                        except sp.TimeoutExpired:
                            log.warning(f"taskkill timed out for PID: {pid}")
                        except Exception as e:
                            log.error(f"taskkill failed for PID {pid}: {e}")
                            # Fallback to regular terminate
                            self._active_process.terminate()
                    else:
                        self._active_process.terminate()
                        log.info(f"Terminated benchmark process: {pid}")
                    
                    try:
                        self._active_process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        if not WINDOWS:  # On Windows, taskkill already did force kill
                            self._active_process.kill()
                            self._active_process.wait()
                            log.warning("Benchmark process killed (force)")
            except Exception as e:
                log.error(f"Failed to cancel process: {e}")
            finally:
                self._active_process = None

    def _run_benchmark(
        self,
        binary: Path | None,
        config: BenchmarkConfig,
        is_batched: bool = False,
    ) -> BenchmarkResult:
        """
        Execute a benchmark binary with the given configuration.

        Args:
            binary: Path to benchmark binary
            config: Benchmark configuration
            is_batched: Whether this is llama-batched-bench

        Returns:
            BenchmarkResult with metrics or error
        """
        if binary is None:
            binary_name = "llama-batched-bench" if is_batched else "llama-bench"
            error_msg = f"{binary_name} binary not found in {self._llama_server_dir}"
            log.error(error_msg)
            raise BinaryNotFoundError(error_msg)

        if not Path(config.model_path).exists():
            error_msg = f"Model file not found: {config.model_path}"
            log.error(error_msg)
            return BenchmarkResult(
                success=False,
                error=error_msg,
                command=[],
            )

        # Build base command
        base_cmd = self._build_bench_command(binary, config, is_batched)
        log.info(f"Running {'batched ' if is_batched else ''}benchmark: {' '.join(base_cmd)}")

        # Build wrapped command for WSL + Windows binary
        wrapped_cmd, wrapped_cwd, wrapped_env = self._build_wrapped_command(binary, base_cmd)
        
        # Determine if we need shell=True (for PowerShell wrapper string command)
        use_shell = isinstance(wrapped_cmd, str)
        
        # Build environment with Intel GPU variables (fallback if no wrapper)
        env = os.environ.copy()
        env["ONEAPI_DEVICE_SELECTOR"] = "opencl:gpu"
        env["SYCL_DEVICE_FILTER"] = "opencl:gpu"
        env["GGML_SYCL_USE_LEVEL_ZERO_API"] = "0"
        # Include Intel oneAPI library paths if available
        intel_env = _get_intel_env()
        if intel_env:
            for key, value in intel_env.items():
                env[key] = value
        
        # Override with wrapper-specific env if provided
        if wrapped_env:
            env.update(wrapped_env)

        all_metrics: list[dict[str, Any]] = []
        total_duration = 0.0
        raw_outputs: list[str] = []
        last_error: str | None = None

        # Reset cancellation flag at start
        self._cancelled = False

        # Run multiple repetitions
        for rep in range(config.repetitions):
            log.info(f"Starting repetition {rep + 1}/{config.repetitions}")
            rep_start = time.time()

            # Check for cancellation before starting
            if self._cancelled:
                log.info(f"Skipping repetition {rep + 1} due to cancellation")
                break
            
            try:
                # Use Popen for cancellation support
                self._active_process = subprocess.Popen(
                    wrapped_cmd,
                    cwd=wrapped_cwd,
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    shell=use_shell,
                )
                
                # Wait for process or cancellation with periodic checks
                start_wait = time.time()
                while True:
                    # Check for cancellation
                    if self._cancelled:
                        log.info(f"Cancellation requested, terminating repetition {rep + 1}")
                        self._cancel()
                        last_error = "Cancelled by user"
                        break
                    
                    # Check for timeout (only if timeout_sec is set)
                    if config.timeout_sec is not None and time.time() - start_wait >= config.timeout_sec:
                        error_msg = f"Benchmark timed out after {config.timeout_sec}s"
                        log.error(f"Repetition {rep + 1}: {error_msg}")
                        last_error = error_msg
                        self._active_process.kill()
                        self._active_process.wait()
                        self._cancelled = True
                        break
                    
                    # Check if process completed
                    retcode = self._active_process.poll()
                    if retcode is not None:
                        completed = True
                        break
                    
                    # Short sleep before next check
                    time.sleep(0.5)
                
                if self._cancelled:
                    continue
                
                # Check for cancellation
                if self._cancelled:
                    log.info(f"Repetition {rep + 1} cancelled before completion")
                    continue
                
                result = self._active_process
                rep_duration = time.time() - rep_start
                total_duration += rep_duration

                # Read stdout and stderr (TextIOWrapper objects when text=True, or strings in mocks)
                if hasattr(result.stdout, 'read'):
                    stdout = result.stdout.read().strip()
                else:
                    stdout = result.stdout.strip() if result.stdout else ""
                if hasattr(result.stderr, 'read'):
                    stderr = result.stderr.read().strip()
                else:
                    stderr = result.stderr.strip() if result.stderr else ""
                raw_outputs.append(stdout)

                if result.returncode != 0:
                    error_msg = f"Benchmark failed (exit code {result.returncode}): {stderr}"
                    log.error(f"Repetition {rep + 1} failed: {error_msg}")
                    last_error = error_msg
                    # Continue to next repetition to see if it's a fluke
                    continue

                # Parse output
                try:
                    metrics = self.parse_output(stdout, config.output_format, is_batched)
                    if metrics:
                        all_metrics.append(metrics)
                        log.info(f"Repetition {rep + 1} completed in {rep_duration:.2f}s: {metrics}")
                    else:
                        log.warning(f"Repetition {rep + 1} produced no parseable metrics")
                        log.info(f"Raw stdout (first 1000 chars): {stdout[:1000]}")
                        log.info(f"Raw stderr (first 1000 chars): {stderr[:1000]}")
                except (json.JSONDecodeError, ValueError) as e:
                    log.error(f"Failed to parse output from repetition {rep + 1}: {e}")
                    last_error = str(e)

            except OSError as e:
                error_msg = f"Benchmark execution error: {e}"
                log.error(f"Repetition {rep + 1}: {error_msg}")
                last_error = error_msg

            except subprocess.TimeoutExpired:
                error_msg = f"Benchmark timed out after {config.timeout_sec}s"
                log.error(f"Repetition {rep + 1}: {error_msg}")
                last_error = error_msg
            except OSError as e:
                error_msg = f"Benchmark execution error: {e}"
                log.error(f"Repetition {rep + 1}: {error_msg}")
                last_error = error_msg

        # Aggregate results
        if not all_metrics:
            return BenchmarkResult(
                success=False,
                error=last_error or "All repetitions failed",
                raw_output="\n".join(raw_outputs),
                duration_sec=total_duration,
                command=base_cmd,
            )

        # Take median of key metrics across repetitions
        aggregated = self._aggregate_metrics(all_metrics)

        return BenchmarkResult(
            success=True,
            metrics=aggregated,
            raw_output="\n".join(raw_outputs),
            duration_sec=total_duration,
            command=base_cmd,
        )

    def _aggregate_metrics(self, metrics_list: list[dict[str, Any]]) -> dict[str, Any]:
        """
        Aggregate metrics from multiple repetitions using median.

        Args:
            metrics_list: List of metric dictionaries from each repetition

        Returns:
            Aggregated metrics with median values
        """
        if not metrics_list:
            return {}

        # Keys that should use median aggregation
        numeric_keys = [
            "pp_avg", "tg_avg", "pp_std", "tg_std",
            "latency_p50", "latency_p90", "latency_p99",
            "batch_throughput", "memory_usage_mb",
        ]

        aggregated = {}

        for key in numeric_keys:
            values = [m.get(key) for m in metrics_list if key in m and m[key] is not None]
            if values:
                sorted_values = sorted(values)
                mid = len(sorted_values) // 2
                if len(sorted_values) % 2 == 0:
                    aggregated[key] = (sorted_values[mid - 1] + sorted_values[mid]) / 2
                else:
                    aggregated[key] = sorted_values[mid]

        # Also include the raw values for transparency
        aggregated["_all_runs"] = metrics_list
        aggregated["repetitions_completed"] = len(metrics_list)

        return aggregated

    def run_llama_bench(
        self,
        model_path: str,
        config_dict: dict[str, Any] | None = None,
        repetitions: int | None = None,
    ) -> dict[str, Any]:
        """
        Run llama-bench benchmark and return parsed metrics.

        Args:
            model_path: Path to model file
            config_dict: Configuration dictionary with benchmark parameters
            repetitions: Number of times to run the benchmark (overrides config_dict if provided)

        Returns:
            Dictionary with benchmark metrics (pp_avg, tg_avg, latency, etc.)

        Raises:
            BinaryNotFoundError: If llama-bench binary is not found
            BenchmarkError: If benchmark execution fails
        """
        config = self._dict_to_config(config_dict or {})
        config.model_path = model_path
        if repetitions is not None:
            config.repetitions = repetitions

        log.info(f"Starting llama-bench for model: {model_path}")
        result = self._run_benchmark(self._bench_binary, config, is_batched=False)

        if not result.success:
            raise BenchmarkError(f"llama-bench failed: {result.error}")

        log.info(f"llama-bench completed: {result.metrics}")
        return result.metrics

    def run_llama_batched_bench(
        self,
        model_path: str,
        config_dict: dict[str, Any] | None = None,
        repetitions: int | None = None,
    ) -> dict[str, Any]:
        """
        Run llama-batched-bench benchmark and return parsed metrics.

        Args:
            model_path: Path to model file
            config_dict: Configuration dictionary with benchmark parameters
            repetitions: Number of times to run the benchmark (overrides config_dict if provided)

        Returns:
            Dictionary with batched benchmark metrics (batch throughput, latency, etc.)

        Raises:
            BinaryNotFoundError: If llama-batched-bench binary is not found
            BenchmarkError: If benchmark execution fails
        """
        config = self._dict_to_config(config_dict or {})
        config.model_path = model_path
        if repetitions is not None:
            config.repetitions = repetitions

        try:
            cpu_moe_type = type(config.n_cpu_moe).__name__
            log.info(f"Starting llama-batched-bench for model: {model_path}, n_cpu_moe={config.n_cpu_moe}, type={cpu_moe_type}")
            log.info(f"run_llama_batched_bench: received config_dict keys={list(config_dict.keys())}, n_cpu_moe in dict={'n_cpu_moe' in config_dict}, value={config_dict.get('n_cpu_moe')}")
            result = self._run_benchmark(self._batched_bench_binary, config, is_batched=True)
        except Exception as e:
            raise BenchmarkError(f"llama-batched-bench failed: {e}") from e

        if not result.success:
            raise BenchmarkError(f"llama-batched-bench failed: {result.error}")

        log.info(f"llama-batched-bench completed: {result.metrics}")
        return result.metrics

    def _dict_to_config(self, config_dict: dict[str, Any]) -> BenchmarkConfig:
        """Convert configuration dictionary to BenchmarkConfig object."""
        return BenchmarkConfig(
            model_path=config_dict.get("model_path", ""),
            n_gpu_layers=config_dict.get("n_gpu_layers", 99),
            batch_size=config_dict.get("batch_size", 4096),
            ubatch_size=config_dict.get("ubatch_size", 1024),
            threads=config_dict.get("threads", 16),
            threads_batch=config_dict.get("threads_batch", 16),
            cache_type_k=config_dict.get("cache_type_k", "q4_0"),
            cache_type_v=config_dict.get("cache_type_v", "q4_0"),
            flash_attn=config_dict.get("flash_attn", "auto"),
            numa=config_dict.get("numa", True),
            numa_value=config_dict.get("numa_value", "distribute"),
            cpu_affinity=config_dict.get("cpu_affinity", "auto"),
            cpu_strict=config_dict.get("cpu_strict", False),
            ctx_size=config_dict.get("ctx_size", 128000),
            parallel=config_dict.get("parallel", 1),
            spec_type=config_dict.get("spec_type", "none"),
            spec_draft_n_max=config_dict.get("spec_draft_n_max", 8),
            cache_reuse=config_dict.get("cache_reuse", 4096),
            cache_ram=config_dict.get("cache_ram", 8192),
            swa_full=config_dict.get("swa_full", False),
            repetitions=config_dict.get("repetitions", 3),
            timeout_sec=config_dict.get("timeout_sec", None),
            output_format=config_dict.get("output_format", "json"),
            extra_args=config_dict.get("extra_args", []),
            n_prompt=config_dict.get("n_prompt", 512),
            n_gen=config_dict.get("n_gen", 128),
            n_cpu_moe=config_dict.get("n_cpu_moe", 0),
        )
        n_cpu_moe_val = config_dict.get('n_cpu_moe', 0)
        log.info(f"_dict_to_config: read n_cpu_moe={n_cpu_moe_val} from config_dict, type={type(n_cpu_moe_val).__name__}")

    @staticmethod
    def parse_output(
        output: str,
        output_format: str = "json",
        is_batched: bool = False,
    ) -> dict[str, Any]:
        """
        Parse benchmark output into structured metrics.

        Args:
            output: Raw output from benchmark binary
            output_format: Output format ('json' or 'text')
            is_batched: Whether this is llama-batched-bench output

        Returns:
            Dictionary with structured metrics
        """
        if not output.strip():
            return {}

        if output_format == "json":
            return BenchmarkRunner._parse_json_output(output, is_batched)
        else:
            return BenchmarkRunner._parse_text_output(output, is_batched)

    @staticmethod
    def _parse_json_output(output: str, is_batched: bool) -> dict[str, Any]:
        """Parse JSON output from benchmark."""
        # llama-bench outputs multiple JSON objects (one per test phase)
        # Try to parse as array first, then try individual objects
        parsed_objects = []
        
        # Try to parse as JSON array
        try:
            data = json.loads(output)
            if isinstance(data, list):
                parsed_objects = data
            else:
                parsed_objects = [data]
        except json.JSONDecodeError:
            # Try to extract multiple JSON objects from mixed output
            # llama-bench outputs one JSON object per line for each test phase
            for line in output.splitlines():
                line = line.strip()
                if line.startswith(("{", "[")):
                    try:
                        obj = json.loads(line)
                        if isinstance(obj, list):
                            parsed_objects.extend(obj)
                        else:
                            parsed_objects.append(obj)
                    except json.JSONDecodeError:
                        continue
        
        if not parsed_objects:
            return {}
        
        # For batched bench with JSONL output (multiple lines, one per parallel level),
        # combine per-parallel results into single aggregated result
        if is_batched and len(parsed_objects) > 1:
            # Check if objects look like per-parallel results (have "parallel" key)
            parallel_results = [obj for obj in parsed_objects if "parallel" in obj]
            if len(parallel_results) == len(parsed_objects) and parallel_results:
                # All objects are per-parallel results - combine them
                return BenchmarkRunner._combine_batched_parallel_results(parallel_results)
        
        # Aggregate metrics from all parsed objects
        aggregated = {}
        for obj in parsed_objects:
            if is_batched:
                metrics = BenchmarkRunner._parse_batched_json(obj)
            else:
                metrics = BenchmarkRunner._parse_regular_json(obj)
            # Merge metrics, preferring non-zero values
            for k, v in metrics.items():
                if k not in aggregated or (v and not aggregated.get(k)):
                    aggregated[k] = v
        
        return aggregated

    @staticmethod
    def _combine_batched_parallel_results(parallel_results: list[dict[str, Any]]) -> dict[str, Any]:
        """Combine per-parallel JSONL results into aggregated batched bench metrics.
        
        Input format (JSONL from llama-batched-bench):
        {"pp": 128, "tg": 128, "pl": 1, "speed_pp": 547.45, "speed_tg": 36.53, "speed": 68.50, ...}
        
        Output format: aggregated metrics with batch_throughput, pp_avg, tg_avg, etc.
        """
        if not parallel_results:
            return {}
        
        # Sort by parallel level (pl)
        parallel_results.sort(key=lambda x: x.get("pl", 0))
        
        # Find the result with maximum total speed (optimal parallel level)
        best = max(parallel_results, key=lambda x: x.get("speed", 0))
        
        # Build combined result
        # Use the optimal parallel level's metrics as the primary result
        combined = {
            "throughput": best.get("speed", 0),
            "results": [
                {
                    "parallel": r.get("pl", 0),
                    "throughput": r.get("speed", 0),
                    "latency_p50": r.get("t_pp", 0) * 1000 if r.get("t_pp") else 0,
                    "latency_p99": 0,
                }
                for r in parallel_results
            ],
        }
        
        # Copy latency metrics from best result
        if "t_pp" in best:
            combined["latency_p50"] = best["t_pp"] * 1000  # Convert to ms
        
        # Copy other fields from best result
        for key in ["n_kv_max", "n_batch", "n_ubatch", "flash_attn", "is_pp_shared", 
                    "n_gpu_layers", "n_threads", "n_threads_batch"]:
            if key in best:
                combined[key] = best[key]
        
        # Parse the combined result using existing logic
        return BenchmarkRunner._parse_batched_json(combined)

    @staticmethod
    def _parse_regular_json(data: dict[str, Any]) -> dict[str, Any]:
        """Parse JSON output from llama-bench."""
        metrics = {}

        # Support BOTH old format (pp_avg/tg_avg) and new format (avg_ns/avg_ts)
        # New format (actual llama-bench output):
        if "avg_ns" in data:
            ns_per_token = data["avg_ns"]
            if ns_per_token and ns_per_token > 0:
                metrics["pp_avg"] = 1_000_000_000 / ns_per_token
        if "avg_ts" in data:
            avg_ts = data["avg_ts"]
            if avg_ts is not None:
                metrics["tg_avg"] = avg_ts
        if "stddev_ns" in data:
            stddev_ns = data["stddev_ns"]
            if stddev_ns is not None:
                metrics["pp_std"] = stddev_ns
        if "stddev_ts" in data:
            stddev_ts = data["stddev_ts"]
            if stddev_ts is not None:
                metrics["tg_std"] = stddev_ts

        # Old format (for backward compatibility with tests):
        if "pp_avg" in data and data["pp_avg"] is not None:
            metrics["pp_avg"] = data["pp_avg"]
        if "tg_avg" in data and data["tg_avg"] is not None:
            metrics["tg_avg"] = data["tg_avg"]
        if "pp_std" in data and data["pp_std"] is not None:
            metrics["pp_std"] = data["pp_std"]
        if "tg_std" in data and data["tg_std"] is not None:
            metrics["tg_std"] = data["tg_std"]

        # Latency percentiles (in ms)
        for p in ["p50", "p90", "p99"]:
            key = f"latency_{p}"
            if key in data and data[key] is not None:
                metrics[key] = data[key]
            ns_key = f"latency_ns_{p}"
            if ns_key in data and data[ns_key] is not None:
                metrics[key] = data[ns_key] / 1_000_000

        # Memory usage
        if "mem_used_mb" in data and data["mem_used_mb"] is not None:
            metrics["memory_usage_mb"] = data["mem_used_mb"]

        # Additional fields that may be present
        for key in ["n_tokens", "n_batch", "n_ubatch", "n_threads", "n_gpu_layers"]:
            if key in data and data[key] is not None:
                metrics[key] = data[key]

        return metrics

    @staticmethod
    def _parse_batched_json(data: dict[str, Any]) -> dict[str, Any]:
        """Parse JSON output from llama-batched-bench.
        
        Handles two formats:
        1. JSONL output (one line per parallel level) - combined by _combine_batched_parallel_results
        2. Aggregated JSON with "throughput" and "results" fields
        """
        metrics = {}

        # Format 1: Aggregated JSON with "throughput" and "results" fields (legacy/combined format)
        if "throughput" in data and data["throughput"] is not None:
            metrics["batch_throughput"] = data["throughput"]  # tokens/sec
        if "latency_p50" in data and data["latency_p50"] is not None:
            metrics["latency_p50"] = data["latency_p50"]
        if "latency_p90" in data and data["latency_p90"] is not None:
            metrics["latency_p90"] = data["latency_p90"]
        if "latency_p99" in data and data["latency_p99"] is not None:
            metrics["latency_p99"] = data["latency_p99"]
        if "memory_mb" in data and data["memory_mb"] is not None:
            metrics["memory_usage_mb"] = data["memory_mb"]

        # Per-parallel results if available
        if "results" in data and isinstance(data["results"], list):
            parallel_results = []
            for r in data["results"]:
                parallel_results.append({
                    "parallel": r.get("parallel"),
                    "throughput": r.get("throughput"),
                    "latency_p50": r.get("latency_p50"),
                    "latency_p99": r.get("latency_p99"),
                })
            metrics["parallel_results"] = parallel_results

        # Additional fields
        for key in ["n_sequences", "n_tokens", "batch_size"]:
            if key in data and data[key] is not None:
                metrics[key] = data[key]
        
        # Format 2: JSONL single line format (llama-batched-bench actual output)
        # Keys: pp, tg, pl, speed_pp, speed_tg, speed, t_pp, t_tg, t, n_kv, etc.
        if "speed" in data and "pl" in data:
            # This is a single parallel level result
            metrics["batch_throughput"] = data.get("speed", 0) or 0  # Total speed (all tokens/sec)
            metrics["pp_avg"] = data.get("speed_pp", 0) or 0        # Prompt processing speed
            metrics["tg_avg"] = data.get("speed_tg", 0) or 0        # Text generation speed
            
            # Latency (convert from seconds to ms if needed)
            if "t_pp" in data and data["t_pp"] is not None:
                metrics["latency_p50"] = data["t_pp"] * 1000  # Convert to ms
            if "t_tg" in data:
                # Approximate generation latency per token
                pass
            
            # Store parallel level info
            metrics["parallel"] = data.get("pl", 1)
            metrics["n_prompt"] = data.get("pp", 0) or 0
            metrics["n_gen"] = data.get("tg", 0) or 0
            metrics["n_kv"] = data.get("n_kv", 0) or 0

        return metrics

    @staticmethod
    def _parse_text_output(output: str, is_batched: bool) -> dict[str, Any]:
        """Parse text output from benchmark (fallback when JSON not available)."""
        metrics = {}

        # Common patterns in llama-bench text output
        # Matches formats like: "pp avg: 1000.5 t/s", "tg avg: 55.2 t/s", "p50 = 12.3 ms"
        patterns = {
            "pp_avg": r"pp\s+(?:avg|average)?\s*[:=]\s*(\d+\.?\d*)\s*t/s",
            "tg_avg": r"tg\s+(avg|average)?\s*[:=]\s*(\d+\.?\d*)\s*t/s",
            "latency_p50": r"p50\s*[:=]\s*(\d+\.?\d*)\s*ms",
            "latency_p90": r"p90\s*[:=]\s*(\d+\.?\d*)\s*ms",
            "latency_p99": r"p99\s*[:=]\s*(\d+\.?\d*)\s*ms",
        }

        for key, pattern in patterns.items():
            match = re.search(pattern, output, re.IGNORECASE)
            if match:
                # For tg_avg pattern with optional group, use group 2
                group_idx = 2 if key == "tg_avg" else 1
                metrics[key] = float(match.group(group_idx))

        return metrics


# Convenience functions for direct usage
def run_llama_bench(
    model_path: str,
    config_dict: dict[str, Any] | None = None,
    repetitions: int | None = None,
    llama_server_dir: str | Path | None = None,
    platform: str | None = None,
    backend: str | None = None,
) -> dict[str, Any]:
    """
    Convenience function to run llama-bench.

    Args:
        model_path: Path to model file
        config_dict: Configuration dictionary
        repetitions: Number of repetitions (overrides config_dict if provided)
        llama_server_dir: Directory containing llama.cpp binaries
        platform: "windows" or "linux" to override binary selection
        backend: "vulkan", "sycl", "openvino", "cuda", "rocm", "directml" to override binary selection

    Returns:
        Dictionary with benchmark metrics
    """
    runner = BenchmarkRunner(llama_server_dir, platform=platform, backend=backend)
    return runner.run_llama_bench(model_path, config_dict, repetitions)


def run_llama_batched_bench(
    model_path: str,
    config_dict: dict[str, Any] | None = None,
    repetitions: int | None = None,
    llama_server_dir: str | Path | None = None,
    platform: str | None = None,
    backend: str | None = None,
) -> dict[str, Any]:
    """
    Convenience function to run llama-batched-bench.

    Args:
        model_path: Path to model file
        config_dict: Configuration dictionary
        repetitions: Number of repetitions (overrides config_dict if provided)
        llama_server_dir: Directory containing llama.cpp binaries
        platform: "windows" or "linux" to override binary selection
        backend: "vulkan", "sycl", "openvino", "cuda", "rocm", "directml" to override binary selection

    Returns:
        Dictionary with batched benchmark metrics
    """
    runner = BenchmarkRunner(llama_server_dir, platform=platform, backend=backend)
    return runner.run_llama_batched_bench(model_path, config_dict, repetitions)


def find_bench_binaries(
    llama_server_dir: str | Path | None = None,
    platform: str | None = None,
    backend: str | None = None,
) -> dict[str, Path | None]:
    """
    Convenience function to find benchmark binaries.

    Args:
        llama_server_dir: Directory containing llama.cpp binaries
        platform: "windows" or "linux" to override binary selection
        backend: "vulkan", "sycl", "openvino", "cuda", "rocm", "directml" to override binary selection

    Returns:
        Dictionary with 'llama_bench' and 'llama_batched_bench' paths
    """
    runner = BenchmarkRunner(llama_server_dir, platform=platform, backend=backend)
    return runner.find_bench_binaries()


if __name__ == "__main__":
    # Simple test when run directly
    logging.basicConfig(level=logging.INFO)

    runner = BenchmarkRunner()
    print("Available binaries:", runner.find_bench_binaries())

    if runner.has_llama_bench:
        print("llama-bench available")
    if runner.has_llama_batched_bench:
        print("llama-batched-bench available")