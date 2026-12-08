/* SPDX-License-Identifier: LGPL-2.1-or-later */
/*
 * native/task-helper.c
 * 任务助手程序（手册 §2.1 / §7 / §10；sd-journal 基线 §2.1）。
 *
 * 合同：**一个 C 二进制，三个固定子命令** `receipt` / `journal` / `lock`（手册 §10）。
 * `receipt` 与 `journal` 已交付；`lock` 为任务存储提供常驻 flock 持锁进程。
 *
 * 定位（手册 §7）：receipt/journal 为短命进程；lock 为常驻持锁进程（stdin EOF/SIGTERM 退出）。
 * 三者都不是 daemon，不连 SQLite、不运行 shell、不读取命令输出。
 * 只接受固定子命令 + 已验证身份字段；拒绝路径分隔符、`..`、过长字段与未知字段。
 *
 * ── receipt 子命令 ─────────────────────────────────────────────────────────
 * 用法：
 *   task-helper receipt --receipt-dir DIR --install-id ID --handle HANDLE \
 *     --boot-id BOOT --unit UNIT [--invocation-id INV] \
 *     [--service-result R --exit-kind K --exit-status S]
 *
 * 退出参数（service-result / exit-kind / exit-status）全有或全无：
 *   - 三个全由 argv 显式给出 → 按值域校验后直接转写；部分给出 → 退出 2（杜绝混源）。
 *   - 三个全部缺失 → 读 env（SERVICE_RESULT / EXIT_CODE / EXIT_STATUS）直接转写，
 *     无矩阵、无归一、无反推；未知/不合法 env 值降级 null，不 die。
 *   - exit_kind 对齐 $EXIT_CODE 原值（exited/killed/dumped）；exit_status 存原样字符串
 *     （exited→数字码、killed/dumped→信号名）；$EXIT_CODE 不设置（如 protocol）→ null。
 *
 * invocation 身份：
 *   - 显式 --invocation-id 有效 → 用它；显式与 env 的 $INVOCATION_ID 同时存在且不一致
 *     → stderr 一次性诊断（warnx），**仍采用显式值**，不硬失败（D-③ 定案：
 *     显式值权威 + stderr 诊断；与 resolve_invocation 实现一致）。
 *   - 显式缺失或为 `-` → 回退读 systemd 提供的 $INVOCATION_ID（ExecStopPost 环境里本来就有，
 *     见 man systemd.exec）；仍不可用则 null。
 *   - 启动前不可知的值不得伪造：本程序只在被 systemd 调用时读取真实值。
 *
 * 写入流程（手册 §7）：固定目录检查（非符号链接、真实目录）→ 临时文件
 *   O_CREAT|O_EXCL|O_NOFOLLOW（0600）→ 完整写入 → fsync(临时) → 原子发布
 *   （link，目标已存在则不覆盖）→ 删除临时文件 → fsync(目录)。
 *   既有收据读取带 4KiB 上限且不跟随符号链接。
 *   同身份同 digest → 幂等成功；不同 digest → 冲突（不覆盖）退出 4。
 *
 * receipt 退出码：0=已发布或幂等成功；2=参数/格式错误；3=目录/权限/磁盘写失败；4=身份冲突。
 * 所有输出中 stderr 只给本地诊断，不含命令、密钥或完整收据内容。
 *
 * ── journal 子命令 ────────────────────────────────────────────────────────
 * 接口（sd-journal 基线 §2.3）：
 *   task-helper journal read --boot-id <id> --invocation-id <id> --unit <unit> \
 *     [--cursor <token>] [--limit <n>] [--since-realtime <usec>] [--until-realtime <usec>]
 *     [--journal-dir <abs>]   （接口新增：私有 fixture 目录，测试/离线用；默认系统 journal）
 * 退出码：0=正常；2=参数/身份错误；3=打开/权限/读取/超限失败（→LOG_UNAVAILABLE）；
 *         4=cursor 失效（→CURSOR_EXPIRED）。与 receipt 的 4 分属不同子命令，同码不同义。
 * 过滤：_BOOT_ID + _SYSTEMD_INVOCATION_ID 精确匹配（unit 辅助校验）；无 cursor 从最早匹配
 *       记录起；有 cursor 用 seek_cursor 后 next+test_cursor 确认位置，test 失败 → 退出 4。
 * 输出：stdout 两段式逐行 JSON（首行记录数组 [{journalCursor,messageB64,encoding}]，
 *       次行尾对象 {nextJournalCursor,endOfLog}）；任何失败只写 stderr、不写 stdout。
 * 上限：默认 64 条；单条 MESSAGE >1MiB 或输出总量 >2MiB → 显式失败（退出 3），不截断冒充读尽。
 *   单条上限判定前已置 sd_journal_set_data_threshold(j, 0)（D-⑤，2026-10-01），
 *   保证 dlen 为完整取值、判定真实成立。
 *
 * ── lock 子命令 ──────────────────────────────────────────────────────────
 * 用法：
 *   task-helper lock --path <abs-lock-path>
 * 语义（P0：替代 fs-ext，避免 node-gyp 冷安装依赖）：
 *   - O_RDWR|O_CREAT|O_NOFOLLOW 打开锁文件（0600）；符号链接一律拒绝。
 *   - 非阻塞 flock(fd, LOCK_EX | LOCK_NB)：拿不到立即退出，绝不等待/抢占。
 *   - 成功：stdout 输出一行 `LOCKED\n` 并 flush；随后阻塞等待 stdin EOF 或 SIGTERM。
 *   - 调用方保持 stdin 管道写端打开；主进程异常退出时管道关闭 → 本进程读到 EOF 后退出，
 *     内核自动释放 flock（不依赖 PID 猜测、不删除锁文件）。
 * 退出码：0=正常释锁退出；2=参数错误；3=打开/加锁/输出失败；75=锁已被占用（EX_TEMPFAIL）。
 */

#define _GNU_SOURCE

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include <systemd/sd-journal.h>

/* ───────────────────────── 常量（与 JS 侧逐字对齐） ─────────────────────────
 * 出处：runtime/tasks/dto.js（RECEIPT.VERSION=1 / MAX_BYTES=4096 / MAX_STRING=256、
 * EXIT_KIND={exited,killed,dumped}）、runtime/tasks/receipt.js（digestOf 字段顺序）、
 * runtime/tasks/spec.js（SAFE_ID_CHARS=^[A-Za-z0-9_-]+$、SAFE_UNIT_CHARS=^[A-Za-z0-9_.:-]+$、
 * ID_MAX=256）。任何一边改动都必须同步改另一边，否则 digest/校验会分叉。
 */
#define RECEIPT_VERSION     1
#define RECEIPT_MAX_BYTES   4096
#define RECEIPT_MAX_STRING  256
#define RECEIPT_MAX_PATH    4096

/* receipt 子命令退出码（子命令作用域） */
#define RC_OK           0
#define RC_ARG          2
#define RC_WRITE        3
#define RC_CONFLICT     4
/* lock 子命令：锁已被其他进程持有（EX_TEMPFAIL；与参数/IO 错误区分）。 */
#define RC_LOCKED       75

/* ───────────────────────── 诊断输出 ───────────────────────── */

static void warnx(const char *fmt, ...)
{
        va_list ap;

        fprintf(stderr, "task-helper[%ld] ", (long)getpid());
        va_start(ap, fmt);
        vfprintf(stderr, fmt, ap);
        va_end(ap);
        fputc('\n', stderr);
}

/* ───────────────────────── SHA-256 ─────────────────────────
 * 自带实现：helper 只依赖 libc（+ journal 子命令将来的 libsystemd），
 * 不引入 libcrypto 等新运行时依赖。
 */

typedef struct {
        uint32_t h[8];
        uint64_t len;
        unsigned char buf[64];
        size_t n;
} sha256_ctx;

