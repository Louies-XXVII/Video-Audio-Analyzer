param([switch]$VerifyLifecycle, [switch]$InstalledLocal, [int]$LocalPort)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
. (Join-Path $PSScriptRoot 'Video-Analysis-Settings.ps1')
. (Join-Path $PSScriptRoot 'Video-Analysis-LocalFile.ps1')
$script:installedLocal = [bool]$InstalledLocal
$script:localPort = $LocalPort
$script:localService = [hashtable]::Synchronized(@{ Process = $null })
$script:tunnelExe = if (!$InstalledLocal) { (Resolve-Path -LiteralPath (Join-Path (Split-Path $PSScriptRoot) 'openai-tunnel-client-0.0.21\tunnel-client.exe')).Path }
$script:gatewayPath = (Join-Path $PSScriptRoot 'server.mjs') -replace '\\','/'
$script:launcher = Join-Path $PSScriptRoot 'connect-tunnel.ps1'
$script:statusPath = Join-Path ([IO.Path]::GetTempPath()) 'video-analysis-monitor.json'
$script:legacyStatusPath = if (!$InstalledLocal) {
    Join-Path ([IO.Path]::GetTempPath()) 'video-analysis-monitor-1cb7e8139d714068a51f462393553cff.json'
}
$script:gatewayStatusPath = $null
$script:activeCacheDirectory = ''
$script:healthFile = Join-Path $PSScriptRoot 'tunnel-health.url'
$script:launchProcess = $null
$script:videoGateway = $null
$script:closing = $false
$script:startingSince = $null
$script:monitorModalOpen = $false
$script:authorizationGateway = $null
$script:latestMonitorState = $null
$script:seenAuthorizationRequests = [Collections.Generic.HashSet[string]]::new()
$handler = [Net.Http.HttpClientHandler]::new()
$handler.UseProxy = $false
$handler.AllowAutoRedirect = $false
$script:http = [Net.Http.HttpClient]::new($handler)
$script:http.Timeout = [timespan]::FromMilliseconds(750)

function Get-VideoTunnel {
    if ($script:installedLocal) { return }
    $found = @(Get-CimInstance Win32_Process -Filter "Name = 'tunnel-client.exe'" | Where-Object {
        $_.ExecutablePath -eq $script:tunnelExe -and $_.CommandLine -match '--profile\s+public-video(?:\s|$)'
    })
    if ($found.Count -gt 1) { throw '发现多个视频分析隧道，请先确认实例。' }
    if ($found.Count -eq 1) { return $found[0] }
}

function Start-VideoService([switch]$TunnelChecked) {
    if ((!$TunnelChecked -and (Get-VideoTunnel)) -or ($script:launchProcess -and !$script:launchProcess.HasExited)) { return }
    if ($script:installedLocal) {
        $port = $script:localPort
        if (!$port) { $port = (Invoke-VideoMonitorConfig 'launcher.get').settings.localPort }
        if ($port -eq 0) { return } # HTTP disabled. The stdio launcher is independent.
        if ($port -lt 1024 -or $port -gt 65535) { throw '请在设置中选择 1024 到 65535 的本地 MCP 端口。' }
        $root = Split-Path -Parent $PSScriptRoot
        $startInfo = [Diagnostics.ProcessStartInfo]::new($env:VIDEO_MCP_NODE)
        $startInfo.WorkingDirectory = $root
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        foreach ($argument in @((Join-Path $root 'Start-VideoMCP.mjs'),'--http',[string]$port)) {
            $startInfo.ArgumentList.Add($argument)
        }
        if ($script:launchProcess) { $script:launchProcess.Dispose() }
        $script:launchProcess = [Diagnostics.Process]::Start($startInfo)
        $script:localService.Process = $script:launchProcess
        $script:startingSince = [DateTimeOffset]::UtcNow
        return
    }
    if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'runtime-key.dpapi') -PathType Leaf)) {
        throw '找不到运行密钥。请在监视器设置中选择「重新配置隧道密钥」。'
    }
    $startInfo = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
    $startInfo.WorkingDirectory = $PSScriptRoot
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    foreach ($argument in @('-NoLogo','-NoProfile','-NonInteractive','-File',$script:launcher)) {
        $startInfo.ArgumentList.Add($argument)
    }
    $startInfo.Environment['VIDEO_ANALYSIS_MONITOR_STATUS'] = $script:statusPath
    $script:launchProcess = [Diagnostics.Process]::Start($startInfo)
    $script:startingSince = [DateTimeOffset]::UtcNow
    $script:videoGateway = $null
}

