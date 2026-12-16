#requires -Version 7.0
<#
.SYNOPSIS
    离线检查 Windows 安装计划和监视器的端口关闭设置。
.EXAMPLE
    pwsh -NoProfile -File .\Check-Plan.ps1 -PackageRoot .\release
.NOTES
    仅用于可信的发行包。只加载待测函数，不执行脚本入口。
    不需要管理员权限、Node.js、FFmpeg、模型或网络。
#>
[CmdletBinding()]
param([Parameter(Mandatory)][string]$PackageRoot)

$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw '此测试需要 Windows 上的 PowerShell 7。' }
$PackageRoot = (Resolve-Path -LiteralPath $PackageRoot).ProviderPath

function Read-PlanSyntax([string]$RelativePath) {
    $path = Join-Path $PackageRoot $RelativePath
    $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$parseErrors)
    if ($parseErrors.Count) { throw "无法解析 $RelativePath。$($parseErrors[0].Message)" }
    return $ast.EndBlock.Statements
}

function Get-PlanFunctionText($Statements, [string]$Name) {
    $matchesFound = @($Statements | Where-Object {
        $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -eq $Name
    })
    if ($matchesFound.Count -ne 1) { throw "无法唯一定位函数 $Name。" }
    return $matchesFound[0].Extent.Text
}

$installer = Read-PlanSyntax 'Install-VideoMCP.ps1'
foreach ($key in 'product','version','markerName') {
    $assignment = @($installer | Where-Object {
        $_ -is [System.Management.Automation.Language.AssignmentStatementAst] -and
        $_.Left.VariablePath.UserPath -eq $key
    })
    if ($assignment.Count -ne 1 -or
        $assignment[0].Right.Expression -isnot [System.Management.Automation.Language.StringConstantExpressionAst]) {
        throw "无法读取安装器常量 $key。"
    }
    Set-Variable -Name $key -Value $assignment[0].Right.Expression.Value
}
if ($markerName -cne '.video-mcp-install.json') { throw '安装记录文件名发生变化，请检查夹具。' }
foreach ($name in 'Get-SafeAttributes','Get-Sha256','Resolve-ChildFile','Get-InstallPlan') {
    . ([scriptblock]::Create((Get-PlanFunctionText $installer $name)))
}

# 真实的启动函数只在内存中加载。用会抛错的替身拦截进程构造和启动。
$monitor = Read-PlanSyntax 'payload\chatgpt-video-mcp\Video-Analysis-Monitor.ps1'
$startText = Get-PlanFunctionText $monitor 'Start-VideoService'
class BlockedVideoProcess {
    static [bool] $Attempted
    BlockedVideoProcess([string]$path) {
        [BlockedVideoProcess]::Attempted = $true
        throw '未关闭 HTTP 服务，尝试创建进程。'
    }
    static [object] Start([object]$info) {
        [BlockedVideoProcess]::Attempted = $true
        throw '未关闭 HTTP 服务，尝试启动进程。'
    }
}
$startText = $startText -replace '\[(?:System\.)?Diagnostics\.Process(?:StartInfo)?\]', '[BlockedVideoProcess]'
. ([scriptblock]::Create($startText))
function Get-VideoTunnel { throw '安装版不应访问隧道。' }
function Invoke-VideoMonitorConfig([string]$Action) {
    if ($Action -ne 'launcher.get') { throw "未预期的配置操作 $Action。" }
    $script:configRead = $true
    return @{ settings = @{ localPort = 0 } }
}

$failures = [Collections.Generic.List[string]]::new()
function Invoke-PlanCase([string]$Name, [scriptblock]$Test) {
    try {
        & $Test
        Write-Output "[PASS] $Name"
    } catch {
        $failures.Add($Name)
        Write-Output "[FAIL] $Name  $($_.Exception.Message)"
    }
}

$selectedEngines = @()
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('video-mcp-plan-' + [guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $fixture)
$entry = Join-Path $fixture 'Start-VideoMCP.mjs'
$marker = Join-Path $fixture $markerName
$personal = Join-Path $fixture 'notes.txt'
try {
    [IO.File]::WriteAllText($personal, 'preserved')
    [IO.File]::WriteAllText($entry, '// fixture')
    $digest = 'a' * 64
    $record = @{
        product=$product; format=1; version=$version; installDir=$fixture; payloadSha256=$digest
        managedFiles=@(@{ path='Start-VideoMCP.mjs'; sha256=(Get-Sha256 $entry) })
    }
    [IO.File]::WriteAllText($marker, ($record | ConvertTo-Json -Depth 5))
    Invoke-PlanCase '同版入口完好时复用' {
        $plan = Get-InstallPlan $fixture $digest
        if ($plan.action -ne 'reuse') { throw "预期 reuse，实际 $($plan.action)。" }
    }
    # 模拟卸载保留个人文件与所有权记录的目录，仅删除本测试写入的假入口。
    [IO.File]::Delete($entry)
    Invoke-PlanCase '同版入口已删除时重新安装' {
        $plan = Get-InstallPlan $fixture $digest
        if ($plan.action -notin 'repair','upgrade') { throw "预期 repair 或 upgrade，实际 $($plan.action)。" }
    }
} finally {
    foreach ($file in $entry,$marker,$personal) { [IO.File]::Delete($file) }
    [IO.Directory]::Delete($fixture, $false)
}

Invoke-PlanCase '监视器读取端口 0 后保持关闭' {
    $script:installedLocal = $true
    $script:localPort = 0
    $script:launchProcess = $null
    $script:localService = @{ Process = $null }
    $script:configRead = $false
    [BlockedVideoProcess]::Attempted = $false
    Start-VideoService -TunnelChecked
    if (!$script:configRead) { throw '未读取已保存的端口。' }
    if ([BlockedVideoProcess]::Attempted -or $script:launchProcess -or $script:localService.Process) {
        throw '端口关闭后不应启动监听。'
    }
}
if ($failures.Count) {
    [Console]::Error.WriteLine("$($failures.Count) / 3 项检查失败。")
    exit 1
}
