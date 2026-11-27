import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';
import zlib from 'zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ServerQaEntry {
  id: string;
  question: string;
  answer: string;
  choices: string[];
  matchMode: 'smart' | 'exact';
  isActive: boolean;
  sourceUrl: string;
  createdBy: string;
  createdAtMs: number;
  updatedAtMs: number;
}

const DATA_DIR = path.resolve(__dirname, 'data');
const DATA_GZ_FILE = path.resolve(DATA_DIR, 'qa-bank.json.gz');
const DATA_GZ_TMP_FILE = path.resolve(DATA_DIR, 'qa-bank.json.gz.tmp');
const LEGACY_DATA_FILE = path.resolve(DATA_DIR, 'qa-bank.json');
const ADMIN_AUTH_FILE = path.resolve(DATA_DIR, 'admin-auth.json');
const ADMIN_AUTH_TMP_FILE = path.resolve(DATA_DIR, 'admin-auth.json.tmp');

const MAX_QUESTION_LEN = 10000;
const MAX_ANSWER_LEN = 10000;
const MAX_CHOICE_LEN = 1000;
const MAX_CHOICES = 20;
const MAX_SOURCE_URL_LEN = 500;
const MAX_BULK_ROWS = 100000;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

// Ephemeral in-memory fallback signing secret if ADMIN_SESSION_SECRET is not configured
const SESSION_SIGNING_KEY =
  (process.env.ADMIN_SESSION_SECRET && process.env.ADMIN_SESSION_SECRET.trim()) ||
  crypto.randomBytes(32).toString('hex');
const SESSION_TTL_SEC = 60 * 60 * 12; // 12 hours
const revokedJtis = new Set<string>();

// Lightweight brute-force protection for admin passcode endpoints
const loginAttempts = new Map<string, {count: number; resetAt: number}>();
const MAX_FAILED_ATTEMPTS = 10;
const RATE_WINDOW_MS = 5 * 60 * 1000;

function normalizeKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizePairKey(q: string, a: string): string {
  return `${normalizeKey(q)}||${normalizeKey(a)}`;
}

