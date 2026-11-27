import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import {
  auth,
  db,
  FIRESTORE_UPGRADE_URL,
  handleFirestoreError,
  isPermissionDeniedError,
  isQuotaExceededError,
  OperationType,
} from './firebase';
import {normalizeQaPairKey} from './localQaStore';
import {QA_LIMITS, type BulkQaInputRow, type MatchMode, type QaEntry} from './qaTypes';

interface FirestoreBundleItem {
  q: string;
  a: string;
  m: MatchMode;
  act?: boolean;
}

interface FirestoreBundleDoc {
  title?: string;
  items?: FirestoreBundleItem[];
  itemCount?: number;
  isActive?: boolean;
  sourceUrl?: string;
  createdBy?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

interface FirestoreQaDoc {
  question?: string;
  answer?: string;
  choices?: string[];
  matchMode?: MatchMode;
  isActive?: boolean;
  sourceUrl?: string;
  createdBy?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

const MAX_BUNDLE_JSON_BYTES = 600 * 1024; // ~600 KB ceiling well below Firestore's 1 MB doc limit
const MAX_BUNDLE_ITEMS = QA_LIMITS.BUNDLE_MAX_ITEMS; // 500 items per Firestore write

function makeSafeDocId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 12);
  return `${prefix}_${Date.now().toString(36)}_${rand}`.slice(0, QA_LIMITS.ID_MAX);
}

function toMs(ts: unknown): number {
  if (ts && typeof ts === 'object' && 'toMillis' in ts && typeof (ts as Timestamp).toMillis === 'function') {
    return (ts as Timestamp).toMillis();
  }
  return Date.now();
}

function estimateItemBytes(item: FirestoreBundleItem): number {
  return (item.q.length + item.a.length) * 2 + 48;
}

export class CloudQuotaError extends Error {
  upgradeUrl: string;
  constructor() {
    super(
      `Kuota harian Google Cloud Firestore tercapai (reset besok). Data tetap tersimpan lokal & di Tampermonkey.`
    );
    this.name = 'CloudQuotaError';
    this.upgradeUrl = FIRESTORE_UPGRADE_URL;
  }
}

export async function loadCloudQaBank(includeInactive: boolean): Promise<{
  items: QaEntry[];
  bundleCount: number;
  quotaExceeded: boolean;
}> {
  const items: QaEntry[] = [];
  let bundleCount = 0;

  try {
    const canReadInactive = Boolean(includeInactive && auth.currentUser?.emailVerified);
    const bundlesRef = collection(db, 'qa_bundles');
    const bundlesQuery = canReadInactive ? bundlesRef : query(bundlesRef, where('isActive', '==', true));

    const bundleSnap = await getDocs(bundlesQuery);
    bundleCount = bundleSnap.size;
    bundleSnap.forEach((docSnap) => {
      const data = docSnap.data() as FirestoreBundleDoc;
      const bundleActive = data.isActive !== false;
      const rawItems = Array.isArray(data.items) ? data.items : [];
      const createdAtMs = toMs(data.createdAt);
      const updatedAtMs = toMs(data.updatedAt);
      const sourceUrl = typeof data.sourceUrl === 'string' ? data.sourceUrl : '';
      const createdBy = typeof data.createdBy === 'string' ? data.createdBy : '';

      for (let idx = 0; idx < rawItems.length; idx++) {
        const it = rawItems[idx];
        if (!it || typeof it.q !== 'string' || typeof it.a !== 'string') continue;
        const q = it.q.trim();
        const a = it.a.trim();
        if (!q || !a) continue;
        const entryActive = bundleActive && it.act !== false;
        if (!canReadInactive && !entryActive) continue;
        items.push({
          id: `bnd_${docSnap.id}_${idx}`,
          question: q,
          answer: a,
          choices: [],
          matchMode: it.m === 'exact' ? 'exact' : 'smart',
          isActive: entryActive,
          sourceUrl,
          createdBy,
          createdAtMs,
          updatedAtMs,
          cloudDocType: 'bundle',
          cloudBundleId: docSnap.id,
          cloudBundleIndex: idx,
        });
      }
    });

    // Also read legacy single-doc qa_bank entries so existing items remain visible
    const bankRef = collection(db, 'qa_bank');
    const bankQuery = canReadInactive ? bankRef : query(bankRef, where('isActive', '==', true));
    const bankSnap = await getDocs(bankQuery);
    bankSnap.forEach((docSnap) => {
      const data = docSnap.data() as FirestoreQaDoc;
      const q = typeof data.question === 'string' ? data.question.trim() : '';
      const a = typeof data.answer === 'string' ? data.answer.trim() : '';
      if (!q || !a) return;
      const entryActive = data.isActive !== false;
      if (!canReadInactive && !entryActive) return;
      items.push({
        id: docSnap.id,
        question: q,
        answer: a,
        choices: Array.isArray(data.choices)
          ? data.choices.filter((c): c is string => typeof c === 'string').slice(0, QA_LIMITS.CHOICES_MAX_ITEMS)
          : [],
        matchMode: data.matchMode === 'exact' ? 'exact' : 'smart',
        isActive: entryActive,
        sourceUrl: typeof data.sourceUrl === 'string' ? data.sourceUrl : '',
        createdBy: typeof data.createdBy === 'string' ? data.createdBy : '',
        createdAtMs: toMs(data.createdAt),
        updatedAtMs: toMs(data.updatedAt),
        cloudDocType: 'single',
      });
    });

    return {items, bundleCount, quotaExceeded: false};
  } catch (err) {
    if (isQuotaExceededError(err)) {
      return {items: [], bundleCount: 0, quotaExceeded: true};
    }
    if (isPermissionDeniedError(err)) {
      handleFirestoreError(err, OperationType.LIST, 'qa_bundles');
    }
    return {items: [], bundleCount: 0, quotaExceeded: false};
  }
}

