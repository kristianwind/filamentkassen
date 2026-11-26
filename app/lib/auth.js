import crypto from 'node:crypto';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { get, run, all } from './db.js';

const SESSION_DAYS = 14;
const COOKIE = 'fk_session';

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

// ---------------------------------------------------------------- password

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function checkPassword(pw, stored) {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = String(stored).split('$');
  if (scheme !== 'scrypt') return false;
  try {
    const expect = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), expect.length);
    return crypto.timingSafeEqual(actual, expect);
  } catch {
    return false;
  }
}

/**
 * The env var PASSWORD is the source of truth: on every start we (re)derive
 * the hash, so a password changed in the panel takes effect after a restart.
 */
export function applyEnvPassword() {
  const pw = process.env.PASSWORD || '';
  if (!pw) return;
  const hash = hashPassword(pw);
  const row = get('SELECT id FROM auth WHERE id = 1');
  if (row) run('UPDATE auth SET password_hash = ? WHERE id = 1', hash);
  else run('INSERT INTO auth (id, password_hash) VALUES (1, ?)', hash);
}

export function passwordMatches(pw) {
  return checkPassword(pw, get('SELECT password_hash FROM auth WHERE id = 1').password_hash);
}

export function passkeyRequired() {
  return Boolean(get('SELECT passkey_required FROM auth WHERE id = 1').passkey_required);
}

export function hasPasskeys() {
  return get('SELECT COUNT(*) AS n FROM passkeys').n > 0;
}

// ----------------------------------------------------------------- origin

export function originFor(req) {
  const raw = process.env.BASE_URL || process.env.PUBLIC_URL || '';
  if (raw) return raw.replace(/\/+$/, '');
  const host = req.header('host') || 'localhost:8080';
  const proto = (req.header('x-forwarded-proto') || 'http').split(',')[0].trim();
  return `${proto}://${host}`;
}

// --------------------------------------------------------------- sessions

function parseCookies(c) {
  const map = new Map();
  const raw = c.req.header('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > -1) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return map;
}

export function createSession(c, verified) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  run(
    'INSERT INTO sessions (token_hash, verified, created_at, expires_at) VALUES (?, ?, ?, ?)',
    sha256(token),
    verified ? 1 : 0,
    now,
    now + SESSION_DAYS * 86400,
  );
  const secure = originFor(c.req).startsWith('https');
  c.header('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
  return token;
}

export function sessionFrom(c) {
  const token = parseCookies(c).get(COOKIE);
  if (!token) return null;
  const now = Math.floor(Date.now() / 1000);
  const row = get('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?', sha256(token), now);
  return row ? { token, ...row } : null;
}

export function markVerified(token) {
  run('UPDATE sessions SET verified = 1 WHERE token_hash = ?', sha256(token));
}

export function destroySession(c) {
  const token = parseCookies(c).get(COOKIE);
  if (token) run('DELETE FROM sessions WHERE token_hash = ?', sha256(token));
  c.header('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

// ---------------------------------------------------------------- webauthn

function credList() {
  return all('SELECT cred_id, transports FROM passkeys').map(r => ({
    id: r.cred_id,
    ...(r.transports ? { transports: r.transports.split(',') } : {}),
  }));
}

export async function webauthnRegisterOptions(origin) {
  const rpID = new URL(origin).hostname;
  const options = await generateRegistrationOptions({
    rpName: 'Filamentkassen',
    rpID,
    userName: 'ejer',
    userDisplayName: 'Ejer',
    supportedAlgorithmIDs: [-8, -257], // ES256, RS256
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    excludeCredentials: credList(),
  });
  return { options, challenge: options.challenge };
}

export async function webauthnVerifyRegister(response, challenge, origin) {
  const rpID = new URL(origin).hostname;
  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: false, // options use 'preferred'; don't force the UV flag
    supportedAlgorithmIDs: [-8, -257], // ES256, RS256 — only what we offered
  });
  if (!verification.verified) {
    throw new Error('App-pass registreringen slog fejl');
  }
  const cred = verification.registrationInfo.credential;
  const credId = cred.id; // already a base64url string
  run(
    'INSERT OR REPLACE INTO passkeys (cred_id, public_key, sign_count, transports) VALUES (?, ?, ?, ?)',
    credId,
    Buffer.from(cred.publicKey),
    cred.counter ?? 0,
    (cred.transports || []).join(','),
  );
  run('UPDATE auth SET passkey_required = 1 WHERE id = 1');
  return credId;
}

export async function webauthnAssertOptions(origin) {
  const rpID = new URL(origin).hostname;
  const creds = credList();
  const options = await generateAuthenticationOptions({
    rpID,
    ...(creds.length ? { allowCredentials: creds } : {}),
    userVerification: 'discouraged',
  });
  return { options, challenge: options.challenge };
}

export async function webauthnVerifyAssert(response, challenge, origin) {
  const rpID = new URL(origin).hostname;
  const credId = response.id; // base64url string, must match rawId
  const row = get('SELECT public_key, sign_count FROM passkeys WHERE cred_id = ?', credId);
  if (!row) throw new Error('Ukendt app-pass');
  const verification = await verifyAuthenticationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    credential: { id: credId, publicKey: Buffer.from(row.public_key), counter: row.sign_count ?? 0 },
    requireUserVerification: false, // options use 'discouraged'; don't force the UV flag
  });
  if (!verification.verified) {
    throw new Error('App-pass verificeringen slog fejl');
  }
  run('UPDATE passkeys SET sign_count = ? WHERE cred_id = ?', verification.authenticationInfo.newCounter, credId);
}

export function webauthnDelete(credId) {
  run('DELETE FROM passkeys WHERE cred_id = ?', credId);
  run('UPDATE auth SET passkey_required = ' + (hasPasskeys() ? 1 : 0) + ' WHERE id = 1');
}

export function passkeyList() {
  return all('SELECT cred_id, transports, sign_count, created_at FROM passkeys ORDER BY created_at DESC').map(
    r => ({
      id: r.cred_id,
      transports: r.transports ? r.transports.split(',') : [],
      lastUsed: r.sign_count > 0,
      createdAt: r.created_at,
    }),
  );
}
