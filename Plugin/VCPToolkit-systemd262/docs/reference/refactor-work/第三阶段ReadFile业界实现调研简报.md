# 第三阶段 · ReadFile 业界实现调研简报（对 Agent 设计的文件读取工具）

> 生成：2026-10-03 ｜ 性质：**调研简报（决策输入），非施工规格，非施工授权**。
> 追加章 §6A：**Codex 专项**（应主审追问）；§6B：**本机 `ServerFileOperator` 专项**（应主审追问）。
> 目的：以 GitHub 上主流 **Agent 文件读取工具**的**真实实现**为参照，校准 ReadFile 重造的设计选择。
> 配套：[第三阶段ReadFile重造设计建议书.md](./第三阶段ReadFile重造设计建议书.md)（R-1..R-6 待裁）。
> **本简报不改任何生产代码；其中一项已在生产复现（见 §4 R-7）。**

---

## §0 一句话

业界做法与我们的 R-1/R-3 判断**方向一致**（单次打开、避免硬错、给续接句柄），并**额外暴露了三个可借鉴点**：**截断标记的位置**（尾部散文最易被模型忽略）、**弱模型重复读的显式护栏**、以及**特殊文件（FIFO/设备）不设护栏会永久挂起**——最后一项**我们已实测复现**。

---

## §1 调研对象（真实源码）

| 项目 | 文件 | 取用要点 |
|---|---|---|
| **earendil-works/pi**（**我们 ReadFile 的上游**） | `packages/coding-agent/src/core/tools/read.ts` | offset/limit、`truncateHead`、续读提示、abort 处理 |
| **oh-my-pi**（pi 的分支，**有真实修复**） | `packages/coding-agent/src/tools/read.ts` | **"materialized exactly once"**（单次读尽）、特殊文件护栏、重复读打破、大文件流式 |
| **anthropics/claude-code** | `FileReadTool` + CHANGELOG/issues | **PARTIAL view** 契约、25k token 页上限、2000 行/行 2000 字符默认 |
| **google-gemini/gemini-cli** | `packages/core/src/tools/read-file.ts` + `utils/fileUtils.ts` | `start_line`/`end_line`、集中常量、单行长度上限、PDF/图片分支 |
| **openai/codex** | issues #509/#5913/#6733/#7906 | 输出截断的**head+tail 中间省略**及其对代码的伤害 |
| **NousResearch/hermes-agent** | `tools/file_tools.py` | **双闸（行数+字符）**、**超限不硬错**改"截到最后完整行 + `next_offset`"、设备路径黑名单、行号内容回写守门 |
| **langchain-ai/deepagentsjs** | `libs/deepagents/src/middleware/fs.ts` | "自带截断的工具不参与大结果外置"的策略分层 |
| **winx-code-agent** | `read_files.rs` | **代码 24k / 非代码 8k token 双档**、读并行度上限 |
| **Aider** | `aider/repomap.py` | repo map（结构 vs 内容分离）——**我们已有 `Kernel/repomap.js`** |
| **agentpatterns / agent-loop-detector / ToolCallStormBreaker** | 文档 + 库 | 循环检测模式的通用化 |

---

## §2 横向对照表

| 维度 | 我们（现状） | pi（上游） | oh-my-pi | claude-code | gemini-cli | hermes |
|---|---|---|---|---|---|---|
| 参数 | `path`/`offset`/`limit` | 同 | `path`（含选择器） | `file_path`/offset/limit | `file_path`/`start_line`/`end_line` | `path`/offset/limit |
| 默认上限 | 2000 行 / **50KB**（双闸） | 2000 行 / 50KB | 同（+ 流式大文件） | **2000 行** / 行 2000 字符，整文件 **25k token** | 行数上限 + **单行字符上限** | 行数 **500** + **字符 100k** |
| 超限行为 | **截断** + 续读指针 | 截断 + 续读提示 | 截断 + 续读 + 冲突检测 | v2.1.145 前**硬错**，后改 PARTIAL | 截断 + 提示 | **截断到最后完整行** + `next_offset` |
| 标记位置 | 正文**尾**（续读提示 + `[FILE_HASH]`） | 尾 | 尾/头部头 | **头部 banner `[PARTIAL view …]`** | 提示行 | `hint` 结构化字段 |
| 续接句柄 | `offset=` 文本提示 | 同 | 选择器 `path:A-B` | `offset`/`limit` | `start_line`/`end_line` | `next_offset`（结构化） |
| 协议级不完整信号 | **`meta.complete=false` + `partialReason`** ✅ | 无（只有 details） | 有 details | JSON 字段 | `isTruncated` | `truncated`/`truncated_by` |
| 单次打开 | ❌ **两次**（缺陷①） | ❌ 两次（`readFile` 一次） | ✅ **一次读尽** | — | — | — |
| 特殊文件护栏 | ❌ **无** | ❌ 无 | ✅ `specialFileKind` | — | — | ✅ **设备路径黑名单** |
| 重复读护栏 | ❌（Search 有 N-1，ReadFile 无） | ❌ | ✅ **重复读提示**（观测到 29 次/645k token） | — | — | ✅ StallDetector/RFC |
| 行号前缀 | ❌ 无（仅 `[FILE_HASH]`） | ❌ 无 | 有（可选模式） | ✅ `cat -n` 风格 | — | ✅ `LINE_NUM\|CONTENT` |

