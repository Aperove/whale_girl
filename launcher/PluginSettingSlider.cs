using System;
using System.Globalization;

namespace WhaleLauncher.Views
{
    /// <summary>
    /// 数字字段的滑块参数：只由 settingsSchema 已登记的 type / minimum / maximum 推出来，
    /// 纯算术、不引用 WPF，方便单元测试直接验证，也避免在渲染代码里散落魔法数。
    ///
    /// 为什么要按跨度挑步长：同一个插件可能声明 0–1（概率）也可能声明 0–86400（秒）。
    /// 步长取「跨度的 1/200，向上取整到 1/2/5×10ⁿ」：概率能按 0.01 调，秒数不会被挤成两档。
    /// 拖动时只按小数位取整、不做轨道吸附 —— 吸附会让轨道上的多数整数取不到，
    /// 而精确值仍由旁边的数字框负责（那里允许输入任意合法值）。
    /// </summary>
    internal sealed class PluginSliderSpec
    {
        /// <summary>轨道上还能分辨的档位上限，决定步长粒度。</summary>
        internal const int MaxTicks = 200;

        /// <summary>number 字段的最小步长：再细的刻度既拖不准，数字也没法看。</summary>
        internal const double MinStep = 0.01;

        private const int MaxDecimals = 4;

        private PluginSliderSpec()
        {
        }

        internal double Minimum { get; private set; }

        internal double Maximum { get; private set; }

        /// <summary>方向键步长（SmallChange）与刻度间隔；拖动本身就按 Decimals 取整。</summary>
        internal double Step { get; private set; }

        internal int Decimals { get; private set; }

        internal bool IsInteger { get; private set; }

        /// <summary>
        /// type 用 schema 里的原始字面量（"integer" / "number"），
        /// 调用方不必为了判断滑块而依赖渲染层的枚举。
        /// step 是作者声明的刻度（可空）：作者写了就用它，没写就按跨度自动挑。
        /// </summary>
        internal static bool TryCreate(string type, double? minimum, double? maximum,
            out PluginSliderSpec spec, out string reason)
            => TryCreate(type, minimum, maximum, null, out spec, out reason);

        internal static bool TryCreate(string type, double? minimum, double? maximum, double? step,
            out PluginSliderSpec spec, out string reason)
        {
            spec = null;
            reason = null;
            var isInteger = type == "integer";
            if (!isInteger && type != "number")
            {
                reason = "只有 integer / number 字段能用滑块";
                return false;
            }
            if (minimum is not double lower || maximum is not double upper)
            {
                reason = "缺少 minimum 或 maximum";
                return false;
            }
            if (!double.IsFinite(lower) || !double.IsFinite(upper))
            {
                reason = "上下界必须是有限数";
                return false;
            }
            if (upper <= lower)
            {
                reason = "maximum 必须大于 minimum";
                return false;
            }

            var span = upper - lower;
            double chosen;
            if (step is double declared)
            {
                // 作者显式写了 step：照办。它只影响拖动/方向键的手感，不参与取值校验。
                if (!double.IsFinite(declared) || declared <= 0)
                {
                    reason = "step 必须是正数";
                    return false;
                }
                chosen = isInteger ? Math.Max(1, Math.Round(declared, MidpointRounding.AwayFromZero)) : declared;
            }
            else
            {
                chosen = isInteger
                    ? IntegerStep(span / MaxTicks)
                    : Math.Max(MinStep, NiceStep(span / MaxTicks));
            }
            if (!double.IsFinite(chosen) || chosen <= 0)
            {
                reason = "无法确定滑块步长";
                return false;
            }

            spec = new PluginSliderSpec
            {
                Minimum = lower,
                Maximum = upper,
                Step = chosen,
                IsInteger = isInteger,
                Decimals = isInteger ? 0 : DecimalsOf(chosen),
            };
            return true;
        }

        /// <summary>把任意输入夹回 [minimum, maximum]；NaN / ∞ 退回下界，避免滑块位置丢失。</summary>
        internal double Clamp(double value) =>
            double.IsFinite(value) ? Math.Min(Maximum, Math.Max(Minimum, value)) : Minimum;

        /// <summary>展示与落盘用的取整：整数取整，小数按 Decimals 四舍五入。</summary>
        internal double RoundValue(double value)
        {
            var clamped = Clamp(value);
            if (IsInteger) return Math.Round(clamped, MidpointRounding.AwayFromZero);
            var factor = Math.Pow(10, Decimals);
            return Math.Round(clamped * factor, MidpointRounding.AwayFromZero) / factor;
        }

        /// <summary>固定按不变文化格式化：设置 JSON 里的数字不受系统区域影响。</summary>
        internal string Format(double value) =>
            RoundValue(value).ToString("F" + Decimals.ToString(CultureInfo.InvariantCulture), CultureInfo.InvariantCulture);

        /// <summary>数字框里的手输值：允许指数写法，非数字返回 false（不替用户改成 0）。</summary>
        internal bool TryParse(string text, out double value)
        {
            value = 0;
            if (string.IsNullOrWhiteSpace(text)) return false;
            return double.TryParse(text.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out value)
                && double.IsFinite(value);
        }

        /// <summary>跨度 / 200 向上取整到 1、2、5 × 10ⁿ。</summary>
        private static double NiceStep(double raw)
        {
            if (!(raw > 0) || !double.IsFinite(raw)) return 1;
            var scale = Math.Pow(10, Math.Floor(Math.Log10(raw)));
            foreach (var mantissa in new[] { 1d, 2d, 5d })
                if (raw <= mantissa * scale * (1 + 1e-12)) return mantissa * scale;
            return 10 * scale;
        }

        /// <summary>整数字段的步长至少是 1，且只取 1、2、5 × 10ⁿ，免得方向键跨出 3、7 这种怪数。</summary>
        private static double IntegerStep(double raw)
        {
            if (!(raw > 1) || !double.IsFinite(raw)) return 1;
            var scale = Math.Pow(10, Math.Floor(Math.Log10(raw)));
            foreach (var mantissa in new[] { 1d, 2d, 5d })
                if (raw <= mantissa * scale * (1 + 1e-12)) return Math.Max(1, mantissa * scale);
            return Math.Max(1, 10 * scale);
        }

        private static int DecimalsOf(double step)
        {
            for (var digits = 0; digits <= MaxDecimals; digits++)
            {
                var scaled = step * Math.Pow(10, digits);
                if (Math.Abs(scaled - Math.Round(scaled)) < 1e-9) return digits;
            }
            return MaxDecimals;
        }
    }
}
