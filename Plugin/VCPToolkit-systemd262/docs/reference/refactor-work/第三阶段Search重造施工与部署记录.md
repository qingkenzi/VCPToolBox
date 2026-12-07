# 第三阶段 · Search 重造施工与生产部署记录

> 生成：2026-10-03 ｜ 依据：主审三项裁定（A/B/C）+《第三阶段执行规格》v1（主审「甲，甲」确认 D-Search-1/5 等 9 项）
> 基线：`stage3`（首件提交 `c4fd01d`）｜ 生产 `/opt/VCPToolBox/Plugin/VCPToolkit-Ubuntu24`
> 性质：**施工已执行并部署生产**（裁定 A：生产即唯一验证场）。本文为逐项留档，不含未验证外推。

---

## §0 授权与范围

- **裁定 A**：不存在「不许动生产」纪律；一切变更与测试在生产上运行。本次已同步生产、重启、生产端到端实测。
- **裁定 B**：目的不是搬家，是**造新工具**。Search 首件：对外工具名/参数/核心用途不变，对内直产 `protocol-v1`。
- **裁定 C**：S-1、S-2 修（已落在结果层 + Search 判定表）。
- **主审确认**（2026-10-03「甲，甲」）：动公共文件 `runtime/result.js`（**甲**）；截断时**老实说做不到**、不自动猜（**甲**）。

## §1 改动清单（5 个源文件）

| 文件 | 变更 | 对应 |
|---|---|---|
| `runtime/adapters/search.js` | **新增** protocol-v1 适配器（`resultKind:'protocol-v1'`，`decode` 只解入参、`execute` 直调工具） | 裁定 B · S1 |
| `tools/Search.js` | 出参由 legacy `{output,details}` 改 protocol-v1；落地 S-1/S-2/S-3/S-5；N+1 探测；CANCELLED 归因 | 裁定 B/C · S2 |
| `VCPToolkit.js` | Search 登记由 `createLegacyAdapter` 改为 `createSearchAdapter` | 裁定 B · S1 |
| `runtime/result.js` | 新增 `PARTIAL_REASONS` / `PARTIAL_REASON_VALUES`（含 `degraded`），`normalizeProtocolV1` 对 `meta.partialReason` **白名单 fail-closed 校验** | 裁定 **甲** · S4 |
| `Kernel/path-utils.js` | 沙箱逃逸错误带 `code='INVALID_ARGUMENT'`；文案删除误导性的「ReadFile/WriteFile/EditFile」前缀 | S-4 · S4 |

**另**：`faa43ad` 单独提交 E-10（`shutdown` 后 `delete require.cache[__filename]`）——该改动此前已部署生产，本次补录基线，避免 E-10 与 Search 混提。

## §2 缺陷修法与落点（执行规格 §2.3 判定表）

| 编号 | 缺陷 | 修法 | 生产实测 |
|---|---|---|---|
| **S-1** | 纯字节截断返回「limit×2 的 reread」→ 照抄恒无效 → 死循环 | 字节截断改 `nextAction.kind='none'`（`tool:null,args:null`）+ hint「须缩小 path/glob」；**不自动猜**缩小策略 | ✅ 见 §4.3 |
| **S-2** | native 语义降级却报 `complete=true`（假完备） | `degradedReasons` 命中完备性破坏集 → `complete=false`、`partialReason='degraded'` | ✅ 见 §4.4 |
| **S-3** | `nextAction` 可能无增益（不变量 N-1） | 改用 **(limit+1) 探测**：恰好等于 limit 时**不截断、`complete=true`**；仅确证有更多匹配才给 `reread` | ✅ 见 §4.2 |
| **S-4** | 沙箱逃逸裸 Error → 抹成 `INTERNAL_ERROR` | `Kernel/path-utils.js` 带 `code='INVALID_ARGUMENT'`；文案去工具名 | ✅ 见 §4.5 |
| **S-5** | `nextAction.args` 缺 `path` → 照抄落回默认 cwd | `finalizeSearchResult` 以 `requestArgs`（含 `path`）为 args 基底 | ✅ 见 §4.2 |

### 完备性破坏型降级集合（S-2 判据）

- **破坏**（→ `complete=false`）：`skips_hidden_files_and_node_modules`、`memory_budget_skipped_files`、`complex_glob_ignored`
- **不破坏**（仅登记，D-Search-4）：`cr_normalization_line_drift`（值漂移非缺失）、`rg_missing`（后端名，非缺失证据）

> **注**：native 后端 `skips_hidden_files_and_node_modules` 恒在（含无匹配情形），故 **native 一律 `complete=false`**——这是执行规格 §2.2「无匹配 → `complete=true`」在 native 场景下的**有意收紧**，已在 §6 登记为待主审追认的细化。

