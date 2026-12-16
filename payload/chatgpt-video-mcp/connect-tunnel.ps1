param([switch]$ConfigureKey, [switch]$ConfigureOnly)
$ErrorActionPreference = 'Stop'

$credentialPath = Join-Path $PSScriptRoot 'runtime-key.dpapi'
$healthUrlPath = Join-Path $PSScriptRoot 'tunnel-health.url'
$logPath = Join-Path $PSScriptRoot 'tunnel-runtime.log'
$clientExe = Join-Path (Split-Path $PSScriptRoot) 'openai-tunnel-client-0.0.21\tunnel-client.exe'

if ($ConfigureKey) {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $dialog = New-Object Windows.Forms.Form
    $dialog.Text = 'ChatGPT 视频分析私有连接'
    $dialog.Size = New-Object Drawing.Size(560, 200)
    $dialog.StartPosition = 'CenterScreen'
    $dialog.FormBorderStyle = 'FixedDialog'
    $dialog.MaximizeBox = $false
    $dialog.MinimizeBox = $false
    $dialog.TopMost = $true

    $description = New-Object Windows.Forms.Label
    $description.Location = New-Object Drawing.Point(16, 16)
    $description.Size = New-Object Drawing.Size(514, 55)
    $description.Text = "粘贴 OpenAI 隧道运行密钥。密钥应属于创建隧道的组织，并具有 Tunnels Read + Use 权限。`r`n密钥只在这台电脑加密保存。"
    $dialog.Controls.Add($description)
    $keyBox = New-Object Windows.Forms.TextBox
    $keyBox.Location = New-Object Drawing.Point(16, 78)
    $keyBox.Width = 510
    $keyBox.UseSystemPasswordChar = $true
    $dialog.Controls.Add($keyBox)

    $ok = New-Object Windows.Forms.Button
    $ok.Text = '保存并连接'
    $ok.Location = New-Object Drawing.Point(323, 118)
    $ok.AutoSize = $true
    $ok.DialogResult = 'OK'
    $dialog.Controls.Add($ok)
    $dialog.AcceptButton = $ok
    $cancel = New-Object Windows.Forms.Button
    $cancel.Text = '取消'
    $cancel.Location = New-Object Drawing.Point(451, 118)
    $cancel.DialogResult = 'Cancel'
    $dialog.Controls.Add($cancel)
    $dialog.CancelButton = $cancel
    try {
        $dialog.ActiveControl = $keyBox
        while ($dialog.ShowDialog() -eq 'OK') {
            $entered = $keyBox.Text.Trim()
            if ($entered -match '^sk-[A-Za-z0-9_-]{20,}$' -and $entered -notlike 'sk-admin-*') {
                $secure = ConvertTo-SecureString -String $entered -AsPlainText -Force
                $keyBox.Clear()
                $entered = $null
                Set-Content -LiteralPath $credentialPath -Value (ConvertFrom-SecureString $secure) -Encoding ascii
                $secure.Dispose()
                break
            }
            $entered = $null
            $keyBox.Clear()
            [void][Windows.Forms.MessageBox]::Show('请输入具备隧道使用权限的运行 API 密钥。', '请核对密钥')
        }
        if ($dialog.DialogResult -ne 'OK') { exit 0 }
    } finally {
        $keyBox.Clear()
        $dialog.Dispose()
    }
    if ($ConfigureOnly) { exit 0 }
}

if (-not (Test-Path -LiteralPath $credentialPath)) { exit 2 }

