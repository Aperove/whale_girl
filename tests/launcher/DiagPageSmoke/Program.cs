using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using System.Windows.Markup;
using System.Xml.Linq;
using WhaleLauncher;
using WhaleLauncher.Views;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--fixture-hang-version")
        {
            var pidFile = Environment.GetEnvironmentVariable("WHALE_DIAG_SMOKE_PID_FILE");
            if (!string.IsNullOrWhiteSpace(pidFile))
                File.WriteAllText(pidFile, Environment.ProcessId.ToString());
            Thread.Sleep(Timeout.Infinite);
            return;
        }

        var elapsed = Stopwatch.StartNew();
        // 独立线程计时，Dispatcher 被模态窗口或同步回调阻塞时也必须失败退出。
        using var watchdog = new Timer(_ =>
        {
            Console.Error.WriteLine($"诊断页 smoke：总超时（{elapsed.Elapsed.TotalSeconds:F1}s），强制失败退出");
            Environment.Exit(124);
        }, null, TimeSpan.FromSeconds(45), Timeout.InfiniteTimeSpan);
        try
        {
            CheckWechatPermission();
            Console.WriteLine("诊断页 smoke：版本超时");
            CheckVersionTimeout();

            Console.WriteLine("诊断页 smoke：页面运行时（纯 Application）");
            var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
            app.DispatcherUnhandledException += (_, e) =>
            {
                Console.Error.WriteLine("诊断页 smoke：Dispatcher 异常：" + e.Exception);
                Environment.Exit(1);
            };
            // 只解析真实应用的资源，不能实例化 App，否则首个消息泵可能进入生产 OnStartup。
            using var resource = typeof(Program).Assembly.GetManifestResourceStream("SmokeAppResources.xaml");
            Require(resource != null, "缺少诊断页应用资源");
            var document = XDocument.Load(resource);
            XNamespace presentation = "http://schemas.microsoft.com/winfx/2006/xaml/presentation";
            var dictionary = new XElement(presentation + "ResourceDictionary",
                document.Root.Attributes().Where(x => x.IsNamespaceDeclaration),
                document.Root.Element(presentation + "Application.Resources").Elements());
            app.Resources = (ResourceDictionary)XamlReader.Parse(dictionary.ToString());
            CheckDiagPageRuntime();
            app.Shutdown();
            Console.WriteLine($"诊断页运行时检查通过（{elapsed.Elapsed.TotalSeconds:F2}s）");
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("诊断页 smoke：失败：" + ex);
            Environment.ExitCode = 1;
        }
    }

    private static void CheckWechatPermission()
    {
        var helper = typeof(DiagPage).Assembly.GetType("WhaleLauncher.WechatPermission");
        Require(helper != null, "缺少微信权限自检");
        var describe = helper.GetMethod("Describe", BindingFlags.NonPublic | BindingFlags.Static);
        Require(describe != null, "缺少微信权限自检显示判定");
        (bool? Ok, string Detail) Result(bool launcher, bool? bridge, bool? wechat)
            => ((bool?, string))describe.Invoke(null, new object[] { launcher, bridge, wechat });

        Require(Result(false, false, false).Ok == true, "两边普通权限应通过");
        var desktopAdmin = Result(true, true, false);
        Require(desktopAdmin.Ok == true, "管理员桥接可以操作普通权限微信");
        Require(desktopAdmin.Detail.Contains("手机控制台无法使用"), "管理员启动器应提示手机控制台受限");
        Require(Result(true, true, true).Ok == true, "两边管理员权限应通过");
        var mismatch = Result(false, false, true);
        Require(mismatch.Ok == false && mismatch.Detail.Contains("UIPI"), "普通桥接遇到管理员微信应提示权限不匹配");
        Require(Result(true, false, true).Ok == false, "外部桥接权限应独立于启动器判定");
        Require(Result(false, null, false).Ok == null, "旧桥接权限未上报应显示未知");
        Require(Result(false, false, null).Ok == null, "微信权限读不到应显示未知");

        var readElevation = helper.GetMethod("ReadElevation", BindingFlags.NonPublic | BindingFlags.Static);
        using var identity = WindowsIdentity.GetCurrent();
        var currentElevated = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        Require((bool?)readElevation?.Invoke(null, new object[] { Environment.ProcessId }) == currentElevated,
            "应能读取当前 Windows 进程的真实权限");
        var readWechat = helper.GetMethod("ReadWechatElevation", BindingFlags.NonPublic | BindingFlags.Static);
        Require(readWechat != null && readWechat.Invoke(null, new object[] { Environment.ProcessId }) == null,
            "绑定 PID 必须属于本会话的微信进程");
    }

    private static void CheckVersionTimeout()
    {
        var pidFile = Path.Combine(Path.GetTempPath(), "whale-diag-version-" + Guid.NewGuid().ToString("N") + ".pid");
        Environment.SetEnvironmentVariable("WHALE_DIAG_SMOKE_PID_FILE", pidFile);
        try
        {
            var method = typeof(DiagPage).GetMethod("VersionOf", BindingFlags.NonPublic | BindingFlags.Static);
            Require(method != null, "找不到诊断页版本探测入口");
            var task = (Task<string>)method.Invoke(null, new object[] { Environment.ProcessPath, "--fixture-hang-version" });
            Require(task != null, "版本探测没有返回任务");

            var finished = task.Wait(TimeSpan.FromSeconds(4.5));
            if (!finished && File.Exists(pidFile))
            {
                try { Process.GetProcessById(int.Parse(File.ReadAllText(pidFile))).Kill(true); } catch { }
            }
            Require(finished, "版本探测超时后没有及时返回并终止子进程");
        }
        finally
        {
            Environment.SetEnvironmentVariable("WHALE_DIAG_SMOKE_PID_FILE", null);
            try { File.Delete(pidFile); } catch { }
        }
    }

    private static void CheckDiagPageRuntime()
    {
        var fixture = Path.Combine(Path.GetTempPath(), "whale-diag-smoke-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(fixture);
        var sup = new RuntimeSupervisor(fixture);
        Window window = null;
        try
        {
            sup.Say("旧的内核日志");
            sup.SayError("旧的错误日志");

            var page = new DiagPage(sup);
            window = new Window
            {
                Content = page,
                Width = 1000,
                Height = 720,
                ShowInTaskbar = false,
                WindowStyle = WindowStyle.None,
                Opacity = 0,
            };
            Application.Current.MainWindow = window;
            Console.WriteLine("诊断页 smoke：显示窗口");
            window.Show();
            Console.WriteLine("诊断页 smoke：等待 Loaded");
            PumpUntil(() => page.IsLoaded, TimeSpan.FromSeconds(3));
            Console.WriteLine("诊断页 smoke：查找控件");
            PumpUntil(() => Find<ListBox>(page).Any(x => x.Name == "Logs"), TimeSpan.FromSeconds(3));

            var logs = Find<ListBox>(page).First(x => x.Name == "Logs");
            Console.WriteLine("诊断页 smoke：等待日志");
            PumpUntil(() => logs.Items.Count >= 2, TimeSpan.FromSeconds(3));
            Require(logs.Items.Count >= 2, "诊断页初始化后没有显示已有日志");

            Find<Button>(page).First(x => Equals(x.Content, "清屏"))
                .RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Console.WriteLine("诊断页 smoke：验证清屏水位");
            Require(logs.Items.Count == 0, "清屏没有立即清掉当前视图");

            Pump(TimeSpan.FromMilliseconds(1900));
            Require(logs.Items.Count == 0, "清屏后定时刷新重放了旧历史");

            sup.Say("清屏后的新日志");
            Console.WriteLine("诊断页 smoke：等待新日志");
            PumpUntil(() => logs.Items.Count == 1, TimeSpan.FromSeconds(3));
            Require(logs.Items.Count == 1, "清屏后的新日志没有出现");

            sup.SayError("清屏后的错误日志");
            PumpUntil(() => logs.Items.Count == 2, TimeSpan.FromSeconds(3));
            var onlyErrors = Find<CheckBox>(page).First(x => x.Name == "ChkErrors");
            Console.WriteLine("诊断页 smoke：验证筛选");
            onlyErrors.IsChecked = true;
            onlyErrors.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Pump(TimeSpan.FromMilliseconds(100));
            Require(logs.Items.Count == 1, "仅异常筛选没有在清屏水位之后生效");

            window.Content = null;
            Console.WriteLine("诊断页 smoke：卸载重载");
            Pump(TimeSpan.FromMilliseconds(200));
            window.Content = page;
            PumpUntil(() => page.IsLoaded, TimeSpan.FromSeconds(3));
            Pump(TimeSpan.FromMilliseconds(200));
            Require(page.IsLoaded, "诊断页卸载后重新加载失败");
        }
        finally
        {
            window?.Close();
            Console.WriteLine("诊断页 smoke：清理");
            sup.Dispose();
            try { Directory.Delete(fixture, true); } catch { }
        }
    }

    private static System.Collections.Generic.IEnumerable<T> Find<T>(DependencyObject parent) where T : DependencyObject
    {
        for (var i = 0; i < System.Windows.Media.VisualTreeHelper.GetChildrenCount(parent); i++)
        {
            var child = System.Windows.Media.VisualTreeHelper.GetChild(parent, i);
            if (child is T match) yield return match;
            foreach (var descendant in Find<T>(child)) yield return descendant;
        }
    }

    private static void Require(bool value, string message)
    {
        if (!value) throw new InvalidOperationException(message);
    }

    private static void PumpUntil(Func<bool> condition, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (!condition() && DateTime.UtcNow < deadline)
            Pump(TimeSpan.FromMilliseconds(40));
    }

    private static void Pump(TimeSpan duration)
    {
        var deadline = DateTime.UtcNow + duration;
        do
        {
            var frame = new DispatcherFrame();
            Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background,
                new Action(() => frame.Continue = false));
            Dispatcher.PushFrame(frame);
            Thread.Sleep(10);
        } while (DateTime.UtcNow < deadline);
    }
}
