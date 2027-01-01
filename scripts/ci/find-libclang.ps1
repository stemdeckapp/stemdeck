<#
.SYNOPSIS
  Finds libclang for a Windows build with the low latency driver backend, and
  stops the build when it is not there (#1450).

.DESCRIPTION
  asio-sys reads the SDK's headers with bindgen, which loads libclang.dll from
  LLVM at build time. Without it the build fails minutes later, inside a build
  script, with a message that names neither this project nor the missing
  program. This script looks first, in the places bindgen looks, and sets
  LIBCLANG_PATH for the calling PowerShell session and, in GitHub Actions, for
  the later steps of the job.

  It installs nothing. LLVM is on GitHub's Windows runners; on another machine
  install it with: winget install LLVM.LLVM

.PARAMETER Candidates
  Folders to look in, in order. Default: LIBCLANG_PATH, the folders on PATH,
  and the folder the LLVM installer uses.

.EXAMPLE
  scripts/ci/find-libclang.ps1
#>
param([string[]]$Candidates)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if (-not $Candidates) {
    $Candidates = @($env:LIBCLANG_PATH) + @(([string]$env:PATH) -split ';') + @("$env:ProgramFiles\LLVM\bin")
}
$found = $null
foreach ($folder in $Candidates) {
    if ([string]::IsNullOrWhiteSpace($folder)) { continue }
    $folder = $folder.Trim().Trim('"')
    # LIBCLANG_PATH can name the file itself.
    if ([System.IO.Path]::GetFileName($folder) -eq "libclang.dll") {
        $folder = [System.IO.Path]::GetDirectoryName($folder)
    }
    if ([System.IO.File]::Exists([System.IO.Path]::Combine($folder, "libclang.dll"))) {
        $found = $folder
        break
    }
}
if (-not $found) {
    throw "libclang.dll was not found. A build with the low latency driver backend needs LLVM: install it (winget install LLVM.LLVM), or set LIBCLANG_PATH to the folder that holds libclang.dll."
}

$env:LIBCLANG_PATH = $found
if ($env:GITHUB_ENV) {
    # AppendAllText writes UTF-8 without a BOM, which Windows PowerShell's own
    # -Encoding utf8 does not.
    [System.IO.File]::AppendAllText($env:GITHUB_ENV, "LIBCLANG_PATH=$found`n")
}
$version = (Get-Item -LiteralPath (Join-Path $found "libclang.dll")).VersionInfo.FileVersion
Write-Host "libclang $version in $found"
