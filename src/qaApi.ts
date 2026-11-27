import {
  AdminSessionExpiredError,
  getAdminSessionToken,
  notifyAdminSessionExpired,
} from './adminAuth';
import {
  clearAllCloudQa,
  CloudQuotaError,
  createSingleCloudQa,
  deleteCloudQaItem,
  loadCloudQaBank,
  saveRowsToCloudBundles,
  updateCloudQaItem,
} from './cloudQaStore';
import {auth} from './firebase';
import {
  clearAllLocalQaEntries,
  deleteLocalQaByIdOrPair,
  loadLocalQaEntries,
  normalizeQaPairKey,
  replaceAllLocalQaEntries,
  saveLocalQaEntries,
  updateLocalQaByIdOrPair,
  type LocalQaEntry,
} from './localQaStore';
import {QA_LIMITS, type BulkQaInputRow, type MatchMode, type QaEntry} from './qaTypes';
import {
  clearTampermonkeyQaEntries,
  detectTampermonkeyBridge,
  isTampermonkeyCachedConnected,
  loadTampermonkeyQaEntries,
  saveTampermonkeyQaEntries,
} from './tampermonkeyBridge';

export interface BulkSaveResult {
  added: number;
  updated: number;
  totalSaved: number;
  syncedToCloud: boolean;
  bundlesWritten: number;
  syncedToServer: boolean;
  syncedToTampermonkey: boolean;
  cloudQuotaExceeded?: boolean;
}

export interface QaLoadMeta {
  items: QaEntry[];
  cloudCount: number;
  serverCount: number;
  cloudQuotaExceeded: boolean;
}

const MAX_IDB_CACHE_ITEMS = 8000;
const MAX_TM_SYNC_ITEMS = 25000;

function getAdminAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const token = getAdminSessionToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function throwIfAdminAuthRejected(resp: Response): void {
  if (resp.status === 401 || resp.status === 403) {
    notifyAdminSessionExpired();
    throw new AdminSessionExpiredError();
  }
}

function isCloudAdminReady(): boolean {
  return Boolean(auth.currentUser && auth.currentUser.emailVerified);
}

function toLocalEntry(item: QaEntry, pendingCloudSync = false): LocalQaEntry {
  return {
    id: item.id,
    question: item.question,
    answer: item.answer,
    choices: item.choices || [],
    matchMode: item.matchMode === 'exact' ? 'exact' : 'smart',
    isActive: item.isActive !== false,
    sourceUrl: item.sourceUrl || '',
    createdBy: item.createdBy || '',
    updatedAtMs: item.updatedAtMs || Date.now(),
    pendingCloudSync,
  };
}

function decodeServerQaPayload(data: unknown): QaEntry[] {
  if (!data || typeof data !== 'object') return [];
  const rec = data as {compact?: boolean; rows?: unknown[]; items?: QaEntry[]};
  if (rec.compact && Array.isArray(rec.rows)) {
    const out: QaEntry[] = new Array(rec.rows.length);
    let count = 0;
    for (let i = 0; i < rec.rows.length; i++) {
      const t = rec.rows[i];
      if (!Array.isArray(t) || t.length < 3) continue;
      const q = typeof t[1] === 'string' ? t[1] : '';
      const a = typeof t[2] === 'string' ? t[2] : '';
      if (!q || !a) continue;
      const ts = typeof t[5] === 'number' ? t[5] : 0;
      out[count++] = {
        id: typeof t[0] === 'string' ? t[0] : `srv_${i}`,
        question: q,
        answer: a,
        choices: [],
        matchMode: t[3] === 1 || t[3] === 'exact' ? 'exact' : 'smart',
        isActive: t[4] !== 0 && t[4] !== false,
        sourceUrl: '',
        createdBy: 'admin',
        createdAtMs: ts,
        updatedAtMs: ts,
      };
    }
    out.length = count;
    return out;
  }
  if (Array.isArray(rec.items)) {
    return rec.items;
  }
  return [];
}

async function fetchServerQaBank(): Promise<{ok: boolean; items: QaEntry[]}> {
  try {
    const resp = await fetch('/api/qa', {headers: getAdminAuthHeaders()});
    if (!resp.ok) return {ok: false, items: []};
    const data = await resp.json();
    return {ok: true, items: decodeServerQaPayload(data)};
  } catch {
    return {ok: false, items: []};
  }
}

