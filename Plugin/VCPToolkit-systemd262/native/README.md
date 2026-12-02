# 原生文件与构建限制

[返回首页](../README.md)

本目录是运行必需的配套分发文件，不是可删除的缓存。两份二进制均保留在本次私人源码交付中，并显式解除 Git 忽略。

| 文件 | 用途 | 当前交付 |
|---|---|---|
| `rg` | Search 的 ripgrep 执行器 | Linux x86_64；自报 `ripgrep 15.2.0 (rev e89fff89ac)`，PCRE2 功能开启 |
| `rg.sha256` | Search 使用的固定摘要侧车 | 随原二进制保留，文件名为 `rg` |
| `vcp-task-helper` | systemd 任务收据与日志相关 helper | Linux x86_64 ELF，动态依赖 `libsystemd.so.0` |
| `vcp-task-helper.sha256` | 本次交付新增的完整性指纹 | 由现有二进制计算；用于交付检查，不改变运行期协议 |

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

## 明确的缺口

源码候选材料已收回至 `native/source-candidates/helper-v2/`（包含源码、构建脚本、历史构建记录与说明），但本轮没有编译验证，**尚未证明可重建**。下列缺口仍然成立：

当前目录**没有** `task-helper.c` / `build-helper.cjs`，也没有可验证的完整 helper 构建链。因此：

1. 不能承诺从本交付重建 helper；不要运行历史文字中提及但实际不存在的构建脚本。
2. 不将现有 helper 当成可随时重建的产物清理。换架构、换 libc/libsystemd 或改 helper 协议前，需要另行取得匹配版本的源码、构建说明和测试证据。
3. 不能拿同名的其他 helper 直接替换，再改哈希侧车使检查通过；需要重新验证协议、任务收据、日志与真实平台生命周期。

`rg` 的上游为 [BurntSushi/ripgrep](https://github.com/BurntSushi/ripgrep)；本目录未附其源码或可重现构建材料。替换 rg 时应同时核对版本/平台、侧车哈希和 `tests/search-rg-integrity.test.cjs`，而不是仅检查命令能够执行。

此交付保留原有许可证元数据；并未额外补齐所有原生文件的来源证明或第三方许可材料，不应据此直接作为公开发行包发布。
