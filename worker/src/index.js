/**
 * USCW API – Cloudflare Worker + D1
 *
 * Auth: email as username, PBKDF2-SHA256 (100k iterations, per-user salt), failed-attempt
 * lockout, 30-day random session tokens (only a SHA-256 hash is stored), email confirmation
 * and 1-hour password-reset links sent through the Brevo email API. `users.is_admin` = CEO.
 */

const enc = new TextEncoder();

const PBKDF2_ITERATIONS = 100000;      // Workers' PBKDF2 maximum
const SESSION_MS = 30 * 24 * 3600 * 1000;
const VERIFY_MS = 24 * 3600 * 1000;
const RESET_MS = 3600 * 1000;
const MAX_FAILED_LOGINS = 5;
const LOCK_MS = 15 * 60 * 1000;
const MAX_EMAILS_PER_ADDRESS_PER_HOUR = 3;
const MAX_EMAILS_PER_DAY = 250;        // global cap, under Brevo's free 300/day
const BAD_LOGIN = 'Incorrect email or password';
const DUMMY_SALT = '00112233445566778899aabbccddeeff'; // keeps timing similar for unknown emails

class HttpError extends Error {
  constructor(status, message, code, nextAt) { super(message); this.status = status; this.code = code; this.nextAt = nextAt; }
}

/* ---------------- crypto helpers ---------------- */
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const fromHex = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
function randHex(bytes) { const a = new Uint8Array(bytes); crypto.getRandomValues(a); return hex(a); }
async function sha256Hex(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
async function pbkdf2Hex(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(saltHex), iterations }, key, 256);
  return hex(bits);
}
// Stored as "<iterations>:<hex hash>" so the cost can be raised later. A bare hash (older accounts) means 100000.
async function hashPassword(password, saltHex) {
  return `${PBKDF2_ITERATIONS}:${await pbkdf2Hex(password, saltHex, PBKDF2_ITERATIONS)}`;
}
async function verifyPassword(password, stored, saltHex) {
  const parts = String(stored).split(':');
  const iterations = parts.length === 2 ? parseInt(parts[0], 10) : PBKDF2_ITERATIONS;
  const hashHex = parts.length === 2 ? parts[1] : parts[0];
  if (!iterations || !hashHex) return false;
  return timingSafeEqual(await pbkdf2Hex(password, saltHex, iterations), hashHex);
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* ---------------- http helpers ---------------- */
function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const h = { 'Vary': 'Origin' };
  if (origin && allowed.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
    h['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}
async function readJson(request, limit = 256 * 1024) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > limit) throw new HttpError(413, 'Request too large');
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw 0;
    return body;
  } catch { throw new HttpError(400, 'Invalid request body'); }
}

/* ---------------- validation helpers ---------------- */
function normEmail(v) {
  if (typeof v !== 'string') return null;
  const e = v.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(e)) return null;
  return e;
}
function checkPassword(p) {
  if (typeof p !== 'string' || p.length < 8 || p.length > 128)
    throw new HttpError(400, 'Password must be 8 to 128 characters long.');
}
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/* ---------------- email (Brevo transactional API over HTTPS) ---------------- */
async function sendEmail(env, { to, subject, text, html }) {
  if (!env.BREVO_API_KEY) {
    // Local development: no Brevo key, so print the message instead of sending it.
    console.log(`\n--- EMAIL (not sent: BREVO_API_KEY not set) ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n----------------------------------------------\n`);
    return;
  }
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', 'accept': 'application/json' },
    body: JSON.stringify({
      sender: { name: 'USCW', email: env.SENDER_EMAIL },
      to: [{ email: to }],
      subject, textContent: text, htmlContent: html
    })
  });
  if (!res.ok) throw new Error('Brevo send failed: ' + res.status + ' ' + (await res.text()).slice(0, 300));
}

function emailHtml(heading, intro, buttonLabel, link, footer) {
  return `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;border:1px solid #d3dbea;background:#ffffff;color:#0a1a3f">
<div style="background:#0a1f5c;color:#ffffff;padding:16px 28px;border-bottom:6px solid #c8102e;font-size:22px;font-weight:bold;letter-spacing:2px">&#9733; US<span style="color:#ff7b91">CW</span></div>
<div style="padding:28px"><h2 style="margin:0 0 12px;color:#0a1f5c">${heading}</h2><p style="line-height:1.5">${intro}</p>
<p style="margin:24px 0"><a href="${link}" style="background:#c8102e;color:#ffffff;padding:12px 22px;text-decoration:none;font-weight:bold;border-radius:4px;display:inline-block">${buttonLabel}</a></p>
<p style="font-size:13px;color:#56627f">Or paste this link into your browser:<br><a href="${link}" style="color:#1d4ed8;word-break:break-all">${link}</a></p>
<p style="font-size:13px;color:#56627f">${footer}</p></div></div>`;
}

// True when the global daily email cap has been reached.
async function dailyCapReached(env) {
  const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM email_log WHERE sent_at > ?').bind(Date.now() - 24 * 3600 * 1000).first();
  return !!r && r.n >= MAX_EMAILS_PER_DAY;
}
// Creates a single-use token. Returns null (silently) when an email limit is hit, so callers answer the same way every time.
async function issueEmailToken(env, userId, email, kind, ttl) {
  const now = Date.now();
  const per = await env.DB.prepare('SELECT COUNT(*) AS n FROM email_log WHERE email = ? AND sent_at > ?').bind(email, now - 3600 * 1000).first();
  if (per && per.n >= MAX_EMAILS_PER_ADDRESS_PER_HOUR) return null;
  if (await dailyCapReached(env)) return null;
  await env.DB.prepare('DELETE FROM email_tokens WHERE user_id = ? AND kind = ?').bind(userId, kind).run();
  const token = randHex(32);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO email_tokens (token_hash, user_id, kind, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(token), userId, kind, now + ttl),
    env.DB.prepare('INSERT INTO email_log (email, sent_at) VALUES (?, ?)').bind(email, now)
  ]);
  return token;
}
async function sendVerification(env, userId, email) {
  const token = await issueEmailToken(env, userId, email, 'verify', VERIFY_MS);
  if (!token) return;
  const link = `${env.SITE_URL}/#verify-${token}`;
  await sendEmail(env, {
    to: email, subject: 'Confirm your USCW account',
    text: `Welcome to United States Championship Wrestling!\n\nConfirm your email address to activate your account:\n${link}\n\nThis link is valid for 24 hours. If you didn't sign up, you can ignore this email.`,
    html: emailHtml('Welcome to USCW', 'Confirm your email address to activate your account and create your wrestler.', 'Confirm my email', link, 'This link is valid for 24 hours. If you didn\'t sign up, you can ignore this email.')
  });
}
async function sendReset(env, userId, email) {
  const token = await issueEmailToken(env, userId, email, 'reset', RESET_MS);
  if (!token) return;
  const link = `${env.SITE_URL}/#reset-${token}`;
  await sendEmail(env, {
    to: email, subject: 'Reset your USCW password',
    text: `Someone asked to reset the password for this USCW account.\n\nChoose a new password here (valid for 1 hour):\n${link}\n\nIf this wasn't you, you can ignore this email.`,
    html: emailHtml('Reset your password', 'Someone asked to reset the password for this USCW account. The link below is valid for 1 hour.', 'Choose a new password', link, 'If this wasn\'t you, you can ignore this email and your password will stay the same.')
  });
}

/* ---------------- sessions ---------------- */
async function createSession(env, userId) {
  const token = randHex(32);
  const now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(token), userId, now, now + SESSION_MS).run();
  return token;
}
async function getUser(request, env, required) {
  const m = (request.headers.get('Authorization') || '').match(/^Bearer ([a-f0-9]{64})$/);
  if (m) {
    const row = await env.DB.prepare(
      `SELECT u.id, u.email, u.is_admin FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`).bind(await sha256Hex(m[1]), Date.now()).first();
    if (row) return { id: row.id, email: row.email, isAdmin: !!row.is_admin, tokenHash: await sha256Hex(m[1]) };
  }
  if (required) throw new HttpError(401, 'Please log in.', 'auth');
  return null;
}
const publicUser = u => ({ id: u.id, email: u.email, isAdmin: !!u.isAdmin });

async function cleanup(env) {
  const now = Date.now();
  await ensureViews(env);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM show_views WHERE started_at < ?').bind(now - 3 * 24 * 3600 * 1000),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
    env.DB.prepare('DELETE FROM email_tokens WHERE expires_at < ?').bind(now),
    env.DB.prepare('DELETE FROM email_log WHERE sent_at < ?').bind(now - 2 * 24 * 3600 * 1000),
    env.DB.prepare('DELETE FROM login_attempts WHERE locked_until < ? AND updated_at < ?').bind(now, now - 24 * 3600 * 1000)
  ]);
}

/* ---------------- auth routes ---------------- */
async function register(request, env) {
  const body = await readJson(request);
  const email = normEmail(body.email);
  if (!email) throw new HttpError(400, 'Please enter a valid email address.');
  checkPassword(body.password);
  if (await dailyCapReached(env)) throw new HttpError(503, 'Sign-ups are paused for today. Please try again tomorrow.');
  const generic = json({ ok: true, message: 'Almost there! If that address can be registered, a confirmation email is on its way.' });

  const existing = await env.DB.prepare('SELECT id, email_verified FROM users WHERE email = ?').bind(email).first();
  if (existing) {  // never reveal that the account exists
    if (!existing.email_verified) await sendVerification(env, existing.id, email).catch(e => console.error(e));
    return generic;
  }
  const salt = randHex(16);
  const hash = await hashPassword(body.password, salt);
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO users (id, email, pw_hash, pw_salt, email_verified, is_admin, created_at) VALUES (?, ?, ?, ?, 0, 0, ?)')
    .bind(id, email, hash, salt, Date.now()).run();
  await sendVerification(env, id, email).catch(e => console.error(e));
  return generic;
}

async function resendVerification(request, env) {
  const body = await readJson(request);
  const email = normEmail(body.email);
  if (email) {
    const u = await env.DB.prepare('SELECT id, email_verified FROM users WHERE email = ?').bind(email).first();
    if (u && !u.email_verified) await sendVerification(env, u.id, email).catch(e => console.error(e));
  }
  return json({ ok: true, message: 'If that account needs confirming, a new email is on its way.' });
}

// Uses a link exactly once: the delete only succeeds for the first caller, so two simultaneous clicks can't both win.
async function consumeToken(env, token, kind) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare('SELECT user_id FROM email_tokens WHERE token_hash = ? AND kind = ? AND expires_at > ?')
    .bind(hash, kind, Date.now()).first();
  if (!row) return null;
  const del = await env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ?').bind(hash).run();
  if (del.meta && del.meta.changes === 0) return null;
  return { userId: row.user_id, hash };
}

async function verifyEmail(request, env) {
  const body = await readJson(request);
  const t = await consumeToken(env, body.token, 'verify');
  if (!t) throw new HttpError(400, 'This confirmation link is invalid or has expired. Log in to request a new one.');
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').bind(t.userId),
    env.DB.prepare('DELETE FROM email_tokens WHERE user_id = ? AND kind = ?').bind(t.userId, 'verify')
  ]);
  return json({ ok: true });
}

async function login(request, env) {
  const body = await readJson(request);
  const email = normEmail(body.email);
  const password = body.password;
  if (!email || typeof password !== 'string' || password.length < 1 || password.length > 128)
    throw new HttpError(401, BAD_LOGIN);

  const now = Date.now();
  const att = await env.DB.prepare('SELECT failed, locked_until FROM login_attempts WHERE email = ?').bind(email).first();
  if (att && att.locked_until > now)
    throw new HttpError(429, 'Too many failed attempts. Please wait a few minutes and try again.', 'locked');

  const user = await env.DB.prepare('SELECT id, email, pw_hash, pw_salt, email_verified, is_admin FROM users WHERE email = ?').bind(email).first();
  const ok = user
    ? await verifyPassword(password, user.pw_hash, user.pw_salt)
    : (await pbkdf2Hex(password, DUMMY_SALT, PBKDF2_ITERATIONS), false);   // same work, so timing doesn't reveal unknown emails

  if (!ok) {
    // a lock that has expired starts the count over
    const prior = att && !(att.locked_until && att.locked_until <= now) ? att.failed : 0;
    const failed = prior + 1;
    const lockedUntil = failed >= MAX_FAILED_LOGINS ? now + LOCK_MS : 0;
    await env.DB.prepare(
      `INSERT INTO login_attempts (email, failed, locked_until, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET failed = excluded.failed, locked_until = excluded.locked_until, updated_at = excluded.updated_at`)
      .bind(email, failed, lockedUntil, now).run();
    throw new HttpError(401, BAD_LOGIN);
  }
  if (!user.email_verified)
    throw new HttpError(403, 'Please confirm your email address first. Check your inbox for the confirmation link.', 'unverified');

  await env.DB.prepare('DELETE FROM login_attempts WHERE email = ?').bind(email).run();
  await cleanup(env);
  const token = await createSession(env, user.id);
  return json({ token, user: { id: user.id, email: user.email, isAdmin: !!user.is_admin } });
}

async function logout(request, env) {
  const user = await getUser(request, env, true);
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(user.tokenHash).run();
  return json({ ok: true });
}

async function forgot(request, env) {
  const body = await readJson(request);
  const email = normEmail(body.email);
  if (email) {
    const u = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
    if (u) await sendReset(env, u.id, email).catch(e => console.error(e));
  }
  return json({ ok: true, message: 'If an account exists for that address, a password reset email is on its way.' });
}

async function resetPassword(request, env) {
  const body = await readJson(request);
  checkPassword(body.password);
  const t = await consumeToken(env, body.token, 'reset');
  if (!t) throw new HttpError(400, 'This reset link is invalid or has expired. Please request a new one.');
  const salt = randHex(16);
  const hash = await hashPassword(body.password, salt);
  const u = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(t.userId).first();
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET pw_hash = ?, pw_salt = ?, email_verified = 1 WHERE id = ?').bind(hash, salt, t.userId),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(t.userId),            // sign out everywhere
    env.DB.prepare('DELETE FROM email_tokens WHERE user_id = ? AND kind = ?').bind(t.userId, 'reset'),
    env.DB.prepare('DELETE FROM login_attempts WHERE email = ?').bind(u ? u.email : '')
  ]);
  return json({ ok: true });
}

/* ---------------- wrestlers ---------------- */
const ALIGNMENTS = ['Face', 'Heel', 'Tweener'];
const MOVE_KEYS = ['strikes', 'grapples', 'submissions', 'aerial', 'signature'];

