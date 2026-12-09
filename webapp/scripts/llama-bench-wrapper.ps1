# Wrapper script to initialize Intel oneAPI environment and launch llama-bench.exe / llama-batched-bench.exe
# Supports Intel Arc GPU via SYCL/OpenCL backend
# Usage: llama-bench-wrapper.ps1 <path-to-bench-binary> [bench-args...]

param(
    # First positional argument: path to benchmark binary (called by Flask app)
    [Parameter(Position=0, Mandatory=$true)]
    [string]$BenchBinaryPath,

    # Catch-all for remaining arguments (passed to benchmark binary)
    # This prevents PowerShell from trying to parse -m, -b, -t, etc. as script parameters
    [Parameter(ValueFromRemainingArguments=$true)]
    [string[]]$BenchArgs = @(),

    # Named parameters for Intel oneAPI configuration (must be passed by name, e.g. -OneApiPath)
    [Parameter(Mandatory=$false)]
    [string]$OneApiPath = "",

    [string]$Version = "2026.2",
    [string]$Arch = "intel64",  # Options: intel64, ia32
    [string]$VsVersion = ""     # Optional: e.g., "vs2022" or "vs2026"
)

# Enable/disable Intel oneAPI configuration
$enableIntelOneAPI = $true

if ($enableIntelOneAPI) {
    # Determine OneAPI root path: parameter > env var > common install locations
    if (-Not $OneApiPath) {
        $OneApiPath = $env:ONEAPI_ROOT
    }
    if (-Not $OneApiPath) {
        $CommonPaths = @(
            "C:\Program Files (x86)\Intel\oneAPI",
            "C:\Program Files\Intel\oneAPI",
            "C:\Intel\oneAPI",
            (Join-Path $env:ProgramFiles "Intel\oneAPI"),
            (Join-Path ${env:ProgramFiles(x86)} "Intel\oneAPI")
        )
        $OneApiPath = $CommonPaths | Where-Object { Test-Path $_ } | Select-Object -First 1
    }

    if (-Not $OneApiPath) {
        Write-Error "Could not locate Intel oneAPI installation. Set ONEAPI_ROOT env var or pass -OneApiPath parameter."
        Write-Error "Searched: $($CommonPaths -join ', ')"
        return
    }

    Write-Host "Using Intel oneAPI at: $OneApiPath" -ForegroundColor Cyan

    # Locate the initialization script (checks versioned, then root setvars.bat)
    $PossiblePaths = @(
        (Join-Path $OneApiPath "$Version\oneapi-vars.bat"),
        (Join-Path $OneApiPath "2026.2.0\oneapi-vars.bat"),
        (Join-Path $OneApiPath "setvars.bat")
    )

    $BatScript = $PossiblePaths | Where-Object { Test-Path $_ } | Select-Object -First 1

    if (-Not $BatScript) {
        Write-Error "Could not find oneapi-vars.bat or setvars.bat under: $OneApiPath"
        Write-Error "Searched: $($PossiblePaths -join ', ')"
        return
    }

    # Build arguments
    $ArgsList = @($Arch)
    if ($VsVersion -ne "") { $ArgsList += $VsVersion }
    $ArgString = $ArgsList -join " "

    Write-Host "Initializing Intel oneAPI $Version from: $BatScript" -ForegroundColor Cyan

    # Execute the batch file in cmd.exe and capture the resulting environment variables
    $CmdCommand = "`"$BatScript`" $ArgString > nul && set"
    $EnvOutput = cmd.exe /c $CmdCommand

    foreach ($Line in $EnvOutput) {
        if ($Line -match "^([^=]+)=(.*)$") {
            [System.Environment]::SetEnvironmentVariable($matches[1], $matches[2], "Process")
        }
    }

    if ($env:SETVARS_COMPLETED -eq "1") {
        Write-Host "Intel oneAPI $Version environment successfully enabled." -ForegroundColor Green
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
    Write-Host "Intel oneAPI configuration disabled" -ForegroundColor Yellow
}

# Remaining arguments for benchmark binary (captured via ValueFromRemainingArguments)
$benchArgs = $BenchArgs

# Debug
Write-Host "Launching: $BenchBinaryPath $($benchArgs -join ' ')"

# Execute benchmark binary with all remaining arguments
& $BenchBinaryPath @benchArgs