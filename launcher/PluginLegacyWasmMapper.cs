using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace WhaleLauncher
{
    /// <summary>
    /// 旧 Api 1/2/3 Wasm 包的内存清单映射。原 ZIP 不改写；只有能证明与当前
    /// whale-plugin/1 语义等价的包才会生成确定的 v5 清单。
    /// </summary>
    internal sealed record LegacyWasmMapping(
        int Level,
        byte[] ManifestBytes,
        byte[] WasmBytes,
        string PackageSha256,
        string LegacyManifestSha256,
        string ManifestSha256,
        string WasmSha256);

    internal static class PluginLegacyWasmMapper
    {
        internal const string SyntheticMinAppVersion = "4.3.0";
        private static readonly UTF8Encoding StrictUtf8 = new(false, true);
        private static readonly byte[] WasmHeader = [0, 97, 115, 109, 1, 0, 0, 0];
        private static readonly HashSet<string> LegacyFields = new(StringComparer.Ordinal)
        {
            "Id", "Name", "Author", "Version", "MinAppVersion", "Description",
            "ResultLabel", "Api", "Kind", "Hooks", "Permissions", "HostAction",
            "appEpoch", "AppEpoch",
        };
        private static readonly HashSet<string> EquivalentProviders = new(StringComparer.Ordinal)
        {
            "chat.pre_reply@1", "chat.prompt@1", "chat.reply@1", "chat.before_send@1",
        };
        private static readonly Lazy<IReadOnlyDictionary<string, string>> CompatHooks = new(LoadCompatHooks);

        /// <summary>
        /// 只接受完整 ZIP 字节。映射器自行校验条目名、重复项、路径、大小和提取字节，
        /// 避免调用方把任意 manifest/wasm 拼到另一个 archive 上。
        /// </summary>
        internal static LegacyWasmMapping MapArchive(byte[] archive)
        {
            if (archive == null || archive.Length == 0 || archive.Length > 16 * 1024 * 1024)
                throw Invalid("legacy_archive_size_invalid");
            try
            {
                using var zip = new ZipArchive(new MemoryStream(archive, writable: false), ZipArchiveMode.Read);
                if (zip.Entries.Count != 2) throw Invalid("legacy_archive_entries_invalid");
                var names = new HashSet<string>(StringComparer.Ordinal);
                foreach (var entry in zip.Entries)
                {
                    if (!names.Add(entry.FullName)
                        || entry.FullName is not ("plugin.json" or "plugin.wasm")
                        || entry.FullName.Contains('/') || entry.FullName.Contains('\\')
                        || ((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000)
                        throw Invalid("legacy_archive_entry_invalid");
                }
                var manifest = ReadEntry(zip.GetEntry("plugin.json"), 32 * 1024, "legacy_manifest_size_invalid");
                var wasm = ReadEntry(zip.GetEntry("plugin.wasm"), 512 * 1024, "legacy_wasm_size_invalid");
                if (!wasm.AsSpan().StartsWith(WasmHeader)) throw Invalid("legacy_wasm_invalid");
                return MapComponents(archive, manifest, wasm);
            }
            catch (InvalidDataException) { throw; }
            catch (Exception error) when (error is IOException or JsonException or DecoderFallbackException)
            {
                throw Invalid("legacy_archive_invalid");
            }
        }

        /// <summary>
        /// 安装前/启用前复核：只接受完整 ZIP，重新安全解析并逐字节比对映射结果。
        /// 这证明 archive 与确定性清单、入口字节绑定；它不证明市场签名或来源真实性。
        /// </summary>
        internal static bool VerifyBound(LegacyWasmMapping mapping, byte[] archive)
        {
            if (mapping == null) return false;
            try
            {
                var fresh = MapArchive(archive);
                return mapping.Level == fresh.Level
                    && CryptographicOperations.FixedTimeEquals(mapping.ManifestBytes, fresh.ManifestBytes)
                    && CryptographicOperations.FixedTimeEquals(mapping.WasmBytes, fresh.WasmBytes)
                    && mapping.PackageSha256 == fresh.PackageSha256
                    && mapping.LegacyManifestSha256 == fresh.LegacyManifestSha256
                    && mapping.ManifestSha256 == fresh.ManifestSha256
                    && mapping.WasmSha256 == fresh.WasmSha256;
            }
            catch (InvalidDataException) { return false; }
        }

        private static LegacyWasmMapping MapComponents(byte[] archive, byte[] legacyManifest, byte[] wasm)
        {
            EnsureNoDuplicateProperties(legacyManifest);
            string manifestText;
            try { manifestText = StrictUtf8.GetString(legacyManifest); }
            catch (DecoderFallbackException) { throw Invalid("legacy_manifest_utf8_invalid"); }

            JsonDocument document;
            try
            {
                document = JsonDocument.Parse(manifestText, new JsonDocumentOptions
                {
                    AllowTrailingCommas = false,
                    CommentHandling = JsonCommentHandling.Disallow,
                    MaxDepth = 8,
                });
            }
            catch (JsonException) { throw Invalid("legacy_manifest_json_invalid"); }
            using var owned = document;
            var root = owned.RootElement;
            if (root.ValueKind != JsonValueKind.Object) throw Invalid("legacy_manifest_object_required");

            foreach (var field in root.EnumerateObject())
                if (!LegacyFields.Contains(field.Name)) throw Invalid("legacy_manifest_unknown_field");

            var api = RequiredInt(root, "Api");
            if (api is < 1 or > 4) throw Invalid("legacy_api_invalid");
            if (api == 4) throw Invalid("legacy_api4_node_unsupported");
            if (api == 2 && root.TryGetProperty("HostAction", out _))
                throw Invalid("legacy_host_action_unsupported");
            if (api != 2 && root.TryGetProperty("HostAction", out _))
                throw Invalid("legacy_api_fields_invalid");

            var id = RequiredText(root, "Id", 48);
            if (!IsValidId(id)) throw Invalid("legacy_manifest_id_invalid");
            var name = RequiredText(root, "Name", 80);
            var author = RequiredText(root, "Author", 80);
            var version = RequiredText(root, "Version", 32);
            if (!IsVersion(version)) throw Invalid("legacy_manifest_version_invalid");
            var description = RequiredText(root, "Description", 600, allowEmpty: true);
            var legacyMinAppVersion = RequiredText(root, "MinAppVersion", 32);
            if (!IsVersion(legacyMinAppVersion)) throw Invalid("legacy_manifest_version_invalid");
            var syntheticMinAppVersion = MaxVersion(legacyMinAppVersion, SyntheticMinAppVersion);
            if (root.TryGetProperty("ResultLabel", out _))
                _ = RequiredText(root, "ResultLabel", 80, allowEmpty: true);

            var level = api switch
            {
                1 => 1,
                2 => 2,
                3 => 3,
                _ => throw Invalid("legacy_api_invalid"),
            };
            if (api == 1 && root.TryGetProperty("Kind", out var kind)
                && (kind.ValueKind != JsonValueKind.String || kind.GetString() != "tool"))
                throw Invalid("legacy_api1_kind_invalid");
            if (api == 2 && RequiredText(root, "Kind", 16) != "tool") throw Invalid("legacy_api2_kind_invalid");
            if (api == 3 && RequiredText(root, "Kind", 16) != "message") throw Invalid("legacy_api3_kind_invalid");

            var provides = new List<(string Provider, string Mode)>();
            var dataAccess = new List<string>();
            if (api == 3)
            {
                foreach (var hook in RequiredStringArray(root, "Hooks", allowEmpty: false))
                {
                    if (!CompatHooks.Value.TryGetValue(hook, out var provider))
                        throw Invalid("legacy_hook_unsupported");
                    if (!EquivalentProviders.Contains(provider))
                        throw Invalid("legacy_hook_not_equivalent");
                    var mode = provider == "chat.pre_reply@1" ? "gate" : "enhance";
                    if (provides.Contains((provider, mode))) throw Invalid("legacy_hook_duplicate");
                    provides.Add((provider, mode));
                }
                if (root.TryGetProperty("Permissions", out _))
                {
                    foreach (var permission in RequiredStringArray(root, "Permissions", allowEmpty: true))
                    {
                        if (permission is not ("chat.history" or "model.prompt")
                            || dataAccess.Contains(permission))
                            throw Invalid("legacy_permission_unsupported");
                        dataAccess.Add(permission);
                    }
                }
            }
            else
            {
                provides.Add(("tool.run@1", "tool"));
                if (root.TryGetProperty("Hooks", out _) || root.TryGetProperty("Permissions", out _))
                    throw Invalid("legacy_api_fields_invalid");
            }

            int? appEpoch = null;
            var epoch = OptionalIntAlias(root, "appEpoch", "AppEpoch");
            if (epoch.HasValue)
            {
                if (epoch.Value is not (1 or 2)) throw Invalid("legacy_app_epoch_invalid");
                appEpoch = epoch.Value;
            }

            var manifestBytes = BuildManifest(id, name, author, version, description, syntheticMinAppVersion,
                level, appEpoch, provides, dataAccess);
            return new LegacyWasmMapping(
                level,
                manifestBytes,
                (byte[])wasm.Clone(),
                Sha256(archive),
                Sha256(legacyManifest),
                Sha256(manifestBytes),
                Sha256(wasm));
        }

        private static IReadOnlyDictionary<string, string> LoadCompatHooks()
        {
            using var stream = typeof(PluginLegacyWasmMapper).Assembly
                .GetManifestResourceStream("WhaleLauncher.PluginProtocolRegistry.json")
                ?? throw new InvalidOperationException("缺少插件协议注册表");
            using var json = JsonDocument.Parse(stream);
            if (!json.RootElement.TryGetProperty("manifest", out var manifest)
                || !manifest.TryGetProperty("compat", out var compat)
                || !compat.TryGetProperty("hooks", out var hooks) || hooks.ValueKind != JsonValueKind.Object)
                throw new InvalidOperationException("插件协议缺少 compat.hooks");
            var result = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var item in hooks.EnumerateObject())
            {
                if (item.Value.ValueKind != JsonValueKind.String
                    || !result.TryAdd(item.Value.GetString() ?? string.Empty, item.Name))
                    throw new InvalidOperationException("插件协议 compat.hooks 无效");
            }
            return result;
        }

        private static byte[] ReadEntry(ZipArchiveEntry entry, int limit, string sizeCode)
        {
            if (entry == null || entry.Length > limit) throw Invalid(sizeCode);
            using var input = entry.Open();
            using var output = new MemoryStream();
            var buffer = new byte[8192];
            int count;
            while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
            {
                if (output.Length + count > limit) throw Invalid(sizeCode);
                output.Write(buffer, 0, count);
            }
            return output.ToArray();
        }

        private static byte[] BuildManifest(
            string id, string name, string author, string version, string description, string minAppVersion, int level,
            int? appEpoch, List<(string Provider, string Mode)> provides, List<string> dataAccess)
        {
            using var output = new MemoryStream();
            using (var writer = new Utf8JsonWriter(output, new JsonWriterOptions { Indented = false }))
            {
                writer.WriteStartObject();
                writer.WriteString("format", "whale-plugin/1");
                writer.WriteNumber("level", level);
                writer.WriteString("id", id);
                writer.WriteString("name", name);
                writer.WriteString("author", author);
                writer.WriteString("version", version);
                writer.WriteString("minAppVersion", minAppVersion);
                if (appEpoch.HasValue) writer.WriteNumber("appEpoch", appEpoch.Value);
                writer.WriteString("description", description);
                writer.WriteString("entry", "plugin.wasm");
                writer.WriteString("runtime", "wasm-restricted");
                writer.WriteStartObject("provides");
                foreach (var (provider, mode) in provides)
                {
                    writer.WriteStartObject(provider);
                    writer.WriteString("mode", mode);
                    writer.WriteString("scope", level == 3 && mode != "tool" ? "all" : "manual");
                    writer.WriteEndObject();
                }
                writer.WriteEndObject();
                writer.WriteStartArray("calls");
                writer.WriteEndArray();
                if (level == 3)
                {
                    writer.WriteStartArray("dataAccess");
                    foreach (var item in dataAccess) writer.WriteStringValue(item);
                    writer.WriteEndArray();
                    writer.WriteString("compat", "api3");
                }
                writer.WriteEndObject();
            }
            return output.ToArray();
        }

        private static void EnsureNoDuplicateProperties(ReadOnlySpan<byte> bytes)
        {
            var reader = new Utf8JsonReader(bytes, new JsonReaderOptions
            {
                AllowTrailingCommas = false,
                CommentHandling = JsonCommentHandling.Disallow,
                MaxDepth = 8,
            });
            var objects = new Stack<HashSet<string>>();
            while (reader.Read())
            {
                if (reader.TokenType == JsonTokenType.StartObject)
                    objects.Push(new HashSet<string>(StringComparer.Ordinal));
                else if (reader.TokenType == JsonTokenType.EndObject)
                    objects.Pop();
                else if (reader.TokenType == JsonTokenType.PropertyName
                    && (objects.Count == 0 || !objects.Peek().Add(reader.GetString() ?? string.Empty)))
                    throw Invalid("legacy_manifest_duplicate_field");
            }
        }

        private static JsonElement Required(JsonElement root, string name) =>
            root.TryGetProperty(name, out var value) ? value : throw Invalid("legacy_manifest_missing_field");

        private static bool Has(JsonElement root, string name) => root.TryGetProperty(name, out _);

        private static string RequiredText(JsonElement root, string name, int max, bool allowEmpty = false)
        {
            var value = Required(root, name);
            if (value.ValueKind != JsonValueKind.String) throw Invalid("legacy_manifest_field_type_invalid");
            var text = value.GetString() ?? string.Empty;
            if ((!allowEmpty && string.IsNullOrWhiteSpace(text)) || text.Length > max || HasForbiddenText(text))
                throw Invalid("legacy_manifest_field_invalid");
            return text;
        }

        private static int RequiredInt(JsonElement root, string name)
        {
            var value = Required(root, name);
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var number))
                throw Invalid("legacy_manifest_field_type_invalid");
            return number;
        }

        private static int? OptionalIntAlias(JsonElement root, string first, string second)
        {
            var hasFirst = root.TryGetProperty(first, out var firstValue);
            var hasSecond = root.TryGetProperty(second, out var secondValue);
            if (hasFirst && hasSecond) throw Invalid("legacy_manifest_duplicate_field");
            var value = hasFirst ? firstValue : hasSecond ? secondValue : default;
            if (!hasFirst && !hasSecond) return null;
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var number))
                throw Invalid("legacy_manifest_field_type_invalid");
            return number;
        }

        private static string[] RequiredStringArray(JsonElement root, string name, bool allowEmpty)
        {
            var value = Required(root, name);
            if (value.ValueKind != JsonValueKind.Array || (!allowEmpty && value.GetArrayLength() == 0))
                throw Invalid("legacy_manifest_field_type_invalid");
            var result = new List<string>();
            foreach (var item in value.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.String) throw Invalid("legacy_manifest_field_type_invalid");
                var text = item.GetString() ?? string.Empty;
                if (text.Length == 0 || text.Length > 64) throw Invalid("legacy_manifest_field_invalid");
                result.Add(text);
            }
            return result.ToArray();
        }

        private static bool IsValidId(string value)
        {
            if (string.IsNullOrEmpty(value) || value.Length > 48 || value[0] < 'a' || value[0] > 'z') return false;
            foreach (var ch in value)
                if (!(ch is >= 'a' and <= 'z' or >= '0' and <= '9' or '-')) return false;
            return value is not ("con" or "prn" or "aux" or "nul" or "com1" or "com2" or "com3"
                or "com4" or "com5" or "com6" or "com7" or "com8" or "com9"
                or "lpt1" or "lpt2" or "lpt3" or "lpt4" or "lpt5" or "lpt6" or "lpt7" or "lpt8" or "lpt9");
        }

        private static bool IsVersion(string value)
        {
            var parts = value.Split('.');
            if (parts.Length is < 3 or > 4) return false;
            foreach (var part in parts)
            {
                if (part.Length == 0) return false;
                foreach (var ch in part) if (ch is < '0' or > '9') return false;
            }
            return true;
        }

        private static string MaxVersion(string left, string right) =>
            Version.Parse(left) >= Version.Parse(right) ? left : right;

        private static bool HasForbiddenText(string value)
        {
            foreach (var rune in value.EnumerateRunes())
            {
                if (rune.Value < 0x20 || rune.Value is >= 0x7f and <= 0x9f
                    || rune.Value is >= 0x202a and <= 0x202e
                    || rune.Value is >= 0x2066 and <= 0x2069) return true;
            }
            return false;
        }

        private static string Sha256(byte[] bytes) =>
            Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

        private static InvalidDataException Invalid(string code) => new(code);
    }
}
