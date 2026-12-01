using System;
using System.Text.RegularExpressions;

namespace WhaleLauncher.Views
{
    /// <summary>
    /// settingsSchema 里 string 字段的 format 字面量：只决定用哪个控件渲染。
    /// 值仍然是普通字符串，所以老版本启动器读到不认识的 format 只会退化成单行输入框，
    /// 不会装不上、也不会丢值——这也是这一批新关键字全部向后兼容的前提。
    /// </summary>
    internal enum PluginSettingFormat
    {
        Text,
        Multiline,
        Secret,
        Color,
        File,
        Directory,
        Time,
        Ranges,
        Notice,
    }

    /// <summary>
    /// format 的解析与取值归一化。纯算术、不引用 WPF，便于单元测试直接验证；
    /// 允许的 format 名单来自共享注册表 settingsSchema.formats，不在这里另抄一份。
    /// </summary>
    internal static class PluginSettingFormats
    {
        private static readonly Regex HexPattern = new("^#[0-9A-Fa-f]{6}$", RegexOptions.CultureInvariant);

        /// <summary>认不认识这个 format；不认识的由调用方按 text 处理（前向兼容）。</summary>
        internal static bool TryParse(string literal, out PluginSettingFormat format)
        {
            switch (literal)
            {
                case null:
                case "":
                case "text":
                    format = PluginSettingFormat.Text;
                    return true;
                case "multiline":
                    format = PluginSettingFormat.Multiline;
                    return true;
                case "secret":
                    format = PluginSettingFormat.Secret;
                    return true;
                case "color":
                    format = PluginSettingFormat.Color;
                    return true;
                case "file":
                    format = PluginSettingFormat.File;
                    return true;
                case "directory":
                    format = PluginSettingFormat.Directory;
                    return true;
                case "time":
                    format = PluginSettingFormat.Time;
                    return true;
                case "ranges":
                    format = PluginSettingFormat.Ranges;
                    return true;
                case "notice":
                    format = PluginSettingFormat.Notice;
                    return true;
                default:
                    format = PluginSettingFormat.Text;
                    return false;
            }
        }

        /// <summary>
        /// 颜色只认 #RRGGBB：启动器里所有颜色（主题、气泡、外观覆盖）都是这个格式，
        /// 放开 #RGB / #AARRGGBB 会让两处解析分叉，宁可在这里归一化一次。
        /// </summary>
        internal static bool TryNormalizeColor(string text, out string value)
        {
            value = "";
            var raw = (text ?? "").Trim();
            if (raw.Length == 0) return false;
            if (!raw.StartsWith('#')) raw = "#" + raw;
            if (!HexPattern.IsMatch(raw)) return false;
            value = raw.ToUpperInvariant();
            return true;
        }

        /// <summary>format 对应的输入提示，渲染和错误文案共用一份，免得两处措辞不一致。</summary>
        internal static string Hint(PluginSettingFormat format) => format switch
        {
            PluginSettingFormat.Color => "填 #RRGGBB，或点「选择…」用调色窗",
            PluginSettingFormat.File => "填本机文件路径，或点「选择…」",
            PluginSettingFormat.Directory => "填本机目录路径，或点「选择…」",
            PluginSettingFormat.Time => "24 小时制，如 23:00",
            PluginSettingFormat.Ranges => "每行一个时间段，如 09:00-12:00；留空表示全天",
            PluginSettingFormat.Secret => "以明文保存在本机插件设置文件里，不进聊天记录、不上传",
            PluginSettingFormat.Multiline => "支持多行",
            _ => null,
        };

        private static readonly Regex ClockPattern = new(@"^(\d{1,2})[:：](\d{2})$", RegexOptions.CultureInvariant);
        private static readonly Regex RangeSplitter = new(@"[~～—–－到至]", RegexOptions.CultureInvariant);
        private static readonly Regex Spaces = new(@"\s+", RegexOptions.CultureInvariant);

        /// <summary>
        /// 24 小时制时间归一化：9:00 → 09:00。放在这里而不是 TimeField 里，
        /// 是为了让「保存时归一化」和「输入框失焦归一化」共用同一段解析（TimeField 只是包了层控件）。
        /// </summary>
        internal static bool TryNormalizeClock(string text, out string value)
        {
            value = "";
            var match = ClockPattern.Match((text ?? "").Trim());
            if (!match.Success) return false;
            if (!int.TryParse(match.Groups[1].Value, out var hour) || !int.TryParse(match.Groups[2].Value, out var minute))
                return false;
            if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return false;
            value = hour.ToString("00") + ":" + minute.ToString("00");
            return true;
        }

        /// <summary>时间段列表归一化：09:00～12:00、09:00-12:00 都收，每行一个；空文本合法（=全天）。</summary>
        internal static bool TryNormalizeRanges(string text, out string value)
        {
            value = "";
            var lines = (text ?? "").Split(new[] { '\r', '\n', '，', ',', ';', '；' }, StringSplitOptions.RemoveEmptyEntries);
            var normalized = new System.Collections.Generic.List<string>();
            foreach (var line in lines)
            {
                var raw = (line ?? "").Trim();
                if (raw.Length == 0) continue;
                raw = RangeSplitter.Replace(raw, "-");
                raw = Spaces.Replace(raw, "");
                var match = Regex.Match(raw, @"^(.+?)-(.+)$");
                if (!match.Success) return false;
                if (!TryNormalizeClock(match.Groups[1].Value, out var start)) return false;
                if (!TryNormalizeEnd(match.Groups[2].Value, out var end)) return false;
                normalized.Add(start + "-" + end);
            }
            value = string.Join("\n", normalized);
            return true;
        }

        /// <summary>时间段结束点允许 24:00（当天结束）；开始点不允许。</summary>
        private static bool TryNormalizeEnd(string text, out string value)
        {
            value = "";
            var raw = (text ?? "").Trim().Replace('：', ':');
            if (raw == "24:00")
            {
                value = "24:00";
                return true;
            }
            return TryNormalizeClock(raw, out value);
        }
    }
}
