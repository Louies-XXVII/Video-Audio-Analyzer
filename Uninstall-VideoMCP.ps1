#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$InstallDir,
    [switch]$PurgeUserData
)

$ErrorActionPreference = 'Stop'
$product = 'VideoAnalysisMCP'
$installMarker = '.video-mcp-install.json'
$stateMarker = '.video-mcp-state.json'

function Get-LocalPath([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { throw '请指定安装目录。' }
    $full = [IO.Path]::GetFullPath($Path, $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.Path)
    if ($full -notmatch '^[a-zA-Z]:\\.+' -or $full.Substring(3).Contains(':')) {
        throw '安装目录必须是本机盘符下的普通子目录。'
    }
    return $full.TrimEnd('\')
}

function Get-UnlinkedAttributes([string]$Path) {
    $drive = [IO.Path]::GetPathRoot($Path)
    $cursor = $drive
    $parts = $Path.Substring($drive.Length).Split('\')
    for ($i = 0; $i -lt $parts.Count; $i++) {
        $cursor = [IO.Path]::Combine($cursor, $parts[$i])
        try { $attributes = [IO.File]::GetAttributes($cursor) }
        catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return $null }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "不能通过链接、目录联接或挂载点卸载。对应路径为 $cursor"
        }
        if ($i -lt $parts.Count - 1 -and !($attributes -band [IO.FileAttributes]::Directory)) {
            throw "路径的上级不是目录。对应路径为 $cursor"
        }
    }
    return $attributes
}

function Read-OwnershipMarker([string]$Path, [string]$Root) {
    $attributes = Get-UnlinkedAttributes $Path
    if ($null -eq $attributes -or ($attributes -band [IO.FileAttributes]::Directory)) {
        throw "找不到有效的安装所有权记录。对应路径为 $Path"
    }
    $value = Get-Content -LiteralPath $Path -Raw -Encoding utf8 | ConvertFrom-Json -AsHashtable
    if ($value -isnot [Collections.IDictionary] -or $value.format -ne 1 -or $value.product -cne $product -or
        $value.installDir -isnot [string] -or (Get-LocalPath $value.installDir) -ne $Root) {
        throw "目录与安装所有权记录不匹配。对应路径为 $Root"
    }
    return $value
}

function Get-ProgramRemovalPlan([string]$Root, [string]$MarkerPath) {
    $marker = Read-OwnershipMarker $MarkerPath $Root
    if ($marker.version -cnotin @('1.0.0','1.1.0') -or $marker.payloadSha256 -isnot [string] -or
        $marker.payloadSha256 -notmatch '^[a-fA-F0-9]{64}$') {
        throw '安装所有权记录的版本或载荷校验值无效。'
    }
    # Optional manifest IDs carry metadata. Deletion still requires a tracked file path and hash.
    if ($marker.Contains('managedOptionalComponents')) {
        if ($marker.managedOptionalComponents -isnot [array]) { throw '可选组件所有权记录格式无效。' }
        $componentIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($manifestId in $marker.managedOptionalComponents) {
            if ($manifestId -isnot [string] -or $manifestId -notmatch '^[a-z0-9][a-z0-9_-]{0,127}$' -or
                !$componentIds.Add($manifestId)) { throw '可选组件所有权记录包含无效或重复的清单 ID。' }
        }
    }
    $entries = @($marker.managedFiles)
    if (!$entries.Count) { throw '程序文件清单为空。' }
    $ownedPaths = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $directories = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $files = [Collections.Generic.List[object]]::new()
    $prefix = $Root + '\'
    foreach ($entry in $entries) {
        if ($entry.path -isnot [string] -or [string]::IsNullOrWhiteSpace($entry.path) -or
            [IO.Path]::IsPathRooted($entry.path) -or $entry.path.Contains(':') -or
            $entry.sha256 -isnot [string] -or $entry.sha256 -notmatch '^[a-fA-F0-9]{64}$') {
            throw '程序文件清单中存在无效路径或校验值。'
        }
        $file = [IO.Path]::GetFullPath($entry.path, $prefix)
        if (!$file.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or $file -eq $MarkerPath -or
            !$ownedPaths.Add($file)) {
            throw "程序文件清单中存在越界或重复路径。对应路径为 $($entry.path)"
        }
        for ($parent = [IO.Path]::GetDirectoryName($file); $parent -ne $Root; $parent = [IO.Path]::GetDirectoryName($parent)) {
            [void]$directories.Add($parent)
        }
        $attributes = Get-UnlinkedAttributes $file
        if ($null -ne $attributes -and !($attributes -band [IO.FileAttributes]::Directory)) {
            $files.Add(@{ path=$file; sha256=$entry.sha256 })
        }
    }
    if (!$ownedPaths.Contains([IO.Path]::Combine($Root, 'Start-VideoMCP.mjs'))) {
        throw '程序文件清单缺少 MCP 启动入口。'
    }
    return @{ files=$files; directories=$directories }
}

function Get-DataRemovalPlan([string]$DataDir, [string]$InstallRoot) {
    $attributes = Get-UnlinkedAttributes $DataDir
    if ($null -eq $attributes) { return $null }
    if (!($attributes -band [IO.FileAttributes]::Directory)) { throw '数据路径不是目录。' }
    $markerPath = [IO.Path]::Combine($DataDir, $stateMarker)
    $null = Read-OwnershipMarker $markerPath $InstallRoot
    $stack = [Collections.Generic.Stack[string]]::new()
    $files = [Collections.Generic.List[string]]::new()
    $directories = [Collections.Generic.List[string]]::new()
    $stack.Push($DataDir)
    while ($stack.Count) {
        $current = $stack.Pop()
        $directories.Add($current)
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($current)) {
            $attributes = Get-UnlinkedAttributes $entry
            if ($attributes -band [IO.FileAttributes]::Directory) { $stack.Push($entry) }
            elseif ($null -ne $attributes -and $entry -ne $markerPath) { $files.Add($entry) }
        }
    }
    return @{ files=$files; directories=$directories; markerPath=$markerPath }
}

