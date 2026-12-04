import fs from 'fs';
import { DatabaseAdapter } from './DatabaseAdapter.js';
import { MockDatabaseAdapter } from './MockDatabaseAdapter.js';
import { getFirestoreInstance } from '../config/firebase.js';
import { normalizeForComparison } from '../domain/normalize.js';

const FALLBACK_DB_PATH = '.fallback_shopping_db.json';
const FIRESTORE_TIMEOUT_MS = 4000;
const FIRESTORE_COOLDOWN_MS = 10 * 60 * 1000;

function isRetryableQuotaOrNetworkError(err) {
  if (!err) return false;
  const code = err.code;
  const msg = String(err.message || err);
  return (
    code === 8 ||
    code === 4 ||
    code === 14 ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('Quota exceeded') ||
    msg.includes('DEADLINE_EXCEEDED') ||
    msg.includes('FIRESTORE_TIMEOUT') ||
    msg.includes('UNAVAILABLE')
  );
}

export class FirestoreAdapter extends DatabaseAdapter {
  /**
   * @param {Object} [db] - Optional Firestore instance (for custom configuration or mocking)
   */
  constructor(db = null) {
    super();
    this.db = db;
    this._enableFallback = !db;
    this._firestoreCooldownUntil = 0;
    this._fallbackAdapter = null;
    if (db) {
      this.shoppingListColl = db.collection('shopping_list');
      this.habitsColl = db.collection('habits');
      this.historyColl = db.collection('purchase_history');
    }
  }

  _getFallbackAdapter() {
    if (!this._fallbackAdapter) {
      let initialData = {};
      try {
        if (fs.existsSync(FALLBACK_DB_PATH)) {
          const parsed = JSON.parse(fs.readFileSync(FALLBACK_DB_PATH, 'utf8'));
          if (parsed && typeof parsed === 'object') {
            initialData = parsed;
          }
        }
      } catch (_) {}
      this._fallbackAdapter = new MockDatabaseAdapter(initialData);
      if (initialData.chatSessions && typeof initialData.chatSessions === 'object') {
        this._fallbackAdapter.chatSessions = initialData.chatSessions;
      }
    }
    return this._fallbackAdapter;
  }

  _persistFallback() {
    if (!this._fallbackAdapter) return;
    try {
      const habitsSerialized = {};
      for (const [cid, map] of Object.entries(this._fallbackAdapter.habits)) {
        habitsSerialized[cid] = Array.from(map.values());
      }
      const payload = {
        activeItems: this._fallbackAdapter.activeItems,
        habits: habitsSerialized,
        history: this._fallbackAdapter.history,
        chatSessions: this._fallbackAdapter.chatSessions
      };
      fs.writeFileSync(FALLBACK_DB_PATH, JSON.stringify(payload), 'utf8');
    } catch (_) {}
  }

