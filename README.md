# Video-Audio-Analyzer

在 Windows 上运行的音视频分析 MCP 服务。把视频或音频交给支持 MCP 的客户端后，可以沿着时间轴查看关键帧、读字幕、提取画面文字，或分析声音和音乐。

**Windows x64 · 预览版 v1.1.0-rc.1**　[安装与升级](docs/WINDOWS.md) · [开发与测试](docs/DEVELOPMENT.md) · [GPL-3.0](LICENSE) · [第三方声明](THIRD-PARTY.md)

## 安装与第一次分析

1. 打开 [Windows 预览版下载页](https://github.com/Louies-XXVII/Video-Audio-Analyzer/releases/tag/v1.1.0-rc.1)，下载 `Video-Audio-Analyzer-v1.1.0-rc.1-Windows-x64.zip`。GitHub 自动生成的 `Source code` 压缩包仅用于开发，缺少三个运行程序。
2. 准备 PowerShell 7、Node.js x64 22.12 或更高版本（含 npm）、Windows .NET Framework 4.x x64 编译器、同一目录下的 FFmpeg 和 ffprobe。首次安装需要联网获取 npm 依赖。解压到新目录，双击 `Install-VideoMCP.cmd`。
3. 按安装器输出配置 MCP 客户端。stdio 模式由客户端启动程序。使用 HTTP 时先启动监视器，默认地址为 `http://127.0.0.1:8788/mcp`。配置其中一种就能开始。
4. 打开「视频分析监视器」，将一段自己有权处理的测试视频拖入「本地音视频」。在客户端尝试下面的请求。

> 请列出刚暂存的视频，读取关键帧，按时间顺序概括主要场景。标明每个场景的起止时间，并说明没有读到的部分。

## 功能与依赖

| 任务 | 使用方式 |
| --- | --- |
| 看视频 | 在关键帧和全帧模式间选择。受预算或传输限制时，检查实际采样方式与覆盖区间 |
| 读字幕与人声 | 有字幕时可利用已有文字。无字幕转写需要配置语音模型，例如安装可选的 faster-whisper |
| 提取画面文字 | 可选 RapidOCR。可按时间范围回查 OCR 记录 |
| 分析音频 | 读取声谱图、节奏和音色等证据。可单独分析音轨 |
| 生成 MIDI | 需要另行配置 Basic Pitch 和可用的 Python 环境 |
| 分析在线来源 | 传入可访问的 HTTPS 链接。站点登录、内容权限和限流都可能影响可用性 |

内置识别器不自动下载语音权重。如果出现 `asr_models_missing`，请按[模型配置说明](docs/WINDOWS.md#无字幕语音转写)指定模型目录或安装可选引擎。

## 数据边界

- 服务在本机处理媒体，MCP 客户端可以接收画面、文字、分析结果与部分文件路径。是否进一步发送到云端由客户端和所用模型决定。
- 站点授权是可选项。只对有权使用的内容保存授权。授权、暂存记录和转写等数据可能保存在安装目录旁的 `.data` 中，卸载默认保留这些数据。
- 保持 HTTP 接口仅供本机使用。反馈问题前请移除 Cookie、签名 URL、快照令牌、个人路径及私有媒体。优先提供人工生成的最小样本。

## 源码结构

- `payload/chatgpt-video-mcp/` 包含 MCP 入口、任务管理、媒体处理、监视器、授权扩展和原有测试。
- `payload/video-extract-mcp-0.16.2/` 保留集成使用的 JavaScript 构建文件、依赖清单和许可。
- `payload/video-analysis-workflow/` 是可选的客户端工作流。
- `tests/` 包含新增回归用例与离线安装计划检查。`scripts/` 包含测试和打包脚本。

发行标签为 `v1.1.0-rc.1`，安装器沿用 `1.1.0`，MCP 握手返回 `1.12.0`。反馈问题时请附发行标签、Windows 与 Node.js 版本、调用方式、复现步骤和已脱敏的错误信息。

## 署名与许可

Copyright (C) 2026 Video-Audio-Analyzer contributors

本项目的原创代码按 GNU 通用公共许可证第 3 版（`GPL-3.0-only`）发布。你可以依照[许可证全文](LICENSE)使用、修改和再分发本项目。项目按现状提供，不附带任何担保。

第三方组件保留各自的版权和许可条件，详见[第三方声明、源码入口及许可文本](THIRD-PARTY.md)。

