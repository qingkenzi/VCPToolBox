# 第三阶段 · ReadFile 导航元数据 + 行数口径统一：施工与部署记录

> 生成：2026-10-03 ｜ 授权：主审「**允许**」（《省算力方案》§7 第 1–5 项）
> 依据：主审设计判断「省掉大模型计算过程：第一次读取返回文件大小、读完所需次数等参数」
> 性质：**已执行并部署生产**（裁定 A）。含**真机决定性验证**。
> **第 6 项（宿主预算对齐）按约定不在本批**，留作独立批次。

---

## §0 范围

- **做**：ReadFile 首读返回**导航元数据**；**统一行数口径**；工具描述补「可一轮多发」。
- **不做**：`maxBytes` 对齐（第 6 项）；结构视图（协议禁止，已撤回）；R-7/R-10。

## §1 改动清单（U-10 哈希 before/after）

| 文件 | 改动 | before | after |
|---|---|---|---|
| `tools/ReadFile.js` | 导航元数据 + 口径统一 | `d6dfce56a99f5cf6…` | `53b85d8c74fce8dc…` |
| `Kernel/truncate.js` | 导出 `splitLinesForCounting` | `c50c4324a4b0f240…` | `4b71650d373899d2…` |
| `plugin-manifest.json` | ReadFile 描述补导航说明 | — | 见 §3 |
| `tests/framework/readFile.test.js` | +5 项；改 1 项旧断言 | — | — |

**回退**：`/root/vcptoolkit-refactor/readfile-nav-backup-20261003-202929`（三文件）+ `systemctl restart vcp-main`。

## §2 具体改动

### 2.1 导航元数据（新增 `data` 字段；`output` 正文**不动**）

| 字段 | 含义 |
|---|---|
| `canReadWhole` | 一次能否读完 |
| `pagesNeeded` | 读完所需页数（可达时给出） |
| `pageOffsets` | 各页起始行号（**≤50 条**，超出则 `pageOffsetsTruncated:true`） |

- 算法与 `truncateHead` 的**双闸口径一致**（行数闸 2000 + 字节闸 50KB，先到先裁）。
- **只登记能产出内容的页**；首行单独超闸的页不登记（那种情况走 sed 兜底）。
- 空文件：`canReadWhole=true, pagesNeeded=1, pageOffsets=[]`。

### 2.2 行数口径统一（**独立缺陷**）

**实测缺陷**：8 字节文件 `A\nB\nC\nD\n` —— `wc -l`=4，`outputLines`=4，但 `totalLines`=**5**（**同一返回体自相矛盾**）。

- 根因：`ReadFile.js` 用 `textContent.split('\n')`（保留尾随空元素），而 `Kernel/truncate.js` 的 `splitLinesForCounting` 去尾随空元素。
- 修法：**统一到 `splitLinesForCounting`**（唯一事实源），并由 `Kernel/truncate.js` 导出。
- 影响：`totalLines` 会**减 1**（当文件以换行结尾时）—— **这是修正，不是回归**（旧测试断言 `totalLines===5`，已同步改为 4）。

### 2.3 工具描述（第 4 项）

ReadFile 描述新增：

> 「超量时**先看 data：canReadWhole / pagesNeeded / pageOffsets**（这是框架算好的导航，直接照抄 offset，不要自行估算）。**你可以在一条回复里同时发出多个 ReadFile 请求**（每个带不同的 offset），系统会并发执行并一并返回——这是读完大文件最快的路径。」

## §3 验证证据

### 3.1 自动化
- `tests/framework/readFile.test.js` → **13/13**；
- 全量回归 → **363/363 pass, 0 fail**；
- 生产契约 → **CONTRACT 14/14 exit=0**。

### 3.2 生产端到端（真实宿主 HTTP）
`93600 字节 / 1200 行` 文件 → `totalLines=1200`（**口径已修正**）、`canReadWhole=false`、`pagesNeeded=2`、`pageOffsets=[1,657]`。
✅ 按 `[1,657]` 读：656 + 544 = **1200 行，完整覆盖**。

### 3.3 **真机决定性验证**（本批的关键）

**目标**：证明「模型会照抄框架给的导航」——若不成立，整个方案作废。

**部署后真机实测**（`gg/gemini-2.5-pro`，468KB / 6000 行，**自然提示、不告知文件大小**）：

| | 部署前 | 部署后 |
|---|---|---|
| 模型回复轮数 | 6 | **4** |
| 工具请求数 | 3 | 2 |
| 是否瞎猜 offset | **是**（`offset=450000`，越界报错） | **否** |
| 发出的 offset | — | **`5905`** |
| 是否答对末行 | — | ✅ |

**`5905` 正是本次 `pageOffsets` 清单的最后一个元素** ⇒ **模型确实照抄了框架算好的导航**，未自行估算。

> **注**：模型选择**直接跳最后一页**（任务只要末行），故未用满全部 offset —— 这是**最优解**，不是缺陷。

## §4 未做 / 待办（如实登记）

1. **第 6 项（`maxBytes` 对齐 `w256`/287KB）**——按约定不在本批；需先接线（`VCPToolKit.js` 传 `limits`）。
2. **R-7 特殊文件挂起 / R-10 软链逃逸**——未做。
3. **`pageOffsets` 对超大文件**：>50 页时只给前 50 个 + `pageOffsetsTruncated`；**未实测**模型在截断清单下的行为。
4. **多模型**：真机仅验证 `gg/gemini-2.5-pro`；未测 `cbcn/hy3` 等是否同样照抄。
5. **`totalLines` 减 1 的连带影响**：已核查源码/测试的消费点，未发现依赖该数字的外部消费方；**未做全生态扫描**。

## §5 声明

- 本次只做第 1–5 项，未夹带第 6 项与结构视图。
- 全程在生产上跑，有备份 + 哈希 before/after + 生产 e2e + 真机验证。
- **一处越权已纠正**：`plugin-manifest.json` 直接在生产改了，事后已同步回 `stage3`（worktree 为事实源），并核对差异**仅**为本次描述改动。
- 未验证项已登记（§4），不外推。

---

*施工：2026-10-03 ｜ 对象：导航元数据 + 口径统一 ｜ 状态：已部署生产并验证，待主审验收*
