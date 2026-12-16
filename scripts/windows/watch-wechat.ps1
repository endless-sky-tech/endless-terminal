[CmdletBinding()]
param(
    [ValidateRange(0, 65535)]
    [int] $Port = 0,
    [string] $SourceApp = $env:ENDLESST_WECHAT_SOURCE_APP,
    [switch] $Once,
    [switch] $SelfTest
)

$ErrorActionPreference = 'Stop'
if ($Port -eq 0) {
    $Port = if ($env:ENDLESST_WECHAT_RELAY_PORT) { [int]$env:ENDLESST_WECHAT_RELAY_PORT } else { 17346 }
}
if ($Port -lt 1 -or $Port -gt 65535) { throw 'Invalid WeChat inbox port' }
if ([string]::IsNullOrWhiteSpace($SourceApp)) { $SourceApp = 'WeChat' }
$SourceApp = $SourceApp.Trim()
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$references = @(
    [Windows.Automation.AutomationElement].Assembly.Location
    [Windows.Automation.TreeScope].Assembly.Location
    [Windows.Rect].Assembly.Location
    'System.dll'
    'System.Core.dll'
    'System.Windows.Forms.dll'
)
$sources = @('WeChatActivity.cs', 'WeChatTaskbarActivity.cs') | ForEach-Object { Join-Path $PSScriptRoot $_ }
Add-Type -Path $sources -ReferencedAssemblies $references

if ($SelfTest) {
    [Endlesst.WeChatActivity]::SelfTest()
    '{"state":"self_test_passed"}'
    return
}
$monitor = [Endlesst.WeChatActivity]::new()
if ($Once) {
    $taskbar = [Endlesst.WeChatTaskbarActivity]::new()
    try {
        $snapshot = $monitor.Poll()
        $null = $taskbar.Poll()
        @{ state = $snapshot.State; sessions = $snapshot.Rows; taskbarHook = $taskbar.HookRegistered
            taskbarAttention = $taskbar.AttentionRequested } | ConvertTo-Json -Compress
    } finally {
        $taskbar.Dispose()
    }
    return
}

$token = $env:ENDLESST_WECHAT_RELAY_TOKEN
if (!$token -or $token.Length -gt 1024 -or $token -notmatch '^[A-Za-z0-9._~+/-]+=*$') {
    throw 'Set ENDLESST_WECHAT_RELAY_TOKEN to the Windows Terminal inbox credential'
}
$url = "http://127.0.0.1:$Port/wechat"
$headers = @{ Authorization = "Bearer $token" }
$mutex = [Threading.Mutex]::new($false, "Local\Endlesst.WeChatWatch.$Port")
$locked = $false
$taskbar = $null
try {
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'The WeChat watcher is already running for this port' }

    $taskbar = [Endlesst.WeChatTaskbarActivity]::new()
    @{ state = 'taskbar_observer_started'; hookRegistered = $taskbar.HookRegistered } | ConvertTo-Json -Compress
    $state = ''
    $sendState = ''
    $pending = $null
    $changedWhilePending = $false
    $retryAfter = [DateTime]::MinValue
    $nextScan = [DateTime]::MinValue
    $lastSignal = [DateTime]::MinValue
    while ($true) {
        $signal = $taskbar.Poll()
        $now = [DateTime]::UtcNow
        if ($now -ge $nextScan) {
            $snapshot = $monitor.Poll()
            if ($snapshot.State -ne $state) {
                $state = $snapshot.State
                @{ state = $state; sessions = $snapshot.Rows } | ConvertTo-Json -Compress
            }
            if (!$signal -and $snapshot.Changed) { $signal = 'session_activity' }
            $nextScan = $now.AddMilliseconds($(if ($state -eq 'watching') { 1200 } else { 5000 }))
        }
        if ($signal -and ($now - $lastSignal).TotalSeconds -ge 2) {
            $lastSignal = $now
            $changedWhilePending = $true
            @{ state = $signal } | ConvertTo-Json -Compress
        }
        if (!$pending -and $changedWhilePending) {
            # 重试复用投递 ID，事件仅含通知来源和时间。
            $id = [Guid]::NewGuid().ToString('N')
            $pending = @{ eventType = 'notification.added'; deliveryId = $id; id = $id
                app = $SourceApp; createdAt = [DateTime]::UtcNow.ToString('o') }
            $changedWhilePending = $false
        }
        if ($pending -and $now -ge $retryAfter) {
            $nextState = 'inbox_unavailable'
            try {
                $request = @{ Uri = $url; Method = 'Post'; Headers = $headers; ContentType = 'application/json'
                    Body = $pending | ConvertTo-Json -Compress; TimeoutSec = 3; MaximumRedirection = 0 }
                $reply = Invoke-RestMethod @request
                if ($reply.state -in @('queued', 'duplicate')) {
                    @{ state = $reply.state; deliveryId = $pending.deliveryId } | ConvertTo-Json -Compress
                    $pending = $null
                    $nextState = ''
                } elseif ($reply.state -eq 'ignored_source') { $nextState = 'source_mismatch' }
            } catch {
                if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) { $nextState = 'inbox_auth_failed' }
            }
            if ($nextState -and $nextState -ne $sendState) { @{ state = $nextState } | ConvertTo-Json -Compress }
            $sendState = $nextState
            $retryAfter = if ($nextState) { [DateTime]::UtcNow.AddSeconds(1) } else { [DateTime]::MinValue }
        }
        Start-Sleep -Milliseconds 300
    }
} finally {
    if ($taskbar) { $taskbar.Dispose() }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
