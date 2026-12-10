"""System operations: logs, shutdown, and hardware detection."""
from flask import Blueprint, jsonify, render_template, current_app
import threading
import time
import os
import platform
import subprocess
import re
import uuid
from logging import getLogger
from functools import lru_cache
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

# Optional gpu_detector import (for Intel GPU detection on Linux)
try:
    from gpu_detector import detect, GPUInfo
    GPU_DETECTOR_AVAILABLE = True
except ImportError:
    GPU_DETECTOR_AVAILABLE = False
    detect = None
    GPUInfo = None

import webapp.config as config
from webapp.config import (
    LOG_FILE, FLASK_PORT, load_scheduled_benchmarks, save_scheduled_benchmarks, 
    validate_schedule_time, SCHEDULED_BENCHMARK_ENABLED,
    SCHEDULED_BENCHMARK_NOTIFICATIONS_ENABLED,
    SCHEDULED_BENCHMARK_WEBHOOK_URL,
    SCHEDULED_BENCHMARK_NOTIFY_ON_START,
    SCHEDULED_BENCHMARK_NOTIFY_ON_COMPLETE,
    SCHEDULED_BENCHMARK_NOTIFY_ON_FAILURE,
    SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS,
    SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE,
)
from webapp.routes.lifecycle import _stop_all_models, _kill_all_llama_processes, get_model_registry
from webapp.state import register_sse_client, unregister_sse_client, get_recent_logs, add_log_entry
from webapp.models import get_models as get_models_local

# Use the imported function directly (not re-imported inside functions)
get_models = get_models_local

system_bp = Blueprint("system", __name__)
log = getLogger("llamaweb")

# Thread pool for parallel operations
_status_executor = ThreadPoolExecutor(max_workers=8, thread_name_prefix="status-")

# Hardware info cache with TTL
_hardware_info_cache = {"data": None, "timestamp": 0}
_HARDWARE_INFO_TTL = 60  # seconds

# File existence cache with TTL
_file_exists_cache = {}
_FILE_EXISTS_TTL = 10  # seconds

# Mnemonic proxy health cache with TTL
_proxy_health_cache = {}
_PROXY_HEALTH_TTL = 5  # seconds


@system_bp.route("/static/js/state.js")
def serve_state_js():
    """Serve state.js as a template to inject configuration variables."""
    return render_template(
        "state.js",
        host=current_app.config.get("SERVER_HOST", "127.0.0.1"),
        flask_port=current_app.config.get("FLASK_PORT", FLASK_PORT),
        cache_version=current_app.config.get("CACHE_VERSION", "1"),
    ), 200, {"Content-Type": "application/javascript"}


