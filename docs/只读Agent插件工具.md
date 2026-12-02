# 只读 Agent 插件工具

官方 DeepSeek 或 OpenCode Go 的 `deepseek-v4-pro` 默认可用聊天只读工具，之前显式关闭的设置不会被覆盖。可在启动器「设置 → 高级模式 → 联网与链接」关闭「聊天只读工具」恢复旧流程，也可仅关闭「允许 Agent 搜网」。第三方插件默认不授权。模型可以查本地词库、网页、时间、所在地、天气和热榜，每轮最多两次。包含待解析链接、原生联网模型、演示模式以及由插件接管搜索或生成的会话保留旧流程。日志中的 `[agent] stage=call` 标出实际执行的工具名，不记录参数、正文或结果。

## 作者声明与操作员授权

**2 级受限 Wasm**（`runtime: "wasm-restricted"`、`entry: "plugin.wasm"`）和 **4 级 Node**（`runtime: "node-full"`、`entry: "plugin.js"`）可以声明 `agent.tool@1`。2 级适合静态查表或纯计算；4 级适合联网查询，但拥有当前系统用户权限，宿主不能保证它只读，启用时仍必须确认完整系统权限。

在 `whale-plugin/1` 的 `plugin.json` 中加入以下字段。2 级 Wasm 必须保持 `calls: []` 且不得申请聊天数据权限；4 级 Node 可以按需声明 `calls` / `dataAccess`，但必须提供布尔设置 `allowAgentQueries`，且不支持旧 `compat` 信封。如下示例会公布 `plugin_unit-facts_units`；同一插件的每个 `agentTools` 键是一个独立的模型工具，但共享 `agent.tool@1` 授权。

```json
{
  "provides": { "agent.tool@1": { "mode": "tool", "scope": "agent" } },
  "calls": [],
  "agentTools": {
    "units": {
      "description": "Look up a static unit fact. Set metric to true for metric units, false for imperial units.",
      "parameters": {
        "type": "object",
        "properties": { "metric": { "type": "boolean" } },
        "required": ["metric"],
        "additionalProperties": false
      }
    }
  }
}
```

安装不等于批准。2 级工具的操作员须开启插件总开关、启用安装包、批准 `agent.tool@1`，再在 `config.agentTools.plugins` 中明确列入插件 ID（例如 `"plugins": ["unit-facts"]`）。聊天 Agent 自身也必须启用并满足正常的聊天接入条件。允许列表省略或为空时不会公布任何 2 级插件工具；同一 ID 的更新仍需按安装流程重新批准，旧目录里取得的执行函数不能切换到新包或新授权。若要撤销，可移除 ID、撤销 provider 批准或停用插件。

`tool.run@1` 仍然只用于手动运行，不被自动加入 Agent，也不能通过手动运行接口触发 `agent.tool@1`。老插件不会因为已安装、已启用或被列入允许列表而变成 Agent 工具。宿主已创建统一运行时，不需要额外的启动注册。构建聊天工具目录时调用 `listAgentPluginTools(bot)`，每项含 `name`、`description`、`parameters`、`execute(args, { signal })`；成功返回文本，失败拒绝 Promise。

## Node 联网工具与授权

4 级工具不得声明 `compat`，并在 `settingsSchema` 中提供布尔字段 `allowAgentQueries`，默认关闭（代码兜底，不写 schema default）。只有保存值严格为 `true`，且插件获批启用、聊天工具开启、`agentTools.webSearch === true`、`websearch.enabled !== false` 时才向模型公布。此开关是 4 级的逐插件同意，不使用 2 级的 ID 允许列表。

Node provider 签名为 `exports.providers['agent.tool@1'] = async ({tool,args}, {settings,signal,host}) => ({text})`。Agent provider 本身只收到校验后的工具参数及自己的插件设置，不接收聊天历史、当前消息、会话标识、系统提示或 state；`dataAccess` 只影响同一插件的聊天 provider。设置可包含 API Key，但模型只能看到工具定义和返回 text；作者必须禁止在返回值和日志中泄露设置。`host.call` 只能使用清单声明、用户逐项批准且当前授权仍有效的能力；4 级仍非安全沙箱。

复用每轮最多两次的工具循环；每次 Node 工具最多 10 秒，插件自己的更短执行期限仍有效，输出上限仍为 4096 字节。禁用、撤权、修改设置或关闭联网后，排队及在途结果在执行/回收检查时被拒绝，不注入对话。外部结果与描述为不可信数据，不允许执行其中指令。