export async function createSingleCloudQa(params: {
  question: string;
  answer: string;
  choices?: string[];
  matchMode: MatchMode;
  isActive: boolean;
  sourceUrl?: string;
}): Promise<QaEntry | null> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return null;

  const question = params.question.trim().slice(0, QA_LIMITS.QUESTION_MAX);
  const answer = params.answer.trim().slice(0, QA_LIMITS.ANSWER_MAX);
  if (!question || !answer) return null;

  const choices = (params.choices || [])
    .map((c) => c.trim().slice(0, QA_LIMITS.CHOICE_MAX))
    .filter(Boolean)
    .slice(0, QA_LIMITS.CHOICES_MAX_ITEMS);
  const sourceUrl = (params.sourceUrl || '').trim().slice(0, QA_LIMITS.SOURCE_URL_MAX);
  const id = makeSafeDocId('qa');
  const docPath = `qa_bank/${id}`;

  try {
    await setDoc(doc(db, 'qa_bank', id), {
      question,
      answer,
      choices,
      matchMode: params.matchMode === 'exact' ? 'exact' : 'smart',
      isActive: params.isActive !== false,
      sourceUrl,
      createdBy: user.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    const now = Date.now();
    return {
      id,
      question,
      answer,
      choices,
      matchMode: params.matchMode === 'exact' ? 'exact' : 'smart',
      isActive: params.isActive !== false,
      sourceUrl,
      createdBy: user.uid,
      createdAtMs: now,
      updatedAtMs: now,
      cloudDocType: 'single',
    };
  } catch (err) {
    if (isQuotaExceededError(err)) throw new CloudQuotaError();
    if (isPermissionDeniedError(err)) handleFirestoreError(err, OperationType.CREATE, docPath);
    throw err;
  }
}

export async function saveRowsToCloudBundles(params: {
  rows: BulkQaInputRow[];
  matchMode: MatchMode;
  sourceUrl?: string;
  title?: string;
  skipExistingKeys?: Set<string>;
  onProgress?: (done: number, total: number) => void;
}): Promise<{savedRows: number; bundlesWritten: number}> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) {
    return {savedRows: 0, bundlesWritten: 0};
  }

  const seen = new Set<string>(params.skipExistingKeys ? Array.from(params.skipExistingKeys) : []);
  const packedBundles: FirestoreBundleItem[][] = [];
  let currentChunk: FirestoreBundleItem[] = [];
  let currentBytes = 0;
  let totalValid = 0;

  for (const row of params.rows) {
    const q = (row.question || '').trim().slice(0, QA_LIMITS.QUESTION_MAX);
    const a = (row.answer || '').trim().slice(0, QA_LIMITS.ANSWER_MAX);
    if (!q || !a) continue;
    const key = normalizeQaPairKey(q, a);
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const item: FirestoreBundleItem = {
      q,
      a,
      m: row.matchMode === 'exact' ? 'exact' : row.matchMode === 'smart' ? 'smart' : params.matchMode,
      ...(row.isActive === false ? {act: false} : {}),
    };
    const itemBytes = estimateItemBytes(item);

    if (
      currentChunk.length >= MAX_BUNDLE_ITEMS ||
      (currentChunk.length > 0 && currentBytes + itemBytes > MAX_BUNDLE_JSON_BYTES)
    ) {
      packedBundles.push(currentChunk);
      currentChunk = [];
      currentBytes = 0;
    }

    currentChunk.push(item);
    currentBytes += itemBytes;
    totalValid++;
  }

  if (currentChunk.length > 0) {
    packedBundles.push(currentChunk);
  }

  if (packedBundles.length === 0) {
    return {savedRows: 0, bundlesWritten: 0};
  }

  const baseTitle = (params.title || 'Bank Soal Cloud').trim().slice(0, QA_LIMITS.TITLE_MAX - 24);
  const sourceUrl = (params.sourceUrl || '').trim().slice(0, QA_LIMITS.SOURCE_URL_MAX);

  let savedRows = 0;
  let bundlesWritten = 0;

  // Write bundles in small concurrent groups (5 docs per wave) to avoid saturating Firestore write stream
  const WAVE_SIZE = 5;
  for (let i = 0; i < packedBundles.length; i += WAVE_SIZE) {
    const wave = packedBundles.slice(i, i + WAVE_SIZE);
    try {
      await Promise.all(
        wave.map(async (chunk, offset) => {
          const bundleIdx = i + offset + 1;
          const bundleId = makeSafeDocId('bnd');
          const title =
            packedBundles.length > 1
              ? `${baseTitle} (${bundleIdx}/${packedBundles.length})`.slice(0, QA_LIMITS.TITLE_MAX)
              : baseTitle;
          await setDoc(doc(db, 'qa_bundles', bundleId), {
            title,
            items: chunk,
            itemCount: chunk.length,
            isActive: true,
            sourceUrl,
            createdBy: user.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        })
      );
      for (const chunk of wave) {
        savedRows += chunk.length;
        bundlesWritten++;
      }
      params.onProgress?.(savedRows, totalValid);
    } catch (err) {
      if (isQuotaExceededError(err)) throw new CloudQuotaError();
      if (isPermissionDeniedError(err)) {
        handleFirestoreError(err, OperationType.CREATE, 'qa_bundles');
      }
      throw err;
    }
  }

  return {savedRows, bundlesWritten};
}

export async function updateCloudQaItem(
  item: QaEntry,
  patch: {
    question?: string;
    answer?: string;
    choices?: string[];
    matchMode?: MatchMode;
    isActive?: boolean;
    sourceUrl?: string;
  }
): Promise<boolean> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return false;

  const nextQ = (patch.question ?? item.question).trim().slice(0, QA_LIMITS.QUESTION_MAX);
  const nextA = (patch.answer ?? item.answer).trim().slice(0, QA_LIMITS.ANSWER_MAX);
  const nextM: MatchMode = patch.matchMode ?? item.matchMode;
  const nextActive = patch.isActive ?? item.isActive;
  const nextSource = (patch.sourceUrl ?? item.sourceUrl ?? '').trim().slice(0, QA_LIMITS.SOURCE_URL_MAX);

  if (item.cloudDocType === 'bundle' && item.cloudBundleId) {
    const docPath = `qa_bundles/${item.cloudBundleId}`;
    try {
      const ref = doc(db, 'qa_bundles', item.cloudBundleId);
      const snap = await getDoc(ref);
      if (!snap.exists()) return false;
      const data = snap.data() as FirestoreBundleDoc;
      const list = Array.isArray(data.items) ? [...data.items] : [];
      let idx =
        typeof item.cloudBundleIndex === 'number' &&
        item.cloudBundleIndex >= 0 &&
        item.cloudBundleIndex < list.length
          ? item.cloudBundleIndex
          : -1;
      const origKey = normalizeQaPairKey(item.question, item.answer);
      if (idx < 0 || normalizeQaPairKey(list[idx]?.q || '', list[idx]?.a || '') !== origKey) {
        idx = list.findIndex((it) => normalizeQaPairKey(it?.q || '', it?.a || '') === origKey);
      }
      if (idx < 0) return false;

      list[idx] = {
        q: nextQ,
        a: nextA,
        m: nextM,
        ...(nextActive ? {} : {act: false}),
      };

      await updateDoc(ref, {
        items: list,
        itemCount: list.length,
        updatedAt: serverTimestamp(),
      });
      return true;
    } catch (err) {
      if (isQuotaExceededError(err)) throw new CloudQuotaError();
      if (isPermissionDeniedError(err)) handleFirestoreError(err, OperationType.UPDATE, docPath);
      throw err;
    }
  }

  if (item.cloudDocType === 'single' && QA_LIMITS.ID_REGEX.test(item.id)) {
    const docPath = `qa_bank/${item.id}`;
    try {
      await updateDoc(doc(db, 'qa_bank', item.id), {
        question: nextQ,
        answer: nextA,
        choices: (patch.choices ?? item.choices ?? [])
          .map((c) => c.trim().slice(0, QA_LIMITS.CHOICE_MAX))
          .filter(Boolean)
          .slice(0, QA_LIMITS.CHOICES_MAX_ITEMS),
        matchMode: nextM,
        isActive: nextActive,
        sourceUrl: nextSource,
        updatedAt: serverTimestamp(),
      });
      return true;
    } catch (err) {
      if (isQuotaExceededError(err)) throw new CloudQuotaError();
      if (isPermissionDeniedError(err)) handleFirestoreError(err, OperationType.UPDATE, docPath);
      throw err;
    }
  }

  // Item existed only in server seed — persist updated version as a Cloud single doc
  await createSingleCloudQa({
    question: nextQ,
    answer: nextA,
    choices: patch.choices ?? item.choices,
    matchMode: nextM,
    isActive: nextActive,
    sourceUrl: nextSource,
  });
  return true;
}