def _detect_windows_gpu() -> list[dict]:
    """Detect GPUs from Windows host when running in WSL.
    
    Uses PowerShell WMI queries to get GPU information from the Windows host.
    This is useful when running in WSL where Linux GPU detection tools
    cannot see the Windows-hosted GPUs.
    
    Returns:
        List of GPU info dictionaries with keys: name, vendor, driver_version,
        device_id, source, memory_mb (if available)
    """
    gpus = []
    try:
        # Check if we're in WSL
        with open("/proc/version", "r") as f:
            if "microsoft" not in f.read().lower() and "wsl" not in f.read().lower():
                return gpus
        
        # Query Windows for video controllers
        # Use cmd.exe /c to avoid Python subprocess timeout issues in WSL
        cmd = [
            "cmd.exe", "/c", "powershell.exe", "-Command",
            "Get-CimInstance Win32_VideoController | "
            "Select-Object Name, AdapterRAM, DriverVersion, PNPDeviceID | "
            "ConvertTo-Json -Compress"
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        if result.returncode != 0:
            return gpus
        
        import json
        data = json.loads(result.stdout)
        # Handle both single object and array
        if isinstance(data, dict):
            data = [data]
        
        for gpu in data:
            name = gpu.get("Name", "")
            if not name:
                continue
            
            # Determine vendor from name
            name_lower = name.lower()
            if "nvidia" in name_lower or "geforce" in name_lower or "quadro" in name_lower or "tesla" in name_lower:
                vendor = "NVIDIA"
            elif "amd" in name_lower or "radeon" in name_lower:
                vendor = "AMD"
            elif "intel" in name_lower or "arc" in name_lower or "uhd" in name_lower or "iris" in name_lower:
                vendor = "Intel"
            else:
                vendor = "Unknown"
            
            # Parse AdapterRAM (comes in bytes, may be null or weird format)
            # Windows WMI sometimes returns values near max int32 (2147483647) as a placeholder
            # for unknown VRAM, which equals ~2047 MB - we should ignore these
            memory_mb = None
            adapter_ram = gpu.get("AdapterRAM")
            # Check for bogus max int32 values that indicate unknown VRAM
            # Use a threshold since the exact value may vary (e.g., 2147479552 = 0x7ffff000)
            MAX_INT32 = 2147483647
            BOGUS_THRESHOLD = MAX_INT32 - 10000  # Values within 10KB of max int32 are likely bogus
            is_bogus = adapter_ram and isinstance(adapter_ram, (int, float)) and adapter_ram >= BOGUS_THRESHOLD
            if adapter_ram and isinstance(adapter_ram, (int, float)) and adapter_ram > 0 and adapter_ram < BOGUS_THRESHOLD:
                memory_mb = int(adapter_ram / (1024 * 1024))
            
            # Store whether this is a shared memory GPU with bogus VRAM for later estimation
            is_shared_memory = vendor == "Intel" and (memory_mb is None or is_bogus)
            
            # Extract device ID from PNPDeviceID
            device_id = None
            pnp_id = gpu.get("PNPDeviceID", "")
            if pnp_id:
                # Format: PCI\VEN_8086&DEV_7D55&SUBSYS_3F9617AA&REV_08\3&11583659&0&10
                ven_match = re.search(r"VEN_([0-9A-Fa-f]{4})", pnp_id)
                dev_match = re.search(r"DEV_([0-9A-Fa-f]{4})", pnp_id)
                if ven_match and dev_match:
                    device_id = f"{ven_match.group(1)}:{dev_match.group(1)}"
            
            gpus.append({
                "name": name,
                "vendor": vendor,
                "driver_version": gpu.get("DriverVersion"),
                "device_id": device_id,
                "memory_mb": memory_mb,
                "source": "windows_wmi",
                "is_shared_memory": is_shared_memory
            })
    except Exception as e:
        log.debug(f"Windows GPU detection failed: {e}")
    
    return gpus


def _detect_windows_cpu_memory() -> dict:
    """Detect CPU and memory from Windows host when running in WSL.
    
    Uses PowerShell WMI queries to get CPU and memory information from the Windows host.
    This is useful when running in WSL where Linux tools cannot see the Windows host resources.
    
    Returns:
        Dictionary with cpu_count_logical, cpu_count_physical, memory_total_gb, memory_available_gb
    """
    info = {}
    try:
        # Check if we're in WSL
        with open("/proc/version", "r") as f:
            if "microsoft" not in f.read().lower() and "wsl" not in f.read().lower():
                return info
    except Exception:
        return info
    
    try:
        # Query Windows for CPU and memory info
        cmd = [
            "cmd.exe", "/c", "powershell.exe", "-Command",
            "Get-CimInstance Win32_Processor | "
            "Select-Object NumberOfLogicalProcessors, NumberOfCores | "
            "ConvertTo-Json -Compress"
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        if result.returncode == 0:
            import json
            data = json.loads(result.stdout)
            if isinstance(data, dict):
                data = [data]
            total_logical = sum(int(p.get("NumberOfLogicalProcessors", 0)) for p in data)
            total_cores = sum(int(p.get("NumberOfCores", 0)) for p in data)
            if total_logical > 0:
                info["cpu_count_logical"] = total_logical
            if total_cores > 0:
                info["cpu_count_physical"] = total_cores
    except Exception:
        pass
    
    try:
        # Query Windows for memory
        cmd = [
            "cmd.exe", "/c", "powershell.exe", "-Command",
            "Get-CimInstance Win32_OperatingSystem | "
            "Select-Object TotalVisibleMemorySize, FreePhysicalMemory | "
            "ConvertTo-Json -Compress"
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        if result.returncode == 0:
            import json
            data = json.loads(result.stdout)
            # Memory in KB, convert to GB
            total_kb = int(data.get("TotalVisibleMemorySize", 0))
            free_kb = int(data.get("FreePhysicalMemory", 0))
            if total_kb > 0:
                info["memory_total_gb"] = round(total_kb / (1024 * 1024), 1)
            if free_kb > 0:
                info["memory_available_gb"] = round(free_kb / (1024 * 1024), 1)
    except Exception:
        pass
    
    return info
    # Use cmd.exe /c to avoid Python subprocess timeout issues in WSL
    try:
        cmd = [
            "cmd.exe", "/c", "powershell.exe", "-Command",
            "Get-CimInstance Win32_VideoController | "
            "Select-Object Name, AdapterRAM, DriverVersion, PNPDeviceID | "
            "ConvertTo-Json -Compress"
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        if result.returncode != 0:
            return gpus
        
        import json
        data = json.loads(result.stdout)
        # Handle both single object and array
        if isinstance(data, dict):
            data = [data]
        
        for gpu in data:
            name = gpu.get("Name", "")
            if not name:
                continue
            
            # Determine vendor from name
            name_lower = name.lower()
            if "nvidia" in name_lower or "geforce" in name_lower or "quadro" in name_lower or "tesla" in name_lower:
                vendor = "NVIDIA"
            elif "amd" in name_lower or "radeon" in name_lower:
                vendor = "AMD"
            elif "intel" in name_lower or "arc" in name_lower or "uhd" in name_lower or "iris" in name_lower:
                vendor = "Intel"
            else:
                vendor = "Unknown"
            
            # Parse AdapterRAM (comes in bytes, may be null or weird format)
            # Windows WMI sometimes returns values near max int32 (2147483647) as a placeholder
            # for unknown VRAM, which equals ~2047 MB - we should ignore these
            memory_mb = None
            adapter_ram = gpu.get("AdapterRAM")
            # Check for bogus max int32 values that indicate unknown VRAM
            # Use a threshold since the exact value may vary (e.g., 2147479552 = 0x7ffff000)
            MAX_INT32 = 2147483647
            BOGUS_THRESHOLD = MAX_INT32 - 10000  # Values within 10KB of max int32 are likely bogus
            is_bogus = adapter_ram and isinstance(adapter_ram, (int, float)) and adapter_ram >= BOGUS_THRESHOLD
            if adapter_ram and isinstance(adapter_ram, (int, float)) and adapter_ram > 0 and adapter_ram < BOGUS_THRESHOLD:
                memory_mb = int(adapter_ram / (1024 * 1024))
            
            # Store whether this is a shared memory GPU with bogus VRAM for later estimation
            is_shared_memory = vendor == "Intel" and (memory_mb is None or is_bogus)
            
            # Extract device ID from PNPDeviceID
            device_id = None
            pnp_id = gpu.get("PNPDeviceID", "")
            if pnp_id:
                # Format: PCI\VEN_8086&DEV_7D55&SUBSYS_3F9617AA&REV_08\3&11583659&0&10
                ven_match = re.search(r"VEN_([0-9A-Fa-f]{4})", pnp_id)
                dev_match = re.search(r"DEV_([0-9A-Fa-f]{4})", pnp_id)
                if ven_match and dev_match:
                    device_id = f"{ven_match.group(1)}:{dev_match.group(1)}"
            
            gpus.append({
                "name": name,
                "vendor": vendor,
                "driver_version": gpu.get("DriverVersion"),
                "device_id": device_id,
                "memory_mb": memory_mb,
                "source": "windows_wmi",
                "is_shared_memory": is_shared_memory
            })
    except Exception as e:
        log.debug(f"Windows GPU detection failed: {e}")
    
    return gpus


def _get_hardware_info_uncached():
    """Detect system hardware capabilities (uncached version)."""
    info = {
        "platform": platform.system(),
        "platform_version": platform.version(),
        "processor": platform.processor(),
        "cpu_count_logical": os.cpu_count(),
        "cpu_count_physical": None,
        "memory_total_gb": None,
        "memory_available_gb": None,
        "gpu_info": [],
        "has_nvidia_gpu": False,
        "has_amd_gpu": False,
        "has_intel_gpu": False,
        "cuda_version": None,
        "rocm_version": None,
        "opencl_version": None,
    }
    
    # If running in WSL, try to get Windows host hardware info first
    try:
        with open("/proc/version", "r") as f:
            if "microsoft" in f.read().lower() or "wsl" in f.read().lower():
                # We're in WSL - get Windows host hardware info
                win_info = _detect_windows_cpu_memory()
                info.update(win_info)
    except Exception:
        pass
    
    # Fallback to Linux/psutil detection (for non-WSL or if WSL detection failed)
    if info["cpu_count_logical"] is None or info["memory_total_gb"] is None:
        try:
            import psutil
            if info["cpu_count_physical"] is None:
                info["cpu_count_physical"] = psutil.cpu_count(logical=False)
            if info["cpu_count_logical"] is None:
                info["cpu_count_logical"] = psutil.cpu_count()
            mem = psutil.virtual_memory()
            if info["memory_total_gb"] is None:
                info["memory_total_gb"] = round(mem.total / (1024**3), 1)
            if info["memory_available_gb"] is None:
                info["memory_available_gb"] = round(mem.available / (1024**3), 1)
        except Exception:
            pass
    
    # Detect NVIDIA GPU
    nvidia_detected = False
    try:
        result = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5
        )
        if result.returncode == 0:
            info["has_nvidia_gpu"] = True
            nvidia_detected = True
            for line in result.stdout.strip().split('\n'):
                parts = [p.strip() for p in line.split(',')]
                if len(parts) >= 3:
                    info["gpu_info"].append({
                        "name": parts[0],
                        "memory_mb": int(parts[1]),
                        "driver_version": parts[2],
                        "vendor": "NVIDIA"
                    })
    except Exception:
        pass
    
    # Detect AMD GPU (rocm-smi)
    amd_detected = False
    try:
        result = subprocess.run(
            ["rocm-smi", "--showproductname", "--showmeminfo", "vram"],
            capture_output=True, text=True, timeout=5
        )
        if result.returncode == 0 and "GPU" in result.stdout:
            info["has_amd_gpu"] = True
            amd_detected = True
            # Parse rocm-smi output for GPU details
            for line in result.stdout.strip().split('\n'):
                if "GPU" in line and ":" in line:
                    info["gpu_info"].append({
                        "name": line.split(":")[-1].strip(),
                        "vendor": "AMD"
                    })
    except Exception:
        pass
    
    # Detect Intel Arc GPU using gpu_detector (Linux native)
    intel_detected = False
    if GPU_DETECTOR_AVAILABLE:
        try:
            gpus = detect()
            for gpu in gpus:
                if gpu.vendor == "Intel" and gpu.memory_mb > 0:
                    info["has_intel_gpu"] = True
                    intel_detected = True
                    info["gpu_info"].append({
                        "name": gpu.name,
                        "memory_mb": gpu.memory_mb,
                        "vendor": "Intel",
                        "device_id": gpu.device_id,
                        "driver_version": gpu.driver_version,
                        "source": "gpu_detector"
                    })
        except Exception as e:
            log.debug(f"gpu_detector failed: {e}")
    
    # Fallback: Detect GPUs from Windows host (for WSL environments)
    # Only run Windows detection if we're in WSL and at least one GPU type wasn't detected
    if not (nvidia_detected and amd_detected and intel_detected):
        windows_gpus = _detect_windows_gpu()
        for gpu in windows_gpus:
            if gpu["vendor"] == "NVIDIA" and not nvidia_detected:
                info["has_nvidia_gpu"] = True
                info["gpu_info"].append({
                    "name": gpu["name"],
                    "memory_mb": gpu["memory_mb"],
                    "vendor": "NVIDIA",
                    "device_id": gpu["device_id"],
                    "driver_version": gpu["driver_version"],
                    "source": "windows_wmi"
                })
                log.info(f"Detected NVIDIA GPU via Windows WMI: {gpu['name']}")
            elif gpu["vendor"] == "AMD" and not amd_detected:
                info["has_amd_gpu"] = True
                info["gpu_info"].append({
                    "name": gpu["name"],
                    "memory_mb": gpu["memory_mb"],
                    "vendor": "AMD",
                    "device_id": gpu["device_id"],
                    "driver_version": gpu["driver_version"],
                    "source": "windows_wmi"
                })
                log.info(f"Detected AMD GPU via Windows WMI: {gpu['name']}")
            elif gpu["vendor"] == "Intel" and not intel_detected:
                info["has_intel_gpu"] = True
                info["gpu_info"].append({
                    "name": gpu["name"],
                    "memory_mb": gpu["memory_mb"],
                    "vendor": "Intel",
                    "device_id": gpu["device_id"],
                    "driver_version": gpu["driver_version"],
                    "source": "windows_wmi",
                    "is_shared_memory": gpu.get("is_shared_memory", False)
                })
                log.info(f"Detected Intel GPU via Windows WMI: {gpu['name']}")
    
    # Estimate shared memory for Intel integrated/Arc GPUs with unknown VRAM
    # Intel Arc and integrated GPUs use shared system memory
    system_ram_gb = info.get("memory_total_gb")
    if system_ram_gb:
        for gpu in info["gpu_info"]:
            if gpu.get("vendor") == "Intel" and gpu.get("is_shared_memory"):
                # Intel Arc typically reserves up to 50% of system RAM for graphics
                # Use a conservative estimate of 50% for Arc, 25% for integrated
                is_arc = "arc" in gpu.get("name", "").lower()
                reserve_pct = 0.5 if is_arc else 0.25
                estimated_mb = int(system_ram_gb * 1024 * reserve_pct)
                gpu["memory_mb"] = estimated_mb
                gpu["memory_estimated"] = True
                log.info(f"Estimated shared memory for {gpu['name']}: {estimated_mb} MB ({reserve_pct*100}% of {system_ram_gb} GB system RAM)")
    
    # Get CUDA version
    try:
        result = subprocess.run(["nvcc", "--version"], capture_output=True, text=True, timeout=5)
        if result.returncode == 0:
            for line in result.stdout.split('\n'):
                if "release" in line:
                    info["cuda_version"] = line.split("release")[-1].split(",")[0].strip()
                    break
    except Exception:
        pass
    
    # Get OpenCL version (for Intel)
    try:
        result = subprocess.run(
            ["clinfo", "--version"], capture_output=True, text=True, timeout=5
        )
        if result.returncode == 0:
            for line in result.stdout.split('\n'):
                if "OpenCL version" in line:
                    info["opencl_version"] = line.split("OpenCL version")[-1].strip()
                    break
    except Exception:
        pass
    
    # Determine total GPU VRAM
    total_vram_gb = sum((g.get("memory_mb") or 0) for g in info["gpu_info"]) / 1024
    info["total_gpu_vram_gb"] = round(total_vram_gb, 1) if total_vram_gb > 0 else 0
    
    return info


def get_hardware_info():
    """Detect system hardware capabilities (with caching)."""
    global _hardware_info_cache
    now = time.time()
    
    # Return cached data if still valid
    if _hardware_info_cache["data"] is not None and (now - _hardware_info_cache["timestamp"]) < _HARDWARE_INFO_TTL:
        return _hardware_info_cache["data"]
    
    # Cache expired or empty - fetch fresh data
    info = _get_hardware_info_uncached()
    _hardware_info_cache["data"] = info
    _hardware_info_cache["timestamp"] = now
    return info


@system_bp.route("/api/hardware-info")
def api_hardware_info():
    """Get detected hardware information."""
    try:
        info = get_hardware_info()
        return jsonify(info)
    except Exception as e:
        log.exception("Failed to get hardware info")
        return jsonify({"error": str(e)}), 500


@system_bp.route("/api/binary-preference", methods=["GET"])
def api_get_binary_preference():
    """Get the current llama.cpp binary preference (Linux vs Windows)."""
    try:
        import webapp.config as config
        from webapp.config import get_effective_binary_preference
        
        prefer_linux = get_effective_binary_preference()
        binary_path = str(config.LLAMA_SERVER) if config.LLAMA_SERVER else None
        is_windows_binary = config.LLAMA_SERVER_TYPE == "windows"
        is_linux_binary = config.LLAMA_SERVER_TYPE == "linux"
        
        # Determine available options
        options = []
        if config.WSL:
            # In WSL, both Linux and Windows binaries might be available
            options.append({"value": True, "label": "Linux (WSL native)", "description": "Use llama-server from Linux/WSL installation"})
            options.append({"value": False, "label": "Windows", "description": "Use llama-server.exe from Windows installation"})
        elif config.WINDOWS:
            options.append({"value": False, "label": "Windows", "description": "Use llama-server.exe from Windows installation"})
        else:
            options.append({"value": True, "label": "Linux", "description": "Use llama-server from Linux installation"})
        
        return jsonify({
            "prefer_linux": prefer_linux,
            "current_binary": binary_path,
            "is_windows_binary": is_windows_binary,
            "is_linux_binary": is_linux_binary,
            "platform": "wsl" if config.WSL else ("windows" if config.WINDOWS else "linux"),
            "options": options
        })
    except Exception as e:
        log.exception("Failed to get binary preference")
        return jsonify({"error": str(e)}), 500


@system_bp.route("/api/binary-preference", methods=["POST"])
def api_set_binary_preference():
    """Set the llama.cpp binary preference (Linux vs Windows)."""
    from flask import request
    try:
        data = request.get_json(force=True) or {}
        prefer_linux = data.get("prefer_linux")
        
        # Allow null to reset to auto-detect
        if prefer_linux is not None:
            prefer_linux = bool(prefer_linux)
        
        from webapp.config import set_binary_preference
        import webapp.config as config
        
        success = set_binary_preference(prefer_linux)
        
        if not success:
            return jsonify({
                "error": "Failed to find llama.cpp binary with the selected preference. "
                         "Please ensure the binary is installed and accessible."
            }), 500
        
        binary_path = str(config.LLAMA_SERVER) if config.LLAMA_SERVER else None
        is_windows_binary = config.LLAMA_SERVER_TYPE == "windows"
        is_linux_binary = config.LLAMA_SERVER_TYPE == "linux"
        
        return jsonify({
            "success": True,
            "prefer_linux": prefer_linux,
            "current_binary": binary_path,
            "is_windows_binary": is_windows_binary,
            "is_linux_binary": is_linux_binary,
            "message": f"Switched to {'Linux' if is_linux_binary else 'Windows'} binary"
        })
    except Exception as e:
        log.exception("Failed to set binary preference")
        return jsonify({"error": str(e)}), 500


@system_bp.route("/api/platform-backend-config", methods=["GET"])
def api_get_platform_backend_config():
    """Get the platform/backend configuration including global default."""
    try:
        import webapp.config as config
        config_data = config._load_platform_backend_config()
        # Return only the needed fields
        return jsonify({
            "global_default": config_data.get("global_default", ""),
            "directories": {k: v for k, v in config_data.items() 
                          if k in config.PLATFORM_BACKEND_COMBINATIONS and v},
            "llama_release": config_data.get("llama_release", "")
        })
    except Exception as e:
        log.exception("Failed to get platform/backend config")
        return jsonify({"error": str(e)}), 500


def compute_optimal_settings(hardware_info, model_info=None):
    """
    Compute optimal model settings based on hardware capabilities (HEURISTIC MODE).
    
    This function uses rule-based formulas to estimate good settings.
    For more accurate, hardware-specific optimization, use the empirical
    benchmark-based optimization via /api/benchmark-optimize or BenchmarkOptimizer.
    
    This is the LEGACY/HEURISTIC optimizer. It provides fast (~ms) estimates
    but may not find the true optimum for your specific hardware/model combination.
    
    Args:
        hardware_info: Dictionary from get_hardware_info()
        model_info: Optional dictionary with model metadata (file_size_gb, ctx_size)
        
    Returns:
        Dictionary of recommended llama.cpp server settings
    """
    settings = {}
    
    # Coerce None hardware values to safe defaults
    # .get() default only applies when key is missing, not when value is None
    cpu_logical = hardware_info.get("cpu_count_logical") or 16
    cpu_physical = hardware_info.get("cpu_count_physical") or (cpu_logical // 2)
    mem_total = hardware_info.get("memory_total_gb") or 32
    mem_available = hardware_info.get("memory_available_gb") or (mem_total * 0.7)
    total_vram = hardware_info.get("total_gpu_vram_gb") or 0
    
    # CPU settings
    settings["threads"] = cpu_physical
    settings["threads_batch"] = cpu_physical
    
    # Memory settings
    # mem_total and mem_available already coerced above
    
    # GPU settings
    has_nvidia = hardware_info.get("has_nvidia_gpu", False)
    has_amd = hardware_info.get("has_amd_gpu", False)
    has_intel = hardware_info.get("has_intel_gpu", False)
    # total_vram already coerced above
    gpu_info = hardware_info.get("gpu_info", [])
    
    # Model-specific overrides
    model_size_gb = 0
    model_ctx = 4096
    if model_info:
        model_size_gb = model_info.get("file_size_gb", 0)
        model_ctx = model_info.get("ctx_size", 4096)
    
    if has_nvidia or has_amd or has_intel:
        # GPU mode - determine how many layers to offload
        # Rule of thumb: ~1.5GB VRAM per 1B params at Q4_K_M
        if model_size_gb > 0 and total_vram > 0:
            # Estimate layers that fit in VRAM (leave 1-2GB for context/KV cache)
            usable_vram = max(0, total_vram - 2)
            # Rough estimate: each layer ~ model_size_gb / num_layers
            # For typical 30B model: ~32 layers, ~0.6GB per layer at Q4
            # We'll use a simpler heuristic
            if model_size_gb <= total_vram * 0.7:
                settings["gpu_layers"] = 99  # Full offload
            elif model_size_gb <= total_vram * 1.2:
                settings["gpu_layers"] = 50  # Partial offload
            else:
                settings["gpu_layers"] = 20  # Minimal offload
        elif total_vram >= 24:
            settings["gpu_layers"] = 99
        elif total_vram >= 16:
            settings["gpu_layers"] = 50
        elif total_vram >= 8:
            settings["gpu_layers"] = 20
        else:
            settings["gpu_layers"] = 0
        
        settings["flash_attn"] = "auto"
        settings["no_mmap"] = False
        settings["mlock"] = True
    else:
        # CPU-only mode
        settings["gpu_layers"] = 0
        settings["flash_attn"] = "off"
        settings["no_mmap"] = True
        settings["mlock"] = True
    
    # Parallel processing
    if model_ctx > 32768:
        settings["parallel"] = 1  # Single sequence for large context
    else:
        settings["parallel"] = min(4, cpu_physical // 2)
    
    # Batch sizes
    if has_nvidia or has_amd or has_intel:
        settings["batch_size"] = 2048
        settings["ubatch_size"] = 512
    else:
        settings["batch_size"] = 512
        settings["ubatch_size"] = 256
    
    # Context size - keep model default but cap at available memory
    # Each 1K context ~ 0.5-1GB depending on model
    max_ctx_by_mem = int((mem_available * 0.6) * 1024)  # rough estimate
    settings["ctx_size"] = min(model_ctx, max(4096, max_ctx_by_mem))
    
    # KV Cache types - use f16 for quality on GPU, q4_0 for memory savings
    if total_vram >= 16:
        settings["cache_type_k"] = "f16"
        settings["cache_type_v"] = "f16"
    elif total_vram >= 8:
        settings["cache_type_k"] = "q8_0"
        settings["cache_type_v"] = "q8_0"
    else:
        settings["cache_type_k"] = "q4_0"
        settings["cache_type_v"] = "q4_0"
    
    # NUMA
    settings["numa"] = True
    settings["numa_value"] = "distribute"
    settings["cpu_affinity"] = "auto"
    settings["cpu_strict"] = False
    
    # Timeouts
    settings["timeout"] = 3600
    
    # Speculative decoding - enable ngram-simple for larger models on GPU
    if (has_nvidia or has_amd or has_intel) and model_size_gb >= 6:
        settings["spec_type"] = "ngram-simple"
        settings["spec_draft_n_max"] = 3
        settings["spec_draft_p_split"] = 0.1
        settings["spec_ngram_size_n"] = 12
        settings["spec_ngram_size_m"] = 48
    else:
        settings["spec_type"] = "none"
    
    # YaRN settings for long context models
    if model_ctx >= 32768:
        settings["rope_scaling_type"] = "yarn"
        settings["rope_scale"] = max(1.0, model_ctx / 32768)
        settings["yarn_orig_ctx"] = 32768
        settings["yarn_ext_factor"] = 1.0
        settings["yarn_attn_factor"] = 1.0
        settings["yarn_beta_slow"] = 1.0
        settings["yarn_beta_fast"] = 32.0
        settings["rope_freq_base"] = 10000.0
        settings["rope_freq_scale"] = 1.0 / settings["rope_scale"]
    else:
        settings["rope_scaling_type"] = "none"
        settings["rope_scale"] = 1.0
        settings["yarn_orig_ctx"] = 0
    
    # Agent/Tool parameters
    settings["jinja"] = True
    settings["reasoning_preserve"] = True
    
    return settings


@system_bp.route("/api/optimize-settings", methods=["POST"])
def api_optimize_settings():
    """Get optimized settings for a model based on hardware (HEURISTIC MODE).
    
    This endpoint uses rule-based formulas for instant (~ms) optimization.
    For empirical benchmark-based optimization, use /api/benchmark-optimize.
    
    Request body:
        {"model": "string"}  # Required: model name from registry
        
    Response:
        {
            "hardware": {...},
            "optimal_settings": {...},  # Heuristic estimates
            "model": "string"
        }
    """
    from flask import request
    
    data = request.get_json(force=True) or {}
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"error": "Missing model name"}), 400
    
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    try:
        hardware_info = get_hardware_info()
        optimal = compute_optimal_settings(hardware_info, model_info)
        
        return jsonify({
            "hardware": hardware_info,
            "optimal_settings": optimal,
            "model": model_name
        })
    except Exception as e:
        log.exception("Failed to compute optimal settings")
        return jsonify({"error": str(e)}), 500


@system_bp.route("/api/benchmark-optimize", methods=["POST"])
def api_benchmark_optimize():
    """
    Run empirical benchmark optimization for a model.
    
    Request body:
        {
            "model": "string",                    # Required: model name from registry
            "max_duration_sec": int,              # Optional: max benchmark time (default: BENCHMARK_MAX_DURATION)
            "target": "throughput"|"latency"|"balanced"  # Optional: optimization target (default: "balanced")
            "platform": "windows"|"linux"|"auto", # Optional: platform override (default: "auto" - use model config)
            "backend": "vulkan"|"sycl"|"openvino"|"cuda"|"rocm"|"directml"|"auto", # Optional: backend override (default: "auto" - use model config)
        }
    
    Response:
        {
            "optimal_settings": {...},            # Same format as /api/optimize-settings
            "benchmark_results": [...],           # Raw benchmark results for transparency
            "hardware_info": {...},               # Hardware info used for optimization
            "cached": bool,                       # Whether result came from cache
            "duration_sec": float,                # Total optimization time
            "optimization_target": "string",      # Target used for optimization
            "fallback_reason": "string"           # Present if fallback to heuristic was used
        }
    """
    from flask import request
    import time as time_module
    from webapp.optimizer import BenchmarkOptimizer
    import webapp.config as config
    
    # Check if benchmark optimization is enabled
    if not config.BENCHMARK_ENABLED:
        return jsonify({"error": "Benchmark optimization is disabled. Set BENCHMARK_ENABLED=true to enable."}), 403
    
    data = request.get_json(force=True) or {}
    
    # Validate model name - coerce to string and strip
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"error": "Missing model name"}), 400
    
    # Validate optimization target - coerce to string and lower
    target_raw = data.get("target", "balanced")
    try:
        target = str(target_raw).lower()
    except Exception:
        return jsonify({"error": "Target must be a string"}), 400
    
    if target not in ("throughput", "latency", "balanced"):
        return jsonify({"error": f"Invalid target '{target}'. Must be 'throughput', 'latency', or 'balanced'"}), 400
    
    # Validate max_duration_sec - reject bool (since bool is subclass of int)
    max_duration_sec = data.get("max_duration_sec", config.BENCHMARK_MAX_DURATION)
    if type(max_duration_sec) is not int or max_duration_sec < 0 or max_duration_sec > 3600:
        return jsonify({"error": "max_duration_sec must be an integer between 0 and 3600 (0 = no timeout)"}), 400
    
    # Validate platform - coerce to string and lower
    platform_raw = data.get("platform", "auto")
    try:
        platform = str(platform_raw).lower()
    except Exception:
        return jsonify({"error": "Platform must be a string"}), 400
    
    if platform not in ("windows", "linux", "auto"):
        return jsonify({"error": f"Invalid platform '{platform}'. Must be 'windows', 'linux', or 'auto'"}), 400
    
    # Validate backend - coerce to string and lower
    backend_raw = data.get("backend", "auto")
    try:
        backend = str(backend_raw).lower()
    except Exception:
        return jsonify({"error": "Backend must be a string"}), 400
    
    if backend not in ("vulkan", "sycl", "openvino", "cuda", "rocm", "directml", "auto"):
        return jsonify({"error": f"Invalid backend '{backend}'. Must be 'vulkan', 'sycl', 'openvino', 'cuda', 'rocm', 'directml', or 'auto'"}), 400
    
    # Check if we're testing a specific current config
    test_current_config = data.get("test_current_config", False)
    current_config = data.get("current_config", {}) if test_current_config else {}
    
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    # Get model path
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
    
    # Resolve model path
    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"error": f"Failed to resolve model path: {e}"}), 500
    
    try:
        start_time = time_module.time()
        
        # Get hardware info
        hardware_info = get_hardware_info()
        log.info(f"Starting benchmark optimization for model '{model_name}' (target: {target}, max_duration: {max_duration_sec}s, test_current_config: {test_current_config})")
        
        # Create optimizer with configured cache directory
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
        
        # Get n_cpu_moe from model config
        n_cpu_moe = model_info.get("n_cpu_moe", 0)
        
        # Generate cache key (used in both branches)
        cache_key = optimizer._generate_cache_key(str(model_path), hardware_info)
        
        if test_current_config and current_config:
            # Run single benchmark with current config
            result = optimizer.run_single_benchmark(
                str(model_path),
                current_config,
                max_duration_sec=max_duration_sec,
                platform=platform if platform != "auto" else None,
                backend=backend if backend != "auto" else None,
                n_cpu_moe=n_cpu_moe,
            )
            
            # Also load cached optimization results for comparison
            cache_key = optimizer._generate_cache_key(str(model_path), hardware_info)
            cached_result = optimizer._load_from_cache(cache_key, hardware_info)
            cached_benchmarks = []
            if cached_result and cached_result.get("benchmark_results"):
                # Only include successful cached benchmarks
                cached_benchmarks = [r for r in cached_result["benchmark_results"] if r.get("success", False)]
                log.info(f"Found {len(cached_benchmarks)} successful cached benchmarks for comparison")
            else:
                log.info(f"No cached benchmarks found (cached_result: {cached_result is not None}, has_benchmarks: {bool(cached_result and cached_result.get('benchmark_results'))})")
            
            # Combine current benchmark result with cached benchmarks for comparison
            # Deduplicate by config to avoid showing same benchmark twice
            combined_results = result.get("benchmark_results", []).copy()
            for cached_bm in cached_benchmarks:
                cached_config_str = str(sorted(cached_bm.get("config", {}).items()))
                is_duplicate = any(
                    str(sorted(r.get("config", {}).items())) == cached_config_str 
                    for r in combined_results
                )
                if not is_duplicate:
                    combined_results.append(cached_bm)
            
            duration_sec = time_module.time() - start_time
            
            # Convert optimal_settings from BenchmarkConfig format back to compute_optimal_settings format
            optimal_settings = result.get("optimal_settings", {}).copy()
            if "n_gpu_layers" in optimal_settings:
                optimal_settings["gpu_layers"] = optimal_settings.pop("n_gpu_layers")
            
            response = {
                "optimal_settings": optimal_settings,
                "benchmark_results": combined_results,
                "hardware_info": result.get("hardware_info", hardware_info),
                "cached": False,
                "duration_sec": round(duration_sec, 2),
                "optimization_target": target,
                "model": model_name,
                "test_current_config": True,
                "cached_benchmarks_count": len(cached_benchmarks),
                "cache_key": cache_key,
            }
            
            # Include fallback reason if present
            if "fallback_reason" in result:
                response["fallback_reason"] = result["fallback_reason"]
            
            log.info(f"Benchmark optimization completed for '{model_name}' in {duration_sec:.2f}s (cached: False, test_current_config: True, cached_benchmarks: {len(cached_benchmarks)})")
            
            return jsonify(response)
        else:
            # Always run optimizer.optimize() which handles incremental caching internally
            # It will load cached results, find missing configs, and only run those
            result = optimizer.optimize(
                str(model_path),
                max_duration_sec=max_duration_sec,
                optimization_target=target,
                platform=platform if platform != "auto" else None,
                backend=backend if backend != "auto" else None,
                n_cpu_moe=n_cpu_moe,
            )
        
        duration_sec = time_module.time() - start_time
        
        # Convert optimal_settings from BenchmarkConfig format back to compute_optimal_settings format
        # (replace n_gpu_layers with gpu_layers for compatibility)
        optimal_settings = result.get("optimal_settings", {}).copy()
        if "n_gpu_layers" in optimal_settings:
            optimal_settings["gpu_layers"] = optimal_settings.pop("n_gpu_layers")
        
        # Determine if this was a cache hit (no new benchmarks run)
        was_cached = not result.get("new_benchmarks_run", False)
        
        # Build response
        response = {
            "optimal_settings": optimal_settings,
            "benchmark_results": result.get("benchmark_results", []),
            "hardware_info": result.get("hardware_info", hardware_info),
            "cached": was_cached,
            "duration_sec": round(duration_sec, 2),
            "optimization_target": target,
            "model": model_name,
            "cache_key": result.get("cache_key", cache_key),
        }
        
        # Include fallback reason if present
        if "fallback_reason" in result:
            response["fallback_reason"] = result["fallback_reason"]
        
        log.info(f"Benchmark optimization completed for '{model_name}' in {duration_sec:.2f}s (cached: {was_cached}, test_current_config: {test_current_config})")
        
        return jsonify(response)
        
    except FileNotFoundError as e:
        log.exception(f"Model file not found for '{model_name}'")
        return jsonify({"error": str(e)}), 404
    except Exception as e:
        log.exception(f"Benchmark optimization failed for '{model_name}'")
        return jsonify({"error": f"Optimization failed: {str(e)}"}), 500