function Read-Metrics($Tunnel) {
    if (!$Tunnel -or !(Test-Path -LiteralPath $script:healthFile -PathType Leaf)) { return }
    try {
        $url = [uri](Get-Content -LiteralPath $script:healthFile -Raw).Trim()
        if ($url.IsLoopback -and $url.Scheme -eq 'http') {
            $script:http.GetStringAsync([uri]::new($url, '/metrics')).GetAwaiter().GetResult()
        }
    } catch {}
}

function Read-Metric($Metrics, $Name) {
    if (!$Metrics) { return }
    $pattern = '(?m)^' + [regex]::Escape($Name) + '(?:\{[^\r\n]*\})?[ \t]+([0-9.eE+-]+)[ \t]*\r?$'
    foreach ($row in [regex]::Matches($Metrics, $pattern)) {
        [double]::Parse($row.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture)
    }
}

function Read-MonitorSnapshot($Gateway, [string]$Path) {
    if (!$Gateway -or !$Path) { return }
    try {
        $file = Get-Item -LiteralPath $Path -ErrorAction Stop
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            $file.Length -gt 262144) { return }
        $data = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
        $age = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $data.updatedAt
        if ($data.pid -eq $Gateway.ProcessId -and $age -ge 0 -and $age -le 8000) { return $data }
    } catch {}
}

function Read-Jobs($Gateway) {
    if (!$Gateway) { return }
    $paths = @($script:statusPath, $script:gatewayStatusPath, $script:legacyStatusPath) |
        Where-Object { $_ } | Select-Object -Unique
    foreach ($path in $paths) {
        $data = Read-MonitorSnapshot $Gateway $path
        if ($data) {
            $script:gatewayStatusPath = $path
            $script:activeCacheDirectory = if ($data.cacheDirectory -is [string]) { $data.cacheDirectory } else { '' }
            return $data
        }
    }
    # A gateway started by an older monitor still writes to its random status filename.
    $legacyFiles = Get-ChildItem -LiteralPath ([IO.Path]::GetTempPath()) -Filter 'video-analysis-monitor-*.json' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^video-analysis-monitor-[0-9a-f]{32}\.json$' -and $_.FullName -notin $paths }
    foreach ($file in $legacyFiles) {
        $data = Read-MonitorSnapshot $Gateway $file.FullName
        if ($data) {
            $script:gatewayStatusPath = $file.FullName
            $script:activeCacheDirectory = ''
            return $data
        }
    }
}

function Read-AuthorizationRequests($Gateway) {
    $paths = @($script:gatewayStatusPath, $script:statusPath, $script:legacyStatusPath) |
        Where-Object { $_ } | Select-Object -Unique
    foreach ($status in $paths) {
        $path = [IO.Path]::ChangeExtension($status, '.auth.json')
        $data = Read-MonitorSnapshot $Gateway $path
        if ($data) { return $data.requests }
    }
}

function Get-LocalMcpAddress($Snapshot) {
    $port = $Snapshot.httpPort
    if (($port -is [long] -or $port -is [int]) -and $port -ge 1024 -and $port -le 65535) {
        "http://127.0.0.1:$port/mcp"
    }
}

function Open-MonitorSettings($Window, [string]$PrefillUrl, [bool]$ServiceActive) {
    try {
        Show-VideoAnalysisSettings $Window $PrefillUrl $ServiceActive $script:activeCacheDirectory {
            Get-LocalMcpAddress $script:latestMonitorState.Snapshot
        }
    }
    catch { [void][Windows.Forms.MessageBox]::Show($Window,$_.Exception.Message,'无法打开设置','OK','Warning') }
}