export async function matchQuestionsOnServer(
  questions: Array<{id: string; question: string}>
): Promise<
  Array<{
    id: string;
    question: string;
    answer: string;
    matchMode: MatchMode;
    isActive: boolean;
  }>
> {
  if (questions.length === 0) return [];
  try {
    const resp = await fetch('/api/qa/match', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({questions}),
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      matches?: Array<{
        id: string;
        question: string;
        answer: string;
        matchMode: MatchMode;
        isActive: boolean;
      }>;
    };
    return Array.isArray(data.matches) ? data.matches : [];
  } catch {
    return [];
  }
}

export async function loadQaBankDetailed(includeInactive: boolean): Promise<QaLoadMeta> {
  const [serverRes, cloudRes, localEntries, tmItems] = await Promise.all([
    fetchServerQaBank(),
    loadCloudQaBank(includeInactive),
    loadLocalQaEntries().catch(() => [] as LocalQaEntry[]),
    loadTampermonkeyQaEntries().catch(() => null),
  ]);

  const byKey = new Map<string, QaEntry>();

  // 1. Server compact store (fast gzipped baked-in seed + dev uploads)
  for (const item of serverRes.items) {
    if (!item?.question || !item?.answer) continue;
    if (!includeInactive && !item.isActive) continue;
    const k = normalizeQaPairKey(item.question, item.answer);
    if (k && !byKey.has(k)) byKey.set(k, item);
  }

  // 2. Google Cloud Firestore (authoritative cloud layer persisting across publish & deploys!)
  for (const item of cloudRes.items) {
    if (!item?.question || !item?.answer) continue;
    if (!includeInactive && !item.isActive) continue;
    const k = normalizeQaPairKey(item.question, item.answer);
    if (!k) continue;
    // Cloud entry wins so post-publish edits/additions always take precedence
    byKey.set(k, item);
  }

  // 3. Offline / Tampermonkey fallback items (only when not already present)
  if (!serverRes.ok && cloudRes.items.length === 0) {
    for (const item of localEntries) {
      if (!item?.question || !item?.answer) continue;
      if (!includeInactive && !item.isActive) continue;
      const k = normalizeQaPairKey(item.question, item.answer);
      if (k && !byKey.has(k)) byKey.set(k, item);
    }
  } else {
    for (const item of localEntries) {
      if (!item.pendingCloudSync) continue;
      if (!includeInactive && !item.isActive) continue;
      const k = normalizeQaPairKey(item.question, item.answer);
      if (k && !byKey.has(k)) byKey.set(k, item);
    }
  }

  if (tmItems && tmItems.length > 0 && byKey.size === 0) {
    for (const item of tmItems) {
      if (!item?.question || !item?.answer) continue;
      if (!includeInactive && !item.isActive) continue;
      const k = normalizeQaPairKey(item.question, item.answer);
      if (k && !byKey.has(k)) byKey.set(k, item);
    }
  }

  const merged = Array.from(byKey.values());
  // Sort newest first (keep O(n log n) clean even for 93k items)
  merged.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));

  // Only cache moderate lists in IndexedDB so 93k+ banks never block the UI thread
  if (merged.length <= MAX_IDB_CACHE_ITEMS && (serverRes.ok || cloudRes.items.length > 0)) {
    void replaceAllLocalQaEntries(merged.map((it) => toLocalEntry(it, false))).catch(() => {});
  }

  return {
    items: merged,
    cloudCount: cloudRes.items.length,
    serverCount: serverRes.items.length,
    cloudQuotaExceeded: cloudRes.quotaExceeded,
  };
}

export async function loadQaBank(includeInactive: boolean): Promise<QaEntry[]> {
  const res = await loadQaBankDetailed(includeInactive);
  return res.items;
}

export async function syncBankToTampermonkey(items: QaEntry[]): Promise<boolean> {
  const status = await detectTampermonkeyBridge();
  if (!status.connected) return false;
  return saveTampermonkeyQaEntries(items.slice(0, MAX_TM_SYNC_ITEMS));
}

