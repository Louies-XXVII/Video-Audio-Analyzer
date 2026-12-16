# Video-Audio-Analyzer · Windows x64

预览版 v1.1.0-rc.1，安装器版本 1.1.0，MCP 服务版本 1.12.0。请保留随包的 `LICENSE`、`THIRD-PARTY.md` 和组件原始许可文件。

Copyright (C) 2026 Video-Audio-Analyzer contributors

本项目的原创代码按 GNU 通用公共许可证第 3 版（`GPL-3.0-only`）发布。本程序不附带任何担保。许可全文见 `LICENSE`。本版本的[源码与构建脚本](https://github.com/Louies-XXVII/Video-Audio-Analyzer/tree/v1.1.0-rc.1)及[发行附件](https://github.com/Louies-XXVII/Video-Audio-Analyzer/releases/tag/v1.1.0-rc.1)可免费下载。

Windows x64 本地视频与音频分析。桌面监视器可暂存本地媒体、保存网站授权并调整分析预算。MCP 客户端可以调用画面分页、屏幕文字 OCR 归档、转写、声谱图、音乐分析和扒谱工具。

## 安装核心

1. 准备 Windows x64、PowerShell 7、Node.js x64 22.12 或更新版本（含 npm）、Windows 的 .NET Framework 4.x x64 编译器，以及同一目录下的 FFmpeg 和 ffprobe。解压 ZIP 后双击 `Install-VideoMCP.cmd`。默认安装目录为 `%LOCALAPPDATA%\Programs\VideoAnalysisMCP`。首次安装需要联网获取 Node.js 依赖。
2. 从桌面快捷方式启动监视器，或在安装目录运行 `pwsh -NoProfile -STA -ExecutionPolicy Bypass -File .\Start-VideoMonitor.ps1`。MCP 客户端使用安装结果中的 `mcpConfig.stdio` 或 `mcpConfig.http`。使用 HTTP 时先启动监视器，默认地址为 `http://127.0.0.1:8788/mcp`。工作流位于安装目录中的 `video-analysis-workflow/SKILL.md`。按客户端的技能配置方式加载，JSON 输出里也可查看 `skillPath`。
3. 如需保存网站授权，在 Chrome 或 Edge 扩展程序管理页启用开发者模式，选择「加载已解压的扩展程序」，再选中安装结果给出的 `extensionPath`。从监视器打开普通浏览器登录，并在监视器手动保存授权。

在解压目录也可执行无交互安装。附加 `-DryRun` 可先检查安装计划，附加 `-InstallDir '<本机绝对路径>'` 可更换安装位置。自动化脚本应同时检查退出码和 JSON 的 `ok` 字段。

```powershell
pwsh -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\Install-VideoMCP.ps1 -NonInteractive -SkipShortcut -Json
```

核心安装会用隔离的 npm 缓存执行 `npm ci --omit=dev --ignore-scripts`，并准备 `EngineJobHost.cs` 对本地引擎进程的支持。默认使用内置的轻量方案。

## 无字幕语音转写

核心包不含内置语音识别权重，启动时不会自动下载。要转写无字幕录音，可以在安装时选择下方的 faster-whisper，或在启动客户端和监视器前将环境变量 `VIDEO_EXTRACT_MODELS_DIR` 设为本地模型目录的绝对路径。目录应包含 silero_vad.onnx 和所用识别器的模型子目录，文件名见 payload/video-extract-mcp-0.16.2/dist/transcript/fetchModels.js。更改后请重启服务。返回 asr_models_missing 表示内置模型未就绪。Test-InstalledMCP.mjs 仅验证连接、工具注册和媒体列表，无法确认转写可用。

## 自定义引擎

在 PowerShell 7 中运行 `& .\Install-VideoMCP.ps1 -Custom`，按提示选择。自动化安装可传入需要的引擎 ID。以下示例在已打开的 PowerShell 7 中执行。

```powershell
& .\Install-VideoMCP.ps1 -NonInteractive -SkipShortcut -Json -OptionalEngines @('rapidocr', 'llmlingua2_small')
```

| 引擎 ID | 用途与适用环境 |
| --- | --- |
| `faster-whisper` | 本地语音转写，CPU |
| `rapidocr` | rapidocr-onnxruntime 屏幕文字识别，CPU |
| `sherpa_campplus` | sherpa-onnx 与 3D-Speaker CAM++ ONNX 离线说话人分离，CPU |
| `audio_separator` | python-audio-separator 伴奏与人声分离，可用的 NVIDIA CUDA 环境 |
| `llmlingua2_small` | LLMLingua-2 文本压缩，推荐的 200M 多语种 BERT 模型，CPU |
| `llmlingua2_large` | LLMLingua-2 文本压缩，进阶的 560M XLM-RoBERTa 模型，CPU |

可选引擎按 Windows x64 清单安装到各自的 Python 虚拟环境。可用 `-OptionalPython '<Python 3.12 x64 的 python.exe 路径>'` 指定解释器。下载的模型按清单核对 SHA-256，再进行健康检查。缺少适用的解释器、软件包、模型或硬件时，安装结果会列明所跳过的引擎，核心安装仍可使用。两种 LLMLingua-2 模型的项目链接和许可证见 根目录的 `THIRD-PARTY.md`。

需要生成扒谱 MIDI 时，查看安装结果中的 `dependencies.basicPitch`，按检测结果配置本地 Basic Pitch。安装器探测的解释器可能和运行时不同，请在监视器的「设置 → Python 路径」填写实际安装了 Basic Pitch 的 python.exe 绝对路径，并重启服务。

## 升级、卸载与校验

退出监视器并停止 MCP 进程后，对 v1.0 的原安装目录运行 v1.1 安装器即可升级。安装器迁移已有分析预算配置，保留安装目录旁的 `.data` 数据和用户设置。

从解压目录运行卸载脚本，按实际目录填写 `-InstallDir`。默认只清理安装记录中未被用户改动的程序文件和托管引擎文件。安装目录旁的 `.data` 和用户自行导入的外部引擎目录会保留。仅在明确要清除本套安装的配置、授权和暂存记录时使用 `-PurgeUserData`。

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\Uninstall-VideoMCP.ps1 -InstallDir 'D:\Tools\VideoAnalysisMCP'
```

`SHA256SUMS.txt` 记录 ZIP 中其余所有文件的相对路径和 SHA-256。解压后可以用 `Get-FileHash -Algorithm SHA256 -LiteralPath <文件路径>` 核对。
