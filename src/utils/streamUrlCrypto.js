const crypto = require('crypto');
const { hashPayload, sanitizeForCompare } = require('./compare');
const { logger } = require('./logger');

/**
 * Authenticated stream-URL wrapping for public matches.json only.
 *
 * Format: ENC:v1:<base64(iv || ciphertext || gcmTag)>
 * - AES-256-GCM
 * - 12-byte IV = HMAC-SHA256(key, plaintext)[0:12] (deterministic → GitHub skip-if-unchanged)
 * - 16-byte GCM tag
 *
 * Key (STREAM_URL_ENCRYPTION_KEY): 64-char hex, or standard base64 of 32 bytes,
 * or any UTF-8 secret hashed with SHA-256. Never log the key or plaintext URL.
 */
const PREFIX = 'ENC:v1:';
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

let _missingKeyWarned = false;

function parseStreamUrlKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, 'hex');
  const asB64 = Buffer.from(s, 'base64');
  if (asB64.length === KEY_LEN) return asB64;
  return crypto.createHash('sha256').update(s, 'utf8').digest();
}

function loadStreamUrlKey(env = process.env) {
  return parseStreamUrlKey(env.STREAM_URL_ENCRYPTION_KEY);
}

function isEncryptedStreamUrl(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

function deterministicIv(key, plaintext) {
  return crypto.createHmac('sha256', key).update(plaintext, 'utf8').digest().subarray(0, IV_LEN);
}

function encryptStreamUrl(url, key) {
  if (url == null) return url;
  if (typeof url !== 'string') return url;
  const plain = url.trim();
  if (!plain) return url;
  if (!key) return url;
  if (plain.startsWith(PREFIX)) return url;
  try {
    const iv = deterministicIv(key, plain);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return PREFIX + Buffer.concat([iv, ciphertext, tag]).toString('base64');
  } catch {
    return url;
  }
}

function decryptStreamUrl(url, key) {
  if (url == null) return url;
  if (typeof url !== 'string') return url;
  const raw = url.trim();
  if (!raw) return url;
  if (!raw.startsWith(PREFIX)) return url;
  if (!key) return '';
  try {
    const buf = Buffer.from(raw.slice(PREFIX.length), 'base64');
    if (buf.length <= IV_LEN + TAG_LEN) return '';
    const iv = buf.subarray(0, IV_LEN);
    const tag = buf.subarray(buf.length - TAG_LEN);
    const ciphertext = buf.subarray(IV_LEN, buf.length - TAG_LEN);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function encryptMatchStreamFields(match, key) {
  if (!match || !key) return match;
  const next = { ...match };
  if (next.streamUrl !== undefined) {
    next.streamUrl = encryptStreamUrl(next.streamUrl, key);
  }
  if (Array.isArray(next.streams)) {
    next.streams = next.streams.map((s) => {
      if (!s || typeof s !== 'object') return s;
      if (s.url === undefined) return s;
      return { ...s, url: encryptStreamUrl(s.url, key) };
    });
  }
  return next;
}

function decryptMatchStreamFields(match, key) {
  if (!match) return match;
  const next = { ...match };
  if (next.streamUrl !== undefined) {
    next.streamUrl = decryptStreamUrl(next.streamUrl, key);
  }
  if (Array.isArray(next.streams)) {
    next.streams = next.streams.map((s) => {
      if (!s || typeof s !== 'object') return s;
      if (s.url === undefined) return s;
      return { ...s, url: decryptStreamUrl(s.url, key) };
    });
  }
  return next;
}

function isPlaintextStreamUrl(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  if (isEncryptedStreamUrl(text)) return false;
  return /^https?:\/\//i.test(text) || /\.m3u8(\?|#|$)/i.test(text);
}

/**
 * Public playback URLs must be ENC:v1 or absent. Never return the original plaintext.
 */
function protectPublicStreamUrl(url, key = loadStreamUrlKey()) {
  if (url == null) return url;
  if (typeof url !== 'string') return null;
  const plain = url.trim();
  if (!plain) return url;
  if (isEncryptedStreamUrl(plain)) return plain;
  if (!key) return null;
  const encrypted = encryptStreamUrl(plain, key);
  return isEncryptedStreamUrl(encrypted) ? encrypted : null;
}

function protectPublicMatchStreams(match, key) {
  if (!match || typeof match !== 'object') return match;
  const next = { ...match };
  if (next.streamUrl !== undefined) next.streamUrl = protectPublicStreamUrl(next.streamUrl, key);
  if (Array.isArray(next.streams)) {
    next.streams = next.streams.map((stream) => {
      if (!stream || typeof stream !== 'object') return stream;
      if (stream.url === undefined) return stream;
      return { ...stream, url: protectPublicStreamUrl(stream.url, key) };
    });
  }
  return next;
}

/** Keep the caller payload shape. Encrypt or remove plaintext playback URLs. */
function protectPublicMatchesPayload(payload, key = loadStreamUrlKey()) {
  if (!payload || typeof payload !== 'object') return payload;
  const next = { ...payload };
  if (Array.isArray(payload.matches)) {
    next.matches = payload.matches.map((match) => protectPublicMatchStreams(match, key));
  }
  if (Array.isArray(payload.highlights)) {
    next.highlights = payload.highlights.map((row) => {
      if (!row || typeof row !== 'object' || row.m3u8 === undefined) return row;
      return { ...row, m3u8: protectPublicStreamUrl(row.m3u8, key) };
    });
  }
  return next;
}

function publicPayloadHasPlaintextStream(payload) {
  const matches = Array.isArray(payload?.matches) ? payload.matches : [];
  for (const match of matches) {
    if (isPlaintextStreamUrl(match?.streamUrl)) return true;
    for (const stream of match?.streams || []) {
      if (isPlaintextStreamUrl(stream?.url)) return true;
    }
  }
  for (const row of payload?.highlights || []) {
    if (isPlaintextStreamUrl(row?.m3u8)) return true;
  }
  return false;
}

function deliveryEncryptionError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function isDeliveryEncryptionError(err) {
  return (
    err?.code === 'STREAM_URL_ENCRYPTION_KEY_MISSING' ||
    err?.code === 'STREAM_URL_ENCRYPTION_FAILED'
  );
}

function encryptPublicMatchesPayload(payload, key = loadStreamUrlKey()) {
  if (!payload || !Array.isArray(payload.matches)) return payload;
  if (publicPayloadHasPlaintextStream({ matches: payload.matches }) && !key) {
    if (!_missingKeyWarned) {
      _missingKeyWarned = true;
      logger.warn(
        'STREAM_URL_ENCRYPTION_KEY is not set — refusing to publish plaintext stream URLs'
      );
    }
    throw deliveryEncryptionError('STREAM_URL_ENCRYPTION_KEY_MISSING');
  }
  if (!key) return payload;
  const matches = payload.matches.map((m) => encryptMatchStreamFields(m, key));
  if (publicPayloadHasPlaintextStream({ matches })) {
    throw deliveryEncryptionError('STREAM_URL_ENCRYPTION_FAILED');
  }
  const next = { ...payload, matches };
  if (next.meta && typeof next.meta === 'object') {
    next.meta = { ...next.meta };
    next.meta.checksum = hashPayload(sanitizeForCompare(next));
  }
  return next;
}

function decryptMatchesList(matches, key = loadStreamUrlKey()) {
  if (!Array.isArray(matches)) return matches;
  if (!key) return matches;
  return matches.map((m) => decryptMatchStreamFields(m, key));
}

module.exports = {
  PREFIX,
  parseStreamUrlKey,
  loadStreamUrlKey,
  isEncryptedStreamUrl,
  encryptStreamUrl,
  decryptStreamUrl,
  encryptMatchStreamFields,
  decryptMatchStreamFields,
  encryptPublicMatchesPayload,
  decryptMatchesList,
  protectPublicStreamUrl,
  protectPublicMatchStreams,
  protectPublicMatchesPayload,
  publicPayloadHasPlaintextStream,
  isPlaintextStreamUrl,
  isDeliveryEncryptionError,
};