function Remove-OwnedFile([string]$Path, [string]$Hash) {
    $attributes = Get-UnlinkedAttributes $Path
    if ($null -eq $attributes) { return }
    if ($attributes -band [IO.FileAttributes]::Directory) { throw "文件在卸载期间被替换为目录。对应路径为 $Path" }
    if ($Hash -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Hash) { return }
    [IO.File]::Delete($Path)
}

function Remove-EmptyOwnedDirectory([string]$Path) {
    $attributes = Get-UnlinkedAttributes $Path
    if ($null -ne $attributes -and ($attributes -band [IO.FileAttributes]::Directory) -and
        !([IO.Directory]::EnumerateFileSystemEntries($Path) | Select-Object -First 1)) {
        [IO.Directory]::Delete($Path, $false)
    }
}

try {
    if (!$PSBoundParameters.ContainsKey('InstallDir')) {
        $InstallDir = if (Test-Path -LiteralPath (Join-Path $PSScriptRoot $installMarker) -PathType Leaf) { $PSScriptRoot }
        else { Join-Path $env:LOCALAPPDATA 'Programs\VideoAnalysisMCP' }
    }
    $root = Get-LocalPath $InstallDir
    $dataDir = $root + '.data'
    $markerPath = [IO.Path]::Combine($root, $installMarker)
    $rootAttributes = Get-UnlinkedAttributes $root
    $program = if ($null -ne $rootAttributes) {
        if (!($rootAttributes -band [IO.FileAttributes]::Directory)) { throw '安装路径不是目录。' }
        Get-ProgramRemovalPlan $root $markerPath
    }
    $data = if ($PurgeUserData) { Get-DataRemovalPlan $dataDir $root }
    if ($program) {
        foreach ($file in $program.files) { Remove-OwnedFile $file.path $file.sha256 }
        foreach ($directory in ($program.directories | Sort-Object Length -Descending)) {
            Remove-EmptyOwnedDirectory $directory
        }
        $remaining = @([IO.Directory]::EnumerateFileSystemEntries($root))
        if ($remaining.Count -eq 1 -and $remaining[0] -eq $markerPath) {
            Remove-OwnedFile $markerPath
            Remove-EmptyOwnedDirectory $root
        } else {
            Write-Output '已保留安装目录中的个人文件、修改过的文件和安装所有权记录。'
        }
    }
    if ($data) {
        foreach ($file in $data.files) { Remove-OwnedFile $file }
        foreach ($directory in ($data.directories | Sort-Object Length -Descending)) {
            if ($directory -ne $dataDir) { Remove-EmptyOwnedDirectory $directory }
        }
        $remaining = @([IO.Directory]::EnumerateFileSystemEntries($dataDir))
        if ($remaining.Count -ne 1 -or $remaining[0] -ne $data.markerPath) {
            throw '数据目录在清理期间发生变化，已保留所有权记录。请停止运行中的程序后重试。'
        }
        Remove-OwnedFile $data.markerPath
        Remove-EmptyOwnedDirectory $dataDir
    }
    Write-Output '视频分析 MCP 卸载完成。'
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
