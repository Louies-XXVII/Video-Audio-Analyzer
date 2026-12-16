$script:videoConfigProcess = $null

function Stop-VideoMonitorConfig {
    $process = $script:videoConfigProcess
    $script:videoConfigProcess = $null
    if (!$process) { return }
    try {
        try { $process.StandardInput.Close() } catch {}
        if (!$process.WaitForExit(3000)) { $process.Kill($true) }
    } catch {
        # Closing an already-exited helper is harmless.
    } finally { $process.Dispose() }
}

function Invoke-VideoMonitorConfig([string]$Action, [hashtable]$Arguments = @{}, [switch]$AllowPasswordRequired) {
    if (!$script:videoConfigProcess -or $script:videoConfigProcess.HasExited) {
        Stop-VideoMonitorConfig
        $node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
        if (!(Test-Path -LiteralPath $node -PathType Leaf)) {
            $node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        }
        if (!$node) { throw '找不到 Node.js，请检查安装。' }
        $helper = Join-Path $PSScriptRoot 'video-monitor-config.mjs'
        if (!(Test-Path -LiteralPath $helper -PathType Leaf)) { throw '找不到视频分析设置程序。' }
        $startInfo = [Diagnostics.ProcessStartInfo]::new($node)
        $startInfo.WorkingDirectory = $PSScriptRoot
        $startInfo.ArgumentList.Add($helper)
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $startInfo.RedirectStandardInput = $true
        $startInfo.RedirectStandardOutput = $true
        $startInfo.RedirectStandardError = $true
        $encoding = [Text.UTF8Encoding]::new($false)
        $startInfo.StandardInputEncoding = $encoding
        $startInfo.StandardOutputEncoding = $encoding
        $startInfo.StandardErrorEncoding = $encoding
        foreach ($key in 'CONTROL_PLANE_API_KEY','OPENAI_TUNNEL_API_KEY','VIDEO_EXTRACT_COOKIES_FILE','NODE_OPTIONS') {
            [void]$startInfo.Environment.Remove($key)
        }
        $script:videoConfigProcess = [Diagnostics.Process]::Start($startInfo)
        $script:videoConfigProcess.BeginErrorReadLine()
    }
    $process = $script:videoConfigProcess
    $timeout = $false
    try {
        $response = $process.StandardOutput.ReadLineAsync()
        $request = $Arguments + @{ action = $Action }
        $process.StandardInput.WriteLine(($request | ConvertTo-Json -Depth 8 -Compress))
        $process.StandardInput.Flush()
        if (!$response.Wait(30000)) {
            $timeout = $true
            throw 'Request timed out.'
        }
        $result = $response.GetAwaiter().GetResult() | ConvertFrom-Json -AsHashtable
        if ($result -isnot [System.Collections.IDictionary]) { throw 'Invalid settings response.' }
    } catch {
        Stop-VideoMonitorConfig
        if ($timeout) { throw '设置操作超时，请重试。' }
        throw '设置程序没有返回有效结果。'
    }
    if (!$result.ok) {
        if ($Action -like 'auth.browser.*') {
            throw (Get-VideoBrowserAuthorizationError ([string]$result.code))
        }
        if ($Action -like 'localfile.*') {
            $message = switch ($result.code) {
                'settings_busy' { '本地音视频暂存记录正被占用或无法写入，请稍后重试。' }
                'settings_lock_conflict' { '本地音视频暂存记录的锁文件存在冲突。请检查同名的 .lock 文件。' }
                'local_file_invalid' { '无法读取所选文件。请选择本机可以播放的视频或音频文件。' }
                'local_video_not_found' { '找不到这条暂存记录，请刷新列表后重试。' }
                default { '无法更新本地音视频列表。请检查文件和本地文件权限。' }
            }
            $failure = [InvalidOperationException]::new($message)
            $failure.Data['VideoMonitorCode'] = [string]$result.code
            throw $failure
        }
        if ($Action -like 'engines.*') {
            switch ($result.code) {
                'engine_unready' { throw '根目录及下两层未找到能通过此引擎健康检查的入口。' }
                'engine_stale' { throw '引擎列表已更新，请重新打开设置后再试。' }
                'engine_invalid' { throw '项目目录或引擎配置无效。' }
                'engine_protected' { throw '仅可移除外部导入的项目。' }
            }
        }
        if ($result.code -eq 'settings_busy') { throw '本机设置文件正被占用或无法写入，请稍后重试。' }
        if ($result.code -eq 'settings_lock_conflict') { throw '本机设置的锁文件存在冲突。请检查同名的 .lock 文件。' }
        if ($result.code -eq 'invalid_budget') {
            throw '分析参数超出允许范围。请检查各项上下限，模型上下文 Token 必须大于正文预算与回复预留之和。'
        }
        switch ($Action) {
            'auth.import' {
                switch ($result.code) {
                    'cookie_password_required' {
                        if ($AllowPasswordRequired) { return $result }
                        throw '请输入导出 Cookie 时设置的密码。'
                    }
                    'cookie_unlock_failed' { throw '无法解密。请核对导出密码，并确认 Cookie 文件完整。' }
                    'cookie_site_mismatch' { throw '文件中没有匹配的 Cookie。请核对网址和导出时选中的站点。' }
                    'cookie_expired' { throw '所填网站的 Cookie 已过期。请重新登录网站，再导出并导入新的备份。' }
                    'cookie_invalid' { throw '无法读取 Cookie 文件。请选择有效的 Netscape、JSON 或 Cookie Editor v2 加密备份。' }
                    default { throw '无法导入。请确认网址正确，并检查 Cookie 文件及本地文件权限。' }
                }
            }
            'auth.delete' { throw '无法删除这条授权，请重试。' }
            'cache.clear' { throw '无法清理缓存，请确认缓存目录可用后重试。' }
            default { throw '无法读取或保存设置，请检查参数及本地文件权限。' }
        }
    }
    return $result
}

function Get-VideoContextMinimum($Budget) {
    [Math]::Max([decimal]$Budget.settingsBounds.contextTokens[1],
        [decimal]$Budget.config.textTokens + [decimal]$Budget.config.outputReserveTokens + 1)
}

function New-VideoSettingsButton([string]$Text) {
    $button = [Windows.Forms.Button]::new()
    $button.Text = $Text
    $button.AutoSize = $true
    $button.MinimumSize = [Drawing.Size]::new(0,30)
    return $button
}