static const uint32_t sha256_k[64] = {
        0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u,
        0x923f82a4u, 0xab1c5ed5u, 0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
        0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u, 0xe49b69c1u, 0xefbe4786u,
        0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
        0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u,
        0x06ca6351u, 0x14292967u, 0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
        0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u, 0xa2bfe8a1u, 0xa81a664bu,
        0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
        0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au,
        0x5b9cca4fu, 0x682e6ff3u, 0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
        0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

#define ROTR32(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void sha256_compress(sha256_ctx *c, const unsigned char *p)
{
        uint32_t w[64], a, b, cc, d, e, f, g, h;
        int i;

        for (i = 0; i < 16; i++)
                w[i] = ((uint32_t)p[i * 4] << 24) | ((uint32_t)p[i * 4 + 1] << 16) |
                       ((uint32_t)p[i * 4 + 2] << 8) | (uint32_t)p[i * 4 + 3];
        for (i = 16; i < 64; i++) {
                uint32_t s0 = ROTR32(w[i - 15], 7) ^ ROTR32(w[i - 15], 18) ^ (w[i - 15] >> 3);
                uint32_t s1 = ROTR32(w[i - 2], 17) ^ ROTR32(w[i - 2], 19) ^ (w[i - 2] >> 10);
                w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }

        a = c->h[0]; b = c->h[1]; cc = c->h[2]; d = c->h[3];
        e = c->h[4]; f = c->h[5]; g = c->h[6]; h = c->h[7];

        for (i = 0; i < 64; i++) {
                uint32_t S1 = ROTR32(e, 6) ^ ROTR32(e, 11) ^ ROTR32(e, 25);
                uint32_t ch = (e & f) ^ ((~e) & g);
                uint32_t t1 = h + S1 + ch + sha256_k[i] + w[i];
                uint32_t S0 = ROTR32(a, 2) ^ ROTR32(a, 13) ^ ROTR32(a, 22);
                uint32_t maj = (a & b) ^ (a & cc) ^ (b & cc);
                uint32_t t2 = S0 + maj;
                h = g; g = f; f = e; e = d + t1;
                d = cc; cc = b; b = a; a = t1 + t2;
        }

        c->h[0] += a; c->h[1] += b; c->h[2] += cc; c->h[3] += d;
        c->h[4] += e; c->h[5] += f; c->h[6] += g; c->h[7] += h;
}

static void sha256_init(sha256_ctx *c)
{
        c->h[0] = 0x6a09e667u; c->h[1] = 0xbb67ae85u; c->h[2] = 0x3c6ef372u;
        c->h[3] = 0xa54ff53au; c->h[4] = 0x510e527fu; c->h[5] = 0x9b05688cu;
        c->h[6] = 0x1f83d9abu; c->h[7] = 0x5be0cd19u;
        c->len = 0; c->n = 0;
}

static void sha256_update(sha256_ctx *c, const void *data, size_t len)
{
        const unsigned char *p = data;

        c->len += len;
        while (len > 0) {
                size_t take = 64 - c->n;
                if (take > len)
                        take = len;
                memcpy(c->buf + c->n, p, take);
                c->n += take; p += take; len -= take;
                if (c->n == 64) {
                        sha256_compress(c, c->buf);
                        c->n = 0;
                }
        }
}

static void sha256_final(sha256_ctx *c, unsigned char out[32])
{
        uint64_t bits = c->len * 8;
        unsigned char pad[72];
        size_t padlen;
        int i;

        pad[0] = 0x80;
        padlen = (c->n < 56) ? (56 - c->n) : (120 - c->n);
        memset(pad + 1, 0, padlen - 1);
        for (i = 0; i < 8; i++)
                pad[padlen + i] = (unsigned char)(bits >> (56 - 8 * i));
        sha256_update(c, pad, padlen + 8);

        for (i = 0; i < 8; i++) {
                out[i * 4]     = (unsigned char)(c->h[i] >> 24);
                out[i * 4 + 1] = (unsigned char)(c->h[i] >> 16);
                out[i * 4 + 2] = (unsigned char)(c->h[i] >> 8);
                out[i * 4 + 3] = (unsigned char)(c->h[i]);
        }
}

static void sha256_hex(const void *data, size_t len, char out[65])
{
        static const char hexd[] = "0123456789abcdef";
        sha256_ctx c;
        unsigned char d[32];
        int i;

        sha256_init(&c);
        sha256_update(&c, data, len);
        sha256_final(&c, d);
        for (i = 0; i < 32; i++) {
                out[i * 2] = hexd[d[i] >> 4];
                out[i * 2 + 1] = hexd[d[i] & 0x0f];
        }
        out[64] = '\0';
}

/* ───────────────────────── 值域校验 ───────────────────────── */

static bool is_id_char(int c)
{
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
               (c >= '0' && c <= '9') || c == '_' || c == '-';
}

static bool is_unit_char(int c)
{
        return is_id_char(c) || c == '.' || c == ':';
}

/** 通用受限 token 校验：长度、路径分隔符、`..`、字符集。失败即退出 2。 */
static const char *check_token(const char *v, const char *name, bool unit_chars)
{
        size_t n;

        if (v == NULL)
                return NULL;
        n = strlen(v);
        if (n == 0) {
                warnx("empty --%s", name);
                exit(RC_ARG);
        }
        if (n > RECEIPT_MAX_STRING) {
                warnx("invalid --%s: too long", name);
                exit(RC_ARG);
        }
        if (strchr(v, '/') || strchr(v, '\\') || strstr(v, "..")) {
                warnx("invalid --%s: suspicious path characters", name);
                exit(RC_ARG);
        }
        for (const char *p = v; *p; p++) {
                bool ok = unit_chars ? is_unit_char((unsigned char)*p) : is_id_char((unsigned char)*p);
                if (!ok) {
                        warnx("invalid --%s: disallowed characters", name);
                        exit(RC_ARG);
                }
        }
        return v;
}

/** `serviceResult`：^[A-Za-z][A-Za-z0-9-]*$（receipt.js SERVICE_RESULT_RE） */
static bool re_service_result(const char *v)
{
        if (v == NULL || !isalpha((unsigned char)v[0]))
                return false;
        for (const char *p = v + 1; *p; p++) {
                if (!(isalnum((unsigned char)*p) || *p == '-'))
                        return false;
        }
        return true;
}

/** 信号名：字符集级（字母/数字/`+`/`-`），覆盖 RTMIN+n / RTMAX-n（receipt.js SIGNAL_NAME_RE） */
static bool re_signal_name(const char *v)
{
        if (v == NULL || *v == '\0')
                return false;
        for (const char *p = v; *p; p++) {
                if (!(isalnum((unsigned char)*p) || *p == '+' || *p == '-'))
                        return false;
        }
        return true;
}

/** 可解析数字码字符串：^-?[0-9]+$ */
static bool re_numeric(const char *v)
{
        const char *p = v;

        if (v == NULL || *v == '\0')
                return false;
        if (*p == '-')
                p++;
        if (*p == '\0')
                return false;
        for (; *p; p++) {
                if (!isdigit((unsigned char)*p))
                        return false;
        }
        return true;
}

static bool exit_kind_valid(const char *k)
{
        return k != NULL && (strcmp(k, "exited") == 0 || strcmp(k, "killed") == 0 ||
                             strcmp(k, "dumped") == 0);
}

/* ───────────────────────── 参数解析 ───────────────────────── */

typedef struct {
        const char *receipt_dir, *install_id, *handle, *boot_id, *unit, *invocation_id;
        const char *service_result, *exit_kind, *exit_status;
        bool has_service_result, has_exit_kind, has_exit_status;
} receipt_args;

static bool known_key(const char *k)
{
        static const char *keys[] = {
                "receipt-dir", "install-id", "handle", "boot-id", "unit", "invocation-id",
                "service-result", "exit-kind", "exit-status", NULL,
        };
        for (size_t i = 0; keys[i]; i++)
                if (strcmp(k, keys[i]) == 0)
                        return true;
        return false;
}

/** `--key value` 显式配对；未知键、重复键、缺值一律退出 2。 */
static void parse_receipt_args(int argc, char **argv, receipt_args *out)
{
        int i;

        memset(out, 0, sizeof(*out));
        for (i = 0; i < argc; i += 2) {
                const char *a = argv[i];
                const char *key;
                const char *val;

                if (a[0] != '-' || a[1] != '-') {
                        warnx("expected --key");
                        exit(RC_ARG);
                }
                if (i + 1 >= argc) {
                        warnx("missing value for %s", a);
                        exit(RC_ARG);
                }
                key = a + 2;
                val = argv[i + 1];
                if (!known_key(key)) {
                        warnx("unknown option: --%s", key);
                        exit(RC_ARG);
                }
                if (strcmp(key, "receipt-dir") == 0) {
                        if (out->receipt_dir) { warnx("duplicate option: --%s", key); exit(RC_ARG); }
                        out->receipt_dir = val;
                } else if (strcmp(key, "install-id") == 0) {
                        if (out->install_id) { warnx("duplicate option: --%s", key); exit(RC_ARG); }
                        out->install_id = val;
                } else if (strcmp(key, "handle") == 0) {
                        if (out->handle) { warnx("duplicate option: --%s", key); exit(RC_ARG); }
                        out->handle = val;
                } else if (strcmp(key, "boot-id") == 0) {
                        if (out->boot_id) { warnx("duplicate option: --%s", key); exit(RC_ARG); }
                        out->boot_id = val;
                } else if (strcmp(key, "unit") == 0) {
                        if (out->unit) { warnx("duplicate option: --%s", key); exit(RC_ARG); }
                        out->unit = val;
                } else if (strcmp(key, "invocation-id") == 0) {
                        if (out->invocation_id) { warnx("duplicate option: --%s", key); exit(RC_ARG); }
                        out->invocation_id = val;
                } else if (strcmp(key, "service-result") == 0) {
                        if (out->has_service_result) { warnx("duplicate option: --%s", key); exit(RC_ARG); }
                        out->service_result = val; out->has_service_result = true;
                } else if (strcmp(key, "exit-kind") == 0) {
                        if (out->has_exit_kind) { warnx("duplicate option: --%s", key); exit(RC_ARG); }
                        out->exit_kind = val; out->has_exit_kind = true;
                } else { /* exit-status */
                        if (out->has_exit_status) { warnx("duplicate option: --%s", key); exit(RC_ARG); }
                        out->exit_status = val; out->has_exit_status = true;
                }
        }
        /* argv 长度必须是偶数（成对） */
        if (argc % 2 != 0) {
                warnx("options must be given as --key value pairs");
                exit(RC_ARG);
        }
}

/** `-` / `null` / 空串 → null；否则原样返回（调用方另行按值域校验）。 */
static const char *dash_to_null(const char *v)
{
        if (v == NULL || v[0] == '\0' || strcmp(v, "-") == 0 || strcmp(v, "null") == 0)
                return NULL;
        return v;
}

/* ───────────────────────── receipt 值域解析 ───────────────────────── */

typedef struct {
        const char *service_result;   /* NULL = null */
        const char *exit_kind;        /* NULL = null */
        const char *exit_status;      /* NULL = null；exited 时必为数字码字符串 */
} exit_triple;

static const char *env_or_null(const char *name)
{
        const char *v = getenv(name);

        if (v == NULL || v[0] == '\0')
                return NULL;
        return v;
}

/**
 * 解析退出三变量（全有或全无，见文件头）。
 * @param die_on_missing_code 显式路径下 exited 缺码是否致命（argv 路径为 true；env 路径降级）
 */
static exit_triple resolve_exit_args(const receipt_args *a)
{
        exit_triple t = { NULL, NULL, NULL };
        int have = (a->has_service_result ? 1 : 0) + (a->has_exit_kind ? 1 : 0) +
                   (a->has_exit_status ? 1 : 0);

        /* 部分显式 → 拒绝：杜绝混源 receipt */
        if (have > 0 && have < 3) {
                warnx("exit args must be all explicit or all from env (all-or-nothing)");
                exit(RC_ARG);
        }

        if (have == 3) {
                const char *kind = dash_to_null(a->exit_kind);

                if (!exit_kind_valid(kind)) {
                        warnx("invalid --exit-kind value");
                        exit(RC_ARG);
                }
                if (strcmp(kind, "exited") == 0) {
                        const char *status = dash_to_null(a->exit_status);
                        if (!re_numeric(status)) {
                                warnx("exit-kind=exited requires a numeric exit-status");
                                exit(RC_ARG);
                        }
                        t.exit_status = status;
                } else {
                        const char *status = dash_to_null(a->exit_status);
                        if (status != NULL && !re_signal_name(status)) {
                                warnx("invalid --exit-status");
                                exit(RC_ARG);
                        }
                        t.exit_status = status;
                }
                t.exit_kind = kind;
                const char *sr = dash_to_null(a->service_result);
                if (sr != NULL && !re_service_result(sr)) {
                        warnx("invalid --service-result");
                        exit(RC_ARG);
                }
                t.service_result = sr;
                return t;
        }

        /* 全部缺失 → 读 env：直接转写，未知/不合法降级 null，不退出 */
        {
                const char *env_kind = env_or_null("EXIT_CODE");
                const char *env_status = env_or_null("EXIT_STATUS");
                const char *env_sr = env_or_null("SERVICE_RESULT");

                if (exit_kind_valid(env_kind)) {
                        if (strcmp(env_kind, "exited") == 0) {
                                /* exited 缺码/非法码 → 整体降级 null（半事实不得保留） */
                                if (re_numeric(env_status)) {
                                        t.exit_kind = env_kind;
                                        t.exit_status = env_status;
                                }
                        } else if (re_signal_name(env_status)) {
                                t.exit_kind = env_kind;
                                t.exit_status = env_status;
                        } else {
                                /* killed/dumped 缺信号名：kind 保留，status 为缺证据 */
                                t.exit_kind = env_kind;
                        }
                }
                t.service_result = re_service_result(env_sr) ? env_sr : NULL;
        }
        return t;
}

/** invocation：显式优先；缺失/`-` 时回退 $INVOCATION_ID；显式与 env 冲突 →
 *  stderr 一次性诊断（warnx），仍采用显式值，不硬失败（D-③ 定案）。 */
static const char *resolve_invocation(const receipt_args *a)
{
        const char *explicit_v = dash_to_null(a->invocation_id);
        const char *env_v = env_or_null("INVOCATION_ID");

        if (explicit_v != NULL) {
                check_token(explicit_v, "invocation-id", false);
                /* 显式值由调用方（知道 systemd invocation）给出，视为权威；
                 * env 仅作回退。若二者不一致，既不静默也不拒绝：在 stderr 留诊断
                 * （进该 unit 的 journal，可被证据链看到），仍采用显式值。
                 * 拒绝会误伤在别的 unit 环境下运行的手工/桥接调用（测试与修复路径）。 */
                if (env_v != NULL && strcmp(explicit_v, env_v) != 0)
                        warnx("note: explicit --invocation-id differs from $INVOCATION_ID; using explicit");
                return explicit_v;
        }
        if (env_v != NULL)
                return check_token(env_v, "invocation-id", false);
        return NULL;
}

/* ───────────────────────── receipt 构造与 digest ───────────────────────── */

typedef struct {
        const char *version;          /* JSON 字面量，如 "1" */
        const char *install_lit;      /* JSON 字面量，如 "\"abc\"" 或 "null" */
        const char *handle_lit;
        const char *boot_lit;
        const char *unit_lit;
        const char *invocation_lit;
        const char *service_result_lit;
        const char *exit_kind_lit;
        const char *exit_status_lit;
} canonical_lits;

/**
 * 构造 digest 输入串。
 * 字段与顺序必须与 runtime/tasks/receipt.js digestOf() 的 canonical 完全一致：
 * version, installId, handle, bootId, unit, systemdInvocationId, serviceResult,
 * exitKind, exitStatus —— 无空格、缺值为 null。
 */
static void canonical_json(const canonical_lits *l, char *out, size_t outsz)
{
        int n = snprintf(out, outsz,
                         "{\"version\":%s,\"installId\":%s,\"handle\":%s,\"bootId\":%s,"
                         "\"unit\":%s,\"systemdInvocationId\":%s,\"serviceResult\":%s,"
                         "\"exitKind\":%s,\"exitStatus\":%s}",
                         l->version, l->install_lit, l->handle_lit, l->boot_lit,
                         l->unit_lit, l->invocation_lit, l->service_result_lit,
                         l->exit_kind_lit, l->exit_status_lit);
        if (n < 0 || (size_t)n >= outsz) {
                warnx("canonical json overflow");
                exit(RC_WRITE);
        }
}

static void digest_from_lits(const canonical_lits *l, char out_hex[65])
{
        char canon[RECEIPT_MAX_BYTES];

        canonical_json(l, canon, sizeof(canon));
        sha256_hex(canon, strlen(canon), out_hex);
}

/** 把受控 token 变成 JSON 字符串字面量（值域已保证无需转义）。 */
static void quote_into(const char *v, char *out, size_t outsz, const char *what)
{
        int n;

        if (v == NULL) {
                if (snprintf(out, outsz, "null") >= (int)outsz)
                        goto overflow;
                return;
        }
        n = snprintf(out, outsz, "\"%s\"", v);
        if (n < 0 || (size_t)n >= outsz) {
 overflow:
                warnx("json literal overflow for %s", what);
                exit(RC_WRITE);
        }
}

/* ───────────────────────── 最小 JSON 读取（既有收据）─────────────────────────
 * 只服务"读回我们自己写出的收据并复算 digest"。为避免猜错转义，遇到任何反斜杠
 * 转义序列一律判为冲突（宁可拒绝，不猜值）。
 */

typedef struct {
        char raw[RECEIPT_MAX_STRING + 8]; /* 含引号的字面量，或 "null"，或数字 */
} json_lit;

/** 在顶层对象里找 `"key"`，返回其值的 JSON 字面量。返回 false = 未找到/格式非法。 */
static bool json_get(const char *buf, const char *key, json_lit *out)
{
        const char *p = buf;
        size_t keylen = strlen(key);

        while (*p && isspace((unsigned char)*p))
                p++;
        if (*p != '{')
                return false;
        p++;

        for (;;) {
                const char *kstart, *vstart;
                size_t klen;

                while (*p && isspace((unsigned char)*p))
                        p++;
                if (*p == '}')
                        return false;             /* 键不存在 */
                if (*p != '"')
                        return false;
                p++;
                kstart = p;
                while (*p && *p != '"') {
                        if (*p == '\\')
                                return false;     /* 键含转义：拒绝 */
                        p++;
                }
                if (*p != '"')
                        return false;
                klen = (size_t)(p - kstart);
                p++;
                while (*p && isspace((unsigned char)*p))
                        p++;
                if (*p != ':')
                        return false;
                p++;
                while (*p && isspace((unsigned char)*p))
                        p++;
                vstart = p;

                /* 解析值，定位其结束位置 */
                if (*p == '"') {
                        p++;
                        while (*p && *p != '"') {
                                if (*p == '\\')
                                        return false; /* 值含转义：拒绝复算 */
                                p++;
                        }
                        if (*p != '"')
                                return false;
                        p++;
                } else if (strncmp(p, "null", 4) == 0) {
                        p += 4;
                } else if (*p == '-' || isdigit((unsigned char)*p)) {
                        if (*p == '-')
                                p++;
                        while (isdigit((unsigned char)*p))
                                p++;
                } else {
                        return false;
                }

                if (klen == keylen && memcmp(kstart, key, keylen) == 0) {
                        size_t vlen = (size_t)(p - vstart);
                        if (vlen >= sizeof(out->raw))
                                return false;
                        if (vlen > 0 && (vstart[0] == '"' || strncmp(vstart, "null", 4) == 0 ||
                                         vstart[0] == '-' || isdigit((unsigned char)vstart[0]))) {
                                memcpy(out->raw, vstart, vlen);
                                out->raw[vlen] = '\0';
                                return true;
                        }
                        return false;
                }

                while (*p && isspace((unsigned char)*p))
                        p++;
                if (*p == ',') {
                        p++;
                        continue;
                }
                if (*p == '}')
                        return false;
                return false;
        }
}

/** 从既有收据字节复算 digest；失败返回 false（调用方按冲突处理，不猜值）。 */
static bool digest_of_existing(const char *buf, char out_hex[65])
{
        json_lit ver, inst, hand, boot, unit, inv, sr, kind, status;
        canonical_lits l;

        if (!json_get(buf, "version", &ver))
                return false;
        if (strcmp(ver.raw, "1") != 0)
                return false;                    /* 版本不符不猜 */
        if (!json_get(buf, "installId", &inst)) return false;
        if (!json_get(buf, "handle", &hand)) return false;
        if (!json_get(buf, "bootId", &boot)) return false;
        if (!json_get(buf, "unit", &unit)) return false;
        if (!json_get(buf, "systemdInvocationId", &inv)) return false;
        if (!json_get(buf, "serviceResult", &sr)) return false;
        if (!json_get(buf, "exitKind", &kind)) return false;
        if (!json_get(buf, "exitStatus", &status)) return false;

        l.version = ver.raw;
        l.install_lit = inst.raw; l.handle_lit = hand.raw; l.boot_lit = boot.raw;
        l.unit_lit = unit.raw;    l.invocation_lit = inv.raw;
        l.service_result_lit = sr.raw; l.exit_kind_lit = kind.raw;
        l.exit_status_lit = status.raw;
        digest_from_lits(&l, out_hex);
        return true;
}

/* ───────────────────────── 目录与文件操作 ───────────────────────── */

static void check_dir(const char *dir)
{
        struct stat st;

        if (lstat(dir, &st) < 0) {
                warnx("receipt directory unavailable");
                exit(RC_WRITE);
        }
        if (S_ISLNK(st.st_mode)) {
                warnx("receipt directory is a symlink");
                exit(RC_WRITE);
        }
        if (!S_ISDIR(st.st_mode)) {
                warnx("receipt path is not a directory");
                exit(RC_WRITE);
        }
}

/**
 * 读取既有收据（带 4KiB 上限，不跟随符号链接）。
 * @return 0 = 不存在（继续发布）；1 = 读到内容（*out 为 NUL 结尾文本）；-1 = 存在但不可用（冲突）
 */
static int read_existing(const char *path, char *out, size_t outsz, size_t *outlen)
{
        struct stat st;
        int fd;
        ssize_t r;
        size_t total = 0;

        if (lstat(path, &st) < 0)
                return 0;                        /* 不存在 → 继续发布 */
        if (!S_ISREG(st.st_mode) || S_ISLNK(st.st_mode))
                return -1;                       /* 非常规文件/符号链接 → 冲突 */
        if (st.st_size > RECEIPT_MAX_BYTES)
                return -1;                       /* 超限 → 冲突，不无界读 */
        fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
        if (fd < 0)
                return -1;
        while (total < outsz - 1) {
                r = read(fd, out + total, outsz - 1 - total);
                if (r < 0) {
                        if (errno == EINTR)
                                continue;
                        close(fd);
                        return -1;
                }
                if (r == 0)
                        break;
                total += (size_t)r;
        }
        close(fd);
        if (total >= outsz - 1)
                return -1;                       /* 超出缓冲：异常，按冲突处理 */
        out[total] = '\0';
        *outlen = total;
        return 1;
}

/** 临时文件名的随机段（getrandom；失败则退回 pid+clock 组合，仍保证 O_EXCL 独占）。 */
static void random_suffix(char out[17])
{
        static const char hexd[] = "0123456789abcdef";
        unsigned char b[8];
        ssize_t got = getrandom(b, sizeof(b), 0);

        if (got != (ssize_t)sizeof(b)) {
                struct timespec ts;
                clock_gettime(CLOCK_MONOTONIC, &ts);
                uint64_t mix = ((uint64_t)ts.tv_nsec << 20) ^ (uint64_t)getpid();
                for (int i = 0; i < 8; i++)
                        b[i] = (unsigned char)(mix >> (8 * (i % 8)));
        }
        for (int i = 0; i < 8; i++) {
                out[i * 2] = hexd[b[i] >> 4];
                out[i * 2 + 1] = hexd[b[i] & 0x0f];
        }
        out[16] = '\0';
}

/* ───────────────────────── receipt 主体 ───────────────────────── */

static int run_receipt(int argc, char **argv)
{
        receipt_args a;
        exit_triple t;
        const char *invocation;
        char final_path[RECEIPT_MAX_PATH];
        char tmp_path[RECEIPT_MAX_PATH];
        char body[RECEIPT_MAX_BYTES];
        char existing[RECEIPT_MAX_BYTES + 1];
        char inv_lit[RECEIPT_MAX_STRING + 4], sr_lit[RECEIPT_MAX_STRING + 4];
        char kind_lit[RECEIPT_MAX_STRING + 4], status_lit[RECEIPT_MAX_STRING + 4];
        char install_lit[RECEIPT_MAX_STRING + 4], handle_lit[RECEIPT_MAX_STRING + 4];
        char boot_lit[RECEIPT_MAX_STRING + 4], unit_lit[RECEIPT_MAX_STRING + 4];
        canonical_lits lits;
        char digest[65], exist_digest[65], suffix[17];
        size_t bodylen, fidx;
        int fd, dirfd, rc;

        parse_receipt_args(argc, argv, &a);

        if (a.receipt_dir == NULL) { warnx("missing --receipt-dir"); return RC_ARG; }
        if (a.install_id == NULL)  { warnx("missing required --install-id"); return RC_ARG; }
        if (a.handle == NULL)      { warnx("missing required --handle"); return RC_ARG; }
        if (a.boot_id == NULL)     { warnx("missing required --boot-id"); return RC_ARG; }
        if (a.unit == NULL)        { warnx("missing required --unit"); return RC_ARG; }
        if (a.receipt_dir[0] != '/') { warnx("receipt-dir must be absolute"); return RC_ARG; }
        if (strstr(a.receipt_dir, "/../") != NULL || strcmp(a.receipt_dir, "..") == 0) {
                warnx("invalid --receipt-dir: path traversal");
                return RC_ARG;
        }

        /* 身份：字符集与长度（与 spec.js / receipt.js 一致） */
        check_token(a.install_id, "install-id", false);
        check_token(a.handle, "handle", false);
        check_token(a.boot_id, "boot-id", false);
        check_token(a.unit, "unit", true);
        if (strncmp(a.handle, "sh-", 3) != 0) {
                warnx("invalid handle prefix");
                return RC_ARG;
        }

        t = resolve_exit_args(&a);
        invocation = resolve_invocation(&a);

        quote_into(invocation, inv_lit, sizeof(inv_lit), "systemdInvocationId");
        quote_into(t.service_result, sr_lit, sizeof(sr_lit), "serviceResult");
        quote_into(t.exit_kind, kind_lit, sizeof(kind_lit), "exitKind");
        quote_into(t.exit_status, status_lit, sizeof(status_lit), "exitStatus");
        quote_into(a.install_id, install_lit, sizeof(install_lit), "installId");
        quote_into(a.handle, handle_lit, sizeof(handle_lit), "handle");
        quote_into(a.boot_id, boot_lit, sizeof(boot_lit), "bootId");
        quote_into(a.unit, unit_lit, sizeof(unit_lit), "unit");

        lits.version = "1";
        lits.install_lit = install_lit; lits.handle_lit = handle_lit;
        lits.boot_lit = boot_lit; lits.unit_lit = unit_lit;
        lits.invocation_lit = inv_lit; lits.service_result_lit = sr_lit;
        lits.exit_kind_lit = kind_lit; lits.exit_status_lit = status_lit;
        digest_from_lits(&lits, digest);

        /* 文件正文：与 receipt.js ALLOWED_KEYS 一致（11 项，含 null 时间戳） */
        rc = snprintf(body, sizeof(body),
                      "{\"version\":%d,\"installId\":%s,\"handle\":%s,\"bootId\":%s,\"unit\":%s,"
                      "\"systemdInvocationId\":%s,\"serviceResult\":%s,\"exitKind\":%s,"
                      "\"exitStatus\":%s,\"writtenRealtime\":null,\"writtenMonotonic\":null}",
                      RECEIPT_VERSION, install_lit, handle_lit, boot_lit, unit_lit,
                      inv_lit, sr_lit, kind_lit, status_lit);
        if (rc < 0 || (size_t)rc >= sizeof(body)) {
                warnx("receipt body overflow");
                return RC_WRITE;
        }
        bodylen = (size_t)rc;
        if (bodylen > RECEIPT_MAX_BYTES) {
                warnx("receipt exceeds %d bytes", RECEIPT_MAX_BYTES);
                return RC_WRITE;
        }

        fidx = (size_t)snprintf(final_path, sizeof(final_path), "%s/%s.receipt.json",
                                a.receipt_dir, a.handle);
        if (fidx >= sizeof(final_path)) {
                warnx("receipt path too long");
                return RC_WRITE;
        }
        if (strstr(final_path, "..") != NULL || strchr(a.handle, '/') != NULL) {
                warnx("derived filename unsafe");
                return RC_WRITE;
        }

        check_dir(a.receipt_dir);

        /* 幂等 / 冲突判定 */
        {
                size_t elen = 0;
                int got = read_existing(final_path, existing, sizeof(existing), &elen);

                if (got < 0) {
                        warnx("existing receipt is not a usable regular file");
                        return RC_CONFLICT;
                }
                if (got == 1) {
                        if (!digest_of_existing(existing, exist_digest)) {
                                warnx("existing receipt unparsable; refusing to overwrite");
                                return RC_CONFLICT;
                        }
                        return (strcmp(exist_digest, digest) == 0) ? RC_OK : RC_CONFLICT;
                }
        }

        random_suffix(suffix);
        fidx = (size_t)snprintf(tmp_path, sizeof(tmp_path), "%s/.receipt-%s.tmp",
                                a.receipt_dir, suffix);
        if (fidx >= sizeof(tmp_path)) {
                warnx("temp path too long");
                return RC_WRITE;
        }

        fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (fd < 0) {
                warnx("cannot create temp receipt: %s", strerror(errno));
                return RC_WRITE;
        }

        /* 完整写入（短写循环） */
        {
                size_t off = 0;
                while (off < bodylen) {
                        ssize_t w = write(fd, body + off, bodylen - off);
                        if (w < 0) {
                                if (errno == EINTR)
                                        continue;
                                warnx("write failed: %s", strerror(errno));
                                close(fd);
                                unlink(tmp_path);
                                return RC_WRITE;
                        }
                        off += (size_t)w;
                }
        }
        if (fsync(fd) < 0) {
                warnx("fsync failed: %s", strerror(errno));
                close(fd);
                unlink(tmp_path);
                return RC_WRITE;
        }
        if (close(fd) < 0) {
                warnx("close failed: %s", strerror(errno));
                unlink(tmp_path);
                return RC_WRITE;
        }

        /* 原子发布且不覆盖：link 在目标已存在时原子失败（EEXIST） */
        if (link(tmp_path, final_path) < 0) {
                if (errno == EEXIST) {
                        size_t elen = 0;
                        int got = read_existing(final_path, existing, sizeof(existing), &elen);

                        unlink(tmp_path);
                        if (got == 1 && digest_of_existing(existing, exist_digest) &&
                            strcmp(exist_digest, digest) == 0)
                                return RC_OK;            /* 并发发布者写了同内容 → 幂等 */
                        warnx("identity conflict");
                        return RC_CONFLICT;
                }
                warnx("publish failed: %s", strerror(errno));
                unlink(tmp_path);
                return RC_WRITE;
        }

        unlink(tmp_path);                                /* 临时名不可见后即可删除 */

        dirfd = open(a.receipt_dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (dirfd >= 0) {
                if (fsync(dirfd) < 0)
                        warnx("directory fsync failed (receipt already published): %s",
                              strerror(errno));
                close(dirfd);
        } else
                warnx("cannot open receipt dir for fsync: %s", strerror(errno));

        return RC_OK;
}

/* ───────────────────────── journal 子命令 ───────────────────────── */

#define JOURNAL_DEFAULT_LIMIT     64
#define JOURNAL_MAX_LIMIT         1024
#define JOURNAL_MAX_MESSAGE       1048576   /* 单条 MESSAGE 上限 1MiB */
#define JOURNAL_MAX_OUTPUT        2097152   /* stdout 两段式 JSON 总量上限 2MiB */

/* Base64（标准表，无填充变体不用；此处带 = 填充） */
static void b64_encode(const unsigned char *in, size_t n, char *out, size_t outsz)
{
        static const char tbl[] =
                "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        size_t i = 0, o = 0;

        if (outsz < 1)
                return;
        while (i + 2 < n && o + 4 < outsz) {
                uint32_t v = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8) | in[i + 2];
                out[o++] = tbl[(v >> 18) & 63];
                out[o++] = tbl[(v >> 12) & 63];
                out[o++] = tbl[(v >> 6) & 63];
                out[o++] = tbl[v & 63];
                i += 3;
        }
        if (i < n) {
                uint32_t v = (uint32_t)in[i] << 16;
                out[o++] = tbl[(v >> 18) & 63];
                if (i + 1 < n) {
                        v |= (uint32_t)in[i + 1] << 8;
                        out[o++] = tbl[(v >> 12) & 63];
                        out[o++] = tbl[(v >> 6) & 63];
                        out[o++] = '=';
                } else {
                        out[o++] = tbl[(v >> 12) & 63];
                        out[o++] = '=';
                        out[o++] = '=';
                }
        }
        if (o < outsz)
                out[o] = '\0';
}

/** 校验整段缓冲是否为合法 UTF-8（供 encoding 标记；reader 仍会在分片上复检）。 */
static bool is_valid_utf8(const unsigned char *s, size_t n)
{
        size_t i = 0;

        while (i < n) {
                unsigned char c = s[i];
                if (c < 0x80) {
                        i++;
                } else if ((c & 0xe0) == 0xc0) {
                        if (i + 1 >= n || (s[i + 1] & 0xc0) != 0x80)
                                return false;
                        if (c < 0xc2)
                                return false;   /* 过长编码 */
                        i += 2;
                } else if ((c & 0xf0) == 0xe0) {
                        if (i + 2 >= n || (s[i + 1] & 0xc0) != 0x80 || (s[i + 2] & 0xc0) != 0x80)
                                return false;
                        if (c == 0xe0 && s[i + 1] < 0xa0)
                                return false;
                        if (c == 0xed && s[i + 1] >= 0xa0)
                                return false;   /* 代理区 */
                        i += 3;
                } else if ((c & 0xf8) == 0xf0) {
                        if (i + 3 >= n || (s[i + 1] & 0xc0) != 0x80 ||
                            (s[i + 2] & 0xc0) != 0x80 || (s[i + 3] & 0xc0) != 0x80)
                                return false;
                        if (c == 0xf0 && s[i + 1] < 0x90)
                                return false;
                        if (c == 0xf4 && s[i + 1] >= 0x90)
                                return false;
                        i += 4;
                } else {
                        return false;
                }
        }
        return true;
}

/* 输出缓冲 */
typedef struct {
        char *buf;
        size_t len;
        size_t cap;
        bool overflow;
} jbuf;

static void jbuf_add(jbuf *b, const char *s)
{
        size_t n = strlen(s);

        if (b->overflow)
                return;
        if (b->len + n >= b->cap) {
                b->overflow = true;
                return;
        }
        memcpy(b->buf + b->len, s, n);
        b->len += n;
        b->buf[b->len] = '\0';
}

static void jbuf_addf(jbuf *b, const char *fmt, ...)
{
        va_list ap, ap2;
        int n;
        char *tmp;

        /* 两遍 vsnprintf：先量长再写。禁止用固定小缓冲区——base64/游标动辄数万字节，
         * 否则会被误判为“输出超限”（真机巨行实测暴露）。 */
        va_start(ap, fmt);
        va_copy(ap2, ap);
        n = vsnprintf(NULL, 0, fmt, ap);
        va_end(ap);
        if (n < 0) {
                va_end(ap2);
                b->overflow = true;
                return;
        }
        tmp = malloc((size_t)n + 1);
        if (tmp == NULL) {
                va_end(ap2);
                b->overflow = true;
                return;
        }
        vsnprintf(tmp, (size_t)n + 1, fmt, ap2);
        va_end(ap2);
        jbuf_add(b, tmp);
        free(tmp);
}

/** JSON 字符串转义（cursor 等由 sd-journal 产出的串）。 */
static void jbuf_add_json_string(jbuf *b, const char *s)
{
        jbuf_add(b, "\"");
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
                char esc[8];
                switch (*p) {
                case '"':  jbuf_add(b, "\\\""); break;
                case '\\': jbuf_add(b, "\\\\"); break;
                case '\n': jbuf_add(b, "\\n"); break;
                case '\r': jbuf_add(b, "\\r"); break;
                case '\t': jbuf_add(b, "\\t"); break;
                default:
                        if (*p < 0x20) {
                                snprintf(esc, sizeof(esc), "\\u%04x", *p);
                                jbuf_add(b, esc);
                        } else {
                                char one[2] = { (char)*p, '\0' };
                                jbuf_add(b, one);
                        }
                }
        }
        jbuf_add(b, "\"");
}