---

## §3 与我们的 R-1..R-6 对照结论

| 我们的判断 | 业界证据 | 结论 |
|---|---|---|
| **R-1 两次打开 → 单句柄读尽** | oh-my-pi 注释直言：*"Each used to open the file for itself, so a single ranged read cost up to four opens, three UTF-8 decodes and two CRLF normalization passes over identical content."* | **得到印证**，且业界走得更远（一次缓冲、多视图复用） |
| **R-3 超界应归入参错而非内部错** | claude-code 把"越界"作为**可行动提示**返回；hermes 用 `hint`/错误类型区分 | **得到印证** |
| **超限不硬错、给续接** | claude-code **专程**从"硬错"改成 PARTIAL；hermes 明确"原先是硬拒，逼模型猜 limit，白烧一轮" | 我们**已是**该形态（截断+续读），**保持** |
| **`meta.complete`/`partialReason`** | 业界多数**只**在文本里给提示，**没有**协议级不完整字段 | **我们的结构更强**（结构化优于散文）——**应保留并强调** |
| **R-4 指纹契约** | 业界**无**同类 `[FILE_HASH]` 机制（claude-code/oh-my-pi 走"读后编辑前重读"）；Aider 靠 repo map + 编辑上下文 | 保留（EditFile 乐观锁依赖）；但注意**指纹是采样，非全文**（我们 README 已声明） |

---

## §4 三个**新**洞察（建议纳入裁定）

### R-7（新缺陷，**已在本机生产复现**）特殊文件会导致**永久挂起**

- **业界做法**：oh-my-pi `specialFileKind()` 明确拦截 FIFO/字符设备/块设备/套接字（注释：*"Reading one in-process can block forever (a FIFO, /dev/stdin …) or never end (/dev/zero)"*）；hermes 有**设备路径黑名单**（"reading these hangs the process"）。
- **我方实测（本机，非推测）**：
  ```
  读 FIFO：          6s 超时被杀 → 确认挂起
  读 /dev/zero：     同上
  ```
  （`mkfifo` 夹具 + `readExecute` 直调，`timeout 6` 判定；夹具已清理。）
- **风险等级**：**高**。ReadFile 在宿主进程内执行、**当前无超时护栏**；Agent 一旦读到 FIFO/设备路径，该次工具调用**永不返回**。
- **建议**：重造时加 **`stat` 前置守卫**——非普通文件（非 `isFile()`）即拒，返回 `UNSUPPORTED_CONTENT`（或 `INVALID_ARGUMENT`），文案指明"特殊文件不可读"。**成本极低、收益极高**。

### R-8（可选）截断标记的**位置**

- **业界教训（claude-code #28783）**：把 `[PARTIAL]` 放在**尾部散文**，模型会"把前缀当成整篇、把尾注当评论"**直接忽略**——Anthropic 因此**专门改成头部 banner**。
- **我方现状**：续读提示与 `[FILE_HASH]` 都在**正文尾部**。
- **但**：我们在**协议层**已有 `meta.complete=false` + `partialReason`（结构化、独立字段）——**这比头部 banner 更强**，模型与 harness 都能机器判读。故**不必**照搬头部 banner；建议只**强化工具描述**（manifest/prompt）明确"看到 `complete=false` 必须续读"。
- **建议**：**不改正文形态**（避免破坏既有消费方解析），仅补描述。**待主审定**。

### R-9（可选）弱模型**重复读**护栏

- **业界教训**：oh-my-pi 观测到 *"29 次原样重读同一文件，~645k tokens"*，加"重复读提示"打破循环；hermes 有 `ToolCallStormBreaker`/`StallDetector` 做**机械式**循环检测。
- **与我们的关系**：这正是 Search **S-1「死循环形态」**的同族问题（我们已在 Search 用 N-1 不变量 + 真机 A/B 验证减少圈数）。ReadFile 目前**无**任何重复读护栏。
- **建议**：**本轮不做**（属新功能，超出"重造"范围）；登记为**后续可选**（可复用 Search 的经验）。**待主审定**。

