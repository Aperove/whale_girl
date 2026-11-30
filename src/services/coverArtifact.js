'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_ORDER_BYTES = 1024 * 1024;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MIN_AUDIO_BYTES = 44;
const COVER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const ARTIFACT_FIELDS = [
  'audioPath', 'outputPath', 'resultPath', 'voicePath',
];
const OUTPUT_NAMES = [
  'cover.wav', 'output.wav', 'result.wav', 'voice.wav', 'final.wav', 'audio.wav',
];

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function isInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function linkedPath(file) {
  try {
    const resolve = fs.realpathSync.native || fs.realpathSync;
    const literal = path.resolve(file);
    const expected = path.join(resolve(path.dirname(literal)), path.basename(literal));
    const real = resolve(literal);
    const norm = value => value.replace(/^\\\\\?\\/, '').replace(/^\\\\\.\\/, '').toLowerCase();
    if (/~\d+(\.[^.]*)?$/.test(path.basename(literal))) return false;
    return norm(expected) !== norm(real);
  } catch {
    return true;
  }
}

function lstatNoLink(file, expected) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { throw failure('cover_artifact_unsafe'); }
  if (stat.isSymbolicLink() || linkedPath(file)
    || (expected === 'file' ? !stat.isFile() : !stat.isDirectory())) {
    throw failure('cover_artifact_unsafe');
  }
  return stat;
}

function safeSegments(value) {
  const text = String(value || '').trim();
  if (!text || path.isAbsolute(text) || /^[a-z]:/i.test(text) || /[\0\r\n:]/.test(text)) {
    throw failure('cover_artifact_unsafe');
  }
  const segments = text.split(/[\\/]+/);
  if (!segments.length || segments.some(part => !part || part === '.' || part === '..')) {
    throw failure('cover_artifact_unsafe');
  }
  return segments;
}

function canonicalRoot(config) {
  const raw = String(config && config.cover && config.cover.dataRoot || '').trim();
  if (!raw || !path.isAbsolute(raw)) throw failure('cover_root_invalid');
  let root;
  try { root = fs.realpathSync.native(raw); } catch { throw failure('cover_root_invalid'); }
  let stat;
  try { stat = fs.lstatSync(raw); } catch { throw failure('cover_root_invalid'); }
  if (stat.isSymbolicLink() || linkedPath(raw) || !stat.isDirectory()) throw failure('cover_root_invalid');
  return root;
}

function safeArtifact(root, value) {
  const segments = safeSegments(value);
  const candidate = path.join(root, ...segments);
  if (!isInside(root, candidate)) throw failure('cover_artifact_unsafe');
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    lstatNoLink(current, index === segments.length - 1 ? 'file' : 'dir');
  }
  return { path: candidate, rel: segments.join('/') };
}

function readOrder(root, coverId) {
  const orders = path.join(root, 'orders');
  if (!fs.existsSync(orders)) return null;
  lstatNoLink(orders, 'dir');
  const file = path.join(orders, coverId + '.json');
  if (!fs.existsSync(file)) return null;
  let stat = lstatNoLink(file, 'file');
  if (stat.size > MAX_ORDER_BYTES) throw failure('cover_order_invalid');
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch {
    throw failure('cover_order_invalid');
  }
  if (Array.isArray(value)) return value.find(row => row && String(row.id || '') === coverId) || null;
  if (value && Array.isArray(value.orders)) {
    return value.orders.find(row => row && String(row.id || '') === coverId) || null;
  }
  return value && typeof value === 'object' ? value : null;
}

function pathFromValue(value) {
  if (typeof value === 'string') return value.trim();
  return '';
}

function artifactFromOrder(order) {
  if (!order || typeof order !== 'object') return '';
  for (const key of ARTIFACT_FIELDS) {
    const value = pathFromValue(order[key]);
    if (value) return value;
  }
  return '';
}

function sameIdentity(before, after) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeMs === after.mtimeMs && before.birthtimeMs === after.birthtimeMs;
}

function hashOpenedFile(file) {
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  try {
    const before = fs.fstatSync(fd);
    const named = fs.lstatSync(file);
    if (named.isSymbolicLink() || !sameIdentity(before, named)) throw failure('cover_artifact_changed');
    if (!before.isFile() || before.size < MIN_AUDIO_BYTES || before.size > MAX_AUDIO_BYTES) {
      throw failure('cover_artifact_invalid');
    }
    const header = Buffer.alloc(12);
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length
      || header.toString('ascii', 0, 4) !== 'RIFF'
      || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw failure('cover_artifact_invalid');
    }
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, offset);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
      offset += read;
    }
    const after = fs.fstatSync(fd);
    if (!sameIdentity(before, after) || offset !== before.size) {
      throw failure('cover_artifact_changed');
    }
    return { sha256: hash.digest('hex'), size: offset };
  } finally {
    fs.closeSync(fd);
  }
}

function resolveCoverArtifact(config, coverId) {
  const id = String(coverId || '').trim();
  if (!COVER_ID.test(id)) throw failure('cover_id_invalid');
  const root = canonicalRoot(config);
  const order = readOrder(root, id);
  if (!order) throw failure('cover_artifact_unknown');
  if (order.id && String(order.id) !== id) throw failure('cover_order_invalid');
  if (order.status && !['ready', 'delivered'].includes(String(order.status))) {
    throw failure('cover_order_not_ready');
  }
  if (order.hasAudio === false) throw failure('cover_order_not_ready');
  let artifact = artifactFromOrder(order);
  if (!artifact) {
    const matches = OUTPUT_NAMES
      .map(name => path.join(root, 'work', id, name))
      .filter(file => fs.existsSync(file));
    if (matches.length !== 1) throw failure('cover_artifact_unknown');
    artifact = path.relative(root, matches[0]).split(path.sep).join('/');
  }
  const safe = safeArtifact(root, artifact);
  const digest = hashOpenedFile(safe.path);
  return {
    coverId: id,
    coverRoot: root,
    coverArtifact: safe.rel,
    coverSha256: digest.sha256,
    coverSize: digest.size,
  };
}

module.exports = {
  MAX_AUDIO_BYTES,
  COVER_ID,
  resolveCoverArtifact,
};
