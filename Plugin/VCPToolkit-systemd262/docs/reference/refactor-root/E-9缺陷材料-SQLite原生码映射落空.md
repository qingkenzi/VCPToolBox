# E-9 缺陷材料：SQLite 原生错误码在 §2.7 映射表落空

> 发现于：2026-10-03，推进第二阶段 U2（存储「回写阶段」失败）核查
> 性质：**真实缺陷**（非"未测"）—— U2 原记「仅逻辑断言」，实测发现**该场景一旦发生即暴露缺口**
> 生产影响：**尚未触发**（生产任务库 `integrity_check=ok`，日志无 `SQLITE_*` 原生码）
> 同族先例：E-8（受控映射表未覆盖真实来源）

---

## 1. 结论

`mapControllerError()`（`runtime/tasks/controller.js:119`）是**枚举式白名单**，
未覆盖 store 层**实际会透传的 SQLite 原生错误码**，导致其命中 `default` →
`INTERNAL_ERROR` + **message 被强制清空**（`controller.js:361-364`）。

用户拿到：

```json
{"status":"error","error":{"code":"INTERNAL_ERROR","message":"","retryable":false}}
```

**零诊断信息、零行动指引** —— 恰恰违反该函数自己的注释：

> 「归一化后不得出现 `INTERNAL_ERROR` 冒充下表场景（**否则恢复件被抹 = 每次多一轮诊断环**）」（`controller.js:114-115`）

---

## 2. 实测证据（真实模块，非替身）

调用**真实** `mapControllerError`（`controller.js` 导出）：

| 输入 `err.code` | 映射 `code` | 映射 `message` | 评价 |
|---|---|---|---|
| `IO_ERROR` | `IO_ERROR` | 存储写入失败，状态未固化：凭 handle 续查，勿重发提交。 | ✅ |
| `EIO` | `IO_ERROR` | （同上） | ✅ |
| `ENOSPC` | `IO_ERROR` | （同上） | ✅ |
| `EDQUOT` | `IO_ERROR` | （同上） | ✅ |
| `STORE_NOT_OPEN` | `IO_ERROR` | 存储不可用，状态未固化… | ✅ |
| `REVISION_CONFLICT` | `IO_ERROR` | 状态未固化（并发修订冲突…） | ✅ |
| **`SQLITE_IOERR`** | **`INTERNAL_ERROR`** | **`""`** | ❌ |
| **`SQLITE_BUSY`** | **`INTERNAL_ERROR`** | **`""`** | ❌ |
| **`SQLITE_FULL`** | **`INTERNAL_ERROR`** | **`""`** | ❌ |
| **`SQLITE_CORRUPT`** | **`INTERNAL_ERROR`** | **`""`** | ❌ |
| **`SQLITE_READONLY`** | **`INTERNAL_ERROR`** | **`""`** | ❌ |
| **`SQLITE_CANTOPEN`** | **`INTERNAL_ERROR`** | **`""`** | ❌ |

**关键对比**：**POSIX 码（`EIO`/`ENOSPC`/`EDQUOT`）全部覆盖，SQLite 码（`SQLITE_*`）全部落空。**
→ 映射表**押错了错误码家族**。

---

## 3. 错误码为什么会是 `SQLITE_*`（链路实证）

```
better-sqlite3 抛错（如磁盘满 → SQLITE_FULL）
   ↓
store-worker.js  normalizeError(err)   ← :42-47，原样透传 err.code
   ↓  postMessage 跨线程
store.js         decorateError(raw)    ← :166-171
                       e.code = raw.code           // ← 原样透传，不归一化
   ↓  Promise reject
controller.js    mapControllerError(err)  ← :119，白名单未命中
   ↓
             default → INTERNAL_ERROR + message=''
```

**两处原样透传、一处白名单未覆盖** —— 与 E-8 的 I2 违规（归一化入口不唯一）**同族但不同点**：
- E-8：`normalizeCode` 与硬编码兜底**两个入口**；
- E-9：`mapControllerError` 白名单**未覆盖真实来源**。

---

## 4. 影响评估