  async _withFallback(firestoreOp, fallbackOp, { isWrite = false } = {}) {
    if (!this._enableFallback) {
      return firestoreOp();
    }
    if (Date.now() < this._firestoreCooldownUntil) {
      const res = await fallbackOp(this._getFallbackAdapter());
      if (isWrite) this._persistFallback();
      return res;
    }
    try {
      const res = await Promise.race([
        firestoreOp(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('FIRESTORE_TIMEOUT')), FIRESTORE_TIMEOUT_MS))
      ]);
      if (isWrite) {
        // Mirror write in local fallback so reads stay consistent if quota hits later
        await fallbackOp(this._getFallbackAdapter()).catch(() => {});
        this._persistFallback();
      }
      return res;
    } catch (err) {
      if (!isRetryableQuotaOrNetworkError(err)) {
        throw err;
      }
      if (Date.now() >= this._firestoreCooldownUntil) {
        console.warn(`⚠️ [FirestoreAdapter] Switching to local fallback for 10m (${err.message})`);
      }
      this._firestoreCooldownUntil = Date.now() + FIRESTORE_COOLDOWN_MS;
      const res = await fallbackOp(this._getFallbackAdapter());
      if (isWrite) this._persistFallback();
      return res;
    }
  }

  async _getDb() {
    if (!this.db) {
      this.db = await getFirestoreInstance();
      this.shoppingListColl = this.db.collection('shopping_list');
      this.habitsColl = this.db.collection('habits');
      this.historyColl = this.db.collection('purchase_history');
    }
    return this.db;
  }

  /**
   * Helper to get collections for a specific chat.
   * @param {string} [chatId] 
   */
  async _getCollections(chatId = 'family_chat') {
    await this._getDb();
    const targetChat = chatId || 'family_chat';
    if (targetChat !== 'family_chat' && targetChat !== 'default_chat') {
      try {
        const chatDoc = this.db.collection('chats').doc(targetChat);
        if (chatDoc && typeof chatDoc.collection === 'function') {
          return {
            shoppingListColl: chatDoc.collection('shopping_list'),
            habitsColl: chatDoc.collection('habits'),
            historyColl: chatDoc.collection('purchase_history')
          };
        }
      } catch (_) {}
    }
    return {
      shoppingListColl: this.db.collection('shopping_list'),
      habitsColl: this.db.collection('habits'),
      historyColl: this.db.collection('purchase_history')
    };
  }

  async getActiveItems(chatId = 'family_chat') {
    return this._withFallback(async () => {
      const { shoppingListColl } = await this._getCollections(chatId);
      const snapshot = await shoppingListColl.get();
      const items = [];
      if (snapshot && snapshot.forEach) {
        snapshot.forEach(doc => {
          items.push(doc.data());
        });
      }
      return items;
    }, (fb) => fb.getActiveItems(chatId));
  }

  async saveActiveItem(arg1, arg2) {
    return this._withFallback(async () => {
      let chatId = 'family_chat';
      let item = null;

      if (typeof arg1 === 'object' && arg1 !== null && arg2 === undefined) {
        chatId = 'family_chat';
        item = arg1;
      } else {
        chatId = arg1 || 'family_chat';
        item = arg2;
      }

      if (!item || !item.name) return;
      const { shoppingListColl } = await this._getCollections(chatId);
      const key = (item.canonicalName || item.normalizedName || item.name).trim().toLowerCase();
      const data = {
        ...item,
        canonicalName: key
      };
      await shoppingListColl.doc(key).set(data, { merge: true });
    }, (fb) => fb.saveActiveItem(arg1, arg2), { isWrite: true });
  }

  async deleteActiveItems(chatId = 'family_chat') {
    return this._withFallback(async () => {
      const { shoppingListColl } = await this._getCollections(chatId);
      const snapshot = await shoppingListColl.get();
      if (!snapshot || snapshot.empty || snapshot.size === 0 || !snapshot.docs || snapshot.docs.length === 0) return 0;

      const batch = this.db.batch();
      snapshot.docs.forEach(doc => {
        batch.delete(doc.ref || doc);
      });
      await batch.commit();
      return snapshot.size !== undefined ? snapshot.size : snapshot.docs.length;
    }, (fb) => fb.deleteActiveItems(chatId), { isWrite: true });
  }

  async deleteActiveItem(arg1, arg2) {
    return this._withFallback(async () => {
      let chatId = 'family_chat';
      let itemName = null;

      if (arg2 === undefined) {
        chatId = 'family_chat';
        itemName = arg1;
      } else {
        chatId = arg1 || 'family_chat';
        itemName = arg2;
      }

      if (!itemName) return false;
      const { shoppingListColl } = await this._getCollections(chatId);
      const key = String(itemName).trim().toLowerCase();
      const normKey = normalizeForComparison(itemName);

      // 1. Direct lookup by key
      const docRef = shoppingListColl.doc(key);
      const doc = await docRef.get();
      if (doc.exists) {
        if (typeof docRef.delete === 'function') {
          await docRef.delete();
        } else {
          const batch = this.db.batch();
          batch.delete(docRef.id ? docRef : { id: key, ref: docRef, ...docRef });
          await batch.commit();
        }
        return true;
      }

      // 2. Direct lookup by normKey if different
      if (normKey && normKey !== key) {
        const normRef = shoppingListColl.doc(normKey);
        const normDoc = await normRef.get();
        if (normDoc.exists) {
          if (typeof normRef.delete === 'function') {
            await normRef.delete();
          } else {
            const batch = this.db.batch();
            batch.delete(normRef.id ? normRef : { id: normKey, ref: normRef, ...normRef });
            await batch.commit();
          }
          return true;
        }
      }

      // 3. Fallback: scan collection to match by id, name, canonicalName or normalized comparison
      const snapshot = await shoppingListColl.get();
      if (snapshot && snapshot.docs && snapshot.docs.length > 0) {
        for (const d of snapshot.docs) {
          const data = typeof d.data === 'function' ? d.data() : d.data;
          const dId = d.id || (d.ref && d.ref.id);
          const name = (data && data.name) || '';
          const canonical = (data && data.canonicalName) || '';
          const itemId = (data && data.id) || '';

          const isMatch =
            dId === key ||
            dId === normKey ||
            (itemId && itemId === itemName) ||
            (name && name.toLowerCase() === key) ||
            (canonical && canonical.toLowerCase() === key) ||
            (normKey && name && normalizeForComparison(name) === normKey) ||
            (normKey && canonical && normalizeForComparison(canonical) === normKey);

          if (isMatch) {
            const targetRef = d.ref || shoppingListColl.doc(dId);
            if (typeof targetRef.delete === 'function') {
              await targetRef.delete();
            } else {
              const batch = this.db.batch();
              batch.delete(targetRef.id ? targetRef : { id: dId, ref: targetRef, ...targetRef });
              await batch.commit();
            }
            return true;
          }
        }
      }

      return false;
    }, (fb) => fb.deleteActiveItem(arg1, arg2), { isWrite: true });
  }

  async getHabit(arg1, arg2) {
    return this._withFallback(async () => {
      let chatId = 'family_chat';
      let itemName = null;

      if (arg2 === undefined) {
        chatId = 'family_chat';
        itemName = arg1;
      } else {
        chatId = arg1 || 'family_chat';
        itemName = arg2;
      }

      if (!itemName || typeof itemName !== 'string') return null;
      const { habitsColl } = await this._getCollections(chatId);
      const key = itemName.trim().toLowerCase();
      const doc = await habitsColl.doc(key).get();
      if (!doc.exists) return null;
      return doc.data();
    }, (fb) => fb.getHabit(arg1, arg2));
  }

  async saveHabit(arg1, arg2) {
    return this._withFallback(async () => {
      let chatId = 'family_chat';
      let habit = null;

      if (typeof arg1 === 'object' && arg1 !== null && arg2 === undefined) {
        chatId = 'family_chat';
        habit = arg1;
      } else {
        chatId = arg1 || 'family_chat';
        habit = arg2;
      }

      if (!habit || !habit.itemName) return;
      const { habitsColl } = await this._getCollections(chatId);
      const key = habit.itemName.trim().toLowerCase();
      await habitsColl.doc(key).set(habit, { merge: true });
    }, (fb) => fb.saveHabit(arg1, arg2), { isWrite: true });
  }

  async savePurchaseHistory(arg1, arg2) {
    return this._withFallback(async () => {
      let chatId = 'family_chat';
      let record = null;

      if (typeof arg1 === 'object' && arg1 !== null && arg2 === undefined) {
        chatId = 'family_chat';
        record = arg1;
      } else {
        chatId = arg1 || 'family_chat';
        record = arg2;
      }

      if (!record) return;
      const { historyColl } = await this._getCollections(chatId);
      const docId = record.id || `reset_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      await historyColl.doc(docId).set(record);
    }, (fb) => fb.savePurchaseHistory(arg1, arg2), { isWrite: true });
  }

  async getPurchaseHistory(chatId = 'family_chat') {
    return this._withFallback(async () => {
      const { historyColl } = await this._getCollections(chatId);
      const snapshot = await historyColl.get();
      const history = [];
      if (snapshot && snapshot.forEach) {
        snapshot.forEach(doc => {
          history.push(doc.data());
        });
      }
      return history;
    }, (fb) => fb.getPurchaseHistory(chatId));
  }

  async getAllHabits(chatId = 'family_chat') {
    return this._withFallback(async () => {
      const { habitsColl } = await this._getCollections(chatId);
      const snapshot = await habitsColl.get();
      const habits = [];
      if (snapshot && snapshot.forEach) {
        snapshot.forEach(doc => {
          habits.push(doc.data());
        });
      }
      return habits;
    }, (fb) => fb.getAllHabits(chatId));
  }

  async clearAllData(chatId = 'family_chat') {
    return this._withFallback(async () => {
      const { shoppingListColl, habitsColl, historyColl } = await this._getCollections(chatId);
      
      const deleteColl = async (collRef) => {
        const snapshot = await collRef.get();
        if (!snapshot || snapshot.empty || !snapshot.docs || snapshot.docs.length === 0) return;
        const batch = this.db.batch();
        snapshot.docs.forEach(doc => batch.delete(doc.ref || doc));
        await batch.commit();
      };

      await deleteColl(shoppingListColl);
      await deleteColl(habitsColl);
      await deleteColl(historyColl);
    }, (fb) => fb.clearAllData(chatId), { isWrite: true });
  }

  async getChatSession(chatId) {
    if (!chatId) return null;
    return this._withFallback(async () => {
      await this._getDb();
      try {
        const doc = await this.db.collection('chats').doc(chatId).get();
        if (!doc.exists) return null;
        return doc.data();
      } catch (err) {
        if (isRetryableQuotaOrNetworkError(err)) throw err;
        console.error(`[FirestoreAdapter] Error getting chat session for ${chatId}:`, err);
        return null;
      }
    }, (fb) => fb.getChatSession(chatId));
  }

  async saveChatSession(chatId, sessionData = {}) {
    if (!chatId) return null;
    return this._withFallback(async () => {
      await this._getDb();
      const nowIso = new Date().toISOString();
      const data = {
        ...sessionData,
        updatedAt: sessionData.updatedAt || nowIso
      };
      try {
        await this.db.collection('chats').doc(chatId).set(data, { merge: true });
        return data;
      } catch (err) {
        if (isRetryableQuotaOrNetworkError(err)) throw err;
        console.error(`[FirestoreAdapter] Error saving chat session for ${chatId}:`, err);
        return null;
      }
    }, (fb) => fb.saveChatSession(chatId, sessionData), { isWrite: true });
  }

  async getActiveChatSessions() {
    return this._withFallback(async () => {
      await this._getDb();
      const activeSessions = new Set();
      const PRIMARY_GROUP = process.env.PRIMARY_GROUP_ID || '120363410246350492@g.us';

      try {
        if (typeof this.db.collection('chats').listDocuments === 'function') {
          const docRefs = await this.db.collection('chats').listDocuments();
          for (const ref of docRefs) {
            try {
              const docSnap = await ref.get();
              const data = docSnap.exists ? docSnap.data() : null;
              if (data && data.active === true) {
                activeSessions.add(ref.id);
              }
            } catch (e) {
              if (isRetryableQuotaOrNetworkError(e)) throw e;
              console.error(`[FirestoreAdapter] Error inspecting chat doc ${ref.id}:`, e.message);
            }
          }
        } else {
          const snapshot = await this.db.collection('chats').get();
          if (snapshot && snapshot.forEach) {
            snapshot.forEach(doc => {
              const data = doc.data();
              if (data && data.active === true) {
                activeSessions.add(doc.id);
              }
            });
          }
        }
      } catch (err) {
        if (isRetryableQuotaOrNetworkError(err)) throw err;
        console.error('[FirestoreAdapter] Error fetching active chat sessions:', err);
      }

      // Ensure primary group list is included unless explicitly deactivated
      try {
        const primaryDoc = await this.db.collection('chats').doc(PRIMARY_GROUP).get();
        if (!primaryDoc.exists) {
          activeSessions.add(PRIMARY_GROUP);
        } else if (primaryDoc.data()?.active === true) {
          activeSessions.add(PRIMARY_GROUP);
        }
      } catch (e) {
        if (isRetryableQuotaOrNetworkError(e)) throw e;
        activeSessions.add(PRIMARY_GROUP);
      }

      return Array.from(activeSessions);
    }, (fb) => fb.getActiveChatSessions());
  }
}
