import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_BASE_DIR = path.resolve(__dirname, '..');

function resolveBaileysLibDir(baseDir = DEFAULT_BASE_DIR) {
  return path.join(baseDir, 'node_modules', '@whiskeysockets', 'baileys', 'lib');
}

export const PATCHES = [
  {
    id: 'socket-request-pairing-code-query-and-nonce',
    relPath: path.join('Socket', 'socket.js'),
    marker: "content: Buffer.alloc(1)",
    find: `    const requestPairingCode = async (phoneNumber, customPairingCode) => {
        const pairingCode = customPairingCode ?? bytesToCrockford(randomBytes(5));
        if (customPairingCode && customPairingCode?.length !== 8) {
            throw new Error('Custom pairing code must be exactly 8 chars');
        }
        authState.creds.pairingCode = pairingCode;
        authState.creds.me = {
            id: jidEncode(phoneNumber, 's.whatsapp.net'),
            name: '~'
        };
        ev.emit('creds.update', authState.creds);
        await sendNode({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                id: generateMessageTag(),
                xmlns: 'md'
            },
            content: [
                {
                    tag: 'link_code_companion_reg',
                    attrs: {
                        jid: authState.creds.me.id,
                        stage: 'companion_hello',
                        should_show_push_notification: 'true'
                    },
                    content: [
                        {
                            tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
                            attrs: {},
                            content: await generatePairingKey()
                        },
                        {
                            tag: 'companion_server_auth_key_pub',
                            attrs: {},
                            content: authState.creds.noiseKey.public
                        },
                        {
                            tag: 'companion_platform_id',
                            attrs: {},
                            content: getCompanionPlatformId(browser)
                        },
                        {
                            tag: 'companion_platform_display',
                            attrs: {},
                            content: \`\${browser[1]} (\${browser[0]})\`
                        },
                        {
                            tag: 'link_code_pairing_nonce',
                            attrs: {},
                            content: '0'
                        }
                    ]
                }
            ]
        });
        return authState.creds.pairingCode;
    };`,
    replace: `    const requestPairingCode = async (phoneNumber, customPairingCode) => {
        const pairingCode = customPairingCode ?? bytesToCrockford(randomBytes(5));
        if (customPairingCode && customPairingCode?.length !== 8) {
            throw new Error('Custom pairing code must be exactly 8 chars');
        }
        authState.creds.pairingCode = pairingCode;
        const jid = jidEncode(phoneNumber, 's.whatsapp.net');
        try {
            const result = await query({
                tag: 'iq',
                attrs: {
                    to: S_WHATSAPP_NET,
                    type: 'set',
                    xmlns: 'md'
                },
                content: [
                    {
                        tag: 'link_code_companion_reg',
                        attrs: {
                            jid,
                            stage: 'companion_hello',
                            should_show_push_notification: 'true'
                        },
                        content: [
                            {
                                tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
                                attrs: {},
                                content: await generatePairingKey()
                            },
                            {
                                tag: 'companion_server_auth_key_pub',
                                attrs: {},
                                content: authState.creds.noiseKey.public
                            },
                            {
                                tag: 'companion_platform_id',
                                attrs: {},
                                content: getCompanionPlatformId(browser)
                            },
                            {
                                tag: 'companion_platform_display',
                                attrs: {},
                                content: \`\${browser[1]} (\${browser[0]})\`
                            },
                            {
                                tag: 'link_code_pairing_nonce',
                                attrs: {},
                                content: Buffer.alloc(1)
                            }
                        ]
                    }
                ]
            }, 15000);
            if (!result) {
                throw new Boom('Timed out waiting for pairing code response', { statusCode: DisconnectReason.timedOut });
            }
        }
        catch (error) {
            if (authState.creds.pairingCode === pairingCode) {
                authState.creds.pairingCode = undefined;
            }
            throw error;
        }
        authState.creds.me = { id: jid, name: '~' };
        ev.emit('creds.update', authState.creds);
        return pairingCode;
    };`
  },
  {
    id: 'socket-validate-connection-unregistered-pairing',
    relPath: path.join('Socket', 'socket.js'),
    marker: 'if (!creds.me || (!!creds.pairingCode && !creds.registered)) {',
    find: `        if (!creds.me) {`,
    replace: `        if (!creds.me || (!!creds.pairingCode && !creds.registered)) {`
  },
  {
    id: 'socket-companion-reg-refresh-qr-rotation',
    relPath: path.join('Socket', 'socket.js'),
    marker: "ws.on('CB:notification,type:companion_reg_refresh'",
    find: `    // QR gen
    ws.on('CB:iq,type:set,pair-device', async (stanza) => {
        const iq = {
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'result',
                id: stanza.attrs.id
            }
        };
        await sendNode(iq);
        const pairDeviceNode = getBinaryNodeChild(stanza, 'pair-device');
        const refNodes = getBinaryNodeChildren(pairDeviceNode, 'ref');
        const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64');
        const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64');
        const advB64 = creds.advSecretKey;
        let qrMs = qrTimeout || 60000; // time to let a QR live
        const genPairQR = () => {
            if (!ws.isOpen) {
                return;
            }
            const refNode = refNodes.shift();
            if (!refNode) {
                void end(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }));
                return;
            }
            const ref = refNode.content.toString('utf-8');
            const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, advB64, browser);
            ev.emit('connection.update', { qr });
            qrTimer = setTimeout(genPairQR, qrMs);
            qrMs = qrTimeout || 20000; // shorter subsequent qrs
        };
        genPairQR();
    });`,
    replace: `    let refreshPairingQR;
    // QR gen
    ws.on('CB:iq,type:set,pair-device', async (stanza) => {
        const iq = {
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'result',
                id: stanza.attrs.id
            }
        };
        await sendNode(iq);
        const pairDeviceNode = getBinaryNodeChild(stanza, 'pair-device');
        const refNodes = getBinaryNodeChildren(pairDeviceNode, 'ref');
        const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64');
        const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64');
        let currentRef;
        refreshPairingQR = () => {
            if (!ws.isOpen || !currentRef) {
                return;
            }
            const qr = buildPairingQRData(currentRef, noiseKeyB64, identityKeyB64, creds.advSecretKey, browser);
            ev.emit('connection.update', { qr });
        };
        let qrMs = qrTimeout || 60000; // time to let a QR live
        const genPairQR = () => {
            if (!ws.isOpen) {
                return;
            }
            const refNode = refNodes.shift();
            if (!refNode) {
                void end(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }));
                return;
            }
            currentRef = refNode.content.toString('utf-8');
            const qr = buildPairingQRData(currentRef, noiseKeyB64, identityKeyB64, creds.advSecretKey, browser);
            ev.emit('connection.update', { qr });
            qrTimer = setTimeout(genPairQR, qrMs);
            qrMs = qrTimeout || 20000; // shorter subsequent qrs
        };
        genPairQR();
    });
    ws.on('CB:notification,type:companion_reg_refresh', (node) => {
        if (creds.me) {
            return;
        }
        const hasRefreshChild = Boolean(getBinaryNodeChild(node, 'companion_reg_refresh') || getBinaryNodeChild(node, 'pair-device-rotate-qr'));
        if (!hasRefreshChild) {
            return;
        }
        creds.advSecretKey = randomBytes(32).toString('base64');
        ev.emit('creds.update', { advSecretKey: creds.advSecretKey });
        refreshPairingQR?.();
    });`
  },
  {
    id: 'messages-recv-link-code-companion-reg-stage-guard',
    relPath: path.join('Socket', 'messages-recv.js'),
    marker: "linkCodeCompanionReg?.attrs?.stage !== 'primary_hello'",
    find: `            case 'link_code_companion_reg':
                const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');`,
    replace: `            case 'link_code_companion_reg':
                const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');
                if (linkCodeCompanionReg?.attrs?.stage !== 'primary_hello' ||
                    !getBinaryNodeChildBuffer(linkCodeCompanionReg, 'primary_identity_pub') ||
                    !getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_wrapped_primary_ephemeral_pub')) {
                    logger.debug({ id: node.attrs.id, stage: linkCodeCompanionReg?.attrs?.stage }, 'skipping non-primary_hello link_code_companion_reg notification');
                    break;
                }`
  },
  {
    id: 'messages-recv-send-message-ack-pre-login',
    relPath: path.join('Socket', 'messages-recv.js'),
    marker: 'const meId = authState.creds.me?.id;',
    find: `    const sendMessageAck = async (node, errorCode) => {
        const stanza = buildAckStanza(node, errorCode, authState.creds.me.id);`,
    replace: `    const sendMessageAck = async (node, errorCode) => {
        const meId = authState.creds.me?.id;
        if (node.tag === 'message' && !meId) {
            throw new Boom('cannot ack a message before creds.me is set');
        }
        const stanza = buildAckStanza(node, errorCode, meId);`
  },
  {
    id: 'validate-connection-configure-successful-pairing-registered',
    relPath: path.join('Utils', 'validate-connection.js'),
    marker: 'registered: true',
    find: `    const authUpdate = {
        account,
        me: { id: jid, name: bizName, lid },
        signalIdentities: [...(signalIdentities || []), identity],
        platform: platformNode?.attrs.name
    };`,
    replace: `    const authUpdate = {
        account,
        me: { id: jid, name: bizName, lid },
        signalIdentities: [...(signalIdentities || []), identity],
        platform: platformNode?.attrs.name,
        registered: true
    };`
  }
];

