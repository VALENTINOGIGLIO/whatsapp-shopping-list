import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { WhatsAppClientWrapper } from '../../../src/whatsapp/whatsappClient.js';
import { ShoppingListService } from '../../../src/domain/ShoppingListService.js';
import { MockDatabaseAdapter } from '../../../src/db/MockDatabaseAdapter.js';
import { MockBroadcaster } from '../../../src/broadcaster/MockBroadcaster.js';

class MockWhatsAppClient extends EventEmitter {
  constructor() {
    super();
    this.initialize = async () => {};
    this.destroy = async () => {};
    this.sendMessage = async (to, text) => ({ id: 'msg_id', to, text });
  }
}

describe('Unit Test: WhatsAppClientWrapper', () => {
  it('initializes with default status and event listeners', () => {
    const mockClient = new MockWhatsAppClient();
    const wrapper = new WhatsAppClientWrapper({ client: mockClient, showTerminalQr: false });

    assert.equal(wrapper.getStatus(), 'INITIALIZING');
    assert.equal(wrapper.getQrCode(), null);
    assert.equal(wrapper.isReady(), false);
  });

  it('captures qr event and updates status to QR_READY', () => {
    const mockClient = new MockWhatsAppClient();
    const wrapper = new WhatsAppClientWrapper({ client: mockClient, showTerminalQr: false });

    mockClient.emit('qr', 'mock_qr_string_12345');

    assert.equal(wrapper.getStatus(), 'QR_READY');
    assert.equal(wrapper.getQrCode(), 'mock_qr_string_12345');
  });

  it('captures authenticated and ready events', () => {
    const mockClient = new MockWhatsAppClient();
    const wrapper = new WhatsAppClientWrapper({ client: mockClient, showTerminalQr: false });

    mockClient.emit('qr', 'mock_qr_string_12345');
    mockClient.emit('authenticated');
    assert.equal(wrapper.getStatus(), 'AUTHENTICATED');
    assert.equal(wrapper.getQrCode(), null);

    mockClient.emit('ready');
    assert.equal(wrapper.getStatus(), 'READY');
    assert.equal(wrapper.isReady(), true);
  });

  it('captures auth_failure and disconnected events', () => {
    const mockClient = new MockWhatsAppClient();
    const wrapper = new WhatsAppClientWrapper({ client: mockClient, showTerminalQr: false });

    mockClient.emit('auth_failure', 'Invalid credentials');
    assert.equal(wrapper.getStatus(), 'AUTH_FAILURE');

    mockClient.emit('disconnected', 'LOGOUT');
    assert.equal(wrapper.getStatus(), 'DISCONNECTED');
  });

  it('routes ADD_ITEM command to ShoppingListService', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let repliedText = '';
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'pane @ eurospin',
      _data: { notifyName: 'Mario' },
      reply: async (text) => {
        repliedText = text;
      }
    };

    await wrapper.handleIncomingMessage(mockMsg);

    assert.ok(repliedText.includes('pane'));
    assert.ok(repliedText.includes('eurospin'));

    const items = await service.getList('123456789@c.us');
    assert.equal(items.length, 1);
    assert.equal(items[0].name, 'pane');
    assert.equal(items[0].store, 'eurospin');
  });

  it('routes RESET_LIST command to ShoppingListService', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    await service.addItem('123456789@c.us', 'latte', 'esselunga', 'Mario');

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let repliedText = '';
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'reset esselunga',
      _data: { notifyName: 'Mario' },
      reply: async (text) => {
        repliedText = text;
      }
    };

    await wrapper.handleIncomingMessage(mockMsg);

    assert.ok(repliedText.includes('Spesa completata'));
    assert.ok(repliedText.includes('ESSELUNGA'));

    const items = await service.getList('123456789@c.us');
    assert.equal(items.length, 0);
  });

  it('routes GET_LIST command to ShoppingListService', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    await service.addItem('123456789@c.us', 'mela', 'coop', 'Mario');

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let repliedText = '';
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'lista',
      reply: async (text) => {
        repliedText = text;
      }
    };

    await wrapper.handleIncomingMessage(mockMsg);

    assert.ok(repliedText.includes('Shopping List'));
    assert.ok(repliedText.includes('mela'));
  });

  it('routes GET_HABITS command to ShoppingListService', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    await service.addItem('123456789@c.us', 'pane', 'coop', 'Mario');

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let repliedText = '';
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'abitudini pane',
      reply: async (text) => {
        repliedText = text;
      }
    };

    await wrapper.handleIncomingMessage(mockMsg);

    assert.ok(repliedText.includes('Abitudini di Spesa'));
    assert.ok(repliedText.includes('pane'));
  });

  it('routes HELP command to user', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let repliedText = '';
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'aiuto',
      reply: async (text) => {
        repliedText = text;
      }
    };

    await wrapper.handleIncomingMessage(mockMsg);

    assert.ok(repliedText.includes('WhatsApp Shopping List Bot'));
    assert.ok(repliedText.includes('Aggiungere un articolo'));
    assert.ok(repliedText.includes('Cancellare articoli'));
  });

  it('routes REMOVE_ITEM command with single item to ShoppingListService', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    await service.addItem('123456789@c.us', 'latte', 'esselunga', 'Mario');

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let repliedText = '';
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'cancella latte',
      reply: async (text) => {
        repliedText = text;
      }
    };

    await wrapper.handleIncomingMessage(mockMsg);
    assert.ok(repliedText.includes('🗑️ Rimosso dalla lista: *latte*'));

    const items = await service.getList('123456789@c.us');
    assert.equal(items.length, 0);
  });

  it('routes REMOVE_ITEM command with numeric index (cancella 1)', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    await service.addItem('123456789@c.us', 'pane', 'coop', 'Mario');

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let repliedText = '';
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'cancella 1',
      reply: async (text) => {
        repliedText = text;
      }
    };

    await wrapper.handleIncomingMessage(mockMsg);
    assert.ok(repliedText.includes('🗑️ Rimosso dalla lista: *pane*'));

    const items = await service.getList('123456789@c.us');
    assert.equal(items.length, 0);
  });

  it('routes REMOVE_ITEM command with multiple indices (cancella 1,2)', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    await service.addItem('123456789@c.us', 'mele');
    await service.addItem('123456789@c.us', 'pere');
    await service.addItem('123456789@c.us', 'banane');

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let repliedText = '';
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'cancella 1,2',
      reply: async (text) => {
        repliedText = text;
      }
    };

    await wrapper.handleIncomingMessage(mockMsg);
    assert.ok(repliedText.includes('🗑️ Rimossi dalla lista:'));
    assert.ok(repliedText.includes('• mele'));
    assert.ok(repliedText.includes('• pere'));

    const items = await service.getList('123456789@c.us');
    assert.equal(items.length, 1);
    assert.equal(items[0].name, 'banane');
  });

  it('handles REMOVE_ITEM with missing arguments and unknown items', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let repliedText1 = '';
    await wrapper.handleIncomingMessage({
      from: '123456789@c.us',
      fromMe: false,
      body: 'cancella',
      reply: async (text) => { repliedText1 = text; }
    });
    assert.ok(repliedText1.includes('⚠️ Specifica cosa cancellare'));

    let repliedText2 = '';
    await wrapper.handleIncomingMessage({
      from: '123456789@c.us',
      fromMe: false,
      body: 'cancella inesistente',
      reply: async (text) => { repliedText2 = text; }
    });
    assert.ok(repliedText2.includes('⚠️ Articolo non trovato nella lista della spesa'));
  });

  it('filters out self-messages by default', async () => {
    const mockClient = new MockWhatsAppClient();
    const db = new MockDatabaseAdapter();
    const broadcaster = new MockBroadcaster();
    const service = new ShoppingListService(db, broadcaster);

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service,
      showTerminalQr: false
    });

    let replied = false;
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: true,
      body: 'pane',
      reply: async () => {
        replied = true;
      }
    };

    const result = await wrapper.handleIncomingMessage(mockMsg);

    assert.equal(result, null);
    assert.equal(replied, false);
  });

  it('handles service errors gracefully and replies with error message', async () => {
    const mockClient = new MockWhatsAppClient();
    const failingService = {
      addItem: async () => {
        throw new Error('Database connection failed');
      }
    };

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service: failingService,
      showTerminalQr: false
    });

    let repliedText = '';
    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'pane',
      reply: async (text) => {
        repliedText = text;
      }
    };

    await wrapper.handleIncomingMessage(mockMsg);

    assert.ok(repliedText.includes('Si è verificato un errore'));
    assert.ok(repliedText.includes('Database connection failed'));
  });

  it('handles secondary error gracefully when sending error reply fails', async () => {
    const mockClient = new MockWhatsAppClient();
    const failingService = {
      addItem: async () => {
        throw new Error('Primary database error');
      }
    };

    const wrapper = new WhatsAppClientWrapper({
      client: mockClient,
      service: failingService,
      showTerminalQr: false
    });

    const mockMsg = {
      from: '123456789@c.us',
      fromMe: false,
      body: 'pane',
      reply: async () => {
        throw new Error('Network socket closed during reply');
      }
    };

    const resultText = await wrapper.handleIncomingMessage(mockMsg);
    assert.ok(resultText.includes('Primary database error'));
  });

  it('deduplicates QR_READY logs, preserves creds on 515 restartRequired, and clears incomplete 408', async () => {
    const sockets = [];
    let cleared = 0;
    const service = new ShoppingListService(new MockDatabaseAdapter(), new MockBroadcaster());
    const wrapper = new WhatsAppClientWrapper({
      service,
      showTerminalQr: false,
      localAuthDir: `/tmp/wa_shop_test_${Date.now()}`,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 50,
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1057415513], isLatest: true }),
      useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
      makeWASocket: (cfg) => {
        const ev = new EventEmitter();
        const sock = {
          ev,
          cfg,
          authState: { creds: {} },
          ws: { close() {} },
          end() {},
          requestPairingCode: async () => 'PAIR1234'
        };
        sockets.push(sock);
        return sock;
      }
    });
    wrapper.clearAuthState = async () => {
      cleared += 1;
    };

    await wrapper.initialize();
    sockets[0].ev.emit('connection.update', { qr: 'qr-1' });
    await new Promise((r) => setTimeout(r, 15));
    sockets[0].ev.emit('connection.update', { qr: 'qr-2' });
    await new Promise((r) => setTimeout(r, 15));

    const diag = wrapper.getDiagnostics();
    assert.equal(diag.baileysPatched, true);
    assert.equal(diag.qrCount, 2);
    assert.equal(diag.recentEvents.filter((e) => e.endsWith(' QR_READY')).length, 1);

    // 515 restartRequired with registered creds must NOT clear auth
    sockets[0].authState.creds.registered = true;
    sockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired }, message: 'restart required' } }
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(cleared, 0);
    assert.equal(sockets.length, 2);

    // 408 without account or registered clears auth
    sockets[1].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 408 }, message: 'QR refs attempts ended' } }
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(cleared, 1);

    if (wrapper._reconnectTimer) clearTimeout(wrapper._reconnectTimer);
  });

  it('rejects concurrent requestPairingCode calls and records pairing diagnostics on error', async () => {
    const service = new ShoppingListService(new MockDatabaseAdapter(), new MockBroadcaster());
    let releasePairing;
    let notifyPairingStarted;
    const pairingStarted = new Promise((r) => { notifyPairingStarted = r; });
    const wrapper = new WhatsAppClientWrapper({
      service,
      showTerminalQr: false,
      localAuthDir: `/tmp/wa_shop_pair_${Date.now()}`,
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1057415513], isLatest: true }),
      useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
      makeWASocket: () => {
        const ev = new EventEmitter();
        const sock = {
          ev,
          authState: { creds: {} },
          ws: { close() {} },
          end() {},
          requestPairingCode: () => {
            notifyPairingStarted();
            return new Promise((_, reject) => {
              releasePairing = () => reject(new Error('400 bad-request'));
            });
          }
        };
        setTimeout(() => ev.emit('connection.update', { qr: 'ready-for-pair' }), 5);
        return sock;
      }
    });
    wrapper.clearAuthState = async () => {};

    await wrapper.initialize();
    const first = wrapper.requestPairingCode('393331234567');
    await pairingStarted;
    await assert.rejects(
      wrapper.requestPairingCode('393331234567'),
      { message: 'Richiesta codice già in corso, attendi qualche secondo' }
    );
    await assert.rejects(
      wrapper.requestPairingCode('03331234567'),
      { message: /prefisso internazionale/ }
    );
    releasePairing();
    await assert.rejects(first, { message: '400 bad-request' });
    assert.equal(wrapper.getDiagnostics().lastPairing.status, 'error');
    assert.equal(wrapper.getDiagnostics().lastPairing.error, '400 bad-request');
  });
});

