// AHMAX - Netlify Function version of server.js
// Handles every /api/* route and serves generated/uploaded files from /uploads/*.
// Data (users, credits, chats, videos) lives in Netlify Blobs.
import crypto from 'node:crypto';
import { getStore } from '@netlify/blobs';

export const config = { path: ['/api/*', '/uploads/*'] };

// ---------- config ----------
const env = (k) => (globalThis.Netlify && Netlify.env ? Netlify.env.get(k) : process.env[k]);
const MAGIC_HOUR_API_KEY = () => env('MAGIC_HOUR_API_KEY');
const MAGIC_HOUR_API = 'https://api.magichour.ai';
const ADMIN_PASSWORD = () => env('ADMIN_PASSWORD') || '';
const DAILY_FREE_CREDITS = () => Number(env('DAILY_FREE_CREDITS')) || 200;
const VIDEO_COST = () => Number(env('VIDEO_COST')) || 25;
const CREDIT_TIMEZONE = () => env('CREDIT_TIMEZONE') || 'UTC';
const MAX_SIGNUPS_PER_IP = () => Number(env('MAX_SIGNUPS_PER_IP_PER_DAY')) || 3;
const MAX_UPLOAD = 5.5 * 1024 * 1024; // Netlify Functions accept ~6 MB request bodies

const STYLES = { cinematic: 1, anime: 1, realistic: 1, cartoon: 1, minimal: 1, neon: 1, ahmax: 1, none: 1 };
const ASPECTS = { vertical: 1, horizontal: 1, square: 1 };
const VOICES = { none: null, auto: 'auto' };

// ---------- storage (Netlify Blobs) ----------
const db = () => getStore({ name: 'ahmax', consistency: 'strong' });
const getJSON = async (key) => (await db().get(key, { type: 'json' })) || null;
const putJSON = (key, val) => db().setJSON(key, val);

const uid = () => crypto.randomBytes(6).toString('hex');
const now = () => new Date().toISOString();
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');

async function listKeys(prefix) {
  const out = await db().list({ prefix });
  return (out.blobs || []).map((b) => b.key);
}
async function listChats(userId) {
  const keys = await listKeys(`chats/${userId}/`);
  const chats = await Promise.all(keys.map((k) => getJSON(k)));
  return chats.filter(Boolean);
}
const chatKey = (userId, id) => `chats/${userId}/${id}`;
const getChat = (userId, id) => getJSON(chatKey(userId, id));
const saveChat = (c) => putJSON(chatKey(c.userId, c.id), c);
const saveUser = (u) => putJSON(`users/${u.id}`, u);

