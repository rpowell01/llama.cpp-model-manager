# Wrapper script to initialize Intel oneAPI environment and launch llama-bench.exe / llama-batched-bench.exe
# Supports Intel Arc GPU via SYCL/OpenCL backend
# Usage: llama-bench-wrapper.ps1 <path-to-bench-binary> [bench-args...]
# Uses explicit positional parameter for binary path + ValueFromRemainingArguments for benchmark args
# Debug output goes to stderr to avoid contaminating benchmark JSON output on stdout

param(
    # First positional argument: path to benchmark binary (called by Flask app)
    [Parameter(Position=0, Mandatory=$true)]
    [string]$ExePath,

    # Catch-all for remaining arguments (passed to benchmark binary)
    # This prevents PowerShell from trying to parse -b, -t, -m, -ngl, etc. as script parameters
    [Parameter(Position=1, ValueFromRemainingArguments=$true)]
    [string[]]$Args = @(),

    # Named parameters for Intel oneAPI configuration (must be passed by name, e.g. -OneApiRoot)
    [Parameter(Mandatory=$false)]
    [string]$OneApiRoot = "",

    [string]$Ver = "2026.2",
    [string]$Architecture = "intel64",  # Options: intel64, ia32
    [string]$VisualStudio = ""     # Optional: e.g., "vs2022" or "vs2026"
)

# Helper function to write debug output to stderr (not stdout)
function Write-DebugStdErr {
    param([string]$Message)
    [Console]::Error.WriteLine($Message)
}

# Enable/disable Intel oneAPI configuration
$enableIntelOneAPI = $true

if ($enableIntelOneAPI) {
    # Determine OneAPI root path: parameter > env var > common install locations
    if (-Not $OneApiRoot) {
        $OneApiRoot = $env:ONEAPI_ROOT
    }
    if (-Not $OneApiRoot) {
        $CommonPaths = @(
            "C:\Program Files (x86)\Intel\oneAPI",
            "C:\Program Files\Intel\oneAPI",
            "C:\Intel\oneAPI",
            (Join-Path $env:ProgramFiles "Intel\oneAPI"),
            (Join-Path ${env:ProgramFiles(x86)} "Intel\oneAPI")
        )
        $OneApiRoot = $CommonPaths | Where-Object { Test-Path $_ } | Select-Object -First 1
    }

    if (-Not $OneApiRoot) {
        Write-Error "Could not locate Intel oneAPI installation. Set ONEAPI_ROOT env var or pass -OneApiRoot parameter."
        Write-Error "Searched: $($CommonPaths -join ', ')"
        return
    }

    Write-DebugStdErr "Using Intel oneAPI at: $OneApiRoot"

    # Locate the initialization script (checks versioned, then root setvars.bat)
    $PossiblePaths = @(
        (Join-Path $OneApiRoot "$Ver\oneapi-vars.bat"),
        (Join-Path $OneApiRoot "2026.2.0\oneapi-vars.bat"),
        (Join-Path $OneApiRoot "setvars.bat")
    )

    $BatScript = $PossiblePaths | Where-Object { Test-Path $_ } | Select-Object -First 1

    if (-Not $BatScript) {
        Write-Error "Could not find oneapi-vars.bat or setvars.bat under: $OneApiRoot"
        Write-Error "Searched: $($PossiblePaths -join ', ')"
        return
    }

    # Build arguments
    $ArgsList = @($Architecture)
    if ($VisualStudio -ne "") { $ArgsList += $VisualStudio }
    $ArgString = $ArgsList -join " "

    Write-DebugStdErr "Initializing Intel oneAPI $Ver from: $BatScript"

    # Execute the batch file in cmd.exe and capture the resulting environment variables
    $CmdCommand = "`"$BatScript`" $ArgString > nul && set"
    $EnvOutput = cmd.exe /c $CmdCommand

    foreach ($Line in $EnvOutput) {
        if ($Line -match "^([^=]+)=(.*)$") {
            [System.Environment]::SetEnvironmentVariable($matches[1], $matches[2], "Process")
        }
    }

    if ($env:SETVARS_COMPLETED -eq "1") {
        Write-DebugStdErr "Intel oneAPI $Ver environment successfully enabled."
    } else {
        Write-Warning "Initialization finished, but SETVARS_COMPLETED was not detected."
    }

    # Additional llama.cpp-specific environment variables for Intel GPU
    # Force OpenCL backend over Level Zero to avoid SYCL errors
    $env:ONEAPI_DEVICE_SELECTOR = "opencl:gpu"
    $env:SYCL_DEVICE_FILTER = "opencl:gpu"
    $env:GGML_SYCL_USE_LEVEL_ZERO_API = "0"
    $env:GGML_VK_DISABLE_COOPMAT = "1"
} else {
    $env:ONEAPI_DEVICE_SELECTOR = "opencl:gpu"
    $env:SYCL_DEVICE_FILTER = "opencl:gpu"
    $env:GGML_SYCL_USE_LEVEL_ZERO_API = "0"
    $env:GGML_VK_DISABLE_COOPMAT = "1"
    Write-DebugStdErr "Intel oneAPI configuration disabled"
}

# Benchmark binary path (from positional parameter 0)
$BenchBinaryPath = $ExePath

# Remaining arguments for benchmark binary (from ValueFromRemainingArguments)
$benchArgs = $Args

# Debug - write to stderr to avoid contaminating benchmark JSON on stdout
Write-DebugStdErr "Launching: $BenchBinaryPath $($benchArgs -join ' ')"

# Execute benchmark binary with all remaining arguments
& $BenchBinaryPath @benchArgs