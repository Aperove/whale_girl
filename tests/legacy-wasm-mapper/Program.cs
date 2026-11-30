using System.Diagnostics;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using WhaleLauncher;

void Check(bool value, string name) { if (!value) throw new Exception(name); }
void Reject(Action action, string code, string name)
{
    try { action(); }
    catch (InvalidDataException error) when (error.Message == code) { return; }
    catch (InvalidDataException error) { throw new Exception($"{name}: expected {code}, got {error.Message}"); }
    throw new Exception($"{name}: expected rejection");
}
byte[] Resource(string name)
{
    using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name)
        ?? throw new Exception("missing resource " + name);
    using var output = new MemoryStream();
    stream.CopyTo(output);
    return output.ToArray();
}
byte[] LegacyPackage(string name) => Resource("LegacyPackage." + name);
(byte[] Manifest, byte[] Wasm) Parts(byte[] package)
{
    using var zip = new ZipArchive(new MemoryStream(package), ZipArchiveMode.Read);
    using var manifest = new MemoryStream();
    using var wasm = new MemoryStream();
    zip.GetEntry("plugin.json").Open().CopyTo(manifest);
    zip.GetEntry("plugin.wasm").Open().CopyTo(wasm);
    return (manifest.ToArray(), wasm.ToArray());
}
byte[] Zip(byte[] manifest, byte[] wasm, string wasmName = "plugin.wasm")
{
    using var output = new MemoryStream();
    using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
    {
        using (var entry = archive.CreateEntry("plugin.json").Open()) entry.Write(manifest);
        using (var entry = archive.CreateEntry(wasmName).Open()) entry.Write(wasm);
    }
    return output.ToArray();
}
byte[] Modify(byte[] package, Func<string, string> change)
{
    var (manifest, wasm) = Parts(package);
    return Zip(Encoding.UTF8.GetBytes(change(Encoding.UTF8.GetString(manifest))), wasm);
}
string Utf8(byte[] value) => Encoding.UTF8.GetString(value);

