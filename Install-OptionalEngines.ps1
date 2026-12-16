function Read-OptionalEngineCatalog([string]$Path) {
    $catalog = [IO.File]::ReadAllText($Path) | ConvertFrom-Json -AsHashtable
    if ($catalog.format -ne 1 -or $catalog.platform -cne 'win32' -or $catalog.architecture -cne 'x64' -or
        $catalog.python -cne '3.12' -or $catalog.engines -isnot [array]) { throw '可选引擎平台清单无效。' }
    return $catalog
}

function Select-OptionalEngines($Catalog, [string[]]$Selection, [bool]$Interactive) {
    $names = @($Selection | ForEach-Object { $_ -split '[,\s]+' } | Where-Object { $_ })
    if ($Interactive -and !$names.Count) {
        Write-Host '输入多个编号时用空格或逗号隔开。直接回车安装核心组件。'
        for ($i = 0; $i -lt $Catalog.engines.Count; $i++) {
            $entry = $Catalog.engines[$i]
            $recommended = if ($entry.id -eq $Catalog.recommended) { '（文本压缩推荐）' } else { '' }
            Write-Host "[$($i + 1)] $($entry.label)$recommended"
        }
        $numbers = @((Read-Host '选择可选引擎') -split '[,\s]+' | Where-Object { $_ })
        $names = foreach ($number in $numbers) {
            if ($number -notmatch '^[1-6]$' -or [int]$number -gt $Catalog.engines.Count) { throw "未知的编号 $number" }
            $Catalog.engines[[int]$number - 1].id
        }
    }
    foreach ($name in $names) {
        if ($name -cnotin $Catalog.engines.id) { throw "未知的可选引擎 $name" }
    }
    return @($Catalog.engines | Where-Object { $_.id -cin $names })
}

function Test-OptionalCuda {
    $nvidia = Get-Executable 'nvidia-smi.exe' @((Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'))
    if (!$nvidia) { return $false }
    $drivers = @(& $nvidia --query-gpu=driver_version --format=csv,noheader 2>$null)
    if ($LASTEXITCODE -ne 0) { return $false }
    return [bool]($drivers | Where-Object { $_ -match '^\d+\.\d+$' -and [version]$_ -ge [version]'570.00' } | Select-Object -First 1)
}

function Get-OptionalComponentsReport($Catalog, $Selected, $Dependencies) {
    $results = foreach ($entry in $Selected) {
        $reason = if (!$Dependencies.python.path) { 'python_3_12_x64_missing' }
        elseif ($entry.device -eq 'cuda' -and !(Test-OptionalCuda)) { 'cuda_hardware_or_driver_missing' }
        @{ id=$entry.id; status=$(if ($reason) {'skipped'} else {'planned'}); reason=$reason }
    }
    return [ordered]@{ platform=$Catalog.platform; architecture=$Catalog.architecture; recommended=$Catalog.recommended
        selected=@($Selected.id | Where-Object { $_ }); results=@($results)
        catalog=@($Catalog.engines | ForEach-Object { @{ id=$_.id; label=$_.label; device=$_.device; manifestId=$_.manifestId } }) }
}

function Invoke-EnginePython([string]$Python, [string[]]$Arguments) {
    $messages = @(& $Python @Arguments 2>&1)
    if ($LASTEXITCODE -ne 0) {
        $detail = ($messages | Select-Object -Last 4) -join [Environment]::NewLine
        throw "Python 依赖或引擎校验失败。$([Environment]::NewLine)$detail"
    }
    return $messages
}

function Receive-EngineAsset($Asset, [string]$Output) {
    $uri = [uri]$Asset.url
    if ($uri.Scheme -cne 'https' -or $uri.UserInfo -or $uri.Host -cnotin @(
        'github.com','raw.githubusercontent.com','huggingface.co','openaipublic.blob.core.windows.net') -or
        $Asset.sha256 -cnotmatch '^[a-f0-9]{64}$') { throw '模型下载清单无效。' }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Output))
    Invoke-WebRequest -Uri $uri -TimeoutSec 900 -MaximumRedirection 5 -OutFile $Output
    if ((Get-Sha256 $Output) -cne $Asset.sha256) { throw "模型校验失败 $($Asset.name)" }
}