function Show-NextAuthorizationNotice($Window, $Gateway, $Requests) {
    if (!$Gateway -or $script:monitorModalOpen -or !$Window.Visible) { return }
    $instance = "$($Gateway.ProcessId)/$($Gateway.CreationDate)"
    if ($script:authorizationGateway -ne $instance) {
        $script:authorizationGateway = $instance
        $script:seenAuthorizationRequests.Clear()
    }
    foreach ($request in $Requests) {
        if ($request.id -isnot [string] -or !$request.id -or $request.url -isnot [string] -or
            $request.url.Length -gt 8192) { continue }
        $url = $null
        if (!([uri]::TryCreate($request.url, 'Absolute', [ref]$url)) -or $url.Scheme -ne 'https' -or
            $url.UserInfo -or !$url.IdnHost) { continue }
        if ($script:seenAuthorizationRequests.Contains($request.id)) { continue }
        $script:monitorModalOpen = $true
        try {
            $notice = [Windows.Forms.TaskDialogPage]::new()
            $notice.Caption = '视频分析监视器'
            $notice.Heading = '需要网站授权'
            $notice.Text = "$($url.IdnHost) 要求登录后才能读取这条视频。打开设置后，原视频链接会自动填入。"
            $notice.AllowCancel = $true
            $openSettings = [Windows.Forms.TaskDialogButton]::new('打开设置',$true,$true)
            $later = [Windows.Forms.TaskDialogButton]::new('稍后',$true,$true)
            $notice.Buttons.Add($openSettings)
            $notice.Buttons.Add($later)
            $notice.DefaultButton = $later
            $choice = [Windows.Forms.TaskDialog]::ShowDialog($Window,$notice,'CenterOwner')
            [void]$script:seenAuthorizationRequests.Add($request.id)
            if ($choice -eq $openSettings) {
                Open-MonitorSettings $Window $request.url $true
            }
        } finally { $script:monitorModalOpen = $false }
        return
    }
}

function Get-ServiceState {
    if ($script:installedLocal) {
        $process = $script:localService.Process
        $gateway = if ($process -and !$process.HasExited) {
            [pscustomobject]@{ ProcessId=$process.Id; CreationDate=$process.StartTime }
        }
        $snapshot = Read-MonitorSnapshot $gateway $script:statusPath
        return [pscustomobject]@{
            Tunnel=$gateway; Gateway=$gateway; Online=($snapshot.httpPort -ge 1024)
            Snapshot=$snapshot; Worker=$null; Busy=($snapshot.jobs.Count -gt 0); Known=($null -ne $snapshot)
            Starting=($null -ne $gateway -and !$snapshot); CacheDirectory=$snapshot.cacheDirectory
            AuthorizationRequests=@(Read-AuthorizationRequests $gateway)
        }
    }
    $tunnel = Get-VideoTunnel
    $gateway = if ($tunnel) {
        Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $tunnel.ProcessId) | Where-Object {
            $_.Name -eq 'node.exe' -and ($_.CommandLine -replace '\\','/') -match [regex]::Escape($script:gatewayPath)
        } | Select-Object -First 1
    }
    if ($gateway) { $script:videoGateway = $gateway }
    $metrics = Read-Metrics $tunnel
    $activity = @((Read-Metric $metrics 'commands_queue_length'); (Read-Metric $metrics 'dispatcher_worker_pool_occupancy'))
    $online = @(Read-Metric $metrics 'commands_poll_last_successful_timestamp_seconds' | Where-Object {
        $_ -gt ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - 65)
    }).Count -gt 0
    $snapshot = Read-Jobs $gateway
    $worker = if ($gateway -and !$snapshot) {
        Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $gateway.ProcessId) |
            Where-Object Name -In @('node.exe','ffmpeg.exe','ffprobe.exe','yt-dlp.exe','deno.exe') |
            Select-Object -First 1
    }
    [pscustomobject]@{
        Tunnel=$tunnel; Gateway=$gateway; Online=$online; Snapshot=$snapshot; Worker=$worker
        Busy=(@($activity | Where-Object { $_ -gt 0 }).Count -gt 0)
        Known=($null -ne $snapshot -and $activity.Count -ge 2)
        Starting=($null -ne $script:launchProcess -and !$script:launchProcess.HasExited)
        CacheDirectory=$script:activeCacheDirectory
        AuthorizationRequests=@(Read-AuthorizationRequests $gateway)
    }
}

