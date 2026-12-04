// modules/vcpLoop/toolExecutor.js
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { cosineSimilarity } = require('../../EmbeddingUtils');
const { findLastRealUserMessage } = require('../messageProcessor');
const toolCallRecordStore = require('../toolCallRecordStore');
const { referencesVault } = require('../protectedToolArgs');
const jevRiverReranker = require('../jevRiverReranker'); // river semantic:N 的级联第二阶段
const jevToolCallExp = require('../jevToolCallExp');
const protocolCorrection = require('./protocolCorrection');
const { NATIVE_CALL_ID } = require('../nativeToolLoop');

const VCP_TIMED_CONTACTS_DIR = path.join(__dirname, '..', '..', 'VCPTimedContacts');
const JEV_PLANNING_ERROR = Symbol('jevPlanningError');
const cursorAliasStore = new Map();
const CURSOR_ALIAS_PREFIX = 'cur-';
const CURSOR_ALIAS_MAX_SIZE = 500;
const CURSOR_ALIAS_TTL_MS = 2 * 60 * 60 * 1000;
const FULL_SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const FILE_HASH_TRAILER_RE = /\r?\n\r?\n\[FILE_HASH:\s*[0-9a-fA-F]{64}\](?=\r?\n\r?\n=== \[|$)/g;
const FILE_HASH_STATE_MAX_SCOPES = 200;
const FILE_HASH_STATE_MAX_PATHS = 500;
const FILE_HASH_STATE_TTL_MS = 2 * 60 * 60 * 1000;
const fileHashState = new Map();
const conflictCounter = new Map();
const VCP_INFO_OUTPUT_MAX_CHARS = 6000;

const READFILE_PAGING_TRAILER_RE = /\r?\n\r?\n\[(?:Showing lines [^\]]+|\d+ more lines in file)\. Use offset=\d+ to continue\.\](?=\r?\n\r?\n=== \[|$)/g;

const DEFAULT_TOOLKIT_CWD = '/opt/VCPToolBox';
const SCOPE_ANCHOR_MIN_CHARS = 32;
const SCOPE_ANCHOR_MAX_USER_MSGS = 3;

function normalizeToolkitPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
  const baseDir = (process.env.VCP_TOOLKIT_CWD && process.env.VCP_TOOLKIT_CWD.trim()) || DEFAULT_TOOLKIT_CWD;
  return path.resolve(baseDir, trimmed);
}

function resolveFileHashScopeKey(clientIp, contextMessages = [], sessionId = null) {
  if (typeof sessionId === 'string' && sessionId.trim()) {
    return `sess:${sessionId.trim()}`;
  }
  if (Array.isArray(contextMessages) && contextMessages.length > 0) {
    let sysPrefix = '';
    const userAnchors = [];
    let anchorChars = 0;
    for (const msg of contextMessages) {
      if (!sysPrefix && msg?.role === 'system') {
        const sysText = getMessageTextContent(msg).trim();
        if (sysText) sysPrefix = sysText.slice(0, 128);
        continue;
      }
      if (msg?.role !== 'user') continue;
      const text = getMessageTextContent(msg).trim();
      if (!text) continue;
      if (/^(?:\[系统(?!通知)[^\]]*\]|<!-- VCP_TOOL_PAYLOAD -->)/.test(text)) continue;
      const snippet = text.slice(0, 512);
      userAnchors.push(snippet);
      anchorChars += snippet.length;
      if (anchorChars >= SCOPE_ANCHOR_MIN_CHARS || userAnchors.length >= SCOPE_ANCHOR_MAX_USER_MSGS) {
        break;
      }
    }
    if (userAnchors.length > 0) {
      const seed = `${sysPrefix}\0${userAnchors.join('\0')}`;
      const digest = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
      return `conv:${clientIp || 'local'}:${digest}`;
    }
  }
  return `ip:${clientIp || 'local'}`;
}

function recordFileHash(scopeKey, rawPath, sha256, sourceTool) {
  if (!scopeKey || typeof sha256 !== 'string' || !FULL_SHA256_HEX_RE.test(sha256.trim())) return;
  const normPath = normalizeToolkitPath(rawPath);
  if (!normPath) return;
  const now = Date.now();
  let scopeMap = fileHashState.get(scopeKey);
  if (scopeMap) {
    fileHashState.delete(scopeKey);
  } else {
    scopeMap = new Map();
  }
  fileHashState.set(scopeKey, scopeMap);
  if (fileHashState.size > FILE_HASH_STATE_MAX_SCOPES) {
    const oldestKey = fileHashState.keys().next().value;
    if (oldestKey !== undefined) fileHashState.delete(oldestKey);
  }
  const prev = scopeMap.get(normPath);
  if (prev) scopeMap.delete(normPath);
  scopeMap.set(normPath, {
    sha256: sha256.trim().toLowerCase(),
    updatedAt: now,
    sourceTool
  });
  if (scopeMap.size > FILE_HASH_STATE_MAX_PATHS) {
    for (const [k, v] of scopeMap.entries()) {
      if (now - v.updatedAt > FILE_HASH_STATE_TTL_MS || scopeMap.size > FILE_HASH_STATE_MAX_PATHS) {
        scopeMap.delete(k);
      }
      if (scopeMap.size <= FILE_HASH_STATE_MAX_PATHS) break;
    }
  }
  if (sourceTool === 'ReadFile' || sourceTool === 'EditFile' || sourceTool === 'WriteFile') {
    conflictCounter.delete(`${scopeKey}::${normPath}`);
  }
}

function lookupFileHash(scopeKey, rawPath) {
  if (!scopeKey) return null;
  const normPath = normalizeToolkitPath(rawPath);
  if (!normPath) return null;
  const scopeMap = fileHashState.get(scopeKey);
  if (!scopeMap) return null;
  const entry = scopeMap.get(normPath);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > FILE_HASH_STATE_TTL_MS) {
    scopeMap.delete(normPath);
    return null;
  }
  scopeMap.delete(normPath);
  scopeMap.set(normPath, entry);
  return entry;
}

function recordFileConflict(scopeKey, rawPath) {
  if (!scopeKey) return 1;
  const normPath = normalizeToolkitPath(rawPath);
  if (!normPath) return 1;
  const scopeMap = fileHashState.get(scopeKey);
  if (scopeMap) scopeMap.delete(normPath);
  const key = `${scopeKey}::${normPath}`;
  const nextCount = (conflictCounter.get(key) || 0) + 1;
  conflictCounter.set(key, nextCount);
  return nextCount;
}
const VCP_INFO_OUTPUT_HEAD_CHARS = 2500;
const VCP_INFO_OUTPUT_TAIL_CHARS = 1500;

function buildProtocolV1SummaryPayload(contentForAI) {
  if (!Array.isArray(contentForAI) || contentForAI.length === 0) return null;
  const projected = contentForAI.map(part => {
    if (part?.type !== 'text' || typeof part.text !== 'string') return part;
    if (!part.text.startsWith('[output]\n')) return part;
    const body = part.text.slice('[output]\n'.length);
    if (body.length <= VCP_INFO_OUTPUT_MAX_CHARS) return part;
    let head = body.slice(0, VCP_INFO_OUTPUT_HEAD_CHARS);
    let tail = body.slice(-VCP_INFO_OUTPUT_TAIL_CHARS);
    const lastHeadCode = head.charCodeAt(head.length - 1);
    if (lastHeadCode >= 0xD800 && lastHeadCode <= 0xDBFF) head = head.slice(0, -1);
    const firstTailCode = tail.charCodeAt(0);
    if (firstTailCode >= 0xDC00 && firstTailCode <= 0xDFFF) tail = tail.slice(1);
    const omitted = body.length - head.length - tail.length;
    return {
      type: 'text',
      text: `[output]\n${head}\n... [汇总视图已省略 ${omitted} 字符，完整内容见调用记录] ...\n${tail}`
    };
  });
  return { content: projected };
}

function issueCursorAlias(rawCursor) {
  if (typeof rawCursor !== 'string' || !rawCursor || rawCursor.startsWith(CURSOR_ALIAS_PREFIX)) {
    return rawCursor;
  }
  const alias = `${CURSOR_ALIAS_PREFIX}${crypto.randomBytes(4).toString('hex')}`;
  const now = Date.now();
  cursorAliasStore.set(alias, {
    rawCursor,
    expiresAt: now + CURSOR_ALIAS_TTL_MS
  });
  if (cursorAliasStore.size > CURSOR_ALIAS_MAX_SIZE) {
    for (const [k, v] of cursorAliasStore.entries()) {
      if (v.expiresAt < now || cursorAliasStore.size > CURSOR_ALIAS_MAX_SIZE) {
        cursorAliasStore.delete(k);
      }
      if (cursorAliasStore.size <= CURSOR_ALIAS_MAX_SIZE) break;
    }
  }
  return alias;
}

function resolveCursorAlias(cursor) {
  if (typeof cursor !== 'string' || !cursor.startsWith(CURSOR_ALIAS_PREFIX)) {
    return { ok: true, cursor };
  }
  const entry = cursorAliasStore.get(cursor);
  if (!entry || entry.expiresAt < Date.now()) {
    if (entry) cursorAliasStore.delete(cursor);
    return {
      ok: false,
      code: 'CURSOR_EXPIRED',
      message: `游标 ${cursor} 已失效，请丢弃并重新读取。`
    };
  }
  // LRU 续期
  cursorAliasStore.delete(cursor);
  cursorAliasStore.set(cursor, entry);
  return { ok: true, cursor: entry.rawCursor };
}

