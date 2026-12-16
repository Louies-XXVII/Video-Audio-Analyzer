import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

async function runPowerShell(t, commands) {
  const sandbox = await mkdtemp(join(tmpdir(), 'video-monitor-ui-'));
  t.after(() => rm(sandbox, { recursive: true, force: true, maxRetries: 4 }));
  const encoded = Buffer.from('$ErrorActionPreference = "Stop"\n' +
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n' + commands, 'utf16le').toString('base64');
  const log = join(sandbox, 'stdout.txt'), errors = join(sandbox, 'stderr.txt');
  const out = await open(log, 'w'), err = await open(errors, 'w');
  try {
    const child = spawn('pwsh.exe', ['-NoProfile','-NonInteractive','-STA','-EncodedCommand',encoded], {
      env: { ...process.env, TEMP: sandbox, TMP: sandbox, LOCALAPPDATA: sandbox,
        VIDEO_ANALYSIS_ENGINES_FILE: join(sandbox, 'engines.json'), VIDEO_FRAME_BUDGET_FILE: join(sandbox, 'budget.json'),
        VIDEO_TEST_MONITOR_NODE: process.execPath, VIDEO_TEST_MONITOR_SOURCE: fileURLToPath(new URL('./', import.meta.url)) },
      stdio: ['ignore',out.fd,err.fd], windowsHide: true, timeout: 30_000,
    });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, await readFile(errors, 'utf8'));
    return JSON.parse((await readFile(log, 'utf8')).trim());
  } finally { await Promise.all([out.close(), err.close()]); }
}

const windows = { skip: process.platform !== 'win32' };

