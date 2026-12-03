'use strict';

/**
 * 向量与融合的纯函数：归一化、编码落盘、余弦、RRF。
 *
 * 规模假设：单机客服知识库几千到几万条，暴力余弦（归一化后就是点积）在 Node 里
 * 每次查询几毫秒，没必要引 HNSW/向量库；思路与 vectra 一致（入库时归一化、查询时点积）。
 */

/** 归一化成单位向量；零向量原样返回（点积恒为 0，不会被误判为相似）。 */
function normalize(vector) {
  const v = vector instanceof Float32Array ? vector : Float32Array.from(vector || []);
  let sum = 0;
  for (let i = 0; i < v.length; i += 1) sum += v[i] * v[i];
  const norm = Math.sqrt(sum);
  if (!norm) return v;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 1) out[i] = v[i] / norm;
  return out;
}

/** 两个已归一化向量的余弦相似度；维度不一致返回 0。 */
function dot(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

/** Float32Array → base64（小端字节序，体积约为 JSON 数字数组的 1/3）。 */
function encode(vector) {
  const v = vector instanceof Float32Array ? vector : Float32Array.from(vector || []);
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
}

function decode(text) {
  const buf = Buffer.from(String(text || ''), 'base64');
  if (!buf.length || buf.length % 4) return null;
  // 拷到独立的 ArrayBuffer：Buffer 可能来自共享池，偏移不保证 4 字节对齐
  const copy = new Uint8Array(buf.length);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

/**
 * Reciprocal Rank Fusion：多路排名 → 一个融合分。
 * 只看名次不看原始分，向量分（0~1）和 BM25 分（无上界）不用硬凑同一量纲。
 * k=60 是原论文和 FastGPT / Elasticsearch 的默认值。
 * @param {Array<Array<string>>} rankings 每路按相关度降序的 id 列表
 * @param {{k?:number, weights?:number[]}} [opts]
 * @returns {Map<string, number>}
 */
function rrf(rankings, { k = 60, weights = [] } = {}) {
  const scores = new Map();
  rankings.forEach((list, li) => {
    const w = Number.isFinite(weights[li]) ? weights[li] : 1;
    (list || []).forEach((id, rank) => {
      scores.set(id, (scores.get(id) || 0) + w / (k + rank + 1));
    });
  });
  return scores;
}

/** 规范化问句，用于「完全相同的问题」判断：去空白、标点、大小写。 */
function normalizeQuestion(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s　]+/g, '')
    .replace(/[，。！？、；：,.!?;:'"“”‘’（）()【】[\]<>《》~～…·-]/g, '');
}

module.exports = { normalize, dot, encode, decode, rrf, normalizeQuestion };