export function verifyBaileysPatched(baseDir = DEFAULT_BASE_DIR) {
  const libDir = resolveBaileysLibDir(baseDir);
  if (!fs.existsSync(libDir)) {
    return { patched: false, missing: ['baileys package not found'] };
  }

  const missing = [];
  const fileCache = new Map();

  for (const patch of PATCHES) {
    const filePath = path.join(libDir, patch.relPath);
    if (!fs.existsSync(filePath)) {
      missing.push(patch.id);
      continue;
    }
    if (!fileCache.has(filePath)) {
      fileCache.set(filePath, fs.readFileSync(filePath, 'utf8'));
    }
    const content = fileCache.get(filePath);
    if (!content.includes(patch.marker)) {
      missing.push(patch.id);
    }
  }

  return {
    patched: missing.length === 0,
    missing
  };
}

export function patchBaileys(baseDir = DEFAULT_BASE_DIR) {
  const libDir = resolveBaileysLibDir(baseDir);
  if (!fs.existsSync(libDir)) {
    throw new Error(`[patch-baileys] Baileys lib directory not found at ${libDir}`);
  }

  const applied = [];
  const alreadyPatched = [];
  const fileContents = new Map();

  for (const patch of PATCHES) {
    const filePath = path.join(libDir, patch.relPath);
    if (!fs.existsSync(filePath)) {
      throw new Error(`[patch-baileys] Missing target file ${filePath}`);
    }
    if (!fileContents.has(filePath)) {
      fileContents.set(filePath, fs.readFileSync(filePath, 'utf8'));
    }
    const raw = fileContents.get(filePath);
    const normalized = raw.replace(/\r\n/g, '\n');

    if (normalized.includes(patch.marker)) {
      alreadyPatched.push(patch.id);
      continue;
    }

    if (!normalized.includes(patch.find)) {
      throw new Error(`[patch-baileys] Cannot apply patch "${patch.id}" in ${patch.relPath}: neither target nor marker found`);
    }

    const updated = normalized.replace(patch.find, patch.replace);
    fileContents.set(filePath, updated);
    applied.push(patch.id);
  }

  for (const [filePath, content] of fileContents.entries()) {
    const onDisk = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
    if (content !== onDisk) {
      fs.writeFileSync(filePath, content, 'utf8');
    }
  }

  const verification = verifyBaileysPatched(baseDir);
  if (!verification.patched) {
    throw new Error(`[patch-baileys] Verification failed after patching: missing ${verification.missing.join(', ')}`);
  }

  return { ok: true, applied, alreadyPatched };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(__filename) === fs.realpathSync(process.argv[1]);
  } catch (_) {
    return false;
  }
})();

if (isMain) {
  const result = patchBaileys(DEFAULT_BASE_DIR);
  console.log(`[patch-baileys] OK (applied: ${result.applied.length}, already patched: ${result.alreadyPatched.length})`);
}
