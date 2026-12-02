# journal 端到端证据（B-7，2026-10-10）

命令：`VCP_SHELL_LIVE=1 VCP_SHELL_LIVE_ROOT=<root> /opt/node-v24.21.0-linux-x64/bin/node --test tests/platform/shell-result-live.test.cjs`
结果：**exit 0，5/5 通过**（见 `live.log`）

| 项 | 值 |
| --- | --- |
| run id | `journal-e2e-20261010-003050` |
| helper sha256 | `361d9d9e0e9e5955cd67866ba5973771ba57b46f58aa752ccedbc6b68c66e82c` |
| 测试文件 sha256 | `ba2c3bb95e0a738f597e30481be2ce8b4ef3b1474b286d98a66bc1b10de73a83` |
| journal.js sha256 | `d2f49ee9e80b9229d662793c384f0e33cdc7d13786847d909f3d7b23d75af908` |
| node | v24.21.0 |
| systemd | systemd 262 (262) |

## 证明力

- 真实 transient unit + 真实 sd-journal C helper 读取日志（非替身 backend）。
- invocation 精确回读：`ShellAwait` 交付 600 行且无重复、无遗漏（测试断言 `deepEqual` 全量比对）。
- `ExecStopPost` receipt 由 C helper 落盘，含 `serviceResult` / `exitKind` / `exitStatus` / `systemdInvocationId`（见 `root/<case>/receipts/*.receipt.json`）。
- 使用后残留四查为 0（unit / cgroup / vcp-task 计数）。

## 用例

| case | unit 前缀 | events |
| --- | --- | --- |
| `confirmed-enUpkz` | `vcp-shell-live-mv16mgwx-16275735-confirmed-` | 14 |
| `limit-tK9QyS` | `vcp-shell-live-mv16mgwx-16275735-limit-` | 2 |
| `recover-PshmdV` | `vcp-shell-live-mv16mgwx-16275735-recover-` | 3 |
| `uncertain-bJpYNp` | `vcp-shell-live-mv16mgwx-16275735-uncertain-` | 4 |
| `wait-LPqXkj` | `vcp-shell-live-mv16mgwx-16275735-wait-` | 6 |

## 文件

- `environment.txt` 环境留档
- `live.log` 测试输出（tail 可回读）
- `summary.json` 机器可读摘要
- `root/<case>/evidence.json` 每用例事件与结果
- `root/<case>/receipts/*.receipt.json` C helper 落盘收据
- `units-before/after-shell-live.txt`、`vcp-task-count-before/after.txt` 残留对照