function New-VideoMonitorStateReader {
    $session = [Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
    foreach ($name in 'Get-VideoTunnel','Read-Metrics','Read-Metric','Read-MonitorSnapshot','Read-Jobs',
            'Read-AuthorizationRequests','Get-ServiceState') {
        $definition = (Get-Command -Name $name -CommandType Function).Definition
        $session.Commands.Add([Management.Automation.Runspaces.SessionStateFunctionEntry]::new($name,$definition))
    }
    foreach ($name in 'http','tunnelExe','gatewayPath','statusPath','legacyStatusPath','healthFile',
            'gatewayStatusPath','activeCacheDirectory','installedLocal','localService') {
        $value = Get-Variable -Name $name -Scope Script -ValueOnly
        $session.Variables.Add([Management.Automation.Runspaces.SessionStateVariableEntry]::new($name,$value,''))
    }
    $runspace = [runspacefactory]::CreateRunspace($session)
    try { $runspace.Open() }
    catch { $runspace.Dispose(); throw }
    return @{ Runspace = $runspace; Pipeline = $null; Pending = $null }
}

function Start-VideoMonitorStateRead($Reader) {
    if ($Reader.Pending) { return }
    $pipeline = [powershell]::Create()
    try {
        $pipeline.Runspace = $Reader.Runspace
        [void]$pipeline.AddScript('$ErrorActionPreference = "Stop"; Get-ServiceState')
        $Reader.Pending = $pipeline.BeginInvoke()
        $Reader.Pipeline = $pipeline
    } catch {
        $pipeline.Dispose()
        throw
    }
}

function Receive-VideoMonitorState($Reader) {
    if (!$Reader.Pending -or !$Reader.Pending.IsCompleted) { return }
    try {
        $states = $Reader.Pipeline.EndInvoke($Reader.Pending)
        if ($states.Count -ne 1) { throw '无法读取进程状态。' }
        return $states[0]
    } finally {
        $Reader.Pipeline.Dispose()
        $Reader.Pipeline = $null
        $Reader.Pending = $null
    }
}

function Stop-ProcessTree($OwnedProcessId) {
    $startInfo = [Diagnostics.ProcessStartInfo]::new(
        (Join-Path $env:SystemRoot 'System32\taskkill.exe'), "/PID $OwnedProcessId /T /F")
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $process = [Diagnostics.Process]::Start($startInfo)
    try { $process.WaitForExit() } finally { $process.Dispose() }
}

function Stop-VideoService {
    if ($script:installedLocal) {
        if ($script:launchProcess -and !$script:launchProcess.HasExited) {
            $script:launchProcess.Kill($true)
            if (!$script:launchProcess.WaitForExit(5000)) { throw '本地 MCP 服务仍在运行，请稍后重试。' }
        }
        $script:localService.Process = $null
        return
    }
    if ($script:launchProcess -and !$script:launchProcess.HasExited) {
        Stop-ProcessTree $script:launchProcess.Id
    }
    $tunnel = Get-VideoTunnel
    if ($tunnel) { Stop-ProcessTree $tunnel.ProcessId }
    Start-Sleep -Milliseconds 250
    if ($script:videoGateway) {
        $process = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $script:videoGateway.ProcessId)
        if ($process -and $process.CreationDate -eq $script:videoGateway.CreationDate -and
            ($process.CommandLine -replace '\\','/') -match [regex]::Escape($script:gatewayPath)) {
            Stop-ProcessTree $process.ProcessId
            $remaining = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $process.ProcessId)
            if ($remaining -and $remaining.CreationDate -eq $process.CreationDate) {
                throw '视频分析程序还在运行，请检查后再关闭监视器。'
            }
        }
    }
    if (Get-VideoTunnel) { throw '隧道还在运行，请检查后再关闭监视器。' }
    try {
        $cleanup = Invoke-VideoMonitorConfig 'cache.clear' @{
            previousCacheDirectory = $script:activeCacheDirectory
            includeTemporary = $true
        }
        if ($cleanup.failed -gt 0) { Write-Warning '部分缓存未能清理，可在设置中重试。' }
    } catch {
        Write-Warning '无法完成关闭后的缓存清理，可在设置中重试。'
    }
}

