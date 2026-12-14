import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { AuthSnapshotStore } from '../../../src/whatsapp/AuthSnapshotStore.js';

function createFakeFirestore() {
  const docs = new Map();
  let writes = 0;
  let reads = 0;

  const makeDocRef = (col, id) => {
    const key = `${col}/${id}`;
    return {
      key,
      async get() {
        reads += 1;
        const val = docs.get(key);
        return {
          exists: val !== undefined,
          data: () => val
        };
      },
      async set(data) {
        writes += 1;
        docs.set(key, data);
      },
      async delete() {
        docs.delete(key);
      }
    };
  };

  return {
    docs,
    getCounts: () => ({ reads, writes }),
    collection(name) {
      return { doc: (id) => makeDocRef(name, id) };
    },
    batch() {
      const ops = [];
      return {
        set(ref, data) { ops.push(() => ref.set(data)); },
        delete(ref) { ops.push(() => ref.delete()); },
        async commit() {
          for (const fn of ops) await fn();
        }
      };
    }
  };
}

describe('Unit Test: AuthSnapshotStore', () => {
  const tmpDirs = [];

  function makeTmpDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-snap-test-'));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tmpDirs.length) {
      fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
    }
  });

  it('skips saving unpaired creds (0 Firestore writes)', async () => {
    const db = createFakeFirestore();
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify({ registered: false }));

    const store = new AuthSnapshotStore({ db, localAuthDir: dir });
    const res = await store.saveSnapshot();
    assert.equal(res.saved, false);
    assert.equal(res.reason, 'unpaired');
    assert.equal(db.getCounts().writes, 0);
  });

  it('saves paired auth files gzipped, deduplicates unchanged saves, and restores after container wipe', async () => {
    const db = createFakeFirestore();
    const dir1 = makeTmpDir();
    fs.writeFileSync(path.join(dir1, 'creds.json'), JSON.stringify({ registered: true, account: { details: 'abc' }, me: { id: '393331234567@s.whatsapp.net' } }));
    fs.writeFileSync(path.join(dir1, 'pre-key-1.json'), JSON.stringify({ private: 'k1', public: 'p1' }));
    fs.writeFileSync(path.join(dir1, 'session-123.json'), JSON.stringify({ chain: 'xyz' }));

    const writer = new AuthSnapshotStore({ db, localAuthDir: dir1 });
    const first = await writer.saveSnapshot();
    assert.equal(first.saved, true);
    assert.equal(first.fileCount, 3);
    assert.equal(first.chunkCount, 1);
    const writesAfterFirst = db.getCounts().writes;

    // Identical content must not trigger additional Firestore writes
    const second = await writer.saveSnapshot();
    assert.equal(second.saved, false);
    assert.equal(second.reason, 'unchanged');
    assert.equal(db.getCounts().writes, writesAfterFirst);

    // Simulate fresh Render container with empty local dir
    const dir2 = makeTmpDir();
    const restorer = new AuthSnapshotStore({ db, localAuthDir: dir2 });
    const restored = await restorer.restoreIfMissing();
    assert.equal(restored.restored, true);
    assert.equal(restored.fileCount, 3);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir2, 'creds.json'), 'utf8')).registered, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir2, 'pre-key-1.json'), 'utf8')).public, 'p1');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir2, 'session-123.json'), 'utf8')).chain, 'xyz');
  });

  it('clearSnapshot removes remote snapshot so logout does not resurrect stale creds', async () => {
    const db = createFakeFirestore();
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify({ registered: true }));

    const store = new AuthSnapshotStore({ db, localAuthDir: dir });
    await store.saveSnapshot();
    assert.ok(db.docs.size > 0);

    const cleared = await store.clearSnapshot();
    assert.equal(cleared.cleared, true);
    assert.equal(db.docs.size, 0);

    const dirFresh = makeTmpDir();
    const restorer = new AuthSnapshotStore({ db, localAuthDir: dirFresh });
    const res = await restorer.restoreIfMissing();
    assert.equal(res.restored, false);
    assert.equal(res.reason, 'empty');
  });

  it('fails fast on Firestore timeout without throwing', async () => {
    const slowDb = {
      collection: () => ({
        doc: () => ({
          get: () => new Promise(() => {})
        })
      })
    };
    const dir = makeTmpDir();
    const store = new AuthSnapshotStore({ db: slowDb, localAuthDir: dir, timeoutMs: 30 });
    const res = await store.restoreIfMissing();
    assert.equal(res.restored, false);
    assert.equal(res.reason, 'error');
    assert.match(res.error, /SNAPSHOT_RESTORE_TIMEOUT/);
  });
});
