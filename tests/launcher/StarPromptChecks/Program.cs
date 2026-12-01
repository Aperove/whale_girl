using System;
using System.IO;
using WhaleLauncher;

// 状态页 Star 细条的判定回归：直接编译 launcher/StarPrompt.cs，喂假时间跑边界。
// 覆盖：新装不问 / 只有全绿没有消息不问 / 满 3 天才问 / 关闭与点击后永不再问 /
//       时钟回拨不问 / 只补第一次不覆盖 / 落盘往返 / 坏文件不抛。

internal static class Program
{
    private static int _passed;
    private static int _failed;

    private static readonly DateTimeOffset Now =
        new DateTimeOffset(2026, 12, 1, 12, 0, 0, TimeSpan.FromHours(8));

    private static int Main()
    {
        var dir = Path.Combine(Path.GetTempPath(), "whale-star-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            Run(dir);
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { }
        }

        if (_failed > 0)
        {
            Console.WriteLine($"FAILED {_failed}, passed {_passed}");
            return 1;
        }
        Console.WriteLine($"ALL OK {_passed} checks");
        return 0;
    }

    private static void Run(string dir)
    {
        // 1. 新装：一个字段都没有 → 不问
        Check("新装不问", !StarPrompt.ShouldAsk(new StarPromptState(), Now));

        // 2. 只跑起来、没收到过消息 → 过多久都不问（启动成功不算「用起来」）
        var readyOnly = new StarPromptState { FirstReadyAt = Now.AddDays(-30) };
        Check("只有全绿没有消息不问", !StarPrompt.ShouldAsk(readyOnly, Now));

        // 3. 全绿 + 收到消息，满 3 天 → 问
        var ok = new StarPromptState { FirstReadyAt = Now.AddDays(-3), FirstMessageAt = Now.AddDays(-2) };
        Check("满 3 天就问", StarPrompt.ShouldAsk(ok, Now));

        // 4. 边界：差一秒都不问
        var almost = new StarPromptState { FirstReadyAt = Now.AddDays(-3).AddSeconds(1), FirstMessageAt = Now.AddDays(-3) };
        Check("差一秒不问", !StarPrompt.ShouldAsk(almost, Now));

        // 5. 收消息晚于全绿也没关系，按全绿起算
        var lateMessage = new StarPromptState { FirstReadyAt = Now.AddDays(-5), FirstMessageAt = Now.AddHours(-1) };
        Check("按全绿起算", StarPrompt.ShouldAsk(lateMessage, Now));

        // 6. 点过 × → 永远不问
        var dismissed = new StarPromptState
        {
            FirstReadyAt = Now.AddDays(-30),
            FirstMessageAt = Now.AddDays(-29),
            DismissedAt = Now.AddDays(-1),
        };
        Check("关掉后不再问", !StarPrompt.ShouldAsk(dismissed, Now));

        // 7. 点过去 GitHub → 也不再有自动条（左栏入口还在，那是界面的事）
        var clicked = new StarPromptState
        {
            FirstReadyAt = Now.AddDays(-30),
            FirstMessageAt = Now.AddDays(-29),
            ClickedAt = Now.AddDays(-1),
        };
        Check("点过不再问", !StarPrompt.ShouldAsk(clicked, Now));

        // 8. 时钟被往回拨：now 早于 FirstReadyAt → 不问
        var future = new StarPromptState { FirstReadyAt = Now.AddDays(1), FirstMessageAt = Now.AddDays(1) };
        Check("时钟回拨不问", !StarPrompt.ShouldAsk(future, Now));

        // 9. Observe 只补第一次：后来的观察不覆盖
        var observed = new StarPromptState();
        Check("首次观察要落盘", StarPrompt.Observe(observed, allReady: true, hasMessage: false, Now));
        Check("补上首次消息要落盘", StarPrompt.Observe(observed, allReady: true, hasMessage: true, Now.AddDays(5)));
        Check("重复观察不用落盘", !StarPrompt.Observe(observed, allReady: true, hasMessage: true, Now.AddDays(6)));
        Check("FirstReadyAt 不被覆盖", observed.FirstReadyAt == Now);
        Check("FirstMessageAt 补上", observed.FirstMessageAt == Now.AddDays(5));

        // 10. 没全绿时不写任何东西
        var untouched = new StarPromptState();
        Check("没全绿不写", !StarPrompt.Observe(untouched, allReady: false, hasMessage: false, Now));
        Check("没全绿保持空", untouched.FirstReadyAt == default && untouched.FirstMessageAt == default);

        // 11. Dismiss / MarkClicked 幂等：第二次不覆盖第一次
        var idem = new StarPromptState();
        StarPrompt.Dismiss(idem, Now);
        StarPrompt.Dismiss(idem, Now.AddDays(9));
        Check("关闭时间不被覆盖", idem.DismissedAt == Now);
        StarPrompt.MarkClicked(idem, Now.AddDays(2));
        StarPrompt.MarkClicked(idem, Now.AddDays(7));
        Check("点击时间不被覆盖", idem.ClickedAt == Now.AddDays(2));

        // 12. 落盘往返
        var path = Path.Combine(dir, "data", "star-prompt.json");
        var saved = new StarPromptState
        {
            FirstReadyAt = Now.AddDays(-4),
            FirstMessageAt = Now.AddDays(-4).AddMinutes(10),
            DismissedAt = Now.AddDays(-2),
            ClickedAt = Now.AddDays(-1),
        };
        StarPrompt.Save(path, saved);
        Check("落盘后文件存在", File.Exists(path));
        Check("原子写不留 tmp", !File.Exists(path + ".tmp"));
        var loaded = StarPrompt.Load(path);
        Check("FirstReadyAt 往返", loaded.FirstReadyAt.ToUniversalTime() == saved.FirstReadyAt.ToUniversalTime());
        Check("FirstMessageAt 往返", loaded.FirstMessageAt.ToUniversalTime() == saved.FirstMessageAt.ToUniversalTime());
        Check("DismissedAt 往返", loaded.DismissedAt.ToUniversalTime() == saved.DismissedAt.ToUniversalTime());
        Check("ClickedAt 往返", loaded.ClickedAt.ToUniversalTime() == saved.ClickedAt.ToUniversalTime());
        Check("往返后仍然不问", !StarPrompt.ShouldAsk(loaded, Now));

        // 13. 坏文件 / 缺文件都不抛，按「没问过」处理
        var broken = Path.Combine(dir, "broken.json");
        File.WriteAllText(broken, "{ this is not json");
        Check("坏文件不抛", StarPrompt.Load(broken).FirstReadyAt == default);
        Check("缺文件不抛", StarPrompt.Load(Path.Combine(dir, "nope.json")).FirstReadyAt == default);
        StarPrompt.Save(null, saved);
        StarPrompt.Save(Path.Combine(dir, "x.json"), null);

        // 14. 仓库地址是公开仓库，不是开发镜像
        Check("链接指向 whale_girl", StarPrompt.RepositoryUrl == "https://github.com/Banan1cee/whale_girl");
    }

    private static void Check(string name, bool ok)
    {
        if (ok)
        {
            _passed++;
            Console.WriteLine("  ok   " + name);
            return;
        }
        _failed++;
        Console.WriteLine("  FAIL " + name);
    }
}
