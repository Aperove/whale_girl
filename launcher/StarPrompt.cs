using System;
using System.Globalization;
using System.IO;
using System.Text.Json;

namespace WhaleLauncher
{
    /// <summary>
    /// 「求 Star」细条的全部状态。
    /// 单独一个 data/star-prompt.json：launcher-ui.json 归 Appearance、config.json 归设置页，
    /// 谁也别写别人的文件，省得两边各自整份重写时把对方的键覆盖掉。
    /// </summary>
    internal sealed class StarPromptState
    {
        /// <summary>首次「内核 + 桥接 + 微信」全部就绪的时刻。没到这一步说明还没跑起来。</summary>
        public DateTimeOffset FirstReadyAt { get; set; }

        /// <summary>首次真的收到消息的时刻。光启动成功不算用起来。</summary>
        public DateTimeOffset FirstMessageAt { get; set; }

        /// <summary>用户点过 ×：永久不再出现（不搞「7 天后再来一次」）。</summary>
        public DateTimeOffset DismissedAt { get; set; }

        /// <summary>用户点过「去点 Star」：不再自动出现，左栏的常驻入口照旧留着。</summary>
        public DateTimeOffset ClickedAt { get; set; }
    }

    /// <summary>
    /// 状态页底部那条 Star 提示的判定与读写。
    /// 只做「该不该问」和「记住答过没有」，不碰界面：界面在 StatusPage，入口在 MainWindow。
    /// 判定保持纯函数，好用假时间反复测边界。
    /// </summary>
    internal static class StarPrompt
    {
        /// <summary>公开仓库。更新、公告、官网链接都用这个，别指到开发用的镜像上。</summary>
        internal const string RepositoryUrl = "https://github.com/Banan1cee/whale_girl";

        /// <summary>全绿之后先让用户安心用三天；新装当天就求 Star 会显得很急。</summary>
        internal static readonly TimeSpan Delay = TimeSpan.FromDays(3);

        internal static string PathFor(string baseDir)
            => Path.Combine(string.IsNullOrEmpty(baseDir) ? AppContext.BaseDirectory : baseDir,
                "data", "star-prompt.json");

        internal static StarPromptState Load(string path)
        {
            var state = new StarPromptState();
            try
            {
                if (string.IsNullOrEmpty(path) || !File.Exists(path)) return state;
                using var doc = JsonDocument.Parse(File.ReadAllText(path));
                if (doc.RootElement.ValueKind != JsonValueKind.Object) return state;
                state.FirstReadyAt = ReadTime(doc.RootElement, "firstReadyAt");
                state.FirstMessageAt = ReadTime(doc.RootElement, "firstMessageAt");
                state.DismissedAt = ReadTime(doc.RootElement, "dismissedAt");
                state.ClickedAt = ReadTime(doc.RootElement, "clickedAt");
            }
            catch
            {
                // 状态文件坏掉就当没问过：最坏结果是多问一次，不能让启动器起不来。
            }
            return state;
        }

        internal static void Save(string path, StarPromptState state)
        {
            if (state == null || string.IsNullOrEmpty(path)) return;
            try
            {
                var dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                var payload = new
                {
                    firstReadyAt = WriteTime(state.FirstReadyAt),
                    firstMessageAt = WriteTime(state.FirstMessageAt),
                    dismissedAt = WriteTime(state.DismissedAt),
                    clickedAt = WriteTime(state.ClickedAt),
                };
                // tmp + Move 原子替换：写到一半断电也不会留半截 JSON。
                var temporary = path + ".tmp";
                File.WriteAllText(temporary, JsonSerializer.Serialize(payload));
                File.Move(temporary, path, overwrite: true);
            }
            catch
            {
                // 写不进去不影响这次使用；下次启动重试。
            }
        }

        /// <summary>观察一次运行状态，只补「第一次」，不覆盖已有值。返回是否要落盘。</summary>
        internal static bool Observe(StarPromptState state, bool allReady, bool hasMessage, DateTimeOffset now)
        {
            if (state == null) return false;
            var changed = false;
            if (allReady && state.FirstReadyAt == default)
            {
                state.FirstReadyAt = now;
                changed = true;
            }
            if (hasMessage && state.FirstMessageAt == default)
            {
                state.FirstMessageAt = now;
                changed = true;
            }
            return changed;
        }

        /// <summary>该不该显示。答过（关闭或点过）就永远不该。</summary>
        internal static bool ShouldAsk(StarPromptState state, DateTimeOffset now)
        {
            if (state == null) return false;
            if (state.DismissedAt != default || state.ClickedAt != default) return false;
            if (state.FirstReadyAt == default || state.FirstMessageAt == default) return false;
            // 时钟被往回拨时 now - FirstReadyAt 为负，自然不显示。
            return now - state.FirstReadyAt >= Delay;
        }

        internal static void Dismiss(StarPromptState state, DateTimeOffset now)
        {
            if (state == null || state.DismissedAt != default) return;
            state.DismissedAt = now;
        }

        internal static void MarkClicked(StarPromptState state, DateTimeOffset now)
        {
            if (state == null || state.ClickedAt != default) return;
            state.ClickedAt = now;
        }

        private static DateTimeOffset ReadTime(JsonElement root, string name)
        {
            if (!root.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String) return default;
            var text = value.GetString();
            return DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var when) ? when : default;
        }

        private static string WriteTime(DateTimeOffset when)
            => when == default ? "" : when.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);
    }
}