const MOVE_LABELS = { strikes: 'Strikes & Kicks', grapples: 'Slams, Suplexes & Power Moves', submissions: 'Submissions', aerial: 'High-Flying & Aerial', signature: 'Signature Moves & Taunts' };
const GENDERS = ['Male', 'Female', 'Non-binary'];
const STYLES = ['Powerhouse', 'High Flyer', 'Technician', 'Martial Artist'];
const MIN_MOVES = 15;
// An authority figure (General Manager, Commissioner...) is a non-competing character the CEO creates. It shares the wrestlers table.
function cleanAuthority(b, isNew) {
  const need = (v, label) => { if (!v) throw new HttpError(400, label + ' is required.'); return v; };
  const ringName = need(str(b.ringName, 60), 'Character name');
  const title = need(str(b.title, 60), 'Role / title');
  const personality = need(str(b.personality, 600), 'Personality / how they talk');
  const bio = need(str(b.bio, 4000), 'Biography');
  if (!ALIGNMENTS.includes(b.alignment)) throw new HttpError(400, 'Alignment is required.');
  const age = str(b.age, 10), weight = str(b.weight, 10);
  if (age && (!/^\d{2}$/.test(age) || +age < 16 || +age > 99)) throw new HttpError(400, 'Age must be a number from 16 to 99.');
  if (weight && (!/^\d{2,3}$/.test(weight) || +weight < 50 || +weight > 700)) throw new HttpError(400, 'Weight must be a number of pounds (50-700).');
  const ap = b.appearance && typeof b.appearance === 'object' ? b.appearance : {};
  const look = str(ap.look, 600), gear = str(ap.gear, 600);
  const gender = GENDERS.includes(b.gender) ? b.gender : '';
  if (isNew) {
    if (!gender) throw new HttpError(400, 'Gender is required.');
    if (!look) throw new HttpError(400, 'Describe their physical appearance.');
  }
  const former = b.formerWrestler === true;
  const out = {
    role: 'authority', title, personality, ringName, nickname: str(b.nickname, 80), realName: str(b.realName, 80),
    age, hometown: str(b.hometown, 80), height: str(b.height, 20), weight,
    alignment: b.alignment, bio, gender, appearance: { look, gear },
    theme: str(b.theme, 100), formerWrestler: former, wrestledAs: former ? str(b.wrestledAs, 80) : '',
    style: '', moves: {}, finisher: { name: '', desc: '' }
  };
  if (former) {
    const style = str(b.style, 60);
    if (style && !STYLES.includes(style)) throw new HttpError(400, 'Choose a wrestling style: ' + STYLES.join(', ') + '.');
    out.style = style;
    const inMoves = b.moves && typeof b.moves === 'object' ? b.moves : {};
    for (const k of MOVE_KEYS) out.moves[k] = (Array.isArray(inMoves[k]) ? inMoves[k] : []).map(m => str(m, 120)).filter(Boolean).slice(0, 60);
    const fin = b.finisher && typeof b.finisher === 'object' ? b.finisher : {};
    out.finisher = { name: str(fin.name, 80), desc: str(fin.desc, 600) };
  } else for (const k of MOVE_KEYS) out.moves[k] = [];
  return out;
}
function cleanWrestler(b, isNew, oldStyle = '') {
  const need = (v, label) => { if (!v) throw new HttpError(400, label + ' is required.'); return v; };
  const ringName = need(str(b.ringName, 60), 'Ring name');
  const nickname = str(b.nickname, 80);   // optional
  const realName = need(str(b.realName, 80), 'Your name');
  const hometown = need(str(b.hometown, 80), 'Hometown');
  const height = need(str(b.height, 20), 'Height');
  const weight = need(str(b.weight, 10), 'Weight');
  const age = need(str(b.age, 10), 'Age');
  if (!/^\d{2,3}$/.test(weight) || +weight < 50 || +weight > 700) throw new HttpError(400, 'Weight must be a number of pounds (50-700).');
  if (!/^\d{2}$/.test(age) || +age < 16 || +age > 99) throw new HttpError(400, 'Age must be a number from 16 to 99.');
  if (!ALIGNMENTS.includes(b.alignment)) throw new HttpError(400, 'Alignment is required.');
  const style = need(str(b.style, 60), 'Wrestling style');
  // One of the four styles; a style typed in before the drop-down existed can stay as it is until the player changes it.
  if (!STYLES.includes(style) && style !== oldStyle) throw new HttpError(400, 'Choose a wrestling style: ' + STYLES.join(', ') + '.');
  const theme = need(str(b.theme, 100), 'Entrance theme music');
  const bio = need(str(b.bio, 4000), 'Biography');
  const moves = {};
  const inMoves = b.moves && typeof b.moves === 'object' ? b.moves : {};
  for (const k of MOVE_KEYS) {
    moves[k] = (Array.isArray(inMoves[k]) ? inMoves[k] : []).map(m => str(m, 120)).filter(Boolean).slice(0, 60);
  }
  const totalMoves = MOVE_KEYS.reduce((n, k) => n + moves[k].length, 0);
  if (totalMoves < MIN_MOVES) throw new HttpError(400, 'Add at least ' + MIN_MOVES + ' moves in total across the five move boxes (you have ' + totalMoves + ').');
  // Appearance + gender are required on a new application; an existing wrestler can be edited without them.
  const ap = b.appearance && typeof b.appearance === 'object' ? b.appearance : {};
  const look = str(ap.look, 600), gear = str(ap.gear, 600);
  const gender = GENDERS.includes(b.gender) ? b.gender : '';
  if (isNew) {
    if (!gender) throw new HttpError(400, 'Gender is required.');
    if (!look) throw new HttpError(400, 'Describe your physical appearance.');
    if (!gear) throw new HttpError(400, 'Describe your ring gear.');
  }
  const fin = b.finisher && typeof b.finisher === 'object' ? b.finisher : {};
  const finName = need(str(fin.name, 80), 'Finisher name');
  const finDesc = need(str(fin.desc, 600), 'Finisher description');
  return {
    ringName, nickname, realName, age, hometown, height, weight,
    alignment: b.alignment, style, theme, bio,
    gender, appearance: { look, gear },
    moves, finisher: { name: finName, desc: finDesc }
  };
}
// Real name and move set are for the CEO and the wrestler's own player only; nobody else ever receives them.
const isUnapproved = r => { try { const st = JSON.parse(r.data).status; return st === 'pending' || st === 'declined'; } catch (_) { return false; } };
// Public talent tier for the Superstars filter: a Jobber (private level) is Development Talent, everyone else is Main Roster Talent.
// Only this two-way split is shared; the level itself stays CEO-only.
async function tierMap(env) {
  const m = {};
  try {
    await ensureStory(env);
    const { results } = await env.DB.prepare('SELECT id, data FROM wrestler_story').all();
    for (const r of results || []) { try { const lv = JSON.parse(r.data).level; m[r.id] = { tier: lv === 'jobber' ? 'Development' : 'Main Roster', rank: lv in LEVEL_RANK ? LEVEL_RANK[lv] : 1.5 }; } catch (_) { /* ignore */ } }
  } catch (_) { /* no story data yet: everyone is Main Roster */ }
  return m;
}
const wrestlerOut = (r, user, tiers = {}) => {
  const t = tiers[r.id] || {};
  // `order` is only a sort number for the home page (biggest stars first); the level itself stays private.
  const w = { id: r.id, ownerId: r.owner_id, ...JSON.parse(r.data), tier: t.tier || 'Main Roster', order: typeof t.rank === 'number' ? t.rank : 1.5 };
  if (w.role === 'authority') w.tier = 'Management';
  const full = user && (user.isAdmin || user.id === r.id || user.id === r.owner_id);
  if (!full) { w.realName = ''; w.moves = {}; w.appearance = {}; w.style = ''; w.personality = ''; if (w.finisher) w.finisher = { name: w.finisher.name || '' }; }   // the finisher description, style and appearance are only for the AI
  return w;
};

// The USCW broadcast and front-office staff. They are created once, in this order, and the CEO fills in their profiles.
// Only the CEO (Jason Adams) can be added to a segment; the rest are always part of the broadcast.
const STAFF = [
  { id: 'staff-jason', name: 'Jason Adams', title: 'CEO', gender: 'Male', align: 'Face', pickable: true,
    personality: 'The owner and CEO of USCW. Authoritative, brief and businesslike. He makes announcements and takes part in contract signings and authority angles, and never decides anything that was not given to him.',
    bio: 'Jason Adams is the Owner and CEO of United States Championship Wrestling.' },
  { id: 'staff-mike', name: 'Mike Johnson', title: 'Lead Announcer', gender: 'Male', align: 'Face',
    personality: 'Professional, precise, technical and serious. Names every move correctly, tries to stay impartial and gets exasperated with Earl. Wants every match fairly contested so the best man wins.',
    bio: 'Mike Johnson started his broadcasting career calling high school sports in Jackson, Mississippi. He moved on to become the sports director at WJTV for two years and hosted a morning sports show on local sports talk radio. When CEO Adams first started USCW, he took a chance on the local product and made him lead announcer. During USCW\'s down time, Johnson hosted a nationally syndicated sports radio show, but he is now back full time as the voice of USCW. MJ wants to see every match fairly contested, so the best man wins.' },
  { id: 'staff-earl', name: 'Earl Backwater', title: 'Color Commentator', gender: 'Male', align: 'Heel',
    personality: 'A shameless heel sympathizer who loves the heels and cannot stand the faces, and never hesitates to make his feelings known. Makes excuses for cheating and constantly argues with Mike. His words sometimes get him into hot water with the wrestlers, but nothing stops him from expressing his opinions.',
    bio: 'Earl Backwater started out as a DJ on a local Arkansas radio station. From there he moved on to color commentary for WFAC wrestling in Newport, Arkansas. After hearing his work, CEO Adams got in touch with Backwater about doing color commentary for USCW. Backwater loves heels, can\'t stand faces and never hesitates to make his feelings known. His words sometimes get him into hot water with the wrestlers, but nothing is going to stop him from expressing his opinions.' },
  { id: 'staff-cindy', name: 'Cindy Maxwell', title: 'Ring Announcer', gender: 'Female', align: 'Face',
    personality: 'Polished and formal. Introduces each competitor and announces the winner after the bell.',
    bio: 'Cindy Maxwell is the ring announcer for USCW. She introduces every competitor and announces every winner.' },
  { id: 'staff-jackie', name: "Jackie O'Sullivan", title: 'Reporter / Interviewer', gender: 'Female', align: 'Face',
    personality: 'Enthusiastic and upbeat in her interviews. A lifelong wrestling fan living her dream job. Warm but persistent, and pushes for real answers.',
    look: 'A beautiful woman.',
    bio: "Jackie O'Sullivan joined the USCW staff in 2004 as an interviewer. A lifelong wrestling fan, she is living her dream job, and her enthusiasm and upbeat energy come through in every interview." },
  { id: 'staff-paul', name: 'Paul Sandler', title: 'Reporter / Interviewer', gender: 'Male', align: 'Face',
    personality: 'Straight-laced, very prim and proper, and probing. Asks direct questions. Has no idea how to react when wrestlers poke fun at him, but always does his job to the best of his ability.',
    bio: 'Paul Sandler began his career as a local news anchor before catching on as the personal interviewer of wrestler RJ Souza. He first came to USCW in 2004 with Souza, and when Souza moved on, Sandler stayed. He is still an interviewer for USCW to this day. Very prim and proper, he has no idea how to react when the wrestlers poke fun at him, but he always does his job to the best of his ability.' }
];
let staffReady = false;
async function ensureStaff(env) {
  if (staffReady) return;
  const now = Date.now();
  const stmts = STAFF.map((x, i) => {
    const data = { role: 'authority', staff: true, staffOrder: i + 1, pickable: !!x.pickable, title: x.title, personality: x.personality,
      ringName: x.name, nickname: '', realName: '', age: '', hometown: '', height: '', weight: '', alignment: x.align, bio: x.bio, theme: '',
      gender: x.gender, appearance: { look: x.look || '', gear: '' }, formerWrestler: false, wrestledAs: '', style: '', moves: {}, finisher: { name: '', desc: '' } };
    return env.DB.prepare('INSERT OR IGNORE INTO wrestlers (id, owner_id, ring_name, data, created_at, updated_at) VALUES (?, NULL, ?, ?, ?, ?)').bind(x.id, x.name, JSON.stringify(data), now, now);
  });
  await env.DB.batch(stmts);
  staffReady = true;
}

