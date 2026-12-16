function Set-VideoEngineCombo($Combo, $Info, [string]$Selection) {
    $tag = $Combo.Tag
    $tag.Info = $Info
    $row = @($Info.rows | Where-Object id -eq $Selection)[0]
    if ($row) { $tag.LocalId = $row.id }
    $local = @($Info.rows | Where-Object id -eq $tag.LocalId)[0]
    $label = if ($local) { $local.name } else { '点击选择…' }
    $Combo.BeginUpdate()
    try {
        $Combo.Items.Clear()
        [void]$Combo.Items.Add("自动（$($Info.autoName)）")
        [void]$Combo.Items.Add("本地引擎（$label）")
        if ($tag.Slot -in 'asr','compressor') { [void]$Combo.Items.Add('插件内置算法（免额外模型）') }
        elseif ($tag.Slot -ne 'ocr') { [void]$Combo.Items.Add('关闭') }
        $Combo.SelectedIndex = if ($row) { 1 } elseif ($Selection -in 'off','builtin' -and $tag.Slot -ne 'ocr') { 2 } else { 0 }
        $tag.Selection = if ($Combo.SelectedIndex -eq 0) { 'auto' } else { $Selection }
    } finally { $Combo.EndUpdate() }
}

function Get-VideoEngineOrder($Rows) {
    $ordered = [Collections.Generic.List[object]]::new()
    foreach ($row in $Rows) { $ordered.Add($row) }
    $culture = [Globalization.CultureInfo]::CurrentCulture
    if ($culture.TwoLetterISOLanguageName -eq 'zh' -or !$culture.Name -or
        @($Rows | Where-Object { $_.name -match '\p{IsCJKUnifiedIdeographs}' }).Count -gt 0) {
        $culture = [Globalization.CultureInfo]::GetCultureInfo('zh-CN')
    }
    $ordered.Sort([Comparison[object]]{
        param($a,$b)
        # Compare alternating numbers and text so the same ordering works on older .NET versions.
        $left = [regex]::Matches($a.name,'\d+|\D+')
        $right = [regex]::Matches($b.name,'\d+|\D+')
        for ($i=0; $i -lt [Math]::Min($left.Count,$right.Count); $i++) {
            $x=$left[$i].Value; $y=$right[$i].Value
            if ($x -match '^\d+$' -and $y -match '^\d+$') {
                $x=$x.TrimStart('0'); $y=$y.TrimStart('0')
                $n=$x.Length.CompareTo($y.Length)
                if (!$n) { $n=[string]::CompareOrdinal($x,$y) }
            } else { $n=$culture.CompareInfo.Compare($x,$y,[Globalization.CompareOptions]::IgnoreCase) }
            if ($n) { return $n }
        }
        $n=$left.Count.CompareTo($right.Count)
        if ($n) { return $n }
        return [string]::CompareOrdinal($a.id,$b.id)
    })
    return $ordered.ToArray()
}

function Read-VideoEngineName($Owner, [string]$SuggestedName) {
    $window = [Windows.Forms.Form]::new()
    $window.Text = '导入本地引擎'
    $window.StartPosition = 'CenterParent'
    $window.FormBorderStyle = 'FixedDialog'
    $window.ClientSize = [Drawing.Size]::new(400,140)
    $window.AutoScaleMode = 'Dpi'
    $window.Font = $Owner.Font
    $window.MaximizeBox = $false
    $window.MinimizeBox = $false
    $window.ShowInTaskbar = $false

    $grid = New-VideoSettingsGrid
    $grid.AutoScroll = $false
    $note = [Windows.Forms.Label]::new()
    $note.Text = '输入列表中显示的名称'
    $note.TextAlign = 'MiddleLeft'
    Add-VideoSettingsRow $grid $note 28
    $nameBox = [Windows.Forms.TextBox]::new()
    $nameBox.Text = $SuggestedName
    Add-VideoSettingsRow $grid $nameBox 32
    $actions = [Windows.Forms.FlowLayoutPanel]::new()
    $actions.FlowDirection = 'RightToLeft'
    $cancel = New-VideoSettingsButton '取消'
    $cancel.DialogResult = 'Cancel'
    $ok = New-VideoSettingsButton '确定'
    $ok.DialogResult = 'OK'
    $ok.Enabled = ![string]::IsNullOrWhiteSpace($nameBox.Text)
    $nameBox.Add_TextChanged({ $ok.Enabled = ![string]::IsNullOrWhiteSpace($nameBox.Text) })
    $actions.Controls.AddRange(@($cancel,$ok))
    Add-VideoSettingsRow $grid $actions 44
    $window.Controls.Add($grid)
    $window.CancelButton = $cancel
    $window.AcceptButton = $ok
    $window.ActiveControl = $nameBox
    $nameBox.SelectAll()
    try {
        if ($window.ShowDialog($Owner) -eq 'OK') { return $nameBox.Text }
    } finally { $window.Dispose() }
}