---

## §5 明确**不采纳**的（附理由）

| 项 | 不采纳理由 |
|---|---|
| 改参数名为 `start_line`/`end_line`（gemini 风格） | **契约稳定性优先**：`offset`/`limit` 已对外，改名打断既有调用方（裁定 B：「对外工具名/参数不变」） |
| 行号前缀（`cat -n` 风格，claude-code 风格） | 我方有 `[FILE_HASH]` + `EditFile` 的 `oldText` 精确匹配纪律，行号前缀会**污染正文**、增加转义/解析风险；现约定已足够 |
| codex 的 **head+tail 中间省略** | 对**代码**会丢中间关键逻辑（codex 自身 issue 已认）；ReadFile 是"保头"语义更稳 |
| 引入 repo map 自动注入（aider 风格） | 我方**已有** `Kernel/repomap.js`（符号地图分支，默认关）；不在本件扩张 |
| 大结果外置到文件系统（deepagents 风格） | 属 harness 层能力；我方 runtime 无此设施，且会改变"少调用"公理的成本结构 |

---

## §6 对裁定单的**增量**建议

在原 5 项（R-1..R-5）之外，新增：

| # | 事项 | 建议 |
|---|---|---|
| **6** | **R-7** 特殊文件护栏（FIFO/设备 → 拒读，不挂起） | **做**（低成本高收益，**已复现缺陷**） |
| 7 | R-8 截断标记位置 | **暂不改正文**，仅补工具描述；或维持现状 |
| 8 | R-9 重复读护栏 | **本轮不做**，登记后续 |

---

## §6A 【专项】Codex 到底怎么做文件读取（源码级）

> 追加（2026-10-03）：应主审追问，专查 `openai/codex` 源码。

### 6A.1 结论先行（与直觉相反）

**Codex 没有 `read_file` 工具。** 它读文件 = **让模型发 shell 命令**（`cat` / `sed -n '1,220p'` / `head` / `rg`），编辑 = `apply_patch`（也是**包在 shell 调用里**）。源码/issue 原文：

- issue #4443：*"Codex is unique in this regard because it only exposes one practical tool for getting work done: `shell`. Even `apply_patch` is called via `shell`."*
- 实测观察：读 skill 文件就是 `sed -n '1,220p' ~/.agents/skills/…/SKILL.md`（所以**「220 行」是模型自己选的，不是工具的默认上限**）。
- 佐证：有人**专门**给 Codex 加 `read_file` 工具想省 token，结论是 **"They cost more"**（反而更贵）——说明 Codex 的 shell 就是它的读工具。
- （旁证：`codex-rs/ext/skills/src/tools/read.rs` 有个叫 `read` 的工具，但那是 **skills 包**的分页读取，**不是通用文件读**。）

### 6A.2 它真正的「文件读取」三个部件

| 部件 | 源码 | 做法 |
|---|---|---|
| **① 命令解析回显** | `codex-rs/shell-command/src/parse_command.rs` | 把 `cat f` / `rg --files` 解析成 `ParsedCommand::Read{…}` 用于 UI 展示；**不改变执行**（仍走 shell）。已知坑：文件名含 `$` 会被 shell 插值（issue #4462）。 |
| **② 工具输出截断** | `core/src/truncate.rs` + `utils/string/src/truncate.rs` | **保头保尾、砍中间**：`split_budget` 各 50%；标记 `…N tokens truncated…` / `…N chars truncated…`；token 用 `APPROX_BYTES_PER_TOKEN = 4` **近似**（不真分词）；`formatted_truncate_text` 另加 `Total output lines: …` 前缀。策略 `TruncationPolicy::{Bytes(n), Tokens(n)}`。 |
| **③ 流式输出缓冲** | `core/src/unified_exec/head_tail_buffer.rs` | `HeadTailBuffer`：**流式**保留头 50% + 尾 50%，中间丢弃；`to_bytes_with_omission_marker()` 在**头尾之间**插入省略标记；`omitted_bytes` 计数。 |

### 6A.3 与我们（ReadFile）的关键对照