async function wrestlerRoutes(request, env, id) {
  const method = request.method;
  if (method === 'GET') {
    const viewer = await getUser(request, env, false);
    if (id) {
      const r = await env.DB.prepare('SELECT * FROM wrestlers WHERE id = ?').bind(id).first();
      if (!r) throw new HttpError(404, 'Wrestler not found');
      if (isUnapproved(r) && !(viewer && (viewer.isAdmin || viewer.id === r.owner_id || viewer.id === r.id))) throw new HttpError(404, 'Wrestler not found');
      return json({ wrestler: wrestlerOut(r, viewer, await tierMap(env)) });
    }
    try { await ensureStaff(env); } catch (_) { /* the staff list fills in on the next load */ }
    const { results } = await env.DB.prepare('SELECT * FROM wrestlers ORDER BY ring_name COLLATE NOCASE').all();
    // Applications awaiting (or refused by) the CEO are not on the roster: the CEO sees all of them, a player only their own.
    const roster = results.filter(r => !isUnapproved(r));
    const apps = results.filter(r => isUnapproved(r) && viewer && (viewer.isAdmin || viewer.id === r.owner_id || viewer.id === r.id));
    const tiers = await tierMap(env);
    return json({ wrestlers: roster.map(r => wrestlerOut(r, viewer, tiers)), applications: apps.map(r => wrestlerOut(r, viewer, tiers)) });
  }
  const user = await getUser(request, env, true);
  if (!id) throw new HttpError(404, 'Not found');
  if (method === 'PUT') {
    if (id !== user.id && !user.isAdmin) throw new HttpError(403, 'You can only edit your own wrestler.');
    const now = Date.now();
    const existing = await env.DB.prepare('SELECT owner_id, data FROM wrestlers WHERE id = ?').bind(id).first();
    let oldStyle = ''; if (existing) { try { oldStyle = JSON.parse(existing.data).style || ''; } catch (_) { /* ignore */ } }
    const inBody = await readJson(request);
    let oldRole = ''; if (existing) { try { oldRole = JSON.parse(existing.data).role || ''; } catch (_) { /* ignore */ } }
    const wantsAuthority = inBody && inBody.role === 'authority';
    if ((wantsAuthority || oldRole === 'authority') && !user.isAdmin) throw new HttpError(403, 'Only the CEO can create or edit authority figures.');
    if (oldRole === 'authority' && !wantsAuthority) throw new HttpError(400, 'This character is an authority figure and cannot be turned into a wrestler.');
    if (wantsAuthority && existing && oldRole !== 'authority') throw new HttpError(400, 'A wrestler cannot be turned into an authority figure. Create a new character instead.');
    const data = wantsAuthority ? cleanAuthority(inBody, !existing) : cleanWrestler(inBody, !existing, oldStyle);
    // New player applications wait for the CEO. Edits keep the current status; a refused application goes back to pending when its owner revises it.
    if (data.role === 'authority') {   // the CEO's own character: never pending; core staff keep their order and picker flag
      if (existing) { try { const o = JSON.parse(existing.data); if (o.staff) { data.staff = true; data.staffOrder = o.staffOrder || 99; data.pickable = !!o.pickable; } else if (o.pickable === false) data.pickable = false; } catch (_) { /* ignore */ } }
    }
    else if (!existing) { if (!user.isAdmin) data.status = 'pending'; }
    else {
      let old = {}; try { old = JSON.parse(existing.data); } catch (_) { /* ignore */ }
      if (old.status === 'pending') data.status = 'pending';
      else if (old.status === 'declined') { data.status = user.isAdmin ? 'declined' : 'pending'; if (user.isAdmin && old.appNote) data.appNote = old.appNote; }
    }
    const owner = existing ? existing.owner_id : (id === user.id ? user.id : null);
    await env.DB.prepare(
      `INSERT INTO wrestlers (id, owner_id, ring_name, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET ring_name = excluded.ring_name, data = excluded.data, updated_at = excluded.updated_at`)
      .bind(id, owner, data.ringName, JSON.stringify(data), now, now).run();
    return json({ ok: true, id });
  }
  if (method === 'DELETE') {
    if (!user.isAdmin) throw new HttpError(403, 'Only the CEO can release a wrestler.');
    if (/^staff-/.test(id)) throw new HttpError(400, 'Core staff cannot be released.');
    const { results: titles } = await env.DB.prepare('SELECT id, holders FROM championships').all();
    await ensureStory(env); await ensureSubs(env);
    const stmts = [env.DB.prepare('DELETE FROM wrestlers WHERE id = ?').bind(id), env.DB.prepare('DELETE FROM wrestler_story WHERE id = ?').bind(id), env.DB.prepare('DELETE FROM submissions WHERE wrestler_id = ?').bind(id)];
    try { await ensurePortraits(env); stmts.push(env.DB.prepare('DELETE FROM portraits WHERE wrestler_id = ?').bind(id)); } catch (_) { /* optional */ }
    for (const t of titles) {
      if (JSON.parse(t.holders || '[]').includes(id))   // a released champion leaves the title vacant
        stmts.push(env.DB.prepare("UPDATE championships SET holders = '[]', since = '', won_at = '', updated_at = ? WHERE id = ?").bind(Date.now(), t.id));
    }
    await env.DB.batch(stmts);
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed');
}

/* ---------------- storylines (CEO only) ---------------- */
// Recent results, feuds and show notes per wrestler. Only the CEO can read or change these; the intro writer uses them.
// Upcoming matches are not stored here: the front end derives them from the published cards.
let storyReady = null;
function ensureStory(env) {
  if (!storyReady) {
    storyReady = env.DB.prepare('CREATE TABLE IF NOT EXISTS wrestler_story (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)')
      .run().catch(e => { storyReady = null; throw e; });
  }
  return storyReady;
}
const RESULTS = ['Win', 'Loss', 'Draw', 'No Contest'];
// Superstar Level: an insider ranking only the CEO sees. The AI is told how the announcers feel, never the label itself.
const LEVELS = ['jobber', 'lower', 'mid', 'star'];
const LEVEL_RANK = { jobber: 0, lower: 1, mid: 2, star: 3 };
// A superstar's praise depends on who is talking: Mike heaps it on Faces, Earl on Heels, both are fairly high on a Tweener.
function starAttitude(alignment) {
  const a = String(alignment || '').toLowerCase();
  const base = 'he is over with the fans and a natural contender for the World Heavyweight Championship';
  if (a === 'face') return `a big star: Mike Johnson heaps praise on him and regularly mentions what a big star he is; Earl Backwater does not praise him; ${base}`;
  if (a === 'heel') return `a big star: Earl Backwater heaps praise on him and regularly mentions what a big star he is; Mike Johnson acknowledges his star power fairly but does not gush, and calls out his dirty tactics; ${base}`;
  return `a big star: Mike Johnson and Earl Backwater both speak fairly highly of him as a star, without gushing; ${base}`;
}
const LEVEL_ATTITUDE = {
  jobber: 'Mike Johnson has a low opinion of him: he mentions his lack of success, expects him to lose and does not rate his abilities',
  lower: 'Mike Johnson is unsure about him: he is trying to prove himself or cannot quite get over the hump, and Mike may or may not believe he will ever win consistently',
  mid: 'Mike Johnson respects him as a competitor, occasionally praises his talent, and sees him as a contender for the United States Heavyweight or Tag Team titles',
  star: 'a big star: he is over with the fans and a natural contender for the World Heavyweight Championship'
};
// Words that must never reach the air.
const BANNED_ON_AIR = /\b(jobbers?|lower[\s-]?card|mid[\s-]?card(?:ers?)?|upper[\s-]?card|card level|superstar[\s-]?(?:level|tier)|star[\s-]?level|enhancement talent|(?:do|does|doing|did)\s+the\s+job|put\s+(?:him|them)\s+over)\b/i;
const isoDate = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');
const list = (v, n) => (Array.isArray(v) ? v : []).slice(0, n).map(x => (x && typeof x === 'object' ? x : {}));
const sid = x => (typeof x.id === 'string' && ID_RE.test(x.id) ? x.id : randHex(6));
function cleanStory(b) {
  return {
    results: list(b.results, 40).map(x => ({
      id: sid(x), date: isoDate(x.date), show: str(x.show, 100), opponent: str(x.opponent, 100),
      result: RESULTS.includes(x.result) ? x.result : 'Win', how: str(x.how, 200)
    })).filter(x => x.opponent),
    feuds: list(b.feuds, 20).map(x => ({
      id: sid(x), with: str(x.with, 100), reason: str(x.reason, 300)
    })).filter(x => x.with),
    notes: list(b.notes, 60).map(x => ({
      id: sid(x), date: isoDate(x.date), show: str(x.show, 100), text: str(x.text, 600)
    })).filter(x => x.text),
    level: LEVELS.includes(b.level) ? b.level : ''
  };
}
const emptyStory = () => ({ results: [], feuds: [], notes: [], level: '' });
async function loadStory(env, id) {
  const r = await env.DB.prepare('SELECT data FROM wrestler_story WHERE id = ?').bind(id).first();
  if (!r) return emptyStory();
  try { return cleanStory(JSON.parse(r.data)); } catch (_) { return emptyStory(); }
}
async function saveStoryRow(env, id, data) {
  await env.DB.prepare(
    `INSERT INTO wrestler_story (id, data, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
    .bind(id, JSON.stringify(data), Date.now()).run();
}
// A feud is always on both wrestlers: adding, editing or removing it on one page does the same on the other.
async function mirrorFeuds(env, id, oldFeuds, newFeuds) {
  const changed = {};
  const targets = new Set([...oldFeuds, ...newFeuds].map(f => f.with));
  for (const x of targets) {
    if (x === id) continue;
    const w = await env.DB.prepare('SELECT id FROM wrestlers WHERE id = ?').bind(x).first();
    if (!w) continue;
    const mine = newFeuds.find(f => f.with === x), was = oldFeuds.find(f => f.with === x);
    const theirs = await loadStory(env, x);
    let dirty = false;
    if (mine) {
      const t = theirs.feuds.find(y => y.with === id);
      if (!t) { if (theirs.feuds.length < 20) { theirs.feuds.push({ id: mine.id, with: id, reason: mine.reason }); dirty = true; } }
      else if ((!was || was.reason !== mine.reason) && t.reason !== mine.reason) { t.reason = mine.reason; dirty = true; }
    } else if (was) {
      const n = theirs.feuds.filter(y => y.with !== id);
      if (n.length !== theirs.feuds.length) { theirs.feuds = n; dirty = true; }
    }
    if (dirty) { await saveStoryRow(env, x, theirs); changed[x] = theirs; }
  }
  return changed;
}
// One-time catch-up: any feud that exists on only one wrestler is copied to the other (never overwriting a reason already there).
async function backfillFeuds(env, stories) {
  const { results } = await env.DB.prepare('SELECT id FROM wrestlers').all();
  const real = new Set(results.map(r => r.id));
  const dirty = new Set();
  for (const [a, st] of Object.entries(stories)) {
    for (const f of st.feuds || []) {
      if (!real.has(f.with) || f.with === a) continue;
      const other = stories[f.with] || (stories[f.with] = emptyStory());
      other.feuds = other.feuds || [];
      if (!other.feuds.some(y => y.with === a) && other.feuds.length < 20) { other.feuds.push({ id: f.id, with: a, reason: f.reason || '' }); dirty.add(f.with); }
    }
  }
  for (const x of dirty) await saveStoryRow(env, x, cleanStory(stories[x]));
}
/* ---------------- wrestler applications (CEO approval) ---------------- */
async function applicationRoutes(request, env, id) {
  const user = await getUser(request, env, true);
  if (!user.isAdmin) throw new HttpError(403, 'Only the CEO can review applications.');
  if (request.method !== 'PUT') throw new HttpError(405, 'Method not allowed');
  const r = await env.DB.prepare('SELECT * FROM wrestlers WHERE id = ?').bind(id).first();
  if (!r) throw new HttpError(404, 'Application not found');
  const b = await readJson(request);
  const w = JSON.parse(r.data);
  if (b.decision === 'approve') { delete w.status; delete w.appNote; }
  else if (b.decision === 'decline') { w.status = 'declined'; w.appNote = str(b.note, 500); }
  else throw new HttpError(400, 'Choose approve or decline.');
  await env.DB.prepare('UPDATE wrestlers SET data = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(w), Date.now(), id).run();
  return json({ ok: true });
}
/* ---------------- AI wrestler image (Gemini), one per player per 24 hours ---------------- */
// The prompt Jason wrote. Only appearance, ring gear, gender, height and weight ever go into it: no names, age, hometown or email.
const IMAGE_PROMPT = (look, gear, gender, height, weight, authority) =>
  `Create a professional quality image of ${authority ? 'a wrestling company authority figure (a manager or executive, not in a ring)' : 'a professional wrestler'}. Here is their description: ${look.replace(/[.\s]+$/, '')}. ${gear.replace(/[.\s]+$/, '')}. They are ${gender}, ${height} tall and weigh ${weight} pounds.`;
// Cloudflare Workers AI (the default provider). It makes a square picture, so the page centre-crops it to portrait shape.
const CF_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const IMAGE_FRAMING = 'Full-length vertical portrait of one wrestler standing in the centre of the frame, facing the camera, head to boots visible with space on both sides, plain dark studio background, no text.';
const IMAGE_COOLDOWN_MS = 24 * 3600 * 1000;
let portraitGenReady = null;
function ensurePortraitGen(env) {
  if (!portraitGenReady) {
    portraitGenReady = env.DB.prepare('CREATE TABLE IF NOT EXISTS portrait_gen (user_id TEXT PRIMARY KEY, last_at INTEGER NOT NULL DEFAULT 0)').run()
      .catch(e => { portraitGenReady = null; throw e; });
  }
  return portraitGenReady;
}
async function portraitGenerate(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed');
  const user = await getUser(request, env, true);
  const provider = String(env.IMAGE_PROVIDER || 'cloudflare').trim().toLowerCase() === 'gemini' ? 'gemini' : 'cloudflare';
  if (provider === 'gemini' ? !env.GEMINI_API_KEY : !env.AI) throw new HttpError(503, 'Image generation is not set up yet.' + (user.isAdmin ? (provider === 'gemini' ? ' (Add the GEMINI_API_KEY secret.)' : ' (Add a Workers AI binding named AI to the Worker, or set IMAGE_PROVIDER to gemini.)') : ''));
  const b = await readJson(request, 20 * 1024);
  const look = str(b.look, 600), gear = str(b.gear, 600), height = str(b.height, 20), weight = str(b.weight, 10);
  const authority = b.role === 'authority';
  const gender = GENDERS.includes(b.gender) ? b.gender : '';
  if (!look || (!gear && !authority) || !gender || !height || !/^\d{2,3}$/.test(weight)) throw new HttpError(400, 'Fill in appearance, ring gear, gender, height and weight first.');
  await ensurePortraitGen(env);
  const now = Date.now();
  let prev = 0;
  if (!user.isAdmin) {
    await env.DB.prepare('INSERT OR IGNORE INTO portrait_gen (user_id, last_at) VALUES (?, 0)').bind(user.id).run();
    const row = await env.DB.prepare('SELECT last_at FROM portrait_gen WHERE user_id = ?').bind(user.id).first();
    prev = row ? row.last_at : 0;
    // Claim the slot atomically so two quick clicks cannot both go through.
    const claim = await env.DB.prepare('UPDATE portrait_gen SET last_at = ? WHERE user_id = ? AND last_at <= ?').bind(now, user.id, now - IMAGE_COOLDOWN_MS).run();
    if (!(claim.meta && claim.meta.changes > 0)) {
      throw new HttpError(429, 'You can generate one image every 24 hours.', undefined, prev + IMAGE_COOLDOWN_MS);
    }
  }
  const refund = () => user.isAdmin ? null : env.DB.prepare('UPDATE portrait_gen SET last_at = ? WHERE user_id = ?').bind(prev, user.id).run();
  if (provider === 'cloudflare') {
    let out;
    try {
      const prompt = (IMAGE_PROMPT(look, gear, gender, height, weight, authority) + ' ' + (authority ? IMAGE_FRAMING.replace('one wrestler', 'one person') : IMAGE_FRAMING)).slice(0, 2048);
      out = await Promise.race([
        env.AI.run(CF_IMAGE_MODEL, { prompt, steps: 6 }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 70000))
      ]);
    } catch (e) {
      await refund();
      const msg = String((e && e.message) || e || '');
      console.log('image gen failed (cloudflare)', msg.slice(0, 300));
      const detail = user.isAdmin ? ` (Cloudflare said: ${msg.replace(/\s+/g, ' ').slice(0, 220) || 'no message'})` : '';
      if (msg === 'timeout') throw new HttpError(504, 'The image service took too long. Try again in a moment.');
      if (/daily free allocation|neurons|429|rate limit|too many/i.test(msg)) throw new HttpError(503, 'Image generation has reached its limit for today. Try again tomorrow.' + detail);
      if (/nsfw|flagged|safety|moderat/i.test(msg)) throw new HttpError(422, 'The image service could not make a picture from that description. Adjust the appearance or ring gear and try again.' + detail);
      throw new HttpError(502, 'The image service had a problem. Try again in a moment.' + detail);
    }
    let b64 = '';
    try {
      if (out && typeof out.image === 'string') b64 = out.image;
      else if (out instanceof ReadableStream || out instanceof ArrayBuffer || ArrayBuffer.isView(out)) {
        const buf = out instanceof ReadableStream ? await new Response(out).arrayBuffer() : (ArrayBuffer.isView(out) ? out.buffer : out);
        let bin = ''; const u8 = new Uint8Array(buf);
        for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        b64 = btoa(bin);
      }
    } catch (e) { b64 = ''; }
    if (!b64) {
      await refund();
      console.log('image gen: cloudflare returned no image');
      throw new HttpError(502, 'The image service had a problem. Try again in a moment.' + (user.isAdmin ? ' (Cloudflare returned no image.)' : ''));
    }
    return json({ image: b64, mime: 'image/jpeg', nextAt: user.isAdmin ? 0 : now + IMAGE_COOLDOWN_MS });
  }
  // If the first model name is not found (404), try the preview name once.
  const models = [env.GEMINI_MODEL_IMAGE || 'gemini-3.1-flash-image'];
  if (!env.GEMINI_MODEL_IMAGE) models.push('gemini-3.1-flash-image-preview');
  let res, data, img = null;
  for (const model of models) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 70000);
    try {
      res = await fetch(`${env.GEMINI_BASE_URL || GEMINI_BASE}${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: IMAGE_PROMPT(look, gear, gender, height, weight, authority) }] }],
          generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '9:16' } }
        })
      });
      data = await res.json().catch(() => ({}));
    } catch (e) {
      await refund();
      throw new HttpError(504, 'The image service took too long. Try again in a moment.');
    } finally { clearTimeout(timer); }
    img = null;
    for (const c of (data.candidates || [])) for (const p of ((c.content || {}).parts || [])) {
      const d = p.inlineData || p.inline_data;
      if (d && d.data) { img = { data: d.data, mime: d.mimeType || d.mime_type || 'image/png' }; break; }
    }
    if (img || res.status !== 404) break;
  }
  if (!res.ok || !img) {
    await refund();      // nothing came back, so it does not use up their one try
    const why = (data && data.error && data.error.message) || (data && data.promptFeedback && data.promptFeedback.blockReason) || ((data.candidates || [])[0] || {}).finishReason || '';
    console.log('image gen failed', res.status, String(why).slice(0, 300));
    const detail = user.isAdmin ? ` (Google said ${res.status}: ${String(why).replace(/\s+/g, ' ').slice(0, 220) || 'no message'})` : '';
    if (res.ok || res.status === 400) throw new HttpError(422, 'The image service could not make a picture from that description. Adjust the appearance or ring gear and try again.' + detail);
    throw new HttpError(502, 'The image service had a problem. Try again in a moment.' + detail);
  }
  return json({ image: img.data, mime: img.mime, nextAt: user.isAdmin ? 0 : now + IMAGE_COOLDOWN_MS });
}
/* ---------------- wrestler portraits (player submissions with CEO approval) ---------------- */
// One row per wrestler: the approved portrait (cur_*) and at most one pending submission (pend_*). Stored as small base64 WebP/JPEG/PNG.
let portraitsReady = null;
function ensurePortraits(env) {
  if (!portraitsReady) {
    portraitsReady = env.DB.prepare(`CREATE TABLE IF NOT EXISTS portraits (wrestler_id TEXT PRIMARY KEY, cur_data TEXT NOT NULL DEFAULT '', cur_type TEXT NOT NULL DEFAULT '', cur_ver INTEGER NOT NULL DEFAULT 0, pend_data TEXT NOT NULL DEFAULT '', pend_type TEXT NOT NULL DEFAULT '', pend_at INTEGER NOT NULL DEFAULT 0, pend_seen INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL DEFAULT '', day_start INTEGER NOT NULL DEFAULT 0, day_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`).run()
      .catch(e => { portraitsReady = null; throw e; });
  }
  return portraitsReady;
}
const MAX_PORTRAIT_B64 = 300000;          // about 220 KB of image
const PORTRAITS_PER_DAY = 5;
function imageKind(b) {
  if (b.length > 12 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
  if (b.length > 12 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return '';
}
function b64Bytes(t) { const bin = atob(t); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
function imageResponse(data, type, cache) {
  return new Response(b64Bytes(data), { status: 200, headers: { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' } });
}
async function portraitList(request, env) {
  const user = await getUser(request, env, false);
  await ensurePortraits(env);
  const { results } = await env.DB.prepare("SELECT wrestler_id, cur_ver, pend_at, pend_seen, outcome, note, (pend_data != '') AS has_pend FROM portraits").all();
  const out = { versions: {}, mine: null, pending: [], genNextAt: 0 };
  if (user && !user.isAdmin) { try { await ensurePortraitGen(env); const g = await env.DB.prepare('SELECT last_at FROM portrait_gen WHERE user_id = ?').bind(user.id).first(); if (g && g.last_at) out.genNextAt = g.last_at + IMAGE_COOLDOWN_MS; } catch (_) { /* optional */ } }
  for (const r of results) {
    if (r.cur_ver > 0) out.versions[r.wrestler_id] = r.cur_ver;
    if (user && r.wrestler_id === user.id) out.mine = { pending: !!r.has_pend, at: r.pend_at, outcome: r.outcome, note: r.note };
    if (user && user.isAdmin && r.has_pend) out.pending.push({ id: r.wrestler_id, at: r.pend_at, seen: !!r.pend_seen });
  }
  return json(out);
}
async function portraitRoutes(request, env, wid, sub) {
  const method = request.method;
  await ensurePortraits(env);
  if (method === 'GET') {
    if (!sub) {
      const r = await env.DB.prepare("SELECT cur_data, cur_type FROM portraits WHERE wrestler_id = ? AND cur_data != ''").bind(wid).first();
      if (!r) throw new HttpError(404, 'No portrait');
      return imageResponse(r.cur_data, r.cur_type, 'public, max-age=31536000, immutable');   // the page adds ?v=<version>, so a new portrait gets a new URL
    }
    const user = await getUser(request, env, true);
    if (!user.isAdmin && user.id !== wid) throw new HttpError(403, 'Not allowed.');
    const r = await env.DB.prepare("SELECT pend_data, pend_type FROM portraits WHERE wrestler_id = ? AND pend_data != ''").bind(wid).first();
    if (!r) throw new HttpError(404, 'Nothing pending');
    return imageResponse(r.pend_data, r.pend_type, 'private, no-store');
  }
  const user = await getUser(request, env, true);
  const w = await env.DB.prepare('SELECT id FROM wrestlers WHERE id = ?').bind(wid).first();
  if (!w) throw new HttpError(404, 'Wrestler not found');
  const now = Date.now();
  await env.DB.prepare('INSERT OR IGNORE INTO portraits (wrestler_id, updated_at) VALUES (?, ?)').bind(wid, now).run();
  const row = await env.DB.prepare('SELECT * FROM portraits WHERE wrestler_id = ?').bind(wid).first();
  if (method === 'POST' && !sub) {
    if (!user.isAdmin && user.id !== wid) throw new HttpError(403, 'You can only submit a portrait for your own wrestler.');
    const b = await readJson(request, 420 * 1024);
    let data = typeof b.data === 'string' ? b.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '') : '';
    if (!data || data.length > MAX_PORTRAIT_B64) throw new HttpError(413, 'That image is too big. Choose a smaller one.');
    let bytes; try { bytes = b64Bytes(data); } catch (_) { throw new HttpError(400, 'That image could not be read.'); }
    const type = imageKind(bytes);
    if (!type) throw new HttpError(400, 'Use a JPG, PNG or WebP image.');
    if (user.isAdmin) {   // the CEO's own upload applies immediately
      await env.DB.prepare("UPDATE portraits SET cur_data = ?, cur_type = ?, cur_ver = ?, pend_data = '', pend_type = '', pend_at = 0, outcome = '', note = '', updated_at = ? WHERE wrestler_id = ?").bind(data, type, now, now, wid).run();
      return json({ ok: true, applied: true, version: now });
    }
    const fresh = now - row.day_start < 86400000;
    if (fresh && row.day_count >= PORTRAITS_PER_DAY) throw new HttpError(429, `You can submit ${PORTRAITS_PER_DAY} portraits a day. Try again tomorrow.`);
    await env.DB.prepare("UPDATE portraits SET pend_data = ?, pend_type = ?, pend_at = ?, pend_seen = 0, outcome = 'pending', note = '', day_start = ?, day_count = ?, updated_at = ? WHERE wrestler_id = ?")
      .bind(data, type, now, fresh ? row.day_start : now, fresh ? row.day_count + 1 : 1, now, wid).run();
    return json({ ok: true, applied: false });
  }
  if (method === 'PUT' && !sub) {
    if (!user.isAdmin) throw new HttpError(403, 'Only the CEO can review portraits.');
    const b = await readJson(request, 4 * 1024);
    const note = str(b.note, 300);
    if (!row.pend_data) throw new HttpError(409, 'There is nothing waiting for this wrestler.');
    if (b.action === 'approve') {
      await env.DB.prepare("UPDATE portraits SET cur_data = pend_data, cur_type = pend_type, cur_ver = ?, pend_data = '', pend_type = '', pend_at = 0, outcome = 'approved', note = ?, updated_at = ? WHERE wrestler_id = ?").bind(now, note, now, wid).run();
      return json({ ok: true, version: now });
    }
    if (b.action === 'reject') {
      await env.DB.prepare("UPDATE portraits SET pend_data = '', pend_type = '', pend_at = 0, outcome = 'rejected', note = ?, updated_at = ? WHERE wrestler_id = ?").bind(note, now, wid).run();
      return json({ ok: true });
    }
    throw new HttpError(400, 'Unknown action');
  }
  if (method === 'DELETE' && sub === 'pending') {
    if (!user.isAdmin && user.id !== wid) throw new HttpError(403, 'Not allowed.');
    await env.DB.prepare("UPDATE portraits SET pend_data = '', pend_type = '', pend_at = 0, outcome = '', note = '', updated_at = ? WHERE wrestler_id = ?").bind(now, wid).run();
    return json({ ok: true });
  }
  if (method === 'DELETE' && !sub) {
    if (!user.isAdmin) throw new HttpError(403, 'Only the CEO can remove an approved portrait.');
    await env.DB.prepare("UPDATE portraits SET cur_data = '', cur_type = '', cur_ver = 0, outcome = '', note = '', updated_at = ? WHERE wrestler_id = ?").bind(now, wid).run();
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed');
}
async function portraitsSeen(request, env) {
  const user = await getUser(request, env, true);
  if (!user.isAdmin) throw new HttpError(403, 'CEO only.');
  await ensurePortraits(env);
  await env.DB.prepare("UPDATE portraits SET pend_seen = 1 WHERE pend_data != ''").run();
  return json({ ok: true });
}

/* ---------------- recorded match results ---------------- */
// One row per wrestler per match, filled in automatically once a published show's release time has passed. Never trimmed.
let resultsReady = null;
function ensureResults(env) {
  if (!resultsReady) {
    resultsReady = env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS match_results (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, seg_id TEXT NOT NULL, wrestler_id TEXT NOT NULL, date TEXT NOT NULL DEFAULT '', show TEXT NOT NULL DEFAULT '', result TEXT NOT NULL, opponent TEXT NOT NULL DEFAULT '', opp_ids TEXT NOT NULL DEFAULT '[]', finish TEXT NOT NULL DEFAULT '', locked INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`),
      env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_mr_key ON match_results(event_id, seg_id, wrestler_id)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_mr_w ON match_results(wrestler_id, date)')
    ]).catch(e => { resultsReady = null; throw e; });
  }
  return resultsReady;
}
let lastResultSync = 0;
// Catch up: record results for every published show whose release time has passed. Edited or deleted rows are never overwritten.
async function syncResults(env, force) {
  await ensureResults(env);
  if (!force && Date.now() - lastResultSync < 30000) return;
  lastResultSync = Date.now();
  try {
    const now = Date.now();
    const { results: evs } = await env.DB.prepare('SELECT id, title, date, data FROM events WHERE published = 1').all();
    const { results: ws } = await env.DB.prepare('SELECT id, data FROM wrestlers').all();
    const names = {}; for (const r of ws) { try { names[r.id] = JSON.parse(r.data).ringName; } catch (_) { /* skip */ } }
    const { results: existing } = await env.DB.prepare('SELECT * FROM match_results').all();
    const keyOf = (e, g, w) => `${e}|${g}|${w}`;
    const byKey = new Map(existing.map(r => [keyOf(r.event_id, r.seg_id, r.wrestler_id), r]));
    const want = new Set(), stmts = [];
    const ins = env.DB.prepare('INSERT OR IGNORE INTO match_results (event_id, seg_id, wrestler_id, date, show, result, opponent, opp_ids, finish, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const upd = env.DB.prepare('UPDATE match_results SET date = ?, show = ?, result = ?, opponent = ?, opp_ids = ?, finish = ?, updated_at = ? WHERE id = ?');
    for (const ev of evs) {
      let data; try { data = JSON.parse(ev.data); } catch (_) { continue; }
      const rel = releaseAt({ ...data, date: ev.date });
      if (!rel || rel > now) continue;
      for (const seg of data.segments || []) {
        if (seg.type !== 'match' || !seg.result) continue;
        const sides = Array.isArray(seg.sides) ? seg.sides : [];
        if (sides.filter(x => Array.isArray(x) && x.length).length < 2) continue;
        const win = seg.result.winner;
        if (!Number.isInteger(win) || win < -1 || win >= sides.length || (win >= 0 && !(sides[win] || []).length)) continue;
        const finish = str(seg.result.finish, 300);
        sides.forEach((side, i) => {
          if (!Array.isArray(side)) return;
          const oppIds = sides.filter((_, j) => j !== i).flat().filter(w => names[w]);
          if (!oppIds.length) return;
          const opponent = oppIds.map(w => names[w]).join(' & ');
          const result = win === -1 ? 'Draw' : i === win ? 'Win' : 'Loss';
          for (const w of side) {
            if (!names[w]) continue;
            const k = keyOf(ev.id, seg.id, w); want.add(k);
            const row = byKey.get(k), oppJson = JSON.stringify(oppIds);
            if (!row) stmts.push(ins.bind(ev.id, seg.id, w, ev.date || '', str(ev.title, 100), result, str(opponent, 200), oppJson, finish, now));
            else if (!row.locked && !row.deleted && (row.result !== result || row.opponent !== str(opponent, 200) || row.opp_ids !== oppJson || row.finish !== finish || row.date !== (ev.date || '') || row.show !== str(ev.title, 100)))
              stmts.push(upd.bind(ev.date || '', str(ev.title, 100), result, str(opponent, 200), oppJson, finish, now, row.id));
          }
        });
      }
    }
    const del = env.DB.prepare('DELETE FROM match_results WHERE id = ?');
    for (const r of existing) if (!want.has(keyOf(r.event_id, r.seg_id, r.wrestler_id)) && (!r.locked || r.deleted)) stmts.push(del.bind(r.id));
    for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
  } catch (e) { lastResultSync = 0; console.error('result sync failed', e && e.message); }
}
const resultOut = r => ({ id: r.id, w: r.wrestler_id, event: r.event_id, seg: r.seg_id, date: r.date, show: r.show, result: r.result, opponent: r.opponent, opp: (() => { try { return JSON.parse(r.opp_ids); } catch (_) { return []; } })(), finish: r.finish, locked: !!r.locked });
// Earlier meetings between two sides, newest first (at most 5), for the announcers.
async function meetingsBetween(env, sideA, sideB, beforeDate, exceptEvent) {
  if (!sideA.length || !sideB.length) return [];
  const { results } = await env.DB.prepare(`SELECT * FROM match_results WHERE deleted = 0 AND wrestler_id IN (${sideA.map(() => '?').join(',')}) ORDER BY date DESC, id DESC LIMIT 300`).bind(...sideA).all();
  const B = new Set(sideB), seen = new Set(), out = [];
  for (const r of results) {
    if (exceptEvent && r.event_id === exceptEvent) continue;
    if (beforeDate && r.date > beforeDate) continue;
    const opp = resultOut(r).opp;
    if (!opp.some(x => B.has(x))) continue;
    const k = r.event_id + '|' + r.seg_id; if (seen.has(k)) continue; seen.add(k);
    out.push(r); if (out.length >= 5) break;
  }
  return out;
}
function meetingLine(r, nameOf) {
  const verb = r.result === 'Win' ? 'beat' : r.result === 'Loss' ? 'lost to' : 'drew with';
  return `${nameOf(r.wrestler_id)} ${verb} ${r.opponent}${r.finish ? ` (${String(r.finish).slice(0, 120)})` : ''} on ${r.show || 'a show'}${r.date ? `, ${r.date}` : ''}`;
}
async function meetingLines(env, sides, beforeDate, exceptEvent, nameOf) {
  const real = sides.filter(x => x.length), seen = new Set(), lines = [];
  for (let i = 0; i < real.length; i++) for (let j = i + 1; j < real.length; j++) {
    for (const r of await meetingsBetween(env, real[i], real[j], beforeDate, exceptEvent)) {
      const k = r.event_id + '|' + r.seg_id; if (seen.has(k)) continue; seen.add(k); lines.push([r.date, meetingLine(r, nameOf)]);
    }
  }
  return lines.sort((a, b) => (b[0] || '').localeCompare(a[0] || '')).slice(0, 5).map(x => x[1]);
}
async function resultRoutes(request, env, rid) {
  const user = await getUser(request, env, true);
  if (!user.isAdmin) throw new HttpError(403, 'Results are for the CEO only.');
  await ensureResults(env);
  const id = parseInt(rid, 10);
  const row = id ? await env.DB.prepare('SELECT * FROM match_results WHERE id = ?').bind(id).first() : null;
  if (!row) throw new HttpError(404, 'Result not found');
  if (request.method === 'DELETE') {
    await env.DB.prepare('UPDATE match_results SET deleted = 1, locked = 1, updated_at = ? WHERE id = ?').bind(Date.now(), id).run();
    return json({ ok: true });
  }
  if (request.method === 'PUT') {
    const b = await readJson(request, 4 * 1024);
    const result = RESULTS.includes(b.result) ? b.result : row.result;
    await env.DB.prepare('UPDATE match_results SET result = ?, opponent = ?, finish = ?, locked = 1, updated_at = ? WHERE id = ?')
      .bind(result, str(b.opponent, 200) || row.opponent, str(b.finish, 300), Date.now(), id).run();
    return json({ ok: true, row: resultOut(await env.DB.prepare('SELECT * FROM match_results WHERE id = ?').bind(id).first()) });
  }
  throw new HttpError(405, 'Method not allowed');
}

async function storyRoutes(request, env, id) {
  const user = await getUser(request, env, true);
  if (!user.isAdmin) throw new HttpError(403, 'Storylines are for the CEO only.');
  await ensureStory(env);
  if (request.method === 'GET' && !id) {
    const { results } = await env.DB.prepare('SELECT id, data FROM wrestler_story').all();
    const stories = {};
    for (const r of results) { try { stories[r.id] = JSON.parse(r.data); } catch (_) { /* skip bad row */ } }
    try { await backfillFeuds(env, stories); } catch (_) { /* best effort */ }
    await syncResults(env);
    const { results: hist } = await env.DB.prepare('SELECT * FROM match_results WHERE deleted = 0 ORDER BY date DESC, id DESC LIMIT 3000').all();
    return json({ stories, history: hist.map(resultOut) });
  }
  if (request.method === 'PUT' && id) {
    const w = await env.DB.prepare('SELECT id FROM wrestlers WHERE id = ?').bind(id).first();
    if (!w) throw new HttpError(404, 'Wrestler not found');
    const data = cleanStory(await readJson(request, 100 * 1024));
    const before = await loadStory(env, id);
    await saveStoryRow(env, id, data);
    const others = await mirrorFeuds(env, id, before.feuds, data.feuds);
    return json({ ok: true, id, others });
  }
  throw new HttpError(405, 'Method not allowed');
}

/* ---------------- events ---------------- */
const SEG_TYPES = ['show_intro', 'match', 'promo', 'backstage', 'angle', 'ceremony', 'other'];
// Sound cues the show script may trigger (the audio files themselves are added later).
const CUE_RE = /^(intro_music|bell|pyro|crowd_pop|crowd_pop_big|crowd_boo|crowd_chant|mat_slam|pin_count|chair_shot|entrance:[A-Za-z0-9_-]{1,40})$/;
const MAX_BEATS = 120, MAX_BEAT_CHARS = 1200, MAX_SCRIPT_CHARS = 150000;
// The CEO's "What happens" / notes text for a segment (a pasted player promo can be long).
const MAX_DESC_CHARS = 12000;
// Target length for a drafted segment: its minutes, but never shorter than a long brief needs (beats add announcer and action lines).
const segWords = seg => Math.min(4000, Math.max(seg.length * 200, Math.round(String(seg.desc || '').split(/\s+/).filter(Boolean).length * 1.6)));
const cleanLength = (v, type) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(30, n) : (type === 'match' ? 6 : type === 'show_intro' ? 4 : 3);
};
const cleanBeats = beats => (Array.isArray(beats) ? beats : []).slice(0, MAX_BEATS).map(b => {
  b = b && typeof b === 'object' ? b : {};
  const pause = Math.round(Number(b.pause));
  return {
    text: str(b.text, MAX_BEAT_CHARS),
    pause: Number.isFinite(pause) ? Math.max(0, Math.min(30, pause)) : 0,
    cue: typeof b.cue === 'string' && CUE_RE.test(b.cue) ? b.cue : ''
  };
}).filter(b => b.text || b.cue);

function cleanEvent(b) {
  const title = str(b.title, 100);
  if (!title) throw new HttpError(400, 'Give the show a title.');
  const date = str(b.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Pick a valid date for the show.');
  const time = str(b.time, 5);
  if (time && !/^\d{2}:\d{2}$/.test(time)) throw new HttpError(400, 'Invalid start time.');
  const segments = (Array.isArray(b.segments) ? b.segments : []).slice(0, 40).map(s => {
    s = s && typeof s === 'object' ? s : {};
    const sides = (Array.isArray(s.sides) ? s.sides : []).slice(0, 8)
      .map(side => (Array.isArray(side) ? side : []).filter(w => typeof w === 'string' && ID_RE.test(w)).slice(0, 8));
    return {
      id: typeof s.id === 'string' && ID_RE.test(s.id) ? s.id : randHex(6),
      type: SEG_TYPES.includes(s.type) ? s.type : 'other',
      title: str(s.title, 100), stip: str(s.stip, 100), desc: str(s.desc, MAX_DESC_CHARS), sides,
      length: cleanLength(s.length, SEG_TYPES.includes(s.type) ? s.type : 'other'),
      beats: cleanBeats(s.beats),
      sub: typeof s.sub === 'string' && ID_RE.test(s.sub) ? s.sub : '',
      result: (SEG_TYPES.includes(s.type) && s.type === 'match' && s.result && typeof s.result === 'object')
        ? { winner: Number.isInteger(s.result.winner) && s.result.winner >= -1 && s.result.winner < sides.length ? s.result.winner : null, finish: str(s.result.finish, 300) }
        : null
    };
  });
  // Only one Show Intro per show, and it always opens the show.
  const ix = segments.findIndex(s => s.type === 'show_intro');
  if (ix >= 0) {
    const intro = segments[ix];
    for (let i = segments.length - 1; i >= 0; i--) if (segments[i].type === 'show_intro') segments.splice(i, 1);
    segments.unshift(intro);
  }
  if (segments.reduce((n, s) => n + s.beats.reduce((m, b) => m + b.text.length, 0), 0) > MAX_SCRIPT_CHARS)
    throw new HttpError(400, 'That show script is too long. Shorten some segments.');
  return {
    title, date, time, tz: str(b.tz, 10), venue: str(b.venue, 100), city: str(b.city, 100),
    notes: str(b.notes, 2000), published: !!b.published, ple: !!b.ple, segments
  };
}
// Non-match segments (promos, backstage, angles…) are surprises: only the CEO ever receives them.
const eventOut = (r, admin) => {
  const e = { id: r.id, ...JSON.parse(r.data), title: r.title, date: r.date, published: !!r.published };
  e.hasScript = (e.segments || []).some(s => Array.isArray(s.beats) && s.beats.length > 0);
  e.releaseAt = releaseAt(e);
  if (!admin) {
    // The script text is never sent to the public here; it is released a little at a time while a viewer watches the show.
    e.segments = (e.segments || []).filter(s => s.type === 'match')
      .map(({ beats, result, sub, ...s }) => ({ ...s, scripted: Array.isArray(beats) && beats.length > 0 }));
  }
  return e;
};

/* ---------------- live show script ---------------- */
// Viewers start the show themselves. The Worker only hands out text once enough time has passed since they pressed
// Start, so nobody can read ahead. Pacing comes from the text itself (about 200 words a minute) plus the CEO's pauses.
const TZ_MAP = {
  ET: 'America/New_York', EST: 'America/New_York', EDT: 'America/New_York',
  CT: 'America/Chicago', CST: 'America/Chicago', CDT: 'America/Chicago',
  MT: 'America/Denver', MST: 'America/Denver', MDT: 'America/Denver',
  PT: 'America/Los_Angeles', PST: 'America/Los_Angeles', PDT: 'America/Los_Angeles'
};
function tzName(tz) {
  const k = String(tz || '').trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (TZ_MAP[k]) return TZ_MAP[k];
  try { new Intl.DateTimeFormat('en-US', { timeZone: String(tz).trim() }); return String(tz).trim(); } catch { /* fall through */ }
  return 'America/New_York';
}
// The moment (ms since 1970) a wall-clock date and time occurs in a time zone.
function zonedToUtc(date, time, tz) {
  const [y, mo, d] = date.split('-').map(Number);
  const [hh, mi] = (time || '00:00').split(':').map(Number);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  const offsetAt = t => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - t;
  };
  const guess = Date.UTC(y, mo - 1, d, hh, mi);
  return guess - offsetAt(guess - offsetAt(guess));
}
function releaseAt(e) {
  try { return zonedToUtc(e.date, e.time, tzName(e.tz)); } catch { return 0; }
}
const REVEAL_WPS = 3.3, BREATH = 0.25, SEG_GAP = 4;   // must match the watch page
function buildTimeline(data) {
  const beats = []; let t = 0, first = true;
  for (const s of data.segments || []) {
    const list = (s.beats || []).filter(b => b.text || b.cue);
    if (!list.length) continue;
    if (!first) t += SEG_GAP;
    first = false;
    // The winner's theme plays when the winner is announced: the last beat that names a winner, else the last beat of the match.
    let winIdx = -1, winId = '';
    const wside = s.type === 'match' && s.result && Number.isInteger(s.result.winner) && s.result.winner >= 0 ? (s.sides || [])[s.result.winner] : null;
    if (wside && wside[0]) {
      winId = String(wside[0]);
      for (let k = list.length - 1; k >= 0 && winIdx < 0; k--) if (/\b(winner|wins|victorious|victory|new\b.{0,25}champion)\b/i.test(list[k].text || '')) winIdx = k;
      if (winIdx < 0) for (let k = list.length - 1; k >= 0; k--) if ((list[k].text || '').trim() && !/^[\s.1-4]+$/.test(list[k].text)) { winIdx = k; break; }
    }
    list.forEach((b, j) => {
      const words = (b.text.match(/\S+/g) || []).length;
      const nums = /^[\s.1-4]+$/.test(b.text) ? b.text.match(/[1-4]/g) : null;   // a pin count: one second per number, the 2 of a kickout hangs about half a second
      const dur = (nums ? (nums.length - 1) + (nums[nums.length - 1] === '2' ? 0.5 : 0.1) : Math.max(1.5, words / REVEAL_WPS) + (b.text.match(/[.!?][”"')\]]*(?=\s)/g) || []).length * BREATH) + (b.pause || 0);
      beats.push({
        t, dur, text: b.text, cue: b.cue || '', pause: b.pause || 0, win: j === winIdx ? winId : '',
        seg: j === 0 ? { id: s.id, type: s.type, title: s.title || '', stip: s.stip || '', sides: s.sides || [], length: s.length } : null
      });
      t += dur;
    });
  }
  return { beats, total: t };
}
let viewsReady = null;
function ensureViews(env) {
  if (!viewsReady) {
    viewsReady = env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS show_views (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, started_at INTEGER NOT NULL, speed INTEGER NOT NULL DEFAULT 1)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_show_views_started ON show_views(started_at)')
    ]).catch(e => { viewsReady = null; throw e; });
  }
  return viewsReady;
}
async function loadWatchable(env, id, admin) {
  const r = await env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(id).first();
  if (!r || (!r.published && !admin)) throw new HttpError(404, 'Show not found');
  return { r, data: JSON.parse(r.data) };
}
async function watchStart(request, env, id) {
  await ensureViews(env);
  const user = await getUser(request, env, false);
  const admin = !!(user && user.isAdmin);
  const { data } = await loadWatchable(env, id, admin);
  const tl = buildTimeline(data);
  if (!tl.beats.length) throw new HttpError(404, 'This show has no live text yet.');
  if (!admin && Date.now() < releaseAt(data)) throw new HttpError(403, 'The show isn’t live yet. Come back at show time!', 'notlive');
  let body = {}; try { body = await request.json(); } catch { /* no body */ }
  const speed = admin ? Math.max(1, Math.min(20, Math.round(Number(body && body.speed)) || 1)) : 1;
  const view = randHex(12), now = Date.now();
  await env.DB.prepare('INSERT INTO show_views (id, event_id, started_at, speed) VALUES (?, ?, ?, ?)').bind(view, id, now, speed).run();
  return json({ view, speed, total: tl.beats.length, duration: Math.round(tl.total / speed) });
}
async function watchScript(request, env, id) {
  await ensureViews(env);
  const url = new URL(request.url);
  const view = url.searchParams.get('view') || '';
  if (!/^[a-f0-9]{24}$/.test(view)) throw new HttpError(400, 'Missing view.');
  const after = Math.max(0, parseInt(url.searchParams.get('after') || '0', 10) || 0);
  const user = await getUser(request, env, false);
  const admin = !!(user && user.isAdmin);
  const v = await env.DB.prepare('SELECT * FROM show_views WHERE id = ? AND event_id = ?').bind(view, id).first();
  if (!v) throw new HttpError(404, 'That viewing has expired. Start the show again.', 'noview');
  const { data } = await loadWatchable(env, id, admin);
  const tl = buildTimeline(data);
  const elapsed = (Date.now() - v.started_at) / 1000 * v.speed;
  const due = []; let nextIn = null;
  tl.beats.forEach((b, i) => {
    if (b.t <= elapsed) { if (i >= after) due.push({ i, text: b.text, cue: b.cue, win: b.win || '', pause: b.pause, dur: b.dur, seg: b.seg }); }
    else if (nextIn === null) nextIn = (b.t - elapsed) / v.speed;
  });
  return json({ beats: due, total: tl.beats.length, nextIn, speed: v.speed, done: nextIn === null });
}

async function eventRoutes(request, env, id, sub) {
  if (sub === 'watch' && request.method === 'POST') return watchStart(request, env, id);
  if (sub === 'script' && request.method === 'GET') return watchScript(request, env, id);
  if (sub) throw new HttpError(404, 'Not found');
  const method = request.method;
  if (method === 'GET') {
    const user = await getUser(request, env, false);
    const admin = !!(user && user.isAdmin);
    if (id) {
      const r = await env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(id).first();
      if (!r || (!r.published && !admin)) throw new HttpError(404, 'Event not found');
      return json({ event: eventOut(r, admin) });
    }
    const q = admin ? 'SELECT * FROM events ORDER BY date DESC' : 'SELECT * FROM events WHERE published = 1 ORDER BY date DESC';
    const { results } = await env.DB.prepare(q).all();
    return json({ events: results.map(r => eventOut(r, admin)) });
  }
  const user = await getUser(request, env, true);
  if (!user.isAdmin) throw new HttpError(403, 'Only the CEO can manage events.');
  if (!id) throw new HttpError(404, 'Not found');
  if (method === 'PUT') {
    const data = cleanEvent(await readJson(request, 700 * 1024));
    await env.DB.prepare(
      `INSERT INTO events (id, title, date, published, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, date = excluded.date, published = excluded.published,
         data = excluded.data, updated_at = excluded.updated_at`)
      .bind(id, data.title, data.date, data.published ? 1 : 0, JSON.stringify(data), Date.now()).run();
    // Player submissions the CEO added to this card become "used".
    const used = [...new Set(data.segments.map(s => s.sub).filter(Boolean))];
    if (used.length) {
      await ensureSubs(env);
      await env.DB.batch(used.map(x => env.DB.prepare("UPDATE submissions SET status = 'used', used_event = ?, seen = 1, updated_at = ? WHERE id = ? AND status IN ('pending', 'approved')").bind(id, Date.now(), x)));
    }
    return json({ ok: true, id });
  }
  if (method === 'DELETE') {
    await env.DB.prepare('DELETE FROM events WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed');
}

/* ---------------- Superstar Hub: player segment submissions ---------------- */
// A player sends ideas or finished text for their wrestler; only that player and the CEO ever see them. The CEO approves,
// declines, replies, and adds approved ones to a card (which marks them used when the show is saved).
let subsReady = null;
function ensureSubs(env) {
  if (!subsReady) {
    subsReady = env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS submissions (
        id TEXT PRIMARY KEY, wrestler_id TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT 'idea',
        body TEXT NOT NULL, involved TEXT NOT NULL DEFAULT '[]', event_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
        seen INTEGER NOT NULL DEFAULT 0, ceo_note TEXT NOT NULL DEFAULT '', used_event TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_submissions_wrestler ON submissions(wrestler_id, created_at)')
    ]).catch(e => { subsReady = null; throw e; });
  }
  return subsReady;
}
const SUB_TYPES = ['promo', 'backstage', 'angle', 'other'];
const SUB_STATUS = ['pending', 'approved', 'declined', 'used'];
const MAX_OPEN_SUBS = 3, MAX_SUB_BODY = MAX_DESC_CHARS;
const subOut = r => ({
  id: r.id, wrestlerId: r.wrestler_id, type: r.type, title: r.title, mode: r.mode, body: r.body,
  involved: JSON.parse(r.involved || '[]'), eventId: r.event_id, status: r.status, seen: !!r.seen,
  note: r.ceo_note, usedEvent: r.used_event, createdAt: r.created_at, updatedAt: r.updated_at
});
function cleanSub(b) {
  const type = SUB_TYPES.includes(b.type) ? b.type : null;
  if (!type) throw new HttpError(400, 'Pick what kind of segment this is.');
  const body = str(b.body, MAX_SUB_BODY);
  if (!body) throw new HttpError(400, 'Write your idea or text first.');
  return {
    type, body, title: str(b.title, 100), mode: b.mode === 'text' ? 'text' : 'idea',
    involved: [...new Set((Array.isArray(b.involved) ? b.involved : []).filter(w => typeof w === 'string' && ID_RE.test(w)))].slice(0, 6),
    eventId: typeof b.eventId === 'string' && ID_RE.test(b.eventId) ? b.eventId : ''
  };
}
async function submissionRoutes(request, env, id) {
  const user = await getUser(request, env, true);
  await ensureSubs(env);
  const method = request.method;
  if (method === 'GET' && !id) {
    const q = user.isAdmin
      ? env.DB.prepare('SELECT * FROM submissions ORDER BY created_at DESC LIMIT 300')
      : env.DB.prepare('SELECT * FROM submissions WHERE wrestler_id = ? ORDER BY created_at DESC LIMIT 100').bind(user.id);
    const { results } = await q.all();
    return json({ submissions: results.map(subOut) });
  }
  if (method === 'POST' && id === 'seen') {
    if (!user.isAdmin) throw new HttpError(403, 'Only the CEO can do that.');
    const b = await readJson(request);
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter(x => typeof x === 'string' && ID_RE.test(x)).slice(0, 100);
    if (ids.length) await env.DB.batch(ids.map(x => env.DB.prepare('UPDATE submissions SET seen = 1 WHERE id = ?').bind(x)));
    return json({ ok: true });
  }
  if (method === 'POST' && !id) {
    const w = await env.DB.prepare('SELECT id, data FROM wrestlers WHERE id = ?').bind(user.id).first();
    if (!w) throw new HttpError(400, 'Create your wrestler first.');
    if (isUnapproved(w)) throw new HttpError(403, 'Your Superstar Hub unlocks once the CEO approves your contract.');
    const d = cleanSub(await readJson(request));
    const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM submissions WHERE wrestler_id = ? AND status = 'pending'").bind(user.id).first();
    if (open && open.n >= MAX_OPEN_SUBS)
      throw new HttpError(409, `You already have ${MAX_OPEN_SUBS} submissions waiting. Wait for the CEO to respond, or withdraw one.`);
    const now = Date.now(), nid = randHex(8);
    await env.DB.prepare(
      `INSERT INTO submissions (id, wrestler_id, type, title, mode, body, involved, event_id, status, seen, ceo_note, used_event, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, '', '', ?, ?)`)
      .bind(nid, user.id, d.type, d.title, d.mode, d.body, JSON.stringify(d.involved), d.eventId, now, now).run();
    return json({ ok: true, id: nid });
  }
  if (!id) throw new HttpError(404, 'Not found');
  const row = await env.DB.prepare('SELECT * FROM submissions WHERE id = ?').bind(id).first();
  if (!row || (!user.isAdmin && row.wrestler_id !== user.id)) throw new HttpError(404, 'Submission not found');
  if (method === 'PUT') {
    const b = await readJson(request);
    const now = Date.now();
    if (user.isAdmin) {
      const status = SUB_STATUS.includes(b.status) ? b.status : row.status;
      const note = typeof b.note === 'string' ? str(b.note, 1000) : row.ceo_note;
      await env.DB.prepare('UPDATE submissions SET status = ?, ceo_note = ?, seen = 1, updated_at = ? WHERE id = ?').bind(status, note, now, id).run();
      return json({ ok: true, id });
    }
    if (row.status !== 'pending') throw new HttpError(409, 'The CEO has already responded to this one, so it can no longer be edited.');
    const d = cleanSub(b);
    await env.DB.prepare(
      'UPDATE submissions SET type = ?, title = ?, mode = ?, body = ?, involved = ?, event_id = ?, seen = 0, updated_at = ? WHERE id = ?')
      .bind(d.type, d.title, d.mode, d.body, JSON.stringify(d.involved), d.eventId, now, id).run();
    return json({ ok: true, id });
  }
  if (method === 'DELETE') {
    if (!user.isAdmin && row.status !== 'pending') throw new HttpError(409, 'The CEO has already responded to this one.');
    await env.DB.prepare('DELETE FROM submissions WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed');
}

/* ---------------- AI writer (Google Gemini) ---------------- */

// The CEO's "Draft with AI" buttons call this. The key lives in the Worker secret GEMINI_API_KEY and never reaches the browser.
// Only ring names, styles, moves, bios, storyline facts and card details are sent to Google; never real names or accounts.
// Model ids are kept here so a changed name is a one-line fix (or set GEMINI_MODEL_MAIN / GEMINI_MODEL_LITE as variables).
const GEMINI_MODEL_MAIN = 'gemini-3.8-flash';        // intro, promos, backstage, angles, main event (about 20 free requests a day)
const GEMINI_MODEL_LITE = 'gemini-3.5-flash-lite';   // undercard matches (about 500 free requests a day)
const GEMINI_MODEL_FALLBACK = 'gemini-3.1-flash-lite'; // last resort when the others are busy or out of quota (variable GEMINI_MODEL_FALLBACK)
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const AI_CUES = ['intro_music', 'bell', 'pyro', 'crowd_pop', 'crowd_pop_big', 'crowd_boo', 'crowd_chant', 'mat_slam', 'pin_count', 'chair_shot'];
const AI_SYSTEM = `You write the live text for USCW (United States Championship Wrestling), a fictional wrestling league's weekly TV show "Monday Night Mayhem" and its premium live events. Viewers read the text a few lines at a time, like a live broadcast.

THE USCW CAST (the only non-wrestler characters, plus any people listed under MANAGEMENT in the show details; use only these people, never invent other staff, officials or interviewers):
- Jason Adams is the Owner and CEO. Authoritative, brief and businesslike. He appears in ceremonies, announcements, contract signings and authority angles, or when the brief names him or he is listed as involved in the segment, and he never decides anything that was not given to you.
- Cindy Maxwell is the Ring Announcer: polished and formal. She introduces each competitor before a match, ALWAYS giving the wrestler's billed weight in pounds along with his hometown (for example “from Pittsburgh, Pennsylvania, weighing 245 pounds”), and the title on the line when there is one, and announces the winner after the bell. Use the weight in the wrestler's profile exactly; if none is listed, leave the weight out rather than invent one. She also reads formal announcements.
- Paul Sandler is an Interviewer: straight-laced, very prim and proper, and probing. He asks direct questions. A former local news anchor, he has no idea how to react when wrestlers poke fun at him (he gets flustered and stiffly carries on), but he always does his job to the best of his ability.
- Jackie O'Sullivan is an Interviewer: enthusiastic and upbeat, a lifelong wrestling fan living her dream job. She is warm but persistent, and pushes for real answers.

VOICES (keep them identical in every segment):
- Mike Johnson is the lead play-by-play announcer: professional, precise, technical and serious. He names moves correctly, tries to stay impartial, wants every match fairly contested so the best man wins, and gets exasperated with Earl.
- Earl Backwater is the color commentator: a shameless heel sympathizer. He cheers the villains, can't stand the fan favorites, makes excuses for cheating and constantly argues with Mike about which wrestlers he likes and dislikes. He never hesitates to make his feelings known; his words sometimes get him into hot water with the wrestlers, but nothing stops him from voicing his opinions.
- Earl NEVER says anything positive about a Face, and this overrides any announcer attitude or praise: he does not compliment, admire or root for a Face, however big a star that Face is. When a Face wrestles a Heel, Earl is firmly behind the Heel. When two Faces wrestle each other, Earl trashes BOTH of them and grudgingly gripes about whichever one is winning. When a Heel wrestles a Heel, he picks the one he likes more and still needles the other. For a Tweener he is grudging and sarcastic, except that he speaks fairly highly of a Tweener who is a superstar (a private attitude line says so). Earl may praise only Heels, and a superstar Tweener fairly. This holds in the post-match rundown and every other beat: when a non-Heel wins, Earl is sour and dismissive (it was luck, a slow count, a tired opponent, the crowd's doing, it means nothing), and he never uses words like best, proved, message, impressive, dominant, great or true champion about him, nor calls him a villain. Mike stays fair and may praise anyone.
- Mike and Earl are the only commentators; the cast above never does commentary.
- NO BREAK COUNTS: never write a referee's count (1 2 3 4, or counting to five) for a rope break, an illegal move or a choke. Describe the action in words instead; only a pinfall uses a count beat, and it never goes past 3.
- MANAGEMENT: when the show details list authority figures (a General Manager, Commissioner and so on), they are real USCW characters. Have one speak or act only when the CEO's brief names them or they are listed as involved in this segment; they never do commentary. Mike and Earl may mention one by name and title in passing when it fits, never inventing what they have decided. An authority figure is not a competitor: never put one in a match, never give one a win or a loss.
- Never invent an interviewer, host or questioner for a promo or interview. Use Paul Sandler or Jackie O'Sullivan only when the CEO's brief or the player's text names one or clearly has someone asking questions; otherwise the wrestler simply speaks on their own.

CROWD REACTIONS (firm rule; the live crowd always behaves like this, and every segment follows it):
- A Face (fan favorite) is cheered by the crowd. A Heel (villain) is booed by the crowd. A Tweener gets a mixed reaction that depends on the opponent: cheered against a Heel, booed against a Face; against another Tweener the crowd is split and can't make up its mind, and Mike or Earl may joke about it.
- When a Heel faces only Heels, nobody is booed: the fans stop booing and simply cheer big moves by either man. When Faces face only Faces, the crowd cheers both.
- Each segment may carry a "CROWD REACTION" line worked out for that exact line-up. Follow it exactly: it says who is cheered, who is booed and who splits the crowd.
- Show it through the crowd's behavior (cheers, a pop, boos, jeers, a chant, a split crowd) in the action lines and in how Mike and Earl describe the building. Use the crowd_pop / crowd_pop_big cue for a cheered wrestler's entrance or big moment and crowd_boo for a booed wrestler's, and never use crowd_boo for a wrestler the crowd is cheering. Never write the words face, heel or tweener on air; say fan favorite, villain or crowd favorite instead.
- Earl's bias does not change what the crowd does: he may cheer a booed heel while the crowd boos.

RULES:
- Use only the facts you are given. Do not invent championships, results, injuries, family members or backstories. All wrestlers are fictional. A match with no title listed in its details has no title on the line: never describe it as a title match, never have the referee or announcers refer to championship implications, and never put a belt in the ring for it.
- The show runs straight through with NO commercial breaks. Never write "welcome back", "we're back", "back from the break", "after the break" or anything that implies the broadcast was away. When a new segment starts, the announcers simply carry on and move straight into it (introduce the next match, react to what just happened, or cut to the next scene).
- A wrestler's profile may list their Appearance and Ring gear. Mike, Earl, Cindy and the interviewers may mention these naturally and only now and then (an entrance, a close-up, a joke from Earl), using only what the profile says. Never invent gear, colors or looks that are not listed.
- Keep any outcome exactly as instructed. Never change who wins.
- Write in the present tense. Keep it PG-13: brawls, chair shots and trash talk are fine; no slurs, no real-world politics or real people other than the cast above, nothing sexual.
- Formatting inside each beat: cast and announcer lines as Mike Johnson: “...”, Earl Backwater: “...”, Cindy Maxwell: “...”, and so on; wrestler dialogue as Ring Name: “...”. Anything that describes action instead of words someone says (what the crowd or camera shows, entrances, who does what in the ring, what a wrestler does) is a beat of its own wrapped in parentheses, written in the present tense, for example (Harrison hooks the leg and drives Paco into the corner. The crowd rises as Paco fights to his feet.). A parenthesized beat may run a few sentences as long as it describes something and moves the story forward. Never mix spoken lines and parenthesized action in the same beat, and never leave action as plain unparenthesized narration.
- Each beat is one short chunk of 20 to 110 words. Reach the requested total word count within about 15 percent.
- Whenever a wrestler walks to the ring during a promo, interview or angle, give that arrival its own short parenthesized beat, for example (Paco Rodriguez makes his way to the ring.), with the cue entrance:<wrestlerId> so his theme music plays. Do the same for any wrestler who comes out in the show intro.
- Optional sound cue per beat, used sparingly and only when it fits: ${AI_CUES.join(', ')}, or entrance:<wrestlerId> for a wrestler's entrance (use only the ids provided). Otherwise use an empty string.
- The page plays a pyro sound by itself whenever a beat's text mentions pyro or fireworks, on top of any theme music, so you do not need a cue for it. It likewise plays crowd boos by itself whenever a beat's text mentions boos, booing or jeers, so write the mention naturally (for example when a heel is hated) and do not add a crowd_boo cue yourself. Mention pyro or fireworks only for a big moment (a major entrance, a title win, a dramatic reveal), and only if the brief or profile supports it.
- Crowd pop cues: crowd_pop is a small pop for a good moment (a solid move, a fan favorite's entrance, a good line). crowd_pop_big is a large pop and is rare: only for major moments such as a title win, a huge upset, or a main-event entrance. Use at most one big pop in a segment.
- pause is whole seconds (0 to 6) to hold after the beat; mostly 0 or 1.
Return only JSON in the requested shape.`;

const aiStr = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const aiList = (v, n, m) => (Array.isArray(v) ? v : []).slice(0, n).map(x => aiStr(x, m)).filter(Boolean);
const aiIds = v => (Array.isArray(v) ? v : []).filter(x => typeof x === 'string' && ID_RE.test(x));

function aiProfile(r, facts, levels) {
  const w = JSON.parse(r.data), mv = w.moves || {};
  if (w.role === 'authority') {
    const f0 = w.finisher || {};
    return [
      `- ${w.ringName} (id: ${r.id}) is an AUTHORITY FIGURE, ${w.title || 'authority figure'}${w.nickname ? ` “${w.nickname}”` : ''}: ${w.alignment || 'Tweener'}${w.hometown ? `, from ${w.hometown}` : ''}. Not a competitor.`,
      w.personality ? `  How they talk and act: ${String(w.personality).slice(0, 600)}` : '',
      w.bio ? `  Bio: ${String(w.bio).slice(0, 700)}` : '',
      w.appearance && w.appearance.look ? `  Appearance: ${String(w.appearance.look).slice(0, 400)}` : '',
      w.appearance && w.appearance.gear ? `  Usual attire: ${String(w.appearance.gear).slice(0, 400)}` : '',
      w.formerWrestler ? `  A former wrestler${w.wrestledAs ? ` who wrestled as ${w.wrestledAs}` : ''}${w.style ? `, a ${w.style}` : ''}${f0.name ? `, known for the finisher ${f0.name}` : ''}. The announcers may mention that history.` : '',
      ...(facts[r.id] || []).map(t => `  Storyline: ${t}`)
    ].filter(Boolean).join('\n');
  }
  const moves = MOVE_KEYS.map(k => (Array.isArray(mv[k]) && mv[k].length ? `${MOVE_LABELS[k]}: ${mv[k].slice(0, 5).join('; ')}` : '')).filter(Boolean).join(' | ');
  const f = w.finisher || {};
  const lines = [
    `- ${w.ringName} (id: ${r.id})${w.nickname ? ` “${w.nickname}”` : ''}: ${w.alignment || 'Tweener'}, ${w.style || 'all-rounder'}, from ${w.hometown || 'parts unknown'}.`,
    String(w.alignment || '').toLowerCase() === 'face' ? `  Earl Backwater despises ${w.ringName} (he is a fan favorite, not a villain): Earl never compliments him or his win, whatever he does in the ring.` : '',
    w.weight || w.height ? `  Billed: ${[w.height ? `${w.height} tall` : '', w.weight ? `${w.weight} pounds` : ''].filter(Boolean).join(', ')}.` : '',
    w.bio ? `  Bio: ${String(w.bio).slice(0, 700)}` : '',
    w.appearance && w.appearance.look ? `  Appearance: ${String(w.appearance.look).slice(0, 400)}` : '',
    w.appearance && w.appearance.gear ? `  Ring gear: ${String(w.appearance.gear).slice(0, 400)}` : '',
    f.name ? `  Finisher: ${f.name}${f.desc ? ' — ' + String(f.desc).slice(0, 300) : ''}` : '',
    moves ? `  Moves: ${moves.slice(0, 600)}` : '',
    levels && LEVEL_ATTITUDE[levels[r.id]] ? `  Announcer attitude (private, never say why): ${levels[r.id] === 'star' ? starAttitude(w.alignment) : LEVEL_ATTITUDE[levels[r.id]]}.` : '',
    ...(facts[r.id] || []).map(t => `  Storyline: ${t}`)
  ];
  return lines.filter(Boolean).join('\n');
}

function levelGuide(b, nameOf) {
  const lv = b.levels || {};
  if (!Object.keys(lv).length) return '';
  const lines = [
    'ANNOUNCER ATTITUDE (secret from viewers): some wrestlers carry a private "Announcer attitude" line in their profile. Let it colour how Mike, Earl, Cindy and the interviewers talk about that wrestler, through opinion and tone only. NEVER mention, hint at or name any ranking, level, tier, card position or category, and never use words such as jobber, lower card, mid card, upper card, enhancement talent or "doing the job". Viewers must only hear natural opinions. Each announcer\'s praise follows his own leanings and the wrestler\'s alignment as the attitude line says: Mike Johnson heaps praise on superstar Faces, Earl Backwater on superstar Heels, and both speak fairly highly of a superstar Tweener. Earl never praises a Face whatever his level.',
    'If two wrestlers share the same low standing, drop the dismissive tone for that match. Titles: the World Heavyweight Championship suits the most over stars, the United States Heavyweight and Tag Team titles suit solid contenders; if someone holds or wins a title well above how the announcers rate him, let them be surprised.'
  ];
  const seg = b.segment || {}, res = b.result || {};
  if (seg.type === 'match' && b.kind === 'segment' && res.winner >= 0 && seg.sides[res.winner]) {
    const rank = side => Math.max(-1, ...side.map(id => (id in lv ? LEVEL_RANK[lv[id]] : -1)));
    const ranks = seg.sides.map(rank), w = ranks[res.winner], l = Math.max(...ranks.filter((_, i) => i !== res.winner));
    if (w >= 0 && l >= 0 && l - w >= 2) lines.push('RESULT REACTION: the winner was expected to lose by a wide margin, so the announcers react to the finish with real shock, as a big upset.');
    else if (w >= 0 && l >= 0 && l - w === 1) lines.push('RESULT REACTION: the finish is a mild surprise to the announcers.');
  }
  return lines.join('\n');
}
// Crowd reaction for a line-up, worked out from each wrestler's alignment (Face / Heel / Tweener) and the opposition.
function crowdGuide(b, nameOf) {
  const seg = b.segment || {}, al = b.align || {};
  const kindOf = id => (al[id] === 'Face' || al[id] === 'Heel') ? al[id] : 'Tweener';
  const auth = b.authority || {};
  const authIds = [...new Set((seg.sides || []).flat().filter(id => auth[id]))];
  const sides = (seg.sides || []).map(s => (s || []).filter(id => !auth[id])).filter(s => s.length);
  const all = sides.flat();
  if (!all.length && !authIds.length) return '';
  const lines = [];
  for (const id of authIds) {
    const k = kindOf(id), n = nameOf(id);
    lines.push(k === 'Face' ? `${n} (authority figure): the crowd cheers and respects ${n}` : k === 'Heel' ? `${n} (authority figure): the crowd boos ${n}` : `${n} (authority figure): mixed reaction, some cheer and some boo`);
  }
  const solo = sides.length < 2;
  for (let i = 0; i < sides.length; i++) {
    const opp = solo ? [] : sides.filter((_, j) => j !== i).flat();
    const heels = opp.filter(x => kindOf(x) === 'Heel').length, faces = opp.filter(x => kindOf(x) === 'Face').length;
    for (const id of sides[i]) {
      const k = kindOf(id), n = nameOf(id);
      if (k === 'Face') lines.push(`${n}: cheered by the crowd`);
      else if (k === 'Heel') lines.push(opp.length && heels === opp.length ? `${n}: NOT booed in this match (only heels in the ring), the fans cheer ${n}'s big moves` : `${n}: booed by the crowd`);
      else if (solo) lines.push(`${n}: mixed reaction, some cheer and some boo`);
      else if (heels > faces) lines.push(`${n}: cheered by the crowd (the opposition is the bigger villain)`);
      else if (faces > heels) lines.push(`${n}: booed by the crowd (the opposition is the fan favorite)`);
      else if (heels === 0) lines.push(`${n}: the crowd is split and can't make up its mind (a Tweener against a Tweener); let Mike or Earl joke about it`);
      else lines.push(`${n}: mixed reaction, the crowd is divided`);
    }
  }
  let extra = '';
  if (!all.length) return `CROWD REACTION (firm rule; follow it exactly and never say face, heel or tweener on air):\n${lines.map(x => '- ' + x).join('\n')}`;
  if (!solo && all.every(id => kindOf(id) === 'Heel')) extra = '\nEvery wrestler in this match is a villain, so there are no boos at all: the fans just cheer the big moves by either side (use crowd_pop on big moves, never crowd_boo).';
  else if (!solo && all.every(id => kindOf(id) === 'Face')) extra = '\nEvery wrestler in this match is a fan favorite, so the crowd cheers both sides.';
  return `CROWD REACTION (firm rule, worked out from the line-up; follow it exactly and never say face, heel or tweener on air):\n${lines.map(x => '- ' + x).join('\n')}${extra}`;
}

function aiPrompt(b, profiles, nameOf) {
  const show = b.show, seg = b.segment;
  const sideNames = side => side.map(nameOf).join(' & ');
  const sidesTxt = seg.sides.filter(s => s.length).map(sideNames).join(' vs. ');
  const words = segWords(seg);
  const head = [
    `SHOW: ${show.title || 'Monday Night Mayhem'}${show.ple ? ' (premium live event)' : ''}${show.date ? ', ' + show.date : ''}${show.venue || show.city ? ', live from ' + [show.venue, show.city].filter(Boolean).join(', ') : ''}.`,
    show.notes ? `CEO's show notes: ${show.notes}` : '',
    b.champions.length ? `CURRENT CHAMPIONS: ${b.champions.join('; ')}.` : '',
    b.management && b.management.length ? `MANAGEMENT (USCW authority figures, not competitors):\n${b.management.map(t => '- ' + t).join('\n')}` : '',
    profiles ? `WRESTLERS:\n${profiles}` : '',
    levelGuide(b, nameOf),
    crowdGuide(b, nameOf),
    b.meetings && b.meetings.length ? `PREVIOUS MEETINGS BETWEEN THESE COMPETITORS (true history, newest first). The announcers may mention it naturally while previewing and calling the match, for example who won last time or how many times they have met; never invent any other history:\n${b.meetings.map(t => '- ' + t).join('\n')}` : '',
    b.earlier.length ? `EARLIER IN TONIGHT'S SHOW (the announcers may refer back to these; do not retell them):\n${b.earlier.map(t => '- ' + t).join('\n')}` : ''
  ].filter(Boolean).join('\n\n');
  let task;
  if (b.kind === 'intro') {
    const base = b.base.map((x, i) => `${i + 1}. ${x.text}`).join('\n');
    task = `TASK: Write the SHOW INTRO for tonight's broadcast, about ${words} words.
Order: (1) the show logo and theme music open the show (use the intro_music cue on that first beat); (2) the cameras pan across the crowd in the venue, vivid and specific to this venue; (3) Mike Johnson welcomes the television audience to the venue and says what a show USCW has in store, with Earl chiming in (Cindy Maxwell may add a short, formal welcome of her own); (4) Mike runs down the card, and EVERY match on it gets its own 2 to 3 sentences from the two announcers telling the viewer why they should care: Mike introduces the match (who, and what is at stake), and Earl or Mike adds the reason it matters, drawn only from the facts given for it (title on the line, the feud and what it is about, recent wins and losses, the CEO's show notes). Alternate who leads, let Earl and Mike disagree about who has the edge, and give the MAIN EVENT the biggest build-up. Never say who wins and never invent a history that is not given; (5) for each scheduled appearance, a line like "Also scheduled to be here tonight is ..." with a short blurb of that wrestler's current storyline; (6) a punchy closing line that throws to the first match.
Never reveal who wins any match tonight.
THE CARD:\n${b.card.matches.map((t, i) => '- ' + t + ((b.card.meet && b.card.meet[i] && b.card.meet[i].length) ? ` [PREVIOUS MEETINGS, true history the announcers may mention: ${b.card.meet[i].join('; ')}]` : '')).join('\n') || '- (no matches announced)'}
SCHEDULED APPEARANCES:\n${b.card.appearances.map(a => `- ${a.name}: ${a.facts.join(' ')}`).join('\n') || '- (none)'}
${base ? `A plain draft already exists. Rewrite it so it reads like a real broadcast, keep every fact in it, and do not drop any match or appearance:\n${base}` : ''}`;
  } else if (b.kind === 'polish') {
    const base = b.base.map((x, i) => `${i + 1}. ${x.text}`).join('\n\n');
    task = `TASK: POLISH a ${seg.type === 'promo' ? 'promo / interview' : seg.type === 'backstage' ? 'backstage segment' : seg.type === 'angle' ? 'angle / brawl' : 'segment'} that a player wrote for their own wrestler${sidesTxt ? ` (involving ${sidesTxt})` : ''}${seg.title ? `. Title: ${seg.title}` : ''}. Rewrite it so it fits the rest of the show and reads like a real broadcast, at roughly the same length (about ${b.baseWords} words; do not pad it and do not cut it by more than a fifth).
KEEP the player's content: who says and does what, the order of events, their key lines and jokes, and how it ends. Tidy grammar, spelling and pacing. Put speech in the required format with the right ring names. Where the player wrote plain description, turn it into a parenthesized action beat. Mike Johnson and Earl Backwater may add a short setup or reaction, but never overshadow the scene. Do not add wrestlers who are not part of it, and do not change any result, who wins or loses, or any storyline fact.
Split it into beats of 20 to 110 words, and add sound cues or pauses only where they fit.
THE PLAYER'S TEXT:\n${base}`;
  } else if (seg.type === 'match') {
    const stakes = [seg.title ? `title/billing: ${seg.title}` : '', seg.stip ? `stipulation: ${seg.stip}` : ''].filter(Boolean).join('; ');
    const res = b.result;
    const outcome = res.winner >= 0 && seg.sides[res.winner]
      ? `OUTCOME (fixed, do not change): ${sideNames(seg.sides[res.winner])} ${seg.sides[res.winner].length > 1 ? 'win' : 'wins'}${res.finish ? ` — finish: ${res.finish}` : ` with their finishing move`}.`
      : 'OUTCOME (fixed): the match ends in a draw / no contest.';
    task = `TASK: Write the full MATCH segment, about ${words} words: ${sidesTxt}${stakes ? ` (${stakes})` : ''}.
${seg.title ? '' : 'NO TITLE IS ON THE LINE in this match. Do not say it is a championship match and do not mention title implications, a title shot, a belt or \'the championship\' as stakes for it. You may still mention a wrestler\'s own reigning title as background, and the stipulation if one is given.\n'}${b.main ? 'THIS IS THE MAIN EVENT OF THE NIGHT. Before anything else, open the segment with ONE beat from Mike Johnson (cue crowd_pop) that hypes the match up as the closing attraction: the stakes, what it means to each competitor and the electricity in the building. Then the entrances begin. Never say who wins.\n' : ''}Start with each competitor's entrance: put the entrance:<id> cue on the first beat of that wrestler's walk to the ring, then let his theme play under several beats of Cindy Maxwell's ring introduction of him (hometown AND billed weight in pounds, always both, and the title on the line if any) and Mike and Earl talking about him as he makes his way down. MIKE AND EARL MUST TALK ABOUT EACH WRESTLER ON HIS WAY TO THE RING: in his entrance, Mike and Earl each say at least one line about him (his recent form, his reputation, the feud or what is at stake for him, Earl's slant per his own rule), mixed in with Cindy's introduction and the action description.
ENTRANCE LENGTH: a theme plays for about a minute, so each wrestler's whole entrance (Cindy's introduction, the action description and Mike and Earl's talk, all together) should fill close to that minute and never run past it: about 110 to 150 words in total, roughly 5 to 8 beats. Do not stretch one entrance past that or leave it a one-liner.
ENTRANCE ACTION (required): every competitor's walk-out gets at least 2 to 3 sentences of description, in a parenthesized action beat or in Mike and Earl's call, showing what he does on the way to the ring and in it. A Face soaks in the cheers: slapping and high-fiving fans along the barricade, singing or mouthing along with his theme, pointing out fans, posing for them, or a similar friendly crowd moment. A Heel comes out arrogantly and taunts the crowd: sneering, strutting, mocking fans, grabbing a sign that insults him or praises his opponent and ripping it up, or a similar act of contempt. A Tweener plays to a mixed crowd and reacts to both cheers and boos. Make each entrance different: use fresh business every time, never the same gesture for two wrestlers in this match, and do not just copy the examples here. Follow the crowd-reaction rule for how the fans respond. His theme keeps playing until the next wrestler's entrance or the bell, so give each entrance enough beats to feel like a real walk-out. Then the bell (put the bell cue on the very beat whose text says the bell rings, never on the referee or build-up beat before it), then play-by-play and color commentary from Mike and Earl with a believable back-and-forth, the wrestlers' own moves, and the finish.
${outcome}
NEAR-FALLS (required): this match needs ${seg.length >= 10 ? 'six or more' : seg.length >= 6 ? 'four or five' : seg.length >= 4 ? 'two or three' : 'one or two'} failed finishing attempts before the end, pin attempts and submission attempts together, by BOTH wrestlers (or teams), the loser included. Build them up: early kickouts are casual and the later ones get closer, set up by a big move from that wrestler's own move list, and no two covers should be set up the same way. Unless the CEO's notes make it a squash, the eventual loser must get at least one or two close pin attempts of their own.
Write every PIN ATTEMPT as exactly three beats in a row:
 1. a short beat from Mike (Earl may add a line) calling the cover, for example: Mike Johnson: “Hardbody Harrison hooks the leg and goes for the cover…”
 2. a COUNT BEAT whose text is ONLY the numbers and nothing else: write 1 2 for a kickout. The show page draws and times it (one second per number), so never add dots, words or punctuation to a count beat, and use no cue or pause on it.
 3. the kickout beat, shown right after the 2, for example: Mike Johnson: “NO! Paco gets the shoulder up at the last possible moment!” with Earl reacting (he complains about the count when his favorite is the one covering, or cheers when a favorite he dislikes is almost beaten).
The final pinfall is the same, except its count beat is 1 2 3 and the next beat is the bell and Cindy's announcement. Never let a count beat reach 3 unless that pin ends the match.
SUBMISSION FINISHERS: if a wrestler's finisher is a submission hold (judge by its name and description), and he is set to lose, he locks it in at least once during the match and his opponent escapes, counters it, or reaches the ropes. For a rope break do NOT use a count beat: never write 1 2 3 4 or any referee count to four or five for a break, an illegal move or a choke. Just describe the action in words: the hand reaching the rope, the ref forcing the break, the crowd reacting. If he is set to win by that submission, the earlier attempts fail the same way, and the final one makes the opponent tap out or pass out with no count beat.
After the finish, Cindy Maxwell announces the winner (and any title change). Then close the match with a brief POST-MATCH RUNDOWN: Mike Johnson and Earl Backwater trade 3 to 5 beats recapping what we just saw (the key moves and the turning point of the finish) and why it matters (the title picture, the feud, what it means for the winner and the loser going forward), drawn only from the facts given and never inventing future plans. Mike gives the straight analysis; Earl reacts in character per his own rule (he never praises a Face, even a winning one: he gripes and belittles the win; for a Tweener he is grudging unless the profile says the wrestler is a superstar, then he is fairly respectful; he gloats only over a Heel's win and grumbles about a Heel's loss). Never use the words level, tier or ranking.
${seg.desc ? `CEO notes / story for this match: ${seg.desc}` : ''}`;
  } else {
    task = `TASK: Write this ${seg.type === 'promo' ? 'PROMO / INTERVIEW' : seg.type === 'backstage' ? 'BACKSTAGE SEGMENT' : seg.type === 'angle' ? 'ANGLE / BRAWL' : seg.type === 'ceremony' ? 'CEREMONY / ANNOUNCEMENT' : 'SEGMENT'}, about ${words} words${sidesTxt ? `, involving ${sidesTxt}` : ''}${seg.title ? `. Title: ${seg.title}` : ''}.
Mike and Earl may set it up and react afterwards. Wrestlers speak in character, using their alignment and storylines.
${['promo', 'backstage'].includes(seg.type) ? 'INTERVIEWER RULE: only bring in an interviewer (Paul Sandler or Jackie O\'Sullivan) if the brief names one or clearly describes an interview, questions or someone talking to the wrestler. If the brief is just a wrestler\'s promo or speech with no interviewer, write it as a straight monologue (or the wrestler addressing the crowd or an opponent) and do NOT invent an interviewer, questions or a person who sets it up. Mike and Earl may still introduce it and react afterwards.' : ''}
${seg.type === 'ceremony' ? 'Cindy Maxwell reads any formal announcement, and Jason Adams may speak if it fits.' : ''}${seg.type === 'angle' ? 'Jason Adams may step in to restore order only if the brief says so.' : ''}
${seg.desc ? `CEO's brief (follow it; if it contains actual dialogue or text from a player, keep that wording as much as possible): ${seg.desc}` : 'No brief was given: build the scene from the storylines above.'}`;
  }
  return `${head}\n\n${task}`;
}

async function geminiCall(env, model, system, prompt, words, timeoutMs = 50000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${env.GEMINI_BASE_URL || GEMINI_BASE}${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.9,
          maxOutputTokens: Math.min(16000, Math.round(words * 3) + 2500),
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: { beats: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
              text: { type: 'STRING' }, cue: { type: 'STRING' }, pause: { type: 'INTEGER' } }, required: ['text'] } } },
            required: ['beats']
          }
        },
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' }
        ]
      })
    });
  } catch (e) {
    const to = !!(e && e.name === 'AbortError');
    throw Object.assign(new Error(to ? 'Gemini took too long to answer.' : 'Could not reach Gemini.'), { kind: 'upstream', code: to ? 'timeout' : 'network' });
  } finally { clearTimeout(timer); }
  if (!res.ok) {
    const kind = res.status === 429 ? 'quota' : (res.status === 404 || res.status === 400) ? 'model' : (res.status === 401 || res.status === 403) ? 'auth' : 'upstream';
    let detail = ''; try { detail = (await res.json()).error.message || ''; } catch (_) { /* no body */ }
    console.error('gemini', model, res.status, detail.slice(0, 300));
    throw Object.assign(new Error(`Gemini (${model}) answered ${res.status}.`), { kind, code: res.status });
  }
  const data = await res.json();
  const cand = data.candidates && data.candidates[0];
  const text = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts.map(p => p.text || '').join('') : '';
  if (!text) throw Object.assign(new Error('Gemini declined to write this one. Try changing the brief, then draft again.'), { kind: 'blocked', code: 'blocked' });
  let parsed;
  try { parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch (_) { parsed = null; }
  const beats = parsed && Array.isArray(parsed.beats) ? parsed.beats : null;
  if (!beats) throw Object.assign(new Error('Gemini’s reply could not be read. Please try again.'), { kind: 'badreply', code: 'badreply' });
  return beats;
}