test('Windows engine picker reopens the selected item and persists drag order and launcher selections', windows, async t => {
  const result = await runPowerShell(t, String.raw`
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class EngineComboTest
{
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct ComboInfo
    {
        public int Size;
        public Rect Item, Button;
        public uint ButtonState;
        public IntPtr Combo, Edit, List;
    }
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool GetComboBoxInfo(IntPtr window, ref ComboInfo info);
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr word, IntPtr arg);
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr word, ref Rect arg);
    public static void ClickItem(IntPtr combo, int index)
    {
        var info = new ComboInfo { Size = Marshal.SizeOf<ComboInfo>() };
        if (!GetComboBoxInfo(combo, ref info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        var rect = new Rect();
        if (SendMessage(info.List, 0x198, (IntPtr)index, ref rect).ToInt32() == -1) throw new InvalidOperationException("No native combo item.");
        var point = (IntPtr)((rect.Top + 3) * 65536 + rect.Left + 4);
        SendMessage(info.List, 0x200, IntPtr.Zero, point);
        SendMessage(info.List, 0x201, (IntPtr)1, point);
        SendMessage(info.List, 0x202, IntPtr.Zero, point);
    }
}
"@
. (Join-Path $env:VIDEO_TEST_MONITOR_SOURCE 'Video-Analysis-Settings.ps1')
$config = Get-Content -LiteralPath (Join-Path $env:VIDEO_TEST_MONITOR_SOURCE 'engines.example.json') -Raw | ConvertFrom-Json -AsHashtable
$rapid = $config.slots.ocr[1]
$core = $config.slots.ocr[2]
$base = @{ provider='external_local'; type='http'; timeoutMs=1000
    url='http://127.0.0.1:1/v1/run'; healthUrl='http://127.0.0.1:1/v1/health' }
$config.slots.ocr = @($rapid, ($base+@{id='adapter10'}), ($base+@{id='adapter2'}), $core)
$config.labels = @{ adapter10='Adapter 10'; adapter2='Adapter 2' }
[IO.File]::WriteAllText($env:VIDEO_ANALYSIS_ENGINES_FILE,($config | ConvertTo-Json -Depth 8 -Compress))
$null = Invoke-VideoMonitorConfig 'budget.update' @{ patch=@{ ocrMinTextSharePercent=0; ocrMaxTextSharePercent=0; ocrShareLocked=$true } }
$owner = [Windows.Forms.Form]::new()
$owner.Font = [Drawing.Font]::new('Microsoft YaHei UI',10)
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 60
$watch = [Diagnostics.Stopwatch]::StartNew()
$qa = @{ phase=0; failure=$null }
$flags = [Reflection.BindingFlags]'Instance, NonPublic'
$timer.Add_Tick({
    $settings = @([Windows.Forms.Application]::OpenForms | Where-Object Text -eq '视频分析设置')[0]
    if (!$settings) { return }
    $manager = @([Windows.Forms.Application]::OpenForms | Where-Object Text -eq '本地引擎')[0]
    try {
        if ($watch.ElapsedMilliseconds -gt 15000) { throw "No dialog response in phase $($qa.phase)" }
        $combo = $settings.Controls.Find('ocrEngine',$true)[0]
        if ($qa.phase -eq 0) {
            $tabs = $settings.Controls[0]
            $qa.initialActiveTab = $settings.ActiveControl -eq $tabs
            $tabs.SelectedTab = $tabs.TabPages[1]
            $grid = $combo.Parent
            $pythonRow = $grid.GetRow(@($grid.Controls | Where-Object Text -eq 'Python 路径')[0])
            $names = 'asrEngine','textCompressorEngine','ocrEngine','diarizationEngine','audioSeparationEngine'
            $qa.rows = @($names | ForEach-Object { $grid.GetRow($settings.Controls.Find($_,$true)[0]) })
            $qa.pythonRow = $pythonRow
            $qa.choices = @($names | ForEach-Object { ,@($settings.Controls.Find($_,$true)[0].Items) })
            $qa.ocrEnabled = $combo.Enabled
            $qa.phase = 1
            $combo.DroppedDown = $true
            [EngineComboTest]::ClickItem($combo.Handle,1)
        } elseif ($qa.phase -eq 1 -and $manager) {
            $qa.managerLayout = @{
                scale=$manager.AutoScaleMode.ToString()
                centered=$manager.StartPosition -eq 'CenterParent'
                taskbar=$manager.ShowInTaskbar
                inheritedFont=$manager.Font.Equals($settings.Font)
            }
            $list = @($manager.Controls | Where-Object { $_ -is [Windows.Forms.ListView] })[0]
            $buttons = @($manager.Controls | Where-Object { $_ -is [Windows.Forms.FlowLayoutPanel] })[0].Controls
            $remove = @($buttons | Where-Object Text -eq '删除…')[0]
            $qa.types = @($list.Items | ForEach-Object { $_.SubItems[1].Text })
            $qa.states = @($list.Items | ForEach-Object { $_.SubItems[2].Text })
            $list.Items[0].Selected = $true
            $qa.managedProtected = !$remove.Enabled
            $list.Items[2].Selected = $true
            $qa.externalRemovable = $remove.Enabled
            $target = $list.PointToScreen([Drawing.Point]::new($list.Items[0].Bounds.X + 4,$list.Items[0].Bounds.Y + 4))
            $data = [Windows.Forms.DataObject]::new([string]'adapter2')
            $drag = [Windows.Forms.DragEventArgs]::new($data,0,$target.X,$target.Y,'Move','Move')
            [void]$list.GetType().GetMethod('OnDragDrop',$flags).Invoke($list,@($drag))
            $qa.dragOrder = @($list.Items | ForEach-Object { $_.Tag.id })
            $qa.diskOrder = @((Get-Content -LiteralPath $env:VIDEO_ANALYSIS_ENGINES_FILE -Raw | ConvertFrom-Json).slots.ocr.id)
            [Globalization.CultureInfo]::CurrentCulture = [Globalization.CultureInfo]::GetCultureInfo('en-US')
            $qa.chineseOrder = @(Get-VideoEngineOrder @(@{id='zhang';name='张 2'},@{id='li';name='李 2'},@{id='an10';name='安 10'},@{id='an2';name='安 2'}) | ForEach-Object id)
            @($buttons | Where-Object Text -eq '自动排序')[0].PerformClick()
            $qa.sorted = @($list.Items | ForEach-Object { $_.Tag.id })
            $list.Items[1].Selected = $true
            $qa.phase = 2
            [void]$list.GetType().GetMethod('OnDoubleClick',$flags).Invoke($list,@([EventArgs]::Empty))
        } elseif ($qa.phase -eq 2 -and !$manager -and !$combo.Tag.Pending) {
            $qa.afterPick = $combo.SelectedItem
            $qa.phase = 3
            $combo.DroppedDown = $true
            [EngineComboTest]::ClickItem($combo.Handle,1)
        } elseif ($qa.phase -eq 3 -and $manager) {
            $qa.phase = 4
            $manager.CancelButton.PerformClick()
        } elseif ($qa.phase -eq 4 -and !$manager -and !$combo.Tag.Pending) {
            $qa.afterCancel = $combo.SelectedItem
            $qa.phase = 5
            [void]$settings.Controls.Find('asrEngine',$true)[0].Focus()
            $asr = $settings.Controls.Find('asrEngine',$true)[0]
            $asr.DroppedDown = $true
            [EngineComboTest]::ClickItem($asr.Handle,2)
            $denoise = @($combo.Parent.Controls | Where-Object Text -eq '开启 faster-whisper 的人声降噪')[0]
            $denoise.Checked = $true
            $save = @($combo.Parent.Controls | Where-Object { $_ -is [Windows.Forms.FlowLayoutPanel] } |
                ForEach-Object Controls | Where-Object Text -eq '保存本机服务设置')[0]
            $save.PerformClick()
            $qa.budget = (Invoke-VideoMonitorConfig 'budget.get').config
            $qa.launcher = (Invoke-VideoMonitorConfig 'launcher.get').settings
            $qa.pin = (Get-Content -LiteralPath $env:VIDEO_ANALYSIS_ENGINES_FILE -Raw | ConvertFrom-Json).pins.ocr
            $settings.Close()
        }
    } catch {
        $qa.failure=$_.ToString() + [Environment]::NewLine + $_.ScriptStackTrace
        if ($manager) { $manager.Close() }
        $settings.Close()
    }
})
try {
    $timer.Start()
    Show-VideoAnalysisSettings $owner
} finally {
    $timer.Dispose()
    $owner.Dispose()
    Stop-VideoMonitorConfig
}
$qa | ConvertTo-Json -Depth 8 -Compress
`);
  assert.equal(result.failure, null, result.failure);
  assert.equal(result.phase, 5);
  assert.equal(result.initialActiveTab, true);
  assert.deepEqual(result.managerLayout, { scale: 'Dpi', centered: true, taskbar: false, inheritedFont: true });
  assert.deepEqual(result.rows, Array.from({ length: 5 }, (_, index) => result.pythonRow - 5 + index));
  assert.deepEqual(result.choices.map(items => items.slice(2)), [['插件内置算法（免额外模型）'],
    ['插件内置算法（免额外模型）'], [], ['关闭'], ['关闭']]);
  assert.equal(result.ocrEnabled, true);
  assert.deepEqual(result.types, ['本地托管', '外部导入', '外部导入']);
  assert.equal(result.states.length, 3);
  assert.ok(result.states.every(state => ['就绪', '未就绪'].includes(state)));
  assert.equal(result.managedProtected, true);
  assert.equal(result.externalRemovable, true);
  assert.deepEqual(result.dragOrder, ['adapter2', 'rapidocr-onnxruntime', 'adapter10']);
  assert.deepEqual(result.diskOrder, [...result.dragOrder, 'core_ocr']);
  assert.deepEqual(result.chineseOrder, ['an2', 'an10', 'li', 'zhang']);
  assert.deepEqual(result.sorted, ['adapter2', 'adapter10', 'rapidocr-onnxruntime']);
  assert.equal(result.afterPick, '本地引擎（Adapter 10）');
  assert.equal(result.afterCancel, result.afterPick);
  assert.equal(result.budget.ocrEngine, 'external_local');
  assert.equal(result.budget.asrEngine, 'builtin');
  assert.equal(result.launcher.asrDenoise, true);
  assert.equal(result.launcher.asrEngine, 'builtin');
  assert.equal(result.pin, 'adapter10');
});

