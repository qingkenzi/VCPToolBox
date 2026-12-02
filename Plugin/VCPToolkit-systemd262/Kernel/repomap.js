/**
 * VCPToolkit / Kernel / repomap.js
 * 单文件符号地图 (route a — 主人 2026-09-20 裁决: 无 PageRank, 纯乘子排序)
 *
 * 冻结 API:
 *   getFileMap(absPath, code, opts)
 *     → null                                   (语言不可识别 / 无符号 / 解析全失败 / 预算<=0
 *                                               → 调用方走原文逻辑, 零回归)
 *     → { map, mapTruncated, mapTotal, mapTokenCount, mapTokens, parserUsed }
 *       map: [{ kind, name, line, rank }]      (line 为 1-based 行号)
 *   opts: { mapTokens=512, fileLineCount, mentionedIdents: Set }
 *
 * 语言: .js/.jsx/.mjs/.cjs → javascript; .ts → typescript; .tsx → tsx; .py → python
 *
 * 符号重要性 (Aider 乘子, 非 PageRank):
 *   rank = 1.0 + √refCount                    (引用开方, 防高频淹没)
 *         ×10  蛇形/驼峰长名 (含 _ 且字母 或 大小写混合, 长度≥8)
 *         ×0.1 下划线开头 (_private)
 *         ×0.1 同名定义 >5 处 (Map 计数去重)
 *         ×10  会话提及 (mentionedIdents)
 * 按 rank 降序 (同 rank 按行号升序)。
 *
 * 预算二分 (Aider binary fit, ±15% 容差):
 *   token ≈ ceil(name 字节/3.5) + 12 (行号/格式固定开销)
 *
 * 红线: 不 require 插件私有模块; 不写 filesystem; 纯函数计算; 绝不 throw ——
 *       任何异常都只导致降级/返回 null。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

// ─────────────────────────────────────────────────────────────
// 配置
// ─────────────────────────────────────────────────────────────
const DEFAULT_MAP_TOKENS = 512;
const TOKEN_BYTES = 3.5;          // token ≈ 字节/3.5 (V1 近似)
const TOKEN_OVERHEAD = 12;        // 行号/kind/格式固定开销
const BUDGET_TOLERANCE = 1.15;    // ±15% 容差

const LANG_MAP = {
  '.js':  { lang: 'javascript', query: 'javascript-tags.scm', grammar: 'tree-sitter-javascript' },
  '.jsx': { lang: 'javascript', query: 'javascript-tags.scm', grammar: 'tree-sitter-javascript' },
  '.mjs': { lang: 'javascript', query: 'javascript-tags.scm', grammar: 'tree-sitter-javascript' },
  '.cjs': { lang: 'javascript', query: 'javascript-tags.scm', grammar: 'tree-sitter-javascript' },
  '.ts':  { lang: 'typescript', query: 'typescript-tags.scm', grammar: 'tree-sitter-typescript', sub: 'typescript' },
  '.tsx': { lang: 'typescript', query: 'typescript-tags.scm', grammar: 'tree-sitter-typescript', sub: 'tsx' },
  '.py':  { lang: 'python',     query: 'python-tags.scm',     grammar: 'tree-sitter-python' },
};

// 查询文件候选目录: 先 __dirname/queries, 再插件根 queries (__dirname 上一级)
function queryCandidates(fileName) {
  return [
    path.join(__dirname, 'queries', fileName),
    path.join(__dirname, '..', 'queries', fileName),
  ];
}

function readQueryFile(fileName) {
  for (const cand of queryCandidates(fileName)) {
    try {
      if (fs.existsSync(cand)) return fs.readFileSync(cand, 'utf8');
    } catch (e) { /* 试下一个 */ }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// tree-sitter 懒加载 (可失败不炸, 结果缓存)
//   null=未尝试  false=不可用(禁用)  {Parser,Query}=可用
//   0.25: require('tree-sitter') 默认导出 Parser 构造器, Query 挂其上。
// ─────────────────────────────────────────────────────────────
let _tsState = null;

function getTS() {
  if (_tsState !== null) return _tsState;
  try {
    const mod = require('tree-sitter');
    const Parser = typeof mod === 'function' ? mod : (mod && mod.Parser);
    const Query = (mod && typeof mod.Query === 'function') ? mod.Query : (Parser && Parser.Query);
    if (typeof Parser === 'function' && typeof Query === 'function') {
      _tsState = { Parser, Query };
    } else {
      _tsState = false;
    }
  } catch (e) {
    _tsState = false;
  }
  return _tsState;
}

