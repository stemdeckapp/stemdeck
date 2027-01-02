<#
.SYNOPSIS
  Finds a libclang for a Windows build with the low latency driver backend, and
  stops the build when there is none that works (#1450).

.DESCRIPTION
  asio-sys reads the SDK's headers with bindgen, which loads libclang.dll at
  build time. Those headers pull in Visual Studio's C++ library, and that library
  refuses a Clang older than the one it was made for (error STL1000). So the
  newest Visual Studio can need a newer Clang than the LLVM installed beside it:
  GitHub's Windows image has LLVM 20 and a Visual Studio that asks for Clang 22.

  Visual Studio's own Clang component always fits its own C++ library, so it is
  tried before any other LLVM. A candidate that is too old for an installed
  Visual Studio is passed over, and the error names it. Without this script the
  build fails minutes later, inside a build script.

  It sets, for the calling PowerShell session and, in GitHub Actions, for the
  later steps of the job:
    LIBCLANG_PATH  the folder that holds libclang.dll
    CLANG_PATH     the clang.exe beside it. bindgen asks clang.exe for the folder
                   with Clang's own headers, and takes the first one on PATH when
                   this is not set. Headers of another version do not compile.

  It installs nothing. On a machine without a suitable one, add the component
  "C++ Clang Compiler for Windows" in the Visual Studio Installer, or run:
  winget install LLVM.LLVM

.PARAMETER Candidates
  Folders to look in, in order. Default: LIBCLANG_PATH, Visual Studio's Clang,
  the folders on PATH, and the folder the LLVM installer uses.

.EXAMPLE
  scripts/ci/find-libclang.ps1
#>
param([string[]]$Candidates)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# <Program Files>\Microsoft Visual Studio\<version>\<edition>\VC\Tools
$vsTools = @($env:ProgramFiles, ${env:ProgramFiles(x86)}) | Where-Object { $_ } |
    ForEach-Object { Join-Path $_ "Microsoft Visual Studio\*\*\VC\Tools" }

# The oldest Clang that every installed C++ library accepts. asio-sys chooses
# the Visual Studio itself, so the strictest one counts.
$needed = 0
$neededBy = ""
foreach ($header in @(Get-Item -Path ($vsTools | ForEach-Object { "$_\MSVC\*\include\yvals_core.h" }) -ErrorAction SilentlyContinue)) {
    $text = [System.IO.File]::ReadAllText($header.FullName)
    $check = [regex]::Match($text, '__clang_major__\s*<\s*(\d+)\s*\r?\n\s*_EMIT_STL_ERROR\(STL1000')
    if ($check.Success -and [int]$check.Groups[1].Value -gt $needed) {
        $needed = [int]$check.Groups[1].Value
        $neededBy = $header.FullName
    }
}
if ($needed) {
    Write-Host "Clang $needed or newer is needed by $neededBy"
} else {
    Write-Host "No Visual Studio C++ library that names a Clang version was found, so the version is not checked."
}

if (-not $Candidates) {
    $vsClang = @(Get-Item -Path ($vsTools | ForEach-Object { "$_\Llvm\x64\bin" }) -ErrorAction SilentlyContinue |
        ForEach-Object { $_.FullName })
    $Candidates = @($env:LIBCLANG_PATH) + $vsClang + @(([string]$env:PATH) -split ';') + @("$env:ProgramFiles\LLVM\bin")
}
$found = $null
$passedOver = @()
foreach ($folder in $Candidates) {
    if ([string]::IsNullOrWhiteSpace($folder)) { continue }
    $folder = $folder.Trim().Trim('"')
    # LIBCLANG_PATH can name the file itself.
    if ([System.IO.Path]::GetFileName($folder) -eq "libclang.dll") {
        $folder = [System.IO.Path]::GetDirectoryName($folder)
    }
    $library = [System.IO.Path]::Combine($folder, "libclang.dll")
    $clang = [System.IO.Path]::Combine($folder, "clang.exe")
    if (-not [System.IO.File]::Exists($library)) { continue }
    $version = (Get-Item -LiteralPath $library).VersionInfo
    if ($version.FileMajorPart -lt $needed) {
        $passedOver += "$library (version $($version.FileVersion), too old)"
    } elseif (-not [System.IO.File]::Exists($clang)) {
        $passedOver += "$library (no clang.exe beside it)"
    } else {
        $found = $folder
        break
    }
}
foreach ($line in $passedOver) { Write-Host "Passed over: $line" }
if (-not $found) {
    $which = if ($needed) { "libclang.dll of Clang $needed or newer" } else { "libclang.dll" }
    throw "No $which was found. A build with the low latency driver backend needs it: add 'C++ Clang Compiler for Windows' in the Visual Studio Installer, or install LLVM (winget install LLVM.LLVM). Passed over: $(if ($passedOver) { $passedOver -join '; ' } else { 'none' })"
}

$env:LIBCLANG_PATH = $found
$env:CLANG_PATH = [System.IO.Path]::Combine($found, "clang.exe")
if ($env:GITHUB_ENV) {
    # AppendAllText writes UTF-8 without a BOM, which Windows PowerShell's own
    # -Encoding utf8 does not.
    [System.IO.File]::AppendAllText($env:GITHUB_ENV, "LIBCLANG_PATH=$found`nCLANG_PATH=$env:CLANG_PATH`n")
}
Write-Host "libclang $($version.FileVersion) in $found"
