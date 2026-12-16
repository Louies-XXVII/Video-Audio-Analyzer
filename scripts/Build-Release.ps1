#requires -Version 7.0
<#
.SYNOPSIS
    从当前仓库源码离线构建 Windows x64 安装包。
.EXAMPLE
    pwsh -NoProfile -File .\scripts\Build-Release.ps1 -RuntimeRoot 'D:\Downloads\Video-Analysis-MCP'
.NOTES
    RuntimeRoot 指向原发行包解压后包含 payload 的目录，只从那里读取三个 EXE。
    省略时要求这三个文件已经按清单路径放入仓库。脚本不运行它们。
    修改已有源码即可重新构建。包内校验清单按实际内容生成，仓库清单保持原样。
    增删发行路径或更换 EXE 时，需审查新清单后同步更新下方清单指纹。
#>
[CmdletBinding()]
param([ValidateNotNullOrEmpty()][string]$RuntimeRoot)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (!$RuntimeRoot) { $RuntimeRoot = $repo }
$runtime = (Resolve-Path -LiteralPath $RuntimeRoot).ProviderPath

function Get-ReleaseFile([string]$Root, [string]$Relative) {
    $path = $Root
    foreach ($part in $Relative.Split('/')) {
        $path = [IO.Path]::Combine($path, $part)
        if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) {
            throw "不能通过链接读取发行文件 $Relative"
        }
    }
    if (![IO.File]::Exists($path)) { throw "缺少普通文件 $Relative" }
    return $path
}

function Get-ReleaseDigest([byte[]]$Bytes) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash($Bytes)).Replace('-','').ToLowerInvariant() }
    finally { $hash.Dispose() }
}

# 固定原清单的 184 个路径及顺序。EXE 保留整行，其余只取路径，按 LF 连接，无末尾换行。
# 在读取任何载荷之前校验指纹，防止同名替换清单项、追加测试、日志或本机配置。
$pinnedList = '8932ad292b1fb4767f72f24edf8465077321e67880fb43f7210221a59ef24f09'
$manifest = Get-ReleaseFile $repo 'SHA256SUMS.txt'
$lines = [IO.File]::ReadAllLines($manifest)
$identity = foreach ($line in $lines) {
    if ($line -cnotmatch '^[0-9a-f]{64}  [A-Za-z0-9_./-]+$') { throw 'SHA256SUMS.txt 有无效记录。' }
    if ($line.EndsWith('.exe')) { $line } else { $line.Substring(66) }
}
$fingerprint = Get-ReleaseDigest ([Text.Encoding]::UTF8.GetBytes($identity -join [char]10))
if ($lines.Count -ne 184 -or $fingerprint -cne $pinnedList) {
    throw "发行路径列表或 EXE 校验值发生变化。审查 SHA256SUMS.txt 后再构建。当前指纹 $fingerprint"
}

$files = foreach ($line in $lines) {
    $name = $line.Substring(66)
    $binary = $name.EndsWith('.exe')
    if ($binary -and ![IO.File]::Exists((Join-Path $runtime $name))) {
        throw "缺少 $name。请用 -RuntimeRoot 指定原发行包解压后含 payload 的目录。"
    }
    $path = if ($binary) { Get-ReleaseFile $runtime $name }
            elseif ($name -ceq 'README.md') { Get-ReleaseFile $repo 'docs/WINDOWS.md' }
            else { Get-ReleaseFile $repo $name }
    [pscustomobject]@{ Name=$name; Path=$path; Binary=$binary; OriginalHash=$line.Substring(0,64) }
}

function New-ReleaseEntry($Archive, [string]$Name) {
    $entry = $Archive.CreateEntry($Name, [IO.Compression.CompressionLevel]::Optimal)
    $entry.LastWriteTime = [DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
    return $entry.Open()
}

# 在新建的临时文件中完成压缩与校验。仅当所有输入通过时才发布 ZIP。
$dist = Join-Path $repo 'dist'
$folder = [IO.Directory]::CreateDirectory($dist)
if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'dist 不能是链接或目录联接。' }
$temp = Join-Path $dist ('.build-' + [guid]::NewGuid().ToString('N') + '.tmp')
$output = [IO.File]::Open($temp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
try {
    try {
        $zip = [IO.Compression.ZipArchive]::new($output, [IO.Compression.ZipArchiveMode]::Create, $true)
        try {
            $checksums = foreach ($file in $files) {
                $source = [IO.File]::OpenRead($file.Path)
                try {
                    $entry = New-ReleaseEntry $zip $file.Name
                    $hash = [Security.Cryptography.SHA256]::Create()
                    try {
                        $writer = [Security.Cryptography.CryptoStream]::new($entry, $hash, [Security.Cryptography.CryptoStreamMode]::Write)
                        try { $source.CopyTo($writer); $writer.FlushFinalBlock() }
                        finally { $writer.Dispose() }
                        $actual = [BitConverter]::ToString($hash.Hash).Replace('-','').ToLowerInvariant()
                    } finally { $hash.Dispose(); $entry.Dispose() }
                } finally { $source.Dispose() }
                if ($file.Binary -and $actual -cne $file.OriginalHash) {
                    throw "运行文件 SHA-256 不匹配，请核对原发行包版本。$($file.Name)"
                }
                "$actual  $($file.Name)"
            }
            $bytes = [Text.Encoding]::UTF8.GetBytes(($checksums -join [char]10) + [char]10)
            $entry = New-ReleaseEntry $zip 'SHA256SUMS.txt'
            try { $entry.Write($bytes, 0, $bytes.Length) } finally { $entry.Dispose() }
        } finally { $zip.Dispose() }
    } finally { $output.Dispose() }
    $suffix = (Get-ReleaseDigest $bytes).Substring(0,12)
    $destination = Join-Path $dist "Video-Analysis-MCP-Windows-x64-$suffix.zip"
    if ([IO.File]::Exists($destination)) { throw "同名安装包已存在，未覆盖。$destination" }
    [IO.File]::Move($temp, $destination)
} finally {
    if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
}

[pscustomobject]@{
    Archive = $destination
    Entries = $files.Count + 1
    SHA256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $destination).Hash.ToLowerInvariant()
}
