'use strict';

/**
 * 知识库文档 → 条目（纯函数，不读盘、不联网）。
 *
 * 两类条目：
 *   - faq：一问一答（可带相似问法）。客服知识库里最常见、也最好用的形态：
 *     问法向量和用户提问天然同分布，命中率远高于大段说明文字。
 *   - text：说明书 / 政策 / 商品介绍这类长文，按标题 + 段落 + 句子递归切块。
 *
 * 切块思路对照了 Langchain-Chatchat 的 ChineseRecursiveTextSplitter 与 FastGPT 的分块：
 * 先按段落切，太长再按句号/问号/分号、逗号逐级往下切，最后才硬切；相邻块留一点重叠，
 * 避免一句话被切成两半后两边都检索不到。Markdown 标题路径拼在块前面当上下文。
 */

const DEFAULT_CHUNK_SIZE = 500;
const DEFAULT_OVERLAP = 80;
const MIN_CHUNK_SIZE = 100;
const MAX_CHUNK_SIZE = 2000;

const QUESTION_HEADERS = /^(?:问题|标准问题|标准问|问|提问|question|q|title|标题)$/i;
const ANSWER_HEADERS = /^(?:答案|回答|答复|答|回复|answer|a|content|内容)$/i;
const SIMILAR_HEADERS = /^(?:相似问题|相似问法|相似问|同义问题|别名|other questions?|similar(?: questions?)?|alias(?:es)?)$/i;

// 「Q: / 问： / 问题1：」开头算问题，「A: / 答： / 答案：」开头算答案
const Q_LINE = /^\s*(?:[-*]\s*)?(?:\*\*)?\s*(?:Q|问题?|提问)\s*\d*\s*(?:\*\*)?\s*[:：.、]\s*(?:\*\*)?\s*(.*)$/i;
const A_LINE = /^\s*(?:[-*]\s*)?(?:\*\*)?\s*(?:A|答案?|回答|答复)\s*\d*\s*(?:\*\*)?\s*[:：.、]\s*(?:\*\*)?\s*(.*)$/i;

function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[​-‍⁠]/g, '')
    .replace(/\t/g, ' ');
}

function oneLine(value) {
  return cleanText(value).replace(/\s+/g, ' ').trim();
}

function splitSimilar(value) {
  if (Array.isArray(value)) return value.map(oneLine).filter(Boolean);
  return String(value == null ? '' : value).split(/[|｜\n；;]/).map(oneLine).filter(Boolean);
}

function faqItem(question, answer, similar = []) {
  const q = oneLine(question);
  const a = cleanText(answer).replace(/\n{3,}/g, '\n\n').trim();
  if (!q || !a) return null;
  const seen = new Set([q]);
  const alts = [];
  for (const s of similar) {
    if (!s || seen.has(s)) continue;
    seen.add(s);
    alts.push(s);
    if (alts.length >= 20) break;
  }
  return { kind: 'faq', question: q, similar: alts, answer: a };
}

/** 最小 CSV 解析：支持双引号转义、引号内换行；自动识别逗号 / Tab / 分号分隔。 */
function parseCsvRows(text) {
  const src = cleanText(text);
  const firstLine = src.split('\n', 1)[0] || '';
  const counts = { ',': 0, '\t': 0, ';': 0, '，': 0 };
  let inQuote = false;
  for (const ch of firstLine) {
    if (ch === '"') inQuote = !inQuote;
    else if (!inQuote && Object.hasOwn(counts, ch)) counts[ch] += 1;
  }
  // cleanText 把 Tab 换成了空格，Tab 分隔要先看原文
  if (String(text).split(/\r?\n/, 1)[0].includes('\t')) return parseDelimited(String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n'), '\t');
  const sep = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return parseDelimited(src, sep && sep[1] > 0 ? sep[0] : ',');
}

function parseDelimited(src, sep) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field.trim() === '') { field = ''; quoted = true; continue; }
    if (ch === sep) { row.push(field); field = ''; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim()));
}