/** 预估 jbuf_add_json_string(s) 写入字节数（含首尾双引号），用于 2MiB 软停批预判。 */
static size_t json_string_escaped_len(const char *s)
{
        size_t len = 2;
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
                switch (*p) {
                case '"':
                case '\\':
                case '\n':
                case '\r':
                case '\t':
                        len += 2;
                        break;
                default:
                        len += (*p < 0x20) ? 6 : 1;
                        break;
                }
        }
        return len;
}

typedef struct {
        const char *boot_id, *invocation_id, *unit, *cursor, *journal_dir;
        long limit;
        bool have_since, have_until;
        uint64_t since_realtime, until_realtime;
} journal_args;

static bool journal_known_key(const char *k)
{
        static const char *keys[] = {
                "boot-id", "invocation-id", "unit", "cursor", "limit",
                "since-realtime", "until-realtime", "journal-dir", NULL,
        };
        for (size_t i = 0; keys[i]; i++)
                if (strcmp(k, keys[i]) == 0)
                        return true;
        return false;
}

static bool parse_u64(const char *s, uint64_t *out)
{
        uint64_t v = 0;
        const char *p = s;

        if (s == NULL || *s == '\0')
                return false;
        for (; *p; p++) {
                if (!isdigit((unsigned char)*p))
                        return false;
                if (v > (UINT64_MAX - 9) / 10)
                        return false;
                v = v * 10 + (uint64_t)(*p - '0');
        }
        *out = v;
        return true;
}