export async function createQaItem(params: {
  question: string;
  answer: string;
  choices?: string[];
  matchMode: MatchMode;
  isActive: boolean;
  sourceUrl?: string;
  uid: string;
}): Promise<QaEntry> {
  const question = params.question.trim().slice(0, QA_LIMITS.QUESTION_MAX);
  const answer = params.answer.trim().slice(0, QA_LIMITS.ANSWER_MAX);
  if (!question || !answer) {
    throw new Error('Soal dan jawaban wajib diisi.');
  }

  let cloudEntry: QaEntry | null = null;
  let cloudQuotaHit = false;
  if (isCloudAdminReady()) {
    try {
      cloudEntry = await createSingleCloudQa({
        question,
        answer,
        choices: params.choices,
        matchMode: params.matchMode,
        isActive: params.isActive,
        sourceUrl: params.sourceUrl,
      });
    } catch (err) {
      if (err instanceof CloudQuotaError) {
        cloudQuotaHit = true;
      } else {
        throw err;
      }
    }
  }

  let serverEntry: QaEntry | null = null;
  if (getAdminSessionToken()) {
    try {
      const resp = await fetch('/api/qa', {
        method: 'POST',
        headers: getAdminAuthHeaders(),
        body: JSON.stringify({
          question,
          answer,
          choices: params.choices || [],
          matchMode: params.matchMode,
          isActive: params.isActive,
          sourceUrl: params.sourceUrl || '',
        }),
      });
      if (!cloudEntry) {
        throwIfAdminAuthRejected(resp);
      }
      if (resp.ok) {
        const data = (await resp.json()) as {entry?: QaEntry};
        if (data.entry) serverEntry = data.entry;
      }
    } catch (err) {
      if (!cloudEntry && err instanceof AdminSessionExpiredError) throw err;
    }
  }

  const now = Date.now();
  const saved: QaEntry = cloudEntry ||
    serverEntry || {
      id: `loc_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      question,
      answer,
      choices: params.choices || [],
      matchMode: params.matchMode,
      isActive: params.isActive,
      sourceUrl: params.sourceUrl || '',
      createdBy: params.uid || 'admin',
      createdAtMs: now,
      updatedAtMs: now,
    };

  if (!cloudEntry && !serverEntry && cloudQuotaHit) {
    await saveLocalQaEntries([toLocalEntry(saved, true)]).catch(() => {});
    throw new CloudQuotaError();
  }

  await saveLocalQaEntries([toLocalEntry(saved, !cloudEntry && !serverEntry)]).catch(() => {});
  return saved;
}

export async function saveQaRowsBatch(params: {
  rows: BulkQaInputRow[];
  matchMode: MatchMode;
  sourceUrl?: string;
  uid: string;
  title?: string;
  onProgress?: (done: number, total: number) => void;
}): Promise<BulkSaveResult> {
  const deduped = new Map<string, BulkQaInputRow>();
  for (const row of params.rows) {
    const q = (row.question || '').trim().slice(0, QA_LIMITS.QUESTION_MAX);
    const a = (row.answer || '').trim().slice(0, QA_LIMITS.ANSWER_MAX);
    if (!q || !a) continue;
    const key = normalizeQaPairKey(q, a);
    if (!key) continue;
    deduped.set(key, {
      question: q,
      answer: a,
      choices: row.choices?.slice(0, QA_LIMITS.CHOICES_MAX_ITEMS) || [],
      matchMode: row.matchMode || params.matchMode,
      isActive: row.isActive,
    });
  }

  const uniqueRows = Array.from(deduped.values());
  const total = uniqueRows.length;
  if (total === 0) {
    return {
      added: 0,
      updated: 0,
      totalSaved: 0,
      syncedToCloud: false,
      bundlesWritten: 0,
      syncedToServer: false,
      syncedToTampermonkey: false,
    };
  }

  let syncedToCloud = false;
  let bundlesWritten = 0;
  let cloudQuotaExceeded = false;

  // 1. Save to Google Cloud Firestore as packed 500-item bundles (persists across publish!)
  if (isCloudAdminReady()) {
    try {
      const cloudRes = await saveRowsToCloudBundles({
        rows: uniqueRows,
        matchMode: params.matchMode,
        sourceUrl: params.sourceUrl,
        title: params.title || 'Upload Bank Soal',
        onProgress: (done, t) => params.onProgress?.(Math.round(done * 0.75), t),
      });
      if (cloudRes.bundlesWritten > 0) {
        syncedToCloud = true;
        bundlesWritten = cloudRes.bundlesWritten;
      }
    } catch (err) {
      if (err instanceof CloudQuotaError) {
        cloudQuotaExceeded = true;
      } else {
        throw err;
      }
    }
  }

  // 2. Also mirror to Express server store when passcode token is active
  let totalAdded = 0;
  let totalUpdated = 0;
  let syncedToServer = false;

  if (getAdminSessionToken()) {
    const SERVER_CHUNK = 2500;
    try {
      const headers = getAdminAuthHeaders();
      let allServerChunksOk = true;
      for (let i = 0; i < total; i += SERVER_CHUNK) {
        const slice = uniqueRows.slice(i, i + SERVER_CHUNK);
        const resp = await fetch('/api/qa/bulk', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            rows: slice,
            matchMode: params.matchMode,
            sourceUrl: params.sourceUrl || '',
          }),
        });
        if (!syncedToCloud) {
          throwIfAdminAuthRejected(resp);
        }
        if (!resp.ok) {
          allServerChunksOk = false;
          break;
        }
        const data = (await resp.json()) as {added?: number; updated?: number};
        totalAdded += data.added || 0;
        totalUpdated += data.updated || 0;
        if (!syncedToCloud) {
          params.onProgress?.(Math.min(total, i + slice.length), total);
        }
      }
      syncedToServer = allServerChunksOk;
    } catch (err) {
      if (!syncedToCloud && err instanceof AdminSessionExpiredError) throw err;
      syncedToServer = false;
    }
  }

  // 3. Cache locally if small or unsynced
  if (total <= MAX_IDB_CACHE_ITEMS || (!syncedToCloud && !syncedToServer)) {
    const now = Date.now();
    const localBatch: LocalQaEntry[] = uniqueRows.slice(0, MAX_IDB_CACHE_ITEMS).map((r, idx) => ({
      id: `loc_${now.toString(36)}_${idx}`,
      question: r.question,
      answer: r.answer,
      choices: r.choices || [],
      matchMode: r.matchMode || params.matchMode,
      isActive: r.isActive !== false,
      sourceUrl: params.sourceUrl || '',
      createdBy: params.uid || 'admin',
      updatedAtMs: now + idx,
      pendingCloudSync: !syncedToCloud && !syncedToServer,
    }));
    await saveLocalQaEntries(localBatch).catch(() => {});
  }

  // 4. Mirror to Tampermonkey if active
  let syncedToTampermonkey = false;
  if (isTampermonkeyCachedConnected() && total <= MAX_TM_SYNC_ITEMS) {
    const existingTm = (await loadTampermonkeyQaEntries().catch(() => null)) || [];
    const byKey = new Map<string, QaEntry>();
    for (const it of existingTm) {
      byKey.set(normalizeQaPairKey(it.question, it.answer), it);
    }
    const now = Date.now();
    uniqueRows.forEach((r, idx) => {
      const k = normalizeQaPairKey(r.question, r.answer);
      byKey.set(k, {
        id: `tm_${now.toString(36)}_${idx}`,
        question: r.question,
        answer: r.answer,
        choices: r.choices || [],
        matchMode: r.matchMode || params.matchMode,
        isActive: r.isActive !== false,
        sourceUrl: params.sourceUrl || '',
        createdBy: params.uid || 'admin',
        createdAtMs: now + idx,
        updatedAtMs: now + idx,
      });
    });
    syncedToTampermonkey = await saveTampermonkeyQaEntries(
      Array.from(byKey.values()).slice(0, MAX_TM_SYNC_ITEMS)
    );
  }

  params.onProgress?.(total, total);

  return {
    added: syncedToServer ? totalAdded : total,
    updated: syncedToServer ? totalUpdated : 0,
    totalSaved: total,
    syncedToCloud,
    bundlesWritten,
    syncedToServer,
    syncedToTampermonkey,
    cloudQuotaExceeded,
  };
}

export async function backupBankToCloud(
  allItems: QaEntry[],
  onProgress?: (done: number, total: number) => void
): Promise<{savedRows: number; bundlesWritten: number; skippedExisting: number}> {
  if (!isCloudAdminReady()) {
    throw new Error('Masuk dengan akun Google Admin terlebih dahulu untuk mencadangkan ke Cloud.');
  }
  const existingCloud = await loadCloudQaBank(true);
  if (existingCloud.quotaExceeded) {
    throw new CloudQuotaError();
  }
  const existingKeys = new Set(
    existingCloud.items.map((it) => normalizeQaPairKey(it.question, it.answer))
  );
  const rowsToPush: BulkQaInputRow[] = [];
  let skippedExisting = 0;
  for (const item of allItems) {
    const k = normalizeQaPairKey(item.question, item.answer);
    if (!k) continue;
    if (existingKeys.has(k)) {
      skippedExisting++;
      continue;
    }
    rowsToPush.push({
      question: item.question,
      answer: item.answer,
      matchMode: item.matchMode,
      isActive: item.isActive,
    });
  }
  if (rowsToPush.length === 0) {
    return {savedRows: 0, bundlesWritten: 0, skippedExisting};
  }
  const res = await saveRowsToCloudBundles({
    rows: rowsToPush,
    matchMode: 'smart',
    title: 'Backup Bank Soal Cloud',
    skipExistingKeys: existingKeys,
    onProgress,
  });
  return {...res, skippedExisting};
}

export async function updateQaItem(
  item: QaEntry,
  patch: {
    question?: string;
    answer?: string;
    choices?: string[];
    matchMode?: MatchMode;
    isActive?: boolean;
    sourceUrl?: string;
  }
): Promise<void> {
  let cloudOk = false;
  if (isCloudAdminReady()) {
    cloudOk = await updateCloudQaItem(item, patch);
  }

  let serverOk = false;
  if (getAdminSessionToken()) {
    try {
      const headers = getAdminAuthHeaders();
      const resp = await fetch(`/api/qa/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          ...patch,
          originalQuestion: item.question,
          originalAnswer: item.answer,
        }),
      });
      if (!cloudOk) throwIfAdminAuthRejected(resp);
      if (resp.ok) {
        serverOk = true;
      } else if (resp.status === 404) {
        const createResp = await fetch('/api/qa', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            question: patch.question ?? item.question,
            answer: patch.answer ?? item.answer,
            choices: patch.choices ?? item.choices,
            matchMode: patch.matchMode ?? item.matchMode,
            isActive: patch.isActive ?? item.isActive,
            sourceUrl: patch.sourceUrl ?? item.sourceUrl,
          }),
        });
        serverOk = createResp.ok;
      }
    } catch (err) {
      if (!cloudOk && err instanceof AdminSessionExpiredError) throw err;
    }
  }

  await updateLocalQaByIdOrPair(item.id, item.question, item.answer, {
    ...(patch.question !== undefined ? {question: patch.question} : {}),
    ...(patch.answer !== undefined ? {answer: patch.answer} : {}),
    ...(patch.choices !== undefined ? {choices: patch.choices} : {}),
    ...(patch.matchMode !== undefined ? {matchMode: patch.matchMode} : {}),
    ...(patch.isActive !== undefined ? {isActive: patch.isActive} : {}),
    ...(patch.sourceUrl !== undefined ? {sourceUrl: patch.sourceUrl} : {}),
    pendingCloudSync: !cloudOk && !serverOk,
  }).catch(() => {});
}