test('Windows settings route inactive wheel input to the grid and keep intentional control input', windows, async t => {
  const result = await runPowerShell(t, String.raw`
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
. (Join-Path $env:VIDEO_TEST_MONITOR_SOURCE 'Video-Analysis-Settings.ps1')
$flags = [Reflection.BindingFlags]'Instance,NonPublic'
function Send-TestWheel($Control, [int]$Delta) {
    $message = [Windows.Forms.Message]::Create($Control.Handle,0x20A,[IntPtr]($Delta * 65536),[IntPtr]::Zero)
    [void]$Control.GetType().GetMethod('WndProc',$flags).Invoke($Control,[object[]]@($message))
}
function Test-WheelState($Control) {
    if ($Control -is [Windows.Forms.ComboBox]) { return $Control.SelectedIndex }
    return $Control.Value
}

$form = [Windows.Forms.Form]::new()
$form.ClientSize = [Drawing.Size]::new(550,420)
$grid = New-VideoSettingsGrid
$grid.AutoScrollMinSize = [Drawing.Size]::new(800,800)
$form.Controls.Add($grid)
$focusButton = New-VideoSettingsButton '焦点'
Add-VideoSettingsRow $grid $focusButton -Caption '测试'
$profile = [Windows.Forms.ComboBox]::new()
$profile.DropDownStyle = 'DropDownList'
$profile.Items.AddRange(@('A','B','C'))
$profile.SelectedIndex = 1
Add-VideoSettingsRow $grid $profile -Caption '目标模型'
$slots = @{}
foreach ($slot in 'asr','ocr','compressor','diarization','audio_separation') {
    $slots[$slot] = @{ mode='auto'; rows=@(); autoName='测试' }
}
$engines = Add-VideoEngineSettings $grid $slots
$numbers = @(foreach ($index in 1..9) {
    $number = [Windows.Forms.NumericUpDown]::new()
    $number.Value = 50
    Add-VideoSettingsRow $grid $number -Caption "参数 $index"
    $number
})
$script:managerOpens = 0
function Show-VideoEngineManager($Owner,$Tag) { $script:managerOpens++ }
$qa = @{}
try {
    $form.Show()
    $form.Activate()
    [void]$focusButton.Focus()
    $qa.hover = @(foreach ($control in @($profile) + @($engines.Values) + $numbers) {
        $grid.AutoScrollPosition = [Drawing.Point]::new(30,20)
        $before = Test-WheelState $control
        $position = $grid.AutoScrollPosition
        $focused = $control.ContainsFocus
        Send-TestWheel $control -120
        [Windows.Forms.Application]::DoEvents()
        [pscustomobject]@{
            type=$control.GetType().Name
            focused=$focused
            unchanged=(Test-WheelState $control) -eq $before
            vertical=$grid.AutoScrollPosition.Y - $position.Y
            horizontal=$grid.AutoScrollPosition.X - $position.X
        }
    })
    $qa.managerOpens = $script:managerOpens

    $grid.AutoScrollPosition = [Drawing.Point]::new(30,20)
    Send-TestWheel $profile 120
    $qa.up = $grid.AutoScrollPosition.Y
    [void]$profile.Focus()
    $grid.AutoScrollPosition = [Drawing.Point]::new(30,20)
    Send-TestWheel $profile -120
    $qa.focusedClosedCombo = @{ selected=$profile.SelectedIndex; y=$grid.AutoScrollPosition.Y }

    $number = $numbers[0]
    $edit = @($number.Controls | Where-Object { $_ -is [Windows.Forms.TextBox] })[0]
    $form.ActiveControl = $number
    $null = $edit.Handle
    [void]$edit.Focus()
    $position = $grid.AutoScrollPosition
    Send-TestWheel $number -120
    $qa.focusedNumber = @{
        editFocused=$edit.Focused
        containsFocus=$number.ContainsFocus
        followsSystemSetting=($number.Value -lt 50) -eq ([Windows.Forms.SystemInformation]::MouseWheelScrollLines -ne 0)
        viewportUnchanged=$grid.AutoScrollPosition.Equals($position)
    }

    [void]$profile.Focus()
    $grid.AutoScrollPosition = [Drawing.Point]::new(30,140)
    $profile.DroppedDown = $true
    $wheel = [Windows.Forms.HandledMouseEventArgs]::new('None',0,0,0,-120,$false)
    [void]$profile.GetType().GetMethod('OnMouseWheel',$flags).Invoke($profile,@($wheel))
    $qa.openCombo = @{ open=$profile.DroppedDown; handled=$wheel.Handled; y=$grid.AutoScrollPosition.Y }
    $profile.DroppedDown = $false
} finally { $form.Dispose() }
$qa | ConvertTo-Json -Depth 5 -Compress
`);
  assert.equal(result.hover.filter(row => row.type === 'ComboBox').length, 6);
  assert.equal(result.hover.filter(row => row.type === 'NumericUpDown').length, 9);
  for (const event of result.hover) {
    assert.equal(event.focused, false);
    assert.equal(event.unchanged, true);
    assert.equal(event.vertical, -120);
    assert.equal(event.horizontal, 0);
  }
  assert.equal(result.managerOpens, 0);
  assert.equal(result.up, 0);
  assert.deepEqual(result.focusedClosedCombo, { selected: 1, y: -140 });
  assert.deepEqual(result.openCombo, { open: true, handled: false, y: -140 });
  assert.deepEqual(result.focusedNumber,
    { editFocused: true, containsFocus: true, followsSystemSetting: true, viewportUnchanged: true });
});