| 维度 | Codex | 我们 | 启示 |
|---|---|---|---|
| 有无专用读工具 | ❌ 无（shell `cat`/`sed`） | ✅ 有 | 我们**更可控**：无 shell 转义坑、可判类型、可给结构化信号 |
| 截断策略 | **头尾**（砍中间） | **保头**（砍尾） | 读**代码**时，头尾各半会把中间关键逻辑挖掉（codex 自认）；**保头 + offset 续读**更适合代码 |
| 截断预算单位 | **token**（近似）/ bytes | bytes（50KB）+ 行（2000） | 我方是**字节双闸**，对多语言/宽字符安全；codex 的 4:1 近似 token 对 CJK 会偏差大 |
| 省略标记 | 头尾**之间**插 `…N tokens truncated…` | 尾注续读提示 | codex 把标记放**中间**（结构上比纯尾部好），但仍是**正文内**；我方有**协议级** `complete=false` 更硬 |
| 分页句柄 | 无（靠模型重发 `sed -n`） | `offset=` 续读提示 | 我们有显式句柄；codex 依赖模型自己会写 `sed` |
| 单次打开 | 每次 `cat` 一个进程 | ❌ 我们**两次打开**（R-1） | 与 codex 无关；R-1 仍需修 |
| 特殊文件 | `cat` FIFO 会挂（同 shell 语义） | ❌ 我们会挂（**R-7 已复现**） | codex 同样没护栏；但**我们该有**（工具化就该守住） |
| 行号 | 无（`cat` 无行号） | 无 | 一致 |
| 同步快照 | 无 | `[FILE_HASH]` | 我方独有 |

### 6A.4 从 Codex 值得借的三点

1. **省略标记放在「被省略处」**（头尾之间），而非只放尾部——比纯尾注更难被模型忽略；我方已有协议字段，**可选**在 `output` 里把省略点写清楚。
2. **`Total output lines: N` 前缀**：codex 在截断结果**开头**给总行数，帮助模型判断「还差多少」。我方 `totalLines` 只在 `data` 里，**output 正文里没有**——可考虑加。
3. **流式头尾缓冲**（`HeadTailBuffer`）：对我们的 **ShellRun**（保尾）比对 ReadFile 更有借鉴价值——登记为 Shell 的参考。

### 6A.5 从 Codex **明确不采纳**的

- **砍中间**做文件读取（对代码有害，codex 自身 issue 已认；我方保头更适合读码）；
- **用 token 近似=4 字节**（对中文偏差大；我方字节口径更稳）；
- **不发专用工具、让模型自己写 `sed`**（我们已决定「造新工具」，不回头）。

---

## §6B 【专项】本机 `ServerFileOperator`（Plugin/FileOperator）是怎么做的

> 追加（2026-10-03）：应主审追问。对象：`/opt/VCPToolBox/Plugin/FileOperator/`（插件名 **ServerFileOperator** v1.0.1，`FileOperator.js` **1963 行 / 69KB**，19 个 command）。

### 6B.1 它比我们的 ReadFile 大得多

| | 我们 `ReadFile` | `ServerFileOperator` |
|---|---|---|
| 职责 | 只读文件 | **读写删移拷列搜 + diff + 下载 + Canvas**（19 command） |
| 行数 | ~250 | **1963** |
| 读文件 | 纯文本 + 二进制拦截 | 纯文本 + **PDF/docx/xlsx/csv 自动提文** + **图片/音频/视频 → base64 data-URI** |
| 行选择 | `offset`/`limit`（数字） | **`lines` 字符串语法：`200` / `100-200` / `head:N` / `tail:N`** |
| 写完自检 | ❌ | ✅ `CodeValidator`（写完 JS/TS 语法校验） |
| 截断 | ✅ 字节+行双闸 | ❌ **无**（只有 20MB 整文件硬上限） |

### 6B.2 值得学的 5 点

1. **`lines` 语法**（`head:50` / `tail:50` / `100-200` / `50`）——比 `offset`+`limit` 两个数字**更省认知**：问“尾 50 行”一个字段搞定。与我方 Search 的 **`nextAction`**、Codex 的 `sed -n '1,220p'` 同属“**让续读意图直接可表达**”。
2. **写完自动跑语法校验**（`CodeValidator`）——写代代码类文件后立即回吐语法错。**呼应我方 Search S-2 / N-1**：让错误**更早可归因**。
3. **单一 `stat` + 单一 `readFile`**（无我们 R-1 的双句柄窗口）。
4. **生成格式自带进度**（“已读取 x，行范围 a-b/共 N 行”）——**呼应 Codex 的 `Total output lines: N` 前缀**（§6A.4）。
5. **行选择前归一 CRLF**（`applyLineSelection` 行尾检测 + 转换）。

### 6B.3 它不如我们的地方