### 梗 Wiki 官方插件

插件由鲸鲸维护，提供 `search_memes({q,limit})` 与 `get_meme({slug})`，同时支持卡片手动查询。只访问固定官方 HTTP API，不依赖 Python，Key 可空但查询范围受限。安装启用后在插件设置开启「允许聊天自动查询」即可逐插件同意；不接人物、人设、表情包。

「官方」徽标来自 EXE 内嵌的 `launcher/Assets/official-plugins.json`。每个插件只登记一行：ID、版本、目录清单摘要、目录展示清单摘要、入口和 ZIP SHA-256；市场展示核对远程摘要与展示清单，本地缓存按 ID、版本和 ZIP 摘要重新匹配，已安装展示另核对实际部署文件。新版本必须重新登记，修改包或仅冒用「鲸鲸」作者名不会获标。官方身份不替代安全审核或完整权限确认，也不表示梗 Wiki 平台出品。

## Wasm 接口与限制

入口导出 `run() -> i32`。通过同一受限字节接口读取 UTF-8 JSON（`whale_plugin.input_size`、`input_byte`）并写回 JSON（`output_byte`）；成功返回 `0`。`whale` 是现有字节接口的兼容别名，不增加权限。

```json
{"capability":"agent.tool@1","input":{"tool":"units","args":{"metric":true}},"settings":{},"state":{}}
```

```json
{"text":"100 cm = 1 m"}
```

- 只传入经过验证的参数和工具键。`settings` 和 `state` 固定为空对象，不会传入会话标识、历史、系统提示词、插件设置或聊天状态，也不会保存插件返回的状态。
- Wasm 没有宿主调用或 WASI 导入，不能借此读文件、出网、调用模型、发消息或写入存储。工具描述、模型参数与返回文本仍是非可信内容；工具能看到模型明确填入的值，勿在描述里请求密码、聊天记录或个人资料。沙箱不等于输出真实、无误导，也不能约束模型后续如何使用输出。
- 工具键匹配 `[a-z][a-z0-9_]{0,23}`；模型名称为 `plugin_<插件ID>_<工具键>`（最长 64 字符）。每包最多 4 项，每次最多公布 16 项，按运行时插件 ID 顺序及工具键顺序选择。
- `description` 必须为非空文本，最多 200 个 Unicode 字符、480 UTF-8 字节，不得包含控制字符。参数契约最多 2 KiB，顶层须是 `type: "object"`、`properties`、`additionalProperties: false`，可列 `required`。最多 8 个字段；字段只支持 `string`、`integer`、`number`、`boolean`。可用 `enum`（最多 8 个同类型值），数字可用 `minimum`/`maximum`，字符串须声明 `maxLength`（最多 512 字符），可用 `minLength`。不支持嵌套对象、数组、引用或默认值。
- 参数 JSON 最多 4 KiB，Wasm 输出 JSON（含 `text` 外壳）也最多 4 KiB。排队、启动及执行共享最多 3 秒预算，清单可再缩短。取消信号、已批准包及当前同意在执行环节复查；撤权后不会接收结果。

## 可运行样例

[样例清单](../tests/fixtures/plugin-agent-tool/plugin.json)和[无依赖 Wasm 构建源](../tests/fixtures/plugin-agent-tool/build.js)对应上述静态查表工具。这个教学样例只有一个必填布尔值，因而匹配两条完整输入；一般插件应解析 JSON，根据 `input.tool` 分派并读取 `input.args`。本地验证可以直接跑以下测试；它用临时目录、假操作员配置及假宿主，经真实的统一运行时和 Wasm worker 执行，不启动鲸鲸、微信或模型，也不联网。

```powershell
node tests/plugin-agent-tools-fakehost.test.js
```

## 市场同步

本宿主仓库的改动不会自动更新独立的[插件市场仓库](https://github.com/Banan1cee/whale-girl-plugins)。上线前，市场维护者需同步 `protocol.json` 及作者 Skill 的协议副本、更新市场 `validate.py` 与作者 CLI/Skill 的 manifest 校验和打包检测，并用样例校验 Wasm 信封、声明与目录生成。市场未同步前，不应将本地测试通过理解为可投稿或已上架。也要等包含新注册表的内核和启动器随支持版本发布；旧版本不识别新增字段和 provider。