test('Windows engine name dialog prefills the name and supports accept and cancel', windows, async t => {
  const result = await runPowerShell(t, String.raw`
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
. (Join-Path $env:VIDEO_TEST_MONITOR_SOURCE 'Video-Analysis-Settings.ps1')
$owner = [Windows.Forms.Form]::new()
$owner.Font = [Drawing.Font]::new('Microsoft YaHei UI',11)
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 60
$qa = @{ count=0 }
$timer.Add_Tick({
    $prompt = @([Windows.Forms.Application]::OpenForms | Where-Object Text -eq '导入本地引擎')[0]
    if (!$prompt) { return }
    try {
        $edit = $prompt.ActiveControl
        $qa.count++
        if ($qa.count -eq 1) {
            $qa.prefill = $edit.Text
            $qa.scale = $prompt.AutoScaleMode.ToString()
            $qa.centered = $prompt.StartPosition -eq 'CenterParent'
            $qa.taskbar = $prompt.ShowInTaskbar
            $qa.fontMatches = $prompt.Font.Equals($owner.Font)
            $qa.owned = $prompt.Owner -eq $owner
            $edit.Text = '  '
            $qa.blankDisabled = !$prompt.AcceptButton.Enabled
            $edit.Text = '自定义引擎'
            $prompt.AcceptButton.PerformClick()
        } else {
            $prompt.CancelButton.PerformClick()
        }
    } catch {
        $qa.failure = $_.ToString()
        $prompt.Close()
    }
})
try {
    $timer.Start()
    $qa.accepted = Read-VideoEngineName $owner '项目目录'
    $qa.cancelled = Read-VideoEngineName $owner '另一个项目'
} finally {
    $timer.Dispose()
    $owner.Dispose()
}
$qa | ConvertTo-Json -Compress
`);
  assert.equal(result.failure, undefined, result.failure);
  assert.deepEqual(result, { count: 2, prefill: '项目目录', scale: 'Dpi', centered: true,
    taskbar: false, fontMatches: true, owned: true, blankDisabled: true, accepted: '自定义引擎', cancelled: null });
});