# Deep sweep endpoint
@system_bp.route("/api/benchmark-deep-sweep", methods=["POST"])
def api_benchmark_deep_sweep():
    """
    Run a focused deep sweep using llama-batched-bench native sweep capability.
    
    Designed for agentic coding use case (large context ~30k):
    - Tests ctx_size at max, max/2, max/4 of model's max context
    - Tests batch_size [8192, 16384, 32768] (filtered by available memory)
    - Tests threads [12, 16]
    - Tests cache_type [f16, q4_0, q8_0]
    - Uses native batched-bench sweep for npp, ntg, npl
    
    Request body:
        {
            "model": "string",
            "max_duration_sec": int,
            "target": "throughput"|"latency"|"balanced",
            "ctx_sizes": [int, ...],        // optional: specific context sizes to test
            "batch_sizes": [int, ...],      // optional: specific batch sizes to test
            "threads": [int, ...],          // optional: specific thread counts to test
            "cache_types": [string, ...],   // optional: specific cache types to test
            "quick_sweep": bool,            // optional: reduced parameter grid for faster feedback
            "pause_between_groups": bool,   // optional: pause between ctx_size groups
            "platform": "windows"|"linux"|"auto", // optional: platform override (default: "auto")
            "backend": "vulkan"|"sycl"|"openvino"|"cuda"|"rocm"|"directml"|"auto" // optional: backend override (default: "auto")
        }
    
    Response:
        {
            "model_path": "string",
            "model_max_context": int,
            "total_runs": int,
            "completed_runs": int,
            "failed_runs": int,
            "elapsed_sec": float,
            "optimization_target": "string",
            "best_config": {...},
            "best_score": float,
            "all_results": [...],
            "sweep_config": {...},          // configuration used for reproducibility
            "ctx_groups": [int, ...]        // context size groups tested
        }
    """
    from flask import request
    import time as time_module
    from webapp.optimizer import BenchmarkOptimizer
    import webapp.config as config
    
    if not config.BENCHMARK_ENABLED:
        return jsonify({"error": "Benchmark optimization is disabled. Set BENCHMARK_ENABLED=true to enable."}), 403
    
    data = request.get_json(force=True) or {}
    
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"error": "Missing model name"}), 400
    
    target_raw = data.get("target", "throughput")
    try:
        target = str(target_raw).lower()
    except Exception:
        return jsonify({"error": "Target must be a string"}), 400
    
    if target not in ("throughput", "latency", "balanced"):
        return jsonify({"error": f"Invalid target '{target}'. Must be 'throughput', 'latency', or 'balanced'"}), 400
    
    max_duration_sec = data.get("max_duration_sec", 0)
    if type(max_duration_sec) is not int or max_duration_sec < 0 or max_duration_sec > 7200:
        return jsonify({"error": "max_duration_sec must be an integer between 0 and 7200 (0 = no timeout)"}), 400
    
    # Validate platform - coerce to string and lower
    platform_raw = data.get("platform", "auto")
    try:
        platform = str(platform_raw).lower()
    except Exception:
        return jsonify({"error": "Platform must be a string"}), 400
    
    if platform not in ("windows", "linux", "auto"):
        return jsonify({"error": f"Invalid platform '{platform}'. Must be 'windows', 'linux', or 'auto'"}), 400
    
    # Validate backend - coerce to string and lower
    backend_raw = data.get("backend", "auto")
    try:
        backend = str(backend_raw).lower()
    except Exception:
        return jsonify({"error": "Backend must be a string"}), 400
    
    if backend not in ("vulkan", "sycl", "openvino", "cuda", "rocm", "directml", "auto"):
        return jsonify({"error": f"Invalid backend '{backend}'. Must be 'vulkan', 'sycl', 'openvino', 'cuda', 'rocm', 'directml', or 'auto'"}), 400
    
    # Optional parameter grid selections
    ctx_sizes = data.get("ctx_sizes")
    if ctx_sizes is not None:
        if not isinstance(ctx_sizes, list) or not all(isinstance(x, int) and x > 0 for x in ctx_sizes):
            return jsonify({"error": "ctx_sizes must be a list of positive integers"}), 400
    
    batch_sizes = data.get("batch_sizes")
    if batch_sizes is not None:
        if not isinstance(batch_sizes, list) or not all(isinstance(x, int) and x > 0 for x in batch_sizes):
            return jsonify({"error": "batch_sizes must be a list of positive integers"}), 400
    
    threads = data.get("threads")
    if threads is not None:
        if not isinstance(threads, list) or not all(isinstance(x, int) and x > 0 for x in threads):
            return jsonify({"error": "threads must be a list of positive integers"}), 400
    
    cache_types = data.get("cache_types")
    if cache_types is not None:
        if not isinstance(cache_types, list) or not all(isinstance(x, str) for x in cache_types):
            return jsonify({"error": "cache_types must be a list of strings"}), 400
        valid_cache_types = {"f16", "q4_0", "q8_0", "q4_1", "q5_0", "q5_1", "q6_0", "q6_1", "q2_k", "q3_k", "q4_k", "q5_k", "q6_k"}
        for ct in cache_types:
            if ct not in valid_cache_types:
                return jsonify({"error": f"Invalid cache_type '{ct}'. Valid: {', '.join(sorted(valid_cache_types))}"}), 400
    
    quick_sweep = data.get("quick_sweep", False)
    if not isinstance(quick_sweep, bool):
        return jsonify({"error": "quick_sweep must be a boolean"}), 400
    
    pause_between_groups = data.get("pause_between_groups", False)
    if not isinstance(pause_between_groups, bool):
        return jsonify({"error": "pause_between_groups must be a boolean"}), 400
    
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
    
    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"error": f"Failed to resolve model path: {e}"}), 500
    
    try:
        start_time = time_module.time()
        
        log.info(f"Starting deep sweep for model '{model_name}' (target: {target}, max_duration: {max_duration_sec}s, quick_sweep: {quick_sweep})")
        
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
        
        # Get n_cpu_moe and ctx_size from model config
        n_cpu_moe = model_info.get("n_cpu_moe", 0)
        model_ctx_size = model_info.get("ctx_size", 0)
        log.info(f"API: model_info n_cpu_moe={n_cpu_moe}, ctx_size={model_ctx_size}, model_info keys={list(model_info.keys())}")
        log.info(f"API: Full model_info: {model_info}")
        
        result = optimizer.deep_sweep(
            str(model_path),
            max_duration_sec=max_duration_sec,
            optimization_target=target,
            selected_ctx_sizes=ctx_sizes,
            selected_batch_sizes=batch_sizes,
            selected_threads=threads,
            selected_cache_types=cache_types,
            quick_sweep=quick_sweep,
            pause_between_groups=pause_between_groups,
            platform=platform if platform != "auto" else None,
            backend=backend if backend != "auto" else None,
            n_cpu_moe=n_cpu_moe,
            model_ctx_size=model_ctx_size if model_ctx_size > 0 else None,
        )
        
        duration_sec = time_module.time() - start_time
        
        response = {
            **result,
            "model": model_name,
            "duration_sec": round(duration_sec, 2),
        }
        
        log.info(f"Deep sweep completed for '{model_name}' in {duration_sec:.2f}s: "
                f"{result['completed_runs']}/{result['total_runs']} successful, "
                f"best: {result['best_config']}")
        
        return jsonify(response)
        
    except FileNotFoundError as e:
        log.exception(f"Model file not found for '{model_name}'")
        return jsonify({"error": str(e)}), 404
    except Exception as e:
        log.exception(f"Deep sweep failed for '{model_name}'")
        return jsonify({"error": f"Deep sweep failed: {str(e)}"}), 500


