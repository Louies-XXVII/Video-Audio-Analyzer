# 开发与测试

使用 Windows x64 和 PowerShell 7。下面的命令从仓库根目录执行。仓库中的 `SHA256SUMS.txt` 对应 Windows 发行包的文件布局，含安装包专用的 README 和三个外部 EXE。开发者请从源码构建，普通用户请使用 Releases 中的 Windows ZIP。

## 本地检查

只运行三项 PowerShell 夹具检查时，不需要安装 Node 依赖。它们只提取受测函数，不执行安装和卸载。

```powershell
pwsh -NoProfile -File .\tests\Check-Plan.ps1 -PackageRoot .
```

运行新增的七项 Node 测试需要两个子项目的依赖、FFmpeg 和 ffprobe。建议使用独立测试副本，测试环境使用 Node.js 25.8.2。以下两条 npm 命令会从注册表下载依赖。

```powershell
npm ci --prefix .\payload\chatgpt-video-mcp --omit=dev --ignore-scripts
npm ci --prefix .\payload\video-extract-mcp-0.16.2 --omit=dev --ignore-scripts
$env:VIDEO_ANALYSIS_FFMPEG_DIR = 'D:\Tools\ffmpeg\bin'
pwsh -NoProfile -File .\scripts\Test-Source.ps1
```

把示例路径替换为本机安装目录。新增用例使用合成媒体、模拟站点响应及本机回环，覆盖授权版本、字幕、视频轨时长、任务回收、断线恢复和转写等待。

## 完整测试

在上述基础上，准备以下三项，再运行 `pwsh -NoProfile -File .\scripts\Test-Source.ps1 -Full`。

1. 从已核验的 Windows 发布包中把三个 EXE 按原目录结构复制到本地测试副本。文件名为 `payload/deno-2.9.8/deno.exe`、`payload/chatgpt-video-mcp/bin/yt-dlp.exe` 和 `payload/chatgpt-video-mcp/bin/mcp-server.exe`。脚本会核对哈希，它们已加入 Git 忽略规则。
2. 从 [video-extract-mcp 上游](https://github.com/yanlingLabs/video-extract-mcp) 的 0.16.2 源码版本中取出 `tests/fixtures/speech.wav`，放到本地 `payload/video-extract-mcp-0.16.2/tests/fixtures/speech.wav`。SHA-256 为 `3f9bb0495582928841e9db7b452148ff19064ac18fa6093abe9b9c80b1b71568`。本仓库不再分发该样本。
3. 将 `VIDEO_ASR_PYTHON` 指向测试用的 python.exe 绝对路径。完整覆盖还依赖可运行的 Basic Pitch、ONNX Runtime 等可选组件。请同时检查跳过数。系统应可调用 Windows PowerShell、PowerShell 7 和 .NET Framework 编译器。部分测试会启动临时子进程或本机服务。

## 重新构建 Windows 包

```powershell
pwsh -NoProfile -File .\scripts\Build-Release.ps1 -RuntimeRoot 'D:\Downloads\解压后的Windows包'
```

`-RuntimeRoot` 指向包含 `payload` 的解压目录，脚本仅取其中三个哈希固定的 EXE。其他内容来自源码树。根目录的 README 面向 GitHub，`docs/WINDOWS.md` 对应安装 ZIP 内的 README。打包器按固定清单写入 184 个文件，再生成一份校验清单，输出到 `dist/`。同名文件存在时会停止，避免覆盖。增加发布路径或升级外部程序时，请一并审查并更新构建脚本中的清单指纹、第三方声明和校验值。

修改程序后，先在单独目录试装，核对实际媒体调用。发布时附 Windows ZIP、外部校验表和第三方源码材料。请勿提交 `node_modules`、运行时数据、账号信息、模型、测试音频或个人分析结果。

