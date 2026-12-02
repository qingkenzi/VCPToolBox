# B-4/B-5/B-6 实机证据（2026-10-10）

## 1) 真机 L4：`tests/platform/shell-result-live.test.cjs` → **5/5 pass，exit 0**
- 日志：`live.log`
- 覆盖（含新代码）：真实 transient unit 起停、requestId 幂等、RuntimeMax、丢失回包恢复、**取消归因仍正确**（B-5 证据门不得误伤真取消）。
- 每用例产物：`root/<case>/evidence.json`、`root/<case>/receipts/*.receipt.json`。
- 运行命令：`VCP_SHELL_LIVE=1 VCP_SHELL_LIVE_ROOT=<本目录>/root /opt/node-v24.21.0-linux-x64/bin/node --test tests/platform/shell-result-live.test.cjs`

## 2) B-4 实机探针：`b4-probe.json`
用插件自身的 `spec.js` + `systemd-dbus` 起真实单元并回读：
- `Slice=vcp.slice`
- `ControlGroup=/vcp.slice/vcp-b4probe-<...>.service`
- `MemoryMax=1073741824`（1 GiB/任务）
- 停止后：`vcp-b4probe-*` unit 计数 0；`/sys/fs/cgroup/vcp.slice/` 内无成员目录。

`vcp.slice` 配置（`/etc/systemd/system/vcp.slice`，sha256 `bdf282ddf999b51378c3a36c07a5564b386bc874b8cef908a8ff44e1badffee2`）：
`MemoryMax=1536M`、`CPUQuota=300%`。

## 3) B-10：`b10-cleanup/`
- `pre.txt`：清理前候选 694 项 / 446MB、保留项、`open_fds: 0`。
- `deleted-names.txt`：被删条目的完整名单（审计留痕）。
- 保留：`/tmp/vcp-toolkit-handles.json`、`/tmp/vcp-upstream-1791263316`、`/tmp/vcp-upstream-path.txt`。
- 复核：`/tmp/vcp-*` 计 3、`vcp-main`/`vcp-admin` 仍 active。
- 备注：随后再跑一轮全量单测又自产 18 项 / 11MB，已二次清理 —— 印证“测试须挂私有 `TMPDIR`”。

## 4) 代码哈希（改后）
见 `../../debt-batch-backup-20261010-004543/after.sha256`（含 `runtime/decode.js`、`results.js`、`controller.js`、`spec.js`、`VCPToolkit.js`、`plugin-manifest.json`、四个 adapter、`tools/EditFile.js`、新增测试）。