function Get-StageLabel($Stage) {
    switch ($Stage) {
        'source_preparation' { '获取或下载音视频' }
        'transcription' { '语音转写' }
        'music_transcription' { '提取音符和导出 MIDI' }
        'intact_check' { '检查原始帧' }
        'visual_profile' { '扫描与分析画面' }
        'budget_check' { '计算交付预算' }
        'keyframe_planning' { '选择关键帧' }
        'encoding' { '编码拼图' }
        'delivery' { '逐页交付画面' }
        'spectrogram' { '分析音频或交付声谱图' }
        'segment_analysis' { '分段分析' }
        'queued' { '等待处理' }
        default { '处理中' }
    }
}

function Set-VideoMonitorTaskRows($List, $Rows) {
    $cells = @(foreach ($row in $Rows) {
        $title = if ($row.title) { [string]$row.title -replace '[\r\n\t]+',' ' } else { "任务 $($row.id)" }
        $progress = if ($row.planned -gt 0) { "$($row.delivered) / $($row.planned)" } else { '—' }
        [pscustomobject]@{ Title=$title; Stage=(Get-StageLabel $row.stage); Progress=$progress }
    })
    $changed = $List.Items.Count -ne $cells.Count
    for ($i = 0; !$changed -and $i -lt $cells.Count; $i++) {
        $current = $List.Items[$i]
        $changed = $current.Text -cne $cells[$i].Title -or
            $current.SubItems[1].Text -cne $cells[$i].Stage -or $current.SubItems[2].Text -cne $cells[$i].Progress
    }
    if (!$changed) { return }
    $List.BeginUpdate()
    try {
        $List.Items.Clear()
        foreach ($row in $cells) {
            $item = [Windows.Forms.ListViewItem]::new($row.Title)
            [void]$item.SubItems.Add($row.Stage)
            [void]$item.SubItems.Add($row.Progress)
            [void]$List.Items.Add($item)
        }
    } finally { $List.EndUpdate() }
}

function Get-ShutdownWarning($State) {
    $rows = @(if ($State.Snapshot) { $State.Snapshot.jobs })
    if ($rows.Count) {
        $newline = [Environment]::NewLine
        $names = @($rows | Select-Object -First 6 | ForEach-Object {
            $name = if ($_.title) { [string]$_.title -replace '[\r\n\t]+',' ' } else { "任务 $($_.id)" }
            if ($name.Length -gt 80) { $name = $name.Substring(0,80) + '…' }
            "• $($name)（$(Get-StageLabel $_.stage)）"
        })
        return '关闭会中断正在进行的任务。' + $newline * 2 + ($names -join $newline)
    }
    if ($State.Busy -or $State.Worker) { return '关闭会中断正在处理的音视频请求。' }
    if ($State.Tunnel -and !$State.Known) { return '暂时无法确认任务状态。关闭可能中断正在进行的请求。' }
}

function Confirm-StopService($Window, $Warning) {
    $dialog = [Windows.Forms.Form]::new()
    $dialog.Text = '停止视频分析'
    $dialog.StartPosition = 'CenterParent'
    $dialog.ClientSize = [Drawing.Size]::new(500,270)
    $dialog.MinimumSize = $dialog.Size
    $dialog.Font = $Window.Font
    $dialog.ShowInTaskbar = $false
    $message = [Windows.Forms.TextBox]::new()
    $message.Dock = 'Fill'
    $message.Multiline = $true
    $message.ReadOnly = $true
    $message.ScrollBars = 'Vertical'
    $message.BorderStyle = 'None'
    $message.BackColor = [Drawing.SystemColors]::Control
    $message.Text = $Warning
    $buttons = [Windows.Forms.FlowLayoutPanel]::new()
    $buttons.FlowDirection = 'RightToLeft'
    $buttons.Dock = 'Bottom'
    $buttons.Height = 44
    $cancel = [Windows.Forms.Button]::new()
    $cancel.Text = '继续运行'
    $cancel.AutoSize = $true
    $cancel.DialogResult = 'Cancel'
    $stopNow = [Windows.Forms.Button]::new()
    $stopNow.Text = '停止服务'
    $stopNow.AutoSize = $true
    $stopNow.DialogResult = 'Yes'
    $buttons.Controls.Add($cancel)
    $buttons.Controls.Add($stopNow)
    $dialog.Padding = [Windows.Forms.Padding]::new(12)
    $dialog.Controls.Add($message)
    $dialog.Controls.Add($buttons)
    $dialog.AcceptButton = $cancel
    $dialog.CancelButton = $cancel
    $dialog.ActiveControl = $cancel
    try { return $dialog.ShowDialog($Window) -eq [Windows.Forms.DialogResult]::Yes }
    finally { $dialog.Dispose() }
}