export async function deleteQaItem(item: QaEntry): Promise<void> {
  let cloudOk = false;
  if (isCloudAdminReady()) {
    cloudOk = await deleteCloudQaItem(item);
  }

  if (getAdminSessionToken()) {
    try {
      const resp = await fetch('/api/qa/delete', {
        method: 'POST',
        headers: getAdminAuthHeaders(),
        body: JSON.stringify({
          id: item.id,
          question: item.question,
          answer: item.answer,
        }),
      });
      if (!cloudOk) throwIfAdminAuthRejected(resp);
    } catch (err) {
      if (!cloudOk && err instanceof AdminSessionExpiredError) throw err;
    }
  }

  await deleteLocalQaByIdOrPair(item.id, item.question, item.answer).catch(() => {});
}

export async function clearAllQaItems(): Promise<void> {
  if (isCloudAdminReady()) {
    await clearAllCloudQa();
  }

  if (getAdminSessionToken()) {
    try {
      const resp = await fetch('/api/qa?confirm=true', {
        method: 'DELETE',
        headers: getAdminAuthHeaders(),
      });
      if (!isCloudAdminReady()) throwIfAdminAuthRejected(resp);
    } catch (err) {
      if (!isCloudAdminReady() && err instanceof AdminSessionExpiredError) throw err;
    }
  }

  await clearAllLocalQaEntries().catch(() => {});
  await clearTampermonkeyQaEntries().catch(() => {});
}