function Show-VideoEngineManager($Owner,$Tag) {
    $window = [Windows.Forms.Form]::new()
    $window.Text = '本地引擎'
    $window.StartPosition = 'CenterParent'
    $window.ClientSize = [Drawing.Size]::new(580,380)
    $window.MinimumSize = [Drawing.Size]::new(510,300)
    $window.AutoScaleMode = 'Dpi'
    $window.Font = $Owner.Font
    $window.ShowInTaskbar = $false
    $list = [Windows.Forms.ListView]::new()
    $list.Dock = 'Fill'; $list.View = 'Details'; $list.FullRowSelect = $true
    $list.MultiSelect = $false; $list.HideSelection = $false; $list.AllowDrop = $true
    [void]$list.Columns.Add('引擎',280)
    [void]$list.Columns.Add('类型',125)
    [void]$list.Columns.Add('状态',110)
    $hint = [Windows.Forms.Label]::new()
    $hint.Text = '上方顺序即为自动模式的优先尝试顺序'
    $hint.Dock = 'Bottom'; $hint.Height = 26
    $buttons = [Windows.Forms.FlowLayoutPanel]::new()
    $buttons.Dock='Bottom'; $buttons.AutoSize=$true
    $sort=New-VideoSettingsButton '自动排序'
    $import=New-VideoSettingsButton '导入…'
    $remove=New-VideoSettingsButton '删除…'
    $ok=New-VideoSettingsButton '确定'
    $cancel=New-VideoSettingsButton '取消'
    $cancel.DialogResult='Cancel'; $window.CancelButton=$cancel; $window.AcceptButton=$ok
    $buttons.Controls.AddRange(@($sort,$import,$remove,$ok,$cancel))
    $window.Controls.AddRange(@($list,$hint,$buttons))
    function Update-EngineRows([string]$FocusId) {
        $list.Items.Clear()
        foreach ($row in $Tag.Info.rows) {
            $item=[Windows.Forms.ListViewItem]::new([string]$row.name)
            $item.Tag=$row
            [void]$item.SubItems.Add($(if ($row.type -eq 'external_local') { '外部导入' } else { '本地托管' }))
            [void]$item.SubItems.Add($(if ($row.ready) { '就绪' } else { '未就绪' }))
            [void]$list.Items.Add($item)
            if ($row.id -eq $FocusId) { $item.Selected=$true; $item.Focused=$true }
        }
        $ok.Enabled=$list.SelectedItems.Count -gt 0
        $remove.Enabled=$ok.Enabled -and $list.SelectedItems[0].Tag.type -eq 'external_local'
    }
    function Save-EngineOrder($Ids, [string]$FocusId) {
        $result=Invoke-VideoMonitorConfig 'engines.order' @{slot=$Tag.Slot; ids=@($Ids)}
        $Tag.Info=$result.slots[$Tag.Slot]
        Update-EngineRows $FocusId
    }
    function Invoke-EngineEdit([scriptblock]$Edit) {
        try { & $Edit }
        catch { [void][Windows.Forms.MessageBox]::Show($window,$_.Exception.Message,'本地引擎','OK','Warning') }
    }
    $list.Add_SelectedIndexChanged({
        $ok.Enabled=$list.SelectedItems.Count -gt 0
        $remove.Enabled=$ok.Enabled -and $list.SelectedItems[0].Tag.type -eq 'external_local'
    })
    $choose={
        if ($list.SelectedItems.Count) { $window.Tag=$list.SelectedItems[0].Tag.id; $window.DialogResult='OK' }
    }
    $ok.Add_Click($choose); $list.Add_DoubleClick($choose)
    $list.Add_ItemDrag({ param($sender,$e) [void]$sender.DoDragDrop([string]$e.Item.Tag.id,'Move') })
    $list.Add_DragOver({ param($sender,$e) if ($e.Data.GetDataPresent([string])) { $e.Effect='Move' } })
    $list.Add_DragDrop({
        param($sender,$e)
        Invoke-EngineEdit {
            $id=$e.Data.GetData([string])
            $ids=[Collections.Generic.List[string]]::new()
            foreach ($row in $Tag.Info.rows) { $ids.Add($row.id) }
            $point=$list.PointToClient([Drawing.Point]::new($e.X,$e.Y))
            $item=$list.GetItemAt($point.X,$point.Y)
            $index=if ($item) { $item.Index } else { $ids.Count-1 }
            if ($ids.Remove($id)) { $ids.Insert($index,$id); Save-EngineOrder $ids $id }
        }
    })
    $sort.Add_Click({ Invoke-EngineEdit {
        $rows=@(Get-VideoEngineOrder $Tag.Info.rows)
        Save-EngineOrder @($rows | ForEach-Object id) ''
    } })
    $import.Add_Click({ Invoke-EngineEdit {
        $picker=[Windows.Forms.FolderBrowserDialog]::new()
        $picker.Description='选择本地引擎项目文件夹'; $picker.ShowNewFolderButton=$false
        try {
            if ($picker.ShowDialog($window) -ne 'OK') { return }
            $scan=Invoke-VideoMonitorConfig 'engines.scan' @{slot=$Tag.Slot; directory=$picker.SelectedPath}
        } finally { $picker.Dispose() }
        $name=Read-VideoEngineName $window $scan.name
        if ([string]::IsNullOrWhiteSpace($name)) { return }
        $result=Invoke-VideoMonitorConfig 'engines.import' @{slot=$Tag.Slot; token=$scan.token; name=$name}
        $Tag.Info=$result.slots[$Tag.Slot]
        Update-EngineRows $scan.token
    } })
    $remove.Add_Click({ Invoke-EngineEdit {
        if (!$remove.Enabled) { return }
        if ([Windows.Forms.MessageBox]::Show($window,'仅从列表移除索引与命名，不会删除硬盘原文件夹，确认移除？','删除引擎','YesNo','Question','Button2') -ne 'Yes') { return }
        $id=$list.SelectedItems[0].Tag.id
        $result=Invoke-VideoMonitorConfig 'engines.remove' @{slot=$Tag.Slot; id=$id}
        $Tag.Info=$result.slots[$Tag.Slot]
        if ($Tag.Selection -eq $id) { $Tag.Selection='auto' }
        if ($Tag.Original -eq $id) { $Tag.Original='auto' }
        if ($Tag.LocalId -eq $id) { $Tag.LocalId=$null }
        Update-EngineRows ''
    } })
    try {
        Update-EngineRows $Tag.LocalId
        if ($window.ShowDialog($Owner) -eq 'OK') { return $window.Tag }
    } finally { $window.Dispose() }
}

