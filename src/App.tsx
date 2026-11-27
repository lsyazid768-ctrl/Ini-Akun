/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {onAuthStateChanged} from 'firebase/auth';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Cloud,
  Copy,
  ExternalLink,
  Home,
  KeyRound,
  Lock,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  WifiOff,
  X,
} from 'lucide-react';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AdminQaModal, type ScreenQuestion} from './components/AdminQaModal';
import {PWAInstallButton} from './components/PWAInstallButton';
import {
  fetchAdminStatus,
  loginAdminPasscode,
  logoutAdminSession,
  onAdminSessionExpired,
  setupInitialAdminPasscode,
  type AdminAuthStatus,
} from './adminAuth';
import {
  auth,
  checkIsFirebaseAdmin,
  signInWithGoogleAdmin,
  signOutFirebaseAdmin,
} from './firebase';
import {normalizeQaPairKey, normalizeQuestionKey} from './localQaStore';
import {loadQaBankDetailed, matchQuestionsOnServer} from './qaApi';
import type {QaEntry} from './qaTypes';
import {
  detectTampermonkeyBridge,
  subscribeTampermonkeyChanges,
  type TampermonkeyStatus,
} from './tampermonkeyBridge';
import {useOnlineStatus} from './hooks/useOnlineStatus';

interface PageStateMessage {
  type: 'ALFA_PAGE_STATE';
  url?: string;
  path?: string;
  title?: string;
  selection?: string;
  questions?: ScreenQuestion[];
  isSummaryPage?: boolean;
  needsQaSync?: boolean;
}

interface AutoAnswerResultMessage {
  type: 'ALFA_AUTO_ANSWER_RESULT';
  totalCount?: number;
  matchedCount?: number;
  answeredCount?: number;
  changedCount?: number;
  unmatchedQuestions?: ScreenQuestion[];
}

interface AutoNavigateMessage {
  type: 'ALFA_AUTO_NAVIGATE';
  label?: string;
  isFinishAttempt?: boolean;
}

interface OpenAdminMessage {
  type: 'ALFA_OPEN_ADMIN';
}

interface LightweightQa {
  id: string;
  question: string;
  answer: string;
  matchMode: 'smart' | 'exact';
  isActive: boolean;
}

const TARGET_ORIGIN = 'https://alfalearning.sat.co.id';
const JAR_STORAGE_KEY = 'alfa_session_jar_id';

function getOrCreateJarId(): string {
  try {
    const existing = sessionStorage.getItem(JAR_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{6,36}$/.test(existing)) {
      return existing;
    }
  } catch {
    // Ignore storage errors
  }
  const randomId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  try {
    sessionStorage.setItem(JAR_STORAGE_KEY, randomId);
  } catch {
    // Ignore storage errors
  }
  return randomId;
}