static int parse_journal_args(int argc, char **argv, journal_args *a)
{
        int i;

        memset(a, 0, sizeof(*a));
        a->limit = JOURNAL_DEFAULT_LIMIT;
        if (argc == 0 || strcmp(argv[0], "read") != 0) {
                warnx("journal: expected 'read' subcommand");
                return RC_ARG;
        }
        for (i = 1; i < argc; i += 2) {
                const char *key;

                if (argv[i][0] != '-' || argv[i][1] != '-') {
                        warnx("journal: expected --key");
                        return RC_ARG;
                }
                if (i + 1 >= argc) {
                        warnx("journal: missing value for %s", argv[i]);
                        return RC_ARG;
                }
                key = argv[i] + 2;
                if (!journal_known_key(key)) {
                        warnx("journal: unknown option: --%s", key);
                        return RC_ARG;
                }
                if (strcmp(key, "boot-id") == 0) {
                        if (a->boot_id) { warnx("journal: duplicate --%s", key); return RC_ARG; }
                        a->boot_id = argv[i + 1];
                } else if (strcmp(key, "invocation-id") == 0) {
                        if (a->invocation_id) { warnx("journal: duplicate --%s", key); return RC_ARG; }
                        a->invocation_id = argv[i + 1];
                } else if (strcmp(key, "unit") == 0) {
                        if (a->unit) { warnx("journal: duplicate --%s", key); return RC_ARG; }
                        a->unit = argv[i + 1];
                } else if (strcmp(key, "cursor") == 0) {
                        if (a->cursor) { warnx("journal: duplicate --%s", key); return RC_ARG; }
                        a->cursor = argv[i + 1];
                } else if (strcmp(key, "journal-dir") == 0) {
                        if (a->journal_dir) { warnx("journal: duplicate --%s", key); return RC_ARG; }
                        a->journal_dir = argv[i + 1];
                } else if (strcmp(key, "limit") == 0) {
                        uint64_t v;
                        if (!parse_u64(argv[i + 1], &v) || v == 0 || v > JOURNAL_MAX_LIMIT) {
                                warnx("journal: invalid --limit");
                                return RC_ARG;
                        }
                        a->limit = (long)v;
                } else if (strcmp(key, "since-realtime") == 0) {
                        if (!parse_u64(argv[i + 1], &a->since_realtime)) {
                                warnx("journal: invalid --since-realtime");
                                return RC_ARG;
                        }
                        a->have_since = true;
                } else { /* until-realtime */
                        if (!parse_u64(argv[i + 1], &a->until_realtime)) {
                                warnx("journal: invalid --until-realtime");
                                return RC_ARG;
                        }
                        a->have_until = true;
                }
        }
        if ((argc - 1) % 2 != 0) {
                warnx("journal: options must be --key value pairs");
                return RC_ARG;
        }
        if (a->boot_id == NULL || a->invocation_id == NULL || a->unit == NULL) {
                warnx("journal: missing required --boot-id/--invocation-id/--unit");
                return RC_ARG;
        }
        check_token(a->boot_id, "boot-id", false);
        check_token(a->invocation_id, "invocation-id", false);
        check_token(a->unit, "unit", true);
        if (a->cursor != NULL) {
                if (strlen(a->cursor) > 2048) {
                        warnx("journal: cursor too long");
                        return RC_ARG;
                }
        }
        if (a->journal_dir != NULL) {
                if (a->journal_dir[0] != '/' || strstr(a->journal_dir, "/../") != NULL) {
                        warnx("journal: --journal-dir must be an absolute clean path");
                        return RC_ARG;
                }
        }
        return 0;
}

