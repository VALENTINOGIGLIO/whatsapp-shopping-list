import 'dotenv/config';
import {
  makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { ShoppingListService } from '../domain/ShoppingListService.js';
import { FirestoreAdapter } from '../db/FirestoreAdapter.js';
import { MessageParser } from '../domain/MessageParser.js';
import { CommandType } from '../domain/CommandType.js';
import { useFirestoreAuthState } from './FirestoreAuthState.js';
import { AuthSnapshotStore } from './AuthSnapshotStore.js';
import qrcode from 'qrcode';
import { createWebServer } from '../web/server.js';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { verifyBaileysPatched } from '../../scripts/patch-baileys.mjs';

export function extractMessageText(msg) {
  if (!msg) return null;
  if (typeof msg.body === 'string' && msg.body.trim()) return msg.body;
  if (typeof msg.text === 'string' && msg.text.trim()) return msg.text;
  if (typeof msg.conversation === 'string' && msg.conversation.trim()) return msg.conversation;

  let m = msg.message;
  if (!m) return null;

  while (m) {
    if (m.ephemeralMessage?.message) {
      m = m.ephemeralMessage.message;
    } else if (m.viewOnceMessage?.message) {
      m = m.viewOnceMessage.message;
    } else if (m.viewOnceMessageV2?.message) {
      m = m.viewOnceMessageV2.message;
    } else if (m.viewOnceMessageV2Extension?.message) {
      m = m.viewOnceMessageV2Extension.message;
    } else if (m.documentWithCaptionMessage?.message) {
      m = m.documentWithCaptionMessage.message;
    } else if (m.protocolMessage?.editedMessage) {
      m = m.protocolMessage.editedMessage;
    } else if (m.editedMessage?.message) {
      m = m.editedMessage.message;
    } else if (m.message && typeof m.message === 'object') {
      m = m.message;
    } else {
      break;
    }
  }

  if (!m) return null;
  if (typeof m.conversation === 'string') return m.conversation;
  if (typeof m.extendedTextMessage?.text === 'string') return m.extendedTextMessage.text;
  if (typeof m.imageMessage?.caption === 'string') return m.imageMessage.caption;
  if (typeof m.videoMessage?.caption === 'string') return m.videoMessage.caption;
  if (typeof m.documentMessage?.caption === 'string') return m.documentMessage.caption;
  if (typeof m.buttonsResponseMessage?.selectedDisplayText === 'string') return m.buttonsResponseMessage.selectedDisplayText;
  if (typeof m.buttonsResponseMessage?.selectedButtonId === 'string') return m.buttonsResponseMessage.selectedButtonId;
  if (typeof m.templateButtonReplyMessage?.selectedDisplayText === 'string') return m.templateButtonReplyMessage.selectedDisplayText;
  if (typeof m.templateButtonReplyMessage?.selectedId === 'string') return m.templateButtonReplyMessage.selectedId;
  if (typeof m.listResponseMessage?.title === 'string') return m.listResponseMessage.title;
  if (typeof m.listResponseMessage?.singleSelectReply?.selectedRowId === 'string') return m.listResponseMessage.singleSelectReply.selectedRowId;
  if (typeof m.listResponseMessage?.singleSelectReply?.title === 'string') return m.listResponseMessage.singleSelectReply.title;
  if (typeof m.interactiveResponseMessage?.body?.text === 'string') return m.interactiveResponseMessage.body.text;
  if (typeof m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson === 'string') {
    try {
      const params = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
      if (params?.id) return params.id;
      if (params?.text) return params.text;
      if (params?.title) return params.title;
      if (params?.name) return params.name;
    } catch (_) {}
  }
  if (typeof m.interactiveMessage?.body?.text === 'string') return m.interactiveMessage.body.text;

  return null;
}

export class WhatsAppClientWrapper {
  constructor(options = {}) {
    this.status = 'INITIALIZING';
    this.qrCode = null;
    this.qrCodeDataURL = null;
    this.chatId = options.chatId || null;
    this.lastTargetChatId = options.defaultRecipient || 'family_chat';
    this.allowSelfMessages = options.allowSelfMessages !== undefined
      ? Boolean(options.allowSelfMessages)
      : (options.client ? false : true);
    this.defaultActive = options.defaultActive !== undefined
      ? Boolean(options.defaultActive)
      : (options.client ? true : false);
    this.showTerminalQr = options.showTerminalQr !== false;
    this.localAuthDir = options.localAuthDir || 'auth_info_baileys';
    this._makeWASocket = options.makeWASocket || makeWASocket;
    this._useMultiFileAuthState = options.useMultiFileAuthState || useMultiFileAuthState;
    this._fetchLatestWaWebVersion = options.fetchLatestWaWebVersion || fetchLatestWaWebVersion;
    this._fetchLatestBaileysVersion = options.fetchLatestBaileysVersion || fetchLatestBaileysVersion;
    this._reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 3000;
    this._reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30000;
    this.shoppingListService = options.service || options.shoppingListService || new ShoppingListService(new FirestoreAdapter());
    this.sock = null;
    this.client = options.client || null;
    this.lastDisconnectCode = null;
    this.lastError = null;
    const PRIMARY_GROUP = process.env.PRIMARY_GROUP_ID || '120363410246350492@g.us';
    this.activeSessions = new Set(options.activeSessions !== undefined ? options.activeSessions : [PRIMARY_GROUP]);
    this._reconnectTimer = null;
    this._qrTimer = null;
    this._isShuttingDown = false;
    this._reconnectAttempts = 0;
    this._initializingPromise = null;
    this._authDb = null;
    this._sessionsLoaded = false;
    this._managedSocket = false;
    this._saveCredsQueue = Promise.resolve();
    this._qrWaiters = [];
    this._pairingPromise = null;
    this.recentEvents = [];
    this.authStorage = null;
    this.waVersion = null;
    this.lastPairing = null;
    this._qrCount = 0;
    this.baileysPatched = verifyBaileysPatched().patched;
    this._snapshotCollection = options.snapshotCollection || 'whatsapp_auth_snapshot';
    this._snapshotStore = options.snapshotStore || new AuthSnapshotStore({
      db: options.snapshotDb || null,
      collectionName: this._snapshotCollection,
      localAuthDir: this.localAuthDir
    });
    this._snapshotDebounceMs = options.snapshotDebounceMs ?? 60000;
    this._snapshotReadyDelayMs = options.snapshotReadyDelayMs ?? 5000;
    this._snapshotTimer = null;
    this._snapshotPeriodicTimer = null;

    if (this.client) {
      this.client.on('qr', (qr) => {
        this.status = 'QR_READY';
        this.qrCode = qr;
        this.qrCodeDataURL = qr;
      });

      this.client.on('authenticated', () => {
        this.status = 'AUTHENTICATED';
        this.qrCode = null;
        this.qrCodeDataURL = null;
      });

      this.client.on('ready', () => {
        this.status = 'READY';
        this.qrCode = null;
        this.qrCodeDataURL = null;
      });

      this.client.on('auth_failure', () => {
        this.status = 'AUTH_FAILURE';
      });

      this.client.on('disconnected', () => {
        this.status = 'DISCONNECTED';
      });

      this.client.on('message', async (msg) => {
        await this.handleIncomingMessage(msg);
      });
    }
  }

  async _ensureSnapshotDb() {
    if (this._snapshotStore.db) return this._snapshotStore.db;
    const allowFirestore = process.env.USE_FIRESTORE === 'true' || Boolean(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!allowFirestore) return null;
    if (this.shoppingListService?.db && typeof this.shoppingListService.db._getDb === 'function') {
      try {
        const db = await this.shoppingListService.db._getDb();
        if (db && typeof db.collection === 'function') {
          this._snapshotStore.setDb(db);
          return db;
        }
      } catch (err) {
        console.warn('⚠️ [AuthSnapshot] Could not get Firestore db:', err.message);
      }
    }
    return null;
  }

  _clearSnapshotTimers() {
    if (this._snapshotTimer) {
      clearTimeout(this._snapshotTimer);
      this._snapshotTimer = null;
    }
    if (this._snapshotPeriodicTimer) {
      clearInterval(this._snapshotPeriodicTimer);
      this._snapshotPeriodicTimer = null;
    }
  }

  _scheduleSnapshotSave(delayMs = this._snapshotDebounceMs) {
    if (this._isShuttingDown) return;
    if (this._snapshotTimer) clearTimeout(this._snapshotTimer);
    this._snapshotTimer = setTimeout(() => {
      this._snapshotTimer = null;
      this.flushAuthSnapshot().catch(() => {});
    }, delayMs);
    this._snapshotTimer.unref?.();
  }

  async flushAuthSnapshot({ force = false } = {}) {
    await this._saveCredsQueue.catch(() => {});
    await this._ensureSnapshotDb();
    const res = await this._snapshotStore.saveSnapshot({ force });
    if (res.saved) {
      console.log(`💾 [AuthSnapshot] Saved ${res.fileCount} files (${res.gzipBytes} B gzip) to Firestore`);
      this._logEvent(`Snapshot saved (${res.fileCount} files, ${res.gzipBytes}B)`);
    }
    return res;
  }

  async shutdown(signal = 'SIGTERM') {
    console.log(`🛑 [WhatsApp] Received ${signal}, shutting down gracefully...`);
    this._isShuttingDown = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._qrTimer) {
      clearTimeout(this._qrTimer);
      this._qrTimer = null;
    }
    this._clearSnapshotTimers();
    if (this.status === 'READY' || this._snapshotStore.hasLocalPairedCreds()) {
      await this.flushAuthSnapshot().catch(() => {});
    }
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch (err) {
        // Socket closed cleanly without session deletion
      }
    }
    process.exit(0);
  }

  async loadActiveSessions() {
    const PRIMARY_GROUP = process.env.PRIMARY_GROUP_ID || '120363410246350492@g.us';
    if (this._sessionsLoaded) {
      this.activeSessions.add(PRIMARY_GROUP);
      return;
    }
    this._sessionsLoaded = true;
    try {
      if (this.shoppingListService && typeof this.shoppingListService.getActiveChatSessions === 'function') {
        const loaded = await Promise.race([
          this.shoppingListService.getActiveChatSessions(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('loadActiveSessions timeout')), 3000))
        ]);
        if (Array.isArray(loaded)) {
          this.activeSessions = new Set(loaded);
          this.activeSessions.add(PRIMARY_GROUP);
          console.log(`📋 [Sessions] Loaded ${this.activeSessions.size} active chat session(s):`, Array.from(this.activeSessions));
          return;
        }
      }
    } catch (err) {
      console.warn('⚠️ [Sessions] Using default active sessions:', err.message);
    }
    this.activeSessions.add(PRIMARY_GROUP);
  }

  getStatus() {
    if (this.status === 'READY') {
      if (this.sock?.ws) {
        const isSocketOpen = Boolean(this.sock.ws.isOpen || this.sock.ws.socket?.readyState === 1);
        if (!isSocketOpen) {
          return 'DISCONNECTED';
        }
      }
    }
    return this.status || (this.sock ? 'READY' : 'INITIALIZING');
  }

  getQrCode() {
    return this.qrCodeDataURL || this.qrCode || null;
  }

  getLastError() {
    return {
      code: this.lastDisconnectCode,
      message: this.lastError
    };
  }

  getDiagnostics() {
    return {
      authStorage: this.authStorage,
      waVersion: this.waVersion,
      baileysPatched: this.baileysPatched,
      qrCount: this._qrCount,
      lastPairing: this.lastPairing,
      snapshot: this._snapshotStore.getStats(),
      recentEvents: [...this.recentEvents]
    };
  }

  _logEvent(msg) {
    const entry = `${new Date().toISOString()} ${msg}`;
    this.recentEvents.push(entry);
    if (this.recentEvents.length > 15) {
      this.recentEvents.shift();
    }
  }

  _resolveQrWaiters() {
    while (this._qrWaiters.length > 0) {
      const resolve = this._qrWaiters.shift();
      try {
        resolve(true);
      } catch (_) {}
    }
  }

  _waitForQrReady(timeoutMs = 15000) {
    if (this.status === 'QR_READY' && this.sock) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._qrWaiters = this._qrWaiters.filter((fn) => fn !== onReady);
        resolve(false);
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this._qrWaiters.push(onReady);
    });
  }

  async requestPairingCode(phoneNumber) {
    if (this.getStatus() === 'READY') {
      throw new Error('Client already connected');
    }
    const cleanPhone = String(phoneNumber || '').replace(/\D/g, '').replace(/^00/, '');
    if (cleanPhone.length < 8) {
      throw new Error('Numero di telefono non valido');
    }
    if (cleanPhone.startsWith('0')) {
      throw new Error('Inserisci il prefisso internazionale (es. 39... senza + e senza 0 iniziale)');
    }

    if (!this._managedSocket && this.sock) {
      const code = await this.sock.requestPairingCode(cleanPhone);
      return code;
    }

    if (this._pairingPromise) {
      throw new Error('Richiesta codice già in corso, attendi qualche secondo');
    }

    const phoneLast4 = cleanPhone.slice(-4);
    this.lastPairing = {
      timestamp: new Date().toISOString(),
      phoneLast4,
      status: 'requested',
      error: null
    };

    this._pairingPromise = (async () => {
      try {
        if (this._reconnectTimer) {
          clearTimeout(this._reconnectTimer);
          this._reconnectTimer = null;
        }
        this._logEvent(`Pairing requested (***${phoneLast4}): resetting auth and opening fresh socket`);
        await this.clearAuthState({ clearRemoteSnapshot: true });
        await this.initialize({ forceFresh: true });

        const ready = await this._waitForQrReady(15000);
        if (!ready || !this.sock) {
          throw new Error('Socket not ready for pairing (timeout)');
        }

        const code = await this.sock.requestPairingCode(cleanPhone);
        this.lastPairing = {
          ...this.lastPairing,
          status: 'issued',
          issuedAt: new Date().toISOString(),
          error: null
        };
        this._logEvent('Pairing code issued (server accepted)');
        return code;
      } catch (err) {
        this.lastPairing = {
          ...this.lastPairing,
          status: 'error',
          failedAt: new Date().toISOString(),
          error: err.message
        };
        this._logEvent(`Pairing error: ${err.message}`);
        throw err;
      } finally {
        this._pairingPromise = null;
      }
    })();

    return this._pairingPromise;
  }

  isReady() {
    return this.getStatus() === 'READY';
  }

  getClient() {
    return this.client || this.sock || null;
  }

  getLastTargetChatId() {
    return this.lastTargetChatId || 'family_chat';
  }

  async sendMessage(to, content) {
    this.lastTargetChatId = to || this.lastTargetChatId || 'family_chat';
    const targetChat = this.lastTargetChatId;

    if (this.client && typeof this.client.sendMessage === 'function') {
      return await this.client.sendMessage(targetChat, content);
    }
    if (this.sock && typeof this.sock.sendMessage === 'function') {
      const payload = typeof content === 'string' ? { text: content } : content;
      return await this.sock.sendMessage(targetChat, payload);
    }
    return null;
  }

  async _sendReply(msg, from, response) {
    if (!response) return;
    let target = from || msg?.from || msg?.key?.remoteJid || this.lastTargetChatId || 'family_chat';
    if (this.sock && this.sock.user && target.includes(this.sock.user.id.split(':')[0])) {
      target = this.sock.user.id;
    }
    try {
      if (typeof msg?.reply === 'function') {
        await msg.reply(response);
      } else if (this.client && typeof this.client.sendMessage === 'function') {
        await this.client.sendMessage(target, response);
      } else if (this.sock && typeof this.sock.sendMessage === 'function') {
        await this.sock.sendMessage(target, { text: response });
      }
    } catch (replyErr) {
      console.error('Error sending reply:', replyErr);
    }
  }

  async handleIncomingMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;

    const fromMe = Boolean(msg.fromMe || msg.key?.fromMe);
    const text = extractMessageText(msg);
    if (!text || typeof text !== 'string' || text.trim() === '') return null;

    const from = msg.from || msg.key?.remoteJid || 'family_chat';
    if (from === 'status@broadcast' || from.endsWith('@broadcast')) {
      return null;
    }

    const senderName = msg._data?.notifyName || msg.pushName || msg.key?.participant || msg.participant || msg.sender || (fromMe ? 'Me' : from);

    this.lastTargetChatId = from;
    const targetChat = this.chatId || from;

    if (fromMe && !this.allowSelfMessages) {
      return null;
    }

    const trimmed = text.trim();
    const lower = trimmed.toLowerCase();

    // Prevent self-message loops from bot responses
    const isBotGenerated = /^[✅❌🟢🔴🤖🛒🏪📊🗑️⚠️]/u.test(trimmed) ||
      trimmed.startsWith('Spesa completata') ||
      trimmed.startsWith('Aggiunto alla lista') ||
      trimmed.startsWith('*Shopping List') ||
      trimmed.startsWith('*Lista per Supermercati*') ||
      trimmed.startsWith('Shopping list is empty');

    if (fromMe && isBotGenerated) {
      return null;
    }

    const normalizedCmd = lower.replace(/\s+/g, ' ');
    const isAvvia = [
      '/avvia', '!/avvia', '!avvia', '!!/avvia', '!!avvia', '! /avvia', '! avvia',
      '/start', '!start', '!/start', '!!start', '!!/start', '! /start', '! start'
    ].includes(normalizedCmd);

    const isFerma = [
      '/ferma', '!/ferma', '!ferma', '!!/ferma', '!!ferma', '! /ferma', '! ferma',
      '/stop', '!stop', '!/stop', '!!stop', '!!/stop', '! /stop', '! stop'
    ].includes(normalizedCmd);

    if (isAvvia) {
      this.activeSessions.add(from);
      try {
        if (this.shoppingListService && typeof this.shoppingListService.setChatSession === 'function') {
          await this.shoppingListService.setChatSession(from, true);
        }
      } catch (err) {
        console.error('Error saving active session to DB:', err);
      }
      const r = '🟢 Modalità Spesa ATTIVATA in questa chat.\nOra tutto quello che scrivi verrà aggiunto direttamente alla lista! (Scrivi /ferma per disabilitare)';
      await this._sendReply(msg, from, r);
      return r;
    } else if (isFerma) {
      this.activeSessions.delete(from);
      try {
        if (this.shoppingListService && typeof this.shoppingListService.setChatSession === 'function') {
          await this.shoppingListService.setChatSession(from, false);
        }
      } catch (err) {
        console.error('Error saving deactivated session to DB:', err);
      }
      const r = '🔴 Modalità Spesa DISATTIVATA in questa chat.\nI messaggi normali verranno di nuovo ignorati.';
      await this._sendReply(msg, from, r);
      return r;
    }

    const isSessionActive = this.activeSessions.has(from) || Boolean(this.defaultActive);

    // If session is NOT active, completely ignore ALL messages (no replies, no reactions)
    if (!isSessionActive) {
      return null;
    }

    let commandText = text;
    let hasPrefix = false;

    if (lower.startsWith('!!')) {
      hasPrefix = true;
      commandText = text.substring(2).trim();
    } else if (lower.startsWith('!')) {
      hasPrefix = true;
      commandText = text.substring(1).trim();
    }

    let response = '';

    try {
      const parsed = MessageParser.parse(commandText);

      if (parsed.command === 'legacy_toggle') {
        response = '🟢 Modalità Spesa già attiva in questa chat.\nScrivi il nome di un articolo per aggiungerlo alla lista, oppure scrivi /ferma per disabilitare.';
      } else if (parsed.command === 'help') {
        response = '🤖 *WhatsApp Shopping List Bot*\n' +
          '- *Aggiungere un articolo*: scrivi il nome del prodotto (es. "latte", "pane eurospin")\n' +
          '- *Visualizzare lista*: scrivi "lista" o "list"\n' +
          '- *Cancellare articoli*: scrivi "cancella [nome o numero]" (es. "cancella latte", "cancella 1" o "cancella 1,2,3")\n' +
          '- *Resettare lista*: scrivi "reset" o "reset [supermercato]"\n' +
          '- *Abitudini*: scrivi "abitudini" o "abitudini [prodotto]"\n' +
          '- *Aiuto*: scrivi "aiuto" o "help"';
      } else if (parsed.command === 'list') {
        if (text.toLowerCase().includes('supermercat')) {
          const items = await this.shoppingListService.getList(targetChat);
          response = this.shoppingListService.formatListGroupedByStore(items);
        } else {
          const items = await this.shoppingListService.getList(targetChat);
          response = this.shoppingListService.formatListForDisplay(items);
        }
      } else if (parsed.command === 'habits') {
        const item = parsed.item || (parsed.payload && parsed.payload.itemName);
        const habits = await this.shoppingListService.getHabits(targetChat, item || null);
        if (item) {
          if (habits && habits.length > 0) {
            const h = habits[0];
            response = `📊 *Abitudini di Spesa* per ${h.itemName}:\n- Supermercato preferito: ${h.favoriteStore || 'nessuno'}`;
          } else {
            response = `📊 *Abitudini di Spesa*: nessuna preferenza registrata per "${item}".`;
          }
        } else {
          response = `📊 *Abitudini di Spesa* (${habits.length} articoli registrati).`;
        }
      } else if (parsed.command === 'reset') {
        const store = parsed.store || (parsed.payload && parsed.payload.storeName) || null;
        const result = await this.shoppingListService.resetList(targetChat, store, senderName);
        const storeText = store ? ` presso ${store.toUpperCase()}` : '';
        response = `Spesa completata${storeText}! La lista è stata svuotata (${result.itemsCleared} articoli).`;
      } else if (parsed.command === 'remove' || parsed.type === CommandType.REMOVE_ITEM) {
        const query = parsed.query || parsed.item || (parsed.payload && (parsed.payload.query || parsed.payload.itemName)) || null;
        if (!query) {
          response = '⚠️ Specifica cosa cancellare (es. "cancella latte", "cancella 1" o "cancella 1,2,3")';
        } else {
          const result = await this.shoppingListService.removeItem(targetChat, query);
          if (result && result.success) {
            const removedList = result.removedItems || (result.removedItem ? [result.removedItem] : []);
            if (removedList.length === 1) {
              response = `🗑️ Rimosso dalla lista: *${removedList[0].name}*`;
            } else {
              const itemLines = removedList.map(i => `• ${i.name}`).join('\n');
              response = `🗑️ Rimossi dalla lista:\n${itemLines}`;
            }
            if (result.invalidIndices && result.invalidIndices.length > 0) {
              response += `\n⚠️ Indici non validi ignorati: ${result.invalidIndices.join(', ')}`;
            }
          } else {
            if (result && result.reason === 'INVALID_INDEX') {
              response = '⚠️ Indice non valido nella lista della spesa';
            } else {
              response = '⚠️ Articolo non trovato nella lista della spesa';
            }
          }
        }
      } else {
        // Add item
        const itemName = parsed.item || commandText.trim();
        const storeName = parsed.store || null;

        const result = await this.shoppingListService.addItem(targetChat, itemName, storeName, senderName);
        const storeInfo = (result && result.item && result.item.store) ? ` (${result.item.store})` : '';
        const confirmationMsg = `✅ Aggiunto alla lista: ${(result && result.item && result.item.name) || itemName}${storeInfo}`;

        let reacted = false;
        if (typeof msg.react === 'function') {
          await msg.react('✅');
          reacted = true;
        } else if (this.sock && msg.key) {
          await this.sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
          reacted = true;
        }

        if (!reacted) {
          response = confirmationMsg;
        } else {
          response = null;
        }

        if (response) {
          await this._sendReply(msg, from, response);
        }

        return confirmationMsg;
      }
    } catch (err) {
      console.error('Error processing message in handleIncomingMessage:', err);
      response = `❌ Si è verificato un errore: ${err.message || err}`;
    }

    if (response) {
      await this._sendReply(msg, from, response);
    }

    return response;
  }

  async _resolveWaVersion() {
    try {
      const waWeb = await this._fetchLatestWaWebVersion({ signal: AbortSignal.timeout(5000) });
      if (waWeb?.isLatest && Array.isArray(waWeb.version)) {
        return waWeb.version;
      }
    } catch (_) {
      // Fallback below
    }
    try {
      const baileysVer = await this._fetchLatestBaileysVersion({ signal: AbortSignal.timeout(5000) });
      if (baileysVer?.isLatest && Array.isArray(baileysVer.version)) {
        return baileysVer.version;
      }
    } catch (_) {
      // Fallback to Baileys default
    }
    return undefined;
  }

  async clearAuthState({ clearRemoteSnapshot = false } = {}) {
    this.qrCode = null;
    this.qrCodeDataURL = null;
    this._clearSnapshotTimers();

    if (process.env.USE_FIRESTORE_AUTH === 'true') {
      let db = this._authDb;
      if (!db && this.shoppingListService?.db && typeof this.shoppingListService.db._getDb === 'function') {
        try {
          db = await this.shoppingListService.db._getDb();
        } catch (e) {
          console.warn('⚠️ [Auth] Could not access Firestore to clear auth:', e.message);
        }
      }

      if (db && typeof db.collection === 'function') {
        try {
          const collRef = db.collection('whatsapp_auth');
          const snapshot = typeof collRef.select === 'function'
            ? await collRef.select().get()
            : await collRef.get();
          if (snapshot && !snapshot.empty && Array.isArray(snapshot.docs)) {
            const batchSize = 500;
            const docs = snapshot.docs;
            for (let i = 0; i < docs.length; i += batchSize) {
              const batch = db.batch();
              docs.slice(i, i + batchSize).forEach((doc) => batch.delete(doc.ref || doc));
              await batch.commit();
            }
            console.log(`🔄 [Auth] Cancellate ${docs.length} credenziali auth da Firestore (whatsapp_auth)`);
            this._logEvent(`Cleared ${docs.length} Firestore auth docs`);
          }
        } catch (e) {
          console.error('🔄 [Auth] Errore cancellando auth da Firestore:', e.message);
        }
      }
    }

    if (this.localAuthDir && fs.existsSync(this.localAuthDir)) {
      try {
        fs.rmSync(this.localAuthDir, { recursive: true, force: true });
        this._logEvent(`Cleared local ${this.localAuthDir}`);
      } catch (e) {
        console.warn('⚠️ [Auth] Could not remove local auth dir:', e.message);
      }
    }

    if (clearRemoteSnapshot) {
      await this._ensureSnapshotDb();
      const res = await this._snapshotStore.clearSnapshot();
      if (res.cleared) {
        this._logEvent('Cleared remote auth snapshot');
      }
    }
  }

  async initialize(options = {}) {
    if (options?.forceFresh) {
      if (this._initializingPromise) {
        await this._initializingPromise.catch(() => {});
      }
    } else if (this._initializingPromise) {
      return this._initializingPromise;
    }
    this._initializingPromise = this._doInitialize().finally(() => {
      this._initializingPromise = null;
    });
    return this._initializingPromise;
  }

  async _doInitialize() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this.status = 'INITIALIZING';
    this._logEvent('Initializing WhatsApp socket');
    if (!this._signalsRegistered && typeof process !== 'undefined') {
      this._signalsRegistered = true;
      process.on('SIGTERM', () => this.shutdown('SIGTERM'));
      process.on('SIGINT', () => this.shutdown('SIGINT'));
    }
    await this.loadActiveSessions();

    let state, saveCreds;

    if (process.env.USE_FIRESTORE_AUTH === 'true') {
      let db = null;
      if (this.shoppingListService.db && typeof this.shoppingListService.db._getDb === 'function') {
        db = await this.shoppingListService.db._getDb();
      }
      if (db && typeof db.collection === 'function') {
        this._authDb = db;
        this.authStorage = 'firestore';
        console.log('📦 [Auth] Using Firestore to save WhatsApp session');
        const auth = await useFirestoreAuthState(db, 'whatsapp_auth');
        state = auth.state;
        saveCreds = auth.saveCreds;
      }
    }

    if (!state) {
      await this._ensureSnapshotDb();
      const restored = await this._snapshotStore.restoreIfMissing();
      if (restored.restored) {
        console.log(`📦 [AuthSnapshot] Restored ${restored.fileCount} auth files from Firestore (${restored.gzipBytes} B)`);
        this._logEvent(`Snapshot restored (${restored.fileCount} files)`);
      }
      this.authStorage = this._snapshotStore.db ? 'local+snapshot' : 'local';
      console.log(`📁 [Auth] Using ${this.authStorage} to save WhatsApp session`);
      const auth = await this._useMultiFileAuthState(this.localAuthDir);
      state = auth.state;
      saveCreds = auth.saveCreds;
    }

    const version = await this._resolveWaVersion();
    this.waVersion = version ? version.join('.') : 'default';
    if (version) {
      console.log(`🌐 [WhatsApp] Using WA Web version: ${this.waVersion}`);
    }
    this._logEvent(`Auth=${this.authStorage}, WA=${this.waVersion}`);

    const logger = pino({ level: 'warn' });

    // Clean up existing socket before creating a new one
    if (this.sock) {
      try {
        this.sock.ev?.removeAllListeners?.('connection.update');
        this.sock.ev?.removeAllListeners?.('messages.upsert');
        this.sock.end?.();
        this.sock.ws?.close?.();
      } catch (_) {}
      this.sock = null;
    }

    const authConfig = state && typeof state.keys?.get === 'function'
      ? { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) }
      : state;

    const sock = this._makeWASocket({
      auth: authConfig,
      browser: Browsers.macOS('Chrome'),
      printQRInTerminal: this.showTerminalQr,
      logger,
      syncFullHistory: false,
      ...(version ? { version } : {})
    });
    this._managedSocket = true;
    this.sock = sock;

    const safeSaveCreds = () => {
      this._saveCredsQueue = this._saveCredsQueue
        .then(async () => {
          await saveCreds();
          if (this.status === 'READY' || sock.authState?.creds?.account || sock.authState?.creds?.registered) {
            this._scheduleSnapshotSave(this._snapshotDebounceMs);
          }
        })
        .catch((err) => {
          console.error('⚠️ [Auth] saveCreds error:', err.message);
        });
      return this._saveCredsQueue;
    };

    sock.ev.on('creds.update', safeSaveCreds);

    sock.ev.on('connection.update', async (update) => {
      if (sock !== this.sock) return;
      const { connection, lastDisconnect, qr } = update;
      
      if (qr) {
        const wasQrReady = this.status === 'QR_READY';
        this.status = 'QR_READY';
        this.lastDisconnectCode = null;
        this.lastError = null;
        this._reconnectAttempts = 0;
        this._qrCount += 1;
        this.qrCode = qr;
        this.qrCodeDataURL = await qrcode.toDataURL(qr);
        if (!wasQrReady) {
          this._logEvent('QR_READY');
        }
        this._resolveQrWaiters();
      }

      if (update.isNewLogin) {
        this._logEvent('PAIR_SUCCESS (isNewLogin)');
      }

      if (connection === 'close') {
        this.status = 'DISCONNECTED';
        const statusCode = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode ?? null;
        const errMsg = lastDisconnect?.error?.message || String(lastDisconnect?.error || 'Connection closed');
        const errDetail = lastDisconnect?.error?.data?.attrs?.type || lastDisconnect?.error?.data?.tag || null;
        this.lastDisconnectCode = statusCode;
        this.lastError = errDetail ? `${errMsg} [${errDetail}]` : errMsg;
        this._logEvent(`DISCONNECTED code=${statusCode} reason=${this.lastError}`);

        await this._saveCredsQueue.catch(() => {});

        if (this.sock === sock) {
          try {
            sock.ev?.off?.('creds.update', safeSaveCreds);
            sock.ev?.removeAllListeners?.('connection.update');
            sock.ev?.removeAllListeners?.('messages.upsert');
            sock.ws?.close?.();
          } catch (_) {}
          this.sock = null;
        }

        if (this._isShuttingDown) {
          console.log('🛑 [WhatsApp] Shutting down, skipping reconnect.');
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          console.log('⚠️ [WhatsApp] Connessione rilevata da un\'altra istanza attiva (440 connectionReplaced).');
          if (process.env.EXIT_ON_CONFLICT === 'true') {
            console.log('🚪 [WhatsApp] EXIT_ON_CONFLICT=true: chiusura immediata per cedere il passo.');
            process.exit(0);
          } else {
            console.log('⏳ [WhatsApp] Attendo 30 secondi prima di eventuale retry dopo connectionReplaced...');
            if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
            this._reconnectTimer = setTimeout(() => {
              this.initialize().catch(err => {
                console.error('❌ [WhatsApp] Reconnect error:', err);
              });
            }, 30000);
            return;
          }
        }

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isRestartRequired = statusCode === DisconnectReason.restartRequired;
        const hasPairedCreds = Boolean(sock.authState?.creds?.account || sock.authState?.creds?.registered);
        const hasIncompletePairing = !hasPairedCreds;
        console.log(`❌ [WhatsApp] Connection closed (code: ${statusCode}, reason: ${errMsg}, loggedOut: ${isLoggedOut}, restartRequired: ${isRestartRequired}, incomplete: ${hasIncompletePairing})`);

        if (isLoggedOut || (hasIncompletePairing && !isRestartRequired)) {
          this._reconnectAttempts = 0;
          await this.clearAuthState({ clearRemoteSnapshot: isLoggedOut });
          if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
          this._reconnectTimer = setTimeout(() => {
            this.initialize().catch(err => {
              console.error('❌ [WhatsApp] Reconnect after logout error:', err);
            });
          }, Math.min(2000, this._reconnectBaseDelayMs));
        } else if (isRestartRequired && hasPairedCreds) {
          this._reconnectAttempts = 0;
          if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
          this._reconnectTimer = setTimeout(() => {
            this.initialize().catch(err => {
              console.error('❌ [WhatsApp] Reconnect after restartRequired error:', err);
            });
          }, Math.min(1000, this._reconnectBaseDelayMs));
        } else {
          const delay = Math.min(this._reconnectBaseDelayMs * (2 ** this._reconnectAttempts), this._reconnectMaxDelayMs);
          this._reconnectAttempts += 1;
          if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
          this._reconnectTimer = setTimeout(() => {
            this.initialize().catch(err => {
              console.error('❌ [WhatsApp] Reconnect error:', err);
            });
          }, delay);
        }
      } else if (connection === 'open') {
        this.status = 'READY';
        this.lastDisconnectCode = null;
        this.lastError = null;
        this._reconnectAttempts = 0;
        this.qrCode = null;
        this.qrCodeDataURL = null;
        this._logEvent('READY');
        console.log('✅ [WhatsApp] Connected successfully!');
        this._scheduleSnapshotSave(this._snapshotReadyDelayMs);
        if (!this._snapshotPeriodicTimer) {
          this._snapshotPeriodicTimer = setInterval(() => {
            if (this.status === 'READY') {
              this.flushAuthSnapshot().catch(() => {});
            }
          }, 10 * 60 * 1000);
          this._snapshotPeriodicTimer.unref?.();
        }
      }
    });

    sock.ev.on('messages.upsert', async (m) => {
      if (sock !== this.sock) return;
      if (!m || !m.messages || !Array.isArray(m.messages)) return;
      for (const msg of m.messages) {
        if (!msg || (!msg.message && !msg.body && !msg.text && !msg.conversation)) continue;
        try {
          await this.handleIncomingMessage(msg);
        } catch (err) {
          console.error('Error handling incoming message from upsert:', err);
        }
      }
    });
  }
}

export const whatsappClient = new WhatsAppClientWrapper();

const isMainModule = (metaUrl) => {
  if (!metaUrl || !process.argv || !process.argv[1]) return false;
  try {
    const currentFilePath = fileURLToPath(metaUrl);
    const executedPath = fs.realpathSync(process.argv[1]);
    return currentFilePath === executedPath;
  } catch (_) {
    return false;
  }
};

if (isMainModule(import.meta.url)) {
  const port = process.env.PORT || 3000;
  const app = createWebServer({ whatsappClient });

  process.on('SIGTERM', () => whatsappClient.shutdown('SIGTERM'));
  process.on('SIGINT', () => whatsappClient.shutdown('SIGINT'));
  
  app.listen(port, '0.0.0.0', () => {
    console.log(`🌐 [Web Server] Started on port ${port}`);
    app.startKeepAlive(port);
    whatsappClient.initialize().catch(err => {
      console.error('❌ Failed to start WhatsApp Client:', err);
    });
  });
}

