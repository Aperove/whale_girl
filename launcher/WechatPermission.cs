using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace WhaleLauncher
{
    internal static class WechatPermission
    {
        private const uint ProcessQueryLimitedInformation = 0x1000;
        private const uint TokenQuery = 0x0008;
        private const int TokenElevation = 20;

        internal static (bool? Ok, string Detail) Describe(bool launcherElevated, bool? bridgeElevated, bool? wechatElevated)
        {
            bool? compatible = bridgeElevated.HasValue && wechatElevated.HasValue
                ? bridgeElevated.Value || !wechatElevated.Value
                : null;
            var detail = $"微信：{PermissionText(wechatElevated)} · 桥接：{PermissionText(bridgeElevated)}";
            if (compatible == false)
                detail += "（微信权限更高，后台发送和界面操作可能被 Windows UIPI 拦截。请用普通权限重新打开微信）";
            if (launcherElevated)
                detail += "（手机控制台无法使用，需用普通权限重新打开鲸鲸）";
            return (compatible, detail);
        }

        private static string PermissionText(bool? elevated) => elevated switch
        {
            true => "管理员权限",
            false => "普通权限",
            null => "未确认",
        };

        internal static bool? ReadWechatElevation(int boundPid)
        {
            try
            {
                using var current = Process.GetCurrentProcess();
                var session = current.SessionId;
                if (boundPid > 0)
                {
                    using var bound = Process.GetProcessById(boundPid);
                    var name = bound.ProcessName;
                    return bound.SessionId == session
                        && (name.Equals("Weixin", StringComparison.OrdinalIgnoreCase)
                            || name.Equals("WeChat", StringComparison.OrdinalIgnoreCase))
                        ? ReadElevation(boundPid)
                        : null;
                }

                // 桥接未绑定时仅判断唯一的本会话微信窗口，避免双开时拿错账号的权限。
                var candidate = 0;
                foreach (var name in new[] { "Weixin", "WeChat" })
                {
                    var matches = Process.GetProcessesByName(name);
                    try
                    {
                        foreach (var process in matches)
                        {
                            if (process.SessionId != session || process.MainWindowHandle == IntPtr.Zero) continue;
                            if (candidate != 0) return null;
                            candidate = process.Id;
                        }
                    }
                    finally
                    {
                        foreach (var process in matches) process.Dispose();
                    }
                }
                return candidate > 0 ? ReadElevation(candidate) : null;
            }
            catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or Win32Exception)
            {
                return null;
            }
        }

        private static bool? ReadElevation(int pid)
        {
            using var process = OpenProcess(ProcessQueryLimitedInformation, false, pid);
            if (process.IsInvalid || !OpenProcessToken(process, TokenQuery, out var token)) return null;
            using (token)
            {
                return GetTokenInformation(token, TokenElevation, out var elevation, sizeof(int), out _)
                    ? elevation != 0
                    : null;
            }
        }

        [DllImport("kernel32.dll")]
        private static extern SafeProcessHandle OpenProcess(uint access, bool inheritHandle, int processId);

        [DllImport("advapi32.dll")]
        private static extern bool OpenProcessToken(SafeProcessHandle process, uint access, out SafeAccessTokenHandle token);

        [DllImport("advapi32.dll")]
        private static extern bool GetTokenInformation(
            SafeAccessTokenHandle token, int infoClass, out int value, int length, out int returnedLength);
    }
}