static int run_journal(int argc, char **argv)
{
        journal_args a;
        sd_journal *j = NULL;
        char *output = NULL;
        jbuf ob = { NULL, 0, JOURNAL_MAX_OUTPUT, false };
        int rc, r;
        long emitted = 0;
        bool end_of_log = false;
        char next_jc[2048] = "";
        bool have_next = false;

        rc = parse_journal_args(argc, argv, &a);
        if (rc != 0)
                return rc;

        if (a.journal_dir != NULL)
                r = sd_journal_open_directory(&j, a.journal_dir, 0);
        else
                r = sd_journal_open(&j, SD_JOURNAL_LOCAL_ONLY);
        if (r < 0) {
                warnx("journal: open failed: %s", strerror(-r));
                return 3;   /* LOG_UNAVAILABLE */
        }

        /* D-⑤ 前提补正（2026-10-01）：置数据阈值 0，令 sd_journal_get_data 返回
         * 完整字段值。libsystemd 默认阈值会对超长 MESSAGE 截短返回，使下方
         * 「单条 > JOURNAL_MAX_MESSAGE 即退出 3」的判定作用于被截短的 dlen 而失效。
         * 阈值 0 = 不限制；仅影响本进程读取长度，不改 journal 自身存储。
         * 失败不致命：退化为默认阈值行为（判定可能不完整），但不得静默——
         * 经 stderr 诊断（进该 unit journal），D_REPORT 据此说明是否完整取值。 */
        r = sd_journal_set_data_threshold(j, 0);
        if (r < 0) {
                warnx("journal: set_data_threshold(0) failed: %s (single-record limit may be judged on truncated data)",
                      strerror(-r));
        }

        /* 精确身份过滤（AND 匹配） */
        {
                char match[512];
                const struct { const char *prefix; const char *val; } ms[] = {
                        { "_BOOT_ID=", a.boot_id },
                        { "_SYSTEMD_INVOCATION_ID=", a.invocation_id },
                        { "_SYSTEMD_UNIT=", a.unit },
                };
                for (size_t i = 0; i < sizeof(ms) / sizeof(ms[0]); i++) {
                        snprintf(match, sizeof(match), "%s%s", ms[i].prefix, ms[i].val);
                        r = sd_journal_add_match(j, match, strlen(match));
                        if (r < 0) {
                                warnx("journal: add_match failed: %s", strerror(-r));
                                sd_journal_close(j);
                                return 2;   /* 身份/参数错误 */
                        }
                }
        }

        /* 定位起点 */
        if (a.cursor != NULL) {
                r = sd_journal_seek_cursor(j, a.cursor);
                if (r < 0) {
                        warnx("journal: seek_cursor failed: %s", strerror(-r));
                        sd_journal_close(j);
                        return 4;   /* CURSOR_EXPIRED */
                }
                r = sd_journal_next(j);
                if (r <= 0) {
                        /* 游标指向处的记录已不在可见集合（归档被删/轮转过期）：显式诊断，不静默回头 */
                        warnx("journal: cursor no longer resolves to a record (expired)");
                        sd_journal_close(j);
                        return 4;   /* CURSOR_EXPIRED */
                }
                r = sd_journal_test_cursor(j, a.cursor);
                if (r <= 0) {
                        warnx("journal: cursor not exactly positioned");
                        sd_journal_close(j);
                        return 4;   /* CURSOR_EXPIRED：不静默跳到邻近记录 */
                }
        } else {
                r = sd_journal_seek_head(j);
                if (r < 0) {
                        warnx("journal: seek_head failed: %s", strerror(-r));
                        sd_journal_close(j);
                        return 3;
                }
                r = sd_journal_next(j);
                if (r == 0)
                        end_of_log = true;   /* 无匹配记录 */
                else if (r < 0) {
                        warnx("journal: next failed: %s", strerror(-r));
                        sd_journal_close(j);
                        return 3;
                }
        }

        output = malloc(JOURNAL_MAX_OUTPUT);
        if (output == NULL) {
                warnx("journal: out of memory");
                sd_journal_close(j);
                return 3;
        }
        ob.buf = output;
        ob.buf[0] = '\0';
        jbuf_add(&ob, "[");

        while (!end_of_log && emitted < a.limit && !ob.overflow) {
                char jc[2048];
                char *jc_alloc = NULL;
                const void *data;
                size_t dlen = 0;
                const unsigned char *msg = NULL;
                size_t mlen = 0;
                char b64[JOURNAL_MAX_MESSAGE * 4 / 3 + 8];
                bool utf8_ok;

                r = sd_journal_get_cursor(j, &jc_alloc);
                if (r < 0 || jc_alloc == NULL || strlen(jc_alloc) >= sizeof(jc)) {
                        free(jc_alloc);
                        warnx("journal: get_cursor failed");
                        ob.overflow = true;
                        break;
                }
                strcpy(jc, jc_alloc);
                free(jc_alloc);
                if (strlen(jc) == 0) {
                        warnx("journal: empty cursor");
                        ob.overflow = true;
                        break;
                }

                r = sd_journal_get_data(j, "MESSAGE", &data, &dlen);
                if (r == -ENODATA) {
                        msg = (const unsigned char *)"";
                        mlen = 0;
                } else if (r < 0) {
                        warnx("journal: get_data failed: %s", strerror(-r));
                        ob.overflow = true;
                        break;
                } else {
                        const unsigned char *p = data;
                        size_t n = dlen;
                        /* 去掉 "MESSAGE=" 前缀 */
                        if (n >= 8 && memcmp(p, "MESSAGE=", 8) == 0) {
                                p += 8;
                                n -= 8;
                        }
                        if (n > JOURNAL_MAX_MESSAGE) {
                                warnx("journal: single MESSAGE exceeds %d bytes",
                                      JOURNAL_MAX_MESSAGE);
                                sd_journal_close(j);
                                free(output);
                                return 3;   /* 超限显式失败，不截断冒充读尽 */
                        }
                        msg = p;
                        mlen = n;
                }

                utf8_ok = is_valid_utf8(msg, mlen);
                {
                        /* 字节预算软停批：预估本条 JSON 长度 + 尾行预留（nextJournalCursor + endOfLog）。
                         * 若 emitted > 0 且写入本条会撞穿 JOURNAL_MAX_OUTPUT，不丢弃已编码记录，
                         * 直接以当前未消费记录的 jc 作为 nextJournalCursor 软停返回。 */
                        const size_t b64_len = ((mlen + 2) / 3) * 4;
                        const size_t jc_json_len = json_string_escaped_len(jc);
                        const size_t enc_len = utf8_ok ? 4 : 8;
                        const size_t rec_bytes = (emitted > 0 ? 1 : 0)
                                + 17 + jc_json_len + 16 + b64_len + 14 + enc_len + 2;
                        const size_t trailer_reserve = sizeof(next_jc) * 2 + 128;
                        if (emitted > 0 && ob.len + rec_bytes + trailer_reserve >= ob.cap) {
                                strcpy(next_jc, jc);
                                have_next = true;
                                end_of_log = false;
                                break;
                        }
                }

                b64_encode(msg, mlen, b64, sizeof(b64));
                if (emitted > 0)
                        jbuf_add(&ob, ",");
                jbuf_add(&ob, "{\"journalCursor\":");
                jbuf_add_json_string(&ob, jc);
                jbuf_addf(&ob, ",\"messageB64\":\"%s\",\"encoding\":\"%s\"}",
                          b64, utf8_ok ? "utf8" : "non-utf8");
                emitted++;

                r = sd_journal_next(j);
                if (r == 0) {
                        end_of_log = true;
                        have_next = false;
                        break;
                }
                if (r < 0) {
                        warnx("journal: next failed: %s", strerror(-r));
                        ob.overflow = true;
                        break;
                }
                if (emitted >= a.limit) {
                        char *nc = NULL;
                        r = sd_journal_get_cursor(j, &nc);
                        if (r == 0 && nc != NULL && strlen(nc) < sizeof(next_jc)) {
                                strcpy(next_jc, nc);
                                have_next = true;
                        }
                        free(nc);
                        end_of_log = false;
                        break;
                }
        }

        if (ob.overflow) {
                warnx("journal: output exceeds cap or read error; refusing partial result");
                sd_journal_close(j);
                free(output);
                return 3;
        }

        jbuf_add(&ob, "]");
        jbuf_add(&ob, "\n{\"nextJournalCursor\":");
        if (have_next)
                jbuf_add_json_string(&ob, next_jc);
        else
                jbuf_add(&ob, "null");
        jbuf_addf(&ob, ",\"endOfLog\":%s}\n", end_of_log ? "true" : "false");
        if (ob.overflow) {
                warnx("journal: output exceeds cap; refusing partial result");
                sd_journal_close(j);
                free(output);
                return 3;
        }

        fputs(ob.buf, stdout);
        fflush(stdout);
        sd_journal_close(j);
        free(output);
        return 0;
}