test('Windows monitor refresh runs in the background, pauses during drag and preserves untouched rows', windows, async t => {
  const result = await runPowerShell(t, String.raw`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class MonitorDragMessage {
    [DllImport("user32.dll")]
    public static extern IntPtr SendMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);
}
"@
$folder = $env:VIDEO_TEST_MONITOR_SOURCE
$source = Get-Content -LiteralPath (Join-Path $folder 'Video-Analysis-Monitor.ps1') -Raw
$source = $source.Replace('$PSScriptRoot', "'" + $folder.Replace("'","''") + "'")
$source = $source.Replace('Local\CodexVideoAnalysisMonitor', 'Local\VideoAnalysisMonitorTest-' + $PID)
$source = $source -replace '(?m)^\$script:tunnelExe = .+$', '$script:tunnelExe = "test.exe"'
$setup = @'
    function Get-ServiceState {
        [IO.File]::AppendAllText($script:statusPath + '.reads', 'read' + [Environment]::NewLine)
        Start-Sleep -Milliseconds 600
        $rows = if (!(Test-Path -LiteralPath ($script:statusPath + '.stopped'))) {
            @{ id='job'; title='Test frame job'; stage='encoding'; planned=24; delivered=12 }
        }
        [pscustomobject]@{
            Tunnel=$true; Gateway=$null; Online=$false; Starting=$false; Worker=$null; Busy=$false; Known=$true
            Snapshot=@{jobs=@($rows | Where-Object {$_})}; CacheDirectory=''; AuthorizationRequests=@()
            Thread=[Environment]::CurrentManagedThreadId
        }
    }
'@
$needle = '    $reader = New-VideoMonitorStateReader'
if (!$source.Contains($needle)) { throw 'Monitor reader entry point missing.' }
$source = $source.Replace($needle,$setup + [Environment]::NewLine + $needle)
$instrumentation = @'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $qa = @{ phase=0; timeout=$false; asyncThread=$false; ticksDuringRead=0; paused=$false
        resumed=$false; sameRow=$false; stoppedRemoved=$false }
    $probe = [Windows.Forms.Timer]::new()
    $probe.Interval = 25
    $probe.Add_Tick({
        try {
            if ($clock.ElapsedMilliseconds -gt 12000) {
                $qa.timeout=$true; $script:closing=$true; $window.Close(); return
            }
            $readCounter = $script:statusPath + '.reads'
            $reads = if (Test-Path -LiteralPath $readCounter) {
                $counterStream = [IO.File]::Open($readCounter,'Open','Read','ReadWrite')
                $counterReader = [IO.StreamReader]::new($counterStream)
                try { [regex]::Matches($counterReader.ReadToEnd(),'\n').Count }
                finally { $counterReader.Dispose() }
            } else { 0 }
            if ($qa.phase -eq 0) {
                if ($reads -gt 0 -and !$tasks.Items.Count) { $qa.ticksDuringRead++ }
                if ($tasks.Items.Count -eq 1) {
                    $qa.asyncThread = $script:latestMonitorState.Thread -ne [Environment]::CurrentManagedThreadId
                    $qa.first = $tasks.Items[0]
                    $qa.before = $reads
                    $qa.dragStarted = $clock.ElapsedMilliseconds
                    [void][MonitorDragMessage]::SendMessage($window.Handle,0x231,[IntPtr]::Zero,[IntPtr]::Zero)
                    $qa.phase=1
                }
            } elseif ($qa.phase -eq 1 -and $clock.ElapsedMilliseconds - $qa.dragStarted -ge 1600) {
                $qa.paused = !$timer.Enabled -and $view.Resizing -and $reads -eq $qa.before
                [void][MonitorDragMessage]::SendMessage($window.Handle,0x232,[IntPtr]::Zero,[IntPtr]::Zero)
                $qa.resumed = $timer.Enabled -and !$view.Resizing
                $qa.phase=2
            } elseif ($qa.phase -eq 2 -and $reads -gt $qa.before -and !$reader.Pending) {
                $qa.sameRow = [object]::ReferenceEquals($qa.first,$tasks.Items[0])
                [IO.File]::WriteAllText($script:statusPath + '.stopped','fixture early stop')
                $view.NextRead = [DateTimeOffset]::MinValue
                $qa.phase=3
            } elseif ($qa.phase -eq 3 -and $tasks.Items.Count -eq 0) {
                $qa.stoppedRemoved = $detail.Text -eq '当前任务 0 项'
                $script:closing=$true
                $window.Close()
            }
        } catch {
            $qa.error=$_.Exception.Message
            $script:closing=$true
            $window.Close()
        }
    })
    $probe.Start()
'@
$entry = '    [Windows.Forms.Application]::Run($window)'
if (!$source.Contains($entry)) { throw 'Monitor window entry point missing.' }
$source = $source.Replace($entry,$instrumentation + [Environment]::NewLine + $entry + [Environment]::NewLine + @'
    $probe.Dispose()
    $qa.Remove('first')
    $qa | ConvertTo-Json -Compress
'@)
& ([scriptblock]::Create($source))
`);
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.timeout, false, JSON.stringify(result));
  assert.equal(result.asyncThread, true);
  assert.ok(result.ticksDuringRead > 2, JSON.stringify(result));
  assert.equal(result.paused, true);
  assert.equal(result.resumed, true);
  assert.equal(result.sameRow, true);
  assert.equal(result.stoppedRemoved, true);
});

test('Windows settings keep single-line labels and enforce the saved context minimum', windows, async t => {
  const result = await runPowerShell(t, String.raw`
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
. (Join-Path $env:VIDEO_TEST_MONITOR_SOURCE 'Video-Analysis-Settings.ps1')
function Get-Descendants($Control) {
    foreach ($child in $Control.Controls) { $child; Get-Descendants $child }
}
$owner = [Windows.Forms.Form]::new()
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 75
$outcome = @{ checks = @(); minimums = @(); error = $null; invalidBudgetMessage = $null }
$timer.Add_Tick({
    $form = @([Windows.Forms.Application]::OpenForms | Where-Object Text -eq '视频分析设置')[0]
    if (!$form) { return }
    $timer.Stop()
    try {
        $tabs = @(Get-Descendants $form | Where-Object { $_ -is [Windows.Forms.TabControl] })[0]
        foreach ($page in $tabs.TabPages) {
            $tabs.SelectedTab = $page
            $page.PerformLayout()
            $grid = $page.Controls[0]
            $grid.PerformLayout()
            $labels = @(Get-Descendants $page | Where-Object { $_ -is [Windows.Forms.Label] -and $_.Text })
            $contextLabel = $labels | Where-Object Text -eq '模型上下文 Token'
            if ($contextLabel) {
                $context = $grid.GetControlFromPosition(1,$grid.GetRow($contextLabel))
                $outcome.minimums += $context.Minimum
            }
            $issues = @(foreach ($label in $labels) {
                $preferred = $label.GetPreferredSize([Drawing.Size]::new(32767,32767))
                if ($label.Width -lt $preferred.Width -or $label.Height -lt $preferred.Height) { $label.Text; continue }
                if ($label.Parent -ne $grid) { continue }
                $row = $grid.GetRow($label)
                $neighbour = $grid.GetControlFromPosition(1,$row)
                if ($neighbour -and $neighbour -ne $label -and $label.Bounds.IntersectsWith($neighbour.Bounds)) {
                    $label.Text
                }
            })
            $outcome.checks += @{ deviceDpi=$form.DeviceDpi; font=$owner.Font.Size
                tab=$page.Text; labels=$labels.Count; issues=$issues
                retiredControls=@($labels | Where-Object Text -In @('画面总预算（字节）','单页体积上限（字节）')).Count }
        }
    } catch { $outcome.error = $_.Exception.Message }
    finally { $form.Close() }
})
try {
    $null = Invoke-VideoMonitorConfig 'budget.update' @{ patch=@{ textTokens=9000; outputReserveTokens=12000 } }
    try { $null = Invoke-VideoMonitorConfig 'budget.update' @{ patch=@{ contextTokens=21000 } } }
    catch { $outcome.invalidBudgetMessage = $_.Exception.Message }
    foreach ($size in 10,12) {
        $owner.Font = [Drawing.Font]::new('Microsoft YaHei UI',$size)
        $timer.Start()
        Show-VideoAnalysisSettings $owner
        $null = Invoke-VideoMonitorConfig 'budget.update' @{ patch=@{ textTokens=0; outputReserveTokens=0 } }
    }
} finally {
    $timer.Dispose()
    $owner.Dispose()
    Stop-VideoMonitorConfig
}
$outcome | ConvertTo-Json -Depth 6 -Compress
`);
  assert.equal(result.error, null, result.error);
  assert.equal(result.checks.length, 4);
  assert.ok(result.checks.every(row => row.labels >= 9));
  assert.ok(result.checks.every(row => row.retiredControls === 0));
  assert.deepEqual(result.minimums, [21_001, 1_000]);
  assert.match(result.invalidBudgetMessage, /模型上下文 Token 必须大于正文预算与回复预留之和/);
  assert.deepEqual(result.checks.flatMap(row => row.issues), [], JSON.stringify(result.checks));
});

