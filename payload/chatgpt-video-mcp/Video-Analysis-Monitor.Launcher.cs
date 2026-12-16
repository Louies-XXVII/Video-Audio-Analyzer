using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class VideoAnalysisMonitorLauncher
{
    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 1 || !File.Exists(args[0]))
            {
                throw new InvalidOperationException("找不到监视器所需的 PowerShell。");
            }

            string folder = AppDomain.CurrentDomain.BaseDirectory;
            string script = Path.Combine(folder, "Video-Analysis-Monitor.ps1");
            if (!File.Exists(script))
            {
                throw new FileNotFoundException("找不到视频分析监视器脚本。");
            }

            var startInfo = new ProcessStartInfo
            {
                FileName = args[0],
                Arguments = "-NoLogo -NoProfile -NonInteractive -STA -File \"" + script + "\"",
                WorkingDirectory = folder,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            using (Process.Start(startInfo)) { }
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "视频分析监视器", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