@system_bp.route("/api/benchmark-history", methods=["POST"])
def api_benchmark_history():
    """
    Get historical benchmark results for a model without running new benchmarks.
    
    Request body:
        {
            "model": "string"  # Required: model name from registry
        }
    
    Response:
        {
            "optimal_settings": {...},      # Best settings from cache
            "benchmark_results": [...],     # All historical benchmark results
            "hardware_info": {...},         # Hardware info used
            "cached": true,                 # Always true for history endpoint
            "duration_sec": 0,              # No new benchmark run
            "optimization_target": "string", # Target from cached result
            "model": "string",
        }
    """
    from flask import request
    from webapp.optimizer import BenchmarkOptimizer
    import webapp.config as config
    
    data = request.get_json(force=True) or {}
    
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"error": "Missing model name"}), 400
    
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
    
    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"error": f"Failed to resolve model path: {e}"}), 500
    
    try:
        from webapp.optimizer import BenchmarkOptimizer
        hardware_info = get_hardware_info()
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
        
        # Get full history across all optimization targets
        history_data = optimizer.get_benchmark_history(str(model_path), hardware_info, optimization_target="all")
        
        if history_data is None or "history" not in history_data:
            return jsonify({
                "error": "No benchmark history found for this model on current hardware",
                "model": model_name,
            }), 404
        
        # Get the latest run for backward compatibility
        history = history_data["history"]
        latest_run = history[-1] if history else {}
        
        # Convert optimal_settings format
        optimal_settings = latest_run.get("optimal_settings", {}).copy()
        if "n_gpu_layers" in optimal_settings:
            optimal_settings["gpu_layers"] = optimal_settings.pop("n_gpu_layers")
        
        response = {
            "history": history,
            "optimal_settings": optimal_settings,
            "benchmark_results": latest_run.get("benchmark_results", []),
            "hardware_info": latest_run.get("hardware_info", hardware_info),
            "cached": True,
            "duration_sec": 0,
            "optimization_target": latest_run.get("optimization_target", "balanced"),
            "model": model_name,
            "history_count": len(history),
        }
        
        # Include fallback reason if present
        if "fallback_reason" in latest_run:
            response["fallback_reason"] = latest_run["fallback_reason"]
        
        log.info(f"Benchmark history retrieved for '{model_name}' ({len(history)} historical runs)")
        
        return jsonify(response)
        
    except FileNotFoundError as e:
        log.exception(f"Model file not found for '{model_name}'")
        return jsonify({"error": str(e)}), 404
    except Exception as e:
        log.exception(f"Benchmark history retrieval failed for '{model_name}'")
        return jsonify({"error": f"History retrieval failed: {str(e)}"}), 500


@system_bp.route("/api/benchmark-history/pin", methods=["POST"])
def api_benchmark_history_pin():
    """
    Pin or unpin a benchmark run in history.
    
    Request body:
        {
            "model": "string",
            "optimization_target": "balanced"|"throughput"|"latency"|"all",
            "run_index": int,
            "pinned": boolean
        }
    """
    from flask import request
    
    data = request.get_json(force=True) or {}
    
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"error": "Missing model name"}), 400
    
    target_raw = data.get("optimization_target", "balanced")
    try:
        optimization_target = str(target_raw).lower()
    except Exception:
        return jsonify({"error": "Optimization target must be a string"}), 400
    
    if optimization_target not in ("balanced", "throughput", "latency", "all"):
        return jsonify({"error": "Invalid optimization_target"}), 400
    
    run_index = data.get("run_index")
    if not isinstance(run_index, int) or run_index < 0:
        return jsonify({"error": "run_index must be a non-negative integer"}), 400
    
    pinned = data.get("pinned", True)
    if not isinstance(pinned, bool):
        return jsonify({"error": "pinned must be a boolean"}), 400
    
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
    
    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"error": f"Failed to resolve model path: {e}"}), 500
    
    try:
        from webapp.optimizer import BenchmarkOptimizer
        hardware_info = get_hardware_info()
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
        
        success = optimizer.pin_benchmark_run(str(model_path), hardware_info, optimization_target, run_index, pinned)
        
        if not success:
            return jsonify({"error": "Failed to pin/unpin run (not found or invalid index)"}), 404
        
        return jsonify({"success": True, "pinned": pinned})
        
    except Exception as e:
        log.exception(f"Failed to pin benchmark run for '{model_name}'")
        return jsonify({"error": f"Pin operation failed: {str(e)}"}), 500


@system_bp.route("/api/benchmark-history/delete", methods=["POST"])
def api_benchmark_history_delete():
    """
    Delete a benchmark run from history.

    Request body:
        {
            "model": "string",
            "optimization_target": "balanced"|"throughput"|"latency",
            "run_index": int
        }
    """
    from flask import request

    data = request.get_json(force=True) or {}

    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400

    if not model_name:
        return jsonify({"error": "Missing model name"}), 400

    target_raw = data.get("optimization_target", "all")
    try:
        optimization_target = str(target_raw).lower()
    except Exception:
        return jsonify({"error": "Optimization target must be a string"}), 400

    if optimization_target not in ("balanced", "throughput", "latency", "all"):
        return jsonify({"error": "Invalid optimization_target"}), 400

    run_index = data.get("run_index")
    if not isinstance(run_index, int) or run_index < 0:
        return jsonify({"error": "run_index must be a non-negative integer"}), 400

    models = get_models()
    model_info = models.get(model_name)

    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404

    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400

    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"error": f"Failed to resolve model path: {e}"}), 500

    try:
        from webapp.optimizer import BenchmarkOptimizer
        hardware_info = get_hardware_info()
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)

        success = optimizer.delete_benchmark_run(str(model_path), hardware_info, optimization_target, run_index)

        if success:
            log.info(f"Deleted benchmark run {run_index} for '{model_name}'")
            return jsonify({"success": True, "run_index": run_index})
        else:
            return jsonify({"error": "Failed to delete run (may be pinned or not found)"}), 400

    except Exception as e:
        log.exception(f"Failed to delete benchmark run for '{model_name}'")
        return jsonify({"error": f"Delete operation failed: {str(e)}"}), 500


@system_bp.route("/api/benchmark-history/compare", methods=["POST"])
def api_benchmark_history_compare():
    """
    Compare two benchmark runs.
    
    Request body:
        {
            "model": "string",
            "optimization_target": "balanced"|"throughput"|"latency",
            "current_index": int (optional, default: -1 for latest),
            "baseline_index": int (optional, default: previous run)
        }
    """
    from flask import request
    
    data = request.get_json(force=True) or {}
    
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"error": "Missing model name"}), 400
    
    target_raw = data.get("optimization_target", "balanced")
    try:
        optimization_target = str(target_raw).lower()
    except Exception:
        return jsonify({"error": "Optimization target must be a string"}), 400
    
    if optimization_target not in ("balanced", "throughput", "latency"):
        return jsonify({"error": "Invalid optimization_target"}), 400
    
    current_index = data.get("current_index", -1)
    if not isinstance(current_index, int):
        return jsonify({"error": "current_index must be an integer"}), 400
    
    baseline_index = data.get("baseline_index")
    if baseline_index is not None and not isinstance(baseline_index, int):
        return jsonify({"error": "baseline_index must be an integer"}), 400
    
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
    
    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"error": f"Failed to resolve model path: {e}"}), 500
    
    try:
        from webapp.optimizer import BenchmarkOptimizer
        hardware_info = get_hardware_info()
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
        
        comparison = optimizer.compare_benchmark_runs(
            str(model_path), hardware_info, optimization_target,
            current_index=current_index, baseline_index=baseline_index
        )
        
        if comparison is None:
            return jsonify({
                "error": "Not enough historical runs to compare",
                "model": model_name,
            }), 404
        
        return jsonify(comparison)
        
    except Exception as e:
        log.exception(f"Failed to compare benchmark runs for '{model_name}'")
        return jsonify({"error": f"Comparison failed: {str(e)}"}), 500


