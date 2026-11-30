# 测试说明

三个测试文件，按“离真实运行环境多远”分层。全部零依赖，用 Node 内置 `node:test`。

```powershell
npm test              # 全部 52 个用例
npm run test:unit     # 纯函数，最快
npm run test:integration  # 真实 DSH 运行时 + 真实工具包
npm run test:lifecycle    # agent 生命周期事件
npm run test:preview      # 生成两个预设的完整提示词到 test/out/
npm run test:real         # 挂真实 dsh-tool-* 包看分区渲染情况
```

## unit.test.mjs — 纯函数层（26 个）

不加载任何 DSH 包，只测插件自己的三个模块。

| 覆盖点 | 断言 |
|---|---|
| 提示词完整性 | 长度在 20k–30k 之间、13 个 `#` 标题齐全 |
| PTC 改写精确性 | **恰好 6 行不同**、行数不变 |
| PTC 改写方向 | 移除“同一 response 并行”等直调措辞，引入 `ToolCallError`/`Promise.all`/`run_code` |
| 行为规则保留 | 6 条关键句逐字仍在（安全边界、代码风格、Git 规则、emoji） |
| 幂等性 | 两次调用结果相同，且不修改原常量 |
| 锚点失效保护 | 传入缺锚点的 base 会抛 `anchor missing` |
| 13 个工具描述 | 均为非空字符串、确定性输出 |
| 动态内容 | `web_search` 用当前年份、`subagent` 保留路由后缀、shell 描述含沙箱标记 |
| 遮蔽表 | 直调 9 个、PTC 2 个、未知 id 回退 9 个、orderKey 全部合法 |
| apply 契约 | 未知 presetId 抛错、默认走直调、置空 identity、`interpolate: false` |

## integration.test.mjs — 真实运行时（17 个）

**这一层才可信。** 挂载真实的 `dsh-tool-fs`、`dsh-tool-fs-search`、`dsh-tool-bash`、`dsh-tool-web` 和 `dsh-tool-executor-ptc`，走真实的 `dsh-system-prompt` 拼装，用 `bindScopeParent` 造出 preset → agent 的两级 scope 链。

| 覆盖点 | 断言 |
|---|---|
| 提示词落位 | persona 段与源码常量逐字节相等 |
| 两预设差异 | 拼装结果恰好 6 行不同 |
| 遮蔽效果 | 直调预设下所有 `tool:*` 分区文本为空 |
| 部分遮蔽 | PTC 下 `tool:read`/`write`/`edit` 仍可见，两个 web 分区为空 |
| 工具可见性 | 直调暴露真实工具、PTC **只有 `run_code`** |
| PTC 注入 | `tools:ptc-only` 含“唯一可直调”说明、`tools:sdk` 含 `declare const tools` 且 >1500 字符 |
| 直调无 PTC 分区 | `tools:ptc-only` 与 `tools:sdk` 为空 |
| 渲染顺序 | persona(0) < ptc-only(800) < 工具分区 < sdk(5000) |
| 分区唯一性 | 两个拼装结果都无重名分区 |

## lifecycle.test.mjs — 生命周期（9 个）

用 fake context 驱动插件注册的事件处理，验证影子注册的记账。

| 覆盖点 | 断言 |
|---|---|
| 未知预设 | 抛错且**不碰运行时**（分区数为 0） |
| 其他预设的 agent | 不注册任何遮蔽 |
| 直调 agent | 注册 9 个 `tool:*` 遮蔽 |
| PTC agent | 只注册 `tool:web_fetch` + `tool:web_search` |
| 切换预设 | 从 CC 切到 standard 后遮蔽全部移除 |
| agent 销毁 | `agent/disposed` 后遮蔽清零 |
| 双预设共存 | 同一进程两个 presetId 的提示词互不污染 |

## 两个调试脚本（不进 CI）

- **`preview-prompt.mjs`**：把拼装结果写到 `test/out/<preset>.md`，用于人工阅读和 diff。它用常量模拟工具分区，**数字不代表真实环境**，别拿它当结论。
- **`real-tool-sections.mjs`**：挂真实包，打印每个 `tool:*` 分区的渲染状态。用来快速看“哪些分区真的注册了”。

## 环境变量

`DSH_MODULES` 可覆盖 DSH 包路径，默认取 `%APPDATA%/npm/node_modules/@deepseek-ai/dsh/node_modules/`。

## 已知边界

1. **不验证真实 LLM 行为。** 所有测试都停在“拼装出的提示词长什么样”，不验证模型收到后怎么表现。
2. **不覆盖 desktop profile。** Electron 端插件由桌面端独立管理，测试只覆盖 web / tui / headless 共用的 bundle 机制。
3. **stub 服务是简化的。** `fs`/`shell`/`web` 等服务只提供签名，不模拟真实 I/O，因此工具**执行**路径未被覆盖，只覆盖了注册与提示词贡献。
4. **PTC 程序执行未测。** `run_code` 里实际跑 TypeScript 需要 `dsh-ptc-runtime-node` 的完整沙箱，测试只验证它作为唯一可见工具存在。
