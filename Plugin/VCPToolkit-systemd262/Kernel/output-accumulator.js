/**
 * VCPToolkit / Kernel / output-accumulator.js
 * 同源: pi coding-agent dist/core/tools/output-accumulator.js (CJS 移植)
 *
 * 流式输出累积器:内存有界(滚动尾窗口),超限自动落临时文件。
 * ShellRun 用它做"Token 预算裁剪"——正文只吐尾部窗口,全量给 fullOutputPath。
 */
const { randomBytes } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } = require('./truncate.js');

function defaultTempFilePath(prefix) {
    const id = randomBytes(8).toString('hex');
    // Ubuntu 24.04 特化: 强制使用磁盘缓存, 严禁使用内存盘 (tmpfs /tmp)
    const fs = require('node:fs');
    const path = require('node:path');
    const logDir = path.join(__dirname, '../../tmp/VCPToolkit-systemd262');
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
    return path.join(logDir, `${prefix}-${id}.log`);
}

function byteLength(text) {
    return Buffer.byteLength(text, 'utf-8');
}

/**
 * 增量跟踪流式输出,内存有界。
 * - 用 TextDecoder 流式解码追加块
 * - 只保留解码后的滚动尾窗口(2×maxBytes)
 * - 全量需要保留时开临时文件写盘
 */
class OutputAccumulator {
    constructor(options = {}) {
        this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
        this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
        this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
        this.tempFilePrefix = options.tempFilePrefix ?? 'vcptoolkit-output';
        this.decoder = new TextDecoder();
        this.rawChunks = [];
        this.tailText = '';
        this.tailBytes = 0;
        this.tailStartsAtLineBoundary = true;
        this.totalRawBytes = 0;
        this.totalDecodedBytes = 0;
        this.completedLines = 0;
        this.totalLines = 0;
        this.currentLineBytes = 0;
        this.hasOpenLine = false;
        this.finished = false;
        this.tempFilePath = undefined;
        this.tempFileStream = undefined;
    }

    append(data) {
        if (this.finished) {
            throw new Error('Cannot append to a finished output accumulator');
        }
        this.totalRawBytes += data.length;
        this.appendDecodedText(this.decoder.decode(data, { stream: true }));
        if (this.tempFileStream || this.shouldUseTempFile()) {
            this.ensureTempFile();
            this.tempFileStream?.write(data);
        } else if (data.length > 0) {
            this.rawChunks.push(data);
        }
    }

    finish() {
        if (this.finished) return;
        this.finished = true;
        this.appendDecodedText(this.decoder.decode());
        if (this.shouldUseTempFile()) this.ensureTempFile();
    }

    snapshot(options = {}) {
        const tailTruncation = truncateTail(this.getSnapshotText(), {
            maxLines: this.maxLines,
            maxBytes: this.maxBytes,
        });
        const truncated = this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes;
        const truncatedBy = truncated
            ? (tailTruncation.truncatedBy ?? (this.totalDecodedBytes > this.maxBytes ? 'bytes' : 'lines'))
            : null;
        const truncation = {
            ...tailTruncation,
            truncated,
            truncatedBy,
            totalLines: this.totalLines,
            totalBytes: this.totalDecodedBytes,
            maxLines: this.maxLines,
            maxBytes: this.maxBytes,
        };
        if (options.persistIfTruncated && truncation.truncated) {
            this.ensureTempFile();
        }
        return {
            content: truncation.content,
            truncation,
            fullOutputPath: this.tempFilePath,
        };
    }

    async closeTempFile() {
        if (!this.tempFileStream) return;
        const stream = this.tempFileStream;
        this.tempFileStream = undefined;
        await new Promise((resolve, reject) => {
            const onError = (error) => {
                stream.off('finish', onFinish);
                reject(error);
            };
            const onFinish = () => {
                stream.off('error', onError);
                resolve();
            };
            stream.once('error', onError);
            stream.once('finish', onFinish);
            stream.end();
        });
    }

    getLastLineBytes() {
        return this.currentLineBytes;
    }

    appendDecodedText(text) {
        if (text.length === 0) return;
        const bytes = byteLength(text);
        this.totalDecodedBytes += bytes;
        this.tailText += text;
        this.tailBytes += bytes;
        if (this.tailBytes > this.maxRollingBytes * 2) {
            this.trimTail();
        }
        let newlines = 0;
        let lastNewline = -1;
        for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
            newlines++;
            lastNewline = i;
        }
        if (newlines === 0) {
            this.currentLineBytes += bytes;
            this.hasOpenLine = true;
        } else {
            this.completedLines += newlines;
            const tail = text.slice(lastNewline + 1);
            this.currentLineBytes = byteLength(tail);
            this.hasOpenLine = tail.length > 0;
        }
        this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0);
    }

    trimTail() {
        const buffer = Buffer.from(this.tailText, 'utf-8');
        if (buffer.length <= this.maxRollingBytes) {
            this.tailBytes = buffer.length;
            return;
        }
        let start = buffer.length - this.maxRollingBytes;
        while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
        this.tailStartsAtLineBoundary = start === 0
            ? this.tailStartsAtLineBoundary
            : buffer[start - 1] === 0x0a;
        this.tailText = buffer.subarray(start).toString('utf-8');
        this.tailBytes = byteLength(this.tailText);
    }

    getSnapshotText() {
        if (this.tailStartsAtLineBoundary) return this.tailText;
        const firstNewline = this.tailText.indexOf('\n');
        return firstNewline === -1 ? this.tailText : this.tailText.slice(firstNewline + 1);
    }

    shouldUseTempFile() {
        return (this.totalRawBytes > this.maxBytes
            || this.totalDecodedBytes > this.maxBytes
            || this.totalLines > this.maxLines);
    }

    ensureTempFile() {
        if (this.tempFilePath) return;
        this.tempFilePath = defaultTempFilePath(this.tempFilePrefix);
        this.tempFileStream = createWriteStream(this.tempFilePath);
        for (const chunk of this.rawChunks) {
            this.tempFileStream.write(chunk);
        }
        this.rawChunks = [];
    }
}

module.exports = { OutputAccumulator };
