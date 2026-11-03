# Agent

An agent that sits in a ComfyUI sidebar, reads the graph you actually have open, and
writes prompts for the model that graph actually runs.

The chat panel and its brain are maintained in the author's [comfyui-mcp fork][mcp]
and [panel fork][panel] (upstream MIT). This package adds
the parts that pack cannot ship: a launch button, one place for your API keys, standing
rules the agent follows on every turn, and an **Apply** button that puts a reply into a
node instead of letting the agent edit your canvas behind your back.

[mcp]: https://github.com/Lindemellis/comfyui-mcp
[panel]: https://github.com/Lindemellis/comfyui-mcp-panel

## Setup

1. Install the panel fork (`comfyui-mcp-panel`) into `custom_nodes/` and build the
   orchestrator fork. Point `XYZ_AGENT_ENTRY` at its `dist/index.js`, or configure
   that exact file through `POST /xyz/agent/entry`. The launcher intentionally does
   not guess machine-specific paths.
2. Put your provider keys in **`~/.pi/agent/auth.json`**, one entry each:

   ```json
   {
     "google":        { "type": "api_key", "key": "…" },
     "zai":           { "type": "api_key", "key": "…" },
     "moonshotai-cn": { "type": "api_key", "key": "…" },
     "dashscope":     { "type": "api_key", "key": "…" }
   }
   ```

   That is the **only** key store. Everything the orchestrator needs is derived from
   it, under whatever variable name each backend expects.
3. Open **Agent** in the ComfyUI sidebar and press **启动并连接**. It waits for the
   bridge, then requests connection through the panel's existing state machine.
4. Open **规则与预设** in the same sidebar to select an additional prompt preset,
   toggle it, inspect the standing-rules status or read the service log. Advanced
   configuration remains available there; XYZ Tools is a compatibility entry.

The 2026-11-01 local merge uses upstream `comfyui-mcp` `5bfe534` (0.52.206 plus
unreleased fixes) and panel `54603d5` (0.15.184 plus unreleased fixes). It preserves
the local skill hints, notes, image delivery and node-mention enhancements. The
XYZ launcher emits a `cmcp:connect-request` integration event handled by the panel's
connection flow. Both forks use `codex/sync-upstream-20261101` locally;
this does not imply that these merges have been pushed to GitHub.

Updating XYZNodes alone does not install or publish either external fork or its
bundled skills. One-click connection requires a panel that handles this event;
with an older panel, start the service here and use its **Connect** button.

The WebSocket default is now **9199**. For the existing Pi setup the launcher
separately pins its HTTP canvas MCP to **9181**, preserving the configured
`http://127.0.0.1:9181/current` address. Explicit environment overrides still win.
Restart ComfyUI and hard-refresh after updating the launcher and panel together.

## 模型与 PLV4 技能（2026-11-01 更新）

本机独立后台 `E:/AI/forks/comfyui-mcp` 内置新增四项；它们不随 XYZNodes 仓库分发：

- `qwen-image-2-1`：2.1 / Turbo 的加载、采样区别、RGBA、参考图编辑和官方扩写规范。
- `moss-image`：Base / SFT 的原生 ComfyUI 加载、采样基线和 PLV4 接线。
- `moss-image-prompt-enhancer`：OpenMOSS 官方 skill 的本地适配；保留原版 Layout 编译脚本与 Apache 许可。
- `xyz-plv4`：当前 Document v2、四输出、Class Pool、Public / Private、MOSS 输出与局部扩写、V3 兼容边界。

Qwen 2.1 官方仓库提供扩写代码 / 系统提示词，本地 skill 据此编写；MOSS 官方确有同名 skill。
用户提供的 MOSS Word 文档已与官方内容交叉核对，不将文件名当作额外模型或推理参数依据。
旧 `qwen-txt2img` / `qwen-image-edit` 保留为 2512 / 2511 专用，模型识别优先选新版；Qwen 编码器本身不会被当作旧版 Qwen 图像模型的证据。

通过 `list_packs` 的 `skill_list` / `skill_read` 使用。新增可选 `resource` 参数可读取技能的参考文件，例如：

```json
{"action":"skill_read","name":"xyz-plv4","resource":"references/document-api.md"}
```

资源读取限制在该技能的真实目录内，拒绝越界路径、链接逃逸和超过256 KiB的文件；读取脚本不会执行它。实际 stdio MCP 验证可发现49项技能，四项新技能和参考文件均可读取。新工具参数和匹配逻辑从下一次启动 Agent 后台加载，模型与密钥配置保持原样。

## DeepSeek 接入方式（2026-11-01）

本轮保留现有 Pi / 模型配置和所有个人 Pi 文件，不自动切换主力。

