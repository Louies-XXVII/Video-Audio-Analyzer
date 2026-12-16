function Show-LocalVideoAnalysis($Owner, [string]$InitialFile) {
    $dialog = [Windows.Forms.Form]::new()
    $dialog.Text = '本地音视频'
    $dialog.StartPosition = 'CenterParent'
    $dialog.ClientSize = [Drawing.Size]::new(680,330)
    $dialog.MinimumSize = [Drawing.Size]::new(600,315)
    $dialog.AutoScaleMode = 'Dpi'
    $dialog.Font = $Owner.Font
    $dialog.ShowInTaskbar = $false
    $dialog.AllowDrop = $true

    $grid = [Windows.Forms.TableLayoutPanel]::new()
    $grid.Dock = 'Fill'
    $grid.Padding = [Windows.Forms.Padding]::new(12)
    $grid.ColumnCount = 1
    $grid.RowCount = 3
    [void]$grid.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute',45))
    [void]$grid.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent',100))
    [void]$grid.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute',44))

    $status = [Windows.Forms.Label]::new()
    $status.Dock = 'Fill'
    $status.TextAlign = 'MiddleLeft'
    $status.Text = '选择或拖入视频或音频文件，暂存后可以在 ChatGPT 对话中请求分析。'
    $grid.Controls.Add($status,0,0)
    $list = [Windows.Forms.ListView]::new()
    $list.Dock = 'Fill'
    $list.View = 'Details'
    $list.FullRowSelect = $true
    $list.MultiSelect = $false
    $list.AllowDrop = $true
    [void]$list.Columns.Add('文件',340)
    [void]$list.Columns.Add('时长',90)
    [void]$list.Columns.Add('音频 / 分辨率',105)
    [void]$list.Columns.Add('最近添加',92)
    $grid.Controls.Add($list,0,1)

    $actions = [Windows.Forms.FlowLayoutPanel]::new()
    $actions.Dock = 'Fill'
    $actions.FlowDirection = 'RightToLeft'
    $close = New-VideoSettingsButton '关闭'
    $close.DialogResult = 'Cancel'
    $remove = New-VideoSettingsButton '移除'
    $remove.Enabled = $false
    $add = New-VideoSettingsButton '选择文件…'
    $actions.Controls.AddRange(@($close,$remove,$add))
    $grid.Controls.Add($actions,0,2)
    $dialog.Controls.Add($grid)
    $dialog.CancelButton = $close

    function Update-StagedVideoList {
        $reply = Invoke-VideoMonitorConfig 'localfile.list'
        $list.BeginUpdate()
        try {
            $list.Items.Clear()
            foreach ($video in $reply.videos) {
                $item = [Windows.Forms.ListViewItem]::new([string]$video.title)
                if ($video.available -eq $false) { $item.Text += '（文件已移动或更改）' }
                $item.Tag = [string]$video.localVideoId
                $time = [TimeSpan]::FromSeconds([double]$video.durationSeconds)
                $displayTime = '{0:00}:{1:00}:{2:00}' -f [Math]::Floor($time.TotalHours),$time.Minutes,$time.Seconds
                [void]$item.SubItems.Add($displayTime)
                $mediaDetails = if ($video.mediaType -eq 'audio') { '音频' } else { '{0} × {1}' -f $video.width,$video.height }
                [void]$item.SubItems.Add($mediaDetails)
                [void]$item.SubItems.Add($(if ($video.localVideoId -eq $reply.latestLocalVideoId) { '✓' } else { '' }))
                [void]$list.Items.Add($item)
            }
        } finally { $list.EndUpdate() }
        $remove.Enabled = $false
    }

    function Add-StagedVideoFiles([string[]]$Files) {
        if (!$Files.Count) { return }
        $dialog.UseWaitCursor = $true
        try {
            $errors = [Collections.Generic.List[string]]::new()
            foreach ($file in $Files) {
                try { [void](Invoke-VideoMonitorConfig 'localfile.stage' @{ file = $file }) }
                catch { $errors.Add(([IO.Path]::GetFileName($file) + '：' + $_.Exception.Message)) }
            }
            $status.Text = "已暂存 $($Files.Count - $errors.Count) 个文件。"
            if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
        } catch {
            [void][Windows.Forms.MessageBox]::Show($dialog,$_.Exception.Message,'无法暂存文件','OK','Warning')
        } finally {
            try { Update-StagedVideoList }
            catch { $status.Text = $_.Exception.Message }
            $dialog.UseWaitCursor = $false
        }
    }

    $list.Add_SelectedIndexChanged({ $remove.Enabled = $list.SelectedItems.Count -eq 1 })
    $add.Add_Click({
        $picker = [Windows.Forms.OpenFileDialog]::new()
        $picker.Title = '选择要暂存的视频或音频'
        $videoFiles = '*.mp4;*.mkv;*.mov;*.avi;*.webm;*.m4v;*.ts;*.m2ts;*.wmv;*.flv;*.mpg;*.mpeg'
        $audioFiles = '*.mp3;*.wav;*.flac;*.m4a;*.aac;*.ogg;*.opus'
        $picker.Filter = "音视频文件|$videoFiles;$audioFiles|视频文件|$videoFiles|音频文件|$audioFiles|所有文件|*.*"
        $picker.CheckFileExists = $true
        $picker.Multiselect = $true
        $picker.RestoreDirectory = $true
        try {
            if ($picker.ShowDialog($dialog) -eq 'OK') { Add-StagedVideoFiles $picker.FileNames }
        } finally { $picker.Dispose() }
    })
    $remove.Add_Click({
        if ($list.SelectedItems.Count -ne 1) { return }
        try {
            [void](Invoke-VideoMonitorConfig 'localfile.remove' @{ id = $list.SelectedItems[0].Tag })
            Update-StagedVideoList
            $status.Text = '已从暂存列表移除。'
        } catch {
            [void][Windows.Forms.MessageBox]::Show($dialog,$_.Exception.Message,'无法移除文件','OK','Warning')
        }
    })
    $dragEnter = {
        param($sender,$eventArgs)
        $eventArgs.Effect = if ($eventArgs.Data.GetDataPresent([Windows.Forms.DataFormats]::FileDrop)) { 'Copy' } else { 'None' }
    }
    $dragDrop = {
        param($sender,$eventArgs)
        $files = $eventArgs.Data.GetData([Windows.Forms.DataFormats]::FileDrop)
        if ($files) { Add-StagedVideoFiles ([string[]]$files) }
    }
    $dialog.Add_DragEnter($dragEnter)
    $dialog.Add_DragDrop($dragDrop)
    $list.Add_DragEnter($dragEnter)
    $list.Add_DragDrop($dragDrop)
    $dialog.Add_Shown({
        try {
            Update-StagedVideoList
            if ($InitialFile) { Add-StagedVideoFiles @($InitialFile) }
        } catch { $status.Text = $_.Exception.Message }
    })
    try { [void]$dialog.ShowDialog($Owner) }
    finally { $dialog.Dispose() }
}