async function copyTextReliable(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below when async Clipboard API is restricted
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function formatQuestionOnly(item: ScreenQuestion): string {
  const parts = [item.question];
  if (item.prompt) parts.push(item.prompt);
  return parts.join('\n').trim();
}

function formatQuestionWithChoices(item: ScreenQuestion): string {
  const lines = [item.question];
  if (item.prompt) lines.push(item.prompt);
  if (item.choices.length > 0) {
    lines.push('');
    item.choices.forEach((choice) => lines.push(choice));
  }
  return lines.join('\n').trim();
}

export default function App() {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const isOnline = useOnlineStatus();
  const jarId = useMemo(() => getOrCreateJarId(), []);
  const proxyPrefix = `/alfa/s/${jarId}`;
  const homeProxyUrl = `${proxyPrefix}/`;

  const [currentUrl, setCurrentUrl] = useState<string>(`${TARGET_ORIGIN}/`);
  const [addressInput, setAddressInput] = useState<string>(`${TARGET_ORIGIN}/`);
  const [isEditingAddress, setIsEditingAddress] = useState<boolean>(false);
  const [pageTitle, setPageTitle] = useState<string>('AlfaLearning');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [selectedText, setSelectedText] = useState<string>('');
  const [questions, setQuestions] = useState<ScreenQuestion[]>([]);
  const [menuOpen, setMenuOpen] = useState<boolean>(false);
  const [pasteScratch, setPasteScratch] = useState<string>('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Admin Auth (Passcode + Google Cloud Admin) & Bank Soal state
  const [adminAuthStatus, setAdminAuthStatus] = useState<AdminAuthStatus>({
    configured: false,
    source: 'unclaimed',
    authenticated: false,
  });
  const [isCloudAdmin, setIsCloudAdmin] = useState<boolean>(false);
  const [cloudAdminEmail, setCloudAdminEmail] = useState<string | null>(null);
  const [cloudBankCount, setCloudBankCount] = useState<number>(0);
  const [cloudQuotaExceeded, setCloudQuotaExceeded] = useState<boolean>(false);
  const [adminAuthOpen, setAdminAuthOpen] = useState<boolean>(false);
  const [adminPasscode, setAdminPasscode] = useState<string>('');
  const [adminPasscodeConfirm, setAdminPasscodeConfirm] = useState<string>('');
  const [adminAuthError, setAdminAuthError] = useState<string | null>(null);
  const [adminAuthBusy, setAdminAuthBusy] = useState<boolean>(false);
  const [googleAuthBusy, setGoogleAuthBusy] = useState<boolean>(false);

  const [tmStatus, setTmStatus] = useState<TampermonkeyStatus>({connected: false});
  const [qaItems, setQaItems] = useState<QaEntry[]>([]);
  const [adminOpen, setAdminOpen] = useState<boolean>(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isAiSolving, setIsAiSolving] = useState<boolean>(false);
  const isPlayingRef = useRef<boolean>(false);
  const questionsRef = useRef<ScreenQuestion[]>([]);
  const matchedQaCacheRef = useRef<Map<string, LightweightQa>>(new Map());
  const screenMatchCheckedRef = useRef<Set<string>>(new Set());
  const aiAnswersRef = useRef<Map<string, LightweightQa>>(new Map());
  const aiInFlightRef = useRef<Set<string>>(new Set());
  const aiAttemptedRef = useRef<Map<string, {at: number; ok: boolean}>>(new Map());
  const lastAutoToastRef = useRef<number>(0);
  const lastIframeUrlRef = useRef<string>('');
  const lockTapTimestampsRef = useRef<number[]>([]);

  const isAdmin = adminAuthStatus.authenticated || isCloudAdmin;

  useEffect(() => {
    questionsRef.current = questions;
  }, [questions]);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    if (!toastMessage) return;
    const t = setTimeout(() => setToastMessage(null), 2400);
    return () => clearTimeout(t);
  }, [toastMessage]);

  useEffect(() => {
    if (!copiedId) return;
    const t = setTimeout(() => setCopiedId(null), 1600);
    return () => clearTimeout(t);
  }, [copiedId]);

  useEffect(() => {
    if (!menuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [menuOpen]);

  const refreshQaBank = useCallback(async () => {
    const res = await loadQaBankDetailed(isAdmin);
    setQaItems(res.items);
    setCloudBankCount(res.cloudCount);
    setCloudQuotaExceeded(res.cloudQuotaExceeded);
    matchedQaCacheRef.current.clear();
    screenMatchCheckedRef.current.clear();
  }, [isAdmin]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      if (!user) {
        setIsCloudAdmin(false);
        setCloudAdminEmail(null);
        return;
      }
      void checkIsFirebaseAdmin(user).then((ok) => {
        setIsCloudAdmin(ok);
        setCloudAdminEmail(ok ? user.email || null : null);
      });
    });
    return () => unsub();
  }, []);

  const checkTampermonkey = useCallback(async (): Promise<TampermonkeyStatus> => {
    const st = await detectTampermonkeyBridge();
    setTmStatus(st);
    return st;
  }, []);

  useEffect(() => {
    void fetchAdminStatus().then((st) => setAdminAuthStatus(st));
    void checkTampermonkey();
    const retryTimer = setTimeout(() => {
      void detectTampermonkeyBridge().then((st) => {
        setTmStatus(st);
        if (st.connected) {
          void refreshQaBank();
        }
      });
    }, 700);
    const unsubTm = subscribeTampermonkeyChanges((items) => {
      setTmStatus({connected: true, count: items.length});
      void refreshQaBank();
    });
    return () => {
      clearTimeout(retryTimer);
      unsubTm();
    };
  }, [checkTampermonkey, refreshQaBank]);

  useEffect(() => {
    void refreshQaBank();
  }, [refreshQaBank]);

  useEffect(() => {
    return onAdminSessionExpired(() => {
      setAdminOpen(false);
      setAdminAuthStatus((prev) => ({...prev, authenticated: false}));
      setAdminPasscode('');
      setAdminPasscodeConfirm('');
      setAdminAuthError('Sesi Admin telah berakhir. Silakan masuk kembali.');
      setAdminAuthOpen(true);
      void fetchAdminStatus().then((st) => setAdminAuthStatus(st));
    });
  }, []);

  // O(1) exact normalized index for instant local matching even with 93,576+ items
  const qaByNormQ = useMemo(() => {
    const map = new Map<string, QaEntry>();
    for (const item of qaItems) {
      if (!item.isActive) continue;
      const k = normalizeQuestionKey(item.question);
      if (k && !map.has(k)) map.set(k, item);
    }
    return map;
  }, [qaItems]);

  const sendAutoAnswerToIframe = useCallback(
    (activeOverride?: boolean, includeItems = true) => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      const active = typeof activeOverride === 'boolean' ? activeOverride : isPlayingRef.current;
      try {
        if (!includeItems) {
          win.postMessage({type: 'ALFA_AUTO_ANSWER', active}, window.location.origin);
          return;
        }
        const dbActiveItems: LightweightQa[] = [];
        if (active) {
          if (qaItems.length <= 2000) {
            const seenKeys = new Set<string>();
            for (const item of qaItems) {
              if (!item.isActive) continue;
              const key = normalizeQaPairKey(item.question, item.answer);
              if (!key || seenKeys.has(key)) continue;
              seenKeys.add(key);
              dbActiveItems.push({
                id: item.id,
                question: item.question,
                answer: item.answer,
                matchMode: item.matchMode,
                isActive: item.isActive,
              });
            }
          } else {
            // Large bank (e.g. 93k+ items): send only matched screen answers so postMessage stays <5 KB!
            for (const m of matchedQaCacheRef.current.values()) {
              dbActiveItems.push(m);
            }
          }
        }
        const aiCachedItems = active ? Array.from(aiAnswersRef.current.values()) : [];
        const combinedItems = [...dbActiveItems, ...aiCachedItems];
        win.postMessage(
          {type: 'ALFA_AUTO_ANSWER', active, qaItems: combinedItems},
          window.location.origin
        );
      } catch {
        // Ignore transient navigation frames
      }
    },
    [qaItems]
  );

  const resolvePlayMatchesForScreen = useCallback(
    async (screenQs: ScreenQuestion[]): Promise<number> => {
      if (qaItems.length <= 2000 || screenQs.length === 0) return 0;

      let addedMatches = 0;
      const toQueryServer: Array<{id: string; question: string}> = [];

      for (const sq of screenQs) {
        const qKey = normalizeQuestionKey(sq.question);
        if (!qKey) continue;

        // 1. Instant local exact-normalized hit (covers both Cloud & Server items)
        const exactHit = qaByNormQ.get(qKey);
        if (exactHit) {
          const pairKey = normalizeQaPairKey(exactHit.question, exactHit.answer);
          if (pairKey && !matchedQaCacheRef.current.has(pairKey)) {
            matchedQaCacheRef.current.set(pairKey, {
              id: exactHit.id,
              question: exactHit.question,
              answer: exactHit.answer,
              matchMode: exactHit.matchMode,
              isActive: true,
            });
            addedMatches++;
          }
          screenMatchCheckedRef.current.add(qKey);
          continue;
        }

        if (!screenMatchCheckedRef.current.has(qKey)) {
          toQueryServer.push({id: sq.id, question: sq.question});
        }
      }

      if (toQueryServer.length > 0) {
        // 2. Also check Cloud-sourced items locally with substring smart match (for post-publish uploads)
        for (const qItem of toQueryServer) {
          const qNorm = normalizeQuestionKey(qItem.question);
          if (qNorm.length < 12) continue;
          for (const item of qaItems) {
            if (!item.isActive || !item.cloudDocType) continue;
            const bNorm = normalizeQuestionKey(item.question);
            if (!bNorm || bNorm.length < 12) continue;
            if (bNorm.includes(qNorm) || qNorm.includes(bNorm)) {
              const pairKey = normalizeQaPairKey(item.question, item.answer);
              if (pairKey && !matchedQaCacheRef.current.has(pairKey)) {
                matchedQaCacheRef.current.set(pairKey, {
                  id: item.id,
                  question: item.question,
                  answer: item.answer,
                  matchMode: item.matchMode,
                  isActive: true,
                });
                addedMatches++;
              }
              break;
            }
          }
        }

        // 3. Fast server-side index matching across all 93k+ items (<5ms)
        const serverMatches = await matchQuestionsOnServer(toQueryServer);
        for (const m of serverMatches) {
          const pairKey = normalizeQaPairKey(m.question, m.answer);
          if (pairKey && !matchedQaCacheRef.current.has(pairKey)) {
            matchedQaCacheRef.current.set(pairKey, {
              id: m.id,
              question: m.question,
              answer: m.answer,
              matchMode: m.matchMode,
              isActive: true,
            });
            addedMatches++;
          }
        }

        for (const qItem of toQueryServer) {
          const k = normalizeQuestionKey(qItem.question);
          if (k) screenMatchCheckedRef.current.add(k);
        }
      }

      if (addedMatches > 0 && isPlayingRef.current) {
        sendAutoAnswerToIframe(true, true);
      }
      return addedMatches;
    },
    [qaByNormQ, qaItems, sendAutoAnswerToIframe]
  );

  const solveUnmatchedWithAi = useCallback(
    async (unmatched: ScreenQuestion[]) => {
      if (!isPlayingRef.current || unmatched.length === 0) return;
      const now = Date.now();
      const pending: ScreenQuestion[] = [];
      const seenKeys = new Set<string>();

      for (const q of unmatched) {
        const key = normalizeQuestionKey(q.question);
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        if (aiAnswersRef.current.has(key)) continue;
        if (aiInFlightRef.current.has(key)) continue;
        const lastTry = aiAttemptedRef.current.get(key);
        if (lastTry) {
          const cooldownMs = lastTry.ok ? 15000 : 4000;
          if (now - lastTry.at < cooldownMs) continue;
        }
        pending.push(q);
      }

      if (pending.length === 0) return;

      const batch = pending.slice(0, 15);
      const batchKeys = batch.map((q) => normalizeQuestionKey(q.question));
      for (const k of batchKeys) {
        aiInFlightRef.current.add(k);
        aiAttemptedRef.current.set(k, {at: now, ok: false});
      }

      setIsAiSolving(true);
      try {
        const res = await fetch('/api/ai-answer', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            questions: batch.map((q) => ({
              id: q.id,
              question: q.question,
              prompt: q.prompt,
              choices: q.choices,
            })),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          answers?: Array<{id: string; answer: string}>;
          error?: string;
        };

        if (!res.ok) {
          setToastMessage(data.error || 'Gagal mendapatkan jawaban dari AI.');
          return;
        }

        const returned = Array.isArray(data.answers) ? data.answers : [];
        let savedCount = 0;
        const solvedAt = Date.now();
        for (const ansItem of returned) {
          const matchedQ = batch.find((p) => p.id === ansItem.id);
          if (!matchedQ || !ansItem.answer?.trim()) continue;
          const key = normalizeQuestionKey(matchedQ.question);
          aiAttemptedRef.current.set(key, {at: solvedAt, ok: true});
          aiAnswersRef.current.set(key, {
            id: `ai-${solvedAt}-${savedCount}`,
            question: matchedQ.question,
            answer: ansItem.answer.trim(),
            matchMode: 'smart',
            isActive: true,
          });
          savedCount++;
        }

        if (isPlayingRef.current && (savedCount > 0 || pending.length > batch.length)) {
          sendAutoAnswerToIframe(true);
          if (savedCount > 0) {
            setToastMessage(`AI menjawab ${savedCount} soal`);
          }
        }
      } catch {
        setToastMessage('Koneksi ke layanan AI gagal. Mencoba ulang...');
      } finally {
        for (const k of batchKeys) {
          aiInFlightRef.current.delete(k);
        }
        setIsAiSolving(aiInFlightRef.current.size > 0);
      }
    },
    [sendAutoAnswerToIframe]
  );

  const syncFromIframe = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    const docEl = iframeRef.current?.contentDocument;
    if (!win || !docEl) return;

    try {
      const sel = win.getSelection?.()?.toString().trim() || '';
      setSelectedText(sel);

      const rawPath = win.location.pathname.replace(/^\/alfa(?:\/s\/[a-zA-Z0-9_-]+)?/, '') || '/';
      const fullUrl = `${TARGET_ORIGIN}${rawPath}${win.location.search}`;
      setCurrentUrl(fullUrl);
      if (!isEditingAddress) {
        setAddressInput(fullUrl);
      }
      if (docEl.title) {
        setPageTitle(docEl.title);
      }

      win.postMessage({type: 'ALFA_RESCAN'}, window.location.origin);
      if (isPlayingRef.current) {
        sendAutoAnswerToIframe(true);
      }
    } catch {
      // Ignore transient navigation frames
    }
  }, [isEditingAddress, sendAutoAnswerToIframe]);

  const handleEnterHiddenAdmin = useCallback(async () => {
    const status = await fetchAdminStatus();
    setAdminAuthStatus(status);
    if (status.authenticated || isCloudAdmin) {
      syncFromIframe();
      void checkTampermonkey();
      setAdminOpen(true);
      return;
    }
    setAdminPasscode('');
    setAdminPasscodeConfirm('');
    setAdminAuthError(null);
    setAdminAuthOpen(true);
  }, [checkTampermonkey, isCloudAdmin, syncFromIframe]);

  const handleGoogleAdminSignIn = useCallback(async (): Promise<boolean> => {
    setAdminAuthError(null);
    setGoogleAuthBusy(true);
    try {
      const res = await signInWithGoogleAdmin();
      if (!res.ok) {
        setAdminAuthError(res.error || 'Gagal masuk dengan Google Admin.');
        setToastMessage(res.error || 'Gagal masuk dengan Google Admin.');
        return false;
      }
      setIsCloudAdmin(true);
      setCloudAdminEmail(res.user?.email || null);
      setAdminAuthOpen(false);
      syncFromIframe();
      void checkTampermonkey();
      setAdminOpen(true);
      setToastMessage(`Google Cloud Admin aktif (${res.user?.email || ''})`);
      return true;
    } finally {
      setGoogleAuthBusy(false);
    }
  }, [checkTampermonkey, syncFromIframe]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const raw = event.data as
        | PageStateMessage
        | AutoAnswerResultMessage
        | AutoNavigateMessage
        | OpenAdminMessage
        | undefined;
      if (!raw || typeof raw !== 'object') return;

      if (raw.type === 'ALFA_OPEN_ADMIN') {
        void handleEnterHiddenAdmin();
        return;
      }

      if (raw.type === 'ALFA_PAGE_STATE') {
        if (typeof raw.url === 'string' && raw.url) {
          setCurrentUrl(raw.url);
          if (!isEditingAddress) {
            setAddressInput(raw.url);
          }
        }
        if (typeof raw.title === 'string' && raw.title.trim()) {
          setPageTitle(raw.title);
        }
        if (typeof raw.selection === 'string') {
          setSelectedText(raw.selection);
        }
        if (Array.isArray(raw.questions)) {
          setQuestions(raw.questions);
        }
        setIsLoading(false);
        if (isPlayingRef.current) {
          if (raw.isSummaryPage) {
            isPlayingRef.current = false;
            setIsPlaying(false);
            setIsAiSolving(false);
            sendAutoAnswerToIframe(false, false);
            setToastMessage('Semua soal selesai terjawab — sudah di halaman Finish Attempt!');
          } else {
            const urlChanged = typeof raw.url === 'string' && raw.url !== lastIframeUrlRef.current;
            if (typeof raw.url === 'string') {
              lastIframeUrlRef.current = raw.url;
            }
            if (Array.isArray(raw.questions) && raw.questions.length > 0 && qaItems.length > 2000) {
              void resolvePlayMatchesForScreen(raw.questions).then(() => {
                if (isPlayingRef.current) {
                  sendAutoAnswerToIframe(true, true);
                }
              });
            } else {
              sendAutoAnswerToIframe(true, Boolean(raw.needsQaSync) || urlChanged);
            }
          }
        }
      } else if (raw.type === 'ALFA_AUTO_ANSWER_RESULT') {
        const changed = raw.changedCount || 0;
        if (changed > 0) {
          const now = Date.now();
          if (now - lastAutoToastRef.current > 1500) {
            lastAutoToastRef.current = now;
            setToastMessage(`Auto-jawab memilih ${changed} jawaban di layar`);
          }
        }
        if (isPlayingRef.current && Array.isArray(raw.unmatchedQuestions) && raw.unmatchedQuestions.length > 0) {
          if (qaItems.length > 2000) {
            const unchecked = raw.unmatchedQuestions.filter(
              (uq) => !screenMatchCheckedRef.current.has(normalizeQuestionKey(uq.question))
            );
            if (unchecked.length > 0) {
              void resolvePlayMatchesForScreen(unchecked).then((found) => {
                if (found === 0 && isPlayingRef.current) {
                  void solveUnmatchedWithAi(raw.unmatchedQuestions || []);
                }
              });
            } else {
              void solveUnmatchedWithAi(raw.unmatchedQuestions);
            }
          } else {
            void solveUnmatchedWithAi(raw.unmatchedQuestions);
          }
        }
      } else if (raw.type === 'ALFA_AUTO_NAVIGATE') {
        if (isPlayingRef.current) {
          setToastMessage(
            raw.isFinishAttempt
              ? 'Semua soal terjawab, menuju Finish Attempt...'
              : 'Lanjut ke soal berikutnya...'
          );
        }
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [
    handleEnterHiddenAdmin,
    isEditingAddress,
    qaItems.length,
    resolvePlayMatchesForScreen,
    sendAutoAnswerToIframe,
    solveUnmatchedWithAi,
  ]);

  // Continuous Play loop while active
  useEffect(() => {
    if (!isPlaying) return;
    sendAutoAnswerToIframe(true, true);
    const timer = setInterval(() => {
      sendAutoAnswerToIframe(true, false);
    }, 1000);
    return () => clearInterval(timer);
  }, [isPlaying, sendAutoAnswerToIframe]);

  const handleAdminPasscodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminAuthError(null);
    const isSetup = adminAuthStatus.source === 'unclaimed';
    if (isSetup) {
      if (adminPasscode.trim().length < 6) {
        setAdminAuthError('Sandi Admin minimal 6 karakter.');
        return;
      }
      if (adminPasscode !== adminPasscodeConfirm) {
        setAdminAuthError('Konfirmasi sandi tidak cocok.');
        return;
      }
    } else if (!adminPasscode.trim()) {
      setAdminAuthError('Masukkan sandi Admin.');
      return;
    }

    setAdminAuthBusy(true);
    try {
      const result = isSetup
        ? await setupInitialAdminPasscode(adminPasscode)
        : await loginAdminPasscode(adminPasscode);
      if (!result.ok) {
        setAdminAuthError(result.error || 'Gagal verifikasi Admin.');
        return;
      }
      const nextStatus = await fetchAdminStatus();
      setAdminAuthStatus(nextStatus);
      setAdminPasscode('');
      setAdminPasscodeConfirm('');
      setAdminAuthOpen(false);
      syncFromIframe();
      void checkTampermonkey();
      setAdminOpen(true);
      setToastMessage(isSetup ? 'Sandi Admin berhasil dibuat' : 'Berhasil masuk mode Admin');
    } finally {
      setAdminAuthBusy(false);
    }
  };

  // Secret keyboard shortcut: Ctrl+Shift+A (or Cmd+Shift+A) & Escape on Admin auth dialog
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        void handleEnterHiddenAdmin();
        return;
      }
      if (e.key === 'Escape' && adminAuthOpen && !adminAuthBusy) {
        e.preventDefault();
        setAdminAuthOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [adminAuthBusy, adminAuthOpen, handleEnterHiddenAdmin]);

  const handleLockSecretTap = () => {
    const now = Date.now();
    const recent = lockTapTimestampsRef.current.filter((t) => now - t < 2000);
    recent.push(now);
    lockTapTimestampsRef.current = recent;
    if (recent.length >= 5) {
      lockTapTimestampsRef.current = [];
      void handleEnterHiddenAdmin();
    }
  };

  const handleSignOut = useCallback(async () => {
    await Promise.all([logoutAdminSession(), signOutFirebaseAdmin()]);
    const nextStatus = await fetchAdminStatus();
    setAdminAuthStatus(nextStatus);
    setIsCloudAdmin(false);
    setCloudAdminEmail(null);
    setAdminOpen(false);
    setToastMessage('Keluar dari sesi Admin');
  }, []);

  const handleTogglePlay = useCallback(async () => {
    if (isPlayingRef.current) {
      isPlayingRef.current = false;
      setIsPlaying(false);
      setIsAiSolving(false);
      sendAutoAnswerToIframe(false);
      setToastMessage('Auto-jawab dihentikan');
      return;
    }

    isPlayingRef.current = true;
    setIsPlaying(true);
    if (qaItems.length > 2000 && questionsRef.current.length > 0) {
      await resolvePlayMatchesForScreen(questionsRef.current);
    }
    sendAutoAnswerToIframe(true, true);
    const activeCount = qaItems.filter((q) => q.isActive).length;
    setToastMessage(
      activeCount > 0
        ? `Auto-jawab aktif (${activeCount.toLocaleString('id-ID')} bank soal${cloudBankCount > 0 ? ' Cloud' : ''} + AI)`
        : 'Auto-jawab AI aktif'
    );
  }, [cloudBankCount, qaItems, resolvePlayMatchesForScreen, sendAutoAnswerToIframe]);

  const handleCopyText = useCallback(async (text: string, id: string, label: string) => {
    const ok = await copyTextReliable(text);
    if (ok) {
      setCopiedId(id);
      setToastMessage(label);
    } else {
      setToastMessage('Gagal menyalin otomatis. Blok teks lalu tekan Ctrl+C.');
    }
  }, []);

  const handleQuickCopyQuestion = useCallback(async () => {
    let liveSel = selectedText;
    try {
      const s = iframeRef.current?.contentWindow?.getSelection?.()?.toString().trim();
      if (s) {
        liveSel = s;
        setSelectedText(s);
      }
    } catch {
      // Ignore
    }

    if (liveSel) {
      await handleCopyText(liveSel, 'quick-copy', 'Teks terpilih disalin');
      return;
    }

    if (questions.length > 0) {
      const combined = questions
        .map((q) =>
          questions.length > 1
            ? `[Soal ${q.number}]\n${formatQuestionWithChoices(q)}`
            : formatQuestionWithChoices(q)
        )
        .join('\n\n---\n\n');
      await handleCopyText(
        combined,
        'quick-copy',
        questions.length > 1 ? `${questions.length} soal disalin` : `Soal ${questions[0].number} disalin`
      );
      return;
    }

    try {
      const docEl = iframeRef.current?.contentDocument;
      const mainEl = docEl?.querySelector('#region-main, [role="main"], main, body');
      const fallbackText = mainEl ? (mainEl as HTMLElement).innerText?.trim() : '';
      if (fallbackText) {
        await handleCopyText(fallbackText.slice(0, 6000), 'quick-copy', 'Teks halaman disalin');
        return;
      }
    } catch {
      // Ignore
    }

    setMenuOpen(true);
  }, [handleCopyText, questions, selectedText]);

  const navigateBack = () => {
    try {
      iframeRef.current?.contentWindow?.history.back();
    } catch {
      // Ignore
    }
  };

  const navigateForward = () => {
    try {
      iframeRef.current?.contentWindow?.history.forward();
    } catch {
      // Ignore
    }
  };

  const navigateReload = () => {
    setIsLoading(true);
    try {
      iframeRef.current?.contentWindow?.location.reload();
    } catch {
      if (iframeRef.current) {
        iframeRef.current.src = homeProxyUrl;
      }
    }
  };

  const navigateHome = () => {
    setIsLoading(true);
    setAddressInput(`${TARGET_ORIGIN}/`);
    if (iframeRef.current) {
      iframeRef.current.src = homeProxyUrl;
    }
  };

  const handleAddressSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = addressInput.trim();
    if (trimmed.toLowerCase() === 'admin://' || trimmed.toLowerCase() === '#admin') {
      setAddressInput(currentUrl);
      setIsEditingAddress(false);
      void handleEnterHiddenAdmin();
      return;
    }
    if (!trimmed) {
      setAddressInput(currentUrl);
      setIsEditingAddress(false);
      return;
    }

    let nextProxyPath = homeProxyUrl;
    if (trimmed.startsWith('/')) {
      const cleanSub = trimmed.replace(/^\/alfa(?:\/s\/[a-zA-Z0-9_-]+)?/, '');
      nextProxyPath = `${proxyPrefix}${cleanSub.startsWith('/') ? cleanSub : '/' + cleanSub}`;
    } else {
      try {
        const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
        if (parsed.origin === TARGET_ORIGIN) {
          nextProxyPath = `${proxyPrefix}${parsed.pathname}${parsed.search}${parsed.hash}`;
        } else {
          setToastMessage('Browser ini dikhususkan untuk alfalearning.sat.co.id');
          setAddressInput(currentUrl);
          setIsEditingAddress(false);
          return;
        }
      } catch {
        nextProxyPath = `${proxyPrefix}/${trimmed.replace(/^\/+/, '')}`;
      }
    }

    setIsEditingAddress(false);
    setIsLoading(true);
    if (iframeRef.current) {
      iframeRef.current.src = nextProxyPath;
    }
  };

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-slate-100 text-slate-900">
      {/* Browser Navigation & Address Bar */}
      <header className="relative z-30 flex h-[50px] shrink-0 items-center gap-1.5 sm:gap-2 border-b border-slate-200 bg-white px-2 sm:px-3.5">
        {/* Browser Controls: Back, Forward, Reload, Home */}
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={navigateBack}
            title="Kembali"
            aria-label="Kembali"
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition-colors duration-150 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-[#0f4c81] cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={navigateForward}
            title="Maju"
            aria-label="Maju"
            className="hidden sm:inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition-colors duration-150 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-[#0f4c81] cursor-pointer"
          >
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={navigateReload}
            title="Muat ulang"
            aria-label="Muat ulang"
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition-colors duration-150 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-[#0f4c81] cursor-pointer"
          >
            <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={navigateHome}
            title="Beranda"
            aria-label="Beranda"
            className="hidden sm:inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition-colors duration-150 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-[#0f4c81] cursor-pointer"
          >
            <Home className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Browser Omnibox / Address Bar */}
        <form onSubmit={handleAddressSubmit} className="relative flex min-w-0 flex-1 items-center">
          <button
            type="button"
            tabIndex={-1}
            onClick={handleLockSecretTap}
            aria-hidden="true"
            className="absolute left-1.5 inline-flex h-6 w-6 items-center justify-center rounded text-emerald-700"
          >
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <input
            type="text"
            value={addressInput}
            onFocus={(e) => {
              setIsEditingAddress(true);
              e.target.select();
            }}
            onBlur={() => {
              setIsEditingAddress(false);
              setAddressInput(currentUrl);
            }}
            onChange={(e) => setAddressInput(e.target.value)}
            aria-label="Bilah alamat browser"
            spellCheck={false}
            className="h-9 w-full rounded-lg border border-slate-200 bg-slate-100/80 pl-8 pr-2.5 font-mono text-xs text-slate-700 transition-colors focus:border-[#0f4c81] focus:bg-white focus:text-slate-900 focus:outline-none"
          />
        </form>

        {/* Right Actions: Split Copy Soal, Admin Upload (when authenticated), PWA Install, External, Play/Stop */}
        <div className="relative flex items-center gap-1.5 shrink-0" ref={popoverRef}>
          <div className="inline-flex items-center rounded-lg bg-[#0f4c81] shadow-xs">
            <button
              type="button"
              onClick={() => void handleQuickCopyQuestion()}
              title="Salin soal yang tampil saat ini"
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-l-lg px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-white transition-colors duration-150 hover:bg-[#0c3c66] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f4c81] whitespace-nowrap cursor-pointer"
            >
              {copiedId === 'quick-copy' ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span className="hidden md:inline">
                {copiedId === 'quick-copy'
                  ? 'Tersalin'
                  : selectedText
                  ? 'Copy Pilihan'
                  : questions.length > 0
                  ? `Copy Soal (${questions.length})`
                  : 'Copy Soal'}
              </span>
              <span className="md:hidden">
                {copiedId === 'quick-copy' ? 'Tersalin' : 'Copy'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                syncFromIframe();
                setMenuOpen((prev) => !prev);
              }}
              aria-label="Lihat daftar soal dan kotak tempel"
              title="Lihat daftar soal dan kotak tempel"
              className="inline-flex min-h-[36px] items-center justify-center rounded-r-lg border-l border-white/20 px-1.5 sm:px-2 text-white transition-colors duration-150 hover:bg-[#0c3c66] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f4c81] cursor-pointer"
            >
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleEnterHiddenAdmin()}
            title={
              isAdmin
                ? 'Buka Panel Admin Bank Soal & Tampermonkey'
                : 'Masuk Mode Admin Bank Soal & Tampermonkey'
            }
            aria-label="Mode Admin Bank Soal & Tampermonkey"
            className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-[#0f4c81] whitespace-nowrap shrink-0 cursor-pointer ${
              isAdmin
                ? 'border-[#0f4c81]/30 bg-[#0f4c81]/10 text-[#0f4c81] hover:bg-[#0f4c81]/15'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5 text-[#0f4c81]" aria-hidden="true" />
            <span>Admin</span>
          </button>

          <PWAInstallButton />

          <a
            href={currentUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Buka di browser eksternal"
            aria-label="Buka di browser eksternal"
            className="hidden sm:inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 transition-colors duration-150 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-[#0f4c81] shrink-0"
          >
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
          </a>

          {/* Play / Stop Auto-Answer Button at the Far Top-Right Corner */}
          <button
            type="button"
            onClick={() => void handleTogglePlay()}
            title={
              isPlaying
                ? 'Hentikan jawaban otomatis'
                : 'Jalankan jawaban otomatis untuk soal di layar'
            }
            aria-label={isPlaying ? 'Stop auto jawab' : 'Play auto jawab'}
            className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold text-white shadow-xs transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 whitespace-nowrap shrink-0 cursor-pointer ${
              isPlaying
                ? 'bg-rose-600 hover:bg-rose-700 focus-visible:outline-rose-600'
                : 'bg-emerald-600 hover:bg-emerald-700 focus-visible:outline-emerald-600'
            }`}
          >
            {isPlaying ? (
              <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
            ) : (
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
            )}
            <span>{isPlaying ? (isAiSolving ? 'Stop · AI' : 'Stop') : 'Play'}</span>
          </button>

          {menuOpen && (
            <div className="absolute right-0 top-[44px] z-50 w-[min(92vw,420px)] rounded-xl border border-slate-200 bg-white shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between border-b border-slate-200 px-3.5 py-2.5 bg-slate-50">
                <span className="text-xs font-semibold text-slate-900">
                  Salin Soal &amp; Tempel Teks
                </span>
                <button
                  type="button"
                  onClick={() => setMenuOpen(false)}
                  aria-label="Tutup"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>

              <div className="max-h-[65vh] overflow-y-auto p-3.5 space-y-3">
                {selectedText && (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-emerald-900">Teks Terpilih</span>
                      <button
                        type="button"
                        onClick={() => void handleCopyText(selectedText, 'pop-sel', 'Teks terpilih disalin')}
                        className="inline-flex min-h-[30px] items-center gap-1 rounded-md bg-emerald-700 px-2.5 text-xs font-semibold text-white hover:bg-emerald-800 cursor-pointer"
                      >
                        <Copy className="h-3 w-3" aria-hidden="true" />
                        <span>{copiedId === 'pop-sel' ? 'Tersalin' : 'Copy'}</span>
                      </button>
                    </div>
                    <p className="text-xs text-slate-800 whitespace-pre-wrap line-clamp-4 select-text">
                      {selectedText}
                    </p>
                  </div>
                )}

                {questions.length === 0 ? (
                  <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs leading-relaxed text-slate-600">
                    Belum ada soal terdeteksi pada tampilan ini. Saat Anda masuk ke kuis/materi, daftar soal otomatis muncul di sini dan Anda tetap bisa blok teks langsung di halaman (Ctrl+C).
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {questions.map((item) => {
                      const qOnly = formatQuestionOnly(item);
                      const qWithChoices = formatQuestionWithChoices(item);
                      return (
                        <div
                          key={item.id}
                          className="rounded-lg border border-slate-200 bg-white p-3 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-slate-900 tabular-nums">
                              Soal {item.number}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  void handleCopyText(qOnly, `${item.id}-q`, `Soal ${item.number} disalin`)
                                }
                                className="inline-flex min-h-[28px] items-center gap-1 rounded-md bg-[#0f4c81] px-2.5 text-xs font-semibold text-white hover:bg-[#0c3c66] cursor-pointer"
                              >
                                <Copy className="h-3 w-3" aria-hidden="true" />
                                <span>{copiedId === `${item.id}-q` ? 'Tersalin' : 'Copy Soal'}</span>
                              </button>
                              {item.choices.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleCopyText(
                                      qWithChoices,
                                      `${item.id}-all`,
                                      `Soal ${item.number} + pilihan disalin`
                                    )
                                  }
                                  className="inline-flex min-h-[28px] items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                                >
                                  <span>
                                    {copiedId === `${item.id}-all` ? 'Tersalin' : '+ Pilihan'}
                                  </span>
                                </button>
                              )}
                            </div>
                          </div>
                          <p className="text-xs leading-relaxed text-slate-700 whitespace-pre-wrap select-text">
                            {item.question}
                          </p>
                          {item.choices.length > 0 && (
                            <ul className="space-y-1 border-t border-slate-100 pt-2 text-xs text-slate-600 select-text">
                              {item.choices.map((c, idx) => (
                                <li key={`${item.id}-c-${idx}`}>{c}</li>
                              ))}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="border-t border-slate-200 pt-2.5 space-y-1.5">
                  <label htmlFor="alfa-paste-box" className="block text-xs font-semibold text-slate-700">
                    Kotak Tempel (Paste)
                  </label>
                  <textarea
                    id="alfa-paste-box"
                    rows={3}
                    value={pasteScratch}
                    onChange={(e) => setPasteScratch(e.target.value)}
                    placeholder="Tempel (Ctrl+V / Paste) soal yang sudah disalin di sini..."
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-[#0f4c81] focus:bg-white focus:outline-none"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Browser Loading Progress Bar */}
        {isLoading && (
          <div className="absolute bottom-0 left-0 right-0 h-[2px] overflow-hidden bg-slate-100">
            <div className="h-full w-1/3 bg-[#0f4c81] animate-[pulse_1s_ease-in-out_infinite]" />
          </div>
        )}
      </header>

      {/* Full-Viewport Browser Content */}
      <main className="relative flex-1 overflow-hidden bg-white">
        <iframe
          ref={iframeRef}
          src={homeProxyUrl}
          title={pageTitle}
          onLoad={() => {
            setIsLoading(false);
            syncFromIframe();
          }}
          className="h-full w-full border-0 bg-white"
          allow="clipboard-read; clipboard-write; fullscreen; camera; microphone"
        />

        {/* Offline Banner */}
        {!isOnline && (
          <div
            role="status"
            className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900 shadow-lg"
          >
            <WifiOff className="h-3.5 w-3.5 text-amber-700" aria-hidden="true" />
            <span>Koneksi terputus — halaman memerlukan internet.</span>
          </div>
        )}

        {/* Toast Notification */}
        {toastMessage && (
          <div
            role="status"
            aria-live="polite"
            className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-lg bg-slate-900 px-3.5 py-2.5 text-xs font-medium text-white shadow-lg"
          >
            <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            <span>{toastMessage}</span>
          </div>
        )}
      </main>

      {/* Hidden Admin Passcode Setup / Login Modal (zero Firebase) */}
      {adminAuthOpen && !isAdmin && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-auth-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !adminAuthBusy) {
              setAdminAuthOpen(false);
            }
          }}
        >
          <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-5 shadow-2xl space-y-3.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-[#0f4c81]" aria-hidden="true" />
                <h2 id="admin-auth-title" className="text-sm font-bold text-slate-900">
                  {adminAuthStatus.source === 'unclaimed'
                    ? 'Buat Sandi Admin Pertama Kali'
                    : 'Masuk Mode Admin'}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setAdminAuthOpen(false)}
                aria-label="Tutup"
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <p className="text-xs leading-relaxed text-slate-600">
              Masuk dengan <strong>Google Cloud Admin</strong> agar setiap Bank Soal yang diunggah tersimpan permanen di Cloud saat &amp; setelah publish, atau gunakan sandi Admin.
            </p>

            {adminAuthError && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {adminAuthError}
              </div>
            )}

            <button
              type="button"
              disabled={googleAuthBusy || adminAuthBusy}
              onClick={() => void handleGoogleAdminSignIn()}
              className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-60 cursor-pointer"
            >
              <Cloud className="h-4 w-4" aria-hidden="true" />
              <span>
                {googleAuthBusy
                  ? 'Menghubungkan Google Cloud...'
                  : 'Masuk dengan Google (Cloud Admin)'}
              </span>
            </button>

            <div className="relative flex items-center py-0.5">
              <div className="flex-grow border-t border-slate-200" />
              <span className="mx-2 shrink-0 text-[11px] font-medium text-slate-400">
                atau gunakan sandi Admin
              </span>
              <div className="flex-grow border-t border-slate-200" />
            </div>

            <form onSubmit={(e) => void handleAdminPasscodeSubmit(e)} className="space-y-2.5">
              <div className="space-y-1">
                <label htmlFor="admin-passcode" className="block text-xs font-semibold text-slate-700">
                  Sandi Admin
                </label>
                <input
                  id="admin-passcode"
                  type="password"
                  required
                  minLength={adminAuthStatus.source === 'unclaimed' ? 6 : 1}
                  maxLength={128}
                  value={adminPasscode}
                  onChange={(e) => setAdminPasscode(e.target.value)}
                  placeholder={
                    adminAuthStatus.source === 'unclaimed'
                      ? 'Minimal 6 karakter...'
                      : 'Masukkan sandi Admin...'
                  }
                  className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs text-slate-900 focus:border-[#0f4c81] focus:bg-white focus:outline-none"
                />
              </div>

              {adminAuthStatus.source === 'unclaimed' && (
                <div className="space-y-1">
                  <label
                    htmlFor="admin-passcode-confirm"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Ulangi Sandi Admin
                  </label>
                  <input
                    id="admin-passcode-confirm"
                    type="password"
                    required
                    minLength={6}
                    maxLength={128}
                    value={adminPasscodeConfirm}
                    onChange={(e) => setAdminPasscodeConfirm(e.target.value)}
                    placeholder="Ketik ulang sandi..."
                    className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs text-slate-900 focus:border-[#0f4c81] focus:bg-white focus:outline-none"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={adminAuthBusy || googleAuthBusy}
                className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-[#0f4c81] px-4 text-xs font-semibold text-white hover:bg-[#0c3c66] disabled:opacity-60 cursor-pointer"
              >
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                <span>
                  {adminAuthBusy
                    ? 'Memverifikasi...'
                    : adminAuthStatus.source === 'unclaimed'
                    ? 'Simpan Sandi & Masuk Admin'
                    : 'Masuk dengan Sandi Admin'}
                </span>
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Admin Bank Soal, Cloud & Tampermonkey Modal */}
      <AdminQaModal
        open={adminOpen && isAdmin}
        onClose={() => setAdminOpen(false)}
        isAdmin={isAdmin}
        adminAuthSource={adminAuthStatus.source}
        isCloudAdmin={isCloudAdmin}
        cloudAdminEmail={cloudAdminEmail}
        cloudBankCount={cloudBankCount}
        cloudQuotaExceeded={cloudQuotaExceeded}
        onConnectCloudAdmin={handleGoogleAdminSignIn}
        tmStatus={tmStatus}
        onCheckTampermonkey={checkTampermonkey}
        onSignOut={handleSignOut}
        screenQuestions={questions}
        currentUrl={currentUrl}
        qaItems={qaItems}
        onRefreshQa={refreshQaBank}
        onRefreshScreen={syncFromIframe}
        onNotify={(msg) => setToastMessage(msg)}
      />
    </div>
  );
}
