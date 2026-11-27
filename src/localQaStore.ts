import type {MatchMode} from './qaTypes';

export interface LocalQaEntry {
  id: string;
  question: string;
  answer: string;
  choices: string[];
  matchMode: MatchMode;
  isActive: boolean;
  sourceUrl: string;
  createdBy: string;
  updatedAtMs: number;
  pendingCloudSync: boolean;
}

const DB_NAME = 'alfa_learning_qa_local_v1';
const DB_VERSION = 1;
const STORE_NAME = 'qa_entries';

export function normalizeQuestionKey(q: string): string {
  return q.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function normalizeQaPairKey(q: string, a: string): string {
  return `${normalizeQuestionKey(q)}||${normalizeQuestionKey(a)}`;
}

function openLocalDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, {keyPath: 'id'});
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Loads all local Q&A entries and removes only exact (question + answer) duplicates,
 * preserving distinct answers that share the same question prompt.
 */
export async function loadLocalQaEntries(): Promise<LocalQaEntry[]> {
  const db = await openLocalDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      let cleaned: LocalQaEntry[] = [];

      req.onsuccess = () => {
        const raw = Array.isArray(req.result) ? (req.result as LocalQaEntry[]) : [];
        raw.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));

        const seen = new Set<string>();
        const duplicateIds: string[] = [];
        cleaned = [];

        for (const row of raw) {
          const q = (row.question || '').trim();
          const a = (row.answer || '').trim();
          if (!q || !a) {
            if (row.id) duplicateIds.push(row.id);
            continue;
          }
          const key = normalizeQaPairKey(q, a);
          if (seen.has(key)) {
            if (row.id) duplicateIds.push(row.id);
            continue;
          }
          seen.add(key);
          cleaned.push(row);
        }

        for (const dupId of duplicateIds) {
          store.delete(dupId);
        }
      };

      tx.oncomplete = () => {
        db.close();
        resolve(cleaned);
      };
      tx.onerror = () => {
        db.close();
        resolve(cleaned);
      };
    } catch {
      db.close();
      resolve([]);
    }
  });
}

/**
 * Saves local Q&A entries in batches, deduplicating only exact (question, answer) pairs
 * so different answers for the same question prompt are all preserved.
 */
export async function saveLocalQaEntries(entries: LocalQaEntry[]): Promise<number> {
  if (entries.length === 0) return 0;
  const db = await openLocalDb();
  if (!db) return 0;

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getAllReq = store.getAll();
      let count = 0;

      getAllReq.onsuccess = () => {
        const existingRows = Array.isArray(getAllReq.result)
          ? (getAllReq.result as LocalQaEntry[])
          : [];
        const existingByKey = new Map<string, LocalQaEntry>();
        for (const row of existingRows) {
          if (row.question && row.answer) {
            const key = normalizeQaPairKey(row.question, row.answer);
            if (!existingByKey.has(key)) {
              existingByKey.set(key, row);
            }
          }
        }

        const seenInBatch = new Set<string>();
        for (const item of entries) {
          const question = item.question.trim();
          const answer = item.answer.trim();
          if (!question || !answer) continue;
          const key = normalizeQaPairKey(question, answer);
          if (seenInBatch.has(key)) continue;
          seenInBatch.add(key);

          const prev = existingByKey.get(key);
          const merged: LocalQaEntry = prev
            ? {
                ...prev,
                question,
                answer,
                choices: item.choices.length > 0 ? item.choices : prev.choices,
                matchMode: item.matchMode,
                isActive: item.isActive,
                sourceUrl: item.sourceUrl || prev.sourceUrl,
                updatedAtMs: item.updatedAtMs || Date.now(),
                pendingCloudSync: item.pendingCloudSync,
              }
            : {
                ...item,
                question,
                answer,
              };

          store.put(merged);
          existingByKey.set(key, merged);
          count++;
        }
      };

      tx.oncomplete = () => {
        db.close();
        resolve(count);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Gagal menyimpan ke penyimpanan lokal browser.'));
      };
    } catch (err) {
      db.close();
      reject(err);
    }
  });
}

