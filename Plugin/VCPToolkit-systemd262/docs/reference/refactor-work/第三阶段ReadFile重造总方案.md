# 第三阶段 · ReadFile 重造总方案（集各方大成 · 待主审裁定）

> 生成：2026-10-03 ｜ 性质：**设计方案（决策稿），非施工规格，非施工授权**。裁定后另行出《ReadFile 执行规格》冻结。
> 输入来源：我方现状 + 上游 `pi` + `oh-my-pi` + `claude-code` + `gemini-cli` + `codex` + `hermes-agent` + `deepagents` + `aider` + 本机 `ServerFileOperator`。
> 配套：[设计建议书](./第三阶段ReadFile重造设计建议书.md)（R-1..R-6）· [业界调研简报](./第三阶段ReadFile业界实现调研简报.md)（§6A Codex / §6B ServerFileOperator）。
> 纪律：对外**工具名/参数不变**（裁定 B）；对内直产 **protocol-v1**；U-10 哈希留档；未验证项如实登记。
> **本文不改动任何生产代码。**

---

## §0 设计原则（从各方提炼的共识）

1. **一次读尽，一次成型**——同一份字节只取一次（`oh-my-pi` 原话：*"each used to open the file for itself… four opens, three UTF-8 decodes, two CRLF passes over identical content"*）。
2. **永不硬错——给能用的前缀 + 结构化不完整信号 + 续接句柄**（`claude-code` v2.1.145 专程从硬错改为此；`hermes` 同）。
3. **完整性信号放「结构位」而非正文散文**（`claude-code` #28783 教训：尾部 `[PARTIAL]` 会被模型当评论忽略；`codex` 把标记插在**头尾之间**）。
4. **续读意图要可直接表达**（`codex` 靠模型自写 `sed -n '1,220p'`；`ServerFileOperator` 用 `lines:"head:50"`；我方用 `offset=`——**三种都在降低续读的认知成本**）。
5. **守住边界**：非普通文件、越界路径、符号链接逃逸——**读之前就拦**（`oh-my-pi`/`hermes` 有特殊文件护栏；`gemini-cli`/`codex` 用 `realpath` 做包含性校验）。

---

## §1 「大成」来源矩阵（每一项取自谁）

> **大成 = 逐项取该问题上做得最好的那一方**，不是照抄任何一家。

| 设计项 | 采用方案 | 主要出处 | 我方增量 |
|---|---|---|---|
| 单次读尽（消除双句柄窗口） | 单 `open` → 读尽 → 多视图复用 | **oh-my-pi** | 同时修掉 O_NOATIME 被抵消 |
| 特殊文件护栏 | `stat` 前置：非 `isFile()` 拒读 | **oh-my-pi** + **hermes** | 我方**实测复现**了挂起（R-7） |
| 符号链接逃逸收口 | `realpath` 后做包含性校验 | **gemini-cli** / **codex** | 我方**实测复现**了逃逸（R-10） |
| 超限不硬错 | 返回前缀 + 信号 + 句柄 | **claude-code** v2.1.145 | 我方已是此形态 |
| 完整性信号在结构位 | `meta.complete`/`partialReason`（协议字段） | 我方 | **比业界更强**（多数只在文本里提示） |
| 截断标记位置 | 正文**开头**给出省略点/总量 | **codex**（中间插标记）+ `Total output lines: N` | 我方补「已知总行数」 |
| 行选择语法糖 | 保留 `offset`/`limit`，**新增** `lines` 语法（`N`/`M-N`/`head:N`/`tail:N`） | **ServerFileOperator** | 兼容旧调用方，纯增量 |
| 读后语法自检（仅代码文件） | **可选**，`CodeValidator` 思路 | **ServerFileOperator** | 需先定「是否引入」 |
| 写完自检/指纹 | **保留** `[FILE_HASH]`/`baseHash` | 我方（EditFile 乐观锁对称） | 业界无同类 |
| 符号地图 | **保留**（默认关） | 我方 + **aider** repomap | 不动 |
| 错误可归因 | 入参错 `INVALID_ARGUMENT`；越界/目录 `NOT_FOUND` | **claude-code** / **hermes** | 我方 R-3 修法 |
| 输出截断单位 | **字节**双闸（不用 token 近似） | 我方 | codex 的 4B≈1token 对 CJK 偏差大 |
| 截断策略 | **保头**（不砍中间） | 我方 | codex 砍中间对代码有害（其 issue 自认） |

---

## §2 目标契约

### 2.1 输入（**对外兼容 + 纯增量**）

| 参数 | 类型 | 必填 | 变更 |
|---|---|---|---|
| `path` | string | ✅ | 不变 |
| `offset` | 正整数 | ✖ | 不变（1-based） |
| `limit` | 正整数 | ✖ | 不变 |
| **`lines`** | string | ✖ | **新增（语法糖）**：`"200"`（第200行）/ `"100-200"` / `"head:50"` / `"tail:50"`；**与 `offset`/`limit` 同时给出时以显式 `offset`/`limit` 为准**（或反之——需裁定，见 §6-4） |

