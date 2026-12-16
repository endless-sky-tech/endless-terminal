# 独立 Windows x64 CLI 安装器，不需要 Node.js/npm。
[CmdletBinding()]
param(
    [string]$Version = $(if ($env:ENDLESST_CLI_VERSION) { $env:ENDLESST_CLI_VERSION } elseif ('__ENDLESST_INSTALL_VERSION__' -notmatch '^__') { '__ENDLESST_INSTALL_VERSION__' } else { 'latest' }),
    [string]$Package = $env:ENDLESST_CLI_PACKAGE,
    [string]$Prefix = $(if ($env:ENDLESST_CLI_PREFIX) { $env:ENDLESST_CLI_PREFIX } else { Join-Path $env:LOCALAPPDATA 'endlesst-cli' }),
    [switch]$Skill, [switch]$Uninstall, [switch]$DryRun, [switch]$Help
)
$ErrorActionPreference = 'Stop'
if ($Help) { Write-Host 'install.ps1 [-Version <version|latest>] [-Package <exe>] [-Prefix <directory>] [-Skill] [-Uninstall] [-DryRun]'; return }
if (-not $Prefix) { throw 'Empty install prefix' }
if ($Version -ne 'latest' -and $Version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { throw 'Invalid release version' }
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'Standalone CLI supports Windows x64' }
$target = Join-Path $Prefix 'endlesst-cli.exe'
if ($Uninstall) {
    if (-not $DryRun -and (Test-Path $target)) { Remove-Item $target }
    Write-Host "Removed CLI executable: $target (config and Skill preserved)"
    return
}
$base = $(if ($env:ENDLESST_RELEASE_BASE) { $env:ENDLESST_RELEASE_BASE } else { 'https://github.com/endless-sky-tech/endlesst-releases/releases' }).TrimEnd('/')
function Assert-SecureUrl([string]$value) {
    $uri = [Uri]$value
    if ($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and $uri.Host -in @('127.0.0.1', 'localhost', '[::1]'))) { throw 'Release channel must use https (http allowed only on loopback)' }
}
Assert-SecureUrl $base
$file = if ($Version -eq 'latest') { 'endlesst-cli-windows-x64.exe' } else { "endlesst-cli-$Version-windows-x64.exe" }
$url = if ($Version -eq 'latest') { "$base/latest/download/$file" } else { "$base/download/v$Version/$file" }
if ($DryRun) { Write-Host "Verify SHA-256 and install $(if ($Package) { $Package } else { $url }) into $target"; return }
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
New-Item -ItemType Directory -Force -Path $Prefix | Out-Null
$stage = Join-Path $Prefix ('.endlesst-cli-install-' + [Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $stage | Out-Null
$candidate = Join-Path $stage 'endlesst-cli.exe'
$checksum = Join-Path $stage 'checksum'
$backup = $null
function Download([string]$address, [string]$destination, [long]$limit) {
    Assert-SecureUrl $address
    # 手动跟随重定向，每次检查协议并限制下载大小。
    for ($redirect = 0; $redirect -lt 8; $redirect++) {
        $request = [Net.HttpWebRequest]::Create($address)
        $request.AllowAutoRedirect = $false
        $request.Timeout = 300000
        $request.ReadWriteTimeout = 300000
        $response = $request.GetResponse()
        try {
            $status = [int]$response.StatusCode
            if ($status -ge 300 -and $status -lt 400) {
                $address = ([Uri]::new([Uri]$address, $response.Headers['Location'])).AbsoluteUri
                Assert-SecureUrl $address
                continue
            }
            if ($status -ne 200) { throw "Download failed: HTTP $status" }
            $input = $response.GetResponseStream()
            $output = [IO.File]::Create($destination)
            try {
                $buffer = New-Object byte[] 65536
                $size = 0L
                while (($count = $input.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    $size += $count
                    if ($size -gt $limit) { throw 'Download exceeds size limit' }
                    $output.Write($buffer, 0, $count)
                }
            } finally { $output.Dispose(); $input.Dispose() }
            return
        } finally { $response.Close() }
    }
    throw 'Too many download redirects'
}
try {
    if ($Package) {
        Copy-Item -LiteralPath $Package -Destination $candidate
        Copy-Item -LiteralPath "$Package.sha256" -Destination $checksum
    } else {
        Download $url $candidate 268435456
        Download "$url.sha256" $checksum 1024
    }
    $expected = ((Get-Content -LiteralPath $checksum -Raw).Trim() -split '\s+')[0]
    if ($expected -notmatch '^[0-9a-f]{64}$') { throw 'Invalid SHA-256 file' }
    if ((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) { throw 'SHA-256 mismatch; current CLI preserved' }
    $installed = (& $candidate --version).Trim()
    if ($LASTEXITCODE -ne 0 -or $installed -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { throw 'Cannot run candidate executable; current CLI preserved' }
    if ($Version -ne 'latest' -and $installed -ne $Version) { throw 'Candidate version mismatch; current CLI preserved' }
    if (Test-Path -LiteralPath $target) {
        $backup = Join-Path $Prefix ('.endlesst-cli-previous-' + [Guid]::NewGuid().ToString() + '.exe')
        Move-Item -LiteralPath $target -Destination $backup
    }
    try { Move-Item -LiteralPath $candidate -Destination $target }
    catch { if ($backup) { Move-Item -LiteralPath $backup -Destination $target }; throw }
    if ($backup) { Remove-Item -LiteralPath $backup -ErrorAction SilentlyContinue }
    Write-Host "Installed endlesst-cli $installed`: $target"
    $command = Get-Command endlesst-cli -ErrorAction SilentlyContinue
    if (-not $command -or [IO.Path]::GetFullPath($command.Source) -ne [IO.Path]::GetFullPath($target)) { Write-Host "Add $Prefix at the beginning of PATH or use $target" }
    if ($Skill -or $env:ENDLESST_CLI_SKILL -eq '1') { & $target skill install; if ($LASTEXITCODE -ne 0) { Write-Warning 'Skill installation failed; retry endlesst-cli skill install' } }
    Write-Host 'Next: endlesst-cli --help'
    Write-Host 'Update: endlesst-cli update'
} finally { Remove-Item -LiteralPath $stage -Recurse -Force }
