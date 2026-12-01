using System.Diagnostics;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using WhaleLauncher;
using WhaleLauncher.Views;

void Check(bool value, string name) { if (!value) throw new Exception(name); }
void Reject(Action action, string name)
{
    try { action(); }
    catch (InvalidDataException) { return; }
    throw new Exception("预期拒绝：" + name);
}
// 同一个拒绝要有具体理由：否则别的规则先拒了，compat 用例照样变绿。
void RejectBecause(Action action, string reason, string name)
{
    try { action(); }
    catch (InvalidDataException error) when (error.Message.Contains(reason, StringComparison.Ordinal)) { return; }
    catch (InvalidDataException error) { throw new Exception($"{name}：拒绝理由不符（{error.Message}）"); }
    throw new Exception("预期拒绝：" + name);
}
byte[] Pack(byte[] manifest, string filename, byte[] payload)
{
    using var output = new MemoryStream();
    using (var zip = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
    {
        using (var file = zip.CreateEntry("plugin.json").Open()) file.Write(manifest);
        using var entry = zip.CreateEntry(filename).Open();
        entry.Write(payload);
    }
    return output.ToArray();
}
string Sha(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
byte[] Resource(string name)
{
    using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name)
        ?? throw new Exception("缺少测试资源：" + name);
    using var output = new MemoryStream();
    stream.CopyTo(output);
    return output.ToArray();
}

var temp = Path.Combine(Environment.GetEnvironmentVariable("WHALE_TEST_TMP") ?? Path.GetTempPath(), "whale-market-checks-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(temp);
try
{
    const string id = "unified-tool";
    const string baseline = """
        {"format":"whale-plugin/1","level":4,"id":"unified-tool","name":"工具","author":"测试","version":"1.0.0",
         "minAppVersion":"4.1.5","description":"测试","runtime":"node-full","entry":"plugin.js",
         "provides":{"tool.run@1":{"mode":"tool","scope":"manual"}},"calls":["status.read@1","message.submit@1"],
         "settingsSchema":{"type":"object","properties":{"flag":{"type":"boolean"}},"additionalProperties":false}}
        """;
    var script = Encoding.UTF8.GetBytes("exports.providers = {'tool.run@1': input => input};");
    var manifest = Encoding.UTF8.GetBytes(baseline);
    var archive = Pack(manifest, "plugin.js", script);
    var zipPath = Path.Combine(temp, "sample.zip");
    File.WriteAllBytes(zipPath, archive);
    var validated = PluginMarket.ValidateLocal(zipPath, "4.1.5");
    Check(validated.Info.Id == id && validated.Info.Provides.ContainsKey("tool.run@1"), "统一协议只读校验");
    Check(!Directory.Exists(Path.Combine(temp, "data")), "只读校验不修改数据目录");
    Reject(() => PluginMarket.ValidateLocal(zipPath, "4.1.4"), "版本下限");
    Reject(() => PluginMarket.ValidateLocal(zipPath, "4.1.5", 2), "默认只声明旧代");
    var dual = Encoding.UTF8.GetBytes(baseline.Replace("\"description\"", "\"appCompatibility\":[{\"appEpoch\":1,\"minAppVersion\":\"4.1.5\"},{\"appEpoch\":2,\"minAppVersion\":\"1.0.0\",\"maxAppVersion\":\"1.0.9\"}],\"description\""));
    var dualInfo = PluginMarket.ReadPackage(Pack(dual, "plugin.js", script)).Info;
    Check(PluginMarket.Compatible(dualInfo, "1.0.0", 2) && !PluginMarket.Compatible(dualInfo, "1.1.0", 2), "新插件明示双代兼容性");

    foreach (var (oldValue, newValue) in new[] {
        ("whale-plugin/1", "whale-plugin/2"), ("node-full", "node-sandbox"), ("tool.run@1", "tool.run@999"),
        ("\"mode\":\"tool\"", "\"mode\":\"replace\""), ("\"scope\":\"manual\"", "\"scope\":\"all\""),
        ("\"scope\":\"manual\"", "\"scope\":\"manual\",\"intervalSeconds\":60"),
        ("status.read@1", "legacy.api"), ("\"status.read@1\"", "\"status.read@1\",\"status.read@1\""),
        ("additionalProperties", "patternProperties"), ("\"entry\":\"plugin.js\"", "\"entry\":\"plugin.js\",\"Api\":4") })
    {
        var bad = Encoding.UTF8.GetBytes(baseline.Replace(oldValue, newValue, StringComparison.Ordinal));
        Reject(() => PluginMarket.ReadPackage(Pack(bad, "plugin.js", script)), newValue);
    }
    // settingsSchema 的 title/description 只影响展示；长度与控制字符策略来自共享注册表。
    byte[] Annotated(string annotations) => Encoding.UTF8.GetBytes(
        baseline.Replace("\"settingsSchema\":{", "\"settingsSchema\":{" + annotations + ",", StringComparison.Ordinal));
    Check(PluginMarket.ReadPackage(Pack(Annotated("\"title\":\"设置\",\"description\":\"宿主说明\""), "plugin.js", script)).Info.Id == id,
        "接受 settingsSchema 标题与说明注解");
    var fieldAnnotated = Encoding.UTF8.GetBytes(baseline.Replace(
        "\"properties\":{\"flag\":{\"type\":\"boolean\"}}",
        "\"properties\":{\"flag\":{\"type\":\"boolean\",\"title\":\"开关\",\"description\":\"子项说明\"}}", StringComparison.Ordinal));
    Check(PluginMarket.ReadPackage(Pack(fieldAnnotated, "plugin.js", script)).Info.Id == id,
        "接受字段级标题与说明注解");
    foreach (var (annotations, name) in new[] {
        ("\"title\":\"\"", "拒绝空 title"),
        ("\"title\":\"" + new string('t', 41) + "\"", "拒绝超长 title"),
        ("\"description\":\"" + new string('d', 201) + "\"", "拒绝超长 description"),
        ("\"title\":\"a\\u0001b\"", "拒绝 title 控制字符"),
        ("\"description\":5", "拒绝非字符串 description") })
    {
        Reject(() => PluginMarket.ReadPackage(Pack(Annotated(annotations), "plugin.js", script)), name);
    }

    byte[] ScheduledManifest(string descriptor) => Encoding.UTF8.GetBytes(baseline.Replace(        "\"tool.run@1\":{\"mode\":\"tool\",\"scope\":\"manual\"}", "\"task.tick@1\":" + descriptor, StringComparison.Ordinal));
    var scheduledEntry = Encoding.UTF8.GetBytes("exports.providers = {'task.tick@1': () => null};");
    var scheduled = PluginMarket.ReadPackage(Pack(ScheduledManifest("""{"mode":"schedule","scope":"all","intervalSeconds":30}"""), "plugin.js", scheduledEntry));
    Check(scheduled.Info.Provides["task.tick@1"].IntervalSeconds == 30, "读取合法的定时周期");
    Reject(() => PluginMarket.ReadPackage(Pack(ScheduledManifest("""{"mode":"schedule","scope":"all"}"""), "plugin.js", scheduledEntry)), "定时周期必填");
    Reject(() => PluginMarket.ReadPackage(Pack(ScheduledManifest("""{"mode":"schedule","scope":"all","intervalSeconds":86401}"""), "plugin.js", scheduledEntry)), "拒绝越界周期");
    Reject(() => PluginMarket.ReadPackage(Pack(manifest, "../plugin.js", script)), "禁止 ZIP 路径穿越");
    Reject(() => PluginMarket.ReadPackage(Pack(manifest, "plugin.js", [0xff, 0xfe])), "入口必须是 UTF-8");
    Check(PluginMarket.DocumentUrl("context-notes", tutorial: false) ==
        "https://raw.githubusercontent.com/Banan1cee/whale-girl-plugins/main/plugins/context-notes/README.md", "市场README地址");
    Check(PluginMarket.DocumentUrl("context-notes", tutorial: true).EndsWith("/context-notes/GUIDE.md"), "市场教程地址");
    Reject(() => PluginMarket.DocumentUrl("../context-notes", tutorial: false), "文档地址拒绝无效插件ID");


    var market = new PluginMarket(temp);
    Check(!market.InstallLocal(zipPath, (_, _) => false) && !Directory.Exists(Path.Combine(temp, "data")), "取消安装不写数据");
    Check(market.InstallLocal(zipPath), "安装有效插件");
    var data = Path.Combine(temp, "data");
    var plugins = Path.Combine(data, "plugins");
    var installed = Path.Combine(plugins, id);
    var grantPath = Path.Combine(installed, "grant.json");
    var entryPath = Path.Combine(installed, "plugin.js");
    Check(market.Installed().Single().Id == id && !File.Exists(grantPath) && !market.Enabled(id), "安装未授权");
    Reject(() => market.SetEnabled(id, true), "启用必须明确确认完整权限");
    Reject(() => market.SetMessageSettings(id, "{\"flag\":\"true\"}"), "设置须符合作者 schema");
    market.SetMessageSettings(id, "{\"flag\":true}");
    Check(!File.Exists(grantPath), "停用时保存设置不授权");
    market.SetEnabled(id, true, fullAccessApproved: true);
    Check(market.Enabled(id), "授权后已启用");
    var first = JsonNode.Parse(File.ReadAllText(grantPath));
    Check(first["level"].GetValue<int>() == 4 && first["enabled"].GetValue<bool>() && first["fullAccess"].GetValue<bool>()
        && first["nodeFullConfirmed"].GetValue<bool>() && !first["chatConfirmed"].GetValue<bool>(), "4 级授权字段");
    Check(first["packageHash"].GetValue<string>() == Sha(archive) && first["manifestHash"].GetValue<string>() == Sha(manifest)
        && first["entryHash"].GetValue<string>() == Sha(script), "绑定原 ZIP 和拆包原始字节");
    Check(first["approvedProviders"][0].GetValue<string>() == "tool.run@1" && first["approvedCalls"].AsArray().Count == 1
        && first["approvedCalls"][0].GetValue<string>() == "status.read@1", "绑定能力但不授权禁用调用");
    market.SetMessageSettings(id, "{\"flag\":false}");
    var next = JsonNode.Parse(File.ReadAllText(grantPath));
    Check(first["epoch"].GetValue<string>() == next["epoch"].GetValue<string>()
        && first["packageHash"].GetValue<string>() == next["packageHash"].GetValue<string>()
        && first["manifestHash"].GetValue<string>() == next["manifestHash"].GetValue<string>()
        && first["entryHash"].GetValue<string>() == next["entryHash"].GetValue<string>()
        && first["approvedProviders"].ToJsonString() == next["approvedProviders"].ToJsonString()
        && first["approvedCalls"].ToJsonString() == next["approvedCalls"].ToJsonString()
        && first["approvedDataAccess"].ToJsonString() == next["approvedDataAccess"].ToJsonString()
        && !next["settings"]["flag"].GetValue<bool>(),
        "修改设置只换设置快照，保留原授权集合、代次和包摘要");
    if (args.Length > 0)
    {
        var runtime = Path.GetFullPath(Path.Combine("src", "services", "unifiedPluginRuntime.js"));
        var start = new ProcessStartInfo(args[0]) { UseShellExecute = false, CreateNoWindow = true };
        start.ArgumentList.Add("-e");
        start.ArgumentList.Add("const { UnifiedPluginRuntime } = require(process.argv[1]); const plugin = new UnifiedPluginRuntime({dataDir:process.argv[2]}).read('unified-tool'); if (!plugin || !plugin.provides['tool.run@1'] || plugin.settings.flag !== false) process.exit(1);");
        start.ArgumentList.Add(runtime);
        start.ArgumentList.Add(data);
        using var node = Process.Start(start);
        await node.WaitForExitAsync();
        Check(node.ExitCode == 0, "真实 Node runtime 接受 C# 安装与授权");
    }
    File.WriteAllText(entryPath, "exports.providers = {};");
    Check(!market.Enabled(id), "拆包文件被改动时不再认可授权");
    Reject(() => market.SetEnabled(id, true, fullAccessApproved: true), "不能直接为已篡改的文件授权");
    var newer = Encoding.UTF8.GetBytes(baseline.Replace("1.0.0", "1.1.0"));
    File.WriteAllBytes(zipPath, Pack(newer, "plugin.js", script));
    Check(market.InstallLocal(zipPath) && !File.Exists(grantPath) && !market.Enabled(id), "更新时撤回授权");
    Check(market.MessageSettings(id).Contains("false"), "同作者更新保留设置");
    market.Uninstall(id);
    Check(market.Installed().Length == 0 && !File.Exists(grantPath) && !File.Exists(entryPath), "卸载移除可执行文件与授权");

    bool? NodeReads(string node, string dataDirectory, string pluginId = "unified-tool")
    {
        if (string.IsNullOrWhiteSpace(node)) return null;
        var runtime = Path.GetFullPath(Path.Combine("src", "services", "unifiedPluginRuntime.js"));
        var start = new ProcessStartInfo(node) { UseShellExecute = false, CreateNoWindow = true };
        start.ArgumentList.Add("-e");
        start.ArgumentList.Add("const { UnifiedPluginRuntime } = require(process.argv[1]); const plugin = new UnifiedPluginRuntime({dataDir:process.argv[2]}).read(process.argv[3]); process.exit(plugin ? 0 : 1);");
        start.ArgumentList.Add(runtime);
        start.ArgumentList.Add(dataDirectory);
        start.ArgumentList.Add(pluginId);
        using var nodeProcess = Process.Start(start);
        nodeProcess.WaitForExit();
        return nodeProcess.ExitCode == 0;
    }

    var legacyFixtures = new[]
    {
        ("text-counter", "text-counter-1.0.0.zip", 1),
        ("context-notes", "context-notes-1.2.1.zip", 3),
        ("followup-window", "followup-window-1.0.0.zip", 3),
    };
    var legacyPackages = new Dictionary<string, PluginPackage>(StringComparer.Ordinal);
    foreach (var (legacyId, filename, level) in legacyFixtures)
    {
        var legacyArchive = Resource("LegacyPackage." + filename);
        var mapping = PluginLegacyWasmMapper.MapArchive(legacyArchive);
        var mappedPackage = PluginMarket.ReadPackage(legacyArchive);
        Check(mappedPackage.Info.Id == legacyId && mappedPackage.Info.Level == level && mappedPackage.Info.IsUnified,
            "旧包映射为统一协议：" + legacyId);
        Check(mapping.PackageSha256 == Sha(legacyArchive)
            && mapping.ManifestSha256 == Sha(mappedPackage.RawManifest)
            && mapping.WasmSha256 == Sha(mappedPackage.Module)
            && mappedPackage.RawManifest.SequenceEqual(mapping.ManifestBytes)
            && mappedPackage.Module.SequenceEqual(mapping.WasmBytes),
            "旧包 ZIP、合成清单与原 Wasm 摘要绑定：" + legacyId);
        legacyPackages[legacyId] = mappedPackage;
    }
    var legacyCatalog1 = PluginCatalog.ParseLegacyCatalog(Resource("LegacyCatalog.index.json"), 1);
    var legacyCatalog2 = PluginCatalog.ParseLegacyCatalog(Resource("LegacyCatalog.index-v2.json"), 2);
    var legacyCatalog3 = PluginCatalog.ParseLegacyCatalog(Resource("LegacyCatalog.index-v3.json"), 3);
    Check(legacyCatalog1.Length == 1 && PluginMarket.SameListing(legacyCatalog1[0], legacyPackages["text-counter"].Info),
        "真实 Api1 目录条目通过 SameListing");
    Check(legacyCatalog2.Length == 0, "Api2 daily-digest HostAction 不进入可运行目录");
    Check(legacyCatalog3.Length == 2
        && legacyCatalog3.All(item => PluginMarket.SameListing(item, legacyPackages[item.Id].Info)),
        "真实 Api3 目录条目逐一通过 SameListing");
    Check(legacyCatalog1.Concat(legacyCatalog3).All(item =>
            Version.Parse(item.MinAppVersion) >= new Version(4, 3, 0)),
        "旧目录映射的最低版本不会被合成清单降级");
    var dailyDigest = Resource("LegacyPackage.daily-digest-1.0.0.zip");
    RejectBecause(() => PluginMarket.ReadPackage(dailyDigest), "legacy_host_action_unsupported",
        "HostAction.summary 旧包不能映射为可运行插件");

    var legacyBase = Path.Combine(temp, "legacy-flow");
    var legacyMarket = new PluginMarket(legacyBase);
    var legacyFlowZip = Path.Combine(temp, "context-notes-1.2.1.zip");
    var legacyArchiveBytes = Resource("LegacyPackage.context-notes-1.2.1.zip");
    File.WriteAllBytes(legacyFlowZip, legacyArchiveBytes);
    Check(legacyMarket.InstallLocal(legacyFlowZip), "旧 Api3 包可本地安装");
    Check(!legacyMarket.Enabled("context-notes"), "旧包安装时不签发授权");
    legacyMarket.SetEnabled("context-notes", true, chatAccessApproved: true);
    Check(legacyMarket.Enabled("context-notes"), "旧包映射后可按 v5 规则启用");
    var legacyGrantPath = Path.Combine(legacyBase, "data", "plugins", "context-notes", "grant.json");
    var legacyPackage = PluginMarket.ReadPackage(legacyArchiveBytes);
    var legacyGrant = JsonNode.Parse(File.ReadAllText(legacyGrantPath));
    Check(legacyGrant["packageHash"].GetValue<string>() == Sha(legacyArchiveBytes)
        && legacyGrant["manifestHash"].GetValue<string>() == Sha(legacyPackage.RawManifest)
        && legacyGrant["entryHash"].GetValue<string>() == Sha(legacyPackage.Module),
        "旧包授权绑定原始 ZIP、合成清单与原 Wasm");
    Check(File.ReadAllBytes(Path.Combine(legacyBase, "data", "plugins", "context-notes.zip"))
        .SequenceEqual(legacyArchiveBytes), "安装不改写旧 ZIP 原始字节");

    using (var legacyInput = new ZipArchive(new MemoryStream(legacyArchiveBytes), ZipArchiveMode.Read))
    using (var legacyManifestStream = legacyInput.GetEntry("plugin.json").Open())
    using (var legacyManifestJson = JsonDocument.Parse(legacyManifestStream))
    {
        var oldListing = legacyManifestJson.RootElement.Deserialize<PluginInfo>(new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
        var projected = PluginMarket.MapLegacyCatalog(oldListing with
        {
            Download = "https://raw.githubusercontent.com/Banan1cee/whale-girl-plugins/main/packages/context-notes-1.2.1.zip",
            Sha256 = Sha(legacyArchiveBytes),
        });
        Check(projected != null && PluginMarket.SameListing(projected, legacyPackage.Info),
            "旧目录映射信息通过 SameListing 完整性校验");
    }

    var legacyEpoch = legacyGrant["epoch"].GetValue<string>();
    legacyMarket.SetMessageSettings("context-notes", "{}");
    var afterLegacySettings = JsonNode.Parse(File.ReadAllText(legacyGrantPath));
    Check(legacyMarket.Enabled("context-notes") && afterLegacySettings["epoch"].GetValue<string>() == legacyEpoch,
        "旧包设置保存保留授权代次与批准集合");
    var legacyNode = NodeReads(args.FirstOrDefault(), Path.Combine(legacyBase, "data"), "context-notes");
    if (legacyNode != null) Check(legacyNode.Value, "Node 运行时接受旧包映射后的完整授权");
    legacyMarket.Uninstall("context-notes");

    // C# Enabled 与真实 Node runtime 使用同一批非法 grant；任何一方单独放行都会让 UI 与执行端分叉。
    var partialManifest = Encoding.UTF8.GetBytes("""
        {"format":"whale-plugin/1","level":4,"id":"unified-tool","name":"工具","author":"测试","version":"1.0.0",
         "minAppVersion":"4.1.5","description":"测试","runtime":"node-full","entry":"plugin.js",
         "provides":{"tool.run@1":{"mode":"tool","scope":"manual"},"chat.reply@1":{"mode":"enhance","scope":"all"}},
         "calls":["status.read@1","message.submit@1"],"dataAccess":["chat.history","model.prompt"],
         "settingsSchema":{"type":"object","properties":{"flag":{"type":"boolean"}},"additionalProperties":false}}
        """);
    var partialArchive = Pack(partialManifest, "plugin.js", script);
    File.WriteAllBytes(zipPath, partialArchive);
    Check(market.InstallLocal(zipPath), "安装可用于部分授权的插件");
    market.SetEnabled(id, true, fullAccessApproved: true, approvedProviders: ["tool.run@1"],
        approvedCalls: [], approvedDataAccess: ["model.prompt"]);
    Check(market.Enabled(id), "合法部分授权启用");
    var partialGrant = JsonNode.Parse(File.ReadAllText(grantPath));
    Check(partialGrant["approvedProviders"].ToJsonString() == "[\"tool.run@1\"]"
        && partialGrant["approvedCalls"].AsArray().Count == 0
        && partialGrant["approvedDataAccess"].ToJsonString() == "[\"model.prompt\"]",
        "部分授权只写入选中的子集");
    var partialNode = NodeReads(args.FirstOrDefault(), data);
    if (partialNode != null) Check(partialNode.Value, "Node 接受同一份合法部分授权");

    var partialEpoch = partialGrant["epoch"].GetValue<string>();
    var partialPackageHash = partialGrant["packageHash"].GetValue<string>();
    var partialManifestHash = partialGrant["manifestHash"].GetValue<string>();
    var partialEntryHash = partialGrant["entryHash"].GetValue<string>();
    market.SetMessageSettings(id, "{\"flag\":true}");
    var preservedGrant = JsonNode.Parse(File.ReadAllText(grantPath));
    Check(preservedGrant["epoch"].GetValue<string>() == partialEpoch
        && preservedGrant["packageHash"].GetValue<string>() == partialPackageHash
        && preservedGrant["manifestHash"].GetValue<string>() == partialManifestHash
        && preservedGrant["entryHash"].GetValue<string>() == partialEntryHash
        && preservedGrant["approvedProviders"].ToJsonString() == "[\"tool.run@1\"]"
        && preservedGrant["approvedCalls"].AsArray().Count == 0
        && preservedGrant["approvedDataAccess"].ToJsonString() == "[\"model.prompt\"]"
        && preservedGrant["settings"]["flag"].GetValue<bool>(),
        "保存设置保留当前部分授权、代次和包摘要");

    var settingsPath = Path.Combine(installed, "settings.json");
    var settingsBeforeFailure = File.ReadAllText(settingsPath);
    using (new FileStream(grantPath, FileMode.Open, FileAccess.Read, FileShare.Read))
        Reject(() => market.SetMessageSettings(id, "{\"flag\":false}"), "grant 写入失败时设置保存必须失败");
    Check(File.ReadAllText(settingsPath) == settingsBeforeFailure,
        "grant 写入失败时设置文件回滚到保存前内容");
    Check(market.Enabled(id), "grant 写入失败回滚后原合法授权仍有效");

    var invalidGrants = new (string Name, Action<JsonNode> Mutate)[]
    {
        ("provider-not-array", grant => grant["approvedProviders"] = "tool.run@1"),
        ("provider-duplicate", grant => grant["approvedProviders"] = new JsonArray("tool.run@1", "tool.run@1")),
        ("provider-unknown", grant => grant["approvedProviders"] = new JsonArray("tool.run@1", "not-declared@1")),
        ("call-not-array", grant => grant["approvedCalls"] = null),
        ("call-duplicate", grant => grant["approvedCalls"] = new JsonArray("status.read@1", "status.read@1")),
        ("call-unknown", grant => grant["approvedCalls"] = new JsonArray("status.read@1", "not-declared@1")),
        ("call-disabled", grant => grant["approvedCalls"] = new JsonArray("message.submit@1")),
        ("data-not-array", grant => grant["approvedDataAccess"] = "chat.history"),
        ("data-duplicate", grant => grant["approvedDataAccess"] = new JsonArray("chat.history", "chat.history")),
        ("data-unknown", grant => grant["approvedDataAccess"] = new JsonArray("chat.history", "not-declared")),
        ("data-missing-with-declaration", grant => ((JsonObject)grant).Remove("approvedDataAccess", out _)),
    };
    foreach (var (name, mutate) in invalidGrants)
    {
        var invalid = JsonNode.Parse(preservedGrant.ToJsonString());
        mutate(invalid);
        File.WriteAllText(grantPath, invalid.ToJsonString());
        var csharpEnabled = market.Enabled(id);
        var nodeEnabled = NodeReads(args.FirstOrDefault(), data);
        Check(!csharpEnabled, "C# 拒绝非法授权：" + name);
        if (nodeEnabled != null) Check(!nodeEnabled.Value, "Node 拒绝同一非法授权：" + name);
    }

    File.WriteAllText(grantPath, preservedGrant.ToJsonString());
    Check(market.Enabled(id), "恢复合法授权后可读");
    var restoredNode = NodeReads(args.FirstOrDefault(), data);
    if (restoredNode != null) Check(restoredNode.Value, "Node 也认可恢复后的合法授权");
    Reject(() => market.SetEnabled(id, true, fullAccessApproved: true,
        approvedProviders: ["tool.run@1", "tool.run@1"]), "重复 provider 不能写入 grant");
    Reject(() => market.SetEnabled(id, true, fullAccessApproved: true,
        approvedCalls: ["message.submit@1"]), "禁用 call 不能写入 grant");
    market.SetEnabled(id, true, fullAccessApproved: true, approvedProviders: Array.Empty<string>(),
        approvedCalls: Array.Empty<string>(), approvedDataAccess: Array.Empty<string>());
    Check(market.Enabled(id), "三个授权集合均可为空");
    var emptyNode = NodeReads(args.FirstOrDefault(), data);
    if (emptyNode != null) Check(emptyNode.Value, "Node 接受三个空授权集合");
    market.Uninstall(id);

    var noDataManifest = JsonNode.Parse(Encoding.UTF8.GetString(partialManifest)).AsObject();
    noDataManifest.Remove("dataAccess");
    File.WriteAllBytes(zipPath, Pack(Encoding.UTF8.GetBytes(noDataManifest.ToJsonString()), "plugin.js", script));
    Check(market.InstallLocal(zipPath), "安装未声明 dataAccess 的历史兼容插件");
    market.SetEnabled(id, true, fullAccessApproved: true);
    var noDataGrant = JsonNode.Parse(File.ReadAllText(grantPath));
    noDataGrant.AsObject().Remove("approvedDataAccess");
    File.WriteAllText(grantPath, noDataGrant.ToJsonString());
    Check(market.Enabled(id), "未声明 dataAccess 时历史 grant 缺字段按空数组兼容");
    var missingDataNode = NodeReads(args.FirstOrDefault(), data);
    if (missingDataNode != null) Check(missingDataNode.Value, "Node 同样兼容未声明 dataAccess 的缺省字段");
    market.Uninstall(id);

    noDataManifest["calls"] = new JsonArray("status.read@1", "message.sendCover@1");
    File.WriteAllBytes(zipPath, Pack(Encoding.UTF8.GetBytes(noDataManifest.ToJsonString()), "plugin.js", script));
    Check(market.InstallLocal(zipPath), "安装含语音封面调用的插件");
    market.SetEnabled(id, true, fullAccessApproved: true);
    var defaultCoverGrant = JsonNode.Parse(File.ReadAllText(grantPath));
    Check(defaultCoverGrant["approvedCalls"].AsArray().Select(item => item.GetValue<string>())
            .SequenceEqual(new[] { "status.read@1" }),
        "message.sendCover@1 不随普通默认调用集合自动获批");
    market.SetEnabled(id, true, fullAccessApproved: true, approvedProviders: ["tool.run@1"],
        approvedCalls: ["message.sendCover@1"], approvedDataAccess: Array.Empty<string>());
    var explicitCoverGrant = JsonNode.Parse(File.ReadAllText(grantPath));
    Check(explicitCoverGrant["approvedCalls"].AsArray().Select(item => item.GetValue<string>())
            .SequenceEqual(new[] { "message.sendCover@1" }),
        "message.sendCover@1 可单独勾选授权");
    market.Uninstall(id);

    // 启动器只验证 Wasm 文件头；模块完整性、导入及 ABI 交由执行器验证。
    byte[] wasm = [0, 97, 115, 109, 1, 0, 0, 0];
    byte[] Restricted(int level, string providers = "\"tool.run@1\":{\"mode\":\"tool\",\"scope\":\"manual\"}", string calls = "[]", string version = "1.0.0") =>
        Encoding.UTF8.GetBytes($$"""
            {"format":"whale-plugin/1","level":{{level}},"id":"unified-tool","name":"工具","author":"测试","version":"{{version}}",
             "minAppVersion":"4.1.5","description":"测试","runtime":"wasm-restricted","entry":"plugin.wasm",
             "provides":{ {{providers}} },"calls":{{calls}}}
            """);
    const string chat = "\"chat.reply@1\":{\"mode\":\"enhance\",\"scope\":\"all\"}";
    var chatManifest = Encoding.UTF8.GetString(Restricted(3, chat)).TrimEnd();
    var chatWithDataAccess = Encoding.UTF8.GetBytes(chatManifest[..^1]
        + ",\"dataAccess\":[\"chat.history\",\"model.prompt\"]}");
    File.WriteAllBytes(zipPath, Pack(chatWithDataAccess, "plugin.wasm", wasm));
    Check(market.InstallLocal(zipPath) && !File.Exists(grantPath), "声明额外聊天数据的插件安装时不授权");
    Reject(() => market.SetEnabled(id, true), "额外聊天数据和当前消息一起确认");
    Check(!File.Exists(grantPath), "未确认时无授权记录");
    market.SetEnabled(id, true, chatAccessApproved: true);
    using (var dataGrant = JsonDocument.Parse(File.ReadAllBytes(grantPath)))
    {
        Check(dataGrant.RootElement.GetProperty("chatConfirmed").GetBoolean()
            && dataGrant.RootElement.GetProperty("approvedDataAccess").EnumerateArray().Select(item => item.GetString())
                .SequenceEqual(new[] { "chat.history", "model.prompt" }), "只记录确认的额外聊天数据");
    }
    market.Uninstall(id);

    Reject(() => PluginMarket.ReadPackage(Pack(Encoding.UTF8.GetBytes(baseline.Replace("\"level\":4,", "")), "plugin.js", script)), "必须声明等级");
    Reject(() => PluginMarket.ReadPackage(Pack(Encoding.UTF8.GetBytes(baseline.Replace("\"level\":4", "\"level\":2")), "plugin.js", script)), "低等级不能运行 Node");
    Reject(() => PluginMarket.ReadPackage(Pack(Restricted(0), "plugin.wasm", wasm)), "拒绝未知等级");
    Reject(() => PluginMarket.ReadPackage(Pack(Restricted(2, chat), "plugin.wasm", wasm)), "2 级不可声明聊天处理");
    Reject(() => PluginMarket.ReadPackage(Pack(Restricted(3, calls: "[\"status.read@1\"]"), "plugin.wasm", wasm)), "3 级不可声明宿主调用");
    Reject(() => PluginMarket.ReadPackage(Pack(Restricted(1), "plugin.js", wasm)), "Wasm 必须使用正确文件名");
    Reject(() => PluginMarket.ReadPackage(Pack(Restricted(1), "plugin.wasm", script)), "入口必须是 Wasm");
    var oversizedWasm = new byte[524289];
    wasm.CopyTo(oversizedWasm, 0);
    Reject(() => PluginMarket.ReadPackage(Pack(Restricted(2), "plugin.wasm", oversizedWasm)), "按等级限制 Wasm 入口大小");

    for (var level = 1; level <= 3; level++)
    {
        File.WriteAllBytes(zipPath, Pack(level == 3 ? Restricted(level, chat) : Restricted(level), "plugin.wasm", wasm));
        Check(market.InstallLocal(zipPath) && market.Installed().Single().Level == level, $"安装 {level} 级");
        var wasmPath = Path.Combine(installed, "plugin.wasm");
        Check(File.Exists(wasmPath) && !File.Exists(entryPath) && !File.Exists(grantPath), "安装对应入口但不授权");
        if (level == 3)
        {
            Reject(() => market.SetEnabled(id, true, fullAccessApproved: true), "3 级聊天需单独确认");
            market.SetMessageSettings(id, "{}");
            Check(!File.Exists(grantPath), "修改设置不产生聊天授权");
        }
        market.SetEnabled(id, true, chatAccessApproved: level == 3);
        var grant = JsonNode.Parse(File.ReadAllText(grantPath));
        Check(market.Enabled(id) && grant["level"].GetValue<int>() == level
            && !grant["fullAccess"].GetValue<bool>() && !grant["nodeFullConfirmed"].GetValue<bool>()
            && grant["chatConfirmed"].GetValue<bool>() == (level == 3) && grant["approvedCalls"].AsArray().Count == 0,
            "受限等级授权不能包含完整权限或宿主调用");
        if (level == 3)
        {
            market.SetMessageSettings(id, "{\"count\":1}");
            var revisedGrant = JsonNode.Parse(File.ReadAllText(grantPath));
            Check(revisedGrant["chatConfirmed"].GetValue<bool>()
                && revisedGrant["epoch"].GetValue<string>() == grant["epoch"].GetValue<string>(),
                "设置更新只换快照并保留已有聊天确认");
            revisedGrant["chatConfirmed"] = false;
            File.WriteAllText(grantPath, revisedGrant.ToJsonString());
            Check(!market.Enabled(id), "聊天确认丢失时不认可授权");
            market.SetMessageSettings(id, "{}");
            Check(!market.Enabled(id), "修改设置不能补发聊天确认");

            var upgraded = Encoding.UTF8.GetBytes(baseline.Replace("1.0.0", "2.0.0"));
            File.WriteAllBytes(zipPath, Pack(upgraded, "plugin.js", script));
            Check(market.InstallLocal(zipPath) && !File.Exists(grantPath) && !File.Exists(wasmPath) && File.Exists(entryPath), "升级等级撤权并替换入口");
            Reject(() => market.SetEnabled(id, true, chatAccessApproved: true), "3 级确认不能授权 4 级");
        }
        market.Uninstall(id);
        Check(!File.Exists(wasmPath) && !File.Exists(entryPath), "卸载清除对应入口");
    }

    // compat：合法值/等级/运行时/hook 只认注册表 manifest.compat 这一份策略（与 Node 运行时同一份）。
    byte[] WithCompat(string text, string literal) => Encoding.UTF8.GetBytes(text[..^1] + ",\"compat\":" + literal + "}");
    const string manifestReason = "统一插件清单无效";
    var wasmLevel3 = Encoding.UTF8.GetString(Restricted(3, chat)).TrimEnd();
    var compatZip = Pack(WithCompat(wasmLevel3, "\"api3\""), "plugin.wasm", wasm);
    var compatInfo = PluginMarket.ReadPackage(compatZip).Info;
    Check(compatInfo.Compat == "api3" && compatInfo.Level == 3 && compatInfo.Provides.ContainsKey("chat.reply@1"),
        "compat api3 在 3 级 wasm-restricted 上被解析并保留");
    // 旧信封只认识 compat.hooks 里的 provider：tool.run@1 不在其中，装成功也会在第一次派发时失败。
    RejectBecause(() => PluginMarket.ReadPackage(Pack(
            WithCompat(Encoding.UTF8.GetString(Restricted(3)).TrimEnd(), "\"api3\""), "plugin.wasm", wasm)),
        manifestReason, "没有 api3 旧 hook 的 provider 不能声明 compat");
    Check(PluginMarket.ReadPackage(Pack(Restricted(3), "plugin.wasm", wasm)).Info.Compat == null,
        "3 级声明 tool.run@1 但不声明 compat 仍然合法");
    foreach (var (literal, name) in new[] {
        ("\"api4\"", "拒绝未登记的 compat 值"), ("\"API3\"", "compat 值区分大小写"), ("\"\"", "拒绝空 compat 值"),
        ("1", "拒绝数字 compat"), ("[\"api3\"]", "拒绝数组 compat"), ("null", "拒绝 null compat"),
        ("true", "拒绝布尔 compat") })
        RejectBecause(() => PluginMarket.ReadPackage(Pack(WithCompat(wasmLevel3, literal), "plugin.wasm", wasm)),
            manifestReason, name);
    foreach (var level in new[] { 1, 2 })
        RejectBecause(() => PluginMarket.ReadPackage(Pack(
                WithCompat(Encoding.UTF8.GetString(Restricted(level)).TrimEnd(), "\"api3\""), "plugin.wasm", wasm)),
            manifestReason, $"{level} 级不能声明 compat");
    RejectBecause(() => PluginMarket.ReadPackage(Pack(WithCompat(baseline.TrimEnd(), "\"api3\""), "plugin.js", script)),
        manifestReason, "4 级 Node 插件不能声明 compat");
    var themeManifest = Encoding.UTF8.GetBytes("""
        {"format":"whale-plugin/1","level":0,"id":"unified-tool","name":"主题","author":"测试","version":"1.0.0",
         "minAppVersion":"4.3.0","description":"测试","runtime":"theme-data","entry":"theme.json","provides":{},"calls":[]}
        """);
    var themeBytes = Encoding.UTF8.GetBytes("""{"schema":1,"id":"unified-tool","colors":{"accent":"#6FD6C0"}}""");
    Check(PluginMarket.ReadPackage(Pack(themeManifest, "theme.json", themeBytes)).Info.IsTheme, "主题包基线");
    RejectBecause(() => PluginMarket.ReadPackage(Pack(
            WithCompat(Encoding.UTF8.GetString(themeManifest).TrimEnd(), "\"api3\""), "theme.json", themeBytes)),
        manifestReason, "0 级主题不能声明 compat");

    // 安装一致性：市场目录与包内清单的 compat 不同必须被 SameListing 拦下，否则市场描述的运行方式与包不符。
    Check(PluginMarket.SameListing(compatInfo, PluginMarket.ReadPackage(compatZip).Info), "同源清单一致");
    Check(!PluginMarket.SameListing(compatInfo with { Compat = null }, compatInfo), "市场清单缺 compat 时不一致");
    Check(!PluginMarket.SameListing(compatInfo, compatInfo with { Compat = null }), "市场清单多 compat 时不一致");
    Check(!PluginMarket.SameListing(compatInfo with { Compat = "api2" }, compatInfo), "compat 值不同时不一致");
    Check(PluginMarket.SameListing(compatInfo with
        { Download = "https://example/plugin.zip", Sha256 = new string('a', 64), DiscussionIssue = 3 }, compatInfo),
        "下载与讨论元数据不参与一致性比较");
    File.WriteAllBytes(zipPath, compatZip);
    Check(market.InstallLocal(zipPath), "合法 compat 包可以安装");
    using (var installedManifest = JsonDocument.Parse(
        File.ReadAllBytes(Path.Combine(installed, "plugin.json"))))
        Check(installedManifest.RootElement.GetProperty("compat").GetString() == "api3"
            && Sha(File.ReadAllBytes(Path.Combine(installed, "plugin.json")))
                == Sha(WithCompat(wasmLevel3, "\"api3\"")), "安装保留包内原始清单与 compat");
    market.Uninstall(id);
    Check(market.Installed().Length == 0, "compat 包卸载干净");

    foreach (var number in new[] { 1, 2, 3, 4 })
    {
        var legacyId = $"old-api-{number}";
        var legacy = new PluginInfo(legacyId, "旧工具", "测试", "1.0.0", "4.1.2", "旧版", "结果", number);
        var legacyZip = Path.Combine(plugins, legacyId + ".zip");
        File.WriteAllBytes(legacyZip, Pack(JsonSerializer.SerializeToUtf8Bytes(legacy), number == 4 ? "plugin.js" : "plugin.wasm", script));
        File.WriteAllText(Path.Combine(plugins, legacyId + ".enabled"), "");
        Reject(() => PluginMarket.ValidateLocal(legacyZip, "4.1.5"), "旧版可执行 ZIP");
        Reject(() => market.SetEnabled(legacyId, true, fullAccessApproved: true), "旧版授权");
        Check(!market.Enabled(legacyId) && market.Installed().Single().Id == legacyId, "旧卡片只能显示和卸载");
        market.Uninstall(legacyId);
    }

    var persona = new PluginInfo("gentle-chat", "温和聊天", "测试", "1.0.0", "4.1.0", "示例", null, 1,
        Kind: "persona", AppCompatibility: [new(1, "4.1.0", "4.1.9"), new(2, "1.0.0", "1.0.9")]);
    Check(PluginMarket.Compatible(persona, "4.1.5", 1) && PluginMarket.Compatible(persona, "1.0.0", 2)
        && !PluginMarket.Compatible(persona, "1.0.0", 1), "人设仍支持两代版本范围");
    var listing = persona with { Download = "https://github.com/example/plugin.zip", Sha256 = new string('a', 64) };
    var catalog = JsonSerializer.SerializeToUtf8Bytes(new[] { listing, listing with { Api = 4, Kind = "tool" } });
    Check(PluginCatalog.ParseCatalog(catalog, 1, "persona").Single().Id == persona.Id, "无签名人设目录仍可读且不混入可执行插件");
    File.WriteAllBytes(zipPath, Pack(JsonSerializer.SerializeToUtf8Bytes(persona), "persona.json", Encoding.UTF8.GetBytes("""{"customPrompt":"温和自然","personaName":"独立人设"}""")));
    Check(market.InstallLocal(zipPath), "人设可以从本地安装");
    market.SetEnabled(persona.Id, true);
    using (var preview = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(plugins, persona.Id + ".persona.json"))))
        Check(preview.RootElement.GetProperty("personaName").GetString() == "独立人设" && market.Enabled(persona.Id), "人设保留数据路径");
    market.Uninstall(persona.Id);
    Check(!market.Enabled(persona.Id), "人设可以停用卸载");

    using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    PluginTrust.UsePublicKeysForTests(Convert.ToBase64String(key.ExportSubjectPublicKeyInfo()));
    var sig = Convert.ToBase64String(key.SignData(catalog, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence));
    Check(!PluginMarket.MarketSignatureEnabled && PluginCatalog.ParseSignedCatalog(catalog, sig).Single().Id == persona.Id, "不启用市场验签，但保留验签原语");
    Reject(() => PluginCatalog.ParseSignedCatalog(catalog, sig + "x"), "无效签名");
    // 插件设置的滑块参数：只由 schema 的 type / minimum / maximum 推出来，不新增包格式。
    // 上下界都没有的字段保持原来的纯数字框，所以这里同时验证「该拒绝的拒绝」。
    Check(PluginSliderSpec.TryCreate("integer", 0, 100, out var smallInt, out _)
        && smallInt.Step == 1 && smallInt.Decimals == 0 && smallInt.Format(42) == "42", "小跨度整数：步长 1、无小数");
    Check(PluginSliderSpec.TryCreate("number", 0, 1, out var chance, out _)
        && chance.Decimals == 2 && chance.Step >= PluginSliderSpec.MinStep
        && chance.Format(0.734) == "0.73", "概率范围：按 0.01 取整");
    Check(PluginSliderSpec.TryCreate("integer", 0, 86400, out var wide, out _)
        && wide.Step > 1 && wide.Step <= 500 && wide.Format(4321) == "4321", "大跨度整数：步长放大但不丢整数");
    Check(PluginSliderSpec.TryCreate("integer", 0, 1_000_000_000, out var huge, out _)
        && huge.Step >= 1e6 && huge.IsInteger, "极大跨度：步长 1/2/5×10ⁿ 量级");
    Check(PluginSliderSpec.TryCreate("number", -1.5, 1.5, out var signed, out _)
        && signed.Format(-1.5) == "-1.50" && signed.RoundValue(9) == 1.5, "负数范围与越界夹回");
    Check(!PluginSliderSpec.TryCreate("number", 0, null, out _, out _), "缺 maximum 不给滑块");
    Check(!PluginSliderSpec.TryCreate("integer", null, 100, out _, out _), "缺 minimum 不给滑块");
    Check(!PluginSliderSpec.TryCreate("number", 5, 5, out _, out _), "上下界相等不给滑块");
    Check(!PluginSliderSpec.TryCreate("integer", 10, 1, out _, out _), "maximum 小于 minimum 不给滑块");
    Check(!PluginSliderSpec.TryCreate("string", 0, 10, out _, out _), "非数字字段不给滑块");
    Check(!PluginSliderSpec.TryCreate("integer", double.NaN, 10, out _, out _), "非有限上界不给滑块");
    Check(chance.RoundValue(-1) == 0 && chance.RoundValue(9) == 1, "超出上下界的输入夹回范围");
    Check(chance.TryParse("0.25", out var typed) && typed == 0.25 && chance.TryParse("1e-1", out var exponent) && exponent == 0.1,
        "数字框接受小数与指数写法");
    Check(!chance.TryParse("  ", out _) && !chance.TryParse("abc", out _), "空值与非法文本不当成 0");
    var culture = System.Globalization.CultureInfo.CurrentCulture;
    try
    {
        // 设置 JSON 里的数字不能跟着系统区域变成 0,5。
        System.Globalization.CultureInfo.CurrentCulture = new System.Globalization.CultureInfo("de-DE");
        Check(chance.Format(0.5) == "0.50", "格式化不受系统区域影响");
    }
    finally
    {
        System.Globalization.CultureInfo.CurrentCulture = culture;
    }

    // 新关键字（format / step / array）：安装校验读的是同一份嵌入注册表，
    // 这里确认「合法声明装得上、错位置的声明装不上」，避免面板能渲染但市场装不进。
    byte[] WithProperties(string properties) => Encoding.UTF8.GetBytes(baseline.Replace(
        "\"properties\":{\"flag\":{\"type\":\"boolean\"}}", "\"properties\":" + properties, StringComparison.Ordinal));
    Check(PluginMarket.ReadPackage(Pack(WithProperties("""
        {"chance":{"type":"number","minimum":0,"maximum":1,"step":0.05},
         "key":{"type":"string","format":"secret"},
         "keywords":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":20},
         "rules":{"type":"array","maxItems":50,"items":{"type":"object","properties":{
           "keyword":{"type":"string","title":"关键词"},
           "weight":{"type":"integer","minimum":0,"maximum":100},
           "enabled":{"type":"boolean"}},"required":["keyword"],"additionalProperties":false}}}
        """), "plugin.js", script)).Info.Id == id, "接受 format / step / 列表 / 表格声明");
    foreach (var (properties, name) in new[] {
        ("""{"chance":{"type":"integer","format":"secret"}}""", "拒绝数字字段用 string format"),
        ("""{"key":{"type":"string","format":"nope"}}""", "拒绝白名单外的 format"),
        ("""{"key":{"type":"string","step":1}}""", "拒绝 string 上的 step"),
        ("""{"chance":{"type":"number","step":0}}""", "拒绝非正 step"),
        ("""{"list":{"type":"array"}}""", "拒绝没有 items 的 array"),
        ("""{"list":{"type":"array","items":{"type":"object"}}}""", "拒绝没有列的表格"),
        ("""{"list":{"type":"array","items":{"type":"object","properties":{"n":{"type":"object","properties":{}}}}}}""",
            "拒绝单元格是对象"),
        ("""{"list":{"type":"array","items":{"type":"object","properties":{"c":{"type":"string","format":"color"}}}}}""",
            "拒绝单元格带 format"),
        ("""{"list":{"type":"array","items":{"type":"string"},"minItems":5,"maxItems":2}}""", "拒绝 minItems > maxItems"),
        ("""{"list":{"type":"string","minItems":1}}""", "拒绝非 array 的 minItems") })
    {
        Reject(() => PluginMarket.ReadPackage(Pack(WithProperties(properties), "plugin.js", script)), name);
    }

    // 数组设置的取值校验：保存时按 items 逐项、按 minItems / maxItems 查长度。
    var arrayManifest = Encoding.UTF8.GetBytes(baseline
        .Replace("\"id\":\"unified-tool\"", "\"id\":\"array-demo\"", StringComparison.Ordinal)
        .Replace("\"properties\":{\"flag\":{\"type\":\"boolean\"}}",
            "\"properties\":{\"keywords\":{\"type\":\"array\",\"items\":{\"type\":\"string\"},\"minItems\":1,\"maxItems\":3}}",
            StringComparison.Ordinal));
    var arrayZip = Path.Combine(temp, "array-demo.zip");
    File.WriteAllBytes(arrayZip, Pack(arrayManifest, "plugin.js", script));
    Check(market.InstallLocal(arrayZip), "数组设置插件安装");
    market.SetMessageSettings("array-demo", """{"keywords":["a","b"]}""");
    Check(market.MessageSettings("array-demo").Contains("\"b\""), "数组设置保存");
    Reject(() => market.SetMessageSettings("array-demo", """{"keywords":[]}"""), "少于 minItems 的数组被拒");
    Reject(() => market.SetMessageSettings("array-demo", """{"keywords":["a",1]}"""), "项类型不符被拒");
    Reject(() => market.SetMessageSettings("array-demo", """{"keywords":["a","b","c","d"]}"""), "超过 maxItems 被拒");
    market.Uninstall("array-demo");

    // 表格设置的取值校验：按 items 的对象 schema 逐列判。
    var tableManifest = Encoding.UTF8.GetBytes(baseline
        .Replace("\"id\":\"unified-tool\"", "\"id\":\"table-demo\"", StringComparison.Ordinal)
        .Replace("\"properties\":{\"flag\":{\"type\":\"boolean\"}}",
            "\"properties\":{\"rules\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":2,\"items\":{\"type\":\"object\",\"properties\":{\"keyword\":{\"type\":\"string\"},\"weight\":{\"type\":\"integer\",\"minimum\":0}},\"required\":[\"keyword\"],\"additionalProperties\":false}}}",
            StringComparison.Ordinal));
    var tableZip = Path.Combine(temp, "table-demo.zip");
    File.WriteAllBytes(tableZip, Pack(tableManifest, "plugin.js", script));
    Check(market.InstallLocal(tableZip), "表格设置插件安装");
    market.SetMessageSettings("table-demo", """{"rules":[{"keyword":"a","weight":2}]}""");
    Check(market.MessageSettings("table-demo").Contains("\"weight\":2"), "表格设置保存");
    Reject(() => market.SetMessageSettings("table-demo", """{"rules":[{"weight":2}]}"""), "缺必填列被拒");
    Reject(() => market.SetMessageSettings("table-demo", """{"rules":[{"keyword":"a","weight":2.5}]}"""), "列类型不符被拒");
    Reject(() => market.SetMessageSettings("table-demo", """{"rules":[{"keyword":"a","extra":1}]}"""), "多余的列被拒");
    Reject(() => market.SetMessageSettings("table-demo", """{"rules":[]}"""), "少于 minItems 的表格被拒");
    market.Uninstall("table-demo");

    // format 白名单与颜色归一化：启动器面板靠这两个开关，注册表里没有第二份名单。
    Check(PluginSettingFormats.TryParse("multiline", out var multiline) && multiline == PluginSettingFormat.Multiline
        && PluginSettingFormats.TryParse(null, out var fallback) && fallback == PluginSettingFormat.Text,
        "format 字面量解析与缺省 text");
    Check(!PluginSettingFormats.TryParse("webview", out _), "未知 format 不当成已知");
    Check(PluginSettingFormats.TryNormalizeColor("#a1b2c3", out var hex) && hex == "#A1B2C3"
        && PluginSettingFormats.TryNormalizeColor("a1b2c3", out var bare) && bare == "#A1B2C3", "颜色补 # 并转大写");
    Check(!PluginSettingFormats.TryNormalizeColor("red", out _) && !PluginSettingFormats.TryNormalizeColor("#a1b2c", out _),
        "颜色只认 #RRGGBB");

    // 作者写了 step 就用它当刻度，没写才按跨度自动挑。
    Check(PluginSliderSpec.TryCreate("number", 0, 10, 0.5, out var stepped, out _)
        && stepped.Step == 0.5 && stepped.Decimals == 1, "step 覆盖自动步长");
    Check(PluginSliderSpec.TryCreate("integer", 0, 10, 0.5, out var rounded, out _) && rounded.Step == 1,
        "整数字段的 step 不小于 1");
    Check(!PluginSliderSpec.TryCreate("number", 0, 10, 0, out _, out _), "非法 step 不给滑块");

    Console.WriteLine("插件市场回归通过");
}
finally
{
    for (var attempt = 0; ; attempt++)
    {
        try { Directory.Delete(temp, recursive: true); break; }
        catch (IOException) when (attempt < 5) { await Task.Delay(100 * (attempt + 1)); }
    }
}

namespace WhaleLauncher
{
    internal static class UpdateManifestService
    {
        internal static string LocalVersion(string baseDir) =>
            baseDir.Contains("legacy-flow", StringComparison.OrdinalIgnoreCase) ? "4.3.0" : "4.1.5";
        internal static int LocalEpoch(string _) => 1;
    }
}