$lockName = if ($InstalledLocal) {
    $scope = [Text.Encoding]::UTF8.GetBytes($PSScriptRoot.ToUpperInvariant())
    'Local\VideoAnalysisMCP-' + [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($scope))
} else { 'Local\CodexVideoAnalysisMonitor' }
$lock = [Threading.Mutex]::new($false, $lockName)
$haveLock = $false
try {
    try { $haveLock = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $haveLock = $true }
    if (!$haveLock) { return }
    if ($VerifyLifecycle) {
        if (Get-VideoTunnel) { throw '已有服务运行，跳过启停验证。' }
        try {
            Start-VideoService
            $until = [DateTimeOffset]::UtcNow.AddSeconds(50)
            do {
                Start-Sleep -Milliseconds 750
                $state = Get-ServiceState
                if ($state.Online -and $state.Snapshot -and $state.Gateway) { break }
            } while ([DateTimeOffset]::UtcNow -lt $until -and $state.Starting)
            if (!$state.Online -or !$state.Snapshot -or !$state.Gateway) {
                throw "启动验证失败。隧道=$([bool]$state.Tunnel)，网关=$([bool]$state.Gateway)，任务状态=$([bool]$state.Snapshot)，联网=$($state.Online)。"
            }
            [pscustomobject]@{ connected=$true; gateway=$true; taskStatus=$true; jobs=@($state.Snapshot.jobs).Count } | ConvertTo-Json -Compress
        } finally { Stop-VideoService }
        Write-Output 'Verified that the service stops.'
        return
    }

    $window = [Windows.Forms.Form]::new()
    $window.Text = '视频分析监视器'
    $window.StartPosition = 'CenterScreen'
    $window.Size = [Drawing.Size]::new(720,440)
    $window.MinimumSize = [Drawing.Size]::new(550,330)
    $window.Font = [Drawing.Font]::new('Microsoft YaHei UI',10)
    $layout = [Windows.Forms.TableLayoutPanel]::new()
    $layout.Dock = 'Fill'
    $layout.Padding = [Windows.Forms.Padding]::new(14)
    $layout.RowCount = 5
    $layout.ColumnCount = 1
    [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute',34))
    [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute',30))
    [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute',30))
    [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent',100))
    [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute',44))
    $connection = [Windows.Forms.Label]::new()
    $connection.Dock = 'Fill'
    $connection.Font = [Drawing.Font]::new($window.Font.FontFamily,15,[Drawing.FontStyle]::Bold)
    $connection.Text = '正在启动'
    $detail = [Windows.Forms.Label]::new()
    $detail.Dock = 'Fill'
    $detail.Text = '正在检查本机服务…'
    $localMcp = [Windows.Forms.Label]::new()
    $localMcp.Dock = 'Fill'
    $localMcp.Text = '本地 MCP：未监听'
    $tasks = [Windows.Forms.ListView]::new()
    $tasks.View = 'Details'
    $tasks.FullRowSelect = $true
    $tasks.Dock = 'Fill'
    [void]$tasks.Columns.Add('任务',330)
    [void]$tasks.Columns.Add('当前阶段',170)
    [void]$tasks.Columns.Add('已交付 / 计划帧数',145)
    $buttons = [Windows.Forms.FlowLayoutPanel]::new()
    $buttons.Dock = 'Fill'
    $buttons.FlowDirection = 'RightToLeft'
    $stop = [Windows.Forms.Button]::new()
    $stop.Text = '停止服务并关闭'
    $stop.AutoSize = $true
    $start = [Windows.Forms.Button]::new()
    $start.Text = '重试启动'
    $start.AutoSize = $true
    $start.Enabled = $false
    $settings = New-VideoSettingsButton '设置'
    $localFile = New-VideoSettingsButton '本地音视频'
    $buttons.Controls.Add($stop)
    $buttons.Controls.Add($start)
    $buttons.Controls.Add($settings)
    $buttons.Controls.Add($localFile)
    $layout.Controls.Add($connection,0,0)
    $layout.Controls.Add($detail,0,1)
    $layout.Controls.Add($localMcp,0,2)
    $layout.Controls.Add($tasks,0,3)
    $layout.Controls.Add($buttons,0,4)
    $window.Controls.Add($layout)

    function Paint-State($State) {
        $localMcp.Tag = $null
        if ($State) {
            $localMcp.Tag = Get-LocalMcpAddress $state.Snapshot
            $connection.Text = if ($state.Online -and $state.Gateway) { '已连接' }
                elseif ($state.Tunnel -or $state.Starting) { '正在连接' } else { '服务已停止' }
            $connection.ForeColor = if ($state.Online -and $state.Gateway) { [Drawing.Color]::DarkGreen }
                else { [Drawing.Color]::DarkSlateGray }
            $start.Enabled = !$state.Tunnel -and !$state.Starting
            $rows = @(if ($state.Snapshot) { $state.Snapshot.jobs })
            $detail.Text = if ($state.Snapshot) { "当前任务 $($rows.Count) 项" }
                elseif ($state.Worker -or $state.Busy) { '检测到正在处理的请求，任务详情暂不可用。' }
                elseif ($state.Tunnel) {
                    if ($script:installedLocal) { '正在等待本地 MCP 状态。' }
                    else { '已接入隧道，正在等待任务状态。' }
                }
                elseif ($state.Starting) { '正在启动本机服务…' }
                elseif ($script:launchProcess -and $script:launchProcess.ExitCode -ne 0) {
                    if ($script:installedLocal) { '本地服务未启动。请检查本地端口与运行环境。' }
                    else { '启动失败，请查看本机隧道日志。' }
                }
                else { '等待启动。' }
            if (!$script:installedLocal -and $state.Tunnel -and !$state.Online -and $script:startingSince -and
                ([DateTimeOffset]::UtcNow - $script:startingSince).TotalSeconds -gt 50) {
                $detail.Text = '隧道尚未联网，请检查网络或本机隧道日志。'
            }
            Set-VideoMonitorTaskRows $tasks $rows
        } else {
            $detail.Text = '无法读取进程状态。'
            $start.Enabled = $true
        }
        $localMcp.Text = if ($localMcp.Tag) { "本地 MCP：$($localMcp.Tag)" } else { '本地 MCP：未监听' }
        if ($state) {
            try { Show-NextAuthorizationNotice $window $state.Gateway $state.AuthorizationRequests } catch {}
        }
    }

    $reader = New-VideoMonitorStateReader
    $view = @{
        StartRequested = $true; CloseRequested = $false; RefreshOnClose = $false
        Resizing = $false; NextRead = [DateTimeOffset]::MinValue
    }
    $timer = [Windows.Forms.Timer]::new()
    $timer.Interval = 125
    function Complete-MonitorClose($State) {
        $view.CloseRequested = $false
        $view.StartRequested = $false
        $timer.Stop()
        try {
            if (!$State) { throw '无法读取服务状态，请稍后重试关闭。' }
            $warning = Get-ShutdownWarning $State
            if ($warning -and !(Confirm-StopService $window $warning)) { return }
            $script:closing = $true
            Stop-VideoService
            $window.Close()
        } catch {
            $script:closing = $false
            [void][Windows.Forms.MessageBox]::Show($window,$_.Exception.Message,'无法关闭服务','OK','Error')
        } finally {
            if (!$script:closing) { $timer.Start() }
        }
    }
    function Refresh-MonitorState {
        if ($script:closing -or $view.Resizing) { return }
        if ($reader.Pending -and $reader.Pending.IsCompleted) {
            $state = try { Receive-VideoMonitorState $reader } catch { $null }
            if ($state) {
                $state.Starting = $null -ne $script:launchProcess -and !$script:launchProcess.HasExited
                if ($state.Gateway) { $script:videoGateway = $state.Gateway }
                $script:activeCacheDirectory = $state.CacheDirectory
            }
            $script:latestMonitorState = $state
            if ($view.CloseRequested) {
                if (!$view.RefreshOnClose) { Complete-MonitorClose $state; return }
                $view.RefreshOnClose = $false
            } else {
                if ($view.StartRequested) {
                    $view.StartRequested = $false
                    if ($state -and !$state.Tunnel) {
                        try {
                            Start-VideoService -TunnelChecked
                            $state.Starting = $script:launchProcess -and !$script:launchProcess.HasExited
                        } catch {
                            [void][Windows.Forms.MessageBox]::Show($window,$_.Exception.Message,'启动失败','OK','Error')
                        }
                    }
                }
                Paint-State $state
            }
        }
        if (!$reader.Pending -and [DateTimeOffset]::UtcNow -ge $view.NextRead) {
            $view.NextRead = [DateTimeOffset]::UtcNow.AddMilliseconds(1500)
            try { Start-VideoMonitorStateRead $reader }
            catch {
                if ($view.CloseRequested) { Complete-MonitorClose $null }
                else { Paint-State $null }
            }
        }
    }
    $timer.Add_Tick({ Refresh-MonitorState })
    $window.Add_ResizeBegin({
        $view.Resizing = $true
        $timer.Stop()
    })
    $window.Add_ResizeEnd({
        $view.Resizing = $false
        $view.NextRead = [DateTimeOffset]::MinValue
        if (!$script:closing) { $timer.Start() }
    })
    $start.Add_Click({
        $view.StartRequested = $true
        $view.NextRead = [DateTimeOffset]::MinValue
        $start.Enabled = $false
    })
    $stop.Add_Click({ $window.Close() })
    $settings.Add_Click({
        if ($script:monitorModalOpen) { return }
        $script:monitorModalOpen = $true
        try { Open-MonitorSettings $window '' (!$start.Enabled) }
        finally { $script:monitorModalOpen = $false }
    })
    function Open-LocalVideoStaging([string]$InitialFile = '') {
        if ($script:monitorModalOpen) { return }
        $script:monitorModalOpen = $true
        try { Show-LocalVideoAnalysis $window $InitialFile }
        catch { [void][Windows.Forms.MessageBox]::Show($window,$_.Exception.Message,'无法打开本地音视频','OK','Warning') }
        finally { $script:monitorModalOpen = $false }
    }
    $localFile.Add_Click({ Open-LocalVideoStaging })
    $dragVideo = {
        param($sender,$eventArgs)
        if (!$script:monitorModalOpen -and $eventArgs.Data.GetDataPresent([Windows.Forms.DataFormats]::FileDrop)) {
            $files = @($eventArgs.Data.GetData([Windows.Forms.DataFormats]::FileDrop))
            if ($files.Count -eq 1) { $eventArgs.Effect = [Windows.Forms.DragDropEffects]::Copy }
        }
    }
    $dropVideo = {
        param($sender,$eventArgs)
        if ($eventArgs.Data.GetDataPresent([Windows.Forms.DataFormats]::FileDrop)) {
            $files = @($eventArgs.Data.GetData([Windows.Forms.DataFormats]::FileDrop))
            if ($files.Count -eq 1) { Open-LocalVideoStaging $files[0] }
        }
    }
    foreach ($target in @($window,$tasks)) {
        $target.AllowDrop = $true
        $target.Add_DragEnter($dragVideo)
        $target.Add_DragDrop($dropVideo)
    }
    $window.Add_Shown({
        $timer.Start()
        Refresh-MonitorState
    })
    $window.Add_FormClosing({
        param($sender, $eventArgs)
        if ($script:closing) { return }
        $eventArgs.Cancel = $true
        if ($view.CloseRequested) { return }
        $view.CloseRequested = $true
        $view.RefreshOnClose = [bool]$reader.Pending
        $view.NextRead = [DateTimeOffset]::MinValue
    })
    [Windows.Forms.Application]::Run($window)
} finally {
    if ($timer) { $timer.Dispose() }
    if ($reader) {
        if ($reader.Pipeline) { $reader.Pipeline.Dispose() }
        $reader.Runspace.Dispose()
    }
    if ($window) { $window.Dispose() }
    Stop-VideoMonitorConfig
    $script:http.Dispose()
    if ($haveLock) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