// ---------- http helpers ----------
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  });
async function readJson(req) {
  try { const t = await req.text(); return t ? JSON.parse(t) : {}; } catch { return {}; }
}
function clientIp(req) {
  return req.headers.get('x-nf-client-connection-ip')
    || String(req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'unknown';
}
const summary = (c) => {
  const last = c.messages[c.messages.length - 1];
  return {
    id: c.id, title: c.title, pinned: !!c.pinned, createdAt: c.createdAt, updatedAt: c.updatedAt,
    count: c.messages.length, preview: last ? last.text.slice(0, 80) : '',
  };
};

// ---------- users & credits ----------
const ID_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
async function newUserId() {
  for (;;) {
    let id = '';
    for (const b of crypto.randomBytes(6)) id += ID_CHARS[b % ID_CHARS.length];
    if (!(await getJSON(`users/${id}`))) return id;
  }
}
function today() {
  try { return new Date().toLocaleDateString('en-CA', { timeZone: CREDIT_TIMEZONE() }); }
  catch { return new Date().toISOString().slice(0, 10); }
}
function logTx(u, type, amount, note) {
  if (!Array.isArray(u.history)) u.history = [];
  u.history.push({ t: now(), type, amount, balance: u.credits, note: note || '' });
  if (u.history.length > 100) u.history.splice(0, u.history.length - 100);
}
function dailyRefill(u) {
  const d = today();
  if (u.lastRefill === d) return false;
  u.lastRefill = d;
  if (!u.free && u.credits < DAILY_FREE_CREDITS()) {
    const add = DAILY_FREE_CREDITS() - u.credits;
    u.credits = DAILY_FREE_CREDITS();
    logTx(u, 'daily', add, 'Daily free credits');
  }
  return true;
}
async function authUser(req) {
  const token = req.headers.get('x-user-token');
  if (!token) return null;
  const id = await db().get(`tokens/${sha(token)}`, { type: 'text' });
  if (!id) return null;
  const u = await getJSON(`users/${id}`);
  if (!u) return null;
  let dirty = dailyRefill(u);
  if (!u.lastSeen || Date.now() - Date.parse(u.lastSeen) > 30000) { u.lastSeen = now(); dirty = true; }
  if (dirty) await saveUser(u);
  return u;
}
const publicUser = (u) => ({
  id: u.id, name: u.name, credits: u.credits, free: !!u.free,
  cost: VIDEO_COST(), dailyCredits: DAILY_FREE_CREDITS(),
});
function refundVideo(u, v, why) {
  if (!v || !v.cost || v.refunded) return;
  v.refunded = true;
  u.credits += v.cost;
  u.totalSpent = Math.max(0, (u.totalSpent || 0) - v.cost);
  logTx(u, 'refund', v.cost, why || 'Video failed - credits returned');
}

// ---------- Magic Hour ----------
async function magicHourRequest(method, endpoint, body) {
  const key = MAGIC_HOUR_API_KEY();
  if (!key) throw new Error('MAGIC_HOUR_API_KEY is missing. Add it in Netlify > Site configuration > Environment variables, then redeploy.');
  const res = await fetch(MAGIC_HOUR_API + endpoint, {
    method,
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try { j = await res.json(); } catch {}
  if (!res.ok) {
    const message = j && (j.message || j.error);
    const code = j && j.code;
    const err = new Error(message || `Magic Hour API error (HTTP ${res.status})${code ? `: ${code}` : ''}`);
    err.status = res.status;
    throw err;
  }
  return j || {};
}

function magicHourPrompt(prompt, opts) {
  const styleDescriptions = {
    cinematic: 'cinematic, dramatic lighting, film-like composition',
    anime: 'high-quality anime animation, expressive characters, detailed backgrounds',
    realistic: 'photorealistic live-action, natural movement and lighting',
    cartoon: 'colorful animated cartoon, expressive character movement',
    minimal: 'minimalist flat 2D animation, clean shapes and smooth movement',
    neon: 'neon cyberpunk visual style, glowing lights and dynamic camera movement',
    ahmax: 'minimalist 2D stick figure animation on a pure black background, a simple white circular head, brown hoodie and white sneakers, consistent character design and clear body movement',
    none: 'natural cinematic visual style',
  };
  const key = opts.ahmaxMode ? 'ahmax' : (opts.style || 'cinematic');
  const style = styleDescriptions[key] || styleDescriptions.cinematic;
  const cleanPrompt = String(prompt || '').trim().replace(/\n{3,}/g, '\n\n');
  const audioNote = opts.voice && opts.voice !== 'none'
    ? ' Include suitable generated audio; include spoken dialogue only when the prompt describes dialogue.'
    : ' No narration or spoken dialogue; use only natural scene sound if appropriate.';
  const cameraNote = opts.motion === false
    ? ' Keep the camera steady while the subjects continue moving.'
    : ' Use natural camera movement and clear continuous subject motion.';
  return `${cleanPrompt}\n\nVisual direction: ${style}. Show active subjects and clear continuous motion. ${cameraNote} Do not show captions, subtitles, text, letters, logos or watermarks.${audioNote}`.slice(0, 2000);
}

async function startMagicHourVideo(prompt, opts) {
  const duration = Math.min(10, Math.max(3, Math.round(Number(opts.sceneSeconds) || 5)));
  const aspectRatio = opts.aspect === 'horizontal' ? '16:9' : opts.aspect === 'square' ? '1:1' : '9:16';
  const result = await magicHourRequest('POST', '/v1/text-to-video', {
    end_seconds: duration,
    aspect_ratio: aspectRatio,
    style: { prompt: magicHourPrompt(prompt, opts) },
    name: `AHMAX - ${String(prompt).slice(0, 48)}`,
    model: 'ltx-2.5',
    resolution: '480p',
    audio: !!(opts.voice && opts.voice !== 'none'),
  });
  if (!result.id) throw new Error('Magic Hour did not return a video project ID.');
  return { id: result.id, creditsCharged: result.credits_charged ?? null, duration };
}

async function saveMagicHourOutput(project) {
  const downloadUrl = project && project.downloads && project.downloads[0] && project.downloads[0].url;
  if (!downloadUrl) throw new Error('Magic Hour completed but did not return a downloadable MP4 URL.');
  const response = await fetch(downloadUrl);
  if (!response.ok) throw new Error(`Could not download the finished MP4 (HTTP ${response.status}).`);
  const bytes = await response.arrayBuffer();
  const filename = `magichour-${String(project.id).replace(/[^a-zA-Z0-9_-]/g, '')}.mp4`;
  await db().set(`files/${filename}`, bytes, { metadata: { contentType: 'video/mp4' } });
  return '/uploads/' + filename;
}

// ---------- file serving (/uploads/*) ----------
const SAFE_MIME = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.txt': 'text/plain; charset=utf-8', '.pdf': 'application/pdf',
};
const extOf = (n) => { const i = n.lastIndexOf('.'); return i === -1 ? '' : n.slice(i).toLowerCase(); };

async function serveFile(req, url) {
  const name = decodeURIComponent(url.pathname.split('/').pop() || '').replace(/[^\w.\-]/g, '');
  if (!name) return new Response('Not found', { status: 404 });
  const got = await db().getWithMetadata(`files/${name}`, { type: 'arrayBuffer' });
  if (!got || !got.data) return new Response('Not found', { status: 404 });
  const buf = new Uint8Array(got.data);
  const type = SAFE_MIME[extOf(name)] || 'application/octet-stream';
  const headers = {
    'Content-Type': type, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=86400',
  };
  if (type === 'application/octet-stream') headers['Content-Disposition'] = 'attachment';
  const range = req.headers.get('range');
  const m = range && range.match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    let start = m[1] ? parseInt(m[1], 10) : buf.length - parseInt(m[2], 10);
    let end = m[1] && m[2] ? parseInt(m[2], 10) : buf.length - 1;
    start = Math.max(0, start); end = Math.min(buf.length - 1, end);
    if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${buf.length}` } });
    return new Response(buf.slice(start, end + 1), {
      status: 206,
      headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(buf, { status: 200, headers: { ...headers, 'Content-Length': String(buf.length) } });
}

// ---------- admin ----------
const adminFails = new Map(); // best-effort brute-force guard (per function instance)
function adminAuth(req) {
  if (!ADMIN_PASSWORD()) return json({ error: 'ADMIN_PASSWORD is not set in Netlify environment variables.' }, 503);
  const ip = clientIp(req);
  const f = adminFails.get(ip);
  if (f && f.until > Date.now() && f.n >= 8) return json({ error: 'Too many wrong passwords. Try again in 10 minutes.' }, 429);
  const given = Buffer.from(sha(req.headers.get('x-admin-key') || ''));
  const want = Buffer.from(sha(ADMIN_PASSWORD()));
  if (!crypto.timingSafeEqual(given, want)) {
    const cur = f && f.until > Date.now() ? f : { n: 0 };
    adminFails.set(ip, { n: cur.n + 1, until: Date.now() + 10 * 60 * 1000 });
    return json({ error: 'Wrong admin password.' }, 401);
  }
  adminFails.delete(ip);
  return null;
}
function adminUserView(u, chats) {
  let videos = 0;
  for (const c of chats) for (const m of c.messages) if (m.video && m.video.status === 'done') videos++;
  return {
    id: u.id, name: u.name, credits: u.credits, free: !!u.free,
    createdAt: u.createdAt, lastSeen: u.lastSeen, videos, chats: chats.length,
    totalSpent: u.totalSpent || 0,
    history: (u.history || []).slice(-25).reverse(),
  };
}
async function handleAdmin(req, url) {
  const denied = adminAuth(req);
  if (denied) return denied;
  const p = url.pathname;
  const m = req.method;
  let r;
  if (p === '/api/admin/users' && m === 'GET') {
    const userKeys = await listKeys('users/');
    const users = (await Promise.all(userKeys.map((k) => getJSON(k)))).filter(Boolean);
    const allChats = (await Promise.all((await listKeys('chats/')).map((k) => getJSON(k)))).filter(Boolean);
    const byUser = new Map();
    for (const c of allChats) { if (!byUser.has(c.userId)) byUser.set(c.userId, []); byUser.get(c.userId).push(c); }
    const views = users.map((u) => adminUserView(u, byUser.get(u.id) || []));
    const todayIso = new Date().toISOString().slice(0, 10);
    const stats = {
      totalUsers: views.length,
      activeToday: users.filter((u) => u.lastSeen && u.lastSeen.slice(0, 10) === todayIso).length,
      totalVideos: views.reduce((a, u) => a + u.videos, 0),
      totalCredits: views.reduce((a, u) => a + u.credits, 0),
      day: today(),
    };
    return json({ settings: { videoCost: VIDEO_COST(), dailyCredits: DAILY_FREE_CREDITS(), timezone: CREDIT_TIMEZONE() }, stats, users: views });
  }
  if ((r = p.match(/^\/api\/admin\/users\/([A-Za-z0-9]+)\/credits$/)) && m === 'POST') {
    const u = await getJSON(`users/${r[1].toUpperCase()}`);
    if (!u) return json({ error: 'No user with that ID.' }, 404);
    const b = await readJson(req);
    const amount = Number(b.amount);
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1000000) {
      return json({ error: 'Enter a whole number of credits (use a minus sign to take credits away).' }, 400);
    }
    const before = u.credits;
    u.credits = Math.max(0, u.credits + amount);
    logTx(u, 'admin', u.credits - before, String(b.note || (amount > 0 ? 'Credits sent by admin' : 'Credits removed by admin')).slice(0, 80));
    await saveUser(u);
    return json(adminUserView(u, await listChats(u.id)));
  }
  if ((r = p.match(/^\/api\/admin\/users\/([A-Za-z0-9]+)\/free$/)) && m === 'POST') {
    const u = await getJSON(`users/${r[1].toUpperCase()}`);
    if (!u) return json({ error: 'No user with that ID.' }, 404);
    const b = await readJson(req);
    u.free = !!b.free;
    logTx(u, 'admin', 0, u.free ? 'Free mode turned ON by admin (no credits used)' : 'Free mode turned OFF by admin');
    await saveUser(u);
    return json(adminUserView(u, await listChats(u.id)));
  }
  return json({ error: 'Not found' }, 404);
}

// ---------- routes ----------
async function handleApi(req, url) {
  const p = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  let r;

  if (p === '/api/health' && m === 'GET') {
    return json({ ok: true, keyConfigured: !!MAGIC_HOUR_API_KEY(), provider: 'Magic Hour', realVideoEnabled: !!MAGIC_HOUR_API_KEY(), host: 'netlify' });
  }
  if (p === '/api/options' && m === 'GET') {
    return json({ styles: Object.keys(STYLES), aspects: Object.keys(ASPECTS), voices: Object.keys(VOICES) });
  }
  if (p === '/api/register' && m === 'POST') {
    const b = await readJson(req);
    const name = String(b.name || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (name.length < 2) return json({ error: 'Please enter your name (at least 2 letters).' }, 400);
    const ipHash = sha('ahmax-ip:' + clientIp(req)).slice(0, 16);
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    const times = ((await getJSON(`signups/${ipHash}`)) || []).filter((t) => t > dayAgo);
    if (times.length >= MAX_SIGNUPS_PER_IP()) {
      return json({ error: 'Too many accounts were created from this network today. Please try again tomorrow.' }, 429);
    }
    times.push(Date.now());
    await putJSON(`signups/${ipHash}`, times);
    const token = crypto.randomBytes(24).toString('hex');
    const u = {
      id: await newUserId(), name, tokenHash: sha(token), credits: DAILY_FREE_CREDITS(), free: false,
      createdAt: now(), lastSeen: now(), lastRefill: today(), totalSpent: 0, ipHash, history: [],
    };
    logTx(u, 'signup', DAILY_FREE_CREDITS(), 'Welcome credits');
    await saveUser(u);
    await db().set(`tokens/${u.tokenHash}`, u.id);
    return json({ ...publicUser(u), token }, 201);
  }

  if (p.startsWith('/api/admin/')) return handleAdmin(req, url);

  const user = await authUser(req);
  if (!user) return json({ error: 'Please enter your name to start.', code: 'no_user' }, 401);

  if (p === '/api/me' && m === 'GET') return json(publicUser(user));

  if (p === '/api/chats' && m === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase();
    let list = await listChats(user.id);
    if (q) {
      list = list.filter((c) => c.title.toLowerCase().includes(q) || c.messages.some((x) => x.text.toLowerCase().includes(q)));
    }
    list.sort((a, b) => (Number(!!b.pinned) - Number(!!a.pinned)) || b.updatedAt.localeCompare(a.updatedAt));
    return json(list.map(summary));
  }
  if (p === '/api/chats' && m === 'POST') {
    const c = { id: uid(), userId: user.id, title: 'New chat', pinned: false, createdAt: now(), updatedAt: now(), messages: [] };
    await saveChat(c);
    return json(summary(c), 201);
  }
  if (p === '/api/gallery' && m === 'GET') {
    const out = [];
    for (const c of await listChats(user.id)) for (const msg of c.messages) {
      if (msg.video && msg.video.status === 'done') {
        out.push({ chatId: c.id, chatTitle: c.title, messageId: msg.id, text: msg.text, video: msg.video, createdAt: msg.createdAt });
      }
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return json(out);
  }

  if (p === '/api/upload' && m === 'POST') {
    try {
      const name = (req.headers.get('x-filename') || 'file.bin').replace(/[^\w.\-]+/g, '_').slice(0, 80);
      const buf = await req.arrayBuffer();
      if (buf.byteLength > MAX_UPLOAD) return json({ error: 'File too large (max 5 MB on Netlify)' }, 413);
      const id = uid();
      const ext = extOf(name) || '.bin';
      const safe = id + ext;
      await db().set(`files/${safe}`, buf, { metadata: { contentType: SAFE_MIME[ext] || 'application/octet-stream' } });
      return json({ ok: true, id, name, url: '/uploads/' + safe, size: buf.byteLength });
    } catch (e) {
      return json({ error: e.message }, 400);
    }
  }

  if ((r = p.match(/^\/api\/chats\/([a-f0-9]+)$/))) {
    const c = await getChat(user.id, r[1]);
    if (!c) return json({ error: 'Chat not found' }, 404);
    if (m === 'GET') return json({ ...summary(c), messages: c.messages });
    if (m === 'PATCH') {
      const b = await readJson(req);
      if (typeof b.title === 'string' && b.title.trim()) c.title = b.title.trim().slice(0, 80);
      if (typeof b.pinned === 'boolean') c.pinned = b.pinned;
      c.updatedAt = now();
      await saveChat(c);
      return json(summary(c));
    }
    if (m === 'DELETE') {
      await db().delete(chatKey(user.id, c.id));
      return json({ ok: true });
    }
  }

  if ((r = p.match(/^\/api\/chats\/([a-f0-9]+)\/export$/)) && m === 'GET') {
    const c = await getChat(user.id, r[1]);
    if (!c) return json({ error: 'Chat not found' }, 404);
    return json(c);
  }

  if ((r = p.match(/^\/api\/chats\/([a-f0-9]+)\/generate$/)) && m === 'POST') {
    const c = await getChat(user.id, r[1]);
    if (!c) return json({ error: 'Chat not found' }, 404);
    if (!MAGIC_HOUR_API_KEY()) return json({ error: 'MAGIC_HOUR_API_KEY is missing. Add it in Netlify environment variables and redeploy.' }, 500);
    const b = await readJson(req);
    const prompt = String(b.prompt || '').trim();
    if (!prompt) return json({ error: 'Write a prompt first' }, 400);
    if (prompt.length > 3000) return json({ error: 'Prompt is too long (max 3000 characters)' }, 400);
    const attachments = Array.isArray(b.attachments) ? b.attachments.slice(0, 6) : [];

    const opts = {
      aspect: b.aspect in ASPECTS ? b.aspect : 'vertical',
      style: b.style in STYLES ? b.style : 'cinematic',
      voice: b.voice in VOICES ? b.voice : 'none',
      captions: false,
      sceneSeconds: b.sceneSeconds,
      motion: b.motion !== false,
      ahmaxMode: !!b.ahmaxMode,
    };
    if (opts.ahmaxMode) opts.style = 'ahmax';

    const cost = user.free ? 0 : VIDEO_COST();
    if (cost && user.credits < cost) {
      return json({ error: `Not enough credits - a video costs ${cost}, you have ${user.credits}.`, credits: user.credits }, 402);
    }
    if (cost) {
      user.credits -= cost;
      user.totalSpent = (user.totalSpent || 0) + cost;
      logTx(user, 'spend', -cost, 'Video: ' + prompt.slice(0, 40));
      await saveUser(user); // deduct before the slow API call
    }

    const userMsg = {
      id: uid(), role: 'user', text: prompt, createdAt: now(), options: opts,
      attachments: attachments.length ? attachments : undefined,
    };
    const botMsg = { id: uid(), role: 'assistant', text: prompt, createdAt: now(), video: { status: 'starting', options: opts, cost } };
    c.messages.push(userMsg, botMsg);
    if (c.title === 'New chat') c.title = prompt.slice(0, 40);
    c.updatedAt = now();
    try {
      const project = await startMagicHourVideo(prompt, opts);
      botMsg.video.provider = 'magichour';
      botMsg.video.projectId = project.id;
      botMsg.video.creditsCharged = project.creditsCharged;
      botMsg.video.duration = project.duration;
      botMsg.video.progress = 12;
      botMsg.video.status = 'generating';
    } catch (e) {
      botMsg.video.status = 'error';
      botMsg.video.error = e.message;
      refundVideo(user, botMsg.video, 'Video could not start - credits returned');
      await saveUser(user);
    }
    await saveChat(c);
    return json({ userMsg, botMsg, title: c.title, credits: user.credits });
  }

  if ((r = p.match(/^\/api\/chats\/([a-f0-9]+)\/messages\/([a-f0-9]+)\/status$/)) && m === 'GET') {
    const c = await getChat(user.id, r[1]);
    const msg = c && c.messages.find((x) => x.id === r[2]);
    if (!msg || !msg.video) return json({ error: 'Not found' }, 404);
    const v = msg.video;
    if (v.status === 'generating' && v.provider === 'magichour' && v.projectId) {
      let changed = false;
      try {
        const project = await magicHourRequest('GET', `/v1/video-projects/${encodeURIComponent(v.projectId)}`);
        if (project.status === 'complete') {
          v.url = await saveMagicHourOutput(project);
          v.status = 'done';
          v.duration = project.end_seconds || v.duration;
          v.creditsCharged = project.credits_charged ?? v.creditsCharged;
          v.progress = 100;
          changed = true;
        } else if (project.status === 'error' || project.status === 'canceled') {
          const detail = project.error && (project.error.message || project.error);
          v.status = 'error';
          v.error = typeof detail === 'string' ? detail : `Magic Hour job ${project.status}.`;
          refundVideo(user, v);
          await saveUser(user);
          changed = true;
        } else {
          v.progress = project.status === 'rendering' ? 65 : 25;
          v.providerStatus = project.status;
          changed = true;
        }
      } catch (e) {
        if (e.status && e.status >= 400 && e.status < 500) {
          v.status = 'error';
          v.error = e.message;
          refundVideo(user, v);
          await saveUser(user);
          changed = true;
        }
      }
      if (changed) await saveChat(c);
    }
    return json(msg);
  }

  if ((r = p.match(/^\/api\/chats\/([a-f0-9]+)\/messages\/([a-f0-9]+)$/)) && m === 'DELETE') {
    const c = await getChat(user.id, r[1]);
    if (!c) return json({ error: 'Not found' }, 404);
    c.messages = c.messages.filter((x) => x.id !== r[2]);
    await saveChat(c);
    return json({ ok: true });
  }

  if (p === '/api/clear' && m === 'POST') {
    const b = await readJson(req);
    const chats = await listChats(user.id);
    if (b.what === 'videos') {
      for (const c of chats) {
        c.messages = c.messages.filter((msg) => msg.role === 'user' || !msg.video);
        await saveChat(c);
      }
      return json({ ok: true });
    }
    if (b.what === 'chats') {
      for (const c of chats) await db().delete(chatKey(user.id, c.id));
      return json({ ok: true });
    }
    return json({ error: 'Unknown clear target' }, 400);
  }

  return json({ error: 'Not found' }, 404);
}

// ---------- entry point ----------
export default async (req) => {
  try {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/uploads/')) return await serveFile(req, url);
    return await handleApi(req, url);
  } catch (e) {
    return json({ error: e.message || 'Server error' }, 500);
  }
};