function New-VideoSettingsGrid {
    $grid = [Windows.Forms.TableLayoutPanel]::new()
    $grid.Dock = 'Fill'
    $grid.AutoScroll = $true
    $grid.ColumnCount = 2
    $grid.Padding = [Windows.Forms.Padding]::new(10)
    [void]$grid.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
    [void]$grid.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent',100))
    return $grid
}

function Protect-VideoScrollWheel($Control) {
    $Control.Add_MouseWheel({
        param($sender,$e)
        if (($sender -is [Windows.Forms.ComboBox] -and $sender.DroppedDown) -or
            ($sender -is [Windows.Forms.NumericUpDown] -and $sender.ContainsFocus)) { return }

        $e.Handled = $true
        $grid = $sender.Parent
        $position = $grid.AutoScrollPosition
        $grid.AutoScrollPosition = [Drawing.Point]::new(-$position.X,[Math]::Max(0,-$position.Y - $e.Delta))
    })
}

function Add-VideoSettingsRow($Grid, $Control, [int]$Height = 0, [string]$Caption) {
    $row = $Grid.RowCount
    $Grid.RowCount += 1
    $style = if ($Height -gt 0) { [Windows.Forms.RowStyle]::new('Absolute',$Height) }
        else { [Windows.Forms.RowStyle]::new('AutoSize') }
    [void]$Grid.RowStyles.Add($style)
    if ($Caption) {
        $label = [Windows.Forms.Label]::new()
        $label.Text = $Caption
        $label.AutoSize = $true
        $label.Anchor = 'Left'
        $label.Margin = [Windows.Forms.Padding]::new(3,5,14,5)
        $label.TextAlign = 'MiddleLeft'
        $Grid.Controls.Add($label,0,$row)
        $Control.Anchor = 'Left, Right'
        $Control.Margin = [Windows.Forms.Padding]::new(3,5,3,5)
        $Grid.Controls.Add($Control,1,$row)
    } else {
        if ($Height -eq 0) {
            $Control.AutoSize = $true
            if ($Control -is [Windows.Forms.Panel]) { $Control.AutoSizeMode = 'GrowAndShrink' }
        }
        if ($Control -is [Windows.Forms.Label]) { $Control.Anchor = 'Left' }
        else { $Control.Dock = 'Fill' }
        $Grid.Controls.Add($Control,0,$row)
        $Grid.SetColumnSpan($Control,2)
    }
    if ($Control -is [Windows.Forms.ComboBox] -or $Control -is [Windows.Forms.NumericUpDown]) {
        Protect-VideoScrollWheel $Control
    }
}

function Get-VideoOcrRailSpan($Range) {
    $inset = [Math]::Ceiling($Range.MinimumThumb.Width / 2)
    return @{ Left = $inset; Width = [Math]::Max(1,$Range.Track.ClientSize.Width - 2 * $inset) }
}

function Update-VideoOcrThumbPositions($Range) {
    $size = [int][Math]::Round(18 * $Range.Track.DeviceDpi / 96)
    $minimumHeight = 2 * $size + 5
    if ($Range.Track.MinimumSize.Height -ne $minimumHeight) {
        $Range.Track.MinimumSize = [Drawing.Size]::new(0,$minimumHeight)
    }
    $centre = [int]($Range.Track.ClientSize.Height / 2)
    $Range.MinimumThumb.Size = $Range.MaximumThumb.Size = [Drawing.Size]::new($size,$size)
    $span = Get-VideoOcrRailSpan $Range
    $left = $span.Left - [Math]::Ceiling($size / 2)
    $Range.MinimumThumb.Location = [Drawing.Point]::new([int][Math]::Round($left + $span.Width * $Range.Minimum / 90),$centre - $size)
    $Range.MaximumThumb.Location = [Drawing.Point]::new([int][Math]::Round($left + $span.Width * $Range.Maximum / 90),$centre + 1)
    $Range.Track.Invalidate()
}

function Set-VideoOcrRange($Range, [int]$Minimum, [int]$Maximum, [bool]$Locked) {
    $Range.Syncing = $true
    try {
        $Range.Invalid.Clear()
        $Range.Minimum = $Minimum
        $Range.Maximum = $Maximum
        $Range.Locked = $Locked
        $Range.MinimumBox.Text = [string]$Minimum
        $Range.MaximumBox.Text = [string]$Maximum
        $Range.MinimumThumb.AccessibleDescription = "${Minimum}%"
        $Range.MaximumThumb.AccessibleDescription = "${Maximum}%"
        $Range.LockBox.Checked = $Locked
        $Range.Feedback.Text = $Range.Help
        Update-VideoOcrThumbPositions $Range
    } finally { $Range.Syncing = $false }
}

function Move-VideoOcrThumb($Range, [bool]$Minimum, [int]$Value) {
    $value = [Math]::Clamp($Value,0,90)
    if ($Range.Locked) { Set-VideoOcrRange $Range $value $value $true }
    elseif ($Minimum) { Set-VideoOcrRange $Range ([Math]::Min($value,$Range.Maximum - 1)) $Range.Maximum $false }
    else { Set-VideoOcrRange $Range $Range.Minimum ([Math]::Max($value,$Range.Minimum + 1)) $false }
}

function Read-VideoOcrRangeInput($Box, [int]$Original) {
    $range = $Box.Tag
    if ($range.Invalid[$Box.Name]) { return }
    $number = 0.0
    if (![double]::TryParse($Box.Text,[Globalization.NumberStyles]::Float,
        [Globalization.CultureInfo]::CurrentCulture,[ref]$number) -or ![double]::IsFinite($number)) {
        Set-VideoOcrRangeInputError $Box $Original '请输入有限数值。已保留原值。'
        return
    }
    return [int][Math]::Clamp([double][Math]::Truncate($number),[double]0,[double]90)
}

function Set-VideoOcrRangeInputError($Box, [int]$Original, [string]$Message) {
    $Box.Text = [string]$Original
    $Box.Tag.Invalid[$Box.Name] = $true
    $Box.Tag.Feedback.Text = $Message
}

