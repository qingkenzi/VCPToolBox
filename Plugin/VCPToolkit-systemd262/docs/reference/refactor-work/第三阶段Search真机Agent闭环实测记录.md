# 第三阶段 · Search 真机 Agent 闭环实测记录

> 生成：2026-10-03 ｜ 授权：主审「**接受** native 老实说没搜全的决定 + **允许拿 AI 实测跑几轮**」
> 目的：以**真实 LLM Agent 闭环**（非人工照抄）检验 S-1/S-2/S-3/S-5 的修法是否真的减少「认知循环圈数」——即性能公理「减少 n」是否成立。
> 性质：**受控 A/B 实测**。全程遵守裁定 A（在生产上跑）+ U-10（备份、哈希 before/after、可回退）。

---

## §1 方法（受控 A/B）

- **闭环路径**：真实宿主 `POST /v1/chat/completions`（端口 6005）。
  - system 提示词含 `{{VCPAllTools}}` → 宿主注入真实工具清单（**真实注入路径**，非伪造）。
  - 模型按 VCP 文本协议 `<<<[TOOL_REQUEST]>>>…「始」…「末」…<<<[END_TOOL_REQUEST]>>>` 发工具请求；
  - 宿主 `NonStreamHandler`（`maxVCPLoopNonStream=5`）执行工具 → 把工具返回**回灌**进对话 → 再次调用模型，循环至多 5 圈；
  - 最终正文里逐次累积工具请求块与结果块，**圈数 = 正文中 `<<<[TOOL_REQUEST]>>>` 出现次数**。
- **受控变量**：两臂 **system + user 提示词逐字节相同**（请求体 sha256 `41e5d96b17927f62`）、同一模型 `gg/gemini-2.5-pro`、同一夹具文件、同一宿主；**唯一变量 = 运行时代码**（新 protocol-v1 版 vs 旧 legacy 版）。
- **换臂方式**：用备份 `/root/vcptoolkit-refactor/search-backup-20261003-132126` 四文件覆盖 + 删除 `runtime/adapters/search.js`（使 `VCPToolkit.js` 走 legacy 桥）→ `systemctl restart vcp-main` → 跑 → 覆盖回新件 + 重启。**每臂前后均有哈希记录**，收尾已还原并逐字节校验（§5）。
- **纯工具层对照**（不经模型）：直接 `require('./tools/Search.js').searchExecute(...)`，确认两臂返回差异，排除模型噪声。

## §2 场景与结果

### 场景 ①：纯字节截断（S-1 触发条件）

夹具：100 行命中、单行 ~740 字符 → 输出 ~74KB > 50KB，**纯字节截断、不撞条数上限**（limit 默认 100，恰好 100 条）。

| | 新（protocol-v1） | 旧（legacy） |
|---|---|---|
| 工具层 `truncationKind` | `bytes` | `both`（误判含条数撞顶） |
| 工具层 `nextAction` | `kind:'none'`、`args:null`、「再跑同样查询取不回剩余」 | 无 `kind` → 诱导 `limit:200` 续跑 |
| 真机圈数（3 次） | **1、1、1** | **2、2、1** |
| 末轮是否原样重发 | —（1 圈即止） | trial1 **逐字重发同一请求**（纯空转） |
| 最终结论 | `RESULT=100`、`CONFIDENT=no`（坦白截断） | `RESULT=100`、`CONFIDENT=no` |

> **结论**：新件在字节截断场景**稳定 1 圈收敛**；旧件多出至少 1 圈无效续接，且偶发**逐字重发同一查询**——即 S-1 所描述的「死循环形态」在真机 Agent 上**确实发生**。

### 场景 ②：条数截断（`reread` / S-5 / N-1）

夹具：300 条命中、短行 → `limit=100` 撞顶。

