<#
.SYNOPSIS
  Tests for scripts/ci/fetch-asio-sdk.ps1 (#1448).

.DESCRIPTION
  What matters is that a dead link or a wrong file stops the build, with
  nothing unpacked and no variable set for the later steps. Each case runs the
  script in its own process with a throwaway folder and its own GITHUB_ENV
  file, and uses file:// or 127.0.0.1 addresses, so nothing is downloaded.

  The case where everything is right needs the real SDK, which is not in the
  repository. Pass a local copy with -SdkZip to run it. In CI,
  windows-asio-sdk-check.yml covers it with the real download instead.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File tests/ci/test_fetch_asio_sdk_ps1.ps1 -SdkZip C:\sdk\asio.zip
#>
param([string]$SdkZip)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$Fetch = Join-Path $Repo "scripts\ci\fetch-asio-sdk.ps1"
$Sandbox = Join-Path ([System.IO.Path]::GetTempPath()) ("asio-sdk-test-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Sandbox | Out-Null

$script:Pass = 0
$script:Fail = 0
function Check([string]$Name, [bool]$Ok, [string]$Detail = "") {
    if ($Ok) { $script:Pass++; Write-Host "PASS  $Name" }
    else { $script:Fail++; Write-Host "FAIL  $Name  -- $Detail" }
}

# Runs the script with its own temp folder, and returns what it left behind.
function Invoke-Fetch([string]$Name, [string]$Url, [string]$Destination) {
    $dir = Join-Path $Sandbox $Name
    $temp = Join-Path $dir "temp"
    New-Item -ItemType Directory -Force -Path $temp | Out-Null
    $envFile = Join-Path $dir "github_env"
    [System.IO.File]::WriteAllText($envFile, "")
    if (-not $Destination) { $Destination = Join-Path $dir "sdk" }

    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = "powershell.exe"
    $info.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$Fetch`" -Destination `"$Destination`" -Url `"$Url`""
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.EnvironmentVariables["TEMP"] = $temp
    $info.EnvironmentVariables["TMP"] = $temp
    $info.EnvironmentVariables["GITHUB_ENV"] = $envFile
    $info.EnvironmentVariables["INCLUDE"] = "C:\already\here"
    $process = [System.Diagnostics.Process]::Start($info)
    $errors = $process.StandardError.ReadToEndAsync()
    $output = $process.StandardOutput.ReadToEnd()
    $process.WaitForExit()

    # The console wraps an error message, so compare with the whitespace out.
    [pscustomobject]@{
        Code        = $process.ExitCode
        Text        = ($output + $errors.Result) -replace '\s', ''
        Destination = $Destination
        Env         = [System.IO.File]::ReadAllText($envFile)
        Leftovers   = @(Get-ChildItem -LiteralPath $temp -Force -Filter "asio-sdk-fetch-*")
    }
}

function Check-Refused([string]$Name, $Run, [string[]]$Says) {
    Check "${Name}: fails" ($Run.Code -ne 0) "exit code $($Run.Code)"
    foreach ($text in $Says) {
        Check "${Name}: says '$text'" ($Run.Text.Contains(($text -replace '\s', ''))) $Run.Text
    }
    Check "${Name}: sets nothing for later steps" ($Run.Env -eq "") $Run.Env
    Check "${Name}: leaves no temporary files" ($Run.Leftovers.Count -eq 0) "$($Run.Leftovers)"
}

try {
    # A dead link: the file is not there, and a server that answers 404.
    $missing = "file:///" + ((Join-Path $Sandbox "missing.zip") -replace '\\', '/')
    $run = Invoke-Fetch "missing" $missing
    Check-Refused "missing file" $run @("The ASIO SDK download failed", $missing)
    Check "missing file: unpacks nothing" (-not (Test-Path -LiteralPath $run.Destination))

    $listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback), 0
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $server = [powershell]::Create().AddScript({
        param($listener)
        $body = "<html>Not found</html>"
        $reply = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 404 Not Found`r`nContent-Length: $($body.Length)`r`nConnection: close`r`n`r`n$body")
        while ($true) {
            $client = $listener.AcceptTcpClient()
            $stream = $client.GetStream()
            [void]$stream.Read((New-Object byte[] 4096), 0, 4096)
            $stream.Write($reply, 0, $reply.Length)
            $client.Close()
        }
    }).AddArgument($listener)
    [void]$server.BeginInvoke()
    try {
        $run = Invoke-Fetch "http404" "http://127.0.0.1:$port/ASIO-SDK.zip"
    } finally {
        $listener.Stop()
        $server.Dispose()
    }
    Check-Refused "404" $run @("The ASIO SDK download failed", "404")
    Check "404: unpacks nothing" (-not (Test-Path -LiteralPath $run.Destination))

    # A real zip with the right layout and the wrong content: only the hash
    # can tell it from the reviewed SDK.
    $fake = Join-Path $Sandbox "fake\ASIOSDK"
    foreach ($file in @("LICENSE.txt", "common\asio.h", "common\asiosys.h", "host\asiodrivers.h", "host\pc\asiolist.h")) {
        $path = Join-Path $fake $file
        New-Item -ItemType Directory -Force -Path (Split-Path $path) | Out-Null
        Set-Content -LiteralPath $path -Value "not the SDK"
    }
    $fakeZip = Join-Path $Sandbox "fake.zip"
    Compress-Archive -Path $fake -DestinationPath $fakeZip
    $fakeUrl = "file:///" + ($fakeZip -replace '\\', '/')
    $run = Invoke-Fetch "wronghash" $fakeUrl
    Check-Refused "wrong hash" $run @(
        "is not the reviewed file",
        (Get-FileHash -LiteralPath $fakeZip -Algorithm SHA256).Hash.ToLowerInvariant())
    Check "wrong hash: unpacks nothing" (-not (Test-Path -LiteralPath $run.Destination))

    # Never into the repository, and never on top of other files.
    $inRepo = Join-Path $Repo "asio-sdk-test-destination"
    $run = Invoke-Fetch "inrepo" $fakeUrl $inRepo
    Check-Refused "inside the repository" $run @("must never be committed")
    Check "inside the repository: unpacks nothing" (-not (Test-Path -LiteralPath $inRepo))

    $used = Join-Path $Sandbox "used"
    New-Item -ItemType Directory -Path $used | Out-Null
    Set-Content -LiteralPath (Join-Path $used "asio.h") -Value "someone else's"
    $run = Invoke-Fetch "notempty" $fakeUrl $used
    Check-Refused "folder in use" $run @("is not empty")
    Check "folder in use: left as it was" (@(Get-ChildItem -LiteralPath $used).Count -eq 1)

    # The other half of "never its own download": without this script, Cargo
    # hands asio-sys a folder that does not exist. force would override the
    # folder this script sets.
    $cargoConfig = Get-Content -Raw (Join-Path $Repo "desktop\src-tauri\.cargo\config.toml")
    $match = [regex]::Match($cargoConfig, '(?m)^CPAL_ASIO_DIR = \{ value = "([^"]+)", relative = true \}\s*$')
    Check "Cargo guard: CPAL_ASIO_DIR has a default, without force" $match.Success
    Check "Cargo guard: that folder does not exist" ($match.Success -and
        -not (Test-Path -LiteralPath (Join-Path $Repo "desktop\src-tauri\$($match.Groups[1].Value)")))

    if ($SdkZip) {
        $sdkUrl = "file:///" + ((Resolve-Path $SdkZip).Path -replace '\\', '/')
        $run = Invoke-Fetch "good" $sdkUrl
        Check "reviewed SDK: succeeds" ($run.Code -eq 0) $run.Text
        Check "reviewed SDK: unpacked without the outer folder" (Test-Path -LiteralPath (Join-Path $run.Destination "common\asio.h"))
        Check "reviewed SDK: later steps get both variables" (
            $run.Env -eq "CPAL_ASIO_DIR=$($run.Destination)`nINCLUDE=$($run.Destination);C:\already\here`n") $run.Env
        Check "reviewed SDK: leaves no temporary files" ($run.Leftovers.Count -eq 0) "$($run.Leftovers)"
    } else {
        Write-Host "SKIP  reviewed SDK (pass -SdkZip to run it)"
    }
} finally {
    Remove-Item -LiteralPath $Sandbox -Recurse -Force
}

Write-Host ""
Write-Host "$script:Pass/$($script:Pass + $script:Fail) checks passed"
if ($script:Fail -gt 0) { exit 1 }