function Add-VideoEngineSettings($Grid,$Slots) {
    $inputs=@{}
    $definitions=[ordered]@{asr=@('asrEngine','语音转写引擎'); compressor=@('textCompressorEngine','文本压缩引擎')
        ocr=@('ocrEngine','OCR 引擎'); diarization=@('diarizationEngine','说话人分离引擎'); audio_separation=@('audioSeparationEngine','人声分离引擎')}
    foreach ($slot in $definitions.Keys) {
        $info=$Slots[$slot]
        $selection=if ($info.selectedId) { $info.selectedId } else { $info.mode }
        $combo=[Windows.Forms.ComboBox]::new()
        $combo.Name=$definitions[$slot][0]; $combo.DropDownStyle='DropDownList'
        $combo.Tag=@{Slot=$slot; Original=$selection; LocalId=$info.selectedId; Pending=$false}
        Set-VideoEngineCombo $combo $info $selection
        $combo.Add_SelectionChangeCommitted({
            param($sender,$e)
            $tag=$sender.Tag
            if ($sender.SelectedIndex -ne 1) {
                $tag.Selection=if (!$sender.SelectedIndex) { 'auto' } elseif ($tag.Slot -in 'asr','compressor') { 'builtin' } else { 'off' }
                return
            }
            if ($tag.Pending) { return }
            $tag.Pending=$true
            # Defer the modal dialog until the native combo has closed its drop-down.
            $control=$sender
            $null=$sender.BeginInvoke([Action]{
                try {
                    $id=Show-VideoEngineManager $control.FindForm() $control.Tag
                    if (!$id) { $id=$control.Tag.Selection }
                    Set-VideoEngineCombo $control $control.Tag.Info $id
                } finally { $control.Tag.Pending=$false }
            }.GetNewClosure())
        })
        Add-VideoSettingsRow $Grid $combo -Caption $definitions[$slot][1]
        $inputs[$slot]=$combo
    }
    return $inputs
}
