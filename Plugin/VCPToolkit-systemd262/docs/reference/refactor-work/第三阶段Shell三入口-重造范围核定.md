# 第三阶段 · "Shell 三入口重造"范围核定（结论：**无需重造**）

> 生成：2026-10-03 ｜ 起因：主审「Shell 三入口重造」
> 性质：**范围核定（更正本人上一轮的错误判断）**
> **本件不改动任何生产代码。**

---

## §0 结论：**Shell 三入口已经是 protocol-v1，不需要重造**

我上一轮把 Shell 列为"未做"，是**判断错误**。实测核定如下。

---

## §1 证据

| # | 事实 | 出处 |
|---|---|---|
| ① | 生产 `taskController.enabled=true` | 插件 `config.env:9` |
| ② | 故 `buildRegistry` 走 `if (controller)` 分支 | `VCPToolkit.js:80` |
| ③ | 该分支用 **`createShellAdapters(controller)`** | `VCPToolkit.js:83` |
| ④ | `shell.js` 为三入口**声明 `resultKind:'protocol-v1'`** | `runtime/adapters/shell.js:174/181/188` |
| ⑤ | **生产实测**：`ShellRun` 返回 `protocolVersion:1` + `data.handle/cursor/commitState` + `task.state` | 本机 HTTP 实测（见下） |

**生产实测样本**：
```json
{ "protocolVersion": 1, "tool": "ShellRun", "status": "success",
  "data": { "handle": "sh-…", "cursor": null, "commitState": "submitted", "records": 1 },
  "meta": { "complete": true },
  "task": { "state": "succeeded", "handle": "sh-…", "termination": "not_requested" } }
```

**⇒ 这正是 C 批（`第二阶段C批执行规格.md`）交付的形态**：`nextAction` 结构化、`task.state` 状态机、诚实取消归因。
**⇒ 它的"重造"在**阶段二 C 批**就已经做完了**，不是第三阶段的待办。

---

## §2 那"剩余"的到底是什么

| 项 | 性质 | 规格怎么定 |
|---|---|---|
| `tools/ShellRun.js`（414 行） | **旧 Shell 路径**，生产**零引用**（死代码） | 《第三阶段执行规格》§0.3 明文：**「不做物理删除」** |
| `Kernel/state-store.js` | 同上（仅旧路径用） | 同上 |
| `VCPToolkit.js` 的 `else` 分支 | 生产**永不执行**（`enabled=true`） | 同上 |
| `createLegacyAdapter` | 仅供**该死分支**使用 | 同上 |

**⇒ 剩下的只是"删除死代码"，而规格**明确列为不做**。**

**为什么不删（研判）**：
1. **它是回退路径**：若 `taskController.enabled` 被改为 `false`（或 controller 装配失败），系统会**自动回落到旧 Shell 路径** —— 删掉就**没有退路**；
2. 删除涉及 `tools/ShellRun.js` + `Kernel/state-store.js` + `VCPToolkit.js` 分支 + `createLegacyAdapter`，**改动面大、收益为 0**（死代码不执行）；
3. 规格已定案，**不应在收口阶段夹带**。

---

## §3 我上一轮的错误

| 我说的 | 实际 |
|---|---|
| "Shell 三入口仍走 `createLegacyAdapter`（本轮范围外）" | ❌ **错**。生产走的是 `createShellAdapters(controller)`，**已是 protocol-v1** |
| 把它列为"未完成项 1" | ❌ 应列为"**已在 C 批完成**" |

**根因**：我只看了 `VCPToolkit.js` 的 `else` 分支（legacy），**没有核对 `config.env:enabled=true` 会让 `if` 分支生效**。**这是我的疏漏。**

---

## §4 所以"四工具重造"的完整口径

| 工具 | protocol-v1 状态 | 何时完成 |
|---|---|---|
| **Search** | ✅ | **第三阶段**（首件） |
| **WriteFile** | ✅ | **第三阶段**（第二件） |
| **ReadFile** | ✅ | **第三阶段**（第三件） |
| **EditFile** | ✅ | **第三阶段**（第四件） |
| **ShellRun / ShellAwait / ShellKill** | ✅ **早已是** | **阶段二 C 批** |

**⇒ 七个入口现在【全部】直产 protocol-v1。** 第三阶段的四件重造，是**把剩下四个从 legacy 桥搬出来**——搬完后，**唯一仍走 `createLegacyAdapter` 的只有那个"生产不可达的 else 分支"**。

---

## §5 待主审裁定

| # | 事项 | 建议 |
|---|---|---|
| 1 | **确认"Shell 三入口无需重造"**（C 批已完成） | **建议确认** |
| 2 | **是否删除死代码**（旧 Shell 路径 + state-store + legacy 分支） | **建议不删**（它是回退路径；规格 §0.3 已定"不做"） |
| 3 | 若确要删：是否保留 `enabled=false` 的回退能力 | 必须主审定 |
| 4 | 收口验收报告 §3 的"未完成项 1" | **应更正为"已在 C 批完成"** |

---

## §6 声明

- §1 全部为**实测 + 读码核实**（含生产 HTTP 实测样本）。
- **本件更正本人上一轮的错误判断**（把已完成项误列为未完成）。
- 不含已执行改动；生产未变。

---

*核定：2026-10-03 ｜ 对象：Shell 三入口 ｜ 状态：**无需重造**，待主审确认*