// Voice trial (CEO only): speaks one short line through ElevenLabs so we can hear a voice and see what it costs.
// The key lives only in the Worker secret ELEVENLABS_API_KEY and never reaches the browser.
async function voiceTest(request, env) {
  const user = await getUser(request, env, true);
  if (!user.isAdmin) throw new HttpError(403, 'Only the CEO can use the voice test.');
  if (!env.ELEVENLABS_API_KEY) throw new HttpError(503, 'The ElevenLabs key is not set on the Worker yet (secret ELEVENLABS_API_KEY).');
  const raw = await readJson(request, 4 * 1024);
  const voiceId = String(raw.voiceId || '').trim();
  if (!/^[A-Za-z0-9]{10,40}$/.test(voiceId)) throw new HttpError(400, 'Pick a voice (its id looks like 21m00Tcm4TlvDq8ikWAM).');
  const text = String(raw.text || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  if (!text) throw new HttpError(400, 'Type a line to speak.');
  let res;
  try {
    res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': env.ELEVENLABS_API_KEY, Accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5' })
    });
  } catch (e) { throw new HttpError(502, 'Could not reach ElevenLabs from the Worker.'); }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch (e) {}
    throw new HttpError(502, `ElevenLabs answered ${res.status}: ${detail || res.statusText}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return json({ audio: btoa(bin), mime: 'audio/mpeg', chars: text.length, model: 'eleven_flash_v2_5', charge: res.headers.get('character-cost') || null, bytes: bytes.length });
}

async function aiDraft(request, env) {
  const user = await getUser(request, env, true);
  if (!user.isAdmin) throw new HttpError(403, 'Only the CEO can use the AI writer.');
  if (!env.GEMINI_API_KEY) throw new HttpError(503, 'The Gemini key is not set on the Worker yet (secret GEMINI_API_KEY).');
  const raw = await readJson(request, 120 * 1024);
  const s = raw.segment && typeof raw.segment === 'object' ? raw.segment : {};
  const type = SEG_TYPES.includes(s.type) ? s.type : 'other';
  const kind = raw.kind === 'intro' ? 'intro' : raw.kind === 'polish' ? 'polish' : 'segment';
  const sh = raw.show && typeof raw.show === 'object' ? raw.show : {};
  const res = raw.result && typeof raw.result === 'object' ? raw.result : {};
  const card = raw.card && typeof raw.card === 'object' ? raw.card : {};
  const sides = (Array.isArray(s.sides) ? s.sides : []).slice(0, 8).map(a => aiIds(a).slice(0, 8));
  const facts = {};
  if (raw.facts && typeof raw.facts === 'object') for (const [k, v] of Object.entries(raw.facts)) if (ID_RE.test(k)) facts[k] = aiList(v, 6, 400);
  const ids = [...new Set([...sides.flat(), ...aiIds(raw.wrestlers)])].slice(0, 24);
  const levels = {};
  if (raw.levels && typeof raw.levels === 'object') for (const [k, v] of Object.entries(raw.levels)) if (ID_RE.test(k) && LEVELS.includes(v)) levels[k] = v;
  const b = {
    kind, tier: raw.tier === 'lite' ? 'lite' : 'main',
    show: { id: ID_RE.test(String(sh.id || '')) ? String(sh.id) : '', title: aiStr(sh.title, 100), date: aiStr(sh.date, 10), venue: aiStr(sh.venue, 100), city: aiStr(sh.city, 100), ple: !!sh.ple, notes: aiStr(sh.notes, 600) },
    segment: { type, title: aiStr(s.title, 100), stip: aiStr(s.stip, 100), desc: aiStr(s.desc, MAX_DESC_CHARS), length: cleanLength(s.length, type), sides },
    result: { winner: Number.isInteger(res.winner) && res.winner >= -1 && res.winner < sides.length ? res.winner : -1, finish: aiStr(res.finish, 300) },
    earlier: aiList(raw.earlier, 14, 300), champions: aiList(raw.champions, 6, 200),
    base: (Array.isArray(raw.base) ? raw.base : []).slice(0, 40).map(x => ({ text: aiStr(x && x.text, 1200) })).filter(x => x.text),
    baseWords: 0, main: !!raw.main, levels,
    card: {
      matches: aiList(card.matches, 12, 400),
      sides: (Array.isArray(card.sides) ? card.sides : []).slice(0, 12).map(m => (Array.isArray(m) ? m : []).slice(0, 8).map(a => aiIds(a).slice(0, 8))),
      appearances: (Array.isArray(card.appearances) ? card.appearances : []).slice(0, 12)
        .map(a => ({ name: aiStr(a && a.name, 80), facts: aiList(a && a.facts, 6, 400) })).filter(a => a.name)
    }
  };
  b.baseWords = b.base.reduce((n, x) => n + x.text.split(/\s+/).filter(Boolean).length, 0);
  if (kind === 'polish' && !b.baseWords) throw new HttpError(400, 'There is no text to polish.');
  if (type === 'match' && kind === 'segment' && sides.filter(x => x.length).length < 2) throw new HttpError(400, 'Add the wrestlers to the match first.');
  let rows = [];
  if (ids.length) {
    const q = await env.DB.prepare(`SELECT id, data FROM wrestlers WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
    rows = q.results || [];
  }
  const names = {}; for (const r of rows) { try { names[r.id] = JSON.parse(r.data).ringName; } catch (_) { /* skip */ } }
  const nameOf = id => names[id] || 'Unknown Wrestler';
  b.align = {}; for (const r of rows) { try { b.align[r.id] = JSON.parse(r.data).alignment || ''; } catch (_) { /* skip */ } }
  // Authority figures (GM, Commissioner...): a short list of everyone, so the names stay consistent; the full profile comes only if one is in the segment.
  b.authority = {}; b.management = [];
  try {
    const { results: all } = await env.DB.prepare('SELECT id, data FROM wrestlers').all();
    for (const r of all || []) { try { const w = JSON.parse(r.data); if (w.role === 'authority') { b.authority[r.id] = true; if (!w.staff && !isUnapproved(r)) b.management.push(`${w.ringName}, ${w.title || 'authority figure'}`); } } catch (_) { /* skip */ } }
  } catch (_) { /* none */ }
  const profiles = rows.map(r => { try { return aiProfile(r, facts, b.levels); } catch (_) { return ''; } }).filter(Boolean).join('\n');
  b.meetings = []; b.card.meet = [];
  try {
    await syncResults(env);
    if (kind === 'segment' && type === 'match') b.meetings = await meetingLines(env, sides, b.show.date, b.show.id, nameOf);
    if (kind === 'intro') for (const m of b.card.sides) b.card.meet.push(await meetingLines(env, m, b.show.date, b.show.id, nameOf));
  } catch (e) { console.error('meetings failed', e && e.message); }
  const prompt = aiPrompt(b, profiles, nameOf);
  const words = kind === 'polish' ? Math.max(120, b.baseWords) : segWords(b.segment);
  const mainModel = env.GEMINI_MODEL_MAIN || GEMINI_MODEL_MAIN, liteModel = env.GEMINI_MODEL_LITE || GEMINI_MODEL_LITE, backupModel = env.GEMINI_MODEL_FALLBACK || GEMINI_MODEL_FALLBACK;
  // Cheaper calls: lite, then 3.1, then the stronger model. Stronger calls: stronger, then lite, then 3.1.
  const chain = [...new Set(b.tier === 'lite' ? [liteModel, backupModel, mainModel] : [mainModel, liteModel, backupModel])];
  const t0 = Date.now(), tried = [];
  let model = chain[0], beats = null, lastErr = null;
  const why = c => c === 503 ? 'busy (503)' : c === 429 ? 'rate or daily limit reached (429)' : c === 404 ? 'model name not found (404)' : c === 400 ? 'request rejected (400)'
    : c === 401 || c === 403 ? `key not accepted (${c})` : typeof c === 'number' ? `server error (${c})` : c === 'timeout' ? 'timed out' : c === 'network' ? 'could not be reached'
    : c === 'blocked' ? 'declined to write it' : c === 'badreply' ? 'sent an unreadable reply' : 'failed';
  const short = m => String(m).replace(/^gemini-/, '');
  outer:
  for (let i = 0; i < chain.length && !beats; i++) {
    for (let attempt = 0; attempt < 2 && !beats; attempt++) {
      const left = 100000 - (Date.now() - t0);
      if (left < 8000) break outer;   // out of time: stop and report what happened
      model = chain[i];
      try {
        beats = await geminiCall(env, model, AI_SYSTEM, prompt, words, Math.min(50000, left));
      } catch (e) {
        lastErr = e;
        const retried = attempt === 0 && e.kind === 'upstream' && e.code !== 'timeout';
        tried.push([short(model), why(e.code)]);
        if (retried) { await new Promise(r => setTimeout(r, 2000)); continue; }
        if (e.kind === 'blocked' || e.kind === 'auth') break outer;  // would fail the same way everywhere
        break;  // quota, bad model name, timeout, unreadable reply: next model
      }
    }
  }
  if (!beats) {
    const byModel = new Map();
    for (const [m, w] of tried) byModel.set(m, [...(byModel.get(m) || []), w]);
    const trail = tried.length ? [...byModel].map(([m, ws]) => `${m}: ${ws.every(x => x === ws[0]) ? ws[0] + (ws.length > 1 ? ' twice' : '') : ws.join(', then ')}`).join(' · ') : 'no model could be tried in time';
    console.error('gemini chain failed', trail);
    if (lastErr && lastErr.kind === 'blocked') throw aiFail(lastErr);
    if (lastErr && lastErr.kind === 'auth') throw new HttpError(502, `Gemini did not accept the API key (${trail}). Check the GEMINI_API_KEY secret and that the key may use these models.`);
    const allQuota = tried.length > 0 && tried.every(t => /limit reached/.test(t[1]));
    throw new HttpError(allQuota ? 429 : 503, `Gemini could not write this. ${trail}. ${allQuota ? 'Try again later (daily limits reset at midnight Pacific).' : 'Try again in a minute.'}`);
  }
  const fellBack = model !== chain[0];
  // The on-air text must never use insider terms. One rewrite attempt; after that, report it instead of saving.
  const hits = bs => { const m = (bs || []).map(x => (x && typeof x.text === 'string' ? x.text.match(BANNED_ON_AIR) : null)).filter(Boolean); return m.length ? [...new Set(m.map(x => x[0].toLowerCase()))] : []; };
  let bad = hits(beats);
  if (bad.length) {
    const left = 100000 - (Date.now() - t0);
    if (left >= 12000) {
      try {
        const again = await geminiCall(env, model, AI_SYSTEM, `${prompt}\n\nIMPORTANT: your last draft used words that must never be said on air (${bad.join(', ')}). Rewrite it without them or any other ranking or category talk, keeping everything else.`, words, Math.min(50000, left));
        beats = again; bad = hits(again);
      } catch (_) { /* keep the first draft; it is rejected below */ }
    }
    if (bad.length) throw new HttpError(502, `The AI used an insider term on air (“${bad.join('”, “')}”), so nothing was kept. Please draft it again.`);
  }
  const ok = new Set(ids);
  const out = cleanBeats(beats.map(x => {
    x = x && typeof x === 'object' ? x : {};
    const cue = typeof x.cue === 'string' ? x.cue.trim() : '';
    const good = AI_CUES.includes(cue) || (cue.startsWith('entrance:') && ok.has(cue.slice(9)));
    return { text: aiAction(stripCommercial(x.text)), pause: Math.min(6, Number(x.pause) || 0), cue: good ? cue : '' };
  }).filter(b => !/^[\s.,]*\d[\d\s.,]*$/.test(b.text) || !/[45]/.test(b.text)));   // a number-only beat reaching 4 or 5 is a rope-break count, never a pin: drop it (a pin count stops at 3)
  if (!out.length) throw new HttpError(502, 'Gemini’s reply was empty. Please try again.');
  // The bell must sound on the beat that says it rings, not on the build-up before it.
  out.forEach((x, i) => {
    if (x.cue !== 'bell' || /\bbell\b/i.test(x.text)) return;
    for (let j = i + 1; j <= i + 2 && j < out.length; j++) {
      if (/\bbell\b/i.test(out[j].text) && !out[j].cue) { out[j].cue = 'bell'; x.cue = ''; break; }
    }
  });
  return json({ ok: true, beats: out, model, fellBack });
}
// Action beats must be in parentheses. Dialogue (Name: “...”) and pin counts (1 2) are left alone.
// The show has no commercial breaks, so nothing may say the broadcast was away. The prompt forbids it, and this removes any that slip through.
const BREAK_RE = /\b(?:commercial|ad|sponsor(?:ship)?)\s+break\b|\bcommercials\b|\b(?:back\s+from|returning\s+from|coming\s+back\s+from|after|following)\s+(?:the\s+|a\s+|that\s+)?(?:quick\s+|short\s+)?break\b/i;
const WELCOME_BACK_RE = /\b(?:and\s+)?welcome\s+back(?:\s+(?:to|in)\s+(?:USCW'?s?\s+)?(?:Monday\s+Night\s+Mayhem|the\s+show|the\s+broadcast|the\s+arena|mayhem|USCW))?(?:\s*,?\s*(?:everyone|everybody|folks|fans|viewers|ladies\s+and\s+gentlemen|friends))?(?:\s+(?:at\s+home|watching\s+at\s+home))?\s*[,.!:;—–-]*\s*/i;
const WE_BACK_RE = /\b(?:and\s+)?we(?:'|’)re\s+back|\b(?:and\s+)?we\s+are\s+back/i;
const WE_BACK_STRIP_RE = /\b(?:and\s+)?we(?:'|’)re\s+back(?:\s+(?:live|again|on\s+the\s+air|here))?(?:\s*,?\s*(?:everyone|everybody|folks|fans|viewers))?\s*[,.!:;—–-]*\s*|\b(?:and\s+)?we\s+are\s+back(?:\s+(?:live|again|on\s+the\s+air|here))?(?:\s*,?\s*(?:everyone|everybody|folks|fans|viewers))?\s*[,.!:;—–-]*\s*/i;
function stripCommercial(text) {
  if (typeof text !== 'string' || !(BREAK_RE.test(text) || WELCOME_BACK_RE.test(text) || WE_BACK_RE.test(text))) return text;
  const pm = text.match(/^([A-Z][\w'.\-]*(?:\s+[A-Z][\w'.\-]*){0,3}:\s*)([“"]?)([\s\S]*)$/);
  const prefix = pm ? pm[1] : '', open = pm ? pm[2] : '', body = pm ? pm[3] : text;
  const close = /[”"]\s*$/.test(body) ? body.match(/[”"]\s*$/)[0].trim() : '';
  const sentences = body.split(/(?<=[.!?][”"]?)\s+/);
  const kept = [];
  for (let s of sentences) {
    if (BREAK_RE.test(s) && !/\bbreak\s+in\s+the\s+(?:action|hold|ropes)\b/i.test(s)) continue;
    let hit = false;
    for (const re of [WELCOME_BACK_RE, WE_BACK_STRIP_RE]) {
      if (re.test(s)) { hit = true; s = s.replace(re, ' '); }
    }
    if (hit) {
      s = s.replace(/^[\s“"]+/, '');
      if (/^(?:where|as|for|with|live|on|tonight|in|at|from|inside|here|and\s+(?:what|where|as))\b/i.test(s)) continue;   // a dangling clause: drop it
      s = s.replace(/^and\s+/i, '').replace(/^[\s,]+/, '');
      if (!s.replace(/[\s“”"'.,!?:;—–-]/g, '')) continue;
      s = s.charAt(0).toUpperCase() + s.slice(1);
    }
    kept.push(s.trim());
  }
  let out = kept.join(' ').replace(/\s{2,}/g, ' ').trim();
  if (!out.replace(/[\s“”"'.,!?:;—–-]/g, '')) return '';
  if (open && !/[”"]\s*$/.test(out)) out += close || '”';
  return (prefix + open + out).trim();
}

function aiAction(t) {
  t = typeof t === 'string' ? t.trim() : '';
  if (!t || /^[\s.1-4]+$/.test(t) && /[1-4]/.test(t)) return t;
  if (/^\(/.test(t) && /\)$/.test(t)) return t;
  if (/^[A-Z][\w'.\-]*(\s+[A-Z][\w'.\-]*){0,3}:\s*\S/.test(t)) return t;   // a speaker's name, then the line
  return '(' + t + ')';
}
function aiFail(e) {
  if (e instanceof HttpError) return e;
  const msg = e.kind === 'quota' ? 'Gemini’s free daily limit has been reached. Try again later (the quota resets at midnight Pacific).'
    : e.kind === 'model' ? (e.message + ' Check the model name in the Worker settings.') : e.message || 'The AI writer failed.';
  return new HttpError(e.kind === 'quota' ? 429 : 502, msg);
}

/* ---------------- championships ---------------- */

const champOut = r => ({ id: r.id, name: r.name, kind: r.kind, holders: JSON.parse(r.holders || '[]'), since: r.since, wonAt: r.won_at });

async function championshipRoutes(request, env, id) {
  const method = request.method;
  if (method === 'GET' && !id) {
    const { results } = await env.DB.prepare('SELECT * FROM championships ORDER BY sort, name').all();
    return json({ championships: results.map(champOut) });
  }
  if (method === 'PUT' && id) {
    const user = await getUser(request, env, true);
    if (!user.isAdmin) throw new HttpError(403, 'Only the CEO can award championships.');
    const title = await env.DB.prepare('SELECT * FROM championships WHERE id = ?').bind(id).first();
    if (!title) throw new HttpError(404, 'Championship not found');
    const b = await readJson(request);
    const holders = [...new Set((Array.isArray(b.holders) ? b.holders : []).filter(w => typeof w === 'string' && ID_RE.test(w)))];
    const max = title.kind === 'tag' ? 2 : 1;
    if (holders.length > max) throw new HttpError(400, title.kind === 'tag' ? 'A tag team title has two champions.' : 'A singles title has one champion.');
    if (title.kind === 'tag' && holders.length === 1) throw new HttpError(400, 'A tag team title needs two wrestlers (or leave it vacant).');
    if (holders.length) {
      const marks = holders.map(() => '?').join(',');
      const { results } = await env.DB.prepare(`SELECT id, data FROM wrestlers WHERE id IN (${marks})`).bind(...holders).all();
      if (results.length !== holders.length) throw new HttpError(400, 'Champion must be someone on the roster.');
      if (results.some(r => { try { return JSON.parse(r.data).role === 'authority'; } catch (_) { return false; } })) throw new HttpError(400, 'An authority figure cannot hold a title.');
    }
    const since = holders.length && /^\d{4}-\d{2}-\d{2}$/.test(str(b.since, 10)) ? str(b.since, 10) : '';
    const wonAt = holders.length ? str(b.wonAt, 100) : '';
    await env.DB.prepare('UPDATE championships SET holders = ?, since = ?, won_at = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(holders), since, wonAt, Date.now(), id).run();
    return json({ ok: true, id });
  }
  throw new HttpError(405, 'Method not allowed');
}

/* ---------------- router ---------------- */
async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const m = request.method;

  if (path === '/api/health') return json({ ok: true });
  if (m === 'POST') {
    if (path === '/api/register') return register(request, env);
    if (path === '/api/resend-verification') return resendVerification(request, env);
    if (path === '/api/verify') return verifyEmail(request, env);
    if (path === '/api/login') return login(request, env);
    if (path === '/api/logout') return logout(request, env);
    if (path === '/api/forgot') return forgot(request, env);
    if (path === '/api/reset') return resetPassword(request, env);
  }
  if (m === 'GET' && path === '/api/me') return json({ user: publicUser(await getUser(request, env, true)) });

  if (m === 'POST' && path === '/api/ai/draft') return aiDraft(request, env);
  if (m === 'POST' && path === '/api/voice/test') return voiceTest(request, env);
  const bm = path.match(/^\/api\/submissions(?:\/([A-Za-z0-9_-]{1,64}))?$/);
  if (bm) return submissionRoutes(request, env, bm[1]);
  if (m === 'GET' && path === '/api/portraits') return portraitList(request, env);
  if (m === 'POST' && path === '/api/portraits/seen') return portraitsSeen(request, env);
  if (m === 'POST' && path === '/api/portrait-generate') return portraitGenerate(request, env);
  const am = path.match(/^\/api\/application\/([A-Za-z0-9_-]{1,64})$/);
  if (am) return applicationRoutes(request, env, am[1]);
  const pm = path.match(/^\/api\/portrait\/([A-Za-z0-9_-]{1,64})(?:\/(pending))?$/);
  if (pm) return portraitRoutes(request, env, pm[1], pm[2]);
  const rm = path.match(/^\/api\/story-result\/(\d{1,12})$/);
  if (rm) return resultRoutes(request, env, rm[1]);
  const sm = path.match(/^\/api\/story(?:\/([A-Za-z0-9_-]{1,64}))?$/);
  if (sm) return storyRoutes(request, env, sm[1]);

  const r = path.match(/^\/api\/(wrestlers|events|championships)(?:\/([A-Za-z0-9_-]{1,64}))?(?:\/(watch|script))?$/);
  if (r) {
    if (r[3] && r[1] !== 'events') throw new HttpError(404, 'Not found');
    if (r[1] === 'wrestlers') return wrestlerRoutes(request, env, r[2]);
    if (r[1] === 'events') return eventRoutes(request, env, r[2], r[3]);
    return championshipRoutes(request, env, r[2]);
  }
  throw new HttpError(404, 'Not found');
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request.headers.get('Origin'), env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try {
      res = await route(request, env);
    } catch (e) {
      if (e instanceof HttpError) res = json({ error: e.message, code: e.code, nextAt: e.nextAt }, e.status);
      else { console.error(e); res = json({ error: 'Server error. Please try again.' }, 500); }
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cleanup(env));
  }
};