var root = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../../"));
var temp = Path.Combine(root, "tests", "legacy-wasm-mapper", ".tmp", Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(temp);
try
{
    var textCounter = LegacyPackage("text-counter-1.0.0.zip");
    var textMapping = PluginLegacyWasmMapper.MapArchive(textCounter);
    Check(textMapping.PackageSha256 == "ec4beaca9a16fb8d6c3c4fdfb702e3e99a483d5dc94b4f66b3e58cf7cb963e55",
        "文本工具箱真实旧 ZIP 哈希");
    Check(textMapping.Level == 1 && Utf8(textMapping.ManifestBytes).Contains(
        "\"provides\":{\"tool.run@1\":{\"mode\":\"tool\",\"scope\":\"manual\"}}", StringComparison.Ordinal),
        "Api1 映射为受限整数工具");
    Check(PluginLegacyWasmMapper.VerifyBound(textMapping, textCounter), "真实 Api1 ZIP 绑定复核");
    var textAgain = PluginLegacyWasmMapper.MapArchive(textCounter);
    Check(textMapping.ManifestBytes.SequenceEqual(textAgain.ManifestBytes), "合成清单必须确定");
    var futureRequirement = Modify(textCounter, text =>
        text.Replace("\"MinAppVersion\": \"4.1.0\"", "\"MinAppVersion\": \"4.9.0\"", StringComparison.Ordinal));
    var futureMapping = PluginLegacyWasmMapper.MapArchive(futureRequirement);
    Check(Utf8(futureMapping.ManifestBytes).Contains("\"minAppVersion\":\"4.9.0\"", StringComparison.Ordinal),
        "合成最低版本不能低于旧包原始要求");
    ValidateWithNode(textMapping, root, temp, "Api1 协议校验");

    var textWithKind = Modify(textCounter, text =>
        text.Replace("\"Api\": 1", "\"Api\": 1,\n  \"Kind\": \"tool\"", StringComparison.Ordinal));
    var kindMapping = PluginLegacyWasmMapper.MapArchive(textWithKind);
    Check(kindMapping.Level == 1, "Api1 Kind=tool 必须接受");

    var dailyDigest = LegacyPackage("daily-digest-1.0.0.zip");
    Check(Sha(dailyDigest) == "6430638dc624fd2b2693218c4dda5433c7cd8ced1f39270bd0db96a48e45f878",
        "日报便签真实旧 ZIP 哈希");
    Reject(() => PluginLegacyWasmMapper.MapArchive(dailyDigest),
        "legacy_host_action_unsupported", "Api2 chat.summary 必须拒绝");

    var contextNotes = LegacyPackage("context-notes-1.2.1.zip");
    var contextMapping = PluginLegacyWasmMapper.MapArchive(contextNotes);
    Check(contextMapping.PackageSha256 == "8a4f1354e4a7344e7dda1a8f28512077578385eeb1cb5beae889dd3848e323e7",
        "上下文读取真实旧 ZIP 哈希");
    var contextJson = Utf8(contextMapping.ManifestBytes);
    Check(contextJson.Contains("\"chat.prompt@1\":{\"mode\":\"enhance\",\"scope\":\"all\"}", StringComparison.Ordinal)
        && contextJson.Contains("\"chat.before_send@1\":{\"mode\":\"enhance\",\"scope\":\"all\"}", StringComparison.Ordinal)
        && contextJson.Contains("\"dataAccess\":[\"chat.history\",\"model.prompt\"]", StringComparison.Ordinal)
        && contextJson.Contains("\"compat\":\"api3\"", StringComparison.Ordinal),
        "Api3 上下文读取 provider/permission/compat");
    ValidateWithNode(contextMapping, root, temp, "Api3 上下文协议校验");

    var followup = LegacyPackage("followup-window-1.0.0.zip");
    var followMapping = PluginLegacyWasmMapper.MapArchive(followup);
    Check(followMapping.PackageSha256 == "d6b0383649f69ace2c51e1d79078bd749534453fc5ddd06172342a6eabdb9a2f",
        "接话窗口真实旧 ZIP 哈希");
    Check(Utf8(followMapping.ManifestBytes).Contains(
        "\"chat.pre_reply@1\":{\"mode\":\"gate\",\"scope\":\"all\"}", StringComparison.Ordinal),
        "Api3 pre_reply 仍为 gate");
    ValidateWithNode(followMapping, root, temp, "Api3 接话窗口协议校验");

    var tamperedZip = (byte[])textCounter.Clone();
    tamperedZip[^1] ^= 0xff;
    Check(!PluginLegacyWasmMapper.VerifyBound(textMapping, tamperedZip), "ZIP 篡改必须让绑定失效");
    var tamperedMapping = textMapping with { ManifestBytes = [.. textMapping.ManifestBytes, 0] };
    Check(!PluginLegacyWasmMapper.VerifyBound(tamperedMapping, textCounter), "合成清单篡改必须让绑定失效");

    var (textManifest, textWasm) = Parts(textCounter);
    var duplicate = DuplicateEntryZip(textManifest, textWasm);
    Reject(() => PluginLegacyWasmMapper.MapArchive(duplicate), "legacy_archive_entries_invalid", "重复条目拒绝");
    Reject(() => PluginLegacyWasmMapper.MapArchive(Zip(textManifest, textWasm, "../plugin.wasm")),
        "legacy_archive_entry_invalid", "路径穿越拒绝");
    var oversized = new byte[40 * 1024];
    Array.Fill(oversized, (byte)' ');
    Reject(() => PluginLegacyWasmMapper.MapArchive(Zip(oversized, textWasm)),
        "legacy_manifest_size_invalid", "压缩炸弹式超限清单拒绝");

    var api4 = Encoding.UTF8.GetBytes(Manifest(
        "old-node", "旧 Node", "tester", "1.0.0", "旧 Node", 4, "\"Kind\":\"tool\""));
    Reject(() => PluginLegacyWasmMapper.MapArchive(Zip(api4, textWasm)),
        "legacy_api4_node_unsupported", "Api4 Node 拒绝");
    var generate = Encoding.UTF8.GetBytes(Manifest(
        "old-generate", "旧生成", "tester", "1.0.0", "旧生成", 3,
        "\"Kind\":\"message\",\"Hooks\":[\"chat.generate\"],\"Permissions\":[]"));
    Reject(() => PluginLegacyWasmMapper.MapArchive(Zip(generate, textWasm)),
        "legacy_hook_unsupported", "chat.generate 未登记，拒绝");
    var received = Encoding.UTF8.GetBytes(Manifest(
        "old-received", "旧观察", "tester", "1.0.0", "旧观察", 3,
        "\"Kind\":\"message\",\"Hooks\":[\"chat.received\"],\"Permissions\":[]"));
    Reject(() => PluginLegacyWasmMapper.MapArchive(Zip(received, textWasm)),
        "legacy_hook_not_equivalent", "chat.received 的 state 语义不等价，拒绝");
    var unknownPermission = Modify(contextNotes, text =>
        text.Replace("\"model.prompt\"", "\"system.full\"", StringComparison.Ordinal));
    Reject(() => PluginLegacyWasmMapper.MapArchive(unknownPermission),
        "legacy_permission_unsupported", "未知权限拒绝");
    var unknownField = Modify(textCounter, text =>
        text.Replace("\"Api\": 1", "\"Api\": 1,\n  \"Unknown\": true", StringComparison.Ordinal));
    Reject(() => PluginLegacyWasmMapper.MapArchive(unknownField),
        "legacy_manifest_unknown_field", "未知字段拒绝");
    var duplicateField = Modify(textCounter, text =>
        text.Replace("\"Api\": 1", "\"Api\": 1,\n  \"Api\": 1", StringComparison.Ordinal));
    Reject(() => PluginLegacyWasmMapper.MapArchive(duplicateField),
        "legacy_manifest_duplicate_field", "重复字段拒绝");
    var persona = Modify(textCounter, text =>
        text.Replace("\"Api\": 1", "\"Api\": 1,\n  \"Kind\": \"persona\"", StringComparison.Ordinal));
    Reject(() => PluginLegacyWasmMapper.MapArchive(persona),
        "legacy_api1_kind_invalid", "Api1 persona Wasm 拒绝");

    Console.WriteLine("旧 Wasm 真实包清单映射回归通过");
}
finally
{
    try { Directory.Delete(temp, recursive: true); } catch { }
}

static byte[] DuplicateEntryZip(byte[] manifest, byte[] wasm)
{
    using var output = new MemoryStream();
    using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
    {
        using (var entry = archive.CreateEntry("plugin.json").Open()) entry.Write(manifest);
        using (var entry = archive.CreateEntry("plugin.json").Open()) entry.Write(manifest);
        using (var entry = archive.CreateEntry("plugin.wasm").Open()) entry.Write(wasm);
    }
    return output.ToArray();
}
static string Manifest(string id, string name, string author, string version, string description, int api, string extra)
{
    var fields = new List<string>
    {
        $"\"Id\":\"{id}\"", $"\"Name\":\"{name}\"", $"\"Author\":\"{author}\"", $"\"Version\":\"{version}\"",
        "\"MinAppVersion\":\"4.1.0\"", $"\"Description\":\"{description}\"", $"\"Api\":{api}", extra,
    };
    return "{" + string.Join(",", fields) + "}";
}
static string Sha(byte[] bytes) =>
    Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes)).ToLowerInvariant();