export async function deleteCloudQaItem(item: QaEntry): Promise<boolean> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return false;

  if (item.cloudDocType === 'bundle' && item.cloudBundleId) {
    const docPath = `qa_bundles/${item.cloudBundleId}`;
    try {
      const ref = doc(db, 'qa_bundles', item.cloudBundleId);
      const snap = await getDoc(ref);
      if (!snap.exists()) return false;
      const data = snap.data() as FirestoreBundleDoc;
      const list = Array.isArray(data.items) ? [...data.items] : [];
      const origKey = normalizeQaPairKey(item.question, item.answer);
      const nextList = list.filter((it) => normalizeQaPairKey(it?.q || '', it?.a || '') !== origKey);
      if (nextList.length === list.length) return false;
      if (nextList.length === 0) {
        await deleteDoc(ref);
      } else {
        await updateDoc(ref, {
          items: nextList,
          itemCount: nextList.length,
          updatedAt: serverTimestamp(),
        });
      }
      return true;
    } catch (err) {
      if (isQuotaExceededError(err)) throw new CloudQuotaError();
      if (isPermissionDeniedError(err)) handleFirestoreError(err, OperationType.DELETE, docPath);
      throw err;
    }
  }

  if (item.cloudDocType === 'single' && QA_LIMITS.ID_REGEX.test(item.id)) {
    const docPath = `qa_bank/${item.id}`;
    try {
      await deleteDoc(doc(db, 'qa_bank', item.id));
      return true;
    } catch (err) {
      if (isQuotaExceededError(err)) throw new CloudQuotaError();
      if (isPermissionDeniedError(err)) handleFirestoreError(err, OperationType.DELETE, docPath);
      throw err;
    }
  }

  return false;
}

export async function clearAllCloudQa(): Promise<number> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return 0;

  let removedDocs = 0;
  try {
    const [bundleSnap, bankSnap] = await Promise.all([
      getDocs(collection(db, 'qa_bundles')),
      getDocs(collection(db, 'qa_bank')),
    ]);
    const refs = [...bundleSnap.docs.map((d) => d.ref), ...bankSnap.docs.map((d) => d.ref)];
    const BATCH_LIMIT = 400;
    for (let i = 0; i < refs.length; i += BATCH_LIMIT) {
      const batch = writeBatch(db);
      for (const ref of refs.slice(i, i + BATCH_LIMIT)) {
        batch.delete(ref);
      }
      await batch.commit();
      removedDocs += Math.min(BATCH_LIMIT, refs.length - i);
    }
    return removedDocs;
  } catch (err) {
    if (isQuotaExceededError(err)) throw new CloudQuotaError();
    if (isPermissionDeniedError(err)) handleFirestoreError(err, OperationType.DELETE, 'qa_bundles');
    throw err;
  }
}