export async function updateLocalQaEntry(
  id: string,
  patch: Partial<LocalQaEntry>
): Promise<void> {
  const db = await openLocalDb();
  if (!db) return;

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const existing = getReq.result as LocalQaEntry | undefined;
        if (existing) {
          store.put({...existing, ...patch, updatedAtMs: Date.now()});
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Gagal memperbarui data lokal.'));
      };
    } catch (err) {
      db.close();
      reject(err);
    }
  });
}

export async function deleteLocalQaEntry(id: string): Promise<void> {
  const db = await openLocalDb();
  if (!db) return;

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Gagal menghapus data lokal.'));
      };
    } catch (err) {
      db.close();
      reject(err);
    }
  });
}

export async function deleteLocalQaEntries(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await openLocalDb();
  if (!db) return;

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const id of ids) {
        store.delete(id);
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Gagal membersihkan data lokal.'));
      };
    } catch (err) {
      db.close();
      reject(err);
    }
  });
}

export async function deleteLocalQaByIdOrPair(
  id: string,
  question?: string,
  answer?: string
): Promise<void> {
  const db = await openLocalDb();
  if (!db) return;
  const targetKey = question && answer ? normalizeQaPairKey(question, answer) : '';

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(id);
      if (targetKey) {
        const req = store.getAll();
        req.onsuccess = () => {
          const rows = Array.isArray(req.result) ? (req.result as LocalQaEntry[]) : [];
          for (const row of rows) {
            if (normalizeQaPairKey(row.question || '', row.answer || '') === targetKey) {
              store.delete(row.id);
            }
          }
        };
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Gagal menghapus data lokal.'));
      };
    } catch (err) {
      db.close();
      reject(err);
    }
  });
}

export async function updateLocalQaByIdOrPair(
  id: string,
  originalQuestion: string,
  originalAnswer: string,
  patch: Partial<LocalQaEntry>
): Promise<void> {
  const db = await openLocalDb();
  if (!db) return;
  const targetKey = normalizeQaPairKey(originalQuestion, originalAnswer);

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as LocalQaEntry[]) : [];
        let matched = false;
        for (const row of rows) {
          if (
            row.id === id ||
            normalizeQaPairKey(row.question || '', row.answer || '') === targetKey
          ) {
            store.put({...row, ...patch, updatedAtMs: Date.now()});
            matched = true;
          }
        }
        if (!matched && patch.question && patch.answer) {
          store.put({
            id,
            question: patch.question,
            answer: patch.answer,
            choices: patch.choices || [],
            matchMode: patch.matchMode === 'exact' ? 'exact' : 'smart',
            isActive: patch.isActive !== false,
            sourceUrl: patch.sourceUrl || '',
            createdBy: patch.createdBy || '',
            updatedAtMs: Date.now(),
            pendingCloudSync: false,
          });
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Gagal memperbarui data lokal.'));
      };
    } catch (err) {
      db.close();
      reject(err);
    }
  });
}

export async function clearAllLocalQaEntries(): Promise<void> {
  const db = await openLocalDb();
  if (!db) return;

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Gagal menghapus semua data lokal.'));
      };
    } catch (err) {
      db.close();
      reject(err);
    }
  });
}

/**
 * Atomically replaces the local IndexedDB cache with the authoritative reconciled list
 * so deleted items never reappear as zombies.
 */
export async function replaceAllLocalQaEntries(entries: LocalQaEntry[]): Promise<void> {
  const db = await openLocalDb();
  if (!db) return;

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      const seen = new Set<string>();
      for (const item of entries) {
        const q = (item.question || '').trim();
        const a = (item.answer || '').trim();
        if (!q || !a) continue;
        const key = normalizeQaPairKey(q, a);
        if (seen.has(key)) continue;
        seen.add(key);
        store.put({...item, question: q, answer: a});
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Gagal menyinkronkan data lokal.'));
      };
    } catch (err) {
      db.close();
      reject(err);
    }
  });
}