@system_bp.route("/api/benchmark-history/trend", methods=["POST"])
def api_benchmark_history_trend():
    """
    Get trend data for charting (last N runs).
    
    Request body:
        {
            "model": "string",
            "optimization_target": "balanced"|"throughput"|"latency",
            "metric": "throughput"|"latency" (optional, default: "throughput"),
            "max_runs": int (optional, default: 10)
        }
    """
    from flask import request
    
    data = request.get_json(force=True) or {}
    
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"error": "Missing model name"}), 400
    
    target_raw = data.get("optimization_target", "balanced")
    try:
        optimization_target = str(target_raw).lower()
    except Exception:
        return jsonify({"error": "Optimization target must be a string"}), 400
    
    if optimization_target not in ("balanced", "throughput", "latency"):
        return jsonify({"error": "Invalid optimization_target"}), 400
    
    metric = data.get("metric", "throughput")
    if metric not in ("throughput", "latency"):
        return jsonify({"error": "Invalid metric"}), 400
    
    max_runs = data.get("max_runs", 10)
    if not isinstance(max_runs, int) or max_runs < 1 or max_runs > 100:
        return jsonify({"error": "max_runs must be an integer between 1 and 100"}), 400
    
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
    
    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"error": f"Failed to resolve model path: {e}"}), 500
    
    try:
        hardware_info = get_hardware_info()
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
        
        trend_data = optimizer.get_trend_data(
            str(model_path), hardware_info, optimization_target,
            metric=metric, max_runs=max_runs
        )
        
        return jsonify({
            "model": model_name,
            "optimization_target": optimization_target,
            "metric": metric,
            "trend": trend_data,
        })
        
    except Exception as e:
        log.exception(f"Failed to get trend data for '{model_name}'")
        return jsonify({"error": f"Trend data failed: {str(e)}"}), 500


@system_bp.route("/api/benchmark-history/export", methods=["POST"])
def api_benchmark_history_export():
    """
    Export benchmark history as CSV.
    
    Request body:
        {
            "model": "string",
            "optimization_target": "balanced"|"throughput"|"latency" (optional, default: "balanced")
        }
    
    Response: CSV file download
    """
    from flask import request, Response
    
    data = request.get_json(force=True) or {}
    
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"error": "Missing model name"}), 400
    
    target_raw = data.get("optimization_target", "balanced")
    try:
        optimization_target = str(target_raw).lower()
    except Exception:
        return jsonify({"error": "Optimization target must be a string"}), 400
    
    if optimization_target not in ("balanced", "throughput", "latency"):
        return jsonify({"error": "Invalid optimization_target"}), 400
    
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
    
    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"error": f"Failed to resolve model path: {e}"}), 500
    
    try:
        hardware_info = get_hardware_info()
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
        
        history_data = optimizer.get_benchmark_history(str(model_path), hardware_info, optimization_target)
        
        if history_data is None or "history" not in history_data:
            return jsonify({"error": "No benchmark history found"}), 404
        
        history = history_data["history"]
        
        # Build CSV
        import io
        output = io.StringIO()
        
        # Headers
        headers = [
            "Run Index", "Timestamp", "Date/Time", "Pinned",
            "Optimization Target", "Best Throughput (tok/s)", "Best Latency (ms)",
            "Total Configs", "Successful Configs", "Failed Configs",
            "llama.cpp Version", "GPU Driver Version",
            "CPU Count (Logical)", "Memory Total (GB)", "GPU VRAM Total (GB)",
            "Has NVIDIA", "Has AMD", "Has Intel",
            "Config (Key=Value)"
        ]
        output.write(",".join(headers) + "\n")
        
        for run_idx, run in enumerate(history):
            timestamp = run.get("timestamp", 0)
            from datetime import datetime
            dt = datetime.fromtimestamp(timestamp).strftime("%Y-%m-%d %H:%M:%S")
            
            results = run.get("benchmark_results", [])
            successful = [r for r in results if r.get("success", False) and r.get("tg_avg")]
            
            best_throughput = max(r["tg_avg"] for r in successful) if successful else "N/A"
            best_latency = min(1000 / r["tg_avg"] for r in successful if r["tg_avg"] > 0) if successful else "N/A"
            
            hw = run.get("hardware_info", {})
            
            # Get optimal config
            optimal = run.get("optimal_settings", {})
            config_str = "; ".join(f"{k}={v}" for k, v in optimal.items())
            
            row = [
                str(run_idx),
                str(timestamp),
                dt,
                "Yes" if run.get("pinned", False) else "No",
                run.get("optimization_target", "balanced"),
                str(best_throughput) if best_throughput != "N/A" else "N/A",
                str(round(best_latency, 1)) if best_latency != "N/A" else "N/A",
                str(len(results)),
                str(len(successful)),
                str(len(results) - len(successful)),
                run.get("llama_cpp_version", "N/A"),
                run.get("gpu_driver_version", "N/A"),
                str(hw.get("cpu_count_logical", "N/A")),
                str(hw.get("memory_total_gb", "N/A")),
                str(hw.get("total_gpu_vram_gb", "N/A")),
                "Yes" if hw.get("has_nvidia_gpu") else "No",
                "Yes" if hw.get("has_amd_gpu") else "No",
                "Yes" if hw.get("has_intel_gpu") else "No",
                config_str,
            ]
            
            # Escape values
            row = [f'"{v}"' if "," in str(v) or '"' in str(v) else str(v) for v in row]
            output.write(",".join(row) + "\n")
        
        csv_content = output.getvalue()
        output.close()
        
        filename = f"{model_name}_benchmark_history_{optimization_target}_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv"
        filename = filename.replace("/", "_").replace("\\", "_")
        
        return Response(
            csv_content,
            mimetype="text/csv",
            headers={"Content-Disposition": f"attachment; filename={filename}"}
        )
        
    except Exception as e:
        log.exception(f"Failed to export benchmark history for '{model_name}'")
        return jsonify({"error": f"Export failed: {str(e)}"}), 500


@system_bp.route("/api/logs")
def api_logs():
    if not LOG_FILE.exists():
        return jsonify([])
    lines = LOG_FILE.read_text("utf-8", errors="replace").strip().splitlines()
    return jsonify(lines[-100:])



@system_bp.route("/api/logs/stream")
def api_logs_stream():
    """Server-Sent Events endpoint for real-time log streaming."""
    from flask import Response
    import queue
    client_queue = register_sse_client()
    
    def generate():
        try:
            # Send recent logs first
            recent = get_recent_logs(100)
            for entry in recent:
                import json
                yield f"data: {json.dumps(entry)}\n\n"
            
            # Then stream new entries
            while True:
                try:
                    data = client_queue.get(timeout=30)
                    yield data
                except queue.Empty:
                    # Send keepalive comment
                    yield ": keepalive\n\n"
                except GeneratorExit:
                    break
        finally:
            unregister_sse_client(client_queue)
    
    return Response(generate(), mimetype="text/event-stream", headers={
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    })

@system_bp.route("/api/shutdown", methods=["POST"])
def api_shutdown():
    log.info("Shutdown requested via API")
    
    # First, stop all running models gracefully
    try:
        registry = get_model_registry()
        results = _stop_all_models(registry)
        log.info(f"Shutdown: stopped models: {results}")
    except Exception as e:
        log.exception("Error stopping models during shutdown")
    
    # Force kill any remaining llama-server processes
    try:
        killed = _kill_all_llama_processes()
        if killed:
            log.info(f"Shutdown: force killed {killed} remaining llama-server processes")
    except Exception as e:
        log.exception("Error force killing llama-server processes")
    
    def shutdown():
        time.sleep(0.5)
        os._exit(0)
    threading.Thread(target=shutdown, daemon=True).start()
    return jsonify({"status": "shutdown", "models_stopped": results if 'results' in locals() else {}})


# Cancel optimization endpoint
@system_bp.route("/api/benchmark-cancel", methods=["POST"])
def api_benchmark_cancel():
    """
    Cancel a currently running benchmark optimization.
    
    Request body:
        {
            "model": "string"  # Required: model name to cancel
        }
    
    Response:
        {
            "success": bool,
            "message": "string",
            "partial_results": {...},  # Optional: partial benchmark results if available
            "completed_configs": int,  # Number of configs completed
            "total_configs": int,      # Total configs planned
            "cancelled": bool          # Whether cancellation was successful
        }
    """
    from flask import request
    from webapp.optimizer import BenchmarkOptimizer, _get_running_optimizer, _get_benchmark_progress
    import webapp.config as config
    
    data = request.get_json(force=True) or {}
    
    # Validate model name
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"success": False, "message": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"success": False, "message": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"success": False, "message": "Missing model name"}), 400
    
    # Check if benchmark optimization is enabled
    if not config.BENCHMARK_ENABLED:
        return jsonify({"success": False, "message": "Benchmark optimization is disabled"}), 403
    
    # Get models to find model path
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"success": False, "message": f"Unknown model '{model_name}'"}), 404
    
    # Get model path
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"success": False, "message": f"Model '{model_name}' has no associated file path"}), 400
    
    # Resolve model path
    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"success": False, "message": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"success": False, "message": f"Failed to resolve model path: {e}"}), 500
    
    normalized_path = str(model_path)
    
    # Look up the running optimizer for this model
    try:
        optimizer = _get_running_optimizer(normalized_path)
        if optimizer is None:
            log.warning(f"No running benchmark found for model '{model_name}' at path '{normalized_path}'")
            # Check if there's progress info that might have partial results
            progress = _get_benchmark_progress(normalized_path)
            if progress:
                completed = progress.get("current_config_index", 0)
                total = progress.get("total_configs", 0)
                return jsonify({
                    "success": True,
                    "message": f"No active benchmark runner, but found progress for '{model_name}' ({completed}/{total} configs)",
                    "completed_configs": completed,
                    "total_configs": total,
                    "cancelled": False,
                    "already_stopped": True
                })
            # Benchmark already completed and cleaned up - return success with informative message
            log.info(f"Benchmark for '{model_name}' already completed and cleaned up")
            return jsonify({
                "success": True,
                "message": f"Benchmark for '{model_name}' has already completed",
                "completed_configs": 0,
                "total_configs": 0,
                "cancelled": False,
                "already_completed": True
            })
        
        # Get progress info before cancelling
        progress = _get_benchmark_progress(normalized_path)
        completed_before = progress.get("current_config_index", 0) if progress else 0
        total_configs = progress.get("total_configs", 0) if progress else 0
        
        # Call the cancel method which will terminate the running process
        optimizer.cancel()
        
        log.info(f"Cancelled benchmark optimization for model '{model_name}'")
        
        # Try to load partial results from cache
        partial_results = None
        try:
            hardware_info = get_hardware_info()
            cache_key = optimizer._generate_cache_key(normalized_path, hardware_info, "balanced")
            cached = optimizer._load_from_cache(cache_key, hardware_info)
            if cached and cached.get("cancelled"):
                partial_results = {
                    "benchmark_results": cached.get("benchmark_results", []),
                    "optimal_settings": cached.get("optimal_settings", {}),
                    "completed_configs": cached.get("completed_configs", 0),
                    "total_configs": cached.get("total_configs", 0),
                    "optimization_target": cached.get("optimization_target", "balanced"),
                }
        except Exception as e:
            log.debug(f"Could not load partial results from cache: {e}")
        
        # Use progress info if cache doesn't have it
        completed_configs = partial_results.get("completed_configs", completed_before) if partial_results else completed_before
        total_configs = partial_results.get("total_configs", total_configs) if partial_results else total_configs
        
        response = {
            "success": True,
            "message": f"Cancelled benchmark for '{model_name}'",
            "completed_configs": completed_configs,
            "total_configs": total_configs,
            "cancelled": True,
        }
        
        if partial_results:
            response["partial_results"] = partial_results
        
        return jsonify(response)
    except Exception as e:
        log.exception(f"Failed to cancel benchmark for '{model_name}'")
        return jsonify({"success": False, "message": f"Failed to cancel: {str(e)}"}), 500