const _grammarCache = new Map();  // grammar 包名 → 语言对象 | null
const _queryCache = new Map();    // query 文件名 → Query | null

/**
 * 加载语法包。0.25 版包导出 { language, nodeTypeInfo } 直接可喂给
 * parser.setLanguage / new Query; 老版直接导出 Language (.type)。
 * tree-sitter-typescript 导出 { typescript, tsx }, 按 conf.sub 取子对象。
 */
function loadGrammar(conf) {
  const key = conf.grammar;
  if (_grammarCache.has(key)) return _grammarCache.get(key);
  let g = null;
  try {
    const mod = require(key);
    const candidate = conf.sub ? (mod && mod[conf.sub]) : mod;
    if (candidate && (candidate.language || candidate.type)) g = candidate;
  } catch (e) {
    g = null;
  }
  _grammarCache.set(key, g);
  return g;
}

function loadQuery(conf) {
  const key = conf.query;
  if (_queryCache.has(key)) return _queryCache.get(key);
  let q = null;
  const ts = getTS();
  const grammar = loadGrammar(conf);
  if (ts && grammar) {
    const scm = readQueryFile(key);
    if (scm !== null) {
      try {
        q = new ts.Query(grammar, scm);
      } catch (e) {
        q = null; // 编译失败 → 该语言走正则
      }
    }
  }
  _queryCache.set(key, q);
  return q;
}

