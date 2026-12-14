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
    id: 'socket-pairing-code-nonce-null-byte',
    relPath: path.join('Socket', 'socket.js'),
    marker: 'content: Buffer.alloc(1)',
    find: `                        tag: 'link_code_pairing_nonce',
                        attrs: {},
                        content: '0'`,
    replace: `                        tag: 'link_code_pairing_nonce',
                        attrs: {},
                        content: Buffer.alloc(1)`
  },
  {
    id: 'socket-validate-connection-unregistered-pairing',
    relPath: path.join('Socket', 'socket.js'),
    marker: 'if (!creds.me || (!!creds.pairingCode && !creds.registered)) {',
    find: `        if (!creds.me) {`,
    replace: `        if (!creds.me || (!!creds.pairingCode && !creds.registered)) {`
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