function Set-VideoOcrRangeInput($Box) {
    $range = $Box.Tag
    $minimum = $Box -eq $range.MinimumBox
    $old = if ($minimum) { $range.Minimum } else { $range.Maximum }
    $value = Read-VideoOcrRangeInput $Box $old
    if ($null -eq $value -or $value -eq $old) { return }
    $other = if ($minimum) { $range.Maximum } else { $range.Minimum }
    if ($range.Locked -or $value -eq $other) { Set-VideoOcrRange $range $value $value $true; return }
    if (($minimum -and $value -gt $other) -or (!$minimum -and $value -lt $other)) {
        Set-VideoOcrRangeInputError $Box $old 'Min 不能大于 Max。已保留原值。'
        return
    }
    Move-VideoOcrThumb $range $minimum $value
}

function Save-VideoOcrRangeInput($Range) {
    $min = Read-VideoOcrRangeInput $Range.MinimumBox $Range.Minimum
    $max = Read-VideoOcrRangeInput $Range.MaximumBox $Range.Maximum
    if ($null -eq $min -or $null -eq $max) { return $false }
    if ($Range.Locked) {
        if ($max -ne $Range.Maximum) { $min = $max } else { $max = $min }
    } elseif ($min -gt $max) {
        $box = if ($min -ne $Range.Minimum) { $Range.MinimumBox } else { $Range.MaximumBox }
        $old = if ($box -eq $Range.MinimumBox) { $Range.Minimum } else { $Range.Maximum }
        Set-VideoOcrRangeInputError $box $old 'Min 不能大于 Max。已保留原值。'
        return $false
    }
    Set-VideoOcrRange $Range $min $max ($min -eq $max)
    return $true
}

function Get-VideoOcrPointerValue($Range, [int]$X) {
    $span = Get-VideoOcrRailSpan $Range
    return [int][Math]::Clamp([int][Math]::Round(($X - $span.Left) * 90 / $span.Width),[int]0,[int]90)
}

function Add-VideoOcrRangeSettings($Grid, $Config) {
    $range = @{ Syncing = $false; Dragging = $null
        Help = '一侧需求满足后，另一侧可使用全部余量；设为 0% / 0% 即关闭 OCR' }
    $range.Track = [Windows.Forms.Panel]::new()
    $range.Invalid = @{}
    $range.Track.Name = 'ocrRangeTrack'
    $range.Track.Height = 42
    $range.Track.Tag = $range
    $range.Track.AccessibleName = '双方竞争时的 OCR 目标范围（0–90%）'
    $range.Track.Add_MouseDown({
        param($sender,$eventArgs)
        if ($eventArgs.Button -ne [Windows.Forms.MouseButtons]::Left) { return }
        $range = $sender.Tag
        $value = Get-VideoOcrPointerValue $range $eventArgs.X
        $minimum = [Math]::Abs($value - $range.Minimum) -le [Math]::Abs($value - $range.Maximum)
        $thumb = if ($minimum) { $range.MinimumThumb } else { $range.MaximumThumb }
        [void]$thumb.Focus()
        Move-VideoOcrThumb $range $minimum $value
    })
    foreach ($end in 'Minimum','Maximum') {
        $thumb = [Windows.Forms.Button]::new()
        $thumb.Name = "ocr${end}Thumb"
        $thumb.AccessibleName = if ($end -eq 'Minimum') { 'OCR 最小份额滑块' } else { 'OCR 最大份额滑块' }
        $thumb.FlatStyle = 'Flat'
        $thumb.Text = if ($end -eq 'Minimum') { '▼' } else { '▲' }
        $thumb.Padding = [Windows.Forms.Padding]::new(0)
        $thumb.Tag = $range
        $thumb.Add_PreviewKeyDown({
            param($sender,$eventArgs)
            if ($eventArgs.KeyCode -in 'Left','Right','Home','End') { $eventArgs.IsInputKey = $true }
        })
        $thumb.Add_KeyDown({
            param($sender,$eventArgs)
            $range = $sender.Tag
            $minimum = $sender -eq $range.MinimumThumb
            $value = if ($minimum) { $range.Minimum } else { $range.Maximum }
            switch ($eventArgs.KeyCode) {
                'Left' { $value-- }
                'Right' { $value++ }
                'Home' { $value = 0 }
                'End' { $value = 90 }
                default { return }
            }
            $eventArgs.SuppressKeyPress = $true
            Move-VideoOcrThumb $range $minimum $value
        })
        $thumb.Add_MouseDown({
            param($sender,$eventArgs)
            if ($eventArgs.Button -eq [Windows.Forms.MouseButtons]::Left) { $sender.Tag.Dragging = $sender }
        })
        $thumb.Add_MouseMove({
            param($sender,$eventArgs)
            $range = $sender.Tag
            if ($range.Dragging -ne $sender -or $eventArgs.Button -ne [Windows.Forms.MouseButtons]::Left) { return }
            $point = $range.Track.PointToClient($sender.PointToScreen($eventArgs.Location))
            Move-VideoOcrThumb $range ($sender -eq $range.MinimumThumb) (Get-VideoOcrPointerValue $range $point.X)
        })
        $thumb.Add_MouseUp({
            param($sender,$eventArgs)
            if ($eventArgs.Button -eq [Windows.Forms.MouseButtons]::Left) { $sender.Tag.Dragging = $null }
        })
        $thumb.Add_MouseCaptureChanged({
            param($sender,$eventArgs)
            if (!$sender.Capture -and $sender.Tag.Dragging -eq $sender) { $sender.Tag.Dragging = $null }
        })
        $range["${end}Thumb"] = $thumb
        $range.Track.Controls.Add($thumb)
    }
    $range.Track.Add_Resize({ param($sender,$eventArgs) Update-VideoOcrThumbPositions $sender.Tag })
    $range.Track.Add_DpiChangedAfterParent({ param($sender,$eventArgs) Update-VideoOcrThumbPositions $sender.Tag })
    $range.Track.Add_Paint({
        param($sender,$eventArgs)
        $range = $sender.Tag
        $span = Get-VideoOcrRailSpan $range
        $y = [int]($sender.ClientSize.Height / 2)
        $eventArgs.Graphics.DrawLine([Drawing.SystemPens]::ControlDark,$span.Left,$y,($span.Left + $span.Width),$y)
        $minX = [int]($span.Left + [Math]::Round($span.Width * $range.Minimum / 90))
        $maxX = [int]($span.Left + [Math]::Round($span.Width * $range.Maximum / 90))
        $eventArgs.Graphics.FillRectangle([Drawing.SystemBrushes]::Highlight,$minX,$y,($maxX - $minX),2)
    })
    $inputRow = [Windows.Forms.FlowLayoutPanel]::new()
    $inputRow.WrapContents = $false
    foreach ($end in 'Minimum','Maximum') {
        $label = [Windows.Forms.Label]::new()
        $label.Text = if ($end -eq 'Minimum') { 'Min (%)' } else { 'Max (%)' }
        $label.AutoSize = $true
        $label.Margin = [Windows.Forms.Padding]::new(5,7,2,0)
        $box = [Windows.Forms.TextBox]::new()
        $box.Name = "ocr${end}Input"
        $box.AccessibleName = $label.Text
        $box.Width = 58
        $box.TextAlign = 'Right'
        $box.Tag = $range
        $box.Add_TextChanged({ param($sender,$eventArgs) $sender.Tag.Invalid.Remove($sender.Name) })
        $box.Add_Leave({ param($sender,$eventArgs) [void](Set-VideoOcrRangeInput $sender) })
        $box.Add_KeyDown({
            param($sender,$eventArgs)
            if ($eventArgs.KeyCode -ne 'Enter') { return }
            $eventArgs.SuppressKeyPress = $true
            [void](Set-VideoOcrRangeInput $sender)
        })
        $range["${end}Box"] = $box
        $inputRow.Controls.AddRange(@($label,$box))
    }
    $range.LockBox = [Windows.Forms.CheckBox]::new()
    $range.LockBox.Name = 'ocrShareLocked'
    $range.LockBox.Text = 'Max = Min'
    $range.LockBox.AutoSize = $true
    $range.LockBox.Margin = [Windows.Forms.Padding]::new(8,6,0,0)
    $range.LockBox.Tag = $range
    $range.LockBox.Add_CheckedChanged({
        param($sender,$eventArgs)
        $range = $sender.Tag
        if ($range.Syncing) { return }
        if ($sender.Checked) { Set-VideoOcrRange $range $range.Minimum $range.Minimum $true }
        elseif ($range.Minimum -eq 90) { Set-VideoOcrRange $range 89 90 $false }
        else { Set-VideoOcrRange $range $range.Minimum ($range.Minimum + 1) $false }
    })
    $inputRow.Controls.Add($range.LockBox)
    $inputRow.AutoSize = $true
    $range.Feedback = [Windows.Forms.Label]::new()
    $range.Feedback.Name = 'ocrRangeFeedback'
    Set-VideoOcrRange $range $Config.ocrMinTextSharePercent $Config.ocrMaxTextSharePercent $Config.ocrShareLocked
    Add-VideoSettingsRow $Grid $range.Track -Caption '双方竞争时的 OCR 目标范围'
    Add-VideoSettingsRow $Grid $inputRow
    Add-VideoSettingsRow $Grid $range.Feedback
    return $range
}

