@echo off
setlocal
chcp 65001 >nul
set "video_mcp_pwsh="
for %%I in (pwsh.exe) do if not "%%~$PATH:I"=="" set "video_mcp_pwsh=%%~$PATH:I"
if not defined video_mcp_pwsh if exist "%ProgramFiles%\PowerShell\7\pwsh.exe" set "video_mcp_pwsh=%ProgramFiles%\PowerShell\7\pwsh.exe"
if not defined video_mcp_pwsh (
  echo PowerShell 7 is required. Run: winget install --id Microsoft.PowerShell -e
  set "video_mcp_exit=1"
  goto finish
)
"%video_mcp_pwsh%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-VideoMCP.ps1" %*
set "video_mcp_exit=%errorlevel%"
:finish
echo.
pause
exit /b %video_mcp_exit%