# Progress tracking endpoint
@system_bp.route("/api/benchmark-progress/<model_name>", methods=["GET"])
def api_benchmark_progress(model_name):
    """
    Get real-time benchmark progress for a model (polling endpoint).
    
    Path parameter:
        model_name: Name of the model being benchmarked
    
    Response:
        {
            "phase": "initializing|warmup|benchmarking|batched_bench|deep_sweep|complete|cancelled|idle",
            "current_config_index": int,
            "total_configs": int,
            "current_config": {...},
            "current_result": {...},
            "best_result": {...},
            "start_time": float,
            "elapsed_sec": float,
            "progress_pct": float,
            "eta_sec": float,
        }
    """
    from webapp.optimizer import _get_benchmark_progress
    from webapp.config import resolve_model_path
    
    try:
        # Validate model name
        model_name = str(model_name).strip()
        if not model_name:
            return jsonify({"error": "Missing model name"}), 400
        
        # Get models to find model path
        models = get_models()
        log.info(f"Deep sweep: requested model='{model_name}', available models={list(models.keys())}")
        model_info = models.get(model_name)
        
        if not model_info:
            return jsonify({"error": f"Unknown model '{model_name}'"}), 404
        
        # Get model path
        model_path_str = model_info.get("model_path", "")
        if not model_path_str:
            return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
        
        # Resolve model path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
        
        # Get progress from global registry
        progress = _get_benchmark_progress(str(model_path))
        
        if progress is None:
            return jsonify({
                "phase": "idle",
                "current_config_index": 0,
                "total_configs": 0,
                "current_config": {},
                "current_result": None,
                "best_result": None,
                "start_time": 0,
                "elapsed_sec": 0,
                "progress_pct": 0,
                "eta_sec": 0,
            })
        
        # Calculate progress percentage
        total = progress.get("total_configs", 0)
        current = progress.get("current_config_index", 0)
        progress_pct = (current / total * 100) if total > 0 else 0
        
        # Calculate ETA based on current rate
        elapsed = progress.get("elapsed_sec", 0)
        if current > 0 and elapsed > 0 and total > current:
            rate = current / elapsed  # configs per second
            remaining = total - current
            eta_sec = remaining / rate if rate > 0 else 0
        else:
            eta_sec = 0
        
        return jsonify({
            **progress,
            "progress_pct": round(progress_pct, 1),
            "eta_sec": round(eta_sec, 1),
        })
        
    except Exception as e:
        log.exception(f"Failed to get benchmark progress for '{model_name}'")
        return jsonify({"error": f"Failed to get progress: {str(e)}"}), 500


@system_bp.route("/api/benchmark-progress-stream/<model_name>", methods=["GET"])
def api_benchmark_progress_stream(model_name):
    """
    Server-Sent Events endpoint for real-time benchmark progress streaming.
    
    Path parameter:
        model_name: Name of the model being benchmarked
    
    Event stream format:
        data: {"phase": "...", "current_config_index": 0, "total_configs": 5, ...}
        data: {"phase": "...", "current_config_index": 1, "total_configs": 5, ...}
        ...
        data: {"phase": "complete", ...}
    
    The stream automatically closes when benchmark completes or is cancelled.
    """
    from flask import Response, stream_with_context
    from webapp.optimizer import _get_benchmark_progress
    from webapp.config import resolve_model_path
    import json
    import time
    
    # Validate model name
    try:
        model_name = str(model_name).strip()
        if not model_name:
            return jsonify({"error": "Missing model name"}), 400
    except Exception:
        return jsonify({"error": "Invalid model name"}), 400
    
    # Get models to find model path
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    # Get model path
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
    
    # Resolve model path
    try:
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
    except Exception as e:
        log.exception(f"Failed to resolve model path for '{model_name}'")
        return jsonify({"error": f"Failed to resolve model path: {e}"}), 500
    
    normalized_path = str(model_path)
    
    def generate():
        last_progress = None
        last_phase = None
        consecutive_empty = 0
        max_consecutive_empty = 10  # Give up after 10 seconds of no progress (idle)
        
        while True:
            try:
                progress = _get_benchmark_progress(normalized_path)
                
                if progress is None:
                    # No active benchmark - send idle and close if we've been idle for a while
                    if last_phase in ("complete", "cancelled", "idle"):
                        # Already completed or was idle - send final idle and close
                        data = {
                            "phase": "idle",
                            "current_config_index": 0,
                            "total_configs": 0,
                            "current_config": {},
                            "current_result": None,
                            "best_result": None,
                            "start_time": 0,
                            "elapsed_sec": 0,
                            "progress_pct": 0,
                            "eta_sec": 0,
                        }
                        yield f"data: {json.dumps(data)}\n\n"
                        break
                    
                    consecutive_empty += 1
                    if consecutive_empty >= max_consecutive_empty:
                        # No benchmark running for a while - send idle and close
                        data = {
                            "phase": "idle",
                            "current_config_index": 0,
                            "total_configs": 0,
                            "current_config": {},
                            "current_result": None,
                            "best_result": None,
                            "start_time": 0,
                            "elapsed_sec": 0,
                            "progress_pct": 0,
                            "eta_sec": 0,
                        }
                        yield f"data: {json.dumps(data)}\n\n"
                        break
                    
                    # Send keepalive comment to keep connection alive
                    yield ": keepalive\n\n"
                    time.sleep(1)
                    continue
                
                consecutive_empty = 0  # Reset counter when we have progress
                
                # Calculate progress percentage
                total = progress.get("total_configs", 0)
                current = progress.get("current_config_index", 0)
                progress_pct = (current / total * 100) if total > 0 else 0
                
                # Calculate ETA based on current rate
                elapsed = progress.get("elapsed_sec", 0)
                if current > 0 and elapsed > 0 and total > current:
                    rate = current / elapsed  # configs per second
                    remaining = total - current
                    eta_sec = remaining / rate if rate > 0 else 0
                else:
                    eta_sec = 0
                
                # Build progress data
                data = {
                    **progress,
                    "progress_pct": round(progress_pct, 1),
                    "eta_sec": round(eta_sec, 1),
                }
                
                # Only send if data changed (avoid duplicate events)
                current_phase = progress.get("phase", "")
                if data != last_progress or current_phase != last_phase:
                    yield f"data: {json.dumps(data)}\n\n"
                    last_progress = data.copy()
                    last_phase = current_phase
                    
                    # Close stream when benchmark completes or is cancelled
                    if current_phase in ("complete", "cancelled"):
                        break
                
                time.sleep(0.5)  # Poll every 500ms for updates
                
            except GeneratorExit:
                # Client disconnected
                break
            except Exception as e:
                log.warning(f"Error in benchmark progress stream: {e}")
                # Send error and close
                yield f"data: {json.dumps({'error': str(e), 'phase': 'error'})}\n\n"
                break
    
    return Response(
        stream_with_context(generate()),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",  # Disable nginx buffering
        }
    )


# ==============================================================================
# Scheduled Benchmark API Endpoints
# ==============================================================================

@system_bp.route("/api/benchmark-schedule", methods=["POST"])
def api_benchmark_schedule_create():
    """
    Create a new scheduled benchmark.
    
    Request body:
        {
            "model": "string",                    # Required: model name from registry
            "schedule_type": "once"|"daily"|"weekly"|"monthly",  # Required
            "run_at": "string",                   # Required: ISO datetime for "once", HH:MM or cron for recurring
            "benchmark_config": {...},            # Optional: benchmark configuration overrides
            "run_when_idle": bool,                # Optional: only run when model is not serving requests (default: false)
            "max_duration_sec": int,              # Optional: max benchmark time (default: SCHEDULED_BENCHMARK_MAX_DURATION)
            "optimization_target": "string",      # Optional: "throughput"|"latency"|"balanced" (default: "balanced")
            "enabled": bool                       # Optional: whether schedule is active (default: true)
        }
    
    Response:
        {
            "schedule_id": "string",
            "next_run": "ISO datetime string",
            "status": "scheduled"|"disabled"
        }
    """
    from flask import request
    
    if not SCHEDULED_BENCHMARK_ENABLED:
        return jsonify({"error": "Scheduled benchmarks are disabled. Set SCHEDULED_BENCHMARK_ENABLED=true to enable."}), 403
    
    data = request.get_json(force=True) or {}
    
    # Validate model name
    model_name_raw = data.get("model")
    if model_name_raw is None:
        return jsonify({"error": "Missing model name"}), 400
    try:
        model_name = str(model_name_raw).strip()
    except Exception:
        return jsonify({"error": "Model name must be a string"}), 400
    
    if not model_name:
        return jsonify({"error": "Missing model name"}), 400
    
    # Check if model exists
    models = get_models()
    model_info = models.get(model_name)
    if not model_info:
        return jsonify({"error": f"Unknown model '{model_name}'"}), 404
    
    # Validate schedule_type
    schedule_type_raw = data.get("schedule_type")
    if schedule_type_raw is None:
        return jsonify({"error": "Missing schedule_type"}), 400
    try:
        schedule_type = str(schedule_type_raw).strip().lower()
    except Exception:
        return jsonify({"error": "schedule_type must be a string"}), 400
    
    if schedule_type not in ("once", "daily", "weekly", "monthly"):
        return jsonify({"error": f"Invalid schedule_type '{schedule_type}'. Must be 'once', 'daily', 'weekly', or 'monthly'"}), 400
    
    # Validate run_at
    run_at_raw = data.get("run_at")
    if run_at_raw is None:
        return jsonify({"error": "Missing run_at"}), 400
    try:
        run_at = str(run_at_raw).strip()
    except Exception:
        return jsonify({"error": "run_at must be a string"}), 400
    
    is_valid, error_msg = validate_schedule_time(run_at, schedule_type)
    if not is_valid:
        return jsonify({"error": error_msg}), 400
    
    # Validate benchmark_config if provided
    benchmark_config = data.get("benchmark_config", {})
    if benchmark_config is not None and not isinstance(benchmark_config, dict):
        return jsonify({"error": "benchmark_config must be an object"}), 400
    
    # Validate run_when_idle
    run_when_idle = data.get("run_when_idle", False)
    if not isinstance(run_when_idle, bool):
        return jsonify({"error": "run_when_idle must be a boolean"}), 400
    
    # Validate max_duration_sec
    max_duration_sec = data.get("max_duration_sec", config.SCHEDULED_BENCHMARK_MAX_DURATION)
    if type(max_duration_sec) is not int or max_duration_sec < 0 or max_duration_sec > 7200:
        return jsonify({"error": "max_duration_sec must be an integer between 0 and 7200 (0 = no timeout)"}), 400
    
    # Validate optimization_target
    target_raw = data.get("optimization_target", "balanced")
    try:
        optimization_target = str(target_raw).lower()
    except Exception:
        return jsonify({"error": "optimization_target must be a string"}), 400
    
    if optimization_target not in ("throughput", "latency", "balanced"):
        return jsonify({"error": f"Invalid optimization_target '{optimization_target}'. Must be 'throughput', 'latency', or 'balanced'"}), 400
    
    # Validate enabled
    enabled = data.get("enabled", True)
    if not isinstance(enabled, bool):
        return jsonify({"error": "enabled must be a boolean"}), 400
    
    # Generate schedule ID
    schedule_id = str(uuid.uuid4())
    
    # Calculate next run time
    next_run = _calculate_next_run(schedule_type, run_at)
    
    # Create schedule entry
    schedule = {
        "schedule_id": schedule_id,
        "model": model_name,
        "schedule_type": schedule_type,
        "run_at": run_at,
        "benchmark_config": benchmark_config,
        "run_when_idle": run_when_idle,
        "max_duration_sec": max_duration_sec,
        "optimization_target": optimization_target,
        "enabled": enabled,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "last_run": None,
        "next_run": next_run.isoformat() if next_run else None,
        "status": "scheduled" if enabled else "disabled",
        "run_count": 0,
        "last_result": None,
    }
    
    # Save to storage
    schedules = load_scheduled_benchmarks()
    schedules[schedule_id] = schedule
    save_scheduled_benchmarks(schedules)
    
    log.info(f"Created scheduled benchmark {schedule_id} for model '{model_name}' ({schedule_type} at {run_at})")
    
    return jsonify({
        "schedule_id": schedule_id,
        "next_run": next_run.isoformat() if next_run else None,
        "status": schedule["status"],
    })


@system_bp.route("/api/benchmark-schedules", methods=["GET"])
def api_benchmark_schedules_list():
    """
    List all scheduled benchmarks with optional filters.
    
    Query parameters:
        model: string (optional) - filter by model name
        schedule_type: string (optional) - filter by schedule type
        enabled: boolean (optional) - filter by enabled status
        status: string (optional) - filter by status (scheduled, disabled, running, completed, failed)
    
    Response:
        {
            "schedules": [
                {
                    "schedule_id": "string",
                    "model": "string",
                    "schedule_type": "string",
                    "run_at": "string",
                    "enabled": boolean,
                    "status": "string",
                    "next_run": "string",
                    "last_run": "string|null",
                    "run_count": int,
                    "created_at": "string",
                },
                ...
            ]
        }
    """
    from flask import request
    
    schedules = load_scheduled_benchmarks()
    
    # Apply filters
    model_filter = request.args.get("model")
    schedule_type_filter = request.args.get("schedule_type")
    enabled_filter = request.args.get("enabled")
    status_filter = request.args.get("status")
    
    filtered = []
    for schedule in schedules.values():
        if model_filter and schedule.get("model") != model_filter:
            continue
        if schedule_type_filter and schedule.get("schedule_type") != schedule_type_filter:
            continue
        if enabled_filter is not None:
            enabled_val = enabled_filter.lower() == "true"
            if schedule.get("enabled") != enabled_val:
                continue
        if status_filter and schedule.get("status") != status_filter:
            continue
        
        # Return summary fields
        filtered.append({
            "schedule_id": schedule.get("schedule_id"),
            "model": schedule.get("model"),
            "schedule_type": schedule.get("schedule_type"),
            "run_at": schedule.get("run_at"),
            "enabled": schedule.get("enabled"),
            "status": schedule.get("status"),
            "next_run": schedule.get("next_run"),
            "last_run": schedule.get("last_run"),
            "run_count": schedule.get("run_count", 0),
            "created_at": schedule.get("created_at"),
        })
    
    # Sort by next_run (soonest first), then by created_at
    def sort_key(s):
        next_run = s.get("next_run")
        if next_run:
            try:
                return (0, datetime.fromisoformat(next_run.replace('Z', '+00:00')))
            except Exception:
                pass
        return (1, s.get("created_at", ""))
    
    filtered.sort(key=sort_key)
    
    return jsonify({"schedules": filtered})


