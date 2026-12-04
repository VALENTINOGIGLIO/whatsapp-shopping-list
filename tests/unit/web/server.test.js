import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWebServer, startWebServer, stopWebServer } from '../../../src/web/server.js';

describe('Unit Test: Express Web Server (src/web/server.js)', () => {
  let serverInstance = null;

  afterEach(async () => {
    if (serverInstance) {
      await stopWebServer(serverInstance);
      serverInstance = null;
    }
  });

  it('GET /health returns HTTP 200 OK JSON status', async () => {
    let currentStatus = 'INITIALIZING';
    const { server } = await startWebServer(0, {
      getStatus: () => currentStatus
    });
    serverInstance = server;

    const address = server.address();
    const port = address.port;

    const response = await fetch(`http://localhost:${port}/health`);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type').includes('application/json'));

    const data = await response.json();
    assert.equal(data.status, 'ok');
    assert.equal(data.whatsappStatus, 'INITIALIZING');
    assert.equal(typeof data.uptime, 'number');
    assert.ok(data.timestamp);
  });

  it('GET /qr renders initializing spinner card when QR is not yet generated', async () => {
    const { server } = await startWebServer(0, {
      getStatus: () => 'INITIALIZING',
      getQrCode: () => null
    });
    serverInstance = server;

    const address = server.address();
    const port = address.port;

    const response = await fetch(`http://localhost:${port}/qr`);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type').includes('text/html'));

    const html = await response.text();
    assert.ok(html.includes('Inizializzazione WhatsApp Client'));
    assert.ok(html.includes('http-equiv="refresh" content="5"'));
  });

  it('GET /qr renders QR code image and auto-refresh tag when QR code is ready', async () => {
    const { server } = await startWebServer(0, {
      getStatus: () => 'QR_READY',
      getQrCode: () => 'mock_qr_payload_xyz'
    });
    serverInstance = server;

    const address = server.address();
    const port = address.port;

    const response = await fetch(`http://localhost:${port}/qr`);
    assert.equal(response.status, 200);

    const html = await response.text();
    assert.ok(html.includes('WhatsApp Web QR Code'));
    assert.ok(html.includes('create-qr-code/?size=300x300&amp;data=mock_qr_payload_xyz') || html.includes('data=mock_qr_payload_xyz'));
    assert.ok(html.includes('http-equiv="refresh" content="10"'));
  });

  it('GET /qr renders connected state card when client status is READY', async () => {
    const { server } = await startWebServer(0, {
      getStatus: () => 'READY',
      getQrCode: () => null
    });
    serverInstance = server;

    const address = server.address();
    const port = address.port;

    const response = await fetch(`http://localhost:${port}/qr`);
    assert.equal(response.status, 200);

    const html = await response.text();
    assert.ok(html.includes('WhatsApp Client Connected'));
    assert.ok(html.includes('READY'));
  });

  it('GET / redirects to /qr', async () => {
    const { server } = await startWebServer(0, {
      getStatus: () => 'READY'
    });
    serverInstance = server;

    const address = server.address();
    const port = address.port;

    const response = await fetch(`http://localhost:${port}/`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/qr');
  });

  it('GET /health responds with 200 OK when client status is INITIALIZE_FAILED', async () => {
    const { server } = await startWebServer(0, {
      getStatus: () => 'INITIALIZE_FAILED'
    });
    serverInstance = server;

    const address = server.address();
    const port = address.port;

    const response = await fetch(`http://localhost:${port}/health`);
    assert.equal(response.status, 200);

    const data = await response.json();
    assert.equal(data.status, 'ok');
    assert.equal(data.whatsappStatus, 'INITIALIZE_FAILED');
  });

  it('GET /qr includes link to /pair when QR code is ready', async () => {
    const { server } = await startWebServer(0, {
      getStatus: () => 'QR_READY',
      getQrCode: () => 'mock_qr_payload_xyz'
    });
    serverInstance = server;

    const port = server.address().port;
    const response = await fetch(`http://localhost:${port}/qr`);
    const html = await response.text();
    assert.ok(html.includes('/pair'));
  });

  it('GET /pair without phone renders pairing form without auto-refresh', async () => {
    const { server } = await startWebServer(0, {
      whatsappClient: {
        getStatus: () => 'QR_READY',
        getQrCode: () => null,
        requestPairingCode: async () => 'ABCD1234'
      }
    });
    serverInstance = server;

    const port = server.address().port;
    const response = await fetch(`http://localhost:${port}/pair`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes('name="phone"'));
    assert.ok(html.includes('action="/pair"'));
    assert.equal(html.includes('http-equiv="refresh"'), false);
  });

  it('GET /pair with phone formats 8-char code as XXXX-XXXX', async () => {
    const { server } = await startWebServer(0, {
      whatsappClient: {
        getStatus: () => 'QR_READY',
        getQrCode: () => null,
        requestPairingCode: async (phone) => {
          assert.equal(phone, '393331234567');
          return 'ABCD1234';
        }
      }
    });
    serverInstance = server;

    const port = server.address().port;
    const response = await fetch(`http://localhost:${port}/pair?phone=393331234567`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes('ABCD-1234'));
  });

  it('POST /pair returns JSON code and POST /api/pair validates phone', async () => {
    const { server } = await startWebServer(0, {
      whatsappClient: {
        getStatus: () => 'QR_READY',
        getQrCode: () => null,
        requestPairingCode: async () => 'WXYZ5678'
      }
    });
    serverInstance = server;

    const port = server.address().port;
    const okRes = await fetch(`http://localhost:${port}/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '393331234567' })
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { code: 'WXYZ5678' });

    const badRes = await fetch(`http://localhost:${port}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(badRes.status, 400);
    assert.deepEqual(await badRes.json(), { error: 'Phone number is required' });
  });

  it('GET /pair uses POST /api/pair async script without GET reload trap', async () => {
    const { server } = await startWebServer(0, {
      whatsappClient: {
        getStatus: () => 'QR_READY',
        getQrCode: () => null,
        requestPairingCode: async () => 'ABCD1234'
      }
    });
    serverInstance = server;

    const port = server.address().port;
    const htmlRes = await fetch(`http://localhost:${port}/pair`);
    const html = await htmlRes.text();
    assert.ok(html.includes('method="POST"'));
    assert.ok(html.includes("fetch('/api/pair'"));
    assert.equal(html.includes('method="GET" action="/pair"'), false);

    const formRes = await fetch(`http://localhost:${port}/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'text/html' },
      body: 'phone=393331234567'
    });
    assert.equal(formRes.status, 200);
    const formHtml = await formRes.text();
    assert.ok(formHtml.includes('ABCD-1234'));
  });
});