## §3 结果层变更（裁定 甲）

`runtime/result.js`：

```js
const PARTIAL_REASONS = Object.freeze({
  LIMIT:'limit', RUNNING:'running', TIMEOUT:'timeout', UNKNOWN:'unknown',
  UNVERIFIED_TERMINATION:'unverified_termination', DEGRADED:'degraded',   // ← 新增
});
```

- `normalizeProtocolV1` 对 `meta.partialReason` 做**白名单校验**（原仅校验 string）→ 非白名单值 **fail-closed 拒收**。
- **唯一事实源**：`degraded` 取值只在 `result.js` 定义一处；`tools/Search.js` 经 `require('../runtime/result.js')` 引用 `PARTIAL_REASONS`，不复制字面量。
- `runtime/tasks/dto.js` 的 `PARTIAL_REASON` 为**任务域子集**（Shell 专用），本轮**未动**；其取值全在新增白名单内，故 C 批 controller 输出不受影响（已实测 341/341）。

## §4 生产端到端实测（真实宿主 HTTP 路径 `POST /v1/human/tool`，插件名 `VCPToolkit-Ubuntu24` + `tool:Search`）

服务：`vcp-main` 重启后 PID `84458`，`active`。以下均为**生产实测原始结果**。

### §4.1 rg 主路径 · 无匹配

`pattern=ZZZ_NO_SUCH_ZZZ` → `status=success`、`data.backend='rg'`、`matchCount=0`、`meta.complete=true`。

### §4.2 rg 主路径 · 条数撞顶 + N-1 照抄

- `limit=2` → `truncationKind='matches'`、`complete=false`、`partialReason='limit'`；
  `nextAction={kind:'reread',tool:'Search',args:{pattern,path:<原路径>,...,limit:4},resubmitAllowed:true}` —— **`path` 已携带（S-5 ✅）**。
- **照抄 `nextAction.args`（`limit=4`）** → `matchCount=4>2`，**确取得更多信息（N-1 ✅）**。

### §4.3 rg 主路径 · 纯字节截断（S-1 核心）

6000 行 × >300 字符，`limit=100000` → `matchCount=6000`、`truncationKind='bytes'`、`complete=false`、`partialReason='limit'`；
`nextAction={kind:'none',tool:null,args:null,hint:"Output was cut off at 50.0KB. Re-running as given cannot fetch the remainder; narrow the search..."}`。
**未返回 `reread`（死循环已消除 ✅）。**

### §4.4 native 兜底态（S-2 核心）

临时移开插件自带 `native/rg`（`trap` 保证还原，实测 sha256 front=back=e62198eb…），约束 PATH 使 `which rg` 失败：

- `limit=3` 撞顶 → `backend='native'`、`degraded=true`、`degradedReasons=['rg_missing','skips_hidden_files_and_node_modules','cr_normalization_line_drift']`、`complete=false`、`partialReason='degraded'`；
  `nextAction.kind='reread'`，**照抄 → `matchCount 3→6`（N-1 ✅）**。
- 无匹配 → `matchCount=0`、**`complete=false`、`partialReason='degraded'`**（S-2 ✅，未假 complete）。

### §4.5 沙箱逃逸（S-4）

`path=../../../../../../../etc` → `status=error`、`code='INVALID_ARGUMENT'`、message `path "…" escapes sandbox root (/opt/VCPToolBox). …`。
**未抹成 `INTERNAL_ERROR`，文案不再误列 ReadFile/WriteFile/EditFile ✅。**

### §4.6 取消归因

预置已 aborted 的 signal → `status=error`、`code='CANCELLED'`（runtime 路径）。

### §4.7 `limit` 非法值宽容（R1 / D-Search-6）

`limit='abc'` → 退化为默认行为、`complete=true`、**不报错 ✅**。

## §5 验证证据

| 验证 | 命令/方式 | 结果 |
|---|---|---|
| 全量框架回归 | `NODE_PATH=… $NODE --test tests/framework/*.test.js` | **341/341 pass，fail 0**（328 基线 + 13 新增） |
| 生产契约测试 | `NODE scripts/framework-test.cjs` | **CONTRACT 14/14**、FRAMEWORK 341/341，exit 0 |
| Search 专项 | `tests/framework/search-protocol.test.js` | **13/13**（S-1/S-2/S-4/S-5 + 解码 + `degraded` 白名单） |
| 生产 e2e | §4 六组实测 | 全绿 |
| 残留清零 | `systemctl list-units 'vcp-task-*'` / `/tmp/vcp-*` | failed unit 0、`/tmp/vcp-*` 0（60 个测试夹具已清） |
| 服务态 | `systemctl is-active vcp-main` | active |