| 维度 | 评估 |
|---|---|
| 触发条件 | store 写路径任何 SQLite 原生错误（磁盘满 / 库损坏 / 只读挂载 / 锁竞争超时等） |
| 用户可见后果 | `INTERNAL_ERROR` + 空 message，**无法区分"磁盘满"与"代码 bug"** |
| 违反条款 | §2.7（受控映射不得抹掉恢复件）；§3.5（失败必须可归因） |
| 生产现状 | **未触发**（任务库健康、无写失败） |
| 严重度 | 中 —— 非数据正确性问题（不写错数据），但**诊断信息完全丢失** |

---

## 5. 建议修复方向（**待授权，未施工**）

在 `mapControllerError` 的 `IO_ERROR` 分支追加 SQLite 码（**最小改动、与 E-8 同法**）：

```js
case 'IO_ERROR':
case 'EIO':
case 'ENOSPC':
case 'EDQUOT':
case 'EPERM':
case 'EACCES':
// E-9：store 层写引擎为 better-sqlite3，其原生码原样透传（store-worker normalizeError
//      + store decorateError 两处均不归一化）→ 必须在此受控映射覆盖，否则落 default
//      被抹为 INTERNAL_ERROR + 空 message（§2.7 违规）。
case 'SQLITE_IOERR':
case 'SQLITE_BUSY':
case 'SQLITE_LOCKED':
case 'SQLITE_FULL':
case 'SQLITE_READONLY':
case 'SQLITE_CANTOPEN':
case 'SQLITE_CORRUPT':
case 'SQLITE_NOTADB':
  return {
    code: 'IO_ERROR',
    message: '存储写入失败，状态未固化：凭 handle 续查，勿重发提交。',
    retryable: false,
  };
```

`SQLITE_BUSY`/`SQLITE_LOCKED` 语义上偏"可重试"，但 store 已设 `busy_timeout=5000`
（`store-worker.js` openDatabase），超时后即写失败 —— 与既有 `IO_ERROR` 分支的
"状态未固化：凭 handle 续查，勿重发提交" 文案一致，故不单列 `retryable: true`。

**同步补测**（`tests/framework/controller.test.js`）：把上述 SQLite 码加入
`§2.7 受控映射表逐项成立` 的 cases，断言 `IO_ERROR` 且 message 非空。

---

## 6. 与 U2 的关系

U2 原记「**仅逻辑断言** —— 缺存储回写阶段失败的平台实测」，排除理由「超出本批授权」（指 dm-error 等块设备方案）。

**2026-10-03 核查结论：排除理由不成立，U2 已升格为实测。**

- **注入通道已存在且是代码官方的**：`store.workerOptions.execArgv`（`store.js:74-75` 标注"测试用"），
  已被 `repair-regressions.test.js:176` 用于 worker 崩溃注入 —— **无需块设备**。
- **实测方法**：`--require` 一个 hook `Module.prototype.require` 的模块进 worker，
  patch `better-sqlite3.prototype.prepare`，按**命中次序**打挂目标 UPDATE 的 `stmt.run()`。
- **实测用例**：`tests/framework/u2-store-write-failure.test.js`（3/3，连跑 3 次稳定）：
  | # | 验证 | 结论 |
  |---|---|---|
  | 1 | 回写失败 → 受控错误 + **状态未固化**（行保持 running，revision 不回退） | 通过 |
  | 2 | store 门面原样透传 SQLite 原生码 | 通过 |
  | 3 | **协议层映射落空 → `INTERNAL_ERROR` + 空 message** | 通过（本文件即其复现） |

**关键施工发现（记录以免重蹈）**：
- store 的多条 UPDATE **都含 `state = @state`**，无法凭 SQL 文本区分调用来源
  （`markStartAttempted` 也写 `state`）。故注入须按**命中次序**定位（回写阶段 = 第 2 次）。
- 注入模块若语法有误，worker 会以 `WORKER_CRASHED: Invalid or unexpected token` 启动失败，
  而**症状隐蔽**（看似"注入未生效"）。故注入生成后须做语法自检（已内置于 `writeInjector`）。
- **勿在 shell 内拼接注入模块字符串**（多层转义极易破坏），须写文件后推送。

→ U2 状态由「仅逻辑断言」改为「**已实测（暴露 E-9）**」。
   E-9 修复后，用例 3 的断言应改为「全部映射为 `IO_ERROR` 且 message 非空」。

---

## 7. 施工边界（严格）

- **未改任何生产代码**（本文件仅为材料）。
- 修复需**用户授权**（生产改动）。
- 未解冻 native helper、未触碰生产目录、未改白名单外文件。
