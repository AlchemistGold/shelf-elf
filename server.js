'use strict';

const speakCache = new Map(); // repeated caretaker lines speak instantly

// Per-IP rate limits so a public elf cannot be used to drain the
// Deepgram/Pinecone quota. Generous for a human hunt, rude to a script.
const RATE_LIMITS = { '/api/speak': 60, '/api/listen': 20, '/api/recall': 30, '/api/resolve': 60 };
const rateBuckets = new Map();
function rateLimited(req, pathname) {
  const limit = pathname.startsWith('/api/account') ? 20 : RATE_LIMITS[pathname];
  if (!limit) return false;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const key = `${ip} ${pathname.startsWith('/api/account') ? '/api/account' : pathname}`;
  const now = Date.now();
  const bucket = (rateBuckets.get(key) || []).filter((t) => now - t < 60000);
  bucket.push(now);
  rateBuckets.set(key, bucket);
  if (rateBuckets.size > 5000) rateBuckets.clear();
  return bucket.length > limit;
}
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseDewey, formatDewey, warmth, shelvingNote, parseScanText, CARETAKER_LINES } = require('./lib');
const { DEMO_SHELF, findInDemo } = require('./catalog');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.SHELF_ELF_DATA || path.join(__dirname, 'data');
const MEMORY_FILE = path.join(DATA_DIR, 'memory.json');

// Deepgram runs through the Sprites connector gateway: the key stays on
// Fly's side and never enters this Sprite. On Sprites 2 the gateway lives
// at sprite.internal; the server discovers the Deepgram connection's
// gateway_base_url from the gateway list at runtime, so no connection ID
// is hardcoded. DEEPGRAM_GATEWAY_URL overrides discovery (used in tests).
// Off-Sprite the list is unreachable and voice endpoints answer 501, so
// the client falls back to browser speech.
const GATEWAY_LIST_URL = process.env.SPRITES_GATEWAY_LIST_URL || 'http://sprite.internal/v1/gateway/list';
const DEEPGRAM_GATEWAY_OVERRIDE = process.env.DEEPGRAM_GATEWAY_URL || '';
const TTS_MODEL = process.env.SHELF_ELF_TTS_MODEL || 'aura-2-draco-en';
const STT_MODEL = process.env.SHELF_ELF_STT_MODEL || 'nova-3';
const gatewayCache = {};
async function connectorGateway(provider, override, match) {
  if (override) return override.replace(/\/$/, '');
  if (gatewayCache[provider]) return gatewayCache[provider];
  const response = await fetch(GATEWAY_LIST_URL, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`gateway list answered ${response.status}`);
  const data = await response.json();
  const connections = Array.isArray(data.connections) ? data.connections : [];
  const conn = connections.find((c) => c.gateway_base_url && (match ? match(c) : c.provider === provider));
  if (!conn) throw new Error(`no ${provider} connector is granted to this Sprite`);
  gatewayCache[provider] = String(conn.gateway_base_url).replace(/\/$/, '');
  return gatewayCache[provider];
}
const deepgramGateway = () => connectorGateway('deepgram', DEEPGRAM_GATEWAY_OVERRIDE);
const BOX_GATEWAY_OVERRIDE = process.env.BOX_GATEWAY_URL || '';
const boxGateway = () => connectorGateway('box', BOX_GATEWAY_OVERRIDE);

// Pinecone is the elf's semantic memory, also through the connector
// gateway: hunted books are embedded with Pinecone's hosted model and
// stored in one index, so "something like that" recalls by meaning.
// PINECONE_GATEWAY_URL overrides discovery (used in tests).
const PINECONE_GATEWAY_OVERRIDE = process.env.PINECONE_GATEWAY_URL || '';
const PINECONE_INDEX = process.env.SHELF_ELF_PINECONE_INDEX || 'shelf-elf-hunts';
const EMBED_MODEL = 'multilingual-e5-large'; // 1024 dimensions
let pineconeReady = null;