function Install-OptionalEngine($Entry, $Dependencies, [string]$ComponentDir, [string]$FinalDir, [string]$StagePath) {
    $venv = Join-Path $ComponentDir '.venv'
    Invoke-EnginePython $Dependencies.python.path @('-I','-B','-m','venv','--copies',$venv) | Out-Null
    $python = Join-Path $venv 'Scripts\python.exe'
    $pip = @('-I','-B','-m','pip','--isolated','install','--disable-pip-version-check','--no-input',
        '--no-cache-dir','--timeout','25','--retries','1','--only-binary',':all:')
    if ($Entry.torch) {
        $torchIndex = if ($Entry.device -eq 'cuda') { 'https://download.pytorch.org/whl/cu128' }
        else { 'https://download.pytorch.org/whl/cpu' }
        Invoke-EnginePython $python ($pip + @('--index-url',$torchIndex,$Entry.torch)) | Out-Null
    }
    Invoke-EnginePython $python ($pip + @('--index-url','https://pypi.org/simple') + @($Entry.packages)) | Out-Null

    $models = [Collections.Generic.List[object]]::new()
    foreach ($asset in $Entry.assets) {
        $file = Resolve-ChildFile $ComponentDir $asset.name
        if ($asset.wheelModel) {
            $modelPaths = @(Invoke-EnginePython $python @('-I','-B','-c',
                'from importlib.util import find_spec; from pathlib import Path; import sys; print(Path(find_spec("rapidocr_onnxruntime").origin).parent / "models" / sys.argv[1])',
                $asset.wheelModel))
            $origin = [IO.Path]::GetFullPath([string]($modelPaths | Select-Object -Last 1))
            $attributes = Get-SafeAttributes $origin
            if (!$origin.StartsWith($venv + '\', [StringComparison]::OrdinalIgnoreCase) -or $null -eq $attributes -or
                ($attributes -band [IO.FileAttributes]::Directory) -or (Get-Sha256 $origin) -cne $asset.sha256) {
                throw "RapidOCR 自带模型校验失败 $($asset.name)"
            }
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
            [IO.File]::Copy($origin, $file)
        } else { Receive-EngineAsset $asset $file }
        if ($asset.primary) {
            $model = @{ path=(Resolve-ChildFile $FinalDir $asset.name); sha256=$asset.sha256 }
            foreach ($key in 'role','modelId','revision') { if ($asset[$key]) { $model[$key] = $asset[$key] } }
            $models.Add($model)
        }
    }
    Invoke-EnginePython $python @('-I','-B','-c',$Entry.importCheck) | Out-Null
    if ($Entry.worker) {
        $script = Join-Path $StagePath ('chatgpt-video-mcp\engine-bridges\' + $Entry.worker)
        $args = @('-E','-s','-B','-X','utf8',$script)
        foreach ($argument in $Entry.healthArgs) {
            $args += if ($argument.StartsWith('file:')) { Resolve-ChildFile $ComponentDir $argument.Substring(5) }
            elseif ($argument -eq 'ffmpeg:') { $Dependencies.ffmpeg.path }
            else { $argument }
        }
        $health = @(Invoke-EnginePython $python ($args + '--health')) | Select-Object -Last 1
        if (!(($health | ConvertFrom-Json -AsHashtable).ready)) { throw '引擎自检未通过。' }
    }
    $installed = @{
        manifestId=$Entry.manifestId; engine=$Entry.engine; status='passed'; backend=$Entry.device
        python=(Join-Path $FinalDir '.venv\Scripts\python.exe'); models=$models.ToArray()
    }
    if ($Entry.tokenizerCache) { $installed.tokenizerCache = Join-Path $FinalDir $Entry.tokenizerCache }
    return $installed
}

function Install-SelectedEngines($Selected, $Dependencies, [string]$StagePath, [string]$FinalRoot, $Tracked, $Report) {
    $manifestRelative = 'managed-engines/installed-manifest.json'
    $manifest = Resolve-ChildFile $StagePath $manifestRelative
    $installed = [ordered]@{}
    if ($Tracked.ContainsKey($manifestRelative) -and [IO.File]::Exists($manifest) -and
        (Get-Sha256 $manifest) -ceq $Tracked[$manifestRelative]) {
        $prior = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json -AsHashtable
        if ($prior.engines -is [Collections.IDictionary]) { $installed = $prior.engines }
    }
    $results = @($Report.results | Where-Object status -eq 'planned')
    $newRegistration = $false
    foreach ($result in $results) {
        $entry = $Selected | Where-Object id -eq $result.id | Select-Object -First 1
        if ($installed.Contains($entry.id)) { $result.status = 'already_installed'; continue }
        $folder = if ($entry.id -eq 'faster-whisper') {'asr-runtime'} else {'managed-engines/' + $entry.id}
        $component = Resolve-ChildFile $StagePath $folder
        if ($null -ne (Get-SafeAttributes $component) -or ([IO.File]::Exists($manifest) -and !$installed.Count)) {
            $result.status = 'skipped'; $result.reason = 'existing_files_preserved'; continue
        }
        try {
            [void][IO.Directory]::CreateDirectory($component)
            $final = Resolve-ChildFile $FinalRoot $folder
            $previousTmp = $env:TEMP
            $previousTmp2 = $env:TMP
            $temp = Join-Path $component '.install-temp'
            [void][IO.Directory]::CreateDirectory($temp)
            try {
                $env:TEMP = $env:TMP = $temp
                $managed = Install-OptionalEngine $entry $Dependencies $component $final $StagePath
            } finally {
                $env:TEMP = $previousTmp
                $env:TMP = $previousTmp2
            }
            Remove-StageDirectory $temp $component
            # The uninstall manifest tracks files. Remove empty venv scaffolding
            # now so each remaining directory has a tracked descendant.
            $directories = Get-StageFiles $component -IncludeDirectories |
                Where-Object { [IO.Directory]::Exists($_) } | Sort-Object Length -Descending
            foreach ($directory in $directories) {
                if (!([IO.Directory]::EnumerateFileSystemEntries($directory) | Select-Object -First 1)) {
                    [IO.Directory]::Delete($directory, $false)
                }
            }
            $newFiles = @{}
            foreach ($file in (Get-StageFiles $component)) {
                $newFiles[[IO.Path]::GetRelativePath($StagePath, $file).Replace('\','/')] = Get-Sha256 $file
            }
            foreach ($file in $newFiles.Keys) { $Tracked[$file] = $newFiles[$file] }
            $installed[$entry.id] = $managed
            $newRegistration = $true
            $result.status = 'installed'
        } catch {
            $result.status = 'skipped'
            $result.reason = 'package_model_or_hardware_unavailable'
            $result.detail = $_.Exception.Message
            try { Remove-StageDirectory $component ([IO.Path]::GetDirectoryName($component)) }
            catch {
                # The component was created by this run inside the stage. If cleanup
                # cannot verify a safe tree, preserve the core by publishing it separately.
                $occupied = [IO.Path]::GetFullPath($component)
                $stagePrefix = $StagePath.TrimEnd('\') + '\'
                if (!$occupied.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase)) { throw }
                $quarantine = Join-Path ([IO.Path]::GetDirectoryName($StagePath)) ('.vmp-optional-' + [guid]::NewGuid().ToString('N'))
                [IO.Directory]::Move($occupied, $quarantine)
                $result.cleanupLocation = $quarantine
            }
        }
    }
    if ($newRegistration) {
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($manifest))
        [IO.File]::WriteAllText($manifest, (@{ format=1; platform='win32'; architecture='x64'; engines=$installed } | ConvertTo-Json -Depth 8 -Compress))
        $Tracked[$manifestRelative] = Get-Sha256 $manifest
    }
    return @($installed.Values | ForEach-Object manifestId)
}