const handleAliasStore = new Map();
const handleReverseStore = new Map();
const HANDLE_ALIAS_PREFIX = 'hnd-';
const HANDLE_ALIAS_MAX_SIZE = 500;
const HANDLE_ALIAS_TTL_MS = 2 * 60 * 60 * 1000;

function issueHandleAlias(rawHandle) {
  if (typeof rawHandle !== 'string' || !rawHandle || rawHandle.startsWith(HANDLE_ALIAS_PREFIX)) {
    return rawHandle;
  }
  const now = Date.now();
  const existingAlias = handleReverseStore.get(rawHandle);
  if (existingAlias) {
    const existingEntry = handleAliasStore.get(existingAlias);
    if (existingEntry && existingEntry.expiresAt >= now) {
      existingEntry.expiresAt = now + HANDLE_ALIAS_TTL_MS;
      handleAliasStore.delete(existingAlias);
      handleAliasStore.set(existingAlias, existingEntry);
      return existingAlias;
    }
    handleReverseStore.delete(rawHandle);
    if (existingEntry) handleAliasStore.delete(existingAlias);
  }
  const alias = `${HANDLE_ALIAS_PREFIX}${crypto.randomBytes(4).toString('hex')}`;
  handleAliasStore.set(alias, {
    rawHandle,
    expiresAt: now + HANDLE_ALIAS_TTL_MS
  });
  handleReverseStore.set(rawHandle, alias);
  if (handleAliasStore.size > HANDLE_ALIAS_MAX_SIZE) {
    for (const [k, v] of handleAliasStore.entries()) {
      if (v.expiresAt < now || handleAliasStore.size > HANDLE_ALIAS_MAX_SIZE) {
        handleAliasStore.delete(k);
        if (handleReverseStore.get(v.rawHandle) === k) {
          handleReverseStore.delete(v.rawHandle);
        }
      }
      if (handleAliasStore.size <= HANDLE_ALIAS_MAX_SIZE) break;
    }
  }
  return alias;
}

function resolveHandleAlias(handle) {
  if (typeof handle !== 'string' || !handle.startsWith(HANDLE_ALIAS_PREFIX)) {
    return { ok: true, handle };
  }
  const entry = handleAliasStore.get(handle);
  if (!entry || entry.expiresAt < Date.now()) {
    if (entry) {
      handleAliasStore.delete(handle);
      if (handleReverseStore.get(entry.rawHandle) === handle) {
        handleReverseStore.delete(entry.rawHandle);
      }
    }
    return {
      ok: false,
      code: 'HANDLE_EXPIRED',
      message: `句柄 ${handle} 已失效，请凭原 requestId 调 ShellAwait 对账。`
    };
  }
  handleAliasStore.delete(handle);
  handleAliasStore.set(handle, entry);
  return { ok: true, handle: entry.rawHandle };
}

/**
 * 提取消息的纯文本字符串
 */
function getMessageTextContent(msg) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter(part => part.type === 'text')
      .map(part => part.text)
      .join('\n');
  }
  return '';
}

/**
 * 将多模态消息对象规范化为纯文本消息对象（保留 role 等元数据）
 * 复用 getMessageTextContent 提取文本
 */
function extractTextFromMessage(msg) {
  if (typeof msg.content === 'string') return msg;
  if (Array.isArray(msg.content)) {
    return { ...msg, content: getMessageTextContent(msg) };
  }
  return msg;
}

function projectRiverSpeaker(message) {
  const name = typeof message?.name === 'string' ? message.name.trim() : '';
  return name ? { name } : {};
}
class ToolExecutor {
  constructor(options) {
    this.pluginManager = options.pluginManager;
    this.webSocketServer = options.webSocketServer;
    this.debugMode = options.debugMode;
    this.vcpToolCode = options.vcpToolCode;
    this.getRealAuthCode = options.getRealAuthCode;
  }

  /**
   * 构建 VRef 上下文向量 — 将当前对话上下文压缩为一个加权平均向量，
   * 用于后续在知识库中进行语义检索。
   *
   * 设计要点：
   * - 仅使用 RAGDiaryPlugin 已缓存的向量（_getEmbeddingFromCacheOnly），
   *   绝不触发新的 Embedding API 调用，保证 vref 是零额外成本的旁路操作。
   * - 权重分配复用 RAG 主搜索权重（默认 user:0.7 / ai:0.3），
   *   确保 vref 检索方向与 RAG 检索方向一致。
   *
   * @param {Array} contextMessages - 当前对话的完整消息数组
   * @returns {Promise<Float32Array|null>} 加权上下文向量，或 null（缓存未命中/不可用时）
   */
  async _buildVRefContextVector(contextMessages = []) {
    // 依赖 RAGDiaryPlugin 的三个内部方法：清洗、缓存查询、加权平均
    const ragPlugin = this.pluginManager?.messagePreprocessors?.get('RAGDiaryPlugin');
    if (
      !ragPlugin ||
      typeof ragPlugin.sanitizeForEmbedding !== 'function' ||
      typeof ragPlugin._getEmbeddingFromCacheOnly !== 'function' ||
      typeof ragPlugin._getWeightedAverageVector !== 'function'
    ) {
      console.warn('[VRef] RAGDiaryPlugin 不可用，跳过 vref 向量构建。');
      return null;
    }

    const { index: lastUserIndex, sanitizedContent: userContent } = findLastRealUserMessage(contextMessages, {
      sanitize: ragPlugin.sanitizeForEmbedding.bind(ragPlugin)
    });
    if (lastUserIndex === -1) return null;

    // 向前搜索最近一条 AI 回复，作为上下文的另一半
    let rawAiContent = '';
    for (let i = lastUserIndex - 1; i >= 0; i--) {
      if (contextMessages[i].role === 'assistant') {
        rawAiContent = getMessageTextContent(contextMessages[i]);
        break;
      }
    }

    // 清洗文本（去除 RAG 块、系统标记等噪声）

    const aiContent = rawAiContent
      ? ragPlugin.sanitizeForEmbedding(rawAiContent, 'assistant')
      : '';

    // 仅从缓存获取向量 — 如果本轮 RAG 已执行过，这些向量必然已在缓存中
    const userVector = userContent
      ? ragPlugin._getEmbeddingFromCacheOnly(userContent, 'user')
      : null;
    const aiVector = aiContent
      ? ragPlugin._getEmbeddingFromCacheOnly(aiContent, 'assistant')
      : null;

    if (!userVector && !aiVector) {
      console.warn('[VRef] 上下文向量未命中缓存，为避免额外 API 调用，跳过 vref。');
      return null;
    }

    // 复用 RAG 主搜索的 user/ai 权重配比（默认 0.7/0.3）
    const mainWeights = ragPlugin.ragParams?.RAGDiaryPlugin?.mainSearchWeights || [0.7, 0.3];
    return ragPlugin._getWeightedAverageVector([userVector, aiVector], mainWeights);
  }