/* ───────────────────────── lock 子命令 ───────────────────────── */

static volatile sig_atomic_t lock_stop = 0;

static void lock_signal_handler(int sig)
{
        (void)sig;
        lock_stop = 1;
}

/** 解析 lock 参数：只接受一个绝对 --path，拒绝未知/重复/相对/含 `..` 的路径。 */
static int parse_lock_args(int argc, char **argv, const char **path_out)
{
        const char *path = NULL;
        int i;

        for (i = 0; i < argc; i += 2) {
                if (argv[i][0] != '-' || argv[i][1] != '-') {
                        warnx("lock: expected --path");
                        return RC_ARG;
                }
                if (i + 1 >= argc) {
                        warnx("lock: missing value for %s", argv[i]);
                        return RC_ARG;
                }
                if (strcmp(argv[i] + 2, "path") != 0) {
                        warnx("lock: unknown option: %s", argv[i]);
                        return RC_ARG;
                }
                if (path != NULL) {
                        warnx("lock: duplicate --path");
                        return RC_ARG;
                }
                path = argv[i + 1];
        }
        if (argc % 2 != 0) {
                warnx("lock: options must be --key value pairs");
                return RC_ARG;
        }
        if (path == NULL || path[0] == '\0') {
                warnx("lock: missing --path");
                return RC_ARG;
        }
        if (path[0] != '/') {
                warnx("lock: --path must be absolute");
                return RC_ARG;
        }
        if (strlen(path) > RECEIPT_MAX_PATH) {
                warnx("lock: --path too long");
                return RC_ARG;
        }
        if (strstr(path, "/../") != NULL ||
            (strlen(path) >= 3 && strcmp(path + strlen(path) - 3, "/..") == 0)) {
                warnx("lock: --path must not contain '..'");
                return RC_ARG;
        }
        *path_out = path;
        return RC_OK;
}

