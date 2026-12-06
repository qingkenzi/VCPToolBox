# 原生文件与构建限制

[返回首页](../README.md)

本目录是运行必需的配套分发文件，不是可删除的缓存。两份二进制均保留在本次私人源码交付中，并显式解除 Git 忽略。

| 文件 | 用途 | 当前交付 |
|---|---|---|
| `rg` | Search 的 ripgrep 执行器 | Linux x86_64；自报 `ripgrep 15.2.0 (rev e89fff89ac)`，PCRE2 功能开启 |
| `rg.sha256` | Search 使用的固定摘要侧车 | 随原二进制保留，文件名为 `rg` |
| `vcp-task-helper` | systemd 任务收据、日志与独占锁 helper | Linux x86_64 ELF（`0700`），动态依赖 `libsystemd.so.0`，由 `task-helper.c` 隔离编译验证上线；子命令 `receipt` / `journal` / `lock` |
| `vcp-task-helper.sha256` | helper 完整性指纹侧车 | 与正式 `vcp-task-helper` 同步更新；用于交付检查，不改变运行期协议 |
| `task-helper.c` | helper C 源码（`receipt` / `journal` / `lock`） | 2026-12-06 新增 `lock --path <abs>` 常驻 flock 子命令，替代 fs-ext；含 D-⑤ `sd_journal_set_data_threshold(j, 0)` 补丁 |
| `build-helper.cjs` | helper 隔离构建脚本 | 调用 `gcc` 编译至隔离目录并登记源码/脚本/产物 SHA-256 与库版本 |
| `helper-build.json` | 正式 helper 构建溯源记录 | 登记 `source_sha256`、`build_script_sha256`、`binary_sha256`、`gcc`/`libsystemd`/`systemd` 版本与 `ldd` |

## 校验

```bash
cd native
sha256sum -c rg.sha256
sha256sum -c vcp-task-helper.sha256
test -x rg && test -x vcp-task-helper
file rg vcp-task-helper
ldd vcp-task-helper
```

也可在插件根目录执行 `npm run check`，同时验证摘要和可执行权限。哈希侧车只提供交付内容的一致性证据，**不是上游签名验证或来源认证**。

## helper 源码与隔离重建

2026-12-06 为 P0 技术债收口新增 `lock` 子命令：`O_NOFOLLOW` 打开锁文件、非阻塞 `flock(LOCK_EX|LOCK_NB)`，成功后输出 `LOCKED` 并等待 stdin EOF 或 SIGTERM；任务存储不再依赖 fs-ext。`task-helper.c` 与 `build-helper.cjs` 已在隔离目录重编，登记 `receipt` / `journal` / `lock` 三个子命令并同步正式二进制、SHA-256 与 `helper-build.json`（当前 SHA-256 `24593c382e1adebfdd41d6ba1b857cdc01cff581bc5a84426ebb994c764242c0`）。原 `source-candidates/helper-v2/` 保留作历史溯源归档。

重建与替换纪律：

1. 始终向隔离目录构建（如 `node native/build-helper.cjs /tmp/vcp-helper-build`），不得直接覆盖正式 `native/`。
2. 替换正式 `native/vcp-task-helper` 前，必须先核对 `helper-build.json` 中的工具链/库版本与 `ldd`，并在隔离环境完成协议行为与真实平台生命周期回归。
3. 不可拿未验证的同名二进制替换后再改 `vcp-task-helper.sha256` 绕过检查。

## 仍存在的边界

`rg` 的上游为 [BurntSushi/ripgrep](https://github.com/BurntSushi/ripgrep)；本目录未附其源码或可重现构建材料。替换 rg 时应同时核对版本/平台、侧车哈希和 `tests/search-rg-integrity.test.cjs`，而不是仅检查命令能够执行。

此交付保留原有许可证元数据；并未额外补齐所有原生文件的来源证明或第三方许可材料，不应据此直接作为公开发行包发布。