$runLock = New-Object System.Threading.Mutex($false, 'Local\CodexChatGPTPublicVideoTunnel')
try {
    try {
        $gotLock = $runLock.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
        $gotLock = $true
    }
    if (-not $gotLock) { exit 0 }
    if (Test-Path -LiteralPath $healthUrlPath) { Remove-Item -LiteralPath $healthUrlPath }
    $protectedKey = Get-Content -LiteralPath $credentialPath -Raw
    $secureKey = ConvertTo-SecureString $protectedKey.Trim()
    $env:CONTROL_PLANE_API_KEY = ([System.Net.NetworkCredential]::new('', $secureKey)).Password
    $secureKey.Dispose()
    if (!$env:VIDEO_ANALYSIS_HTTP_PORT) { $env:VIDEO_ANALYSIS_HTTP_PORT = '8788' }
    if ($env:LOCALAPPDATA) {
        $userSettingsRoot = Join-Path $env:LOCALAPPDATA 'VideoAnalysis'
        $userSettingsFile = Join-Path $userSettingsRoot 'launcher-settings.json'
        $userSettings = $null
        if (Test-Path -LiteralPath $userSettingsFile -PathType Leaf) {
            try { $userSettings = Get-Content -LiteralPath $userSettingsFile -Raw | ConvertFrom-Json } catch {}
        }
        if ($userSettings.asrEngine -in @('builtin','faster-whisper')) { $env:VIDEO_ASR_ENGINE = $userSettings.asrEngine }
        if ($userSettings.asrDenoise -is [bool]) { $env:VIDEO_ASR_DENOISE = if ($userSettings.asrDenoise) { '1' } else { '0' } }
        if ($userSettings.asrPythonPath -is [string] -and $userSettings.asrPythonPath.Trim()) {
            $env:VIDEO_ASR_PYTHON = $userSettings.asrPythonPath.Trim()
        }
        if ($null -ne $userSettings.ffmpegThreads -and
            $userSettings.ffmpegThreads.ToString() -match '^\d+$' -and [double]$userSettings.ffmpegThreads -le 256) {
            $env:VIDEO_FFMPEG_THREADS = $userSettings.ffmpegThreads.ToString()
        }
        if ($userSettings.cacheDirectory -is [string]) { $env:VIDEO_ANALYSIS_CACHE_DIR = $userSettings.cacheDirectory.Trim() }
        $localPort = $userSettings.localPort
        if (($localPort -is [long] -or $localPort -is [int]) -and
            ($localPort -eq 0 -or ($localPort -ge 1024 -and $localPort -le 65535))) {
            $env:VIDEO_ANALYSIS_HTTP_PORT = $localPort.ToString([Globalization.CultureInfo]::InvariantCulture)
        }
    }
    if (-not $env:HTTPS_PROXY) {
        $openAiEndpoint = [uri]'https://api.openai.com'
        $systemProxy = [System.Net.WebRequest]::GetSystemWebProxy()
        $resolvedProxy = $systemProxy.GetProxy($openAiEndpoint)
        if ($resolvedProxy -ne $openAiEndpoint -and $resolvedProxy.IsLoopback -and $resolvedProxy.Scheme -eq 'http') {
            $env:HTTPS_PROXY = $resolvedProxy.AbsoluteUri
        }
    }
    if (!$env:VIDEO_ANALYSIS_MONITOR_STATUS) {
        $env:VIDEO_ANALYSIS_MONITOR_STATUS = Join-Path ([IO.Path]::GetTempPath()) 'video-analysis-monitor.json'
    }
    $runArgs = @('run', '--profile', 'public-video', '--profile-dir', ('"' + (Join-Path $PSScriptRoot 'profiles') + '"'),
        '--health.url-file', ('"' + $healthUrlPath + '"'))
    $client = Start-Process -FilePath $clientExe -ArgumentList $runArgs -NoNewWindow -PassThru -Wait `
        -RedirectStandardError $logPath -RedirectStandardOutput (Join-Path $PSScriptRoot 'tunnel-stdout.log')
    exit $client.ExitCode
} finally {
    Remove-Item Env:CONTROL_PLANE_API_KEY -ErrorAction SilentlyContinue
    if ($gotLock) { $runLock.ReleaseMutex() }
    $runLock.Dispose()
}

