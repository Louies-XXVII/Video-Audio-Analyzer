#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$InstallDir,
    [switch]$NonInteractive,
    [switch]$SkipShortcut,
    [switch]$DryRun,
    [switch]$Json,
    [switch]$Custom,
    [string[]]$OptionalEngines,
    [string]$OptionalPython
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$product = 'VideoAnalysisMCP'
$version = '1.1.0'
$markerName = '.video-mcp-install.json'
$packageRoot = [IO.Path]::GetFullPath($PSScriptRoot)
$stage = $null
$stageParent = $null

function Normalize-LocalDirectory([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { throw '请指定安装目录。' }
    $full = [IO.Path]::GetFullPath($Path, $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.Path).TrimEnd('\')
    if ($full -notmatch '^[a-zA-Z]:\\.+' -or $full.Substring(3).Contains(':')) {
        throw '安装目录必须是本机盘符下的普通子目录。'
    }
    return $full
}

function Get-SafeAttributes([string]$Path) {
    $drive = [IO.Path]::GetPathRoot($Path)
    $current = $drive
    $components = $Path.Substring($drive.Length).Split('\')
    for ($index = 0; $index -lt $components.Length; $index++) {
        $current = [IO.Path]::Combine($current, $components[$index])
        try { $attributes = [IO.File]::GetAttributes($current) }
        catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return $null }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw "不支持通过链接或目录联接操作 $current" }
        if ($index -lt $components.Length - 1 -and !($attributes -band [IO.FileAttributes]::Directory)) {
            throw "路径的上级不是目录 $current"
        }
    }
    return $attributes
}

function Resolve-ChildFile([string]$Root, [string]$Relative) {
    $parts = $Relative.Split('/')
    if (!$Relative -or $Relative -match '[\\:<>"|?*\x00-\x1f]' -or
        ($parts | Where-Object { !$_ -or $_ -eq '.' -or $_ -eq '..' -or $_ -match '[ .]$' })) {
        throw "文件清单路径无效 $Relative"
    }
    $prefix = $Root.TrimEnd('\') + '\'
    $result = [IO.Path]::GetFullPath($Relative.Replace('/','\'), $prefix)
    if (!$result.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw "文件路径越界 $Relative" }
    return $result
}

function Get-Sha256([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose(); $stream.Dispose() }
}

function Read-PayloadPlan {
    $manifestPath = Join-Path $packageRoot 'SHA256SUMS.txt'
    $attributes = Get-SafeAttributes $manifestPath
    if ($null -eq $attributes -or ($attributes -band [IO.FileAttributes]::Directory)) { throw '缺少 SHA256SUMS.txt。' }
    $files = [Collections.Generic.List[object]]::new()
    $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($line in [IO.File]::ReadLines($manifestPath)) {
        if ($line -cnotmatch '^([a-f0-9]{64})  (.+)$') { throw 'SHA256SUMS.txt 的格式无效。' }
        $hash = $Matches[1]
        $name = $Matches[2]
        $source = Resolve-ChildFile $packageRoot $name
        if (!$names.Add($name)) { throw "校验清单包含重复路径 $name" }
        $attributes = Get-SafeAttributes $source
        if ($null -eq $attributes -or ($attributes -band [IO.FileAttributes]::Directory) -or
            (Get-Sha256 $source) -cne $hash) { throw "安装包文件校验失败 $name" }
        if ($name.StartsWith('payload/', [StringComparison]::Ordinal)) {
            $relative = $name.Substring('payload/'.Length)
        } elseif ($name -cin @('README.md','LICENSE','Uninstall-VideoMCP.ps1')) {
            $relative = $name
        } else { continue }
        if ($relative -match '(^|/)(node_modules|\.git|\.venv|__pycache__|site-cookies|tunnel-health\.url|local-videos\.json|launcher-settings\.json|engines\.json|\.env)(/|$)|\.(dpapi|lnk|log)$|(^|/)server\.pre-[^/]+\.mjs$') {
            throw "安装包包含非发行文件 $relative"
        }
        $files.Add(@{ source=$source; path=$relative; sha256=$hash })
    }
    foreach ($required in @('payload/Start-VideoMCP.mjs','payload/Start-VideoMonitor.ps1',
        'payload/chatgpt-video-mcp/package.json','payload/chatgpt-video-mcp/package-lock.json',
        'payload/chatgpt-video-mcp/video-frame-budget.json','payload/chatgpt-video-mcp/browser-authorization-extension/manifest.json',
        'payload/video-extract-mcp-0.16.2/package.json','payload/video-extract-mcp-0.16.2/package-lock.json',
        'payload/video-extract-mcp-0.16.2/dist/media/ffmpeg.js','payload/video-analysis-workflow/SKILL.md',
        'payload/chatgpt-video-mcp/EngineJobHost.cs','Install-OptionalEngines.ps1','Optional-Engines.json',
        'README.md','LICENSE','THIRD-PARTY.md','payload/THIRD-PARTY.md','Uninstall-VideoMCP.ps1')) {
        if (!$names.Contains($required)) { throw "安装包缺少文件 $required" }
    }
    return @{ files=$files; digest=(Get-Sha256 $manifestPath) }
}

function Get-Executable([string]$Name, [string[]]$Locations = @()) {
    $path = (Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    foreach ($candidate in @($path) + $Locations) {
        if ($candidate -and [IO.File]::Exists($candidate)) { return $candidate }
    }
}

function Get-PythonEngineStatus($Python, [string]$Module, [string]$Command) {
    if ($Python) {
        $probe = "import importlib.util,sys;sys.exit(0 if importlib.util.find_spec('$Module') else 1)"
        & $Python -I -B -c $probe 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { return [ordered]@{status='available'; optional=$true} }
    }
    return [ordered]@{status='optional_missing'; optional=$true; installCommand=$Command}
}

function Get-Dependencies([string]$Target) {
    $node = Get-Executable 'node.exe' @((Join-Path $env:ProgramFiles 'nodejs\node.exe'))
    $nodeVersion = if ($node) { (& $node --version 2>$null | Select-Object -First 1) }
    $nodeArch = if ($nodeVersion) { (& $node -p 'process.arch' 2>$null | Select-Object -First 1) }
    $nodeReady = $nodeVersion -match '^v(\d+)\.(\d+)\.(\d+)$' -and
        [version]($nodeVersion.TrimStart('v')) -ge [version]'22.12.0' -and $nodeArch -eq 'x64'
    $npm = if ($node) { Join-Path (Split-Path -LiteralPath $node) 'node_modules\npm\bin\npm-cli.js' }
    $ps = Join-Path $PSHOME 'pwsh.exe'
    $roots = @($env:VIDEO_ANALYSIS_FFMPEG_DIR, (Join-Path $Target 'ffmpeg\bin'),
        (Join-Path $packageRoot 'payload\ffmpeg\bin')) + ($env:Path -split ';') +
        @((Join-Path $env:ProgramFiles 'FFmpeg\bin'), ($env:SystemDrive + '\msys64\ucrt64\bin'))
    $ffmpegDir = $null
    foreach ($root in $roots) {
        if (!$root) { continue }
        $folder = $root.Trim().Trim('"')
        if ([IO.Path]::IsPathFullyQualified($folder) -and [IO.File]::Exists((Join-Path $folder 'ffmpeg.exe')) -and
            [IO.File]::Exists((Join-Path $folder 'ffprobe.exe'))) {
            $ffmpegDir = $folder
            break
        }
    }
    $isBundledFfmpeg = $ffmpegDir -and $ffmpegDir -eq (Join-Path $packageRoot 'payload\ffmpeg\bin')
    $ffmpegInstall = 'winget install --id Gyan.FFmpeg -e'
    $python = $null
    $pythonCandidates = if ($OptionalPython) { @($OptionalPython) } else {
        @((Get-Command python.exe -CommandType Application -All -ErrorAction SilentlyContinue).Source)
    }
    foreach ($candidate in $pythonCandidates) {
        if ($candidate -and [IO.Path]::IsPathFullyQualified($candidate) -and
            $candidate -notmatch '(?i)WindowsApps' -and [IO.File]::Exists($candidate)) {
            $architecture = @(& $candidate -I -B -c 'import platform,sys; print(platform.machine(), str(sys.version_info[0])+ "." +str(sys.version_info[1]))' 2>$null)
            if ($LASTEXITCODE -eq 0 -and $architecture -match '^AMD64 3\.12$') { $python = $candidate }
            if (!$python) { continue }
            break
        }
    }
    $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $result = [ordered]@{
        node=[ordered]@{status=$(if ($nodeReady) {'available'} else {'required_missing'}); version=$nodeVersion; architecture=$nodeArch; path=$node; installCommand='winget install --id OpenJS.NodeJS.LTS -e'}
        npm=[ordered]@{status=$(if ($npm -and [IO.File]::Exists($npm)) {'available'} else {'required_missing'}); path=$npm; installCommand='winget install --id OpenJS.NodeJS.LTS -e'}
        powershell=[ordered]@{status='available'; version=$PSVersionTable.PSVersion.ToString(); path=$ps; installCommand='winget install --id Microsoft.PowerShell -e'}
        engineCompiler=[ordered]@{status=$(if ([IO.File]::Exists($csc)) {'available'} else {'required_missing'}); path=$csc; installCommand='启用 Windows 自带的 .NET Framework 4.x x64。'}
        ffmpeg=[ordered]@{status=$(if ($ffmpegDir) {'available'} else {'required_missing'}); path=$(if ($ffmpegDir) {Join-Path $ffmpegDir 'ffmpeg.exe'}); installCommand=$ffmpegInstall}
        ffprobe=[ordered]@{status=$(if ($ffmpegDir) {'available'} else {'required_missing'}); path=$(if ($ffmpegDir) {Join-Path $ffmpegDir 'ffprobe.exe'}); installCommand=$ffmpegInstall}
        ytDlp=[ordered]@{status=$(if ([IO.File]::Exists((Join-Path $packageRoot 'payload\chatgpt-video-mcp\bin\yt-dlp.exe'))) {'available'} else {'required_missing'}); bundled=$true; installCommand='重新解压并校验发行包。'}
        python=[ordered]@{status=$(if ($python) {'available'} else {'optional_missing'}); path=$python; optional=$true; installCommand='winget install --id Python.Python.3.12 -e'}
        fasterWhisper=(Get-PythonEngineStatus $python 'faster_whisper' 'python -m pip install faster-whisper')
        basicPitch=(Get-PythonEngineStatus $python 'basic_pitch' 'uv pip install --python <venv-python> --no-deps basic-pitch==0.4.0; uv pip install --python <venv-python> onnxruntime pretty_midi librosa mir_eval ''resampy<0.4.3'' ''setuptools<82'' scikit-learn scipy')
    }
    if ($isBundledFfmpeg) {
        $result.ffmpeg.path = Join-Path $Target 'ffmpeg\bin\ffmpeg.exe'
        $result.ffprobe.path = Join-Path $Target 'ffmpeg\bin\ffprobe.exe'
    }
    return $result
}

function Get-InstallPlan([string]$Target, [string]$Digest) {
    $data = $Target + '.data'
    $dataAttributes = Get-SafeAttributes $data
    if ($null -ne $dataAttributes) {
        $dataOwner = Join-Path $data '.video-mcp-state.json'
        $ownerAttributes = if ($dataAttributes -band [IO.FileAttributes]::Directory) { Get-SafeAttributes $dataOwner }
        if ($null -eq $ownerAttributes -or ($ownerAttributes -band [IO.FileAttributes]::Directory)) {
            throw '目标旁的数据路径已被占用。请选择新的安装目录，原数据会保留。'
        }
        $state = [IO.File]::ReadAllText($dataOwner) | ConvertFrom-Json -AsHashtable
        if ($state.format -ne 1 -or $state.product -cne $product -or $state.installDir -ine $Target) {
            throw '目标旁的数据目录属于另一套安装。请选择新的安装目录，原数据会保留。'
        }
    }
    $attributes = Get-SafeAttributes $Target
    if ($null -eq $attributes) { return @{ action='install'; previous=$null } }
    if (!($attributes -band [IO.FileAttributes]::Directory)) { throw '目标已存在且不是目录。请选择一个新的安装路径。' }
    $markerPath = Join-Path $Target $markerName
    $markerAttributes = Get-SafeAttributes $markerPath
    if ($null -eq $markerAttributes -or ($markerAttributes -band [IO.FileAttributes]::Directory)) {
        throw '目标目录已有文件或属于其他安装。请选择一个新的安装路径，原目录会保留。'
    }
    $owner = [IO.File]::ReadAllText($markerPath) | ConvertFrom-Json -AsHashtable
    if ($owner.format -ne 1 -or $owner.product -cne $product -or $owner.version -cnotin @('1.0.0', $version) -or
        $owner.installDir -ine $Target -or $owner.payloadSha256 -cnotmatch '^[a-f0-9]{64}$' -or
        $owner.managedFiles -isnot [array] -or !$owner.managedFiles.Count) {
        throw '目标目录属于不同安装。请选择一个新的安装路径，原目录会保留。'
    }
    $tracked = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $missingProgramFile = $false
    foreach ($item in $owner.managedFiles) {
        if ($item.path -isnot [string] -or $item.path -ieq $markerName -or !$tracked.Add($item.path) -or
            $item.sha256 -cnotmatch '^[a-f0-9]{64}$') { throw '已有安装的文件清单无效。' }
        $path = Resolve-ChildFile $Target $item.path
        $attributes = Get-SafeAttributes $path
        # Uninstall keeps the ownership marker if personal files remain. Rebuild missing core files.
        if ($null -eq $attributes -and $item.path -notmatch '^(?:asr-runtime/|managed-engines/)') { $missingProgramFile = $true }
        if ($attributes -band [IO.FileAttributes]::Directory) { throw "已有安装文件被替换为目录 $($item.path)。" }
    }
    if (!$tracked.Contains('Start-VideoMCP.mjs')) { throw '已有安装缺少启动入口的所有权记录。' }
    $action = if ($owner.version -eq $version -and $owner.payloadSha256 -ceq $Digest -and !$selectedEngines.Count -and !$missingProgramFile) {
        'reuse'
    } else { 'upgrade' }
    return @{ action=$action; previous=$owner; markerSha256=(Get-Sha256 $markerPath) }
}

function Merge-PreviousInstallation([string]$Target, [string]$StagePath, $Previous, $TrackedNext) {
    $oldFiles = @{}
    $oldDirectories = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($item in $Previous.managedFiles) {
        $oldFiles[$item.path] = $item.sha256
        $end = $item.path.LastIndexOf('/')
        while ($end -ge 0) {
            $parent = $item.path.Substring(0, $end)
            if (!$oldDirectories.Add($parent)) { break }
            $end = $parent.LastIndexOf('/')
        }
    }
    $protected = [Collections.Generic.List[string]]::new()
    $original = @{}
    foreach ($file in (Get-StageFiles $Target -IncludeDirectories)) {
        $relative = [IO.Path]::GetRelativePath($Target, $file).Replace('\','/')
        $targetFile = Resolve-ChildFile $StagePath $relative
        if ([IO.Directory]::Exists($file)) {
            $original[$relative] = 'directory'
            if (!$oldDirectories.Contains($relative)) { [void][IO.Directory]::CreateDirectory($targetFile) }
            continue
        }
        $original[$relative] = Get-Sha256 $file
        if ($relative -ieq $markerName) { continue }
        $isManagedEngine = $relative -match '^(?:asr-runtime/|managed-engines/)'
        $owned = $oldFiles.ContainsKey($relative)
        if ($owned -and !$isManagedEngine -and $original[$relative] -ceq $oldFiles[$relative]) { continue }
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($targetFile))
        [IO.File]::Copy($file, $targetFile, $true)
        if ($isManagedEngine -and $owned) { $TrackedNext[$relative] = $oldFiles[$relative] }
        else { $protected.Add($relative) }
    }
    return @{ protected=$protected.ToArray(); original=$original }
}

function Get-BudgetMigration([string]$Target, [string]$DefaultPath) {
    $file = Join-Path ($Target + '.data') 'video-frame-budget.json'
    $attributes = Get-SafeAttributes $file
    if ($null -eq $attributes) { return }
    if ($attributes -band [IO.FileAttributes]::Directory) { throw '用户预算配置必须是普通文件。' }
    $saved = [IO.File]::ReadAllText($file) | ConvertFrom-Json -AsHashtable
    if ($saved -isnot [Collections.IDictionary]) { throw '用户预算配置必须为 JSON 对象。' }
    $defaults = [IO.File]::ReadAllText($DefaultPath) | ConvertFrom-Json -AsHashtable
    $null = $saved.Remove('maxVisualBytes')
    foreach ($key in $defaults.Keys) {
        if (!$saved.Contains($key)) { $saved[$key] = $defaults[$key] }
    }
    return @{ path=$file; sha256=(Get-Sha256 $file); json=(($saved | ConvertTo-Json -Depth 32) + [Environment]::NewLine) }
}

function Complete-ProgramInstall([string]$StagePath, [string]$Target, [string]$Parent, $InstallPlan, $PreviousTree, $Migration) {
    $retired = [IO.Path]::Combine($Parent, '.vmp-previous-' + [guid]::NewGuid().ToString('N'))
    $targetAttributes = Get-SafeAttributes $Target
    if ($InstallPlan.previous) {
        $marker = Join-Path $Target $markerName
        if ($null -eq $targetAttributes -or $null -eq (Get-SafeAttributes $marker) -or
            (Get-Sha256 $marker) -cne $InstallPlan.markerSha256) { throw '已有安装在准备期间发生变化。请停止相关程序后重试。' }
        [IO.Directory]::Move($Target, $retired)
    } elseif ($null -ne $targetAttributes) { throw '安装目录在准备期间已被占用。' }
    try {
        if ($PreviousTree) {
            $current = @(Get-StageFiles $retired -IncludeDirectories)
            if ($current.Count -ne $PreviousTree.Count) { throw '已有安装目录在准备期间发生变化。' }
            foreach ($path in $current) {
                $relative = [IO.Path]::GetRelativePath($retired, $path).Replace('\','/')
                $value = if ([IO.Directory]::Exists($path)) {'directory'} else { Get-Sha256 $path }
                if ($PreviousTree[$relative] -cne $value) { throw "已有安装文件在准备期间发生变化 $relative" }
            }
        }
        [IO.Directory]::Move($StagePath, $Target)
        if ($Migration) {
            $nonce = [guid]::NewGuid().ToString('N')
            $temp = $Migration.path + '.' + $nonce + '.tmp'
            $backup = $Migration.path + '.' + $nonce + '.bak'
            try {
                [IO.File]::WriteAllText($temp, $Migration.json)
                if ($null -eq (Get-SafeAttributes $Migration.path) -or
                    (Get-Sha256 $Migration.path) -cne $Migration.sha256) { throw '用户预算配置在升级准备期间发生变化。' }
                [IO.File]::Replace($temp, $Migration.path, $backup)
            } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
            try { [IO.File]::Delete($backup) } catch { $report.nextSteps += @("上一版预算备份保留于 $backup") }
        }
    } catch {
        if ([IO.Directory]::Exists($Target) -and ![IO.Directory]::Exists($StagePath)) { [IO.Directory]::Move($Target, $StagePath) }
        if ([IO.Directory]::Exists($retired)) { [IO.Directory]::Move($retired, $Target) }
        throw
    }
    if ([IO.Directory]::Exists($retired)) {
        try { Remove-StageDirectory $retired $Parent }
        catch { $report.nextSteps += @("上一版备份完整保留于 $retired") }
    }
}

function Test-EngineCompiler($Dependencies, [string]$StagePath) {
    $source = Join-Path $StagePath 'chatgpt-video-mcp\EngineJobHost.cs'
    $output = Join-Path $StagePath '.install-npm-cache\EngineJobHost.exe'
    $messages = @(& $Dependencies.engineCompiler.path /nologo /optimize+ /target:exe "/out:$output" $source 2>&1)
    if ($LASTEXITCODE -ne 0 -or ![IO.File]::Exists($output)) {
        throw "EngineJobHost.cs 编译失败。$([Environment]::NewLine)$($messages -join [Environment]::NewLine)"
    }
}

function Add-NodeDependencies($Dependencies, [string]$StagePath) {
    $cache = Join-Path $StagePath '.install-npm-cache'
    $temporary = Join-Path $cache 'temp'
    [void][IO.Directory]::CreateDirectory($temporary)
    if ($env:npm_config_cache) {
        $location = Normalize-LocalDirectory $env:npm_config_cache
        $attributes = Get-SafeAttributes $location
        if ($null -eq $attributes -or !($attributes -band [IO.FileAttributes]::Directory)) {
            throw '指定的 npm_config_cache 必须是已存在的独立缓存目录。'
        }
        $seed = Join-Path $location '_cacache'
        $seedAttributes = Get-SafeAttributes $seed
        if ($null -ne $seedAttributes -and ($seedAttributes -band [IO.FileAttributes]::Directory)) {
            Get-StageFiles $seed | Out-Null
            Copy-Item -LiteralPath $seed -Destination $cache -Recurse
        }
    }
    $childOptions = @{
        npm_config_cache=$cache; npm_config_update_notifier='false'
        npm_config_userconfig=(Join-Path $StagePath '.npm-userconfig')
        npm_config_globalconfig=(Join-Path $StagePath '.npm-globalconfig')
        TEMP=$temporary; TMP=$temporary; TMPDIR=$temporary
    }
    $saved = @{}
    try {
        foreach ($entry in $childOptions.GetEnumerator()) {
            $saved[$entry.Key] = [Environment]::GetEnvironmentVariable($entry.Key, 'Process')
            [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'Process')
        }
        foreach ($package in 'chatgpt-video-mcp','video-extract-mcp-0.16.2') {
            Push-Location -LiteralPath (Join-Path $StagePath $package)
            try {
                $messages = @(& $Dependencies.node.path $Dependencies.npm.path ci --omit=dev --ignore-scripts --no-audit --no-fund --no-progress --loglevel=error 2>&1)
                if ($LASTEXITCODE -ne 0) {
                    $detail = ($messages | Select-Object -Last 8) -join [Environment]::NewLine
                    throw "安装 $package 的 Node 依赖失败。检查可访问 npm registry 后重试。$([Environment]::NewLine)$detail"
                }
            } finally { Pop-Location }
        }
    } finally {
        foreach ($entry in $saved.GetEnumerator()) {
            [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'Process')
        }
    }
}

function Get-StageFiles([string]$StagePath, [switch]$IncludeDirectories) {
    $directories = [Collections.Generic.Stack[string]]::new()
    $directories.Push($StagePath)
    while ($directories.Count) {
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($directories.Pop())) {
            $attributes = [IO.File]::GetAttributes($entry)
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw "安装暂存目录含有链接 $entry" }
            if ($attributes -band [IO.FileAttributes]::Directory) {
                if ($IncludeDirectories) { $entry }
                $directories.Push($entry)
            }
            else { $entry }
        }
    }
}

function Remove-StageDirectory([string]$Directory, [string]$Parent) {
    if (!$Directory -or ![IO.Directory]::Exists($Directory)) { return }
    $resolved = [IO.Path]::GetFullPath($Directory)
    if ([IO.Path]::GetDirectoryName($resolved) -ine $Parent -or $null -eq (Get-SafeAttributes $resolved)) {
        throw '安装临时目录边界校验失败。'
    }
    foreach ($file in (Get-StageFiles $resolved)) {
        # A file reparse point aborts enumeration before recursive removal.
        $null = $file
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}

function New-MonitorShortcut([string]$Target, [string]$PowerShell) {
    if ($SkipShortcut -or $NonInteractive -or $DryRun -or $Json) { return 'skipped' }
    if ((Read-Host '要创建桌面快捷方式吗？输入 Y 确认') -notmatch '^[yY]$') { return 'skipped' }
    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    if (!$desktop -or $null -eq (Get-SafeAttributes $desktop)) { return 'desktop_unavailable' }
    $shortcut = Join-Path $desktop '视频分析监视器.lnk'
    if ($null -ne (Get-SafeAttributes $shortcut)) { return 'existing_preserved' }
    $temporary = Join-Path $Target ('.shortcut-' + [guid]::NewGuid().ToString('N') + '.lnk')
    $shell = New-Object -ComObject WScript.Shell
    try {
        $link = $shell.CreateShortcut($temporary)
        $link.TargetPath = $PowerShell
        $link.Arguments = '-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' +
            (Join-Path $Target 'Start-VideoMonitor.ps1') + '"'
        $link.WorkingDirectory = $Target
        $link.Save()
        [IO.File]::Move($temporary, $shortcut)
        return $shortcut
    } finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shell)
    }
}

$report = [ordered]@{
    ok=$false; installDir=$null; version=$version; dryRun=[bool]$DryRun
    action=$null; dependencies=[ordered]@{}; mcpConfig=$null; skillPath=$null; extensionPath=$null
    nextSteps=@(); shortcut='skipped'; optionalComponents=$null
}
try {
    if (!$IsWindows) { throw '此安装包面向 Windows x64。' }
    if (!$PSBoundParameters.ContainsKey('InstallDir')) { $InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\VideoAnalysisMCP' }
    $root = Normalize-LocalDirectory $InstallDir
    $report.installDir = $root
    $report.dependencies = Get-Dependencies $root
    $nodeCommand = if ($report.dependencies.node.path) { $report.dependencies.node.path } else { 'node' }
    $report.mcpConfig = [ordered]@{
        stdio=[ordered]@{command=$nodeCommand; args=@((Join-Path $root 'Start-VideoMCP.mjs'),'--stdio')}
        http=[ordered]@{type='http'; url='http://127.0.0.1:8788/mcp'}
    }
    $report.skillPath = Join-Path $root 'video-analysis-workflow\SKILL.md'
    $report.extensionPath = Join-Path $root 'chatgpt-video-mcp\browser-authorization-extension'
    $report.nextSteps = @(
        'Stdio 客户端使用 mcpConfig.stdio。使用本地 HTTP 前启动监视器。',
        ('监视器入口：' + (Join-Path $root 'Start-VideoMonitor.ps1')),
        '如需网站授权，在浏览器扩展管理页开启开发者模式，选择「加载已解压的扩展程序」，选中 extensionPath。',
        '在 MCP 客户端加载 skillPath 对应的工作流。'
    )
    $plan = Read-PayloadPlan
    . (Join-Path $packageRoot 'Install-OptionalEngines.ps1')
    $optionalCatalog = Read-OptionalEngineCatalog (Join-Path $packageRoot 'Optional-Engines.json')
    $selectedEngines = @(Select-OptionalEngines $optionalCatalog $OptionalEngines ([bool]($Custom -and !$Json -and !$NonInteractive)))
    $report.optionalComponents = Get-OptionalComponentsReport $optionalCatalog $selectedEngines $report.dependencies
    $installPlan = Get-InstallPlan $root $plan.digest
    $report.action = $installPlan.action
    $missing = @($report.dependencies.GetEnumerator() | Where-Object { $_.Value.status -eq 'required_missing' })
    if ($missing.Count) {
        $report.nextSteps = @($missing | ForEach-Object { "$($_.Key) · $($_.Value.installCommand)" }) + $report.nextSteps
        throw '关键运行依赖缺失。请根据检测结果补装后重试。'
    }
    if (!$DryRun -and $report.action -ne 'reuse') {
        $stageParent = [IO.Path]::GetDirectoryName($root)
        [void][IO.Directory]::CreateDirectory($stageParent)
        $candidate = [IO.Path]::Combine($stageParent, '.vmp-' + [guid]::NewGuid().ToString('N').Substring(0,12))
        [void](New-Item -Path $candidate -ItemType Directory)
        $stage = $candidate
        foreach ($item in $plan.files) {
            $file = Resolve-ChildFile $stage $item.path
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
            [IO.File]::Copy($item.source, $file)
            if ((Get-Sha256 $file) -cne $item.sha256) { throw "安装文件复制校验失败 $($item.path)" }
        }
        Add-NodeDependencies $report.dependencies $stage
        Test-EngineCompiler $report.dependencies $stage
        Remove-StageDirectory (Join-Path $stage '.install-npm-cache') $stage
        $trackedNext = @{}
        foreach ($file in (Get-StageFiles $stage)) {
            $trackedNext[[IO.Path]::GetRelativePath($stage, $file).Replace('\','/')] = Get-Sha256 $file
        }
        $migration = $null
        $previousTree = $null
        if ($installPlan.previous) {
            if ($installPlan.previous.version -eq '1.0.0') {
                $migration = Get-BudgetMigration $root (Join-Path $stage 'chatgpt-video-mcp\video-frame-budget.json')
            }
            $previousTree = Merge-PreviousInstallation $root $stage $installPlan.previous $trackedNext
            $report.preservedProgramFiles = @($previousTree.protected)
        }
        $managedOptional = @(Install-SelectedEngines $selectedEngines $report.dependencies $stage $root $trackedNext $report.optionalComponents)
        $managed = @(foreach ($entry in $trackedNext.GetEnumerator()) { @{path=$entry.Key; sha256=$entry.Value} })
        $ownership = [ordered]@{
            format=1; product=$product; installDir=$root; version=$version
            payloadSha256=$plan.digest; managedFiles=@($managed | Sort-Object { $_.path })
            managedOptionalComponents=@($managedOptional)
        }
        [IO.File]::WriteAllText((Join-Path $stage $markerName), ($ownership | ConvertTo-Json -Depth 5 -Compress))
        Complete-ProgramInstall $stage $root $stageParent $installPlan $previousTree.original $migration
        $stage = $null
    }
    if (!$DryRun) {
        try { $report.shortcut = New-MonitorShortcut $root $report.dependencies.powershell.path }
        catch { $report.shortcut = 'not_created'; $report.nextSteps += @($_.Exception.Message) }
    }
    $report.ok = $true
} catch {
    $report.error = $_.Exception.Message
} finally {
    if ($stage) {
        try { Remove-StageDirectory $stage $stageParent }
        catch { $report.nextSteps += @($_.Exception.Message) }
    }
}

if ($Json) {
    [Console]::Out.WriteLine(($report | ConvertTo-Json -Depth 10 -Compress))
} else {
    if ($report.ok) { Write-Output ("Video Analysis MCP v$version · " + $(if ($DryRun) {'预检通过'} else {'安装完成'})) }
    else { [Console]::Error.WriteLine($report.error) }
    foreach ($entry in $report.dependencies.GetEnumerator()) {
        Write-Output "$($entry.Key) · $($entry.Value.status) $($entry.Value.version)"
        if ($entry.Value.status -like '*missing' -and $entry.Value.installCommand) { Write-Output "  $($entry.Value.installCommand)" }
    }
    if ($report.optionalComponents) {
        Write-Output '可选组件建议 · LLMLingua-2 200M（560M 为进阶选项）'
        foreach ($engine in $report.optionalComponents.results) {
            Write-Output "$($engine.id) · $($engine.status) $($engine.reason)"
        }
    }
    if ($report.installDir) { Write-Output "安装目录 $($report.installDir)" }
    if ($report.extensionPath) { Write-Output "浏览器扩展目录 $($report.extensionPath)" }
    if ($report.mcpConfig) { Write-Output ($report.mcpConfig | ConvertTo-Json -Depth 5) }
    $report.nextSteps | Write-Output
}
if ($report.ok) { exit 0 }
exit 1
