param(
    [switch]$VerifyLifecycle,
    [ValidateRange(0,65535)][int]$Port
)

$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$runtime = Join-Path $PSScriptRoot 'Start-VideoMCP.mjs'
$environment = & $node $runtime --monitor-environment
if ($LASTEXITCODE -ne 0) { throw '无法准备视频分析本地服务。请在终端查看启动错误。' }
foreach ($entry in ($environment | ConvertFrom-Json -AsHashtable).GetEnumerator()) {
    if ($null -eq $entry.Value) { [Environment]::SetEnvironmentVariable([string]$entry.Key,$null,'Process') }
    else { [Environment]::SetEnvironmentVariable([string]$entry.Key,[string]$entry.Value,'Process') }
}
$env:VIDEO_MCP_NODE = $node
& (Join-Path $PSScriptRoot 'chatgpt-video-mcp\Video-Analysis-Monitor.ps1') -InstalledLocal -VerifyLifecycle:$VerifyLifecycle -LocalPort $Port