### 2.2 输出（protocol-v1）

```js
{
  protocolVersion: 1,
  status: 'success' | 'error',
  output: '<正文：可选头部进度行 + 内容 + [FILE_HASH] 尾注>',
  data: {
    totalLines, outputLines,
    truncated?, truncationKind?,          // matches|bytes|lines|window|both
    size, mtime, mode, baseHash,          // 保留现值
    nextAction?,                           // 见 §3.4（N-1 不变量）
    ...(符号地图启用时的 map* 字段)        // 保留
  },
  meta: { complete: <bool>, partialReason?: 'limit' }
}
```

### 2.3 错误码（**可归因**）

| 情形 | 码 |
|---|---|
| 参数缺失/类型错/非法 offset/limit | `INVALID_ARGUMENT` |
| offset 越界（> 文件行数） | **`INVALID_ARGUMENT`**（R-3 修：现为 `INTERNAL_ERROR`） |
| 沙箱逃逸（相对路径逃出根） | `INVALID_ARGUMENT`（已对） |
| **符号链接逃逸**（realpath 后越界） | **`INVALID_ARGUMENT`**（R-10 新） |
| 非普通文件（FIFO/设备/套接字/目录） | **`UNSUPPORTED_CONTENT`**（R-7 新；目录归 `NOT_FOUND`） |
| 路径不存在 | `NOT_FOUND` |
| 二进制/非 UTF-8 | `UNSUPPORTED_CONTENT`（已对） |
| 取消 | `CANCELLED`（runtime 填） |

---

## §3 核心机制设计（逐项）

### 3.1 单次读尽（R-1）

- **一次 `open(O_RDONLY|O_NOATIME)`** → `fstat` → 读尽字节 → **从同一份 buffer 派生**：二进制探测 / 指纹 / 行窗口 / 符号地图输入。
- 窗口期归零：指纹与正文**必然同版本**；`O_NOATIME` 真正生效（不再被第二次普通打开抵消）。
- 内存：**不新增**（现状本就全量读入）。
- 降级：`ENOATIME` → 普通 `open`（保留现有 stderr 日志）。

### 3.2 特殊文件护栏（R-7，**已复现挂起**）

- 读完 `fstat` 后（或 `stat` 前置）：**非 `isFile()`** → 立即拒：
  - FIFO/字符设备/块设备/套接字 → `UNSUPPORTED_CONTENT`（文案："特殊文件不可读，避免永久阻塞"）
  - 目录 → `NOT_FOUND`
- 出处：`oh-my-pi` `specialFileKind()`、`hermes` 设备路径黑名单。

### 3.3 符号链接收口（R-10，**已复现逃逸**）

- **现状缺陷**：`resolveToCwd` 只做**词法**检查。实测：沙箱内 `ln -s /etc/…` → 跟随读出外部内容。
- **修法**：`resolveToCwd` 之后对**含链接路径**做 `realpath`，再验包含性；`realpath` 结果必须仍落在 base 内，否则 `INVALID_ARGUMENT`。
  - 注意：绝对路径按既定策略**不做根约束**（manifest 已声明）——本项只约束**相对路径逃逸**与**链接逃逸**。
- 出处：`gemini-cli` `resolveToRealPath` + `validatePathAccess`；`codex` 工作区包含性校验。

### 3.4 截断与完整性信号（业界大成）

- **不硬错**：超限返回**前缀**（已是我方现状）。
- **`meta.complete=false` + `partialReason='limit'`**（我方已有，**强于**业界纯文本提示）——**保留并强化**。
- **`truncationKind`** 细分：`window`（用户窗口未读到尾）/`bytes`/`lines`/`both`（已收敛于 `Kernel/truncate.js`，唯一事实源）。
- **`nextAction`（N-1 不变量，沿用 Search 成果）**：仅当「照抄执行确能取更多」才给：
  - 窗口未读完 → `{kind:'reread', tool:'ReadFile', args:{path, offset:<下一行>, limit}, resubmitAllowed:true, hint}`
  - 末行超字节闸（`firstLineExceedsLimit`）→ `{kind:'none', …, hint:'用 ShellRun sed 兜底'}`（**不给无效 reread**——与 Search S-1 同纪律）
  - **`args` 必含 `path`**（Search S-5 的同类纪律）

### 3.5 行选择语法糖（学 `ServerFileOperator`）

- 新增 `lines` 字符串参数（见 §2.1）；解析失败 → `INVALID_ARGUMENT`。
- **纯增量**：`offset`/`limit` 语义不变，旧调用方零影响。
- `head:N`/`tail:N` 直接回答「看开头/结尾 N 行」——比 `offset+limit` 更省认知（对应纲领「减少 n」）。

### 3.6 正文头进度提示（学 `codex` + `ServerFileOperator`）

- 截断时，正文**开头**加一行（结构位，非尾部散文）：
  `[SHOWING lines <a>-<b> of <totalLines> — truncated (<kind>); continue with offset=<next>]`
