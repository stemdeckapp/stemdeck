<#
.SYNOPSIS
  Gets the Steinberg ASIO SDK for a Windows build, from one pinned download
  checked against a SHA-256 (#1448).

.DESCRIPTION
  The Rust library that talks to ASIO drivers (asio-sys) fetches the SDK by
  itself when CPAL_ASIO_DIR is not set: from an address with no version in it,
  with no hash check. A release build must not pick up an SDK nobody reviewed,
  so this script gets it instead:

  1. Downloads the versioned zip.
  2. Compares its SHA-256 with the one below. There is no switch to skip or
     change the hash: a new SDK means a reviewed edit of this file.
  3. Unpacks it, checks the headers the build needs are there, and deletes the
     zip.
  4. Sets CPAL_ASIO_DIR and INCLUDE for the calling PowerShell session and, in
     GitHub Actions, for the later steps of the job.

  Any failure throws, and then neither variable is set. Without CPAL_ASIO_DIR,
  desktop/src-tauri/.cargo/config.toml points asio-sys at a folder that does
  not exist, so the build stops there too instead of downloading its own copy.

  The SDK must never be committed or uploaded as an artifact. The script
  refuses to unpack it inside the repository for that reason.

  To move to a new SDK: download it by hand, read LICENSE.txt and the usage
  guidelines inside, then change $SdkUrl and $SdkSha256 here and the version
  and link in NOTICE.md and packaging/windows/THIRD_PARTY_NOTICES.txt.

.PARAMETER Destination
  Folder to unpack into. It must not exist yet, or be empty. Default:
  asio-sdk under RUNNER_TEMP (GitHub Actions) or the temp folder.

.PARAMETER Url
  Where to get the zip, when it is not the pinned address: a mirror, or a copy
  already on disk as file:///C:/path/asio.zip. The hash is checked either way.

.EXAMPLE
  scripts/ci/fetch-asio-sdk.ps1 -Destination C:\sdk\asio-2.3.5
#>
param(
    [string]$Destination,
    [string]$Url
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# ASIO SDK 2.3.5. https://www.steinberg.net/asiosdk redirected here on
# 2027-01-01. The hash is of the copy whose licence files were read for #1448.
$SdkUrl = "https://download.steinberg.net/sdk_downloads/ASIO-SDK_2.3.5_2026-12-10.zip"
$SdkSha256 = "ef5c3d2d6ce0ee83adfd90dad9fc1c77a7e0e82e46218312ff610919503d8da6"

if (-not $Url) { $Url = $SdkUrl }
if (-not $Destination) {
    $base = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
    $Destination = Join-Path $base "asio-sdk"
}
$Destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination).TrimEnd('\')

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path.TrimEnd('\')
if ("$Destination\".StartsWith("$repo\", [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to unpack the ASIO SDK into the repository ($Destination): it must never be committed. Choose a folder outside $repo."
}
if ((Test-Path -LiteralPath $Destination) -and (Get-ChildItem -LiteralPath $Destination -Force | Select-Object -First 1)) {
    throw "$Destination is not empty. Delete it or pass another -Destination, so the build uses only the files this script checked."
}

$work = Join-Path ([System.IO.Path]::GetTempPath()) ("asio-sdk-fetch-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $work | Out-Null
try {
    $zip = Join-Path $work "asio-sdk.zip"
    Write-Host "Downloading the ASIO SDK from $Url"
    & curl.exe --fail --location --silent --show-error `
        --retry 3 --retry-all-errors --connect-timeout 30 --max-time 300 `
        --output $zip $Url
    if ($LASTEXITCODE -ne 0) {
        throw "The ASIO SDK download failed (curl exit code $LASTEXITCODE): $Url. If the address is gone, find the new one from https://www.steinberg.net/asiosdk and update scripts/ci/fetch-asio-sdk.ps1 after reviewing that SDK."
    }

    $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $SdkSha256) {
        $size = (Get-Item -LiteralPath $zip).Length
        throw "The ASIO SDK download is not the reviewed file. Expected SHA-256 $SdkSha256, got $actual ($size bytes) from $Url. Do not change the hash without reviewing the new SDK and its licence."
    }
    Write-Host "SHA-256 matches: $actual"

    # The zip holds one folder, ASIOSDK. That folder becomes the destination.
    $unpacked = Join-Path $work "unpacked"
    Expand-Archive -LiteralPath $zip -DestinationPath $unpacked
    $root = Join-Path $unpacked "ASIOSDK"
    foreach ($needed in @("LICENSE.txt", "common\asio.h", "common\asiosys.h", "host\asiodrivers.h", "host\pc\asiolist.h")) {
        if (-not (Test-Path -LiteralPath (Join-Path $root $needed))) {
            throw "The ASIO SDK zip has no ASIOSDK\$needed. Its layout is not the one the build expects."
        }
    }
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
    # Copied, not moved: on GitHub's runners the temp folder and RUNNER_TEMP are on
    # different drives, and Move-Item cannot move a folder across drives.
    Get-ChildItem -LiteralPath $root -Force | Copy-Item -Destination $Destination -Recurse
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}

# asio-sys puts host, common and host/pc on the include path, but the 2.3.5
# headers also include "host/pc/asiolist.h" and "common/iasiodrv.h", which
# start at the SDK's own root. The C++ compiler and libclang both read INCLUDE.
$include = "$Destination;$env:INCLUDE"
$env:CPAL_ASIO_DIR = $Destination
$env:INCLUDE = $include
if ($env:GITHUB_ENV) {
    # AppendAllText writes UTF-8 without a BOM, which Windows PowerShell's own
    # -Encoding utf8 does not.
    [System.IO.File]::AppendAllText($env:GITHUB_ENV, "CPAL_ASIO_DIR=$Destination`nINCLUDE=$include`n")
}
Write-Host "ASIO SDK ready in $Destination"