| 接入 | 在本插件中的路径 | 适用情况 |
|---|---|---|
| 官方 API 直连 | `custom` backend，`https://api.deepseek.com/v1`，模型 `deepseek-flash` | 专注 ComfyUI，减少 Pi 子进程和 MCP 适配层；推荐作为之后的主力候选 |
| Pi + DeepSeek | 当前 `pi` backend 与现有 Pi provider/MCP 配置 | 继续使用 Pi 的会话、扩展与已有工具配置 |
| OpenRouter / 自有兼容代理 | `openrouter` 或 `custom` backend | 已有代理账户或需要其他路由；模型 ID、价格和多模态支持以该服务为准 |
| 其他 Agent + MCP | 外部 Agent 连接当前 MCP/画布 HTTP bridge | 使用另一套聊天界面；不是面板内自动多出一个 provider |

以下为 2026-11-01 接入核对记录，不代表持续更新的模型目录。当时官方推荐 `deepseek-flash`，旧 `deepseek-v4-flash` 和
`deepseek-v4-flash-vision-exp` 是兼容别名，原模型已经退役。新版 Flash 支持图片与
工具调用；不能据此承诺原生视频输入。直连路径已补齐 `reasoning_content` 的流式
显示与跨工具回合/跨用户回合回传，避免 thinking 模式工具调用收到 400。兼容验证
使用模拟服务，不代表本轮进行了真实收费模型调用。

参考：[官方模型与接入](https://api-docs.deepseek.com/quick_start/agent_integrations/)、
[思考与工具调用](https://api-docs.deepseek.com/guides/thinking_mode/)、
[图像输入](https://api-docs.deepseek.com/guides/vision/)。

## The launcher window

- **Custom lane 端点** — pick a provider (Gemini / Kimi / GLM / Qwen / DeepSeek), pick
  a model from the list the endpoint really serves, press 切换. It rewrites the
  configuration and restarts the orchestrator for you. Providers with no key in
  `auth.json` are shown greyed out rather than hidden, so a missing key looks like a
  missing key.
- **破限提示词常驻** — a switch plus a picker over `agent_data/unlock/*.md`. One file
  per note; the dropdown shows each file's first heading. Takes effect on the next
  message, no restart.
- **常驻规则** — `agent_data/house_rules.md`, always on. Edit it freely; it is re-read
  every turn.

## What the agent will and will not do

The standing rules are not decoration — they are what make the thing usable:

- **Your canvas is read-only unless you ask for a change.** Asked for a prompt, it
  hands you the text; it does not install it.
- **It reads the model's skill before writing that model's prompt.** Anima gets tags,
  Krea 2 gets prose, MiniMax H3 gets its structured fields, and a CharacterSheet LoRA
  gets its fixed template — because each of those is written down, not remembered.
- **Bypassed and muted nodes do not run**, and it is told to check before naming the
  model a graph uses.
- **It reads pictures without touching the graph** — a `@node:` mention, a LoadImage's
  filename, or an `XYZ Cache Slot Read`'s file on disk. It is told not to add a preview
  node to see something.

## Getting a reply into a node

Every code block the agent prints gets a small bar underneath: a dropdown of every text
widget on the canvas, and **Apply →**. Right-click a node → *📌 设为 Agent 默认输出端*
to pre-select one; the per-block dropdown still overrides it.

## Files

| Path | What |
|---|---|
| `launcher.py` | Finds and starts the orchestrator; turns `auth.json` into its environment |
| `routes.py` | `/xyz/agent/{status,start,log,unlock,providers,models,provider}` |
| `house_rules.default.md` | Shipped copy of the standing rules, seeded into `agent_data/` on first run |
| `../js/xyz_agent_launcher.js` | The launcher window |
| `../js/agent/sidebar_controls.js` | Service start/connect, rules and presets inside the Agent sidebar |
| `../js/xyz_agent_output.js` | The per-code-block target picker + Apply |

`agent_data/` (gitignored) holds this machine's settings, the active content note, and
the orchestrator log.

## Notes

- All `/xyz/agent/*` control routes accept loopback requests only. Arbitrary
  per-request environment injection is rejected, and process-control environment
  variables such as `NODE_OPTIONS`, `PATH` and preload variables are filtered.

- **Model capability is per model, and worth checking.** Vision and tool-calling do not
  come together: `qwen-vl-max` sees but cannot call tools; `qwen3.7-max` refuses images;
  `glm-4.1v-thinking-flash` sees and never emits a tool call. Anything that cannot call
  tools is useless here — the agent lives on them.
- **An endpoint's model list is not always complete.** Z.AI serves `glm-4.6v` and
  `glm-4.5v` without listing them; the provider preset names them explicitly so the
  picker can offer them.
- **Keys are region-bound.** A Moonshot key from the China console 401s on the
  international host and vice versa; same for Qwen (qwencloud.com issues keys for the
  `-intl` endpoint). The presets carry the right host for each.