@system_bp.route("/api/benchmark-schedules/<schedule_id>", methods=["GET"])
def api_benchmark_schedule_get(schedule_id):
    """
    Get a single scheduled benchmark by ID.
    
    Response:
        {
            "schedule_id": "string",
            "model": "string",
            "schedule_type": "string",
            "run_at": "string",
            "benchmark_config": {...},
            "run_when_idle": boolean,
            "max_duration_sec": int,
            "optimization_target": "string",
            "enabled": boolean,
            "created_at": "string",
            "updated_at": "string",
            "last_run": "string|null",
            "next_run": "string|null",
            "status": "string",
            "run_count": int,
            "last_result": {...}  # Last benchmark result summary
        }
    """
    schedules = load_scheduled_benchmarks()
    
    schedule = schedules.get(schedule_id)
    if not schedule:
        return jsonify({"error": f"Schedule '{schedule_id}' not found"}), 404
    
    return jsonify(schedule)


@system_bp.route("/api/benchmark-schedules/<schedule_id>", methods=["DELETE"])
def api_benchmark_schedule_delete(schedule_id):
    """
    Cancel/delete a scheduled benchmark.
    
    Response:
        {"success": true, "message": "Schedule deleted"}
    """
    schedules = load_scheduled_benchmarks()
    
    if schedule_id not in schedules:
        return jsonify({"error": f"Schedule '{schedule_id}' not found"}), 404
    
    model_name = schedules[schedule_id].get("model", "unknown")
    del schedules[schedule_id]
    save_scheduled_benchmarks(schedules)
    
    log.info(f"Deleted scheduled benchmark {schedule_id} for model '{model_name}'")
    
    return jsonify({"success": True, "message": "Schedule deleted"})


@system_bp.route("/api/benchmark-schedules/<schedule_id>", methods=["PATCH"])
def api_benchmark_schedule_update(schedule_id):
    """
    Update a scheduled benchmark (reschedule, modify config, enable/disable).
    
    Request body (all fields optional):
        {
            "schedule_type": "once"|"daily"|"weekly"|"monthly",
            "run_at": "string",
            "benchmark_config": {...},
            "run_when_idle": boolean,
            "max_duration_sec": int,
            "optimization_target": "throughput"|"latency"|"balanced",
            "enabled": boolean
        }
    
    Response:
        {
            "schedule_id": "string",
            "next_run": "string|null",
            "status": "string",
            "updated_fields": ["field1", "field2", ...]
        }
    """
    from flask import request
    
    schedules = load_scheduled_benchmarks()
    
    schedule = schedules.get(schedule_id)
    if not schedule:
        return jsonify({"error": f"Schedule '{schedule_id}' not found"}), 404
    
    data = request.get_json(force=True) or {}
    updated_fields = []
    
    # Validate and update schedule_type
    if "schedule_type" in data:
        schedule_type_raw = data.get("schedule_type")
        try:
            schedule_type = str(schedule_type_raw).strip().lower()
        except Exception:
            return jsonify({"error": "schedule_type must be a string"}), 400
        if schedule_type not in ("once", "daily", "weekly", "monthly"):
            return jsonify({"error": f"Invalid schedule_type '{schedule_type}'. Must be 'once', 'daily', 'weekly', or 'monthly'"}), 400
        schedule["schedule_type"] = schedule_type
        updated_fields.append("schedule_type")
    
    # Validate and update run_at
    if "run_at" in data:
        run_at_raw = data.get("run_at")
        try:
            run_at = str(run_at_raw).strip()
        except Exception:
            return jsonify({"error": "run_at must be a string"}), 400
        
        # Validate with current or new schedule_type
        check_type = schedule.get("schedule_type", "once")
        is_valid, error_msg = validate_schedule_time(run_at, check_type)
        if not is_valid:
            return jsonify({"error": error_msg}), 400
        
        schedule["run_at"] = run_at
        updated_fields.append("run_at")
    
    # Validate and update benchmark_config
    if "benchmark_config" in data:
        benchmark_config = data.get("benchmark_config")
        if benchmark_config is not None and not isinstance(benchmark_config, dict):
            return jsonify({"error": "benchmark_config must be an object"}), 400
        schedule["benchmark_config"] = benchmark_config or {}
        updated_fields.append("benchmark_config")
    
    # Validate and update run_when_idle
    if "run_when_idle" in data:
        run_when_idle = data.get("run_when_idle")
        if not isinstance(run_when_idle, bool):
            return jsonify({"error": "run_when_idle must be a boolean"}), 400
        schedule["run_when_idle"] = run_when_idle
        updated_fields.append("run_when_idle")
    
        # Validate and update max_duration_sec
        if "max_duration_sec" in data:
            max_duration_sec = data.get("max_duration_sec")
            if type(max_duration_sec) is not int or max_duration_sec < 0 or max_duration_sec > 7200:
                return jsonify({"error": "max_duration_sec must be an integer between 0 and 7200 (0 = no timeout)"}), 400
            schedule["max_duration_sec"] = max_duration_sec
            updated_fields.append("max_duration_sec")
    
    # Validate and update optimization_target
    if "optimization_target" in data:
        target_raw = data.get("optimization_target")
        try:
            optimization_target = str(target_raw).lower()
        except Exception:
            return jsonify({"error": "optimization_target must be a string"}), 400
        if optimization_target not in ("throughput", "latency", "balanced"):
            return jsonify({"error": f"Invalid optimization_target '{optimization_target}'. Must be 'throughput', 'latency', or 'balanced'"}), 400
        schedule["optimization_target"] = optimization_target
        updated_fields.append("optimization_target")
    
    # Validate and update enabled
    if "enabled" in data:
        enabled = data.get("enabled")
        if not isinstance(enabled, bool):
            return jsonify({"error": "enabled must be a boolean"}), 400
        schedule["enabled"] = enabled
        updated_fields.append("enabled")
    
    # Recalculate next_run if schedule_type or run_at changed
    if "schedule_type" in updated_fields or "run_at" in updated_fields:
        next_run = _calculate_next_run(schedule["schedule_type"], schedule["run_at"])
        schedule["next_run"] = next_run.isoformat() if next_run else None
    
    # Update status based on enabled
    schedule["status"] = "scheduled" if schedule.get("enabled", True) else "disabled"
    
    # Update timestamp
    schedule["updated_at"] = datetime.now(timezone.utc).isoformat()
    
    # Save changes
    save_scheduled_benchmarks(schedules)
    
    log.info(f"Updated scheduled benchmark {schedule_id}: {updated_fields}")
    
    return jsonify({
        "schedule_id": schedule_id,
        "next_run": schedule.get("next_run"),
        "status": schedule.get("status"),
        "updated_fields": updated_fields,
    })


@system_bp.route("/api/benchmark-schedules/<schedule_id>/run-now", methods=["POST"])
def api_benchmark_schedule_run_now(schedule_id):
    """
    Trigger immediate execution of a scheduled benchmark.
    
    This runs the benchmark asynchronously and returns immediately.
    The actual benchmark runs in the background.
    
    Response:
        {
            "success": true,
            "message": "Benchmark started",
            "schedule_id": "string"
        }
    """
    schedules = load_scheduled_benchmarks()
    
    schedule = schedules.get(schedule_id)
    if not schedule:
        return jsonify({"error": f"Schedule '{schedule_id}' not found"}), 404
    
    # Check if model exists
    model_name = schedule.get("model")
    models = get_models()
    model_info = models.get(model_name)
    if not model_info:
        return jsonify({"error": f"Model '{model_name}' no longer exists"}), 404
    
    # Run benchmark asynchronously
    import threading
    from flask import current_app
    app = current_app._get_current_object()  # Get the actual app instance
    thread = threading.Thread(
        target=_run_scheduled_benchmark,
        args=(app, schedule_id, schedule, True),  # True = manual run
        daemon=True
    )
    thread.start()
    
    log.info(f"Manual run triggered for scheduled benchmark {schedule_id}")
    
    return jsonify({
        "success": True,
        "message": "Benchmark started",
        "schedule_id": schedule_id,
    })


def _calculate_next_run(schedule_type: str, run_at: str):
    """Calculate the next run datetime for a schedule."""
    from datetime import datetime, timedelta, timezone
    import calendar
    
    now = datetime.now(timezone.utc)
    
    if schedule_type == "once":
        try:
            run_dt = datetime.fromisoformat(run_at.replace('Z', '+00:00'))
            if run_dt.tzinfo is None:
                run_dt = run_dt.replace(tzinfo=timezone.utc)
            if run_dt > now:
                return run_dt
            return None  # Past time
        except ValueError:
            return None
    
    elif schedule_type == "daily":
        # run_at is HH:MM
        try:
            hour, minute = map(int, run_at.split(":"))
            next_run = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
            if next_run <= now:
                next_run += timedelta(days=1)
            return next_run
        except (ValueError, IndexError):
            return None
    
    elif schedule_type == "weekly":
        # run_at is "DAY HH:MM" where DAY is 0-6 (Mon-Sun) or Mon,Tue,etc.
        try:
            parts = run_at.split()
            if len(parts) == 2:
                day_str, time_str = parts
                hour, minute = map(int, time_str.split(":"))
                
                # Parse day
                day_map = {"mon": 0, "tue": 1, "wed": 2, "thu": 3, "fri": 4, "sat": 5, "sun": 6}
                if day_str.lower() in day_map:
                    target_weekday = day_map[day_str.lower()]
                else:
                    target_weekday = int(day_str)
                
                next_run = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
                days_ahead = target_weekday - next_run.weekday()
                if days_ahead <= 0:  # Target day already passed this week
                    days_ahead += 7
                next_run += timedelta(days=days_ahead)
                return next_run
        except (ValueError, IndexError):
            return None
    
    elif schedule_type == "monthly":
        # run_at is "DAY HH:MM" where DAY is 1-31
        try:
            parts = run_at.split()
            if len(parts) == 2:
                day_str, time_str = parts
                hour, minute = map(int, time_str.split(":"))
                target_day = int(day_str)
                
                # Try current month first
                next_run = now.replace(day=min(target_day, 28), hour=hour, minute=minute, second=0, microsecond=0)
                # Adjust day to actual target (handle months with fewer days)
                try:
                    next_run = next_run.replace(day=target_day)
                except ValueError:
                    # Day doesn't exist in this month (e.g., Feb 30), use last day of month
                    last_day = calendar.monthrange(next_run.year, next_run.month)[1]
                    next_run = next_run.replace(day=last_day)
                
                if next_run <= now:
                    # Move to next month
                    if next_run.month == 12:
                        next_run = next_run.replace(year=next_run.year + 1, month=1)
                    else:
                        next_run = next_run.replace(month=next_run.month + 1)
                    # Adjust day again for new month
                    try:
                        next_run = next_run.replace(day=target_day)
                    except ValueError:
                        last_day = calendar.monthrange(next_run.year, next_run.month)[1]
                        next_run = next_run.replace(day=last_day)
                return next_run
        except (ValueError, IndexError):
            return None
    
    return None


def _run_scheduled_benchmark(app, schedule_id: str, schedule: dict, manual_run: bool = False):
    """
    Run a scheduled benchmark in a background thread.
    
    Args:
        app: The Flask app instance (to create app context)
        schedule_id: The schedule ID
        schedule: The schedule configuration
        manual_run: Whether this is a manual trigger (True) or scheduled run (False)
    """
    import threading
    
    def run_in_context():
        with app.app_context():
            _execute_benchmark(schedule_id, schedule, manual_run)
    
    thread = threading.Thread(target=run_in_context, daemon=True)
    thread.start()


