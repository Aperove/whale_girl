using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace WhaleLauncher
{
    // 官方身份来自随 EXE 审核发布的固定摘要，而不是包内作者名或市场自报字段。
    internal static class OfficialPlugins
    {
        internal const string Notice = "鲸鲸维护的官方插件，不代表梗 Wiki 平台出品。";
        private static readonly JsonElement Records = Load();

        private static JsonElement Load()
        {
            using var stream = typeof(OfficialPlugins).Assembly.GetManifestResourceStream("WhaleLauncher.OfficialPlugins.json")
                ?? throw new InvalidOperationException("缺少官方插件登记表");
            using var json = JsonDocument.Parse(stream);
            return json.RootElement.Clone();
        }

        private static JsonElement? Find(PluginInfo info) => info?.IsUnified == true
            ? Records.EnumerateArray().Where(row => row.GetProperty("id").GetString() == info.Id
                && row.GetProperty("version").GetString() == info.Version).Select(row => (JsonElement?)row).FirstOrDefault() : null;
        private static bool Same(string a, string b) => !string.IsNullOrEmpty(a)
            && string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        private static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));

        internal static bool Catalog(PluginInfo info, JsonElement manifest, string manifestHash, string packageHash)
        {
            var record = Find(info);
            return record is JsonElement row
                && Same(manifestHash, row.GetProperty("manifestSha256").GetString())
                && Same(packageHash, row.GetProperty("packageSha256").GetString())
                && JsonNode.DeepEquals(JsonNode.Parse(manifest.GetRawText()), JsonNode.Parse(row.GetProperty("manifest").GetRawText()));
        }

        internal static bool Package(PluginInfo info, byte[] archive, byte[] manifest, byte[] entry)
        {
            var record = Find(info);
            return record is JsonElement row
                && Same(Hash(archive), row.GetProperty("packageSha256").GetString())
                && Same(Hash(manifest), row.GetProperty("manifestSha256").GetString())
                && Same(Hash(entry), row.GetProperty("entrySha256").GetString());
        }
    }
}