. (Join-Path $PSScriptRoot 'Video-Engine-Settings.ps1')

function Open-VideoTunnelKeySettings {
    $program = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
    $program.WorkingDirectory = $PSScriptRoot
    $program.UseShellExecute = $false
    $program.CreateNoWindow = $true
    foreach ($arg in @('-NoLogo','-NoProfile','-NonInteractive','-STA','-File',(Join-Path $PSScriptRoot 'connect-tunnel.ps1'),'-ConfigureKey','-ConfigureOnly')) {
        $program.ArgumentList.Add($arg)
    }
    return [Diagnostics.Process]::Start($program)
}

function Read-VideoCookieExportPassword($Owner) {
    $form = [Windows.Forms.Form]::new()
    $form.Text = '解锁 Cookie Editor 备份'
    $form.StartPosition = 'CenterParent'
    $form.FormBorderStyle = 'FixedDialog'
    $form.ClientSize = [Drawing.Size]::new(400,140)
    $form.AutoScaleMode = 'Dpi'
    $form.Font = $Owner.Font
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.ShowInTaskbar = $false
    $grid = New-VideoSettingsGrid
    $grid.AutoScroll = $false
    $note = [Windows.Forms.Label]::new()
    $note.Text = '请输入导出 Cookie 文件时设置的密码。'
    $note.TextAlign = 'MiddleLeft'
    Add-VideoSettingsRow $grid $note 28
    $passwordBox = [Windows.Forms.TextBox]::new()
    $passwordBox.UseSystemPasswordChar = $true
    Add-VideoSettingsRow $grid $passwordBox 32
    $actions = [Windows.Forms.FlowLayoutPanel]::new()
    $actions.FlowDirection = 'RightToLeft'
    $cancel = New-VideoSettingsButton '取消'
    $cancel.DialogResult = 'Cancel'
    $unlock = New-VideoSettingsButton '解锁并导入'
    $unlock.DialogResult = 'OK'
    $unlock.Enabled = $false
    $passwordBox.Add_TextChanged({ $unlock.Enabled = $passwordBox.TextLength -gt 0 })
    $actions.Controls.AddRange(@($cancel,$unlock))
    Add-VideoSettingsRow $grid $actions 44
    $form.Controls.Add($grid)
    $form.CancelButton = $cancel
    $form.AcceptButton = $unlock
    $form.ActiveControl = $passwordBox
    try {
        if ($form.ShowDialog($Owner) -eq 'OK') { return $passwordBox.Text }
    } finally {
        $passwordBox.Clear()
        $form.Dispose()
    }
}

function Get-VideoBrowserAuthorizationError([string]$Code) {
    switch ($Code) {
        'invalid_site' { '请输入有效的 HTTPS 视频或网站网址。' }
        'browser_not_available' { '所选浏览器不可用。请重新选择已安装的浏览器。' }
        'browser_unavailable' { '所选浏览器不可用。请重新选择已安装的浏览器。' }
        'browser_authorization_unavailable' { '无法启动本机授权通道。请关闭并重新打开监视器后再试。' }
        'authorization_session_expired' { '登录会话已过期。请重新打开浏览器登录，再手动保存授权。' }
        'authorization_extension_unavailable' { '请在所选浏览器的扩展管理页加载或重新加载配套扩展，然后重试。' }
        'authorization_site_permission_denied' { '浏览器未授予目标站点权限。请重新登录并确认该站点的授权请求。' }
        'settings_busy' { '本机授权文件正被占用或无法写入，请稍后重试。' }
        'settings_lock_conflict' { '本机授权的锁文件存在冲突。请检查同名的 .lock 文件。' }
        'authorization_no_cookies' { '未找到该站点的可用 Cookie。请确认已在所选浏览器中登录。' }
        default { '浏览器授权未完成。请检查网址、所选浏览器和配套扩展后重试。' }
    }
}