async function pinecone(pathname, options = {}) {
  const gateway = await connectorGateway('pinecone', PINECONE_GATEWAY_OVERRIDE);
  const response = await fetch(`${gateway}${pathname}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  return response;
}
async function embed(texts, inputType) {
  const response = await pinecone('/embed', {
    method: 'POST',
    body: JSON.stringify({
      model: EMBED_MODEL,
      inputs: texts.map((text) => ({ text })),
      parameters: { input_type: inputType, truncate: 'END' },
    }),
  });
  if (!response.ok) throw new Error(`Pinecone embed answered ${response.status}`);
  const data = await response.json();
  return data.data.map((d) => d.values);
}
async function ensurePineconeIndex() {
  if (!pineconeReady) {
    pineconeReady = (async () => {
      const existing = await pinecone(`/indexes/${PINECONE_INDEX}`);
      if (existing.status === 404) {
        const created = await pinecone('/indexes', {
          method: 'POST',
          body: JSON.stringify({
            name: PINECONE_INDEX, dimension: 1024, metric: 'cosine',
            spec: { serverless: { cloud: 'aws', region: 'us-east-1' } },
          }),
        });
        if (!created.ok && created.status !== 409) {
          throw new Error(`Pinecone index create answered ${created.status}`);
        }
      } else if (!existing.ok) {
        throw new Error(`Pinecone index check answered ${existing.status}`);
      }
    })().catch((err) => { pineconeReady = null; throw err; });
  }
  return pineconeReady;
}
async function seedNamespace(namespace) {
  await ensurePineconeIndex();
  const memory = loadMemory();
  memory.seededNamespaces = memory.seededNamespaces || (memory.pineconeSeeded ? [''] : []);
  if (!memory.seededNamespaces.includes(namespace)) {
        const texts = DEMO_SHELF.map((b) => `${b.title} by ${b.author}, Dewey ${b.dewey}`);
        const vectors = await embed(texts, 'passage');
        await pinecone(`/indexes/${PINECONE_INDEX}/vectors/upsert`, {
          method: 'POST',
          body: JSON.stringify({
            namespace,
            vectors: DEMO_SHELF.map((b, i) => ({
              id: `demo-${b.dewey}`, values: vectors[i],
              metadata: { title: b.title, author: b.author, dewey: b.dewey, source: 'demo shelf' },
            })),
          }),
        });
        memory.seededNamespaces.push(namespace);
        saveMemory(memory);
  }
}
async function rememberHunt(hunt, namespace = '') {
  await seedNamespace(namespace);
  const text = `${hunt.title || 'unknown title'}${hunt.author ? ` by ${hunt.author}` : ''}, Dewey ${hunt.dewey}`;
  const [values] = await embed([text], 'passage');
  const response = await pinecone(`/indexes/${PINECONE_INDEX}/vectors/upsert`, {
    method: 'POST',
    body: JSON.stringify({
      namespace,
      vectors: [{
        id: `hunt-${Date.now()}`, values,
        metadata: { title: String(hunt.title || ''), dewey: Number(hunt.dewey) || 0, source: 'hunt' },
      }],
    }),
  });
  if (!response.ok) throw new Error(`Pinecone upsert answered ${response.status}`);
}
async function recallSimilar(text, namespace = '', topK = 3) {
  await seedNamespace(namespace);
  const [values] = await embed([text], 'query');
  const response = await pinecone(`/indexes/${PINECONE_INDEX}/query`, {
    method: 'POST',
    body: JSON.stringify({ namespace, vector: values, topK, includeMetadata: true }),
  });
  if (!response.ok) throw new Error(`Pinecone query answered ${response.status}`);
  const data = await response.json();
  return (data.matches || []).map((m) => ({
    title: m.metadata?.title || '', author: m.metadata?.author || '',
    dewey: m.metadata?.dewey ?? null, source: m.metadata?.source || '',
    score: Math.round((m.score || 0) * 100) / 100,
  }));
}

// Accounts: a name plus a PIN claims a private Pinecone namespace, so
// each hunter's memory is theirs alone. No email, no password reset
// theatre; the PIN is stored only as a salted hash on the Sprite disk.
function accountSlug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}
function pinHash(pin, salt) {
  return crypto.createHash('sha256').update(`${salt}:${pin}`).digest('hex');
}
function joinAccount(name, pin) {
  const slug = accountSlug(name);
  if (!slug) return { error: 'Give me a name first.' };
  if (!pin || String(pin).length < 4) return { error: 'A PIN of at least four characters. Even elves lock the annex.' };
  const memory = loadMemory();
  memory.accounts = memory.accounts || {};
  const existing = memory.accounts[slug];
  if (existing) {
    if (existing.pinHash !== pinHash(String(pin), existing.salt)) {
      return { error: `That name is taken and the PIN does not match. If ${name} is you, try again; if not, pick another name.` };
    }
    return { ok: true, account: slug, returning: true };
  }
  const salt = crypto.randomBytes(8).toString('hex');
  const recoveryCode = crypto.randomBytes(5).toString('hex').toUpperCase();
  memory.accounts[slug] = {
    name: String(name).trim(), salt, pinHash: pinHash(String(pin), salt),
    recoveryHash: pinHash(recoveryCode, salt), created: new Date().toISOString(),
  };
  saveMemory(memory);
  return { ok: true, account: slug, returning: false, recoveryCode };
}
function resetPin(name, code, newPin) {
  const slug = accountSlug(name);
  if (!newPin || String(newPin).length < 4) return { error: 'A new PIN of at least four characters.' };
  const memory = loadMemory();
  const acct = (memory.accounts || {})[slug];
  if (!acct) return { error: 'No such name in the register.' };
  if (!acct.recoveryHash || acct.recoveryHash !== pinHash(String(code || '').trim().toUpperCase(), acct.salt)) {
    return { error: 'That recovery code does not match the register. The annex stays locked.' };
  }
  acct.pinHash = pinHash(String(newPin), acct.salt);
  const recoveryCode = crypto.randomBytes(5).toString('hex').toUpperCase();
  acct.recoveryHash = pinHash(recoveryCode, acct.salt);
  saveMemory(memory);
  return { ok: true, account: slug, recoveryCode };
}
function issueRecoveryCode(name, pin) {
  const slug = accountSlug(name);
  const memory = loadMemory();
  const acct = (memory.accounts || {})[slug];
  if (!acct || acct.pinHash !== pinHash(String(pin || ''), acct.salt)) {
    return { error: 'Name and PIN do not match the register.' };
  }
  const recoveryCode = crypto.randomBytes(5).toString('hex').toUpperCase();
  acct.recoveryHash = pinHash(recoveryCode, acct.salt);
  saveMemory(memory);
  return { ok: true, account: slug, recoveryCode };
}
function loadMemory() {
  try {
    return JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  } catch {
    return { hunts: [], mode: 'annex', voice: true, tbr: [] };
  }
}

function saveMemory(memory) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(memory, null, 2));
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const coverCache = new Map();
function coverUrl(doc) {
  if (doc && doc.cover_i) return `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`;
  const isbn = doc && Array.isArray(doc.isbn) ? doc.isbn[0] : null;
  return isbn ? `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg` : null;
}
async function fetchCover(title) {
  if (coverCache.has(title)) return coverCache.get(title);
  let cover = null;
  try {
    const url = 'https://openlibrary.org/search.json?limit=3&fields=title,cover_i,isbn&title=' +
      encodeURIComponent(title);
    const response = await fetch(url, { headers: { 'user-agent': 'ShelfElf/0.1 (Hack-mas entry)' }, signal: AbortSignal.timeout(8000) });
    if (response.ok) {
      const data = await response.json();
      for (const doc of data.docs || []) { cover = coverUrl(doc); if (cover) break; }
    }
  } catch { /* the door stays wooden */ }
  coverCache.set(title, cover);
  return cover;
}

// Local Shelving Profile, read from Box through the connector gateway.
// A librarian authors one JSON document (edition, prefixes, local
// modifications, range map); the elf reads it and hunts by that
// library's rules. Read-only: list and download, never upload.
let shelvingProfile = null;
async function loadShelvingProfile() {
  const gateway = await boxGateway();
  const list = async (folderId) => {
    const r = await fetch(`${gateway}/2.0/folders/${folderId}/items`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`Box list answered ${r.status}`);
    return (await r.json()).entries || [];
  };
  let entries = await list('0');
  let file = entries.find((e) => e.type === 'file' && e.name === 'shelving-profile.json');
  if (!file) {
    for (const folder of entries.filter((e) => e.type === 'folder')) {
      const inner = await list(folder.id);
      file = inner.find((e) => e.type === 'file' && e.name === 'shelving-profile.json');
      if (file) break;
    }
  }
  if (!file) throw new Error('No shelving-profile.json in Box');
  const r = await fetch(`${gateway}/2.0/files/${file.id}/content`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`Box download answered ${r.status}`);
  shelvingProfile = await r.json();
  return shelvingProfile;
}
function profileGuidance(dewey) {
  if (!shelvingProfile || dewey == null) return null;
  for (const mod of shelvingProfile.modifications || []) {
    if (dewey >= mod.range[0] && dewey <= mod.range[1]) {
      return { sequence: mod.sequence || null, location: mod.location, rule: mod.rule };
    }
  }
  for (const range of shelvingProfile.ranges || []) {
    if (dewey >= range.range[0] && dewey <= range.range[1]) {
      return { sequence: null, location: range.location, rule: null };
    }
  }
  return null;
}

async function resolveTitle(title) {
  // Spoken titles arrive with trailing clauses ("The God Equation.
  // National Geographic.") — try the full phrase, then the first clause.
  const variants = [...new Set([title, title.split('.')[0].trim(), title.replace(/[.!?]+$/, '').trim()])].filter(Boolean);
  let candidates = [];
  for (const variant of variants) {
    const demo = findInDemo(variant);
    if (demo) {
      return { found: true, source: 'demo-shelf', ...demo, deweyLabel: formatDewey(demo.dewey), cover: await fetchCover(demo.title) };
    }
    const url =
      'https://openlibrary.org/search.json?limit=5&fields=title,author_name,ddc,first_publish_year,cover_i,isbn&title=' +
      encodeURIComponent(variant);
    const response = await fetch(url, { headers: { 'user-agent': 'ShelfElf/0.1 (Hack-mas entry)' }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`Open Library answered ${response.status}`);
    const data = await response.json();
    const docs = Array.isArray(data.docs) ? data.docs : [];
    if (!candidates.length) candidates = docs.map((d) => d.title).slice(0, 3);
    for (const doc of docs) {
      const dewey = parseDewey(Array.isArray(doc.ddc) ? doc.ddc[0] : doc.ddc);
      if (dewey != null) {
        return {
          found: true,
          source: 'open-library',
          title: doc.title,
          author: Array.isArray(doc.author_name) ? doc.author_name[0] : null,
          dewey,
          deweyLabel: formatDewey(dewey),
          cover: coverUrl(doc),
        };
      }
    }
  }
  return { found: false, source: 'open-library', title, candidates };
}


// WorkOS AuthKit optional sign-in, behind a flag. Name-and-PIN accounts
// and guest memory keep working untouched; when SHELF_ELF_WORKOS=1 and a
// client ID + AuthKit domain are configured, patrons may sign in through
// AuthKit instead. The code exchange runs through the Sprites connector
// gateway, so the WorkOS API key never enters this Sprite. The WorkOS
// user ID becomes the Pinecone namespace key.
const WORKOS_ENABLED = process.env.SHELF_ELF_WORKOS === '1';
const WORKOS_CLIENT_ID = process.env.WORKOS_CLIENT_ID || '';
const WORKOS_AUTHKIT_DOMAIN = (process.env.WORKOS_AUTHKIT_DOMAIN || '').replace(/\/$/, '');
const WORKOS_REDIRECT_URI = process.env.WORKOS_REDIRECT_URI || 'https://shelf-elf-b6me6.sprites.app/auth/callback';
const WORKOS_GATEWAY_OVERRIDE = process.env.WORKOS_GATEWAY_URL || '';
// WorkOS is not a built-in Sprites provider; it arrives as a Custom API
// connector, so match it by upstream host (or a future built-in provider).
const workosGateway = () => connectorGateway('workos', WORKOS_GATEWAY_OVERRIDE,
  (c) => c.provider === 'workos' || c.upstream_host === 'api.workos.com' || c.base_api_url === 'https://api.workos.com');
const workosReady = () => WORKOS_ENABLED && WORKOS_CLIENT_ID && WORKOS_AUTHKIT_DOMAIN;
let sessionSecret = process.env.SHELF_ELF_SESSION_SECRET || '';
function getSessionSecret() {
  if (sessionSecret) return sessionSecret;
  const file = path.join(DATA_DIR, 'session-secret');
  try { sessionSecret = fs.readFileSync(file, 'utf8').trim(); } catch { /* first run */ }
  if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, sessionSecret, { mode: 0o600 });
  }
  return sessionSecret;
}
const b64url = (buf) => Buffer.from(buf).toString('base64url');
function signPayload(payload) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifyPayload(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', getSessionSecret()).update(body).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return payload.exp && payload.exp < Date.now() ? null : payload;
  } catch { return null; }
}
function readCookie(req, name) {
  const match = String(req.headers.cookie || '').match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : '';
}
const cookieAttrs = 'Path=/; HttpOnly; Secure; SameSite=Lax';

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'POST' && rateLimited(req, url.pathname)) {
      return sendJson(res, 429, { error: 'Slow down. Even the annex has a queue.' });
    }
    if (req.method === 'GET' && url.pathname === '/') {
      const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (req.method === 'GET' && url.pathname === '/api/session') {
      const session = verifyPayload(readCookie(req, 'shelfElfSession'));
      return sendJson(res, 200, { workos: Boolean(workosReady()),
        account: session ? session.account : '', name: session ? session.name : '' });
    }
    if (req.method === 'GET' && url.pathname === '/auth/login') {
      if (!workosReady()) { res.writeHead(404); return res.end('WorkOS sign-in is not enabled.'); }
      const verifier = b64url(crypto.randomBytes(32));
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const state = b64url(crypto.randomBytes(16));
      const pending = signPayload({ verifier, state, exp: Date.now() + 10 * 60000 });
      const authUrl = 'https://api.workos.com/user_management/authorize?' + new URLSearchParams({
        client_id: WORKOS_CLIENT_ID, redirect_uri: WORKOS_REDIRECT_URI,
        response_type: 'code', provider: 'authkit', state,
        code_challenge: challenge, code_challenge_method: 'S256' });
      res.writeHead(302, { location: authUrl,
        'set-cookie': `shelfElfAuth=${encodeURIComponent(pending)}; ${cookieAttrs}; Max-Age=600` });
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/auth/callback') {
      if (!workosReady()) { res.writeHead(404); return res.end('WorkOS sign-in is not enabled.'); }
      const pending = verifyPayload(readCookie(req, 'shelfElfAuth'));
      const code = url.searchParams.get('code') || '';
      if (!pending || !code || pending.state !== url.searchParams.get('state')) {
        res.writeHead(400); return res.end('Sign-in state did not match. Return to the elf and try again.');
      }
      const gateway = await workosGateway();
      const response = await fetch(`${gateway}/user_management/authenticate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: WORKOS_CLIENT_ID,
          grant_type: 'authorization_code', code, code_verifier: pending.verifier }),
        signal: AbortSignal.timeout(8000) });
      if (!response.ok) { res.writeHead(502); return res.end('WorkOS refused the sign-in. Return to the elf and try again.'); }
      const data = await response.json();
      const user = data.user || {};
      if (!user.id) { res.writeHead(502); return res.end('WorkOS sent no user. Return to the elf and try again.'); }
      const account = accountSlug(`workos-${user.id}`);
      const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email || account;
      const session = signPayload({ account, name, exp: Date.now() + 30 * 24 * 3600000 });
      res.writeHead(302, { location: '/',
        'set-cookie': [`shelfElfSession=${encodeURIComponent(session)}; ${cookieAttrs}; Max-Age=${30 * 24 * 3600}`,
          `shelfElfAuth=; ${cookieAttrs}; Max-Age=0`] });
      return res.end();
    }
    if (req.method === 'POST' && url.pathname === '/auth/logout') {
      res.writeHead(200, { 'content-type': 'application/json',
        'set-cookie': `shelfElfSession=; ${cookieAttrs}; Max-Age=0` });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === 'GET' && url.pathname === '/api/demo-shelf') {
      return sendJson(res, 200, { books: DEMO_SHELF });
    }
    if (req.method === 'GET' && url.pathname === '/api/memory') {
      // Only the asking account's hunts leave the Sprite. Account records
      // (PIN and recovery hashes) never do.
      const slug = accountSlug(url.searchParams.get('account') || '');
      const hunts = (loadMemory().hunts || []).filter((h) => accountSlug(h.account || '') === slug);
      return sendJson(res, 200, { hunts });
    }
    if (req.method === 'GET' && url.pathname === '/api/profile') {
      if (!shelvingProfile) { try { await loadShelvingProfile(); } catch { /* no Box profile yet */ } }
      return sendJson(res, 200, { profile: shelvingProfile });
    }
    if (req.method === 'POST' && url.pathname === '/api/profile/refresh') {
      try {
        const profile = await loadShelvingProfile();
        return sendJson(res, 200, { ok: true, library: profile.library });
      } catch (err) {
        return sendJson(res, 501, { error: `Box profile unreachable: ${err.message}` });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/resolve') {
      const { title } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!title || !String(title).trim()) return sendJson(res, 400, { error: 'title is required' });
      const result = await resolveTitle(String(title).trim());
      const line = result.found
        ? CARETAKER_LINES.resolved(result.title, result.deweyLabel)
        : CARETAKER_LINES.unresolved(result.title);
      const guidance = result.found ? profileGuidance(result.dewey) : null;
      const profileNote = guidance
        ? `Under ${shelvingProfile.library} rules${guidance.rule ? ` (${guidance.rule})` : ''}, it lives in ${guidance.location}${guidance.sequence ? `, sequence ${guidance.sequence}` : ''}.`
        : null;
      return sendJson(res, 200, { ...result, note: result.found ? shelvingNote(result.dewey) : null, profileNote, sequence: guidance ? guidance.sequence : null, line });
    }
    if (req.method === 'POST' && url.pathname === '/api/hunt') {
      const { target, here, sequence } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const targetDewey = parseDewey(target);
      const hereDewey = parseDewey(String(here).replace(/^\s*[A-Za-z]{1,4}\s+/, ''));
      if (targetDewey == null || hereDewey == null) {
        return sendJson(res, 400, { error: 'target and here must be Dewey numbers' });
      }
      const result = warmth(targetDewey, hereDewey);
      let line = `${CARETAKER_LINES.hunt[result.band]} ${CARETAKER_LINES.direction[result.direction]}`;
      const herePrefix = (String(here).match(/^\s*([A-Za-z]{1,4})\b/) || [])[1];
      if (shelvingProfile && sequence && herePrefix && herePrefix.toUpperCase() !== String(sequence).toUpperCase()) {
        const seq = (shelvingProfile.prefixes || []).find((x) => x.prefix === String(sequence).toUpperCase());
        line = `Wrong sequence. That label says ${herePrefix.toUpperCase()}; your book lives in ${String(sequence).toUpperCase()}${seq ? `, ${seq.location}` : ''}. ${line}`;
      }
      return sendJson(res, 200, { ...result, line });
    }
    if (req.method === 'POST' && url.pathname === '/api/scan') {
      const { text } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      return sendJson(res, 200, { candidates: parseScanText(text) });
    }
    if (req.method === 'POST' && url.pathname === '/api/account') {
      const { name, pin } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const result = joinAccount(name, pin);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && url.pathname === '/api/account/reset') {
      const { name, code, newPin } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const result = resetPin(name, code, newPin);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && url.pathname === '/api/account/recovery') {
      const { name, pin } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const result = issueRecoveryCode(name, pin);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && url.pathname === '/api/memory/hunt') {
      const hunt = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const memory = loadMemory();
      memory.hunts.push({ ...hunt, at: new Date().toISOString() });
      saveMemory(memory);
      let remembered = false;
      try { await rememberHunt(hunt, accountSlug(hunt.account)); remembered = true; } catch { /* local memory still holds it */ }
      return sendJson(res, 200, { ok: true, hunts: memory.hunts.length, remembered });
    }
    if (req.method === 'POST' && url.pathname === '/api/recall') {
      const { text, account } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!text || !String(text).trim()) return sendJson(res, 400, { error: 'text is required' });
      try {
        const matches = await recallSimilar(String(text).trim(), accountSlug(account));
        const best = matches[0];
        const line = best
          ? `From memory, the closest thing to that is ${best.title}${best.author ? ` by ${best.author}` : ''}, shelved at ${best.dewey}. ${best.source === 'hunt' ? 'You hunted it yourself. I remember everything, unfortunately.' : 'It lives on my demo shelf.'}`
          : 'My memory is empty. Hunt something first, then ask.';
        return sendJson(res, 200, { matches, line });
      } catch (err) {
        return sendJson(res, 501, { error: `Pinecone memory unreachable: ${err.message}` });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/speak') {
      const { text } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!text || !String(text).trim()) return sendJson(res, 400, { error: 'text is required' });
      const line = String(text).slice(0, 1000);
      const cached = speakCache.get(line);
      if (cached) {
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': cached.length, 'x-shelf-elf-cache': 'hit' });
        return res.end(cached);
      }
      let gateway;
      try {
        gateway = await deepgramGateway();
      } catch {
        return sendJson(res, 501, { error: 'Deepgram connector unreachable; client falls back to browser speech.' });
      }
      const response = await fetch(`${gateway}/v1/speak?model=${encodeURIComponent(TTS_MODEL)}&encoding=mp3`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: line }),
      });
      if (!response.ok) return sendJson(res, 502, { error: `Deepgram speak answered ${response.status}` });
      const audio = Buffer.from(await response.arrayBuffer());
      if (speakCache.size >= 200) speakCache.delete(speakCache.keys().next().value);
      speakCache.set(line, audio);
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': audio.length });
      return res.end(audio);
    }
    if (req.method === 'POST' && url.pathname === '/api/listen') {
      const audio = await readBody(req);
      if (!audio.length) return sendJson(res, 400, { error: 'audio body is required' });
      let gateway;
      try {
        gateway = await deepgramGateway();
      } catch {
        return sendJson(res, 501, { error: 'Deepgram connector unreachable; client falls back to browser speech.' });
      }
      const response = await fetch(
        `${gateway}/v1/listen?model=${encodeURIComponent(STT_MODEL)}&smart_format=true&punctuate=true` +
          DEMO_SHELF.map((b) => `&keyterm=${encodeURIComponent(b.title)}`).join(''),
        {
          method: 'POST',
          headers: { 'content-type': req.headers['content-type'] || 'audio/webm' },
          body: audio,
        }
      );
      if (!response.ok) return sendJson(res, 502, { error: `Deepgram listen answered ${response.status}` });
      const data = await response.json();
      const transcript =
        data?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
      return sendJson(res, 200, { transcript });
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (error) {
    return sendJson(res, 500, { error: String(error && error.message ? error.message : error) });
  }
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Shelf Elf listening on ${PORT}`);
  });
}

module.exports = { server, resolveTitle };