test('Windows settings expose both task timeouts and reject a total shorter than the stall timeout', windows, async t => {
  const result = await runPowerShell(t, String.raw`
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
. (Join-Path $env:VIDEO_TEST_MONITOR_SOURCE 'Video-Analysis-Settings.ps1')
$invokeConfig = (Get-Command Invoke-VideoMonitorConfig).ScriptBlock
$outcome = @{ failure=$null; patches=@() }
function Invoke-VideoMonitorConfig([string]$Action, [hashtable]$Arguments=@{}) {
    if ($Action -eq 'budget.update') { $outcome.patches += $Arguments.patch.Clone() }
    & $invokeConfig $Action $Arguments
}
$owner = [Windows.Forms.Form]::new()
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 75
$timer.Add_Tick({
    $form = @([Windows.Forms.Application]::OpenForms | Where-Object Text -eq '视频分析设置')[0]
    if (!$form) { return }
    $timer.Stop()
    try {
        $tabs = $form.Controls[0]
        $grid = $tabs.TabPages[0].Controls[0]
        $scanLabel = @($grid.Controls | Where-Object Text -eq '扫描超时（秒）')[0]
        $scanRow = $grid.GetRow($scanLabel)
        $outcome.labels = @($grid.GetControlFromPosition(0,($scanRow + 1)).Text,
            $grid.GetControlFromPosition(0,($scanRow + 2)).Text)
        $stall = $grid.GetControlFromPosition(1,($scanRow + 1))
        $total = $grid.GetControlFromPosition(1,($scanRow + 2))
        $save = @($grid.Controls | Where-Object { $_ -is [Windows.Forms.FlowLayoutPanel] } |
            ForEach-Object Controls | Where-Object Text -eq '保存分析参数')[0]
        $feedback = $grid.GetControlFromPosition(0,($grid.GetRow($save.Parent) + 1))

        $grid.AutoScrollMinSize = [Drawing.Size]::new(0,($grid.Height + 300))
        [void]$tabs.Focus()
        $flags = [Reflection.BindingFlags]'Instance,NonPublic'
        $outcome.controls = @(foreach ($inputControl in $stall,$total) {
            $grid.AutoScrollPosition = [Drawing.Point]::new(0,20)
            $before = $grid.AutoScrollPosition.Y
            $value = $inputControl.Value
            $wheel = [Windows.Forms.Message]::Create($inputControl.Handle,0x20A,[IntPtr](-120 * 65536),[IntPtr]::Zero)
            [void]$inputControl.GetType().GetMethod('WndProc',$flags).Invoke($inputControl,[object[]]@($wheel))
            [Windows.Forms.Application]::DoEvents()
            @{
                type=$inputControl.GetType().Name; value=$value; min=$inputControl.Minimum; max=$inputControl.Maximum
                wheelScroll=$grid.AutoScrollPosition.Y - $before; wheelChanged=$inputControl.Value -ne $value
            }
        })

        $stall.Value = 901
        $total.Value = 10
        $save.PerformClick()
        $outcome.feedback = $feedback.Text
        $outcome.invalidWrites = $outcome.patches.Count
        $config = (Invoke-VideoMonitorConfig 'budget.get').config
        $outcome.afterRejection = @($config.jobStallTimeoutSeconds,$config.jobMaxDurationMinutes)

        $stall.Value = 600
        $save.PerformClick()
        $config = (Invoke-VideoMonitorConfig 'budget.get').config
        $outcome.afterSave = @($config.jobStallTimeoutSeconds,$config.jobMaxDurationMinutes)
    } catch { $outcome.failure = $_.Exception.ToString() }
    finally { $form.Close() }
})
try {
    $timer.Start()
    Show-VideoAnalysisSettings $owner
} finally {
    $timer.Dispose()
    $owner.Dispose()
    Stop-VideoMonitorConfig
}
$outcome | ConvertTo-Json -Depth 4 -Compress
`);
  assert.equal(result.failure, null, result.failure);
  assert.deepEqual(result.labels, ['任务无响应超时（秒）', '单任务总上限（分钟）']);
  assert.deepEqual(result.controls, [
    { type: 'NumericUpDown', value: 900, min: 60, max: 7200, wheelScroll: -120, wheelChanged: false },
    { type: 'NumericUpDown', value: 120, min: 10, max: 720, wheelScroll: -120, wheelChanged: false },
  ]);
  assert.match(result.feedback, /单任务总上限不能短于任务无响应超时/);
  assert.equal(result.invalidWrites, 0);
  assert.deepEqual(result.afterRejection, [900, 120]);
  assert.deepEqual(result.patches, [{ jobStallTimeoutSeconds: 600, jobMaxDurationMinutes: 10 }]);
  assert.deepEqual(result.afterSave, [600, 10]);
});