function Show-VideoAnalysisSettings($Owner, [string]$PrefillUrl = '', [bool]$ServiceActive = $false,
    [string]$ActiveCacheDirectory = '', [scriptblock]$ReadLocalMcpAddress = $null) {
    $budget = Invoke-VideoMonitorConfig 'budget.get'
    $launcher = (Invoke-VideoMonitorConfig 'launcher.get').settings
    $dialog = [Windows.Forms.Form]::new()
    $dialog.Text = '视频分析设置'
    $dialog.StartPosition = 'CenterParent'
    $dialog.ClientSize = [Drawing.Size]::new(850,650)
    $dialog.MinimumSize = [Drawing.Size]::new(730,560)
    $dialog.AutoScaleMode = 'Dpi'
    $dialog.Font = $Owner.Font
    $dialog.ShowInTaskbar = $false
    $tabs = [Windows.Forms.TabControl]::new()
    $tabs.Dock = 'Fill'
    $budgetTab = [Windows.Forms.TabPage]::new('分析参数（热更新）')
    $accessTab = [Windows.Forms.TabPage]::new('网站授权与引擎')
    $tabs.TabPages.AddRange(@($budgetTab,$accessTab))
    $dialog.Controls.Add($tabs)
    $budgetGrid = New-VideoSettingsGrid
    $accessGrid = New-VideoSettingsGrid
    $budgetTab.Controls.Add($budgetGrid)
    $accessTab.Controls.Add($accessGrid)
    $state = @{ BrowserSession = $null; KeyProcess = $null; CacheDirectory = [string]$launcher.cacheDirectory; Launcher = $launcher }
    $modelProfiles = [string[]]$budget.settingsBounds.modelProfile
    $modelProfileLabels = @{
        openai = 'OpenAI(ChatGPT)'
        anthropic = 'Anthropic(Claude)'
        google = 'Google(Gemini)'
        generic = 'Generic(通用模型)'
    }
    $modelProfile = [Windows.Forms.ComboBox]::new()
    $modelProfile.DropDownStyle = 'DropDownList'
    $modelProfile.Items.AddRange([string[]]@(foreach ($id in $modelProfiles) { $modelProfileLabels[$id] }))
    $state.ModelProfile = [string]$budget.config.modelProfile
    $modelProfile.SelectedItem = $modelProfileLabels[$state.ModelProfile]
    Add-VideoSettingsRow $budgetGrid $modelProfile -Caption '目标模型 Profile'
    $budgetFields = [ordered]@{
        contextTokens = '模型上下文 Token'
        fullFrameThreshold = '完整帧阈值'
        similarityThreshold = '相似度阈值（0.80 到 1）'
        minimumSamplingFps = '最低采样率（帧/秒）'
        noteMaxAudioSharePercent = '扒谱占音频池上限（%）'
        fallbackFrameLimit = '关键帧降级上限'
        scanTimeoutSeconds = '扫描超时（秒）'
        jobStallTimeoutSeconds = '任务无响应超时（秒）'
        jobMaxDurationMinutes = '单任务总上限（分钟）'
    }
    $budgetInputs = @{}
    $budgetOriginal = @{}
    foreach ($name in $budgetFields.Keys) {
        $bounds = $budget.settingsBounds[$name]
        $number = [Windows.Forms.NumericUpDown]::new()
        $number.Maximum = [decimal]$bounds[2]
        $number.Minimum = if ($name -eq 'contextTokens') { Get-VideoContextMinimum $budget } else { [decimal]$bounds[1] }
        $number.Value = [decimal]$budget.config[$name]
        $number.TextAlign = 'Right'
        if ($name -eq 'similarityThreshold') { $number.DecimalPlaces = 3; $number.Increment = [decimal]0.01 }
        elseif ($name -eq 'minimumSamplingFps') { $number.DecimalPlaces = 3; $number.Increment = [decimal]0.1 }
        else { $number.ThousandsSeparator = $true }
        $budgetInputs[$name] = $number
        $budgetOriginal[$name] = $number.Value
        Add-VideoSettingsRow $budgetGrid $number -Caption $budgetFields[$name]
    }
    $earlyStop = [Windows.Forms.CheckBox]::new()
    $earlyStop.Text = '允许模型主动结束读取（需同步通知服务端）'
    $earlyStop.Checked = [bool]$budget.config.allowModelEarlyStop
    $budgetOriginal.allowModelEarlyStop = $earlyStop.Checked
    Add-VideoSettingsRow $budgetGrid $earlyStop
    $ocrRange = Add-VideoOcrRangeSettings $budgetGrid $budget.config
    $state.BudgetConfig = $budget.config
    $saveBudget = New-VideoSettingsButton '保存分析参数'
    $budgetActions = [Windows.Forms.FlowLayoutPanel]::new()
    $budgetActions.Controls.Add($saveBudget)
    Add-VideoSettingsRow $budgetGrid $budgetActions
    $budgetNote = [Windows.Forms.Label]::new()
    $budgetNote.Text = '参数用于下一项新任务。整片起手分辨率在对话中选择。'
    $budgetNote.TextAlign = 'MiddleLeft'
    Add-VideoSettingsRow $budgetGrid $budgetNote

    $sites = [Windows.Forms.ListView]::new()
    $sites.View = 'Details'
    $sites.FullRowSelect = $true
    $sites.MultiSelect = $false
    $sites.HideSelection = $false
    [void]$sites.Columns.Add('已授权网站',300)
    [void]$sites.Columns.Add('保存时间',185)
    Add-VideoSettingsRow $accessGrid $sites 142
    $urlBox = [Windows.Forms.TextBox]::new()
    $urlBox.MaxLength = 8192
    $urlBox.PlaceholderText = 'https://...'
    $urlBox.Text = $PrefillUrl
    Add-VideoSettingsRow $accessGrid $urlBox -Caption '视频或网站网址'
    $authorizeActions = [Windows.Forms.FlowLayoutPanel]::new()
    $importCookie = New-VideoSettingsButton '导入 Cookie 文件'
    $openBrowser = New-VideoSettingsButton '打开浏览器登录'
    $browserMenu = [Windows.Forms.ContextMenuStrip]::new()
    $saveBrowser = New-VideoSettingsButton '保存授权'
    $saveBrowser.Enabled = $false
    $browserTimer = [Windows.Forms.Timer]::new()
    $browserTimer.Interval = 750
    $deleteSite = New-VideoSettingsButton '删除所选授权'
    $deleteSite.Enabled = $false
    $authorizeActions.Controls.AddRange(@($openBrowser,$saveBrowser,$importCookie,$deleteSite))
    Add-VideoSettingsRow $accessGrid $authorizeActions
    $accessNote = [Windows.Forms.Label]::new()
    $accessNote.Text = '选择浏览器登录，完成后回到这里手动点「保存授权」。'
    $accessNote.TextAlign = 'MiddleLeft'
    Add-VideoSettingsRow $accessGrid $accessNote
    $setupHelp = [Windows.Forms.LinkLabel]::new()
    $setupHelp.Text = '查看配套浏览器扩展的安装和更新方式'
    $setupHelp.TextAlign = 'MiddleLeft'
    Add-VideoSettingsRow $accessGrid $setupHelp

    $engineInputs = Add-VideoEngineSettings $accessGrid (Invoke-VideoMonitorConfig 'engines.list').slots
    $python = [Windows.Forms.TextBox]::new()
    $python.Text = [string]$launcher.asrPythonPath
    Add-VideoSettingsRow $accessGrid $python -Caption 'Python 路径'
    $denoise = [Windows.Forms.CheckBox]::new()
    $denoise.Text = '开启 faster-whisper 的人声降噪'
    $denoise.Checked = [bool]$launcher.asrDenoise
    $denoise.AutoSize = $true
    Add-VideoSettingsRow $accessGrid $denoise -Caption '转写降噪'
    $threads = [Windows.Forms.NumericUpDown]::new()
    $threads.Minimum = 0
    $threads.Maximum = 256
    $threads.Value = [decimal]$launcher.ffmpegThreads
    $threads.TextAlign = 'Right'
    Add-VideoSettingsRow $accessGrid $threads -Caption 'FFmpeg 编码线程（0 为自动）'
    $localPort = [Windows.Forms.NumericUpDown]::new()
    $localPort.Minimum = 0
    $localPort.Maximum = 65535
    $localPort.Value = [decimal]$launcher.localPort
    $localPort.TextAlign = 'Right'
    Add-VideoSettingsRow $accessGrid $localPort -Caption '本地 MCP 端口（0 为关闭）'
    $cachePath = [Windows.Forms.TextBox]::new()
    $cachePath.PlaceholderText = '留空使用系统临时目录'
    $cachePath.MaxLength = 1024
    $cachePath.Anchor = 'Left, Right'
    $cachePath.Text = $state.CacheDirectory
    $browseCache = New-VideoSettingsButton '浏览…'
    $cacheRow = [Windows.Forms.TableLayoutPanel]::new()
    $cacheRow.AutoSize = $true
    $cacheRow.AutoSizeMode = 'GrowAndShrink'
    $cacheRow.ColumnCount = 2
    [void]$cacheRow.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent',100))
    [void]$cacheRow.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
    $cacheRow.Controls.Add($cachePath,0,0)
    $cacheRow.Controls.Add($browseCache,1,0)
    Add-VideoSettingsRow $accessGrid $cacheRow -Caption '缓存目录'
    $cacheFeedback = [Windows.Forms.Label]::new()
    $cacheFeedback.TextAlign = 'MiddleLeft'
    $cacheFeedback.Text = '可选择其他磁盘。清理会保留正在使用的工作目录。'
    Add-VideoSettingsRow $accessGrid $cacheFeedback
    $localActions = [Windows.Forms.FlowLayoutPanel]::new()
    $saveLauncher = New-VideoSettingsButton '保存本机服务设置'
    $clearCache = New-VideoSettingsButton '立即清理缓存'
    $configureKey = New-VideoSettingsButton '重新配置隧道密钥'
    $copyLocalMcp = New-VideoSettingsButton '复制本地 MCP 地址'
    $copyLocalMcp.Enabled = [bool]$ReadLocalMcpAddress
    $localActions.Controls.AddRange(@($saveLauncher,$clearCache))
    if (!$env:VIDEO_MCP_STATE_DIR) { $localActions.Controls.Add($configureKey) }
    $localActions.Controls.Add($copyLocalMcp)
    Add-VideoSettingsRow $accessGrid $localActions

    function Set-VideoSettingsFeedback([string]$Message, [switch]$Authorization) {
        $accessNote.Text = if ($ServiceActive -and $Authorization) { "$Message。对下一次视频请求生效。" }
            elseif ($ServiceActive) { "$Message。将在下次重启服务后生效。" }
            else { "$Message。将在下次启动服务时生效。" }
    }
    function Invoke-SettingsAction([scriptblock]$Operation) {
        $dialog.UseWaitCursor = $true
        try { & $Operation }
        catch { [void][Windows.Forms.MessageBox]::Show($dialog,$_.Exception.Message,'无法完成设置','OK','Warning') }
        finally { $dialog.UseWaitCursor = $false }
    }
    function Update-VideoAuthorizationList {
        $result = Invoke-VideoMonitorConfig 'auth.list'
        $sites.BeginUpdate()
        try {
            $sites.Items.Clear()
            foreach ($site in $result.sites) {
                $item = [Windows.Forms.ListViewItem]::new([string]$site.host)
                $item.Tag = $site.host
                $updated = try { ([DateTimeOffset]$site.updatedAt).ToLocalTime().ToString('yyyy-MM-dd HH:mm') } catch { '—' }
                [void]$item.SubItems.Add($updated)
                [void]$sites.Items.Add($item)
            }
        } finally { $sites.EndUpdate() }
        $deleteSite.Enabled = $sites.SelectedItems.Count -gt 0
    }
    function Clear-VideoSettingsBrowser {
        $browserTimer.Stop()
        if (!$state.BrowserSession) { return }
        $session = $state.BrowserSession
        $state.BrowserSession = $null
        $saveBrowser.Enabled = $false
        $urlBox.ReadOnly = $false
        try { $null = Invoke-VideoMonitorConfig 'auth.browser.close' @{ session = $session } } catch {}
    }

    $urlBox.Add_TextChanged({
        if (!$state.BrowserSession) { return }
        Clear-VideoSettingsBrowser
        $accessNote.Text = '网址已变更。请选择浏览器重新打开。'
    })
    $saveBudget.Add_Click({
        Invoke-SettingsAction {
            if (!(Save-VideoOcrRangeInput $ocrRange)) { return }
            if (($budgetInputs.jobMaxDurationMinutes.Value * 60) -lt $budgetInputs.jobStallTimeoutSeconds.Value) {
                $budgetNote.Text = '单任务总上限不能短于任务无响应超时，请加大总上限或缩短无响应超时。'
                $budgetGrid.ScrollControlIntoView($budgetNote)
                return
            }
            $patch = @{}
            if ($modelProfile.SelectedIndex -ge 0) {
                $selectedProfile = $modelProfiles[$modelProfile.SelectedIndex]
                if ($selectedProfile -ne $state.ModelProfile) { $patch.modelProfile = $selectedProfile }
            }
            foreach ($name in $budgetFields.Keys) {
                $value = $budgetInputs[$name].Value
                if ($value -ne $budgetOriginal[$name]) { $patch[$name] = $value }
            }
            if ($earlyStop.Checked -ne $budgetOriginal.allowModelEarlyStop) {
                $patch.allowModelEarlyStop = $earlyStop.Checked
            }
            $config = $state.BudgetConfig

            if ($ocrRange.Minimum -ne $config.ocrMinTextSharePercent -or
                $ocrRange.Maximum -ne $config.ocrMaxTextSharePercent -or $ocrRange.Locked -ne $config.ocrShareLocked) {
                $patch.ocrMinTextSharePercent = $ocrRange.Minimum
                $patch.ocrMaxTextSharePercent = $ocrRange.Maximum
                $patch.ocrShareLocked = $ocrRange.Locked
                if ($config.ocrEngine -eq 'off' -and $ocrRange.Maximum -gt 0 -and !$patch.ContainsKey('ocrEngine')) {
                    $patch.ocrEngine = 'auto'
                }
            }
            if ($patch.Count -eq 0) { $budgetNote.Text = '参数与已保存的设置一致。'; return }
            $saved = Invoke-VideoMonitorConfig 'budget.update' @{ patch = $patch }
            $state.ModelProfile = [string]$saved.config.modelProfile
            $modelProfile.SelectedItem = $modelProfileLabels[$state.ModelProfile]
            $budgetInputs.contextTokens.Minimum = Get-VideoContextMinimum $saved
            foreach ($name in $budgetFields.Keys) {
                $budgetInputs[$name].Value = [decimal]$saved.config[$name]
                $budgetOriginal[$name] = $budgetInputs[$name].Value
            }
            $earlyStop.Checked = [bool]$saved.config.allowModelEarlyStop
            $budgetOriginal.allowModelEarlyStop = $earlyStop.Checked
            $state.BudgetConfig = $saved.config
            Set-VideoOcrRange $ocrRange $saved.config.ocrMinTextSharePercent $saved.config.ocrMaxTextSharePercent $saved.config.ocrShareLocked

            $budgetNote.Text = '已保存，将对下一个新任务生效，无需重启服务。'
        }
    })
    $sites.Add_SelectedIndexChanged({ $deleteSite.Enabled = $sites.SelectedItems.Count -gt 0 })
    $importCookie.Add_Click({
        $picker = [Windows.Forms.OpenFileDialog]::new()
        $picker.Filter = 'Cookie 文件 (*.txt, *.cookies, *.json, *.cookie)|*.txt;*.cookies;*.json;*.cookie|所有文件 (*.*)|*.*'
        $picker.CheckFileExists = $true
        $picker.Title = '选择 Cookie 文件'
        try {
            if ($picker.ShowDialog($dialog) -ne 'OK') { return }
            Invoke-SettingsAction {
                Clear-VideoSettingsBrowser
                $arguments = @{ url = $urlBox.Text.Trim(); file = $picker.FileName }
                $reply = Invoke-VideoMonitorConfig 'auth.import' $arguments -AllowPasswordRequired
                if (!$reply.ok) {
                    $password = Read-VideoCookieExportPassword $dialog
                    if ($null -eq $password) { return }
                    try {
                        $arguments.password = $password
                        $null = Invoke-VideoMonitorConfig 'auth.import' $arguments
                    } finally {
                        $arguments.Remove('password')
                        $password = $null
                    }
                }
                Update-VideoAuthorizationList
                Set-VideoSettingsFeedback '已导入授权' -Authorization
            }
        } finally { $picker.Dispose() }
    })
    $setupHelp.Add_LinkClicked({
        $extensionPath = Join-Path $PSScriptRoot 'browser-authorization-extension'
        $help = @"
首次使用时，在 Chrome 或 Edge 的扩展管理页开启开发者模式，点「加载已解压的扩展程序」，然后选择下面的目录。

$extensionPath

已经加载过此目录时，在扩展管理页点配套扩展的「重新加载」即可更新。
Firefox 可通过 about:debugging 临时加载目录里的 manifest.json，重启 Firefox 后需重新加载。

登录完成后，回到监视器手动点「保存授权」，再按浏览器页面的提示完成。
"@
        [void][Windows.Forms.MessageBox]::Show($dialog,$help,'配套浏览器扩展','OK','Information')
    })
    $openBrowser.Add_Click({
        Invoke-SettingsAction {
            $browsers = @((Invoke-VideoMonitorConfig 'auth.browser.list').browsers | Where-Object { $_.id -and $_.label })
            if (!$browsers.Count) { throw '未找到已安装的 Chrome、Edge 或 Firefox。' }
            foreach ($oldItem in @($browserMenu.Items)) { $oldItem.Dispose() }
            $browserMenu.Items.Clear()
            foreach ($browser in $browsers) {
                $menuItem = [Windows.Forms.ToolStripMenuItem]::new([string]$browser.label)
                $menuItem.Tag = [string]$browser.id
                $menuItem.Add_Click({
                    param($item, $eventArgs)
                    Invoke-SettingsAction {
                        Clear-VideoSettingsBrowser
                        $session = Invoke-VideoMonitorConfig 'auth.browser.open' @{ url = $urlBox.Text.Trim(); browser = $item.Tag }
                        if (!$session.session) { throw '无法建立浏览器登录会话，请重试。' }
                        $state.BrowserSession = $session.session
                        $saveBrowser.Enabled = $true
                        $accessNote.Text = "已在 $($item.Text) 中打开。登录后回到这里手动点「保存授权」。"
                    }
                })
                [void]$browserMenu.Items.Add($menuItem)
            }
            $browserMenu.Show($openBrowser,[Drawing.Point]::new(0,$openBrowser.Height))
        }
    })
    $saveBrowser.Add_Click({
        Invoke-SettingsAction {
            if (!$state.BrowserSession -or !$saveBrowser.Enabled) { return }
            $null = Invoke-VideoMonitorConfig 'auth.browser.beginSave' @{ session = $state.BrowserSession }
            $saveBrowser.Enabled = $false
            $urlBox.ReadOnly = $true
            $accessNote.Text = '请在刚打开的浏览器标签页完成授权。若授权页未打开，请确认浏览器已加载最新的配套扩展。'
            $browserTimer.Start()
        }
    })
    $browserTimer.Add_Tick({
        $browserTimer.Stop()
        if (!$state.BrowserSession) { return }
        try {
            $result = Invoke-VideoMonitorConfig 'auth.browser.status' @{ session = $state.BrowserSession }
            if ($result.status -eq 'waiting') { $browserTimer.Start(); return }
            Clear-VideoSettingsBrowser
            if ($result.status -eq 'saved') {
                Update-VideoAuthorizationList
                Set-VideoSettingsFeedback "已保存 $($result.host) 的授权" -Authorization
            } elseif ($result.status -eq 'expired') {
                $accessNote.Text = '授权页面已过期。请确认所选浏览器已加载最新的配套扩展，再重新登录并保存授权。'
            } else {
                $accessNote.Text = Get-VideoBrowserAuthorizationError ([string]$result.code)
            }
        } catch {
            Clear-VideoSettingsBrowser
            $accessNote.Text = $_.Exception.Message
        }
    })
    $deleteSite.Add_Click({
        if (!$sites.SelectedItems.Count) { return }
        $site = $sites.SelectedItems[0].Tag
        if ([Windows.Forms.MessageBox]::Show($dialog,"删除 $site 的本地授权？",'删除网站授权','YesNo','Question','Button2') -ne 'Yes') { return }
        Invoke-SettingsAction {
            Clear-VideoSettingsBrowser
            $null = Invoke-VideoMonitorConfig 'auth.delete' @{ host = $site }
            Update-VideoAuthorizationList
            Set-VideoSettingsFeedback "已删除 $site 的授权" -Authorization
        }
    })
    $browseCache.Add_Click({
        $picker = [Windows.Forms.FolderBrowserDialog]::new()
        $picker.Description = '选择视频分析缓存目录'
        $picker.ShowNewFolderButton = $true
        if ([IO.Directory]::Exists($cachePath.Text.Trim())) { $picker.SelectedPath = $cachePath.Text.Trim() }
        try {
            if ($picker.ShowDialog($dialog) -eq 'OK') { $cachePath.Text = $picker.SelectedPath }
        } finally { $picker.Dispose() }
    })
    $clearCache.Add_Click({
        Invoke-SettingsAction {
            $cleaned = Invoke-VideoMonitorConfig 'cache.clear' @{
                previousCacheDirectory = $ActiveCacheDirectory
                includeTemporary = $true
            }
            $cacheFeedback.Text = "已清理 $($cleaned.removed) 项，保留 $($cleaned.preserved) 项。"
            if ($cleaned.failed -gt 0) { $cacheFeedback.Text += "另有 $($cleaned.failed) 项暂时无法清理。" }
            if ($cachePath.Text.Trim() -ne $state.CacheDirectory) { $cacheFeedback.Text += '输入的新目录尚未保存。' }
        }
    })
    $saveLauncher.Add_Click({
        Invoke-SettingsAction {
            $port = [int]$localPort.Value
            if ($port -gt 0 -and $port -lt 1024) { throw '本地 MCP 端口应为 0 或 1024–65535。' }
            $draft = @{
                asrDenoise = $denoise.Checked
                asrPythonPath = $python.Text.Trim(); ffmpegThreads = [int]$threads.Value
                cacheDirectory = $cachePath.Text.Trim()
                localPort = $port
            }
            $patch = @{}
            foreach ($field in $draft.Keys) {
                if ($draft[$field] -cne $state.Launcher[$field]) { $patch[$field] = $draft[$field] }
            }
            $selections = @{}
            foreach ($slot in $engineInputs.Keys) {
                $tag = $engineInputs[$slot].Tag
                if ($tag.Selection -ne $tag.Original) { $selections[$slot] = $tag.Selection }
            }
            if ($patch.Count -or $selections.Count) {
                $null = Invoke-VideoMonitorConfig 'engines.save' @{ patch = $patch; selections = $selections }
                foreach ($slot in $selections.Keys) { $engineInputs[$slot].Tag.Original = $selections[$slot] }
                $state.BudgetConfig = (Invoke-VideoMonitorConfig 'budget.get').config
            }
            $state.Launcher = (Invoke-VideoMonitorConfig 'launcher.get').settings
            $denoise.Checked = [bool]$state.Launcher.asrDenoise
            $python.Text = [string]$state.Launcher.asrPythonPath
            $threads.Value = [int]$state.Launcher.ffmpegThreads
            $localPort.Value = [int]$state.Launcher.localPort
            $state.CacheDirectory = [string]$state.Launcher.cacheDirectory
            $cachePath.Text = $state.CacheDirectory
            Set-VideoSettingsFeedback '已保存本机服务设置'
        }
    })
    $configureKey.Add_Click({
        Invoke-SettingsAction {
            if ($state.KeyProcess -and !$state.KeyProcess.HasExited) { return }
            if ($state.KeyProcess) { $state.KeyProcess.Dispose() }
            $state.KeyProcess = Open-VideoTunnelKeySettings
        }
    })
    $copyLocalMcp.Add_Click({
        Invoke-SettingsAction {
            $address = & $ReadLocalMcpAddress
            if (!$address) { throw '本地 MCP 当前未监听。' }
            [Windows.Forms.Clipboard]::SetText($address)
        }
    })

    try {
        Update-VideoAuthorizationList
        if ($PrefillUrl) { $tabs.SelectedTab = $accessTab; $dialog.ActiveControl = $urlBox }
        else { $dialog.ActiveControl = $tabs }
        [void]$dialog.ShowDialog($Owner)
    } finally {
        Clear-VideoSettingsBrowser
        $browserTimer.Dispose()
        $browserMenu.Dispose()
        if ($state.KeyProcess) { $state.KeyProcess.Dispose() }
        $dialog.Dispose()
    }
}