/**
 * 常驻持锁：成功输出 `LOCKED\n` 后阻塞到 stdin EOF 或 SIGTERM。
 * 锁由本进程 fd 持有；进程退出（含被信号杀死）时内核自动释放，无需清理锁文件。
 */
static int run_lock(int argc, char **argv)
{
        const char *path = NULL;
        const pid_t orig_ppid = getppid();
        struct sigaction sa;
        struct pollfd pfd;
        int fd, rc;

        rc = parse_lock_args(argc, argv, &path);
        if (rc != 0)
                return rc;

        fd = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (fd < 0) {
                warnx("lock: open %s failed: %s", path, strerror(errno));
                return RC_WRITE;
        }

        if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
                int err = errno;
                close(fd);
                if (err == EWOULDBLOCK || err == EAGAIN) {
                        warnx("lock: already held: %s", path);
                        return RC_LOCKED;
                }
                warnx("lock: flock %s failed: %s", path, strerror(err));
                return RC_WRITE;
        }

        /* 握手：调用方以 stdout 首行 LOCKED 判定持锁成功。 */
        if (fputs("LOCKED\n", stdout) == EOF || fflush(stdout) != 0) {
                warnx("lock: failed to write LOCKED handshake: %s", strerror(errno));
                flock(fd, LOCK_UN);
                close(fd);
                return RC_WRITE;
        }

        memset(&sa, 0, sizeof(sa));
        sa.sa_handler = lock_signal_handler;
        sigemptyset(&sa.sa_mask);
        sa.sa_flags = 0;
        if (sigaction(SIGTERM, &sa, NULL) != 0 || sigaction(SIGINT, &sa, NULL) != 0) {
                warnx("lock: sigaction failed: %s", strerror(errno));
                flock(fd, LOCK_UN);
                close(fd);
                return RC_WRITE;
        }

        /* 防孤儿兜底：父进程退出时由内核直发 SIGTERM，并立即复核 ppid 消除设置前竞态。 */
        if (prctl(PR_SET_PDEATHSIG, SIGTERM) != 0)
                warnx("lock: prctl(PR_SET_PDEATHSIG) failed: %s", strerror(errno));
        if (getppid() != orig_ppid)
                lock_stop = 1;

        pfd.fd = STDIN_FILENO;
        pfd.events = POLLIN;
        pfd.revents = 0;
        while (!lock_stop) {
                char buf[256];
                ssize_t n;
                int pr = poll(&pfd, 1, 1000);

                if (pr < 0) {
                        if (errno == EINTR)
                                continue;
                        warnx("lock: poll stdin failed: %s", strerror(errno));
                        break;
                }
                if (pr == 0) {
                        if (getppid() != orig_ppid)
                                break;
                        continue;
                }
                if (pfd.revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) {
                        n = read(STDIN_FILENO, buf, sizeof(buf));
                        if (n == 0)
                                break;   /* stdin EOF：调用方退出或主动 release */
                        if (n < 0) {
                                if (errno == EINTR || errno == EAGAIN)
                                        continue;
                                warnx("lock: read stdin failed: %s", strerror(errno));
                                break;
                        }
                        /* 意外数据：忽略并继续读到 EOF。 */
                }
        }

        if (flock(fd, LOCK_UN) != 0)
                warnx("lock: unlock failed: %s", strerror(errno));
        if (close(fd) != 0)
                warnx("lock: close failed: %s", strerror(errno));
        return RC_OK;
}

/* ───────────────────────── 入口 ───────────────────────── */

#ifndef TASK_HELPER_NO_MAIN
int main(int argc, char **argv)
{
        if (argc < 2) {
                warnx("missing subcommand");
                return RC_ARG;
        }
        if (strcmp(argv[1], "receipt") == 0)
                return run_receipt(argc - 2, argv + 2);
        if (strcmp(argv[1], "journal") == 0)
                return run_journal(argc - 2, argv + 2);
        if (strcmp(argv[1], "lock") == 0)
                return run_lock(argc - 2, argv + 2);
        warnx("unknown subcommand");
        return RC_ARG;
}
#endif