test('Windows OCR range handles stay ordered, support numeric and keyboard edits, and save together', windows, async t => {
  const result = await runPowerShell(t, String.raw`
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
. (Join-Path $env:VIDEO_TEST_MONITOR_SOURCE 'Video-Analysis-Settings.ps1')
$invokeConfig = (Get-Command Invoke-VideoMonitorConfig).ScriptBlock
$outcome = @{ ranges=@(); errors=@(); patches=@(); failure=$null }
function Invoke-VideoMonitorConfig([string]$Action, [hashtable]$Arguments=@{}) {
    if ($Action -eq 'budget.update') { $outcome.patches += $Arguments.patch.Clone() }
    & $invokeConfig $Action $Arguments
}
function Send-TestControlKey($Control, [Windows.Forms.Keys]$Key) {
    $preview = [Windows.Forms.PreviewKeyDownEventArgs]::new($Key)
    $flags = [Reflection.BindingFlags]'Instance, NonPublic'
    [void]$Control.GetType().GetMethod('OnPreviewKeyDown',$flags).Invoke($Control,@($preview))
    $keyArgs = [Windows.Forms.KeyEventArgs]::new($Key)
    [void]$Control.GetType().GetMethod('OnKeyDown',$flags).Invoke($Control,@($keyArgs))
    return ($keyArgs.SuppressKeyPress -and ($Key -eq 'Enter' -or $preview.IsInputKey))
}
function Send-TestControlMouse($Control, [string]$Event, [int]$X) {
    $flags = [Reflection.BindingFlags]'Instance, NonPublic'
    $mouseArgs = [Windows.Forms.MouseEventArgs]::new('Left',1,$X,4,0)
    [void]$Control.GetType().GetMethod($Event,$flags).Invoke($Control,@($mouseArgs))
}
$owner = [Windows.Forms.Form]::new()
$owner.Font = [Drawing.Font]::new('Microsoft YaHei UI',10)
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 75
$timer.Add_Tick({
    $form = @([Windows.Forms.Application]::OpenForms | Where-Object Text -eq '视频分析设置')[0]
    if (!$form) { return }
    $timer.Stop()
    try {
        $minThumb = $form.Controls.Find('ocrMinimumThumb',$true)[0]
        $maxThumb = $form.Controls.Find('ocrMaximumThumb',$true)[0]
        $minInput = $form.Controls.Find('ocrMinimumInput',$true)[0]
        $maxInput = $form.Controls.Find('ocrMaximumInput',$true)[0]
        $lock = $form.Controls.Find('ocrShareLocked',$true)[0]
        $feedback = $form.Controls.Find('ocrRangeFeedback',$true)[0]
        $save = $lock
        while ($save.Parent -and $save -isnot [Windows.Forms.TabPage]) { $save = $save.Parent }
        $save = @($save.Controls[0].Controls | Where-Object { $_ -is [Windows.Forms.FlowLayoutPanel] } |
            ForEach-Object { $_.Controls } | Where-Object Text -eq '保存分析参数')[0]
        function Record-Range { $outcome.ranges += ,"$($minInput.Text)/$($maxInput.Text)/$($lock.Checked)" }
        Record-Range
        $ocr = $form.Controls.Find('ocrEngine',$true)[0]
        $outcome.ocrItems = @($ocr.Items)
        if ($outcome.ranges.Count -gt 1) {
            $outcome.legacyEngine = [string]$ocr.SelectedItem
            $lock.Checked = $false
            Record-Range
            $save.PerformClick()
            return
        }
        $outcome.sameRail = [object]::ReferenceEquals($minThumb.Parent,$maxThumb.Parent)
        $outcome.tabStops = $minThumb.TabStop -and $maxThumb.TabStop -and $minInput.TabStop -and $maxInput.TabStop
        $track = $minThumb.Parent
        $outcome.thumbsInBounds = $track.ClientRectangle.Contains($minThumb.Bounds) -and
            $track.ClientRectangle.Contains($maxThumb.Bounds)
        Send-TestControlMouse $minThumb 'OnMouseDown' 4
        Send-TestControlMouse $minThumb 'OnMouseMove' $track.ClientSize.Width
        Send-TestControlMouse $minThumb 'OnMouseUp' $track.ClientSize.Width
        $outcome.dragClamped = $minInput.Text -eq '74' -and $maxInput.Text -eq '75'
        $minInput.Text = '25'
        [void](Send-TestControlKey $minInput 'Enter')
        $outcome.sliderKeys = (Send-TestControlKey $minThumb 'Left') -and (Send-TestControlKey $maxThumb 'End')
        Record-Range
        [void](Send-TestControlKey $maxThumb 'Right')
        [void](Send-TestControlKey $maxThumb 'Left')
        [void](Send-TestControlKey $minThumb 'End')
        Record-Range
        $maxInput.Text = '10'
        [void](Send-TestControlKey $maxInput 'Enter')
        $outcome.errors += $feedback.Text
        Record-Range
        $maxInput.Text = 'NaN'
        [void](Send-TestControlKey $maxInput 'Enter')
        $maxInput.Text = 'bad'
        $save.PerformClick()
        $outcome.errors += $feedback.Text
        $outcome.badWrites = $outcome.patches.Count
        $maxInput.Text = (88.9).ToString([Globalization.CultureInfo]::CurrentCulture)
        [void](Send-TestControlKey $maxInput 'Enter')
        Record-Range
        [void](Send-TestControlKey $minThumb 'End')
        Record-Range
        $outcome.thumbsAtSameX = $minThumb.Left -eq $maxThumb.Left
        $outcome.thumbsDoNotOverlap = !$minThumb.Bounds.IntersectsWith($maxThumb.Bounds)
        $lock.Checked = $false
        Record-Range
        [void](Send-TestControlKey $minThumb 'Home')
        $maxInput.Text = '-80'
        [void](Send-TestControlKey $maxInput 'Enter')
        Record-Range
        $compressor = $form.Controls.Find('textCompressorEngine',$true)[0]
        $outcome.compressorLabels = @($compressor.Items)
        $outcome.engineTab = $ocr.Parent.Parent.Text
        $outcome.engineNames = @($ocr.Parent.Controls | Where-Object { $_ -is [Windows.Forms.ComboBox] } | ForEach-Object Name)
        $save.PerformClick()
    } catch { $outcome.failure = $_.Exception.ToString() }
    finally { $form.Close() }
})
try {
    $timer.Start()
    Show-VideoAnalysisSettings $owner
    $outcome.saved = (Invoke-VideoMonitorConfig 'budget.get').config
    [IO.File]::WriteAllText($env:VIDEO_FRAME_BUDGET_FILE,'{"ocrEngine":"off"}')
    $timer.Start()
    Show-VideoAnalysisSettings $owner
    $outcome.reenabled = (Invoke-VideoMonitorConfig 'budget.get').config
} finally {
    $timer.Dispose()
    $owner.Dispose()
    Stop-VideoMonitorConfig
}
$outcome | ConvertTo-Json -Depth 6 -Compress
`);
  assert.equal(result.failure, null, result.failure);
  assert.equal(result.sameRail, true);
  assert.equal(result.tabStops, true);
  assert.equal(result.thumbsInBounds, true);
  assert.equal(result.dragClamped, true);
  assert.equal(result.sliderKeys, true);
  assert.equal(result.thumbsAtSameX, true);
  assert.equal(result.thumbsDoNotOverlap, true);
  assert.deepEqual(result.ranges, ['25/75/False', '24/90/False', '88/89/False', '88/89/False',
    '88/88/True', '90/90/True', '89/90/False', '0/0/True', '0/0/True', '0/1/False']);
  assert.match(result.errors[0], /Min 不能大于 Max/);
  assert.match(result.errors[1], /有限数值/);
  assert.equal(result.badWrites, 0);
  assert.match(result.ocrItems[0], /^自动（.+）$/);
  assert.deepEqual(result.ocrItems.slice(1), ['本地引擎（点击选择…）']);
  assert.deepEqual(result.compressorLabels.slice(1), ['本地引擎（点击选择…）','插件内置算法（免额外模型）']);
  assert.equal(result.engineTab, '网站授权与引擎');
  assert.deepEqual(result.engineNames, ['asrEngine','textCompressorEngine','ocrEngine','diarizationEngine','audioSeparationEngine']);
  assert.deepEqual(result.patches, [{
    ocrMinTextSharePercent: 0, ocrMaxTextSharePercent: 0, ocrShareLocked: true,
  }, {
    ocrEngine: 'auto', ocrMinTextSharePercent: 0, ocrMaxTextSharePercent: 1, ocrShareLocked: false,
  }]);
  assert.equal(result.saved.ocrShareLocked, true);
  assert.equal(result.saved.textCompressorEngine, 'builtin');
  assert.match(result.legacyEngine, /^自动（.+）$/);
  assert.equal(result.reenabled.ocrEngine, 'auto');
  assert.equal(result.reenabled.ocrMaxTextSharePercent, 1);
});