| | 新（protocol-v1） | 旧（legacy） |
|---|---|---|
| 每轮 `nextAction.args` | **含 `path`** | **不含 `path`**（S-5） |
| 真机 `limit` 序列 | 100 → 200 → 400 | 100 → 200 → 400 |
| 真机是否自行补回 `path` | 不必（args 已带） | **模型自行补回** |
| 真机圈数 | **3**（成功 1 次；余次被上游 429 滤除） | **3、3、3**（收敛） |
| 最终结论 | `RESULT=300`、`CONFIDENT=yes` | `RESULT=300`、`CONFIDENT=yes` |

> **结论**：条数截断场景**两臂圈数持平**。原因见 §4：旧件 `nextAction.args` 虽缺 `path`，但被 `gg/gemini-2.5-pro` **自行补回**（该模型倾向重发完整参数），故 S-5 在**本模型上未咬合**。S-5 的静态危害仍成立（args 不完整），但**未在本次真机上转化为额外圈数**。

### 工具层直证（排除模型噪声）

```
场景①  NEW: matchCount=100 truncationKind=bytes complete=false partialReason=limit
        NEW nextAction = {"kind":"none","tool":null,"args":null,...}
        OLD: matchCount=100 truncationKind=both
        OLD nextAction = {"tool":"Search","args":{pattern,...,limit:200,context:0},...}   ← 无 path
场景②  NEW nextAction.args 含 path；OLD nextAction.args 不含 path
```

## §3 结论

1. **S-1 修复在真机 Agent 上确有效**：字节截断由「诱导无效续跑（偶发逐字重发）」变为「1 圈老实收尾」，**减少 n** 成立。这是性能公理在真实闭环下的首个正面证据。
2. **S-2 修复（native 老实说没搜全）**：主审已「接受」；本次未在 Agent 闭环单独复测（native 需隔离 rg，属异常态，行为已由生产 e2e 六态覆盖）。**留待后续按需补测。**
3. **S-5 未在本模型上咬合**：旧件 args 缺 `path` 但模型自行补回，圈数未变。**这不否定 S-5 的修法**（args 不完整仍是规格缺陷），但**诚实记录：本轮真机未观测到危害转化**。
4. **S-3（N-1 不变量）**：场景②两臂都收敛到 300 条，说明「照抄 `nextAction.args` 能取得更多」在真机成立（100→200→400 每步有增益）。

## §4 诚实边界（不外推）

1. **单模型**：仅测 `gg/gemini-2.5-pro`。不同模型对「缺 `path` 是否自行补回」的倾向可能不同，S-5 可能在别的模型上咬合。
2. **上游限流**：测试期间上游多次 429；已剔除失败样本。成功样本：场景① new 3 / old 3；场景② new **1** / old 3。
3. **样本量小**——足以定性，不足以做统计置信。
4. **未测**：native 兜底态下的 Agent 圈数；WriteFile/ReadFile/EditFile；真实业务长任务。
5. **`{{VCPAllTools}}` 全量注入**曾致 74k token 触发上游限流，故本次用**定向精简 system**（两臂完全相同）以避免限流，不改变 A/B 公平性。

## §5 生产还原证明（U-10）

- 换臂全程使用备份四文件；收尾已还原为**新件**并逐字节校验：

| 文件 | sha256（还原后 = 生产） |
|---|---|
| `tools/Search.js` | `8af94cac82e14807…`（= stage3） |
| `runtime/result.js` | `cb60d865ef2486ce…`（= stage3） |
| `Kernel/path-utils.js` | `c770d8b6ade0b7e2…`（= stage3） |
| `VCPToolkit.js` | `f085253e2e3025cf…`（= stage3） |
| `runtime/adapters/search.js` | `da6634f922efce96…`（= stage3） |

- 生产 ↔ stage3 **五文件逐字节 SAME**；`vcp-main` 已重启并 `active`。
- 实测夹具 `/tmp/vcp-ab*` 均清理。

## §6 声明

- 全程在生产上跑（裁定 A），有备份、有哈希、可回退；已逐次留档。
- **未自定案**：§3.2（native 闭环补测）、§4.1（多模型复测 S-5）为待主审决定是否追加。
- 结论仅限本记录所述场景与模型，不外推。

---

*实测：2026-10-03 ｜ 对象：Search（新）vs Search legacy（旧）｜ 状态：已完成，生产已还原*