> `NODE=/opt/node-v24.21.0-linux-x64/bin/node`（v24.21.0 / ABI 137）；
> `NODE_PATH=/opt/VCPToolBox/node_modules:/opt/VCPToolBox/Plugin/VCPToolkit-Ubuntu24/node_modules`（提供 `better-sqlite3`、`dbus-next`、`fs-ext`）。

## §6 哈希留档（before/after，含备份回退）

**备份**：`/root/vcptoolkit-refactor/search-backup-20261003-132126/`（改动前 4 文件；`runtime/adapters/search.js` 原不存在）。

| 文件 | before (sha256) | after (sha256) |
|---|---|---|
| `tools/Search.js` | `8de4e70e859a1d38c53181a1a9e7a0721407d1f0809849a783134458640eed4d` | `8af94cac82e14807fafbe551a475dd8a55ca52e012e7d05b67b43c987fbc6e65` |
| `runtime/result.js` | `81caeee7ea7865b981f478274d306524cdef4ccab47f8694a1d989f8c9608d5e` | `cb60d865ef2486ce1279f8d1208c3b48361cc8348d1e88aceda1e10e3b14b7e8` |
| `Kernel/path-utils.js` | `16fd95b797d2423874df12ca110c04626d1c2bdfa55cd4996189cc12b0174682` | `c770d8b6ade0b7e22fcce2cc9dd0c20409d1d1097867c4a7f7fa7ac9dc457eb4` |
| `VCPToolkit.js` | `e976c7efdb95d7fad7d34eb218756057e4aa4c4c989f48617f6150dd586ab21e` | `f085253e2e3025cf9e80c6649fa7d313a3b72a46137d82a4ad38cc17377c3839` |
| `runtime/adapters/search.js` | **MISSING** | `da6634f922efce96a22bda4a05a1ee141e2904d00316086345abb5e086a6f316` |

- 生产 ↔ stage3 五文件 **逐字节 SAME**（`cmp` 实测）。
- **回退**：`cp -p` 备份目录四文件回生产 + `systemctl restart vcp-main`。

## §7 行为变更说明（用户可见）

1. **`meta.complete` 判定收紧**：native 后端（含无匹配）**一律 `complete=false`**（原为 `true`）；字节/条数截断亦 `false`。
2. **`meta.partialReason`**：新增取值 `'degraded'`；非白名单值将被结果层拒收（对工具作者的新约束）。
3. **`data.nextAction`**：条数截断才给 `reread`（携 `path`、`limit×2`）；字节截断给 `kind:'none'`；纯降级（无截断）不给 `nextAction`。
4. **`data` 字段**：新增 `truncationKind`/`nextAction`/`degraded`/`degradedReasons`/`notices`；**移除**旧 `isDegraded`/`memorySkipped`/`linesTruncated`/`matchLimitReached`（legacy 形态字段，无测试断言、无消费者）。
5. **错误码**：沙箱逃逸由 `INTERNAL_ERROR` 校正为 `INVALID_ARGUMENT`。

## §8 待主审追认 / 未决项（如实登记，不外推）

1. ~~**native 无匹配 `complete=false`**~~：**主审 2026-10-03 已裁定「接受」**（接受它可能空转的代价）。落档见《第三阶段Search真机Agent闭环实测记录.md》。
2. **`partialReason` 双源**：`runtime/result.js`（协议级，本轮新增）与 `runtime/tasks/dto.js`（任务域子集）并存同值文本；本轮**未合并**。主审已指示「**先放着**」，待四工具造完统一收口。
3. **`runtime/tasks/dto.js` 的 `PARTIAL_REASON`**：是否改为引用 `result.js` 保持唯一事实源（现为两处字面量）——**并入第 2 项，后续收口时处理**。
4. ~~**真实 Agent 循环圈数**~~：**已完成真机 A/B 实测（2026-10-03）**——字节截断场景新件稳定 1 圈、旧件 2/2/1 圈（偶发逐字重发），S-1 修复「减少 n」成立。详见《第三阶段Search真机Agent闭环实测记录.md》。
5. **`native/` 未随 stage3 携带 `rg`**：stage3 `native/` 无 rg，生产有；本记录不改变该现状（Search 首件不涉及）。

## §9 声明

- 本次已**改生产并重启**（裁定 A），全程有备份 + 哈希 before/after + 生产端到端。
- 已按纪律**逐次留档**，未逐次请示（裁定 A）。§8 未决项**未自行定案**。
- 无未声明的行为变更；`createLegacyAdapter` 仍保留（Shell 路径），四工具物理删除不在本次范围。

---

*施工与部署：2026-10-03 ｜ 首件对象：Search ｜ 状态：已上线，待主审验收*