1. **无截断/无完整性信号**：大文件要么 20MB 内全吐（可能与出上下文），要么直接报错；**没有** `complete=false`/续读句柄（claude-code 专程“从硬错改 PARTIAL”就是为了解决这个）。
2. **写完自动改写文件名**（“已有 file.txt → 自动创建 file(1).txt”）——对 Agent **意外且危险**（Agent 以为改了 A，实际改了 B）。
3. **越界判定用 `startsWith` 无路径分隔符**（§6B.4）。
4. **写路径非原子**（与 nous EditFile 同类）。
5. **配置项徒有其名**：`config.env` 声明了 `CREATE_BACKUPS` / `BACKUP_DIRECTORY` / `REQUIRE_CONFIRMATION` / `WEBSOCKET_PORT`，**代码里 0 次引用**（我逐项 grep 计数）——“宣称有备份”但**从未落地**，是“假配置”而非“有备份”。

### 6B.4 ⚠️ 重大发现：**它的沙箱根解析成了 `/`（整个文件系统）**

**实测（本机，未改任何文件）**：
```
config.env:  ALLOWED_DIRECTORIES=../..
服务 cwd:    /opt/VCPToolBox          # 实测 /proc/<MainPID>/cwd
path.resolve:  ../..  →  【 / 】        # path.resolve 按 process.cwd() 解析，不是插件目录！
判定:          /etc/shadow           → ALLOW（全权限，含 DeleteFile）
               /root/.ssh/id_rsa     → ALLOW
               /opt/VCPToolBox/server.js → ALLOW
```

**两个层叠缺陷**：
1. **相对路径基准错**：配置意图像是“VCPToolBox 根”，但 `path.resolve('../..')` 锚在 **`process.cwd()`**（=`/opt/VCPToolBox`）→ 得 **`/`**；即便锚在插件目录也只得 `/opt/VCPToolBox/Plugin`。两者**都不是**预期根，结果变成 **整个文件系统**。
2. **`startsWith` 无分隔符**：`/opt/VCPToolBox-BACKUP` 会被判为在 `/opt/VCPToolBox` 内（同类漏洞，我方 `Kernel/path-utils.js` 已用 `base + path.sep` 避开）。

**影响**：该插件**已可加载**（依赖 `glob`/`mammoth`/`exceljs`/`pdf-parse`/`axios`/`dotenv` 均就绪，实测全部 `OK`；仅可选 `chardet` 缺失，会退化）→若被 Agent 调用，**等于对全盘开放读写删**。
**建议**：交主审定如何处理（**降级为只读** / **收窄 `ALLOWED_DIRECTORIES` 为绝对路径** / **暂不启用**）。**不属本次 ReadFile 重造范围**，仅登记报警。

### 6B.5 对照表（三方）

| 维度 | 我们 `ReadFile` | Codex | `ServerFileOperator` |
|---|---|---|---|
| 专用读工具 | ✅ | ❌（shell） | ✅ |
| 多格式提取 | ❌（二进制拦截） | 部分（view_image） | ✅ PDF/docx/xlsx/多媒体 |
| 行选择 | offset/limit | 模型自写 `sed` | **`lines` 字符串语法** |
| 截断 | ✅ 双闸 | 头尾砍中 | ❌ 仅 20MB 硬上限 |
| 完整性信号 | ✅ **`complete`/`partialReason`** | 中间标记 | ❌ |
| 续读句柄 | ✅ `offset=` | ❌ | ✅ 行范围回吐 |
| 语法自检 | ❌ | `apply_patch` | ✅ **`CodeValidator`** |
| 单次打开 | ❌ **两次（R-1）** | n/a | ✅ 一次 |
| 定名/覆写安全 | 默认不覆写 + HITL | apply_patch | ❌ **静默改名** |
| 沙箱 | ✅ 逃逸 `INVALID_ARGUMENT` | 工作区校验 | ❌ **根解析成 `/`** |

---

## §7 声明

- 本简报的"业界做法"均来自**上述真实仓库源码/issue 原文**（§1 列明文件）；**未外推**未读到证据的结论。
- **R-7 为我方实测复现**（本机，非仅引用业界）；夹具已清理，生产未改。
- 未验证项：未测超大文件（>1GB）行为；未测 `VCPToolkitMapEnabled=true` 路径；未评估业界"读并行度上限"是否适用于我方（我方单文件串行）。
- **未自定案**：R-7/R-8/R-9 全部待主审裁定。

---

*调研：2026-10-03 ｜ 对象：ReadFile（R7 第三件）｜ 状态：决策输入，待主审裁定*
