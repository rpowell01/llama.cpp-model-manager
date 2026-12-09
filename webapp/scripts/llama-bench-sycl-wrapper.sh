#!/usr/bin/env bash
# Wrapper script for Linux SYCL llama-bench / llama-batched-bench
# Sources Intel oneAPI environment to provide libsvml.so and other required libraries
# Usage: llama-bench-sycl-wrapper.sh <path-to-bench-binary> [bench-args...]

# Source Intel oneAPI environment
if [[ -f /opt/intel/oneapi/setvars.sh ]]; then
    source /opt/intel/oneapi/setvars.sh >/dev/null 2>&1
fi

# Also set LD_LIBRARY_PATH explicitly for libsvml.so
export LD_LIBRARY_PATH="/opt/intel/oneapi/compiler/2026.2/lib:${LD_LIBRARY_PATH}"

# Set Intel GPU environment variables - Force OpenCL backend over Level Zero
export ONEAPI_DEVICE_SELECTOR="opencl:gpu"
export SYCL_DEVICE_FILTER="opencl:gpu"
export GGML_SYCL_USE_LEVEL_ZERO_API="0"

# Binary path passed as first argument
bench_binary="$1"

# Remaining arguments for benchmark
shift
bench_args=("$@")

# Debug
echo "Launching: $bench_binary ${bench_args[*]}"

# Execute benchmark with all remaining arguments
exec "$bench_binary" "${bench_args[@]}"