- 保留 `[FILE_HASH]` **尾注**（既有消费方依赖，不动）。
- 出处：`codex` `Total output lines: N` 前缀 + `ServerFileOperator`「已读取…行范围 a-b/共 N」。

### 3.7 错误归因（R-3）
见 §2.3（越界/目录/非普通文件/链接逃逸全覆盖）。

### 3.8 指纹契约保留（R-4）
`[FILE_HASH: <md5-12> sample-at-read-time]` + `data.baseHash`；`EditFile` 乐观锁对称依赖。**语义不变**（头尾 4KB 采样，空文件 `d41d8cd98f00`）。

### 3.9 符号地图保留（R-5）
`VCPToolkitMapEnabled==='true'` 才启用，零回归闸门；**本方案不动**。

---

## §4 明确**不采纳**（附出处与理由）

| 项 | 出处 | 不采纳理由 |
|---|---|---|
| 砍中间（头尾各半） | `codex` | 对**代码**会挖掉中间关键逻辑（codex 自身 issue 已认）；保头 + offset 更适合读码 |
| token≈4字节预算 | `codex` | 对 CJK 偏差大；我方字节双闸更稳 |
| 行号前缀（`cat -n` 风格） | `claude-code` | 污染正文、与 `EditFile` 的 `oldText` 精确匹配冲突 |
| 改写参数名为 `start_line/end_line` | `gemini-cli` | 破坏对外契约（裁定 B：参数不变） |
| 写完**静默改名**（`file(1).txt`） | `ServerFileOperator` | 对 Agent 意外且危险（以为改了 A 实改 B） |
| 「宣称有备份」的假配置 | `ServerFileOperator` | `CREATE_BACKUPS` 等代码 0 引用——**不做假配置** |
| 不发专用工具、让模型自写 `sed` | `codex` | 我方已定「造新工具」，且 `sed` 有 shell 转义坑（其 issue #4462） |
| 读后自动跑语法校验 | `ServerFileOperator` | 属**新功能**（依赖 `CodeValidator`）；本轮不做，登记后续 |
| 多格式提取（PDF/docx/xlsx/多媒体） | `ServerFileOperator` | 属**能力扩张**，超出「重造」范围；另行立项 |

---

## §5 施工与验证（摘要，冻结后细化）

- **改动面**：`tools/ReadFile.js`（重造）、`runtime/adapters/readFile.js`（`+resultKind:'protocol-v1'`）、`Kernel/path-utils.js`（R-10 链接收口）、`VCPToolkit.js`（登记不变）、`tests/framework/readFile.test.js`（扩充）。
- **退出标准**（沿 Search/WriteFile 范式）：全量回归全绿 + **生产端到端**（普通/窗口/大文件/空/二进制/GBK/单行超限/越界/目录/FIFO/设备/链接逃逸）+ 残留 0 + 哈希 before/after 留档 + 生产 ↔ stage3 SAME。
- **每次施工前后 U-10 哈希对照**；改动前备份 `/root/vcptoolkit-refactor/readfile-backup-<ts>/`。

---

## §6 待主审裁定清单

| # | 事项 | 建议 | 出处 |
|---|---|---|---|
| 1 | **R-1** 单句柄读尽 | **做** | oh-my-pi |
| 2 | **R-7** 特殊文件护栏 | **做**（已复现挂起） | oh-my-pi/hermes |
| 3 | **R-10** 符号链接收口 | **做**（已复现逃逸） | gemini-cli/codex |
| 4 | **L-1** `lines` 语法糖：与 `offset`/`limit` 冲突时以谁为准 | **显式 `offset`/`limit` 优先**（更精确者胜） | ServerFileOperator |
| 5 | **H-1** 正文头进度行 | **做**（结构位，非尾部散文） | codex + ServerFileOperator |
| 6 | **N-1** `nextAction` 续读句柄 | **做**（沿用 Search N-1/S-5 纪律） | 我方 Search 成果 |
| 7 | **R-3** 错误归因（越界→`INVALID_ARGUMENT`；目录→`NOT_FOUND`） | **做** | claude-code/hermes |
| 8 | **R-4/R-5** 指纹与符号地图 | **保留** | 我方 |
| 9 | **V-1** 读后语法自检 / **V-2** 多格式提取 | **本轮不做**，登记后续立项 | ServerFileOperator |
| 10 | **大文件读取上限**（现状无上限，全量入内存） | **先不动**（保持现状）；若设，请明示阈值 | — |

---

## §7 声明

- 本方案为**设计稿**，不含任何已执行改动；生产文件与哈希未变，服务未重启。
- 本方案内**R-7/R-10 均为本机实测复现**（非仅引用业界）；夹具 `/tmp/rf-*` 已清理。
- 未验证项如实登记：未测超大文件（>1GB）；未测 `VCPToolkitMapEnabled=true` 路径；未做真实并发改写竞态复现。
- **§6 十项均未自定案**，待主审裁定。

---

*方案形成：2026-10-03 ｜ 对象：ReadFile（R7 第三件）｜ 状态：集各方大成设计稿，待主审裁定*
