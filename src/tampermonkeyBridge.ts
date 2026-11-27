import type {QaEntry} from './qaTypes';

const TM_REQ_EVENT = 'alfa-tm-req';
const TM_RES_EVENT = 'alfa-tm-res';
const TM_UPDATED_EVENT = 'alfa-tm-updated';

export interface TampermonkeyStatus {
  connected: boolean;
  version?: string;
  count?: number;
}

interface TmResponseDetail {
  reqId?: string;
  ok?: boolean;
  version?: string;
  count?: number;
  items?: unknown;
  error?: string;
}

let cachedConnected = false;

function sendTmRequest<T = TmResponseDetail>(
  action: 'ping' | 'getAll' | 'setAll' | 'clear',
  payload?: unknown,
  timeoutMs = 1200
): Promise<T | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);

  return new Promise((resolve) => {
    const reqId = `tm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
    let settled = false;

    const cleanup = () => {
      window.removeEventListener(TM_RES_EVENT, onRes as EventListener);
      clearTimeout(timer);
    };

    const onRes = (ev: Event) => {
      const detail = (ev as CustomEvent<TmResponseDetail>).detail;
      if (!detail || detail.reqId !== reqId) return;
      settled = true;
      cleanup();
      cachedConnected = Boolean(detail.ok);
      resolve(detail as unknown as T);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    }, timeoutMs);

    window.addEventListener(TM_RES_EVENT, onRes as EventListener);
    try {
      window.dispatchEvent(
        new CustomEvent(TM_REQ_EVENT, {
          detail: {reqId, action, payload},
        })
      );
    } catch {
      cleanup();
      resolve(null);
    }
  });
}

function sanitizeTmItems(raw: unknown): QaEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: QaEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const rec = raw[i];
    if (!rec || typeof rec !== 'object') continue;
    const obj = rec as Record<string, unknown>;
    const q = typeof obj.question === 'string' ? obj.question.trim() : '';
    const a = typeof obj.answer === 'string' ? obj.answer.trim() : '';
    if (!q || !a) continue;
    out.push({
      id: typeof obj.id === 'string' && obj.id ? obj.id : `tm_${Date.now().toString(36)}_${i}`,
      question: q,
      answer: a,
      choices: Array.isArray(obj.choices)
        ? obj.choices.filter((c): c is string => typeof c === 'string')
        : [],
      matchMode: obj.matchMode === 'exact' ? 'exact' : 'smart',
      isActive: obj.isActive !== false,
      sourceUrl: typeof obj.sourceUrl === 'string' ? obj.sourceUrl : '',
      createdBy: typeof obj.createdBy === 'string' ? obj.createdBy : 'tampermonkey',
      updatedAtMs: typeof obj.updatedAtMs === 'number' ? obj.updatedAtMs : Date.now(),
    });
  }
  return out;
}

export function isTampermonkeyCachedConnected(): boolean {
  return cachedConnected;
}

export async function detectTampermonkeyBridge(): Promise<TampermonkeyStatus> {
  const res = await sendTmRequest<TmResponseDetail>('ping', undefined, 500);
  if (res && res.ok) {
    cachedConnected = true;
    return {
      connected: true,
      version: typeof res.version === 'string' ? res.version : '1.0.0',
      count: typeof res.count === 'number' ? res.count : 0,
    };
  }
  cachedConnected = false;
  return {connected: false};
}

export async function loadTampermonkeyQaEntries(): Promise<QaEntry[] | null> {
  const res = await sendTmRequest<TmResponseDetail>('getAll', undefined, 2500);
  if (!res || !res.ok) return null;
  return sanitizeTmItems(res.items);
}

export async function saveTampermonkeyQaEntries(items: QaEntry[]): Promise<boolean> {
  const compact = items.map((it) => ({
    id: it.id,
    question: it.question,
    answer: it.answer,
    choices: it.choices || [],
    matchMode: it.matchMode === 'exact' ? 'exact' : 'smart',
    isActive: it.isActive !== false,
    sourceUrl: it.sourceUrl || '',
    createdBy: it.createdBy || 'tampermonkey',
    updatedAtMs: it.updatedAtMs || Date.now(),
  }));
  const res = await sendTmRequest<TmResponseDetail>('setAll', {items: compact}, 6000);
  return Boolean(res && res.ok);
}

export async function clearTampermonkeyQaEntries(): Promise<boolean> {
  const res = await sendTmRequest<TmResponseDetail>('clear', undefined, 2500);
  return Boolean(res && res.ok);
}

export function subscribeTampermonkeyChanges(onChange: (items: QaEntry[]) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (ev: Event) => {
    const detail = (ev as CustomEvent<{items?: unknown}>).detail;
    if (!detail) return;
    cachedConnected = true;
    onChange(sanitizeTmItems(detail.items));
  };
  window.addEventListener(TM_UPDATED_EVENT, handler as EventListener);
  return () => window.removeEventListener(TM_UPDATED_EVENT, handler as EventListener);
}