def _execute_benchmark(schedule_id: str, schedule: dict, manual_run: bool = False):
    """
    Execute the actual benchmark for a schedule.
    
    This runs within a Flask app context.
    """
    from webapp.optimizer import BenchmarkOptimizer
    import webapp.config as config
    import time
    
    model_name = schedule.get("model")
    models = get_models()
    model_info = models.get(model_name)
    
    if not model_info:
        log.error(f"Model '{model_name}' not found for schedule {schedule_id}")
        _update_schedule_after_run(schedule_id, {
            "status": "failed",
            "last_run": datetime.now(timezone.utc).isoformat(),
            "last_result": {"error": f"Model '{model_name}' not found"},
        })
        return
    
    model_path_str = model_info.get("model_path", "")
    if not model_path_str:
        log.error(f"Model '{model_name}' has no associated file path")
        _update_schedule_after_run(schedule_id, {
            "status": "failed",
            "last_run": datetime.now(timezone.utc).isoformat(),
            "last_result": {"error": f"Model '{model_name}' has no associated file path"},
        })
        return
    
    # Resolve model path
    try:
        from webapp.config import resolve_model_path
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            log.error(f"Model file not found: {model_path}")
            _update_schedule_after_run(schedule_id, {
                "status": "failed",
                "last_run": datetime.now(timezone.utc).isoformat(),
                "last_result": {"error": f"Model file not found: {model_path}"},
            })
            return
    except Exception as e:
        log.error(f"Failed to resolve model path for '{model_name}': {e}")
        _update_schedule_after_run(schedule_id, {
            "status": "failed",
            "last_run": datetime.now(timezone.utc).isoformat(),
            "last_result": {"error": f"Failed to resolve model path: {e}"},
        })
        return
    
    # Check if model is running and run_when_idle is True
    if schedule.get("run_when_idle", False):
        from webapp.state import is_model_serving, is_system_idle
        
        # Check if model is serving requests
        is_serving, serving_reason = is_model_serving(model_name, model_info)
        if is_serving:
            log.info(f"Model '{model_name}' is currently serving requests, skipping scheduled benchmark (run_when_idle=True)")
            _update_schedule_after_run(schedule_id, {
                "status": "scheduled",
                "last_run": datetime.now(timezone.utc).isoformat(),
                "last_result": {"skipped": True, "reason": serving_reason},
            })
            # Recalculate next run
            schedules = load_scheduled_benchmarks()
            if schedule_id in schedules:
                next_run = _calculate_next_run(schedules[schedule_id]["schedule_type"], schedules[schedule_id]["run_at"])
                schedules[schedule_id]["next_run"] = next_run.isoformat() if next_run else None
                save_scheduled_benchmarks(schedules)
            return
        
        # Also check system idle state
        is_idle, idle_reason = is_system_idle()
        if not is_idle:
            log.info(f"System not idle, skipping scheduled benchmark (run_when_idle=True): {idle_reason}")
            _update_schedule_after_run(schedule_id, {
                "status": "scheduled",
                "last_run": datetime.now(timezone.utc).isoformat(),
                "last_result": {"skipped": True, "reason": idle_reason},
            })
            # Recalculate next run
            schedules = load_scheduled_benchmarks()
            if schedule_id in schedules:
                next_run = _calculate_next_run(schedules[schedule_id]["schedule_type"], schedules[schedule_id]["run_at"])
                schedules[schedule_id]["next_run"] = next_run.isoformat() if next_run else None
                save_scheduled_benchmarks(schedules)
            return
    
    # Update status to running
    _update_schedule_after_run(schedule_id, {
        "status": "running",
        "last_run": datetime.now(timezone.utc).isoformat(),
    })
    
    try:
        log.info(f"Starting scheduled benchmark for '{model_name}' (schedule: {schedule_id}, manual: {manual_run})")
        
        # Create optimizer
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
        
        # Run optimization with schedule config
        benchmark_config = schedule.get("benchmark_config", {})
        max_duration_sec = schedule.get("max_duration_sec", config.SCHEDULED_BENCHMARK_MAX_DURATION)
        optimization_target = schedule.get("optimization_target", "balanced")
        
        # If benchmark_config has specific settings, we can pass them
        # For now, we run the standard optimization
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
        
        _update_schedule_after_run(schedule_id, {
            "status": final_status,
            "last_run": datetime.now(timezone.utc).isoformat(),
            "last_result": last_result,
            "run_count": schedule.get("run_count", 0) + 1,
        })
        
    except Exception as e:
        log.exception(f"Scheduled benchmark failed for '{model_name}' (schedule: {schedule_id})")
        _update_schedule_after_run(schedule_id, {
            "status": "failed",
            "last_run": datetime.now(timezone.utc).isoformat(),
            "last_result": {"error": str(e)},
        })


def _update_schedule_after_run(schedule_id: str, updates: dict):
    """Update a schedule after a benchmark run."""
    schedules = load_scheduled_benchmarks()
    
    if schedule_id not in schedules:
        return
    
    schedule = schedules[schedule_id]
    schedule.update(updates)
    schedule["updated_at"] = datetime.now(timezone.utc).isoformat()
    
    # For non-manual runs, recalculate next_run
    if not updates.get("manual_run", False) and schedule.get("enabled", True):
        next_run = _calculate_next_run(schedule["schedule_type"], schedule["run_at"])
        schedule["next_run"] = next_run.isoformat() if next_run else None
        # Only reset to "scheduled" if currently "running" - don't overwrite "completed"/"failed"
        if schedule.get("status") == "running":
            schedule["status"] = "scheduled"
    elif not schedule.get("enabled", True):
        schedule["status"] = "disabled"
    
    save_scheduled_benchmarks(schedules)


@system_bp.route("/api/benchmark-schedules/<schedule_id>/export", methods=["POST"])
def api_benchmark_schedule_export(schedule_id):
    """
    Export scheduled benchmark execution history as CSV.
    
    Response: CSV file download
    """
    from flask import request, Response
    
    schedules = load_scheduled_benchmarks()
    
    schedule = schedules.get(schedule_id)
    if not schedule:
        return jsonify({"error": f"Schedule '{schedule_id}' not found"}), 404
    
    history = schedule.get("history", [])
    if not history:
        return jsonify({"error": "No execution history available for this schedule"}), 404
    
    try:
        import io
        output = io.StringIO()
        
        # Headers
        headers = [
            "Schedule ID", "Model", "Run Index", "Timestamp", "Date/Time",
            "Status", "Configs Tested", "Configs Successful", "Duration (sec)",
            "Attempt", "Optimization Target", "Best GPU Layers", "Best Threads",
            "Best Batch Size", "Error"
        ]
        output.write(",".join(headers) + "\n")
        
        for run_idx, run in enumerate(history):
            timestamp = run.get("timestamp", 0)
            dt = datetime.fromtimestamp(timestamp).strftime("%Y-%m-%d %H:%M:%S")
            
            result = run.get("result", {})
            status = run.get("status", "unknown")
            configs_tested = result.get("configs_tested", 0)
            configs_successful = result.get("configs_successful", 0)
            duration = result.get("duration_sec", 0)
            attempt = run.get("attempt", 1)
            optimization_target = result.get("optimization_target", "balanced")
            error = result.get("error", "")
            
            # Extract optimal settings
            optimal = result.get("optimal_settings", {})
            gpu_layers = optimal.get("n_gpu_layers", optimal.get("gpu_layers", "N/A"))
            threads = optimal.get("threads", "N/A")
            batch_size = optimal.get("batch_size", "N/A")
            
            row = [
                schedule_id,
                schedule.get("model", ""),
                str(run_idx),
                str(timestamp),
                dt,
                status,
                str(configs_tested),
                str(configs_successful),
                str(duration),
                str(attempt),
                optimization_target,
                str(gpu_layers),
                str(threads),
                str(batch_size),
                f'"{error}"' if error else "",
            ]
            
            # Escape values
            row = [f'"{v}"' if "," in str(v) or '"' in str(v) else str(v) for v in row]
            output.write(",".join(row) + "\n")
        
        csv_content = output.getvalue()
        output.close()
        
        filename = f"{schedule.get('model', 'schedule')}_history_{schedule_id[:8]}_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv"
        filename = filename.replace("/", "_").replace("\\", "_")
        
        return Response(
            csv_content,
            mimetype="text/csv",
            headers={"Content-Disposition": f"attachment; filename={filename}"}
        )
        
    except Exception as e:
        log.exception(f"Failed to export scheduled benchmark history for '{schedule_id}'")
        return jsonify({"error": f"Export failed: {str(e)}"}), 500


@system_bp.route("/api/benchmark-schedules/<schedule_id>/compare", methods=["POST"])
def api_benchmark_schedule_compare(schedule_id):
    """
    Compare scheduled benchmark results with manual benchmark results for the same model.
    
    Request body:
        {
            "optimization_target": "balanced"|"throughput"|"latency" (optional, default: "balanced")
        }
    
    Response:
        {
            "scheduled_runs": [...],      // Latest scheduled runs
            "manual_runs": [...],         // Latest manual runs from benchmark history
            "comparison": {...}           // Comparison metrics
        }
    """
    from flask import request
    
    schedules = load_scheduled_benchmarks()
    
    schedule = schedules.get(schedule_id)
    if not schedule:
        return jsonify({"error": f"Schedule '{schedule_id}' not found"}), 404
    
    model_name = schedule.get("model")
    if not model_name:
        return jsonify({"error": "Schedule has no associated model"}), 400
    
    data = request.get_json(force=True) or {}
    target_raw = data.get("optimization_target", "balanced")
    try:
        optimization_target = str(target_raw).lower()
    except Exception:
        return jsonify({"error": "Optimization target must be a string"}), 400
    
    if optimization_target not in ("throughput", "latency", "balanced"):
        return jsonify({"error": f"Invalid optimization_target '{optimization_target}'. Must be 'throughput', 'latency', or 'balanced'"}), 400
    
    try:
        from webapp.optimizer import BenchmarkOptimizer
        import webapp.config as config
        from webapp.config import resolve_model_path
        
        models = get_models()
        model_info = models.get(model_name)
        if not model_info:
            return jsonify({"error": f"Model '{model_name}' not found"}), 404
        
        model_path_str = model_info.get("model_path", "")
        if not model_path_str:
            return jsonify({"error": f"Model '{model_name}' has no associated file path"}), 400
        
        model_path = resolve_model_path(model_path_str)
        if not model_path.exists():
            return jsonify({"error": f"Model file not found: {model_path}"}), 404
        
        # Get scheduled runs history
        scheduled_history = schedule.get("history", [])
        scheduled_runs = []
        for run in scheduled_history[-10:]:  # Last 10 scheduled runs
            result = run.get("result", {})
            scheduled_runs.append({
                "timestamp": run.get("timestamp"),
                "date": datetime.fromtimestamp(run.get("timestamp", 0)).strftime("%Y-%m-%d %H:%M:%S") if run.get("timestamp") else "N/A",
                "status": run.get("status"),
                "configs_tested": result.get("configs_tested", 0),
                "configs_successful": result.get("configs_successful", 0),
                "duration_sec": result.get("duration_sec", 0),
                "attempt": run.get("attempt", 1),
                "optimal_settings": result.get("optimal_settings", {}),
                "error": result.get("error"),
            })
        
        # Get manual benchmark history
        hardware_info = get_hardware_info()
        optimizer = BenchmarkOptimizer(config.BENCHMARK_CACHE_DIR)
        manual_history_data = optimizer.get_benchmark_history(str(model_path), hardware_info, optimization_target)
        
        manual_runs = []
        if manual_history_data and "history" in manual_history_data:
            for run in manual_history_data["history"][-10:]:  # Last 10 manual runs
                results = run.get("benchmark_results", [])
                successful = [r for r in results if r.get("success", False)]
                optimal = run.get("optimal_settings", {})
                manual_runs.append({
                    "timestamp": run.get("timestamp"),
                    "date": datetime.fromtimestamp(run.get("timestamp", 0)).strftime("%Y-%m-%d %H:%M:%S") if run.get("timestamp") else "N/A",
                    "status": "completed" if successful else "failed",
                    "configs_tested": len(results),
                    "configs_successful": len(successful),
                    "duration_sec": 0,  # Not tracked in manual history the same way
                    "optimal_settings": optimal,
                    "error": run.get("fallback_reason"),
                })
        
        # Compare latest runs
        comparison = {}
        if scheduled_runs and manual_runs:
            latest_scheduled = scheduled_runs[-1]
            latest_manual = manual_runs[-1]
            
            sched_optimal = latest_scheduled.get("optimal_settings", {})
            manual_optimal = latest_manual.get("optimal_settings", {})
            
            # Compare key settings
            settings_to_compare = ["n_gpu_layers", "gpu_layers", "threads", "batch_size", "ctx_size"]
            settings_comparison = {}
            for setting in settings_to_compare:
                sched_val = sched_optimal.get(setting)
                manual_val = manual_optimal.get(setting)
                if sched_val is not None or manual_val is not None:
                    settings_comparison[setting] = {
                        "scheduled": sched_val,
                        "manual": manual_val,
                        "match": sched_val == manual_val if sched_val is not None and manual_val is not None else None
                    }
            
            comparison = {
                "latest_scheduled": latest_scheduled.get("date"),
                "latest_manual": latest_manual.get("date"),
                "scheduled_configs_tested": latest_scheduled.get("configs_tested"),
                "manual_configs_tested": latest_manual.get("configs_tested"),
                "settings_comparison": settings_comparison,
                "recommendation": "Settings match" if all(v.get("match") for v in settings_comparison.values() if v.get("match") is not None) else "Settings differ - review recommended"
            }
        
        return jsonify({
            "schedule_id": schedule_id,
            "model": model_name,
            "optimization_target": optimization_target,
            "scheduled_runs": scheduled_runs,
            "manual_runs": manual_runs,
            "comparison": comparison,
        })
        
    except Exception as e:
        log.exception(f"Failed to compare scheduled vs manual benchmarks for '{model_name}'")
        return jsonify({"error": f"Comparison failed: {str(e)}"}), 500


@system_bp.route("/api/benchmark-schedules/<schedule_id>/notifications", methods=["GET"])
def api_benchmark_schedule_notifications(schedule_id):
    """
    Get notification configuration for scheduled benchmarks.
    
    Response:
        {
            "enabled": boolean,
            "webhook_configured": boolean,
            "notify_on_start": boolean,
            "notify_on_complete": boolean,
            "notify_on_failure": boolean,
            "history_retention_days": int,
            "max_history_per_schedule": int
        }
    """
    try:
        return jsonify({
            "enabled": SCHEDULED_BENCHMARK_NOTIFICATIONS_ENABLED,
            "webhook_configured": bool(SCHEDULED_BENCHMARK_WEBHOOK_URL),
            "notify_on_start": SCHEDULED_BENCHMARK_NOTIFY_ON_START,
            "notify_on_complete": SCHEDULED_BENCHMARK_NOTIFY_ON_COMPLETE,
            "notify_on_failure": SCHEDULED_BENCHMARK_NOTIFY_ON_FAILURE,
            "history_retention_days": SCHEDULED_BENCHMARK_HISTORY_RETENTION_DAYS,
            "max_history_per_schedule": SCHEDULED_BENCHMARK_MAX_HISTORY_PER_SCHEDULE,
        })
    except Exception as e:
        log.exception("Failed to get notification config")
        return jsonify({"error": str(e)}), 500
