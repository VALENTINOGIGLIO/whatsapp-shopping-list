import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';

const DEFAULT_TIMEOUT_MS = 10000;
const CHUNK_SIZE = 650000; // ~650 KB per doc (safely below Firestore 1 MiB limit)
const META_DOC_ID = 'snapshot_meta';
const CHUNK_PREFIX = 'snapshot_chunk_';

function isQuotaError(err) {
  if (!err) return false;
  const msg = String(err.message || err);
  return err.code === 8 || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Quota exceeded');
}

function withTimeout(promise, timeoutMs = DEFAULT_TIMEOUT_MS, label = 'SNAPSHOT_TIMEOUT') {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label)), timeoutMs))
  ]);
}

function hasValidPairedCreds(rawCredsJson) {
  if (!rawCredsJson || typeof rawCredsJson !== 'string') return false;
  try {
    const parsed = JSON.parse(rawCredsJson);
    return Boolean(parsed && (parsed.account || parsed.registered));
  } catch (_) {
    return false;
  }
}

export class AuthSnapshotStore {
  constructor({ db, collectionName = 'whatsapp_auth_snapshot', localAuthDir = 'auth_info_baileys', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.db = db || null;
    this.collectionName = collectionName;
    this.localAuthDir = localAuthDir;
    this.timeoutMs = timeoutMs;
    this._lastSavedHash = null;
    this._cooldownUntil = 0;
    this.stats = {
      enabled: Boolean(db),
      collection: collectionName,
      lastRestoredAt: null,
      lastSavedAt: null,
      lastError: null,
      fileCount: 0,
      gzipBytes: 0
    };
  }

  setDb(db) {
    this.db = db || null;
    this.stats.enabled = Boolean(this.db);
  }

  getStats() {
    return { ...this.stats };
  }

  hasLocalPairedCreds() {
    try {
      const credsPath = path.join(this.localAuthDir, 'creds.json');
      if (!fs.existsSync(credsPath)) return false;
      const raw = fs.readFileSync(credsPath, 'utf8');
      return hasValidPairedCreds(raw);
    } catch (_) {
      return false;
    }
  }

  async restoreIfMissing() {
    if (this.hasLocalPairedCreds()) {
      return { restored: false, reason: 'local_present' };
    }
    if (!this.db || typeof this.db.collection !== 'function') {
      return { restored: false, reason: 'no_db' };
    }
    if (Date.now() < this._cooldownUntil) {
      return { restored: false, reason: 'cooldown' };
    }

    try {
      const coll = this.db.collection(this.collectionName);
      const metaDoc = await withTimeout(coll.doc(META_DOC_ID).get(), this.timeoutMs, 'SNAPSHOT_RESTORE_TIMEOUT');
      if (!metaDoc || !metaDoc.exists) {
        return { restored: false, reason: 'empty' };
      }

      const meta = typeof metaDoc.data === 'function' ? metaDoc.data() : metaDoc;
      const chunkCount = Number(meta?.chunkCount || 0);
      if (!chunkCount || chunkCount < 1 || chunkCount > 50) {
        return { restored: false, reason: 'invalid_meta' };
      }

      const chunkDocs = await withTimeout(
        Promise.all(
          Array.from({ length: chunkCount }, (_, i) => coll.doc(`${CHUNK_PREFIX}${i}`).get())
        ),
        this.timeoutMs,
        'SNAPSHOT_CHUNKS_TIMEOUT'
      );

      let b64 = '';
      for (let i = 0; i < chunkCount; i++) {
        const doc = chunkDocs[i];
        const payload = doc && doc.exists && typeof doc.data === 'function' ? doc.data() : null;
        if (!payload || typeof payload.data !== 'string') {
          return { restored: false, reason: `missing_chunk_${i}` };
        }
        b64 += payload.data;
      }

      const gzBuf = Buffer.from(b64, 'base64');
      const jsonStr = zlib.gunzipSync(gzBuf).toString('utf8');
      const bundle = JSON.parse(jsonStr);
      const files = bundle?.files;

      if (!files || typeof files !== 'object' || !hasValidPairedCreds(files['creds.json'])) {
        return { restored: false, reason: 'unpaired_snapshot' };
      }

      fs.mkdirSync(this.localAuthDir, { recursive: true });
      let written = 0;
      for (const [name, content] of Object.entries(files)) {
        if (typeof content !== 'string') continue;
        const safeName = path.basename(name);
        if (!safeName || !safeName.endsWith('.json')) continue;
        fs.writeFileSync(path.join(this.localAuthDir, safeName), content, 'utf8');
        written += 1;
      }

      this._lastSavedHash = crypto.createHash('sha256').update(jsonStr).digest('hex');
      this.stats.lastRestoredAt = new Date().toISOString();
      this.stats.lastError = null;
      this.stats.fileCount = written;
      this.stats.gzipBytes = gzBuf.length;

      return {
        restored: true,
        fileCount: written,
        gzipBytes: gzBuf.length,
        updatedAt: meta.updatedAt || null
      };
    } catch (err) {
      if (isQuotaError(err)) {
        this._cooldownUntil = Date.now() + 15 * 60 * 1000;
      }
      this.stats.lastError = err.message;
      console.warn(`⚠️ [AuthSnapshot] Restore failed (${err.message})`);
      return { restored: false, reason: 'error', error: err.message };
    }
  }

  async saveSnapshot({ force = false } = {}) {
    if (!this.db || typeof this.db.collection !== 'function') {
      return { saved: false, reason: 'no_db' };
    }
    if (!force && Date.now() < this._cooldownUntil) {
      return { saved: false, reason: 'cooldown' };
    }
    if (!fs.existsSync(this.localAuthDir)) {
      return { saved: false, reason: 'no_local_dir' };
    }

    const entries = fs.readdirSync(this.localAuthDir).filter((f) => f.endsWith('.json')).sort();
    if (!entries.includes('creds.json')) {
      return { saved: false, reason: 'no_creds' };
    }

    const files = {};
    for (const fileName of entries) {
      try {
        const fullPath = path.join(this.localAuthDir, fileName);
        if (fs.statSync(fullPath).isFile()) {
          files[fileName] = fs.readFileSync(fullPath, 'utf8');
        }
      } catch (_) {}
    }

    if (!hasValidPairedCreds(files['creds.json'])) {
      return { saved: false, reason: 'unpaired' };
    }

    const bundleStr = JSON.stringify({ version: 1, files });
    const contentHash = crypto.createHash('sha256').update(bundleStr).digest('hex');
    if (!force && this._lastSavedHash === contentHash) {
      return { saved: false, reason: 'unchanged' };
    }

    try {
      const gzBuf = zlib.gzipSync(Buffer.from(bundleStr, 'utf8'), { level: 6 });
      const b64 = gzBuf.toString('base64');
      const chunks = [];
      for (let offset = 0; offset < b64.length; offset += CHUNK_SIZE) {
        chunks.push(b64.slice(offset, offset + CHUNK_SIZE));
      }

      const nowIso = new Date().toISOString();
      const coll = this.db.collection(this.collectionName);
      const metaPayload = {
        version: 1,
        chunkCount: chunks.length,
        fileCount: Object.keys(files).length,
        rawBytes: Buffer.byteLength(bundleStr, 'utf8'),
        gzipBytes: gzBuf.length,
        updatedAt: nowIso
      };

      const writeOp = async () => {
        if (typeof this.db.batch === 'function') {
          const batch = this.db.batch();
          chunks.forEach((data, idx) => {
            batch.set(coll.doc(`${CHUNK_PREFIX}${idx}`), { index: idx, data, updatedAt: nowIso });
          });
          batch.set(coll.doc(META_DOC_ID), metaPayload);
          await batch.commit();
        } else {
          for (let idx = 0; idx < chunks.length; idx++) {
            await coll.doc(`${CHUNK_PREFIX}${idx}`).set({ index: idx, data: chunks[idx], updatedAt: nowIso });
          }
          await coll.doc(META_DOC_ID).set(metaPayload);
        }
      };

      await withTimeout(writeOp(), this.timeoutMs, 'SNAPSHOT_SAVE_TIMEOUT');

      this._lastSavedHash = contentHash;
      this.stats.lastSavedAt = nowIso;
      this.stats.lastError = null;
      this.stats.fileCount = metaPayload.fileCount;
      this.stats.gzipBytes = metaPayload.gzipBytes;

      return {
        saved: true,
        chunkCount: chunks.length,
        fileCount: metaPayload.fileCount,
        gzipBytes: metaPayload.gzipBytes
      };
    } catch (err) {
      if (isQuotaError(err)) {
        this._cooldownUntil = Date.now() + 15 * 60 * 1000;
      }
      this.stats.lastError = err.message;
      console.warn(`⚠️ [AuthSnapshot] Save failed (${err.message})`);
      return { saved: false, reason: 'error', error: err.message };
    }
  }

  async clearSnapshot() {
    this._lastSavedHash = null;
    if (!this.db || typeof this.db.collection !== 'function') {
      return { cleared: false, reason: 'no_db' };
    }

    try {
      const coll = this.db.collection(this.collectionName);
      let chunkCount = 4;
      try {
        const metaDoc = await withTimeout(coll.doc(META_DOC_ID).get(), this.timeoutMs, 'SNAPSHOT_CLEAR_META_TIMEOUT');
        if (metaDoc && metaDoc.exists && typeof metaDoc.data === 'function') {
          chunkCount = Math.max(1, Number(metaDoc.data()?.chunkCount || 1));
        }
      } catch (_) {}

      const deleteOp = async () => {
        if (typeof this.db.batch === 'function') {
          const batch = this.db.batch();
          batch.delete(coll.doc(META_DOC_ID));
          for (let i = 0; i < chunkCount; i++) {
            batch.delete(coll.doc(`${CHUNK_PREFIX}${i}`));
          }
          await batch.commit();
        } else {
          await coll.doc(META_DOC_ID).delete();
          for (let i = 0; i < chunkCount; i++) {
            await coll.doc(`${CHUNK_PREFIX}${i}`).delete();
          }
        }
      };

      await withTimeout(deleteOp(), this.timeoutMs, 'SNAPSHOT_CLEAR_TIMEOUT');
      this.stats.lastSavedAt = null;
      this.stats.fileCount = 0;
      this.stats.gzipBytes = 0;
      return { cleared: true };
    } catch (err) {
      this.stats.lastError = err.message;
      console.warn(`⚠️ [AuthSnapshot] Clear failed (${err.message})`);
      return { cleared: false, error: err.message };
    }
  }
}