// ─────────────────────────────────────────────────────────────
// 符号提取: tree-sitter → 正则保底 (诚实降级)
//   tree-sitter: def + refs;  正则: 仅 def, refs 不计数 (不伪造引用计数)
// ─────────────────────────────────────────────────────────────
const REGEX_PATTERNS = {
  javascript: [
    [/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm, 'function'],
    [/^(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/gm, 'class'],
    [/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=/gm, 'constant'],
    [/^(?:export\s+)?let\s+([A-Za-z_$][\w$]*)\s*=/gm, 'variable'],
    [/^(?:export\s+)?var\s+([A-Za-z_$][\w$]*)\s*=/gm, 'variable'],
  ],
  typescript: [
    [/^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/gm, 'interface'],
    [/^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/gm, 'type'],
    [/^(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/gm, 'enum'],
    [/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm, 'function'],
    [/^(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/gm, 'class'],
    [/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=/gm, 'constant'],
  ],
  python: [
    [/^(?:async\s+)?def\s+([a-zA-Z_]\w*)/gm, 'function'],
    [/^class\s+([a-zA-Z_]\w*)/gm, 'class'],
  ],
};

/** 1-based 行号 */
function lineOf(code, idx) {
  let line = 1;
  for (let i = 0; i < idx; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

function extractTags(absPath, code) {
  const ext = path.extname(absPath).toLowerCase();
  const conf = LANG_MAP[ext];
  if (!conf) return null;

  const defs = [];
  const refs = new Map();   // name → refCount
  let used = null;

  const ts = getTS();
  const grammar = ts ? loadGrammar(conf) : null;
  if (ts && grammar) {
    const query = loadQuery(conf);
    if (query) {
      try {
        const parser = new ts.Parser();
        parser.setLanguage(grammar);
        const tree = parser.parse(code);
        for (const match of query.matches(tree.rootNode)) {
          const caps = match.captures || [];
          for (const cap of caps) {
            const name = cap.name;
            if (!name) continue;
            if (name.startsWith('name.definition.')) {
              defs.push({
                kind: name.slice('name.definition.'.length),
                name: cap.node.text,
                line: cap.node.startPosition.row + 1, // 1-based
              });
            } else if (name.startsWith('name.reference.')) {
              const n = cap.node.text;
              refs.set(n, (refs.get(n) || 0) + 1);
            }
          }
        }
        used = 'tree-sitter';
      } catch (e) {
        used = null; // 解析异常 → 降级正则
      }
    }
  }

  // 正则保底 (仅 def, 无引用计数 — 诚实降级)
  if (!used) {
    const patterns = REGEX_PATTERNS[conf.lang];
    if (patterns) {
      for (const [re, kind] of patterns) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(code)) !== null) {
          defs.push({ kind, name: m[1], line: lineOf(code, m.index) });
        }
      }
    }
    if (defs.length > 0) used = 'regex';
  }

  return { defs, refs, parserUsed: used };
}

// ─────────────────────────────────────────────────────────────
// 排序 (Aider 乘子, 无 PageRank)
// ─────────────────────────────────────────────────────────────
function rankTags(defs, refs, mentionedIdents) {
  // 同名定义计数 (Map 去重, 作 rank 修正)
  const nameCount = new Map();
  for (const d of defs) nameCount.set(d.name, (nameCount.get(d.name) || 0) + 1);

  const hasMention = mentionedIdents && typeof mentionedIdents.has === 'function'
    ? (n) => mentionedIdents.has(n)
    : Array.isArray(mentionedIdents)
      ? (n) => mentionedIdents.includes(n)
      : () => false;

  return defs.map((d) => {
    const n = d.name;
    let rank = 1.0;

    const rc = refs.get(n);
    if (rc) rank += Math.sqrt(rc); // 引用开方, 防高频淹没

    // 蛇形/驼峰长名 ×10
    const isSnake = n.includes('_') && /[A-Za-z]/.test(n);
    const isCamel = /[a-z]/.test(n) && /[A-Z]/.test(n);
    if ((isSnake || isCamel) && n.length >= 8) rank *= 10;

    // 下划线开头 (_private) ×0.1
    if (n.startsWith('_')) rank *= 0.1;

    // 同名定义 >5 处 → 重复定义噪音 ×0.1
    if ((nameCount.get(n) || 0) > 5) rank *= 0.1;

    // 会话提及 ×10
    if (hasMention(n)) rank *= 10;

    return { kind: d.kind, name: n, line: d.line, rank };
  }).sort((a, b) =>
    b.rank - a.rank || a.line - b.line ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  );
}

// ─────────────────────────────────────────────────────────────
// 预算二分 (Aider binary fit, ±15% 容差)
//   token ≈ ceil(name 字节/3.5) + 12
// ─────────────────────────────────────────────────────────────
function estimateTokens(name) {
  return Math.ceil(Buffer.byteLength(String(name), 'utf8') / TOKEN_BYTES) + TOKEN_OVERHEAD;
}

function fitToBudget(ranked, mapTokens) {
  if (!ranked.length) return [];

  // 前缀累计 token 估值
  const cost = new Array(ranked.length);
  let acc = 0;
  for (let i = 0; i < ranked.length; i++) {
    acc += estimateTokens(ranked[i].name);
    cost[i] = acc;
  }

  // 二分: 最大的 k 使 cost[k-1] ≤ mapTokens (±15% 容差一步收尾)
  let lo = 1;
  let hi = ranked.length;
  let best = 1; // 有符号时至少取 1 (Aider 同款: 预算再小也不给空地图)
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cost[mid - 1] <= mapTokens) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  // 容差: 若多取一个仍在 ±15% 内, 收下它 (误差 ≤15% 即停)
  if (best < ranked.length && cost[best] <= mapTokens * BUDGET_TOLERANCE) best += 1;

  return ranked.slice(0, best);
}

function tokenTotal(fitted) {
  let total = 0;
  for (const d of fitted) total += estimateTokens(d.name);
  return total;
}

// ─────────────────────────────────────────────────────────────
// 主入口
// ─────────────────────────────────────────────────────────────
function getFileMap(absPath, code, opts) {
  try {
    if (typeof absPath !== 'string' || typeof code !== 'string') return null;

    const opt = (opts && typeof opts === 'object') ? opts : {};

    let mapTokens;
    if (opt.mapTokens == null) {
      mapTokens = DEFAULT_MAP_TOKENS;
    } else {
      mapTokens = Number(opt.mapTokens);
      if (!Number.isFinite(mapTokens)) return null;
    }
    if (!(mapTokens > 0)) return null; // 预算<=0 → 不建地图

    const ext = path.extname(absPath).toLowerCase();
    const conf = LANG_MAP[ext];
    if (!conf) return null; // 语言不可识别 → 不建地图

    const extracted = extractTags(absPath, code);
    if (!extracted || !extracted.defs.length) return null; // 无符号 / 解析全失败

    const ranked = rankTags(extracted.defs, extracted.refs, opt.mentionedIdents);
    const fitted = fitToBudget(ranked, mapTokens);
    if (!fitted.length) return null;

    const map = fitted.map((d) => ({
      kind: d.kind,
      name: d.name,
      line: d.line,
      rank: Math.round(d.rank * 100) / 100,
    }));

    return {
      map,
      mapTruncated: fitted.length < ranked.length,
      mapTotal: ranked.length,
      mapTokenCount: tokenTotal(fitted),
      mapTokens,
      parserUsed: extracted.parserUsed,
    };
  } catch (e) {
    return null; // 绝不 throw: 任何意外都降级为 "不建地图"
  }
}

module.exports = { getFileMap };