function parseFaqCsv(text) {
  const rows = parseCsvRows(text);
  if (!rows.length) return [];
  const header = rows[0].map((c) => oneLine(c));
  let qi = header.findIndex((h) => QUESTION_HEADERS.test(h));
  let ai = header.findIndex((h) => ANSWER_HEADERS.test(h));
  const si = header.findIndex((h) => SIMILAR_HEADERS.test(h));
  let body = rows.slice(1);
  if (qi < 0 || ai < 0) {
    // 没有表头：默认第一列问题、第二列答案、第三列（可选）相似问法
    if (rows[0].length < 2) return [];
    qi = 0;
    ai = 1;
    body = rows;
  }
  const items = [];
  for (const r of body) {
    const similar = si >= 0 ? splitSimilar(r[si]) : (qi === 0 && ai === 1 && r.length > 2 && body === rows ? splitSimilar(r[2]) : []);
    const item = faqItem(r[qi], r[ai], similar);
    if (item) items.push(item);
  }
  return items;
}

function pick(obj, names) {
  for (const name of names) {
    if (obj && Object.hasOwn(obj, name) && obj[name] != null && obj[name] !== '') return obj[name];
  }
  return undefined;
}

/** JSON：[{q,a,similar}] / [{question,answer}] / [{问题,答案,相似问题}] / {faq:[...]} / {items:[...]} */
function parseFaqJson(text) {
  let data;
  try {
    data = JSON.parse(cleanText(text));
  } catch {
    return null;
  }
  const list = Array.isArray(data) ? data
    : (data && (Array.isArray(data.faq) ? data.faq : Array.isArray(data.items) ? data.items : Array.isArray(data.data) ? data.data : null));
  if (!list) return null;
  const items = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const item = faqItem(
      pick(raw, ['q', 'question', 'Q', '问题', '标准问题', 'title']),
      pick(raw, ['a', 'answer', 'A', '答案', '回答', 'content']),
      splitSimilar(pick(raw, ['similar', 'similarQuestions', 'alias', 'aliases', '相似问题', '相似问法']) || []),
    );
    if (item) items.push(item);
  }
  return items;
}

/** 纯文本 / Markdown 里的「Q：… A：…」问答对；少于 2 对不算 FAQ 文档。 */
function parseFaqText(text) {
  const lines = cleanText(text).split('\n');
  const items = [];
  let q = null;
  let a = null;
  const flush = () => {
    if (q !== null && a !== null) {
      const item = faqItem(q, a.join('\n'));
      if (item) items.push(item);
    }
    q = null;
    a = null;
  };
  for (const line of lines) {
    const qm = Q_LINE.exec(line);
    if (qm) { flush(); q = qm[1].replace(/\*\*$/, ''); continue; }
    const am = A_LINE.exec(line);
    if (am && q !== null) { a = [am[1]]; continue; }
    if (a !== null) { a.push(line); continue; }
    if (q !== null && line.trim()) q += ' ' + line.trim();
  }
  flush();
  return items;
}

// 从粗到细的分隔符：段落 → 换行 → 句末 → 分句 → 逗号 → 空格 → 硬切
const SEPARATORS = [
  /\n{2,}/,
  /\n/,
  /(?<=[。！？!?])|(?<=\.\s)/,
  /(?<=[；;])/,
  /(?<=[，,、])/,
  /(?<=\s)/,
];