test('Windows busy and lock conflicts preserve authorization and local-file settings errors', windows, async t => {
  const result = await runPowerShell(t, String.raw`
. (Join-Path $env:VIDEO_TEST_MONITOR_SOURCE 'Video-Analysis-Settings.ps1')
$setup = [Diagnostics.ProcessStartInfo]::new($env:VIDEO_TEST_MONITOR_NODE)
$setup.UseShellExecute = $false
$setup.CreateNoWindow = $true
$setup.RedirectStandardInput = $true
$setup.RedirectStandardOutput = $true
$setup.ArgumentList.Add('-e')
$setup.ArgumentList.Add("require('readline').createInterface({input:process.stdin}).on('line',line=>console.log(JSON.stringify({ok:false,code:JSON.parse(line).fixtureCode})))")
$script:videoConfigProcess = [Diagnostics.Process]::Start($setup)
try {
    $errors = @(foreach ($code in 'settings_busy','settings_lock_conflict') {
        foreach ($action in 'budget.update','auth.browser.beginSave','localfile.stage') {
            try { $null = Invoke-VideoMonitorConfig $action @{ fixtureCode=$code } }
            catch {
                @{ action=$action; code=$code; message=$_.Exception.Message
                    tag=$_.Exception.Data['VideoMonitorCode']; type=$_.Exception.GetType().Name }
            }
        }
    })
    ConvertTo-Json -InputObject $errors -Compress
} finally { Stop-VideoMonitorConfig }
`);
  assert.equal(result.length, 6);
  for (const error of result) {
    if (error.action === 'localfile.stage') {
      assert.equal(error.type, 'InvalidOperationException');
      assert.equal(error.tag, error.code);
      assert.match(error.message, /本地音视频暂存记录/);
    } else {
      assert.match(error.message, error.action === 'auth.browser.beginSave' ? /本机授权/ : /本机设置/);
    }
    assert.match(error.message, error.code === 'settings_busy' ? /占用/ : /\.lock/);
  }
});