static void ValidateWithNode(LegacyWasmMapping mapping, string root, string temp, string name)
{
    var manifestFile = Path.Combine(temp, Guid.NewGuid().ToString("N") + ".json");
    var wasmFile = Path.Combine(temp, Guid.NewGuid().ToString("N") + ".wasm");
    File.WriteAllBytes(manifestFile, mapping.ManifestBytes);
    File.WriteAllBytes(wasmFile, mapping.WasmBytes);
    var protocol = Path.Combine(root, "src", "services", "pluginProtocol.js");
    const string script = """
        const fs = require('fs');
        const { validateManifest } = require(process.argv[3]);
        validateManifest(fs.readFileSync(process.argv[1]), {
          appVersion: '4.3.0',
          entryBytes: fs.readFileSync(process.argv[2])
        });
        """;
    var start = new ProcessStartInfo("node")
    {
        UseShellExecute = false,
        CreateNoWindow = true,
        WorkingDirectory = root,
    };
    start.ArgumentList.Add("-e");
    start.ArgumentList.Add(script);
    start.ArgumentList.Add(manifestFile);
    start.ArgumentList.Add(wasmFile);
    start.ArgumentList.Add(protocol);
    using var process = Process.Start(start) ?? throw new Exception("failed to start node");
    process.WaitForExit();
    if (process.ExitCode != 0) throw new Exception(name + " failed");
}
