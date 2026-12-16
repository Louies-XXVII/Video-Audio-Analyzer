#requires -Version 7.0
[CmdletBinding()]
param([switch]$Full)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'payload\chatgpt-video-mcp'
$extract = Join-Path $repo 'payload\video-extract-mcp-0.16.2'
if (!$IsWindows) { throw '请在 Windows x64 上运行测试。' }
$tests = @(Get-ChildItem (Join-Path $repo 'tests') -File -Filter '*.test.mjs' | ForEach-Object FullName)
if ($Full) {
    $sample = Join-Path $extract 'tests\fixtures\speech.wav'
    if (!(Test-Path -LiteralPath $sample -PathType Leaf) -or
        (Get-FileHash -LiteralPath $sample).Hash -ne '3F9BB0495582928841E9DB7B452148FF19064AC18FA6093ABE9B9C80B1B71568') {
        throw '完整测试需要匹配的上游语音样本，见 docs/DEVELOPMENT.md。'
    }
    if (!$env:VIDEO_ASR_PYTHON -or !(Test-Path -LiteralPath $env:VIDEO_ASR_PYTHON -PathType Leaf)) {
        throw '完整测试需要设置 VIDEO_ASR_PYTHON 为测试用 python.exe 的绝对路径。'
    }
    foreach ($line in Get-Content -LiteralPath (Join-Path $repo 'SHA256SUMS.txt')) {
        if (!$line.EndsWith('.exe')) { continue }
        $file = Join-Path $repo $line.Substring(66)
        if (!(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file).Hash -ne $line.Substring(0,64)) {
            throw "缺少或不匹配的运行文件 $($line.Substring(66))"
        }
    }
    foreach ($dir in $app,(Join-Path $app 'engine-bridges'),(Join-Path $app 'browser-authorization-extension')) {
        $tests += @(Get-ChildItem -LiteralPath $dir -File -Filter '*.test.mjs' | ForEach-Object FullName)
    }
}
$state = @{}
$folder = Join-Path ([IO.Path]::GetTempPath()) ('vaa-' + [guid]::NewGuid().ToString('N').Substring(0,10))
[void](New-Item -ItemType Directory -Path $folder)
Push-Location -LiteralPath $app
try {
    foreach ($name in 'TEMP','TMP','TMPDIR','LOCALAPPDATA','APPDATA','VIDEOMCP_SOURCE','VIDEO_MCP_STATE_DIR','VIDEO_ANALYSIS_COOKIES_DIR','VIDEO_ANALYSIS_COOKIES_FILE','VIDEO_ANALYSIS_CACHE_DIR','VIDEO_FRAME_BUDGET_FILE','VIDEO_ANALYSIS_ENGINES_FILE','VIDEO_EVIDENCE_MCP_URL') {
        $state[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
        $value = if ($name -eq 'VIDEOMCP_SOURCE') { $app }
                 elseif ($name.StartsWith('VIDEO')) { $null } else { $folder }
        [Environment]::SetEnvironmentVariable($name,$value,'Process')
    }
    & (Join-Path $repo 'tests\Check-Plan.ps1') -PackageRoot $repo
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw 'PowerShell checks failed.' }
    & node --test --test-concurrency=4 @tests
    if ($LASTEXITCODE -ne 0) { throw 'Node tests failed.' }
} finally {
    Pop-Location
    foreach ($name in $state.Keys) { [Environment]::SetEnvironmentVariable($name,$state[$name],'Process') }
    if ([IO.Directory]::Exists($folder) -and !([IO.Directory]::EnumerateFileSystemEntries($folder) | Select-Object -First 1)) {
        [IO.Directory]::Delete($folder,$false)
    } else { Write-Verbose "Temporary test files remain at $folder" }
}