function hardSplit(text, size) {
  const chars = Array.from(text);
  const out = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

function lengthOf(text) {
  return Array.from(text).length;
}

/** 递归切：一段超长就用下一级分隔符切开，再把小片段贪心合并到不超过 size。 */
function recursiveSplit(text, size, level = 0) {
  if (lengthOf(text) <= size) return [text];
  if (level >= SEPARATORS.length) return hardSplit(text, size);
  const parts = text.split(SEPARATORS[level]).filter((p) => p && p.trim());
  if (parts.length <= 1) return recursiveSplit(text, size, level + 1);
  const pieces = [];
  for (const part of parts) {
    if (lengthOf(part) > size) pieces.push(...recursiveSplit(part, size, level + 1));
    else pieces.push(part);
  }
  const joiner = level <= 1 ? '\n' : '';
  const merged = [];
  let cur = '';
  for (const piece of pieces) {
    const next = cur ? cur + joiner + piece : piece;
    if (cur && lengthOf(next) > size) {
      merged.push(cur);
      cur = piece;
    } else {
      cur = next;
    }
  }
  if (cur) merged.push(cur);
  return merged;
}

function withOverlap(chunks, overlap) {
  if (!(overlap > 0) || chunks.length < 2) return chunks;
  return chunks.map((chunk, i) => {
    if (i === 0) return chunk;
    const prev = Array.from(chunks[i - 1]);
    let tail = prev.slice(-overlap).join('');
    // 重叠从句子边界开始，别从半个词开头
    const cut = tail.search(/[。！？!?；;，,\n]/);
    if (cut >= 0 && cut < tail.length - 1) tail = tail.slice(cut + 1);
    tail = tail.trim();
    return tail ? tail + chunk : chunk;
  });
}

/**
 * 长文切块：按 Markdown 标题分节，每节再递归切块；标题路径作为块的上下文前缀。
 * @returns {Array<{kind:'text', heading:string, text:string}>}
 */
function splitText(text, { chunkSize = DEFAULT_CHUNK_SIZE, overlap = DEFAULT_OVERLAP } = {}) {
  const size = Math.max(MIN_CHUNK_SIZE, Math.min(MAX_CHUNK_SIZE, Math.floor(Number(chunkSize) || DEFAULT_CHUNK_SIZE)));
  const lap = Math.max(0, Math.min(Math.floor(size / 3), Math.floor(Number(overlap) || 0)));
  const lines = cleanText(text).split('\n');
  const sections = [];
  const path = [];
  let body = [];
  const flush = () => {
    const content = body.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (content) sections.push({ heading: path.filter(Boolean).join(' > '), content });
    body = [];
  };
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      flush();
      const level = m[1].length;
      path.length = level - 1;
      path[level - 1] = m[2].trim();
      continue;
    }
    body.push(line);
  }
  flush();
  const out = [];
  for (const section of sections) {
    const pieces = withOverlap(recursiveSplit(section.content, size), lap);
    for (const piece of pieces) {
      const t = piece.trim();
      if (t) out.push({ kind: 'text', heading: section.heading, text: t });
    }
  }
  return out;
}

function extOf(name) {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

/**
 * 文档 → 条目列表。format：auto | faq | text。
 * auto：.csv/.tsv/.xlsx/.json 按问答表读；.md/.txt 里有 ≥2 组「Q：/A：」就按问答读，否则按长文切块。
 * @returns {{kind:'faq'|'text', items:Array<object>}}
 */
function parseDocument(name, content, { format = 'auto', chunkSize, overlap } = {}) {
  const ext = extOf(name);
  const text = cleanText(content);
  const wantFaq = format === 'faq';
  const wantText = format === 'text';
  if (!wantText) {
    if (ext === 'json' || (wantFaq && /^\s*[[{]/.test(text))) {
      const items = parseFaqJson(text);
      if (items && items.length) return { kind: 'faq', items };
    }
    // .xlsx：启动器把第一张工作表转成 CSV 正文再传过来，文件名保留原扩展名方便用户认
    if (ext === 'csv' || ext === 'tsv' || ext === 'xlsx') {
      const items = parseFaqCsv(text);
      if (items.length) return { kind: 'faq', items };
    }
    const qa = parseFaqText(text);
    if (qa.length >= 2 || (wantFaq && qa.length)) return { kind: 'faq', items: qa };
    if (wantFaq) {
      const items = parseFaqCsv(text);
      // 用户明确说是问答表却认不出来：返回空，由调用方报错，不悄悄当长文导入
      return { kind: 'faq', items };
    }
  }
  return { kind: 'text', items: splitText(text, { chunkSize, overlap }) };
}

module.exports = {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_OVERLAP,
  parseDocument,
  parseFaqCsv,
  parseFaqJson,
  parseFaqText,
  parseCsvRows,
  splitText,
  recursiveSplit,
  cleanText,
  extOf,
};