  /**
   * 解析 vref 参数，返回与当前上下文语义最相关的 N 个日记文件 URL。
   *
   * 算法流程：
   * 1. 构建上下文向量（复用 RAG 缓存，零额外 API 调用）
   * 2. 在所有知识库分区（diary_name）中并行检索 Top-N
   * 3. 按文件路径去重（同一文件多个 chunk 只保留最高分）
   * 4. 全局排序取 Top-N，转换为 file:// URL 供插件读取
   *
   * @param {string} vrefValue - vref 参数值，应为正整数字符串（如 "3"、"5"），
   *                             表示返回的最大文件数。解析失败时默认为 3。
   * @param {Array} contextMessages - 当前对话的完整消息数组
   * @returns {Promise<string[]>} file:// URL 数组（长度 ≤ N）
   */
  async _resolveVRefFiles(vrefValue, contextMessages = []) {
    const kbManager = this.pluginManager?.vectorDBManager;
    if (
      !kbManager
      || typeof kbManager.listDistinctDiaries !== 'function'
      || typeof kbManager.search !== 'function'
    ) {
      console.warn('[VRef] VectorDBManager 原生知识库接口不可用，跳过 vref。');
      return [];
    }

    // Step 1: 构建上下文向量
    const contextVector = await this._buildVRefContextVector(contextMessages);
    if (!contextVector) return [];

    // 从 AI 传入的 vref 值解析返回数量（如 vref:「始」5「末」→ n=5）
    const parsedN = parseInt(vrefValue, 10);
    const n = Number.isFinite(parsedN) && parsedN > 0 ? parsedN : 3;

    // Step 2: 通过 Rust 高层接口获取所有知识库分区名，在每个分区中并行检索。
    const diaryNames = await kbManager.listDistinctDiaries();
    if (!Array.isArray(diaryNames) || diaryNames.length === 0) {
      return [];
    }

    const resultGroups = await Promise.all(
      diaryNames.map(diaryName => kbManager.search(diaryName, contextVector, n))
    );

    // Step 3: 按文件路径去重 — 同一文件可能有多个 chunk 命中，只保留最高分
    const bestByFile = new Map();
    for (const result of resultGroups.flat()) {
      const relativePath = result?.fullPath || result?.sourceFile;
      if (!relativePath) continue;

      const previous = bestByFile.get(relativePath);
      if (!previous || (result.score ?? -Infinity) > (previous.score ?? -Infinity)) {
        bestByFile.set(relativePath, result);
      }
    }

    const dailyNoteRoot = kbManager.config?.rootPath || path.resolve(process.cwd(), 'dailynote');

    // Step 4: 全局排序取 Top-N，转换为 file:// URL
    return Array.from(bestByFile.values())
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, n)
      .map(result => {
        const filePath = result.fullPath || result.sourceFile;
        const absolutePath = path.isAbsolute(filePath)
          ? filePath
          : path.resolve(dailyNoteRoot, filePath);
        return pathToFileURL(absolutePath).href;
      });
  }

  // Expand before the loop splits normal/archery calls, so each real call
  // reaches the same executor and receipt pipeline as a direct VCP request.
  async expandCalls(toolCalls) {
    if (!toolCalls.some(call => jevToolCallExp.isVirtualToolName(call.name))) return toolCalls;

    const groups = await Promise.all(toolCalls.map(async call => {
      if (!jevToolCallExp.isVirtualToolName(call.name)) return [call];
      try {
        const planned = await jevToolCallExp.plan(call.args?.expression, call);
        if (planned.length > 0 && call[NATIVE_CALL_ID]) {
          return planned.map(child => ({ ...child, [NATIVE_CALL_ID]: call[NATIVE_CALL_ID] }));
        }
        return planned.length > 0 ? planned : [
          { ...call, [JEV_PLANNING_ERROR]: 'JEV 没有生成可执行的真实工具调用。' }
        ];
      } catch (error) {
        return [{ ...call, [JEV_PLANNING_ERROR]: `JEV 规划错误: ${error.message}` }];
      }
    }));
    return groups.flat();
  }

  /**
   * 执行单个工具调用
   * @returns {Promise<{success: boolean, content: Array, contentForAI?: Array, error?: string, raw?: any}>}
   */
  async execute(toolCall, clientIp, contextMessages = [], options = {}) {
    const { name, args, river, vref, archeryNoReply } = toolCall;
    if (referencesVault(args)) return this._createErrorResult(name, 'Tool arguments reference a protected resource.');
    if (toolCall[JEV_PLANNING_ERROR]) {
      return this._createErrorResult(name, toolCall[JEV_PLANNING_ERROR]);
    }
    if (jevToolCallExp.isVirtualToolName(name)) {
      return this._createErrorResult(name, 'JEV 虚拟调用必须先由工具循环展开。');
    }

    // === river 上下文注入 ===
    // river 协议允许 AI 在工具调用时携带对话上下文，支持四种模式：
    //   full     — 原始多模态消息（含图片等），完整深拷贝
    //   text     — 多模态转纯文本，减少传输体积
    //   last:N   — 仅取最后 N 条消息（纯文本）
    //   semantic:N — 语义折叠，用工具参数作为 query 检索最相关的 N 条消息
    if (this.debugMode) console.log(`[ToolExecutor] Processing tool: ${name}, river mode: ${river}`);
    if (name === 'TopicSponsor') {
      // river_context is injected by the executor, not supplied by the caller.
      delete args.river_context;
      if (args.command === 'ReplyToTopic' && river != null) {
        const count = /^last:([1-9]\d*)$/.exec(river)?.[1];
        const n = Number.isSafeInteger(Number(count)) ? Number(count) : 5;
        args.river_context = contextMessages.slice(-n).flatMap(message => {
          if (message?.role !== 'user' && message?.role !== 'assistant') return [];
          const content = getMessageTextContent(message)
            .replace(/data:[^,\s"'<>]*;base64,[A-Za-z0-9+/_=-]*/gi, '');
          return [{ role: message.role, content, ...projectRiverSpeaker(message) }];
        });
      }
    } else if (river === 'full') {
      args.river_context = JSON.parse(JSON.stringify(contextMessages));
    } else if (river === 'text') {
      args.river_context = contextMessages.map(msg => extractTextFromMessage(msg));
    }
    // === last:N 模式 — 取最后 N 条消息（纯文本） ===
    else if (river && river.startsWith('last:')) {
      const n = parseInt(river.split(':')[1]) || 10;
      const textOnly = contextMessages.map(msg => extractTextFromMessage(msg));
      args.river_context = textOnly.slice(-n);
    }
    // === semantic:N 模式 — 语义折叠取 Top-N 最相关消息 ===
    else if (river && river.startsWith('semantic:')) {
      const n = parseInt(river.split(':')[1]) || 5;
      
      // 1. 构建查询文本：用工具调用的参数拼接
      const queryParts = [];
      for (const [key, value] of Object.entries(args)) {
        if (key === 'river_context') continue;
        if (typeof value === 'string' && value.length > 0) {
          queryParts.push(value);
        }
      }
      const queryText = queryParts.join(' ').slice(0, 2000);
      
      // 2. 提取每条消息的纯文本
      const textMessages = contextMessages.map((msg, idx) => ({
        index: idx,
        role: msg.role,
        text: getMessageTextContent(msg),
        original: msg
      })).filter(m => m.text.length > 10);
      
      // 3. 尝试语义检索，失败则优雅回退到 last:N（保证工具调用不会因向量化失败而中断）
      try {
        const ragPlugin = this.pluginManager?.messagePreprocessors?.get('RAGDiaryPlugin');
        if (typeof ragPlugin?.getSingleEmbeddingCached !== 'function' ||
            typeof ragPlugin?.sanitizeForEmbedding !== 'function') {
          throw new Error('Shared context embedding service unavailable');
        }

        const queryVec = await ragPlugin.getSingleEmbeddingCached(queryText.slice(0, 1000));
        if (!queryVec) throw new Error('Query embedding returned null');

        // Bound concurrent cache misses for long histories; each block still shares RAG single-flight.
        const messageVectors = new Array(textMessages.length);
        let cursor = 0;
        await Promise.all(Array.from({ length: Math.min(8, textMessages.length) }, async () => {
          while (cursor < textMessages.length) {
            const i = cursor++;
            const { text, role } = textMessages[i];
            const contextRole = role === 'user' || role === 'assistant' ? role : 'tool';
            messageVectors[i] = await ragPlugin.getSingleEmbeddingCached(
              ragPlugin.sanitizeForEmbedding(text, role), { contextRole }
            );
          }
        }));
        
        // 4. 计算余弦相似度并排序
        const scored = textMessages.map((m, i) => ({
          ...m,
          score: messageVectors[i] ? cosineSimilarity(queryVec, messageVectors[i]) : 0
        }));
        
        scored.sort((a, b) => b.score - a.score);
        
        // 5. 取 Top-N，按原始顺序排列
        // 若开启 JevRiverRerank，则 embedding 只负责"别漏"（出 Top-K），
        // 由 Jev 在 K 内重排出 N 条（负责"别滥"）；任何失败都保留 embedding 的 Top-N。
        let topN = scored.slice(0, n);
        if (jevRiverReranker.isEnabled()) {
          try {
            const rerank = await jevRiverReranker.rerankTopN({
              queryText,
              items: scored,
              n,
              debug: this.debugMode
            });
            if (rerank.applied && Array.isArray(rerank.selected) && rerank.selected.length > 0) {
              topN = rerank.selected;
            } else if (this.debugMode && rerank && !rerank.applied) {
              console.log(`[River] Jev 重排未生效(${rerank.reason})，保留 embedding 的 Top-${n}`);
            }
          } catch (e) {
            // 绝不能让重排异常冒泡到外层 catch——那会连带丢掉 embedding 结果、退回 last:N
            if (this.debugMode) console.log(`[River] Jev 重排异常，保留 embedding 结果: ${e && e.message}`);
          }
        }
        topN.sort((a, b) => a.index - b.index);
        
        args.river_context = topN.map(m => ({
          role: m.role,
          content: m.text,
          ...projectRiverSpeaker(m.original),
          _river_score: m.score,
          _river_index: m.index
        }));
        
        if (this.debugMode) {
          console.log(`[ToolExecutor] Semantic river: selected ${topN.length} messages from ${textMessages.length} candidates (via ${ragPlugin ? 'RAGDiaryPlugin cache' : 'EmbeddingUtils'})`);
        }
        
      } catch (err) {
        console.warn(`[River] Semantic mode failed, falling back to last:${n}:`, err.message);
        // 回退到 last:N
        const textOnly = contextMessages.map(msg => extractTextFromMessage(msg));
        args.river_context = textOnly.slice(-n);
      }
    }
    if (this.debugMode && args.river_context) {
      console.log(`[ToolExecutor] river_context injected: ${args.river_context.length} messages`);
    }

    // === vref 虚拟引用解析 ===
    // vref 允许 AI 在工具调用时自动附加语义相关的知识库文件引用，
    // 插件通过 args.vref_files（file:// URL 数组）获取这些引用。
    if (vref) {
      try {
        args.vref_files = await this._resolveVRefFiles(vref, contextMessages);
        if (this.debugMode) {
          console.log(`[VRef] Resolved ${args.vref_files.length} references for vref:${vref}`);
        }
      } catch (err) {
        args.vref_files = [];
        console.warn('[VRef] Failed to resolve references:', err.message);
      }
    }

    const recordHandle = toolCallRecordStore.beginRecord({
      toolName: name,
      args,
      requestIp: clientIp,
      sourceNode: 'post'
    });

    // 通用未来任务拦截：
    // 任意工具只要携带 timely_contact，就先写入 VCPTimedContacts 由任务调度器到点执行。
    // 到点执行时由 TaskScheduler 注入 __vcp_timed_call 标准元信息；
    // 插件可基于该字段判断原始发起时间、计划触发时间与实际触发时间。
    if (args && Object.prototype.hasOwnProperty.call(args, 'timely_contact')) {
      const scheduledResult = await this._scheduleTimedToolCall(toolCall);
      toolCallRecordStore.finishRecord(recordHandle, {
        success: scheduledResult.success,
        result: scheduledResult.raw || scheduledResult.content,
        error: scheduledResult.success ? null : scheduledResult.error
      });
      return this._attachRecordIdToResult(scheduledResult, recordHandle);
    }

    // 验证码校验
    if (this.vcpToolCode) {
      const authResult = await this._verifyAuth(args);
      if (!authResult.valid) {
        const errorResult = this._createErrorResult(name, authResult.message);
        toolCallRecordStore.finishRecord(recordHandle, {
          success: false,
          result: errorResult.content,
          error: authResult.message
        });
        return this._attachRecordIdToResult(errorResult, recordHandle);
      }
    }

    // 检查插件是否存在
    if (!this.pluginManager.getPlugin(name)) {
      const mismatch = protocolCorrection.buildRoleToolMismatchHint(name, args, { pluginManager: this.pluginManager });
      const message = mismatch.isMismatch
        ? `未找到名为 "${name}" 的插件。${mismatch.hint}`
        : `未找到名为 "${name}" 的插件`;
      const errorResult = this._createErrorResult(name, message);
      toolCallRecordStore.finishRecord(recordHandle, {
        success: false,
        result: errorResult.content,
        error: message
      });
      return this._attachRecordIdToResult(errorResult, recordHandle);
    }

    // 262 Cursor 短别名入站还原与失效兜底
    let effectiveArgs = args;
    const sessionId = typeof options?.sessionId === 'string' && options.sessionId.trim() ? options.sessionId.trim() : null;
    const scopeKey = name === 'VCPToolkit-systemd262' ? resolveFileHashScopeKey(clientIp, contextMessages, sessionId) : null;
    if (name === 'VCPToolkit-systemd262' && args && typeof args.cursor === 'string' && args.cursor.startsWith(CURSOR_ALIAS_PREFIX)) {
      const resolved = resolveCursorAlias(args.cursor);
      if (!resolved.ok) {
        const expiredPayload = {
          plugin_error: resolved.message,
          code: resolved.code,
          result: {
            protocolVersion: 1,
            tool: args.tool || 'ShellAwait',
            status: 'error',
            output: '',
            data: {},
            meta: { complete: true },
            error: { code: resolved.code, message: resolved.message, retryable: false }
          }
        };
        const errorResult = this._createErrorResult(name, JSON.stringify(expiredPayload));
        toolCallRecordStore.finishRecord(recordHandle, {
          success: false,
          result: errorResult.content,
          error: resolved.message
        });
        return this._attachRecordIdToResult(errorResult, recordHandle);
      }
      effectiveArgs = { ...args, cursor: resolved.cursor };
    }

    // 262 Handle 短别名入站还原与失效兜底
    if (name === 'VCPToolkit-systemd262' && effectiveArgs && typeof effectiveArgs.handle === 'string' && effectiveArgs.handle.startsWith(HANDLE_ALIAS_PREFIX)) {
      const resolvedHandle = resolveHandleAlias(effectiveArgs.handle);
      if (!resolvedHandle.ok) {
        const expiredPayload = {
          plugin_error: resolvedHandle.message,
          code: resolvedHandle.code,
          result: {
            protocolVersion: 1,
            tool: effectiveArgs.tool || 'ShellAwait',
            status: 'error',
            output: '',
            data: {},
            meta: { complete: true },
            error: { code: resolvedHandle.code, message: resolvedHandle.message, retryable: false }
          }
        };
        const errorResult = this._createErrorResult(name, JSON.stringify(expiredPayload));
        toolCallRecordStore.finishRecord(recordHandle, {
          success: false,
          result: errorResult.content,
          error: resolvedHandle.message
        });
        return this._attachRecordIdToResult(errorResult, recordHandle);
      }
      effectiveArgs = { ...effectiveArgs, handle: resolvedHandle.handle };
    }

    // 262 隐式 SHA-256 账本入站补全与 fail-closed 拦截
    let unpinnedRead = false;
    let unpinnedBatchPaths = null;
    if (name === 'VCPToolkit-systemd262' && effectiveArgs && typeof effectiveArgs === 'object') {
      if (effectiveArgs.tool === 'EditFile') {
        const hasExplicitHash = typeof effectiveArgs.expectedHash === 'string' && effectiveArgs.expectedHash.trim().length > 0;
        if (!hasExplicitHash) {
          const cached = lookupFileHash(scopeKey, effectiveArgs.path);
          if (!cached) {
            const missingMsg = '请先 ReadFile 读取该文件后再 EditFile。';
            const missingPayload = {
              plugin_error: missingMsg,
              code: 'HASH_STATE_MISSING',
              result: {
                protocolVersion: 1,
                tool: 'EditFile',
                status: 'error',
                output: '',
                data: { path: effectiveArgs.path || '' },
                meta: { complete: true },
                error: { code: 'HASH_STATE_MISSING', message: missingMsg, retryable: false }
              }
            };
            const errorResult = this._createErrorResult(name, JSON.stringify(missingPayload));
            toolCallRecordStore.finishRecord(recordHandle, {
              success: false,
              result: errorResult.content,
              error: missingMsg
            });
            return this._attachRecordIdToResult(errorResult, recordHandle);
          }
          effectiveArgs = { ...effectiveArgs, expectedHash: cached.sha256 };
        }
      } else if (effectiveArgs.tool === 'ReadFile') {
        const hasExplicitHash = typeof effectiveArgs.expectedHash === 'string' && effectiveArgs.expectedHash.trim().length > 0;
        if (effectiveArgs.path && !hasExplicitHash && Number(effectiveArgs.offset) > 1) {
          const cached = lookupFileHash(scopeKey, effectiveArgs.path);
          if (cached) {
            effectiveArgs = { ...effectiveArgs, expectedHash: cached.sha256 };
          } else {
            unpinnedRead = true;
          }
        } else if (effectiveArgs.paths !== undefined) {
          const wasString = typeof effectiveArgs.paths === 'string';
          let parsedPaths = effectiveArgs.paths;
          if (wasString) {
            try { parsedPaths = JSON.parse(effectiveArgs.paths); } catch { parsedPaths = null; }
          }
          if (Array.isArray(parsedPaths)) {
            let changed = false;
            const defaultOffset = Number(effectiveArgs.offset);
            const patched = parsedPaths.map(item => {
              if (typeof item === 'string' && defaultOffset > 1) {
                const cached = lookupFileHash(scopeKey, item);
                if (cached) {
                  changed = true;
                  return { path: item, expectedHash: cached.sha256 };
                }
                const norm = normalizeToolkitPath(item);
                if (norm) {
                  if (!unpinnedBatchPaths) unpinnedBatchPaths = new Set();
                  unpinnedBatchPaths.add(norm);
                }
                return item;
              }
              if (item && typeof item === 'object' && !Array.isArray(item) && item.path && !item.expectedHash) {
                const effOffset = item.offset !== undefined ? Number(item.offset) : defaultOffset;
                if (effOffset > 1) {
                  const cached = lookupFileHash(scopeKey, item.path);
                  if (cached) {
                    changed = true;
                    return { ...item, expectedHash: cached.sha256 };
                  }
                  const norm = normalizeToolkitPath(item.path);
                  if (norm) {
                    if (!unpinnedBatchPaths) unpinnedBatchPaths = new Set();
                    unpinnedBatchPaths.add(norm);
                  }
                }
              }
              return item;
            });
            if (changed) {
              effectiveArgs = { ...effectiveArgs, paths: wasString ? JSON.stringify(patched) : patched };
            }
          }
        }
      }
    }

    // 执行插件
    const hashContext = name === 'VCPToolkit-systemd262'
      ? { scopeKey, requestArgs: effectiveArgs, unpinnedRead, unpinnedBatchPaths }
      : null;
    try {
      if (this.debugMode) console.log(`[ToolExecutor] Calling processToolCall for ${name} with args keys: ${Object.keys(effectiveArgs).join(', ')}`);
      const result = await this.pluginManager.processToolCall(name, effectiveArgs, clientIp, 'post', {
        archeryNoReply: !!archeryNoReply,
        toolCallRecordHandle: recordHandle
      });
      const processedResult = this._processResult(name, result, hashContext);
      // 与 _processResult 的 success 判定保持一致：
      // 插件若显式返回 { success: false }，记录必须落为失败，不能硬编码成功。
      toolCallRecordStore.finishRecord(recordHandle, {
        success: processedResult.success,
        result,
        error: processedResult.error || null
      });
      return this._attachRecordIdToResult(processedResult, recordHandle);
    } catch (error) {
      const errorResult = this._createErrorResult(name, `执行错误: ${error.message}`, hashContext);
      toolCallRecordStore.finishRecord(recordHandle, {
        success: false,
        result: errorResult.content,
        error
      });
      return this._attachRecordIdToResult(errorResult, recordHandle);
    }
  }

  /**
   * 批量执行工具调用
   */
  async executeAll(toolCalls, clientIp, contextMessages = [], options = {}) {
    return Promise.all(
      toolCalls.map(tc => this.execute(tc, clientIp, contextMessages, options))
    );
  }

  _attachRecordIdToResult(result, recordHandle) {
    if (!recordHandle || !recordHandle.id || !result || typeof result !== 'object') {
      return result;
    }
    result.recordId = recordHandle.id;
    if (result.raw && typeof result.raw === 'object' && !result.raw.tool_call_record_id) {
      result.raw.tool_call_record_id = recordHandle.id;
    }
    return result;
  }

  _recordProtocolV1HashState(receipt, hashContext) {
    if (!hashContext?.scopeKey || !receipt || typeof receipt !== 'object' || receipt.protocolVersion !== 1) {
      return { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
    }
    const { scopeKey, requestArgs } = hashContext;
    if (receipt.status === 'error') {
      if (receipt.tool === 'WriteFile' && receipt.data?.batch && typeof receipt.data.batch === 'object') {
        const batchObj = receipt.data.batch;
        if (batchObj.hashes && typeof batchObj.hashes === 'object') {
          for (const [p, h] of Object.entries(batchObj.hashes)) {
            recordFileHash(scopeKey, p, h, 'WriteFile');
          }
        }
        if (Array.isArray(batchObj.completed)) {
          for (const item of batchObj.completed) {
            if (item?.hash && item.path) recordFileHash(scopeKey, item.path, item.hash, 'WriteFile');
          }
        }
      }
      if (receipt.tool === 'EditFile' && receipt.error?.code === 'CONFLICT') {
        const targetPath = receipt.data?.path || requestArgs?.path;
        const conflictCount = recordFileConflict(scopeKey, targetPath);
        return { conflictCount, unpinnedRead: false, unpinnedBatchPaths: null };
      }
      return { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
    }
    if (receipt.status !== 'success' || !receipt.data || typeof receipt.data !== 'object') {
      return { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
    }
    const data = receipt.data;
    const tool = receipt.tool;
    if (tool === 'ReadFile') {
      if (data.batch === true) {
        if (data.hashes && typeof data.hashes === 'object') {
          for (const [p, h] of Object.entries(data.hashes)) {
            recordFileHash(scopeKey, p, h, 'ReadFile');
          }
        }
        if (Array.isArray(data.files)) {
          for (const f of data.files) {
            if (f?.status === 'success' && f.baseHash) {
              recordFileHash(scopeKey, f.path || f.requestedPath, f.baseHash, 'ReadFile');
            }
          }
        }
      } else if (data.baseHash) {
        const targetPath = data.path || requestArgs?.path;
        recordFileHash(scopeKey, targetPath, data.baseHash, 'ReadFile');
      }
    } else if (tool === 'Search') {
      if (Array.isArray(data.evidence)) {
        for (const item of data.evidence) {
          if (item?.versioned === true && item.sha256 && item.path) {
            recordFileHash(scopeKey, item.path, item.sha256, 'Search');
          }
        }
      }
    } else if (tool === 'WriteFile') {
      if (data.batch === true) {
        if (data.hashes && typeof data.hashes === 'object') {
          for (const [p, h] of Object.entries(data.hashes)) {
            recordFileHash(scopeKey, p, h, 'WriteFile');
          }
        }
        if (Array.isArray(data.files)) {
          for (const f of data.files) {
            if (f?.hash && f.path) recordFileHash(scopeKey, f.path, f.hash, 'WriteFile');
          }
        }
      } else {
        const h = data.mutation?.observedHash || data.postHash;
        recordFileHash(scopeKey, data.path || requestArgs?.path, h, 'WriteFile');
      }
    } else if (tool === 'EditFile') {
      const h = data.mutation?.observedHash || data.postHash;
      recordFileHash(scopeKey, data.path || requestArgs?.path, h, 'EditFile');
    }
    return {
      conflictCount: 0,
      unpinnedRead: Boolean(hashContext.unpinnedRead),
      unpinnedBatchPaths: hashContext.unpinnedBatchPaths || null
    };
  }

  _processResult(toolName, result, hashContext = null) {
    const hashMeta = toolName === 'VCPToolkit-systemd262'
      ? this._recordProtocolV1HashState(result, hashContext)
      : { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
    const formatted = this._formatResult(result, hashMeta);
    
    // WebSocket广播：即使是 archery no-reply 静默结果，也保留 VCPLog 可见性。
    this._broadcast(toolName, 'success', formatted.text);

    // archery no-reply 的“静默”只表示不回灌给 AI / 不触发二次 loop；
    // 用户侧仍应通过 VCPInfo WS 看到工具已被接收，后续真实进度由插件自己的 VCPLog/VCPInfo 继续推送。
    if (result && typeof result === 'object' && result.__vcpArcheryNoReplySilent) {
      try {
        const vcpLogFunctions = this.pluginManager?.getVCPLogFunctions?.();
        if (vcpLogFunctions && typeof vcpLogFunctions.pushVcpInfo === 'function') {
          vcpLogFunctions.pushVcpInfo({
            type: 'TOOL_NO_REPLY_ACCEPTED',
            toolName,
            status: 'success',
            noReply: true,
            message: result.message || `Async no-reply tool "${toolName}" accepted silently.`,
            timestamp: new Date().toISOString()
          });
        }
      } catch (broadcastError) {
        if (this.debugMode) {
          console.warn(`[ToolExecutor] Failed to broadcast no-reply VCPInfo for ${toolName}: ${broadcastError.message}`);
        }
      }
    }
    
    // 内层显式声明 success:false 时必须透传：审核带用户反馈的拒绝依赖该标志，
    // 否则 archery 循环的 isError 判定会把反馈当作成功结果静默丢弃。
    const innerFailed = !!(result && typeof result === 'object' && result.success === false);

    return {
      success: !innerFailed,
      error: innerFailed ? (result.error || formatted.text) : undefined,
      content: formatted.content,
      ...(formatted.contentForAI ? { contentForAI: formatted.contentForAI } : {}),
      ...(formatted.vcpInfoPayload ? { vcpInfoPayload: formatted.vcpInfoPayload } : {}),
      approvalFeedbackContent: result?.__vcpApprovalFeedback
        ? [{ type: 'text', text: `【用户审核留言：已允许工具 "${toolName}" 调用】\n${result.__vcpApprovalFeedback}` }]
        : [],
      raw: result
    };
  }

  _projectProtocolV1ForAI(receipt, feedbackNote = '', feedbackHeader = '【用户审核留言：已允许本次工具调用】', projectionOpts = {}) {
    let { output, protocolVersion: _omitProto, timestamp: _omitTs, ...headerFields } = receipt;
    let omitEmptyOutput = false;
    let isReadFileWindowPaging = false;
    if (typeof output === 'string') {
      output = output.replace(FILE_HASH_TRAILER_RE, '');
    }
    const taskState = headerFields.task?.state;
    const isTerminalComplete = Boolean(
      headerFields.task?.complete === true &&
      receipt.meta?.complete !== false &&
      !headerFields.data?.nextAction &&
      receipt.data?.commitState !== 'unknown' &&
      headerFields.error?.code !== 'COMMIT_UNKNOWN'
    );
    const isTerminalFailed = isTerminalComplete && receipt.status === 'error';
    if (headerFields.data && typeof headerFields.data === 'object') {
      const nextData = { ...headerFields.data };
      const hasStandardNextAction = Boolean(nextData.nextAction?.tool && nextData.nextAction?.args);
      if (nextData.nextAction?.args?.cursor) {
        if (Object.hasOwn(nextData, 'cursor')) {
          delete nextData.cursor;
        }
        nextData.nextAction = {
          ...nextData.nextAction,
          args: {
            ...nextData.nextAction.args,
            cursor: issueCursorAlias(nextData.nextAction.args.cursor)
          }
        };
      } else if (nextData.cursor === null || nextData.nextAction?.kind === 'none' || nextData.nextAction?.kind === 'needs_operator') {
        delete nextData.cursor;
      } else if (typeof nextData.cursor === 'string' && nextData.cursor) {
        nextData.cursor = issueCursorAlias(nextData.cursor);
      }
      if (isTerminalComplete) {
        delete nextData.handle;
      } else if (nextData.nextAction?.args?.handle) {
        nextData.nextAction = {
          ...nextData.nextAction,
          args: {
            ...nextData.nextAction.args,
            handle: issueHandleAlias(nextData.nextAction.args.handle)
          }
        };
        delete nextData.handle;
      } else if (headerFields.task?.handle && nextData.handle === headerFields.task.handle) {
        delete nextData.handle;
      } else if (typeof nextData.handle === 'string' && nextData.handle) {
        nextData.handle = issueHandleAlias(nextData.handle);
      }
      if (nextData.cause === null) delete nextData.cause;
      if (nextData.truncatedBy === null) delete nextData.truncatedBy;
      const singlePageNav = nextData.canReadWhole === true && nextData.pagesNeeded === 1;
      if (nextData.truncated === false) {
        delete nextData.truncated;
        if (nextData.canReadWhole === true) delete nextData.canReadWhole;
        if (nextData.pagesNeeded === 1) delete nextData.pagesNeeded;
        if (Array.isArray(nextData.pageOffsets) && nextData.pageOffsets.length === 1 && nextData.pageOffsets[0] === 1) {
          delete nextData.pageOffsets;
        }
      } else if (singlePageNav) {
        delete nextData.canReadWhole;
        delete nextData.pagesNeeded;
        if (Array.isArray(nextData.pageOffsets) && nextData.pageOffsets.length === 1 && nextData.pageOffsets[0] === 1) {
          delete nextData.pageOffsets;
        }
      }
      if (nextData.hashAlgorithm === 'sha256') delete nextData.hashAlgorithm;
      if (nextData.commitState === 'submitted' && (taskState === 'succeeded' || isTerminalFailed)) {
        delete nextData.commitState;
      }
      if (isTerminalComplete) {
        delete nextData.requestId;
        delete nextData.records;
      }
      if (isTerminalFailed && (Number.isInteger(nextData.exitCode) || nextData.signal)) {
        delete nextData.cause;
      }
      if (receipt.tool === 'ReadFile' && receipt.status === 'success') {
        delete nextData.mtime;
        delete nextData.mode;
        delete nextData.size;
        delete nextData.requestedPath;
        if (!nextData.truncated && nextData.totalLines !== undefined && nextData.outputLines === nextData.totalLines) {
          delete nextData.outputLines;
        }
        if (
          hasStandardNextAction &&
          nextData.nextAction.kind === 'reread' &&
          nextData.truncationKind === 'window'
        ) {
          isReadFileWindowPaging = true;
          delete nextData.truncated;
          delete nextData.truncationKind;
          if (nextData.path && nextData.nextAction.args.path === nextData.path) {
            delete nextData.path;
          }
        }
        if (nextData.batch === true && nextData.failed === 0) {
          delete nextData.failed;
        }
      }
      if (receipt.tool === 'Search' && receipt.status === 'success') {
        if (nextData.backend === 'rg') {
          delete nextData.backend;
        }
      }
      if (
        nextData.mutation &&
        nextData.mutation.state === 'committed' &&
        nextData.mutation.verified === true &&
        nextData.mutation.durability === 'confirmed'
      ) {
        delete nextData.mutation;
      }
      if (
        hasStandardNextAction &&
        nextData.nextAction.kind !== 'needs_operator' &&
        nextData.nextAction.kind !== 'none'
      ) {
        const nextAct = { ...nextData.nextAction };
        delete nextAct.resubmitAllowed;
        delete nextAct.hint;
        nextData.nextAction = nextAct;
      } else if (nextData.nextAction && nextData.nextAction.kind === 'none') {
        const nextAct = { ...nextData.nextAction };
        if (nextAct.tool === null) delete nextAct.tool;
        if (nextAct.args === null) delete nextAct.args;
        if (nextAct.resubmitAllowed === false) delete nextAct.resubmitAllowed;
        nextData.nextAction = nextAct;
      }
      if (
        receipt.tool === 'ReadFile' &&
        typeof output === 'string' &&
        (nextData.nextAction || (nextData.batch === true && Array.isArray(nextData.files) && nextData.files.some(f => f?.nextAction)))
      ) {
        output = output.replace(READFILE_PAGING_TRAILER_RE, '');
      }
      if (
        (receipt.tool === 'EditFile' || receipt.tool === 'WriteFile') &&
        receipt.status === 'success' &&
        !receipt.warnings?.length &&
        !receipt.data?.warnings?.length
      ) {
        output = '';
        omitEmptyOutput = true;
      }
      delete nextData.baseHash;
      delete nextData.preHash;
      delete nextData.postHash;
      delete nextData.hashes;
      if (receipt.tool === 'EditFile' && headerFields.error?.code === 'CONFLICT') {
        delete nextData.expectedHash;
        delete nextData.actualHash;
        if (nextData.mutation?.state === 'not_committed') {
          delete nextData.mutation;
        }
      }
      if (nextData.mutation && typeof nextData.mutation === 'object' && Object.hasOwn(nextData.mutation, 'observedHash')) {
        const { observedHash: _omitObsHash, ...nextMutation } = nextData.mutation;
        nextData.mutation = nextMutation;
      }
      if (nextData.nextAction?.args && Object.hasOwn(nextData.nextAction.args, 'expectedHash')) {
        const { expectedHash: _omitNextHash, ...nextActionArgs } = nextData.nextAction.args;
        nextData.nextAction = {
          ...nextData.nextAction,
          args: nextActionArgs
        };
      }
      if (Array.isArray(nextData.evidence)) {
        if (receipt.tool === 'Search') {
          const unversioned = nextData.evidence
            .filter(item => item && typeof item === 'object' && item.versioned === false)
            .map(item => ({
              path: item.path,
              ...(item.reason ? { reason: item.reason } : {})
            }));
          if (unversioned.length === 0) {
            delete nextData.evidence;
          } else {
            nextData.evidence = unversioned;
          }
        } else {
          nextData.evidence = nextData.evidence.map(item => {
            if (!item || typeof item !== 'object' || !Object.hasOwn(item, 'sha256')) return item;
            const { sha256: _omitSha, ...restEvidence } = item;
            return restEvidence;
          });
        }
      }
      if (nextData.batch && typeof nextData.batch === 'object') {
        const nextBatch = { ...nextData.batch };
        delete nextBatch.hashes;
        if (Array.isArray(nextBatch.completed)) {
          nextBatch.completed = nextBatch.completed.map(item => {
            if (!item || typeof item !== 'object') return item;
            const nextItem = { ...item };
            delete nextItem.hash;
            if (receipt.tool === 'WriteFile') {
              delete nextItem.bytes;
              delete nextItem.overwritten;
            }
            return nextItem;
          });
        }
        if (receipt.tool === 'WriteFile' && nextData.path && nextBatch.failedPath === nextData.path) {
          delete nextData.path;
        }
        nextData.batch = nextBatch;
      }
      if (receipt.tool === 'ReadFile' && receipt.status === 'success' && projectionOpts.unpinnedRead && !nextData.batch) {
        nextData.unpinned = true;
      }
      if (Array.isArray(nextData.files)) {
        const isCompactReadBatch = receipt.tool === 'ReadFile' && nextData.batch === true;
        const isCompactWriteBatch = receipt.tool === 'WriteFile' && nextData.batch === true && receipt.status === 'success';
        const unpinnedSet = receipt.tool === 'ReadFile' && projectionOpts.unpinnedBatchPaths instanceof Set
          ? projectionOpts.unpinnedBatchPaths
          : null;
        const origFiles = nextData.files;
        const allBatchSucceeded = isCompactReadBatch && !receipt.data?.failed && origFiles.every(f => f?.status === 'success');
        let allTruncatedHaveNextAction = true;
        const mappedFiles = [];
        for (const item of origFiles) {
          if (!item || typeof item !== 'object') {
            mappedFiles.push(item);
            continue;
          }
          const { baseHash: _omitBh, hash: _omitH, ...stripped } = item;
          let restItem = stripped;
          if (restItem.nextAction?.args && Object.hasOwn(restItem.nextAction.args, 'expectedHash')) {
            const { expectedHash: _omitItemEh, ...restItemArgs } = restItem.nextAction.args;
            restItem = { ...restItem, nextAction: { ...restItem.nextAction, args: restItemArgs } };
          }
          if (
            restItem.nextAction?.tool &&
            restItem.nextAction?.args &&
            restItem.nextAction.kind !== 'needs_operator' &&
            restItem.nextAction.kind !== 'none'
          ) {
            const itemAct = { ...restItem.nextAction };
            delete itemAct.resubmitAllowed;
            delete itemAct.hint;
            restItem = { ...restItem, nextAction: itemAct };
          }
          if (isCompactReadBatch) {
            const nextItem = { ...restItem };
            const isSuccessItem = nextItem.status === 'success';
            delete nextItem.requestedPath;
            if (isSuccessItem) delete nextItem.status;
            if (nextItem.truncated === false) {
              delete nextItem.truncated;
              if (nextItem.totalLines !== undefined && nextItem.outputLines === nextItem.totalLines) {
                delete nextItem.outputLines;
              }
            } else if (nextItem.truncated === true) {
              if (nextItem.nextAction?.kind === 'reread') {
                delete nextItem.truncated;
              } else {
                allTruncatedHaveNextAction = false;
              }
            }
            if (nextItem.path && nextItem.nextAction?.args?.path === nextItem.path) {
              delete nextItem.path;
            }
            if (unpinnedSet) {
              const normItemPath = normalizeToolkitPath(item.path || item.requestedPath);
              if (normItemPath && unpinnedSet.has(normItemPath)) {
                nextItem.unpinned = true;
              }
            }
            if (isSuccessItem && !nextItem.nextAction && !nextItem.truncated && !nextItem.error && !nextItem.reason && !nextItem.unpinned) {
              continue;
            }
            mappedFiles.push(nextItem);
            continue;
          }
          if (isCompactWriteBatch) {
            const nextItem = { ...restItem };
            delete nextItem.bytes;
            delete nextItem.overwritten;
            mappedFiles.push(nextItem);
            continue;
          }
          if (unpinnedSet) {
            const normItemPath = normalizeToolkitPath(item.path || item.requestedPath);
            if (normItemPath && unpinnedSet.has(normItemPath)) {
              restItem = { ...restItem, unpinned: true };
            }
          }
          mappedFiles.push(restItem);
        }
        if (isCompactReadBatch) {
          if (allBatchSucceeded) {
            delete nextData.batch;
            delete nextData.total;
            delete nextData.succeeded;
            delete nextData.failed;
            if (nextData.truncated === true && allTruncatedHaveNextAction && mappedFiles.some(f => f?.nextAction)) {
              delete nextData.truncated;
              isReadFileWindowPaging = true;
            }
          }
          if (mappedFiles.length === 0) {
            delete nextData.files;
          } else {
            nextData.files = mappedFiles;
          }
        } else if (isCompactWriteBatch) {
          if (!receipt.data?.failed) {
            delete nextData.batch;
            delete nextData.total;
            delete nextData.succeeded;
            delete nextData.failed;
            delete nextData.totalBytes;
          }
          nextData.files = mappedFiles;
        } else {
          nextData.files = mappedFiles;
        }
      }
      if (Object.keys(nextData).length === 0) {
        delete headerFields.data;
      } else {
        headerFields = { ...headerFields, data: nextData };
      }
    }
    if (headerFields.task && typeof headerFields.task === 'object') {
      const dropWholeTask = (isTerminalComplete && taskState === 'succeeded') || (isTerminalFailed && taskState === 'failed');
      if (dropWholeTask) {
        delete headerFields.task;
      } else {
        const nextTask = { ...headerFields.task };
        if (nextTask.termination === 'not_requested') {
          delete nextTask.termination;
        }
        const isTerminalNoNextAction =
          (receipt.tool === 'ShellRun' || receipt.tool === 'ShellAwait') &&
          headerFields.data?.nextAction?.kind === 'none' &&
          nextTask.complete === true;
        if (isTerminalComplete || isTerminalNoNextAction || headerFields.data?.nextAction?.args?.handle) {
          delete nextTask.handle;
        } else if (typeof nextTask.handle === 'string' && nextTask.handle) {
          nextTask.handle = issueHandleAlias(nextTask.handle);
        }
        if (
          (receipt.tool === 'ShellRun' || receipt.tool === 'ShellAwait') &&
          (headerFields.data?.nextAction?.kind === 'reread' || headerFields.data?.nextAction?.kind === 'none') &&
          nextTask.complete === true
        ) {
          delete nextTask.complete;
        }
        headerFields = { ...headerFields, task: nextTask };
      }
    }
    if (headerFields.meta && typeof headerFields.meta === 'object') {
      const { invocationId: _omitInvocationId, ...nextMeta } = headerFields.meta;
      const metaKeys = Object.keys(nextMeta);
      const isRedundantWindowMeta = isReadFileWindowPaging && (
        (metaKeys.length === 1 && nextMeta.complete === false) ||
        (metaKeys.length === 2 && nextMeta.complete === false && nextMeta.partialReason === 'limit')
      );
      if (metaKeys.length === 0 || (metaKeys.length === 1 && nextMeta.complete === true) || isRedundantWindowMeta) {
        delete headerFields.meta;
      } else {
        headerFields = { ...headerFields, meta: nextMeta };
      }
    }
    if (headerFields.status === 'success' && !headerFields.error) {
      delete headerFields.status;
    } else if (headerFields.status === 'error' && headerFields.error?.code) {
      delete headerFields.status;
    }
    if (headerFields.error && typeof headerFields.error === 'object') {
      let nextError = { ...headerFields.error };
      if (nextError.retryable === false) {
        delete nextError.retryable;
      }
      if (
        receipt.tool === 'ShellKill' &&
        nextError.code === 'CANCELLED' &&
        (receipt.task?.termination === 'confirmed' || receipt.data?.kill === 'already_terminal')
      ) {
        nextError = null;
      } else if (receipt.tool === 'EditFile' && nextError.code === 'CONFLICT') {
        delete nextError.message;
        output = '';
        omitEmptyOutput = true;
      } else if (
        isTerminalFailed &&
        nextError.code === 'COMMAND_FAILED' &&
        (Number.isInteger(receipt.data?.exitCode) || receipt.data?.signal)
      ) {
        delete nextError.message;
        delete nextError.code;
        if (Object.keys(nextError).length === 0) {
          nextError = null;
        }
      } else if (nextError.code === 'NOT_FOUND') {
        const baseMsg = typeof nextError.message === 'string' ? nextError.message.trim() : '';
        const guidance = receipt.tool === 'Search'
          ? '请核对搜索路径是否存在。'
          : '请核对路径是否存在；若需新建文件请改用 WriteFile。';
        if (!baseMsg) {
          nextError.message = guidance;
        } else if (!baseMsg.includes('WriteFile') && !baseMsg.includes('核对路径') && !baseMsg.includes('搜索路径')) {
          nextError.message = `${baseMsg} ${guidance}`;
        }
      }
      if (nextError === null) {
        delete headerFields.error;
      } else {
        headerFields = { ...headerFields, error: nextError };
      }
    }
    const isEmptyPendingShell = (receipt.tool === 'ShellRun' || receipt.tool === 'ShellAwait')
      && headerFields.meta?.complete === false
      && (headerFields.meta?.partialReason === 'timeout' || headerFields.data?.records === 0);
    if (output === '' && (Boolean(headerFields.error) || isTerminalFailed || isEmptyPendingShell || (receipt.tool !== 'ShellRun' && receipt.tool !== 'ShellAwait'))) {
      omitEmptyOutput = true;
    }
    let alert = '';
    const mutation = receipt.data?.mutation;
    const commitState = receipt.data?.commitState;
    if (mutation && mutation.state === 'committed' && mutation.verified === false) {
      alert = '【警告：内容已写入底层，但未经最终验真！禁止自动重试或回滚，请交人工核验】\n';
    } else if (commitState === 'unknown' || headerFields.error?.code === 'COMMIT_UNKNOWN') {
      alert = '【警告：任务提交状态未知！禁止使用新 requestId 重跑，必须使用原 handle/requestId 调 ShellAwait 对账】\n';
    } else if (receipt.tool === 'EditFile' && headerFields.error?.code === 'CONFLICT') {
      const count = projectionOpts.conflictCount || 1;
      alert = count >= 2
        ? '【警告：同一路径已连续多次 CONFLICT，禁止原样重试 EditFile，必须先执行 ReadFile 刷新基准】\n'
        : '【文件版本冲突：磁盘内容已被外部或 Shell 修改，请先调用 ReadFile 读取最新版本后再重审 edits】\n';
    }
    const headerJson = JSON.stringify(headerFields);
    const parts = [
      { type: 'text', text: `${alert}[header]\n${headerJson}` },
      ...(feedbackNote ? [{ type: 'text', text: `${feedbackHeader}\n${feedbackNote}` }] : [])
    ];
    if (!(omitEmptyOutput && output === '')) {
      parts.push({ type: 'text', text: `[output]\n${output}` });
    }
    return parts;
  }

  _formatResult(result, projectionOpts = {}) {
    if (result === undefined || result === null) {
      return { text: '(无返回内容)', content: [{ type: 'text', text: '(无返回内容)' }] };
    }

    const feedback = typeof result?.__vcpApprovalFeedback === 'string'
      ? result.__vcpApprovalFeedback.trim()
      : '';
    const suffix = feedback ? `\n\n【用户审核留言：已允许本次工具调用】\n${feedback}` : '';

    // 标准多模态回执只修改最后一个 text 块，绝不字符串化或改写图片等非文本块。
    if (typeof result === 'object') {
      const richContent = Array.isArray(result) ? result : (result.data?.content || result.content);
      if (Array.isArray(richContent)) {
        let content = richContent;
        if (suffix) {
          content = richContent.slice();
          const lastTextIndex = content.findLastIndex(part => part?.type === 'text' && typeof part.text === 'string');
          if (lastTextIndex >= 0) {
            content[lastTextIndex] = { ...content[lastTextIndex], text: content[lastTextIndex].text + suffix };
          } else {
            content.push({ type: 'text', text: suffix.trimStart() });
          }
        }
        const textPart = content.find(p => p?.type === 'text');
        return {
          text: textPart?.text || '[Rich Content]',
          content
        };
      }
    }

    // 内部审核元信息不作为业务字段重复展示，旧回执统一在文本尾部附加留言。
    let displayResult = result;
    if (feedback && typeof result === 'object') {
      const { __vcpApprovalFeedback, ...businessResult } = result;
      displayResult = businessResult;
    }
    const text = (typeof displayResult === 'object'
      ? JSON.stringify(displayResult, null, 2)
      : String(displayResult)) + suffix;
    // [protocol-v1] 模型专用视图投影：将结构化控制字段与大段正文分离。
    // 控制面 header 序列化置顶，正文 output 原样直出（不进 JSON.stringify，零转义），高风险状态置顶警示。
    let contentForAI;
    let vcpInfoPayload;
    if (
      displayResult &&
      typeof displayResult === 'object' &&
      displayResult.protocolVersion === 1 &&
      typeof displayResult.output === 'string'
    ) {
      contentForAI = this._projectProtocolV1ForAI(displayResult, feedback, '【用户审核留言：已允许本次工具调用】', projectionOpts);
      vcpInfoPayload = buildProtocolV1SummaryPayload(contentForAI);
    } else {
      // The plugin bridge wraps a scalar result with these metadata fields. For the model
      // only, expose its body directly. Do not parse JSON embedded in existing text parts
      // or strip fields from a business object that merely happens to use the same key.
      const scalarOutput = typeof displayResult === 'object' &&
        Object.hasOwn(displayResult, 'original_plugin_output') &&
        typeof displayResult.original_plugin_output === 'string' &&
        Object.keys(displayResult).every(key =>
          ['original_plugin_output', 'MaidName', 'timestamp', 'tool_call_record_id'].includes(key));
      if (scalarOutput) {
        contentForAI = [{ type: 'text', text: displayResult.original_plugin_output + suffix }];
      }
    }

    return {
      text,
      content: [{ type: 'text', text }],
      ...(contentForAI ? { contentForAI } : {}),
      ...(vcpInfoPayload ? { vcpInfoPayload } : {})
    };
  }

  _createErrorResult(toolName, message, hashContext = null) {
    this._broadcast(toolName, 'error', message);

    // 上层抛出的业务错误通常是 JSON 字符串（plugin_error / error_type / user_feedback…）。
    // 直接把转义串喂给 AI 会变成噪声，这里解出可读文本，并保留结构化原文到 raw。
    //
    // 注意：真实调用链里 ToolExecutor 的 catch 会给 error.message 套上 `执行错误: ` 前缀，
    // 若直接对 message 做 startsWith('{') 判断将恒为 false，JSON 解析分支永不生效。
    // 因此先剥掉已知的包装前缀，再对剩余部分尝试解析。
    const rawMessage = typeof message === 'string' ? message : String(message);
    const jsonCandidate = rawMessage.replace(/^执行错误:\s*/, '');
    let displayText = rawMessage;
    let parsedPayload = null;
    if (jsonCandidate.trim().startsWith('{')) {
      try {
        parsedPayload = JSON.parse(jsonCandidate);
        const readableParts = [];
        if (parsedPayload.plugin_error) readableParts.push(parsedPayload.plugin_error);
        if (parsedPayload.user_feedback && !String(parsedPayload.plugin_error || '').includes(parsedPayload.user_feedback)) {
          readableParts.push('用户反馈: ' + parsedPayload.user_feedback);
        }
        if (readableParts.length > 0) displayText = readableParts.join('\n');
        if (parsedPayload.__vcpApprovalFeedback) {
          displayText += `\n\n【用户审核留言：已允许工具 "${toolName}" 调用】\n${parsedPayload.__vcpApprovalFeedback}`;
        }
      } catch (_parseError) {
        // 不是合法 JSON，保持原字符串。
      }
    }

    let contentForAI;
    let vcpInfoPayload;
    const errorResult = parsedPayload?.result;
    if (errorResult && typeof errorResult === 'object') {
      if (errorResult.protocolVersion === 1 && typeof errorResult.output === 'string') {
        const feedbackNote = typeof parsedPayload?.__vcpApprovalFeedback === 'string'
          ? parsedPayload.__vcpApprovalFeedback.trim()
          : '';
        const errHashMeta = toolName === 'VCPToolkit-systemd262'
          ? this._recordProtocolV1HashState(errorResult, hashContext)
          : { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
        contentForAI = this._projectProtocolV1ForAI(errorResult, feedbackNote, `【用户审核留言：已允许工具 "${toolName}" 调用】`, errHashMeta);
        vcpInfoPayload = buildProtocolV1SummaryPayload(contentForAI);
      } else {
        const richContent = Array.isArray(errorResult) ? errorResult : (errorResult.data?.content || errorResult.content);
        if (Array.isArray(richContent) && richContent.length > 0) {
          contentForAI = richContent;
        } else {
          contentForAI = [{ type: 'text', text: JSON.stringify(errorResult, null, 2) }];
        }
        const feedbackNote = typeof parsedPayload?.__vcpApprovalFeedback === 'string'
          ? parsedPayload.__vcpApprovalFeedback.trim()
          : '';
        if (feedbackNote && !contentForAI.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.includes(feedbackNote))) {
          contentForAI = [{ type: 'text', text: `【用户审核留言：已允许工具 "${toolName}" 调用】\n${feedbackNote}` }, ...contentForAI];
        }
      }
    }

    return {
      success: false,
      error: message,
      content: [{ type: 'text', text: `[错误] ${displayText}` }],
      ...(contentForAI ? { contentForAI } : {}),
      ...(vcpInfoPayload ? { vcpInfoPayload } : {}),
      ...(parsedPayload ? { raw: parsedPayload } : {})
    };
  }

  _broadcast(toolName, status, content) {
    this.webSocketServer.broadcast({
      type: 'vcp_log',
      data: { tool_name: toolName, status, content }
    }, 'VCPLog');
  }

  async _scheduleTimedToolCall(toolCall) {
    const { name, args } = toolCall;
    const timelyContact = args?.timely_contact;
    const targetDate = this._parseAndValidateTimedContact(timelyContact);
    if (!targetDate) {
      return this._createErrorResult(name, `无效的 'timely_contact' 时间格式: '${timelyContact}'。请使用 YYYY-MM-DD-HH:mm 格式，或可被 Date 解析的未来时间。`);
    }
    if (targetDate === 'past') {
      return this._createErrorResult(name, `无效的 'timely_contact' 时间: '${timelyContact}'。不能设置为过去或当前时间。`);
    }

    if (!this.pluginManager.getPlugin(name)) {
      return this._createErrorResult(name, `未找到名为 "${name}" 的插件`);
    }

    const scheduledArgs = JSON.parse(JSON.stringify(args || {}));
    const requestedAt = this._formatToLocalDateTimeWithOffset(new Date());

    const taskId = `task-${targetDate.getTime()}-${crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex')}`;
    const taskData = {
      taskId,
      createdAt: requestedAt,
      scheduledLocalTime: this._formatToLocalDateTimeWithOffset(targetDate),
      tool_call: {
        tool_name: name,
        arguments: scheduledArgs
      },
      requestor: `ToolExecutor: ${name}`
    };

    try {
      await fs.mkdir(VCP_TIMED_CONTACTS_DIR, { recursive: true });
      const taskFilePath = path.join(VCP_TIMED_CONTACTS_DIR, `${taskId}.json`);
      await fs.writeFile(taskFilePath, JSON.stringify(taskData, null, 2), 'utf-8');

      const receipt = `任务已成功调度。\n工具: ${name}\n任务ID: ${taskId}\n发起时间: ${requestedAt}\n计划时间: ${taskData.scheduledLocalTime}\n到点执行时系统会注入 __vcp_timed_call 标准元信息。`;
      this._broadcast(name, 'success', receipt);
      return {
        success: true,
        content: [{ type: 'text', text: receipt }],
        raw: {
          status: 'success',
          scheduled: true,
          taskId,
          tool_name: name,
          requestedAt,
          scheduledTime: taskData.scheduledLocalTime
        }
      };
    } catch (error) {
      return this._createErrorResult(name, `创建定时任务失败: ${error.message}`);
    }
  }

  _parseAndValidateTimedContact(value) {
    if (!value) return null;

    const raw = String(value).trim();
    const standardized = raw.replace(/[\/\.]/g, '-');
    const compactMatch = standardized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})-(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);

    let date;
    if (compactMatch) {
      const [, yearRaw, monthRaw, dayRaw, hourRaw, minuteRaw, secondRaw] = compactMatch;
      const year = Number(yearRaw);
      const month = Number(monthRaw);
      const day = Number(dayRaw);
      const hour = Number(hourRaw);
      const minute = Number(minuteRaw);
      const second = secondRaw === undefined ? 0 : Number(secondRaw);

      date = new Date(year, month - 1, day, hour, minute, second);
      if (
        date.getFullYear() !== year ||
        date.getMonth() !== month - 1 ||
        date.getDate() !== day ||
        date.getHours() !== hour ||
        date.getMinutes() !== minute ||
        date.getSeconds() !== second
      ) {
        return null;
      }
    } else {
      date = new Date(raw);
      if (Number.isNaN(date.getTime())) return null;
    }

    if (date.getTime() <= Date.now()) return 'past';
    return date;
  }

  _formatToLocalDateTimeWithOffset(date) {
    const pad = (value, length = 2) => String(value).padStart(length, '0');
    const timezoneOffsetMinutes = date.getTimezoneOffset();
    const offsetSign = timezoneOffsetMinutes > 0 ? '-' : '+';
    const offsetHours = pad(Math.floor(Math.abs(timezoneOffsetMinutes) / 60));
    const offsetMinutes = pad(Math.abs(timezoneOffsetMinutes) % 60);

    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offsetSign}${offsetHours}:${offsetMinutes}`;
  }

  async _verifyAuth(args) {
    const realCode = await this.getRealAuthCode(this.debugMode);
    const rawProvided = args.tool_password;
    const provided = typeof rawProvided === 'number' && Number.isFinite(rawProvided)
      ? String(rawProvided)
      : rawProvided;
    delete args.tool_password;

    if (!realCode || provided !== realCode) {
      return { valid: false, message: 'tool_password 验证失败' };
    }
    return { valid: true };
  }
}

module.exports = ToolExecutor;