function generateId(): string {
  return `qa_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, {recursive: true});
  }
}

interface StoredAdminCredential {
  salt: string;
  hash: string;
  claimedAtMs: number;
}

function readClaimedAdminCredential(): StoredAdminCredential | null {
  try {
    if (!fs.existsSync(ADMIN_AUTH_FILE)) return null;
    const raw = fs.readFileSync(ADMIN_AUTH_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredAdminCredential>;
    if (
      typeof parsed.salt === 'string' &&
      parsed.salt.length >= 16 &&
      typeof parsed.hash === 'string' &&
      parsed.hash.length >= 64
    ) {
      return {
        salt: parsed.salt,
        hash: parsed.hash,
        claimedAtMs: typeof parsed.claimedAtMs === 'number' ? parsed.claimedAtMs : Date.now(),
      };
    }
  } catch {
    // Ignore corrupted file
  }
  return null;
}

function writeClaimedAdminCredential(cred: StoredAdminCredential): void {
  ensureDataDir();
  fs.writeFileSync(ADMIN_AUTH_TMP_FILE, JSON.stringify(cred), {encoding: 'utf8', mode: 0o600});
  fs.renameSync(ADMIN_AUTH_TMP_FILE, ADMIN_AUTH_FILE);
}

function getEnvAdminPasscode(): string {
  const raw = (process.env.ADMIN_PASSCODE || '').trim();
  if (!raw || /^(?:MY_ADMIN_PASSCODE|YOUR_ADMIN_PASSCODE|<ADMIN_PASSCODE>)$/i.test(raw)) {
    return '';
  }
  return raw;
}

export function getAdminAuthConfigStatus(): {
  configured: boolean;
  source: 'env' | 'claimed' | 'unclaimed';
} {
  if (getEnvAdminPasscode().length > 0) {
    return {configured: true, source: 'env'};
  }
  if (readClaimedAdminCredential() !== null) {
    return {configured: true, source: 'claimed'};
  }
  return {configured: false, source: 'unclaimed'};
}

export function checkAdminRateLimit(clientKey: string): boolean {
  const now = Date.now();
  const entry = loginAttempts.get(clientKey);
  if (!entry || now > entry.resetAt) {
    return true;
  }
  return entry.count < MAX_FAILED_ATTEMPTS;
}

export function recordAdminAuthFailure(clientKey: string): void {
  const now = Date.now();
  if (loginAttempts.size > 500) {
    for (const [k, v] of loginAttempts.entries()) {
      if (now > v.resetAt) loginAttempts.delete(k);
    }
  }
  const entry = loginAttempts.get(clientKey);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(clientKey, {count: 1, resetAt: now + RATE_WINDOW_MS});
  } else {
    entry.count += 1;
  }
}

export function clearAdminAuthFailures(clientKey: string): void {
  loginAttempts.delete(clientKey);
}

function signAdminSessionToken(): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    sub: 'admin',
    jti: crypto.randomBytes(12).toString('hex'),
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SEC,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

export function claimInitialAdminPasscode(
  passcode: string
): {ok: true; token: string} | {ok: false; status: number; error: string} {
  const status = getAdminAuthConfigStatus();
  if (status.source !== 'unclaimed') {
    return {
      ok: false,
      status: 409,
      error: 'Sandi Admin sudah diatur sebelumnya. Silakan masuk menggunakan sandi Admin.',
    };
  }
  const clean = passcode.trim();
  if (clean.length < 6 || clean.length > 128) {
    return {
      ok: false,
      status: 400,
      error: 'Sandi Admin harus terdiri dari 6 sampai 128 karakter.',
    };
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(clean, salt, 64).toString('hex');
  writeClaimedAdminCredential({salt, hash, claimedAtMs: Date.now()});
  return {ok: true, token: signAdminSessionToken()};
}

export function verifyAdminPasscodeLogin(
  passcode: string
): {ok: true; token: string} | {ok: false; status: number; error: string} {
  const clean = passcode.trim();
  if (!clean || clean.length > 128) {
    return {ok: false, status: 400, error: 'Sandi Admin wajib diisi.'};
  }

  const envPasscode = getEnvAdminPasscode();
  if (envPasscode.length > 0) {
    const expectedDigest = crypto.createHash('sha256').update(envPasscode).digest();
    const actualDigest = crypto.createHash('sha256').update(clean).digest();
    if (!crypto.timingSafeEqual(expectedDigest, actualDigest)) {
      return {ok: false, status: 401, error: 'Sandi Admin tidak sesuai.'};
    }
    return {ok: true, token: signAdminSessionToken()};
  }

  const stored = readClaimedAdminCredential();
  if (!stored) {
    return {
      ok: false,
      status: 409,
      error: 'Sandi Admin belum diatur. Buat sandi Admin pertama kali terlebih dahulu.',
    };
  }

  const derived = crypto.scryptSync(clean, stored.salt, 64);
  const storedBuf = Buffer.from(stored.hash, 'hex');
  if (derived.length !== storedBuf.length || !crypto.timingSafeEqual(derived, storedBuf)) {
    return {ok: false, status: 401, error: 'Sandi Admin tidak sesuai.'};
  }
  return {ok: true, token: signAdminSessionToken()};
}

export function changeAdminPasscode(
  currentPasscode: string,
  newPasscode: string
): {ok: true; token: string} | {ok: false; status: number; error: string} {
  if (getEnvAdminPasscode().length > 0) {
    return {
      ok: false,
      status: 409,
      error: 'Sandi Admin diatur melalui Secrets (ADMIN_PASSCODE) dan hanya bisa diubah di Settings > Secrets.',
    };
  }
  const verify = verifyAdminPasscodeLogin(currentPasscode);
  if (!verify.ok) {
    return {ok: false, status: 401, error: 'Sandi Admin saat ini tidak sesuai.'};
  }
  const cleanNew = newPasscode.trim();
  if (cleanNew.length < 6 || cleanNew.length > 128) {
    return {
      ok: false,
      status: 400,
      error: 'Sandi Admin baru harus terdiri dari 6 sampai 128 karakter.',
    };
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(cleanNew, salt, 64).toString('hex');
  writeClaimedAdminCredential({salt, hash, claimedAtMs: Date.now()});
  return {ok: true, token: signAdminSessionToken()};
}

export interface VerifiedAdmin {
  uid: string;
  label: string;
}

export async function verifyAdminAuthHeader(
  authHeader: string | undefined
): Promise<VerifiedAdmin | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  try {
    const expectedSig = crypto
      .createHmac('sha256', SESSION_SIGNING_KEY)
      .update(payloadB64)
      .digest();
    const providedSig = Buffer.from(sigB64, 'base64url');
    if (expectedSig.length !== providedSig.length || !crypto.timingSafeEqual(expectedSig, providedSig)) {
      return null;
    }

    const payload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as {sub?: unknown; jti?: unknown; iat?: unknown; exp?: unknown};

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      payload.sub !== 'admin' ||
      typeof payload.jti !== 'string' ||
      !payload.jti ||
      revokedJtis.has(payload.jti) ||
      typeof payload.exp !== 'number' ||
      payload.exp <= nowSec
    ) {
      return null;
    }

    return {uid: 'admin', label: 'Admin'};
  } catch {
    return null;
  }
}

export function revokeAdminAuthHeader(authHeader: string | undefined): void {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return;
  const parts = authHeader.slice(7).trim().split('.');
  if (parts.length !== 2) return;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {jti?: unknown};
    if (typeof payload.jti === 'string' && payload.jti) {
      revokedJtis.add(payload.jti);
    }
  } catch {
    // Ignore malformed token
  }
}

function normalizeSmartText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeSmart(norm: string): string[] {
  return norm.split(' ').filter((w) => w.length >= 2);
}

class LocalQaBankStore {
  private loaded = false;
  private entriesById = new Map<string, ServerQaEntry>();
  private idByPairKey = new Map<string, string>();
  private idsByNormQ = new Map<string, Set<string>>();
  private smartQById = new Map<string, string>();
  private updatedAt = Date.now();
  private cachedGzipActive: Buffer | null = null;
  private cachedGzipAll: Buffer | null = null;

  private invalidateCaches(): void {
    this.cachedGzipActive = null;
    this.cachedGzipAll = null;
  }

  private indexEntry(entry: ServerQaEntry): void {
    const pairKey = normalizePairKey(entry.question, entry.answer);
    this.entriesById.set(entry.id, entry);
    this.idByPairKey.set(pairKey, entry.id);
    const normQ = normalizeSmartText(entry.question);
    this.smartQById.set(entry.id, normQ);
    if (normQ) {
      let bucket = this.idsByNormQ.get(normQ);
      if (!bucket) {
        bucket = new Set<string>();
        this.idsByNormQ.set(normQ, bucket);
      }
      bucket.add(entry.id);
    }
  }

  private unindexEntry(entry: ServerQaEntry): void {
    this.entriesById.delete(entry.id);
    this.idByPairKey.delete(normalizePairKey(entry.question, entry.answer));
    const oldNormQ = this.smartQById.get(entry.id);
    if (oldNormQ) {
      const bucket = this.idsByNormQ.get(oldNormQ);
      if (bucket) {
        bucket.delete(entry.id);
        if (bucket.size === 0) this.idsByNormQ.delete(oldNormQ);
      }
    }
    this.smartQById.delete(entry.id);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (fs.existsSync(DATA_GZ_FILE)) {
        const raw = zlib.gunzipSync(fs.readFileSync(DATA_GZ_FILE)).toString('utf8');
        const parsed = JSON.parse(raw) as {v?: number; updatedAt?: unknown; rows?: unknown; items?: unknown};
        if (Array.isArray(parsed.rows)) {
          for (const tuple of parsed.rows) {
            if (!Array.isArray(tuple) || tuple.length < 3) continue;
            const rawId = typeof tuple[0] === 'string' && SAFE_ID_RE.test(tuple[0]) ? tuple[0] : generateId();
            const q = typeof tuple[1] === 'string' ? tuple[1].trim().slice(0, MAX_QUESTION_LEN) : '';
            const a = typeof tuple[2] === 'string' ? tuple[2].trim().slice(0, MAX_ANSWER_LEN) : '';
            if (!q || !a) continue;
            const key = normalizePairKey(q, a);
            if (!key || this.idByPairKey.has(key)) continue;
            const matchMode: 'smart' | 'exact' = tuple[3] === 1 || tuple[3] === 'exact' ? 'exact' : 'smart';
            const isActive = tuple[4] !== 0 && tuple[4] !== false;
            const ts = typeof tuple[5] === 'number' ? tuple[5] : Date.now();
            const choices = Array.isArray(tuple[6])
              ? tuple[6]
                  .filter((c): c is string => typeof c === 'string')
                  .map((c) => c.trim().slice(0, MAX_CHOICE_LEN))
                  .filter(Boolean)
                  .slice(0, MAX_CHOICES)
              : [];
            this.indexEntry({
              id: rawId,
              question: q,
              answer: a,
              choices,
              matchMode,
              isActive,
              sourceUrl: '',
              createdBy: 'admin',
              createdAtMs: ts,
              updatedAtMs: ts,
            });
          }
          if (typeof parsed.updatedAt === 'number') {
            this.updatedAt = parsed.updatedAt;
          }
          return;
        }
      }

      if (fs.existsSync(LEGACY_DATA_FILE)) {
        const raw = fs.readFileSync(LEGACY_DATA_FILE, 'utf8');
        const parsed = JSON.parse(raw) as {items?: unknown; updatedAt?: unknown};
        if (Array.isArray(parsed.items)) {
          for (const row of parsed.items) {
            if (!row || typeof row !== 'object') continue;
            const rec = row as Partial<ServerQaEntry>;
            const q = typeof rec.question === 'string' ? rec.question.trim().slice(0, MAX_QUESTION_LEN) : '';
            const a = typeof rec.answer === 'string' ? rec.answer.trim().slice(0, MAX_ANSWER_LEN) : '';
            if (!q || !a) continue;
            const key = normalizePairKey(q, a);
            if (!key || this.idByPairKey.has(key)) continue;
            const id =
              typeof rec.id === 'string' && SAFE_ID_RE.test(rec.id) ? rec.id : generateId();
            this.indexEntry({
              id,
              question: q,
              answer: a,
              choices: Array.isArray(rec.choices)
                ? rec.choices
                    .filter((c): c is string => typeof c === 'string')
                    .map((c) => c.trim().slice(0, MAX_CHOICE_LEN))
                    .filter(Boolean)
                    .slice(0, MAX_CHOICES)
                : [],
              matchMode: rec.matchMode === 'exact' ? 'exact' : 'smart',
              isActive: rec.isActive !== false,
              sourceUrl: typeof rec.sourceUrl === 'string' ? rec.sourceUrl.slice(0, MAX_SOURCE_URL_LEN) : '',
              createdBy: typeof rec.createdBy === 'string' ? rec.createdBy.slice(0, 128) : '',
              createdAtMs: typeof rec.createdAtMs === 'number' ? rec.createdAtMs : Date.now(),
              updatedAtMs: typeof rec.updatedAtMs === 'number' ? rec.updatedAtMs : Date.now(),
            });
          }
        }
        if (typeof parsed.updatedAt === 'number') {
          this.updatedAt = parsed.updatedAt;
        }
        // Automatically migrate bloated uncompressed JSON into compact ~2.5 MB gzip file
        this.persist();
        try {
          if (fs.existsSync(DATA_GZ_FILE)) {
            fs.unlinkSync(LEGACY_DATA_FILE);
          }
        } catch {
          // Non-fatal if cleanup fails
        }
      }
    } catch (err) {
      console.error('Failed to load local QA bank file:', err);
    }
  }

  private persist(): void {
    this.updatedAt = Date.now();
    this.invalidateCaches();
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, {recursive: true});
      }
      const rows = Array.from(this.entriesById.values()).map((it) =>
        it.choices.length > 0
          ? [it.id, it.question, it.answer, it.matchMode === 'exact' ? 1 : 0, it.isActive ? 1 : 0, it.updatedAtMs, it.choices]
          : [it.id, it.question, it.answer, it.matchMode === 'exact' ? 1 : 0, it.isActive ? 1 : 0, it.updatedAtMs]
      );
      const gz = zlib.gzipSync(JSON.stringify({v: 2, updatedAt: this.updatedAt, rows}), {level: 6});
      fs.writeFileSync(DATA_GZ_TMP_FILE, gz);
      fs.renameSync(DATA_GZ_TMP_FILE, DATA_GZ_FILE);
    } catch (err) {
      console.error('Failed to persist local QA bank file:', err);
    }
  }

  getStats(): {total: number; activeCount: number; inactiveCount: number; updatedAt: number} {
    this.ensureLoaded();
    let activeCount = 0;
    let inactiveCount = 0;
    for (const item of this.entriesById.values()) {
      if (item.isActive) activeCount++;
      else inactiveCount++;
    }
    return {
      total: this.entriesById.size,
      activeCount,
      inactiveCount,
      updatedAt: this.updatedAt,
    };
  }

  listPaginated(opts: {
    includeInactive: boolean;
    search?: string;
    status?: 'all' | 'active' | 'inactive';
    offset?: number;
    limit?: number;
  }): {
    items: ServerQaEntry[];
    total: number;
    filteredTotal: number;
    activeCount: number;
    inactiveCount: number;
    updatedAt: number;
  } {
    this.ensureLoaded();
    const term = (opts.search || '').trim().toLowerCase();
    const status = opts.includeInactive ? opts.status || 'all' : 'active';
    const offset = Math.max(0, Math.floor(opts.offset || 0));
    const limit = Math.min(500, Math.max(1, Math.floor(opts.limit || 50)));

    let activeCount = 0;
    let inactiveCount = 0;
    const matched: ServerQaEntry[] = [];

    for (const item of this.entriesById.values()) {
      if (item.isActive) activeCount++;
      else inactiveCount++;

      if (!opts.includeInactive && !item.isActive) continue;
      if (status === 'active' && !item.isActive) continue;
      if (status === 'inactive' && item.isActive) continue;
      if (term) {
        if (
          !item.question.toLowerCase().includes(term) &&
          !item.answer.toLowerCase().includes(term)
        ) {
          continue;
        }
      }
      matched.push(item);
    }

    matched.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return {
      items: matched.slice(offset, offset + limit),
      total: opts.includeInactive ? activeCount + inactiveCount : activeCount,
      filteredTotal: matched.length,
      activeCount,
      inactiveCount: opts.includeInactive ? inactiveCount : 0,
      updatedAt: this.updatedAt,
    };
  }

  getCompactGzipBuffer(includeInactive: boolean): Buffer {
    this.ensureLoaded();
    const cached = includeInactive ? this.cachedGzipAll : this.cachedGzipActive;
    if (cached) return cached;

    const rows: unknown[] = [];
    for (const item of this.entriesById.values()) {
      if (!includeInactive && !item.isActive) continue;
      rows.push([
        item.id,
        item.question,
        item.answer,
        item.matchMode === 'exact' ? 1 : 0,
        item.isActive ? 1 : 0,
        item.updatedAtMs,
      ]);
    }
    const gz = zlib.gzipSync(
      JSON.stringify({compact: true, updatedAt: this.updatedAt, total: rows.length, rows}),
      {level: 6}
    );
    if (includeInactive) this.cachedGzipAll = gz;
    else this.cachedGzipActive = gz;
    return gz;
  }

  matchQuestions(
    queries: Array<{id: string; question: string}>
  ): Array<{
    id: string;
    question: string;
    answer: string;
    matchMode: 'smart' | 'exact';
    isActive: boolean;
  }> {
    this.ensureLoaded();
    const results: Array<{
      id: string;
      question: string;
      answer: string;
      matchMode: 'smart' | 'exact';
      isActive: boolean;
    }> = [];
    const seenResultIds = new Set<string>();

    for (const qItem of queries.slice(0, 40)) {
      const rawQ = (qItem.question || '').trim();
      const screenNorm = normalizeSmartText(rawQ);
      if (!screenNorm || screenNorm.length < 3) continue;

      let bestEntry: ServerQaEntry | null = null;
      let bestScore = 0;

      // 1. O(1) exact normalized question match
      const exactBucket = this.idsByNormQ.get(screenNorm);
      if (exactBucket) {
        for (const id of exactBucket) {
          const entry = this.entriesById.get(id);
          if (entry && entry.isActive) {
            bestEntry = entry;
            bestScore = 1000;
            break;
          }
        }
      }

      // 2. Fast smart fallback (substring / high token overlap) when no exact match
      if (!bestEntry) {
        const screenTokens = tokenizeSmart(screenNorm);
        const screenTokenSet = new Set(screenTokens);

        for (const [id, entry] of this.entriesById.entries()) {
          if (!entry.isActive) continue;
          const dbNorm = this.smartQById.get(id) || '';
          if (!dbNorm || dbNorm.length < 4) continue;

          if (entry.matchMode === 'exact') {
            if (dbNorm === screenNorm) {
              bestEntry = entry;
              bestScore = 1000;
              break;
            }
            continue;
          }

          if (
            dbNorm.length >= 10 &&
            (screenNorm.includes(dbNorm) || dbNorm.includes(screenNorm))
          ) {
            const minLen = Math.min(screenNorm.length, dbNorm.length);
            const maxLen = Math.max(screenNorm.length, dbNorm.length);
            const ratio = minLen / maxLen;
            if (ratio >= 0.45) {
              const score = 800 + Math.round(ratio * 150);
              if (score > bestScore) {
                bestScore = score;
                bestEntry = entry;
              }
              continue;
            }
          }

          if (screenTokens.length >= 3) {
            const dbTokens = tokenizeSmart(dbNorm);
            if (dbTokens.length < 3) continue;
            // Fast length-ratio pre-filter to skip non-candidates quickly
            const lenRatio = Math.min(dbTokens.length, screenTokens.length) / Math.max(dbTokens.length, screenTokens.length);
            if (lenRatio < 0.5) continue;

            let overlap = 0;
            for (const tok of dbTokens) {
              if (screenTokenSet.has(tok)) overlap++;
            }
            const precision = overlap / dbTokens.length;
            const recall = overlap / screenTokens.length;
            if (precision >= 0.78 && recall >= 0.72) {
              const score = Math.round(((precision + recall) / 2) * 750);
              if (score > bestScore) {
                bestScore = score;
                bestEntry = entry;
              }
            }
          }
        }
      }

      if (bestEntry && !seenResultIds.has(bestEntry.id)) {
        seenResultIds.add(bestEntry.id);
        results.push({
          id: bestEntry.id,
          question: bestEntry.question,
          answer: bestEntry.answer,
          matchMode: bestEntry.matchMode,
          isActive: true,
        });
      }
    }

    return results;
  }

  list(includeInactive: boolean): {items: ServerQaEntry[]; updatedAt: number} {
    this.ensureLoaded();
    const items = Array.from(this.entriesById.values())
      .filter((item) => includeInactive || item.isActive)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return {items, updatedAt: this.updatedAt};
  }

  upsertSingle(input: {
    question: string;
    answer: string;
    choices?: string[];
    matchMode?: 'smart' | 'exact';
    isActive?: boolean;
    sourceUrl?: string;
    createdBy: string;
  }): {entry: ServerQaEntry; created: boolean} {
    this.ensureLoaded();
    const question = input.question.trim().slice(0, MAX_QUESTION_LEN);
    const answer = input.answer.trim().slice(0, MAX_ANSWER_LEN);
    if (!question || !answer) {
      throw new Error('Soal dan jawaban wajib diisi.');
    }
    const choices = (input.choices || [])
      .filter((c): c is string => typeof c === 'string')
      .map((c) => c.trim().slice(0, MAX_CHOICE_LEN))
      .filter(Boolean)
      .slice(0, MAX_CHOICES);
    const matchMode = input.matchMode === 'exact' ? 'exact' : 'smart';
    const isActive = input.isActive !== false;
    const sourceUrl = (input.sourceUrl || '').trim().slice(0, MAX_SOURCE_URL_LEN);

    const key = normalizePairKey(question, answer);
    const existingId = this.idByPairKey.get(key);
    const now = Date.now();

    if (existingId) {
      const existing = this.entriesById.get(existingId)!;
      this.unindexEntry(existing);
      const updated: ServerQaEntry = {
        ...existing,
        question,
        answer,
        choices: choices.length > 0 ? choices : existing.choices,
        matchMode,
        isActive,
        sourceUrl: sourceUrl || existing.sourceUrl,
        updatedAtMs: now,
      };
      this.indexEntry(updated);
      this.persist();
      return {entry: updated, created: false};
    }

    const id = generateId();
    const created: ServerQaEntry = {
      id,
      question,
      answer,
      choices,
      matchMode,
      isActive,
      sourceUrl,
      createdBy: input.createdBy.slice(0, 128),
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.indexEntry(created);
    this.persist();
    return {entry: created, created: true};
  }

  upsertBulk(params: {
    rows: Array<{
      question?: unknown;
      answer?: unknown;
      choices?: unknown;
      matchMode?: unknown;
      isActive?: unknown;
    }>;
    defaultMatchMode?: 'smart' | 'exact';
    sourceUrl?: string;
    createdBy: string;
  }): {added: number; updated: number; total: number} {
    this.ensureLoaded();
    const safeRows = params.rows.slice(0, MAX_BULK_ROWS);
    const defaultMatchMode = params.defaultMatchMode === 'exact' ? 'exact' : 'smart';
    const sourceUrl = (params.sourceUrl || '').trim().slice(0, MAX_SOURCE_URL_LEN);
    const now = Date.now();

    let added = 0;
    let updated = 0;

    for (let i = 0; i < safeRows.length; i++) {
      const row = safeRows[i];
      if (!row || typeof row !== 'object') continue;
      const question =
        typeof row.question === 'string' ? row.question.trim().slice(0, MAX_QUESTION_LEN) : '';
      const answer =
        typeof row.answer === 'string' ? row.answer.trim().slice(0, MAX_ANSWER_LEN) : '';
      if (!question || !answer) continue;

      const key = normalizePairKey(question, answer);

      const choices = Array.isArray(row.choices)
        ? row.choices
            .filter((c): c is string => typeof c === 'string')
            .map((c) => c.trim().slice(0, MAX_CHOICE_LEN))
            .filter(Boolean)
            .slice(0, MAX_CHOICES)
        : [];
      const matchMode =
        row.matchMode === 'exact'
          ? 'exact'
          : row.matchMode === 'smart'
          ? 'smart'
          : defaultMatchMode;
      const isActive = row.isActive !== false;

      const existingId = this.idByPairKey.get(key);
      if (existingId) {
        const existing = this.entriesById.get(existingId)!;
        this.unindexEntry(existing);
        this.indexEntry({
          ...existing,
          question,
          answer,
          choices: choices.length > 0 ? choices : existing.choices,
          matchMode,
          isActive,
          sourceUrl: sourceUrl || existing.sourceUrl,
          updatedAtMs: now + i,
        });
        updated++;
      } else {
        const id = generateId();
        this.indexEntry({
          id,
          question,
          answer,
          choices,
          matchMode,
          isActive,
          sourceUrl,
          createdBy: params.createdBy.slice(0, 128),
          createdAtMs: now + i,
          updatedAtMs: now + i,
        });
        added++;
      }
    }

    if (added > 0 || updated > 0) {
      this.persist();
    }

    return {added, updated, total: this.entriesById.size};
  }

  updateByIdOrPair(
    id: string,
    patch: {
      originalQuestion?: unknown;
      originalAnswer?: unknown;
      question?: unknown;
      answer?: unknown;
      choices?: unknown;
      matchMode?: unknown;
      isActive?: unknown;
      sourceUrl?: unknown;
    }
  ): ServerQaEntry | null {
    this.ensureLoaded();
    let targetId = SAFE_ID_RE.test(id) && this.entriesById.has(id) ? id : '';
    if (
      !targetId &&
      typeof patch.originalQuestion === 'string' &&
      typeof patch.originalAnswer === 'string'
    ) {
      const lookupKey = normalizePairKey(patch.originalQuestion, patch.originalAnswer);
      const foundId = this.idByPairKey.get(lookupKey);
      if (foundId && this.entriesById.has(foundId)) {
        targetId = foundId;
      }
    }
    if (!targetId) return null;
    const existing = this.entriesById.get(targetId)!;

    const nextQuestion =
      typeof patch.question === 'string'
        ? patch.question.trim().slice(0, MAX_QUESTION_LEN)
        : existing.question;
    const nextAnswer =
      typeof patch.answer === 'string'
        ? patch.answer.trim().slice(0, MAX_ANSWER_LEN)
        : existing.answer;
    if (!nextQuestion || !nextAnswer) {
      throw new Error('Soal dan jawaban wajib diisi.');
    }

    const oldKey = normalizePairKey(existing.question, existing.answer);
    const newKey = normalizePairKey(nextQuestion, nextAnswer);
    this.unindexEntry(existing);
    if (oldKey !== newKey) {
      const conflictId = this.idByPairKey.get(newKey);
      if (conflictId && conflictId !== targetId) {
        const conflict = this.entriesById.get(conflictId);
        if (conflict) this.unindexEntry(conflict);
      }
    }

    const nextEntry: ServerQaEntry = {
      ...existing,
      question: nextQuestion,
      answer: nextAnswer,
      choices: Array.isArray(patch.choices)
        ? patch.choices
            .filter((c): c is string => typeof c === 'string')
            .map((c) => c.trim().slice(0, MAX_CHOICE_LEN))
            .filter(Boolean)
            .slice(0, MAX_CHOICES)
        : existing.choices,
      matchMode:
        patch.matchMode === 'exact'
          ? 'exact'
          : patch.matchMode === 'smart'
          ? 'smart'
          : existing.matchMode,
      isActive: typeof patch.isActive === 'boolean' ? patch.isActive : existing.isActive,
      sourceUrl:
        typeof patch.sourceUrl === 'string'
          ? patch.sourceUrl.trim().slice(0, MAX_SOURCE_URL_LEN)
          : existing.sourceUrl,
      updatedAtMs: Date.now(),
    };

    this.indexEntry(nextEntry);
    this.persist();
    return nextEntry;
  }

  deleteByIdOrPair(id: string, question?: string, answer?: string): boolean {
    this.ensureLoaded();
    let targetId = SAFE_ID_RE.test(id) && this.entriesById.has(id) ? id : '';
    if (!targetId && typeof question === 'string' && typeof answer === 'string') {
      const lookupKey = normalizePairKey(question, answer);
      const foundId = this.idByPairKey.get(lookupKey);
      if (foundId && this.entriesById.has(foundId)) {
        targetId = foundId;
      }
    }
    if (!targetId) return false;
    const existing = this.entriesById.get(targetId)!;
    this.unindexEntry(existing);
    this.persist();
    return true;
  }

  clearAll(): number {
    this.ensureLoaded();
    const count = this.entriesById.size;
    this.entriesById.clear();
    this.idByPairKey.clear();
    this.idsByNormQ.clear();
    this.smartQById.clear();
    this.persist();
    return count;
  }
}

export const qaBankStore = new LocalQaBankStore();
