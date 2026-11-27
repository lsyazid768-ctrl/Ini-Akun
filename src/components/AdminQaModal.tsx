import {
  Check,
  Cloud,
  CloudOff,
  CloudUpload,
  Code2,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  FileSpreadsheet,
  FileUp,
  KeyRound,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import React, {useEffect, useMemo, useState} from 'react';
import {SpreadsheetUploader} from './SpreadsheetUploader';
import {changeAdminPasscode} from '../adminAuth';
import {FIRESTORE_UPGRADE_URL} from '../firebase';
import {QA_LIMITS, type BulkQaInputRow, type MatchMode, type QaEntry} from '../qaTypes';
import {normalizeQaPairKey} from '../localQaStore';
import {
  backupBankToCloud,
  clearAllQaItems,
  createQaItem,
  deleteQaItem,
  saveQaRowsBatch,
  syncBankToTampermonkey,
  updateQaItem,
  type BulkSaveResult,
} from '../qaApi';
import type {TampermonkeyStatus} from '../tampermonkeyBridge';

export interface ScreenQuestion {
  id: string;
  number: string;
  question: string;
  prompt: string;
  choices: string[];
}

interface AdminQaModalProps {
  open: boolean;
  onClose: () => void;
  isAdmin: boolean;
  adminAuthSource: 'env' | 'claimed' | 'unclaimed';
  isCloudAdmin: boolean;
  cloudAdminEmail: string | null;
  cloudBankCount: number;
  cloudQuotaExceeded: boolean;
  onConnectCloudAdmin: () => Promise<boolean>;
  tmStatus: TampermonkeyStatus;
  onCheckTampermonkey: () => Promise<TampermonkeyStatus>;
  onSignOut: () => Promise<void>;
  screenQuestions: ScreenQuestion[];
  currentUrl: string;
  qaItems: QaEntry[];
  onRefreshQa: () => Promise<void>;
  onRefreshScreen: () => void;
  onNotify: (msg: string) => void;
}

type ModalTab = 'single' | 'spreadsheet' | 'bulk' | 'list' | 'tampermonkey';
type BankFilter = 'all' | 'active' | 'inactive';

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function parseBulkInput(raw: string): BulkQaInputRow[] {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      return arr
        .map((item): BulkQaInputRow | null => {
          if (!item || typeof item !== 'object') return null;
          const rec = item as Record<string, unknown>;
          const q = String(rec.question ?? rec.soal ?? rec.q ?? '').trim();
          const a = String(rec.answer ?? rec.jawaban ?? rec.a ?? '').trim();
          if (!q || !a) return null;
          const choices = Array.isArray(rec.choices)
            ? rec.choices
                .map((c) => String(c ?? '').trim())
                .filter(Boolean)
                .slice(0, QA_LIMITS.CHOICES_MAX_ITEMS)
            : undefined;
          const matchMode: MatchMode | undefined =
            rec.matchMode === 'exact' ? 'exact' : rec.matchMode === 'smart' ? 'smart' : undefined;
          const isActive = typeof rec.isActive === 'boolean' ? rec.isActive : undefined;
          return {
            question: q,
            answer: a,
            ...(choices && choices.length > 0 ? {choices} : {}),
            ...(matchMode ? {matchMode} : {}),
            ...(isActive !== undefined ? {isActive} : {}),
          };
        })
        .filter((x): x is BulkQaInputRow => x !== null);
    } catch {
      // Fallback to line parser
    }
  }

  const results: BulkQaInputRow[] = [];
  const lines = trimmed.split(/\r?\n/);
  for (const line of lines) {
    const clean = line.trim();
    if (!clean) continue;
    const sepMatch = clean.match(/^(.+?)\s*(?:\||::|\t|=>)\s*(.+)$/);
    if (sepMatch) {
      const q = sepMatch[1].trim();
      const a = sepMatch[2].trim();
      if (q && a) results.push({question: q, answer: a});
      continue;
    }
    if (clean.includes(',')) {
      const fields = parseCsvLine(clean);
      if (fields.length >= 2) {
        const q = fields[0];
        const a = fields[1];
        if (
          q &&
          a &&
          !/^(?:question|soal|pertanyaan)$/i.test(q) &&
          !/^(?:answer|jawaban|kunci)$/i.test(a)
        ) {
          results.push({question: q, answer: a});
        }
      }
    }
  }
  return results;
}

const BANK_PAGE_SIZE = 50;

export function AdminQaModal({
  open,
  onClose,
  isAdmin,
  adminAuthSource,
  isCloudAdmin,
  cloudAdminEmail,
  cloudBankCount,
  cloudQuotaExceeded,
  onConnectCloudAdmin,
  tmStatus,
  onCheckTampermonkey,
  onSignOut,
  screenQuestions,
  currentUrl,
  qaItems,
  onRefreshQa,
  onRefreshScreen,
  onNotify,
}: AdminQaModalProps) {
  const [activeTab, setActiveTab] = useState<ModalTab>('spreadsheet');
  const [editingEntry, setEditingEntry] = useState<QaEntry | null>(null);
  const [questionInput, setQuestionInput] = useState<string>('');
  const [answerInput, setAnswerInput] = useState<string>('');
  const [choicesInput, setChoicesInput] = useState<string[]>([]);
  const [matchMode, setMatchMode] = useState<MatchMode>('smart');
  const [isActive, setIsActive] = useState<boolean>(true);
  const [bulkText, setBulkText] = useState<string>('');
  const [bulkMatchMode, setBulkMatchMode] = useState<MatchMode>('smart');
  const [bulkLargeRows, setBulkLargeRows] = useState<BulkQaInputRow[] | null>(null);
  const [bulkLargeFileInfo, setBulkLargeFileInfo] = useState<string>('');
  const [readingBulkFile, setReadingBulkFile] = useState<boolean>(false);
  const [bulkProgress, setBulkProgress] = useState<{done: number; total: number} | null>(null);
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [bankFilter, setBankFilter] = useState<BankFilter>('all');
  const [bankLimit, setBankLimit] = useState<number>(BANK_PAGE_SIZE);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [tmSyncing, setTmSyncing] = useState<boolean>(false);
  const [tmChecking, setTmChecking] = useState<boolean>(false);
  const [scriptCopied, setScriptCopied] = useState<boolean>(false);
  const [currentPasscodeInput, setCurrentPasscodeInput] = useState<string>('');
  const [newPasscodeInput, setNewPasscodeInput] = useState<string>('');
  const [confirmNewPasscodeInput, setConfirmNewPasscodeInput] = useState<string>('');
  const [passcodeBusy, setPasscodeBusy] = useState<boolean>(false);
  const [cloudBackingUp, setCloudBackingUp] = useState<boolean>(false);
  const [cloudBackupProgress, setCloudBackupProgress] = useState<{done: number; total: number} | null>(null);
  const [cloudConnecting, setCloudConnecting] = useState<boolean>(false);

  const isModalBusy =
    submitting ||
    busyItemId !== null ||
    tmSyncing ||
    passcodeBusy ||
    readingBulkFile ||
    cloudBackingUp ||
    cloudConnecting;

  useEffect(() => {
    if (!open) {
      setEditingEntry(null);
      setQuestionInput('');
      setAnswerInput('');
      setChoicesInput([]);
      setMatchMode('smart');
      setIsActive(true);
      setFormError(null);
      setConfirmClearAll(false);
      setBusyItemId(null);
      setCurrentPasscodeInput('');
      setNewPasscodeInput('');
      setConfirmNewPasscodeInput('');
    }
  }, [open]);

  useEffect(() => {
    if (!open || !isAdmin) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isModalBusy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isAdmin, isModalBusy, onClose, open]);

  const parsedBulk = useMemo(
    () => (bulkLargeRows !== null ? bulkLargeRows : parseBulkInput(bulkText)),
    [bulkLargeRows, bulkText]
  );

  const bankCounts = useMemo(() => {
    let active = 0;
    let inactive = 0;
    for (const item of qaItems) {
      if (item.isActive) active++;
      else inactive++;
    }
    return {all: qaItems.length, active, inactive};
  }, [qaItems]);

  const filteredQa = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    return qaItems.filter((item) => {
      if (bankFilter === 'active' && !item.isActive) return false;
      if (bankFilter === 'inactive' && item.isActive) return false;
      if (!term) return true;
      return (
        item.question.toLowerCase().includes(term) ||
        item.answer.toLowerCase().includes(term)
      );
    });
  }, [bankFilter, qaItems, searchTerm]);

  if (!open || !isAdmin) return null;

  const editingId = editingEntry?.id ?? null;

  const switchTab = (nextTab: ModalTab) => {
    setActiveTab(nextTab);
    setFormError(null);
    setConfirmClearAll(false);
  };

  const resetForm = () => {
    setEditingEntry(null);
    setQuestionInput('');
    setAnswerInput('');
    setChoicesInput([]);
    setMatchMode('smart');
    setIsActive(true);
    setFormError(null);
  };

  const formatSaveNotification = (result: BulkSaveResult): string => {
    const destinations: string[] = [];
    if (result.syncedToCloud) {
      destinations.push(`Google Cloud (${result.bundlesWritten} paket)`);
    }
    if (result.syncedToServer) {
      destinations.push('Server');
    }
    if (result.syncedToTampermonkey) {
      destinations.push('Tampermonkey');
    }
    const destText = destinations.length > 0 ? ` [${destinations.join(' + ')}]` : '';
    if (result.cloudQuotaExceeded) {
      return `${result.totalSaved.toLocaleString('id-ID')} soal disimpan lokal (kuota harian Cloud sedang penuh)`;
    }
    if (result.updated > 0) {
      return `${result.added.toLocaleString('id-ID')} soal baru & ${result.updated.toLocaleString('id-ID')} diperbarui${destText}`;
    }
    return `${result.totalSaved.toLocaleString('id-ID')} soal berhasil disimpan${destText}`;
  };

  const handleConnectCloud = async () => {
    setCloudConnecting(true);
    setFormError(null);
    try {
      await onConnectCloudAdmin();
    } finally {
      setCloudConnecting(false);
    }
  };

  const handleBackupAllToCloud = async () => {
    if (!isCloudAdmin || qaItems.length === 0 || cloudBackingUp) return;
    setCloudBackingUp(true);
    setCloudBackupProgress({done: 0, total: qaItems.length});
    setFormError(null);
    try {
      const res = await backupBankToCloud(qaItems, (done, total) => {
        setCloudBackupProgress({done, total});
      });
      await onRefreshQa();
      if (res.savedRows === 0) {
        onNotify(`Semua ${res.skippedExisting.toLocaleString('id-ID')} soal sudah tersimpan di Google Cloud`);
      } else {
        onNotify(
          `${res.savedRows.toLocaleString('id-ID')} soal dicadangkan ke Google Cloud (${res.bundlesWritten} paket)`
        );
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Gagal mencadangkan Bank Soal ke Cloud.');
    } finally {
      setCloudBackingUp(false);
      setCloudBackupProgress(null);
    }
  };

  const handlePickFromScreen = (sq: ScreenQuestion) => {
    setEditingEntry(null);
    setQuestionInput(sq.question.slice(0, QA_LIMITS.QUESTION_MAX));
    setChoicesInput(sq.choices.slice(0, QA_LIMITS.CHOICES_MAX_ITEMS));
    setAnswerInput('');
    setFormError(null);
    setActiveTab('single');
  };

  const handleSaveSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    setFormError(null);

    const trimmedQuestion = questionInput.trim().slice(0, QA_LIMITS.QUESTION_MAX);
    const trimmedAnswer = answerInput.trim().slice(0, QA_LIMITS.ANSWER_MAX);
    if (!trimmedQuestion || !trimmedAnswer) {
      setFormError('Soal dan jawaban wajib diisi.');
      return;
    }

    setSubmitting(true);
    const wasEditing = Boolean(editingEntry);

    try {
      if (editingEntry) {
        await updateQaItem(editingEntry, {
          question: trimmedQuestion,
          answer: trimmedAnswer,
          choices: choicesInput,
          matchMode,
          isActive,
          sourceUrl: currentUrl,
        });
        await onRefreshQa();
        onNotify('Soal & jawaban diperbarui');
      } else {
        await createQaItem({
          question: trimmedQuestion,
          answer: trimmedAnswer,
          choices: choicesInput,
          matchMode,
          isActive,
          sourceUrl: currentUrl,
          uid: 'admin',
        });
        await onRefreshQa();
        onNotify('Soal & jawaban berhasil disimpan ke Bank Soal');
      }
      resetForm();
      if (wasEditing) {
        setActiveTab('list');
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Gagal menyimpan data.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!/\.(txt|csv|json|tsv)$/i.test(file.name)) {
      setFormError('Format file tidak didukung. Gunakan file .txt, .csv, .tsv, atau .json.');
      return;
    }
    if (file.size > 100 * 1024 * 1024) {
      setFormError('Ukuran file maksimal 100 MB.');
      return;
    }
    setReadingBulkFile(true);
    setFormError(null);
    try {
      const content = await file.text();
      if (content.length > 500000) {
        const rows = parseBulkInput(content);
        const mb = (file.size / (1024 * 1024)).toFixed(1);
        setBulkLargeRows(rows);
        setBulkLargeFileInfo(`${file.name} (${mb} MB)`);
        setBulkText('');
      } else {
        setBulkLargeRows(null);
        setBulkLargeFileInfo('');
        setBulkText(content);
      }
    } catch {
      setFormError('Gagal membaca file.');
    } finally {
      setReadingBulkFile(false);
    }
  };

  const handleSaveBulk = async () => {
    if (!isAdmin || parsedBulk.length === 0) return;
    setFormError(null);
    setSubmitting(true);
    setBulkProgress({done: 0, total: parsedBulk.length});

    try {
      const result = await saveQaRowsBatch({
        rows: parsedBulk,
        matchMode: bulkMatchMode,
        sourceUrl: currentUrl,
        uid: 'admin',
        onProgress: (done, total) => setBulkProgress({done, total}),
      });
      await onRefreshQa();
      await onCheckTampermonkey();
      onNotify(formatSaveNotification(result));
      setBulkText('');
      setBulkLargeRows(null);
      setBulkLargeFileInfo('');
      setActiveTab('list');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Gagal upload massal.');
    } finally {
      setSubmitting(false);
      setBulkProgress(null);
    }
  };

  const handleExportBankJson = () => {
    if (qaItems.length === 0) return;
    const seen = new Set<string>();
    const exportRows: Array<{
      question: string;
      answer: string;
      choices?: string[];
      matchMode: MatchMode;
      isActive: boolean;
    }> = [];
    for (const item of qaItems) {
      const k = normalizeQaPairKey(item.question, item.answer);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      exportRows.push({
        question: item.question,
        answer: item.answer,
        ...(item.choices && item.choices.length > 0 ? {choices: item.choices} : {}),
        matchMode: item.matchMode,
        isActive: item.isActive,
      });
    }
    const blob = new Blob([JSON.stringify(exportRows, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bank-soal-alfalearning-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onNotify(`${exportRows.length} soal diekspor ke file JSON`);
  };

  const handleClearAll = async () => {
    if (!isAdmin || busyItemId) return;
    setBusyItemId('__clear_all__');
    setFormError(null);
    try {
      await clearAllQaItems();
      await onRefreshQa();
      await onCheckTampermonkey();
      resetForm();
      setConfirmClearAll(false);
      onNotify('Semua soal di Bank Soal berhasil dihapus');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Gagal menghapus Bank Soal.');
    } finally {
      setBusyItemId(null);
    }
  };

  const handleDelete = async (item: QaEntry) => {
    if (!isAdmin || busyItemId) return;
    setFormError(null);
    setBusyItemId(item.id);
    try {
      await deleteQaItem(item);
      await onRefreshQa();
      if (editingId === item.id) resetForm();
      onNotify('Soal dihapus');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Gagal menghapus soal.');
    } finally {
      setBusyItemId(null);
    }
  };

  const handleToggleActive = async (item: QaEntry) => {
    if (!isAdmin || busyItemId) return;
    setFormError(null);
    setBusyItemId(item.id);
    try {
      await updateQaItem(item, {isActive: !item.isActive});
      await onRefreshQa();
      onNotify(item.isActive ? 'Soal dinonaktifkan' : 'Soal diaktifkan');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Gagal mengubah status.');
    } finally {
      setBusyItemId(null);
    }
  };

  const handleStartEdit = (item: QaEntry) => {
    setEditingEntry(item);
    setQuestionInput(item.question);
    setAnswerInput(item.answer);
    setChoicesInput(item.choices || []);
    setMatchMode(item.matchMode);
    setIsActive(item.isActive);
    setFormError(null);
    setActiveTab('single');
  };

  const handleCopyTampermonkeyScript = async () => {
    try {
      const resp = await fetch('/alfalearning-banksoal.user.js');
      if (!resp.ok) throw new Error('Gagal mengambil script.');
      const code = await resp.text();
      await navigator.clipboard.writeText(code);
      setScriptCopied(true);
      onNotify('Kode userscript Tampermonkey disalin');
      setTimeout(() => setScriptCopied(false), 1800);
    } catch {
      setFormError('Gagal menyalin script Tampermonkey. Gunakan tombol Unduh .user.js.');
    }
  };

  const handleSyncToTampermonkey = async () => {
    setTmSyncing(true);
    setFormError(null);
    try {
      const ok = await syncBankToTampermonkey(qaItems);
      await onCheckTampermonkey();
      if (ok) {
        onNotify(`${qaItems.length} soal tersinkron ke Tampermonkey`);
      } else {
        setFormError(
          'Tampermonkey belum terdeteksi di tab ini. Pasang script terlebih dahulu lalu muat ulang halaman.'
        );
      }
    } finally {
      setTmSyncing(false);
    }
  };

  const handleCheckTampermonkeyClick = async () => {
    setTmChecking(true);
    setFormError(null);
    try {
      const st = await onCheckTampermonkey();
      if (st.connected) {
        onNotify(`Tampermonkey terhubung (${st.count ?? qaItems.length} soal)`);
      } else {
        onNotify('Tampermonkey belum terdeteksi di tab ini');
      }
    } finally {
      setTmChecking(false);
    }
  };

  const handleChangePasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!currentPasscodeInput.trim()) {
      setFormError('Masukkan sandi Admin saat ini.');
      return;
    }
    if (newPasscodeInput.trim().length < 6) {
      setFormError('Sandi Admin baru minimal 6 karakter.');
      return;
    }
    if (newPasscodeInput !== confirmNewPasscodeInput) {
      setFormError('Konfirmasi sandi baru tidak cocok.');
      return;
    }
    setPasscodeBusy(true);
    try {
      const res = await changeAdminPasscode(currentPasscodeInput, newPasscodeInput);
      if (!res.ok) {
        setFormError(res.error || 'Gagal mengganti sandi Admin.');
        return;
      }
      setCurrentPasscodeInput('');
      setNewPasscodeInput('');
      setConfirmNewPasscodeInput('');
      onNotify('Sandi Admin berhasil diperbarui');
    } finally {
      setPasscodeBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3 sm:p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isModalBusy) {
          onClose();
        }
      }}
    >
      <div
        className={`flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl transition-all ${
          activeTab === 'spreadsheet' ? 'max-w-3xl' : 'max-w-2xl'
        }`}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldCheck className="h-4.5 w-4.5 shrink-0 text-[#0f4c81]" aria-hidden="true" />
            <h2 id="admin-modal-title" className="truncate text-sm font-bold text-slate-900">
              Admin Bank Soal &amp; Tampermonkey
            </h2>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void onSignOut()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Keluar</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Tutup panel admin"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 cursor-pointer"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* Google Cloud Persistence Bar */}
          {isCloudAdmin ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3 py-2.5 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <Cloud className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="font-semibold text-emerald-950 truncate">
                    Google Cloud Aktif ({cloudAdminEmail})
                  </p>
                  <p className="text-[11px] text-emerald-800 tabular-nums">
                    {cloudBankCount.toLocaleString('id-ID')} dari {qaItems.length.toLocaleString('id-ID')} soal tersimpan permanen di Cloud (aman saat &amp; setelah publish)
                  </p>
                </div>
              </div>
              {qaItems.length > cloudBankCount && (
                <button
                  type="button"
                  disabled={cloudBackingUp}
                  onClick={() => void handleBackupAllToCloud()}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-emerald-700 px-3 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-60 cursor-pointer"
                >
                  <CloudUpload className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {cloudBackingUp && cloudBackupProgress
                      ? `Mencadangkan ${cloudBackupProgress.done.toLocaleString('id-ID')}/${cloudBackupProgress.total.toLocaleString('id-ID')}...`
                      : 'Cadangkan Semua ke Cloud'}
                  </span>
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/90 px-3 py-2.5 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <CloudOff className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="font-semibold text-amber-950">
                    Hubungkan Google Cloud agar upload baru permanen setelah Publish
                  </p>
                  <p className="text-[11px] text-amber-800">
                    Data existing tetap aktif ({qaItems.length.toLocaleString('id-ID')} soal), hubungkan akun Google Admin untuk simpan langsung ke Cloud.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={cloudConnecting}
                onClick={() => void handleConnectCloud()}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-[#0f4c81] px-3 text-xs font-semibold text-white hover:bg-[#0c3c66] disabled:opacity-60 cursor-pointer"
              >
                <Cloud className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{cloudConnecting ? 'Menghubungkan...' : 'Hubungkan Google Cloud'}</span>
              </button>
            </div>
          )}

          {cloudQuotaExceeded && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
              <span>
                Kuota gratis harian Cloud Firestore sedang penuh (otomatis reset besok). Bank Soal server &amp; lokal tetap berfungsi penuh.
              </span>
              <a
                href={FIRESTORE_UPGRADE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-[#0f4c81] underline shrink-0"
              >
                Tingkatkan kuota
              </a>
            </div>
          )}

          {/* Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => switchTab('spreadsheet')}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold cursor-pointer ${
                  activeTab === 'spreadsheet'
                    ? 'bg-[#0f4c81] text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Spreadsheet</span>
              </button>
              <button
                type="button"
                onClick={() => switchTab('single')}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold cursor-pointer ${
                  activeTab === 'single'
                    ? 'bg-[#0f4c81] text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{editingId ? 'Edit Soal' : 'Upload Soal'}</span>
              </button>
              <button
                type="button"
                onClick={() => switchTab('bulk')}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold cursor-pointer ${
                  activeTab === 'bulk'
                    ? 'bg-[#0f4c81] text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <FileUp className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Teks / JSON</span>
              </button>
              <button
                type="button"
                onClick={() => switchTab('list')}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold tabular-nums cursor-pointer ${
                  activeTab === 'list'
                    ? 'bg-[#0f4c81] text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <span>Bank Soal ({qaItems.length})</span>
              </button>
              <button
                type="button"
                onClick={() => switchTab('tampermonkey')}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold cursor-pointer ${
                  activeTab === 'tampermonkey'
                    ? 'bg-[#0f4c81] text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Tampermonkey</span>
              </button>
            </div>
            <span
              className={`text-[11px] font-medium ${
                tmStatus.connected ? 'text-emerald-700' : 'text-slate-500'
              }`}
            >
              {tmStatus.connected
                ? `Tampermonkey aktif (${tmStatus.count ?? qaItems.length} soal)`
                : 'Penyimpanan lokal + Tampermonkey'}
            </span>
          </div>

          {formError && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
              {formError}
            </div>
          )}

          {activeTab === 'single' && (
            <div className="space-y-4">
              {/* Quick capture from current AlfaLearning screen */}
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                    <Sparkles className="h-3.5 w-3.5 text-[#0f4c81]" aria-hidden="true" />
                    Soal Terdeteksi di Layar ({screenQuestions.length})
                  </span>
                  <button
                    type="button"
                    onClick={onRefreshScreen}
                    className="text-xs font-medium text-[#0f4c81] hover:underline cursor-pointer"
                  >
                    Pindai Ulang Layar
                  </button>
                </div>
                {screenQuestions.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    Belum ada soal kuis terdeteksi di layar saat ini. Anda tetap bisa mengetik soal &amp; jawaban secara manual di bawah.
                  </p>
                ) : (
                  <div className="space-y-1.5 max-h-36 overflow-y-auto">
                    {screenQuestions.map((sq) => (
                      <div
                        key={sq.id}
                        className="flex items-start justify-between gap-2 rounded-lg border border-slate-200 bg-white p-2"
                      >
                        <div className="min-w-0 flex-1">
                          <span className="text-[11px] font-semibold text-slate-500">
                            Soal {sq.number}
                          </span>
                          <p className="line-clamp-2 text-xs text-slate-800">{sq.question}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handlePickFromScreen(sq)}
                          className="shrink-0 rounded-md bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-700 cursor-pointer"
                        >
                          Ambil ke Form
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Single Q&A Upload Form */}
              {editingId && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900">
                  <span>Sedang mengedit soal yang sudah ada di Bank Soal.</span>
                  <button
                    type="button"
                    onClick={resetForm}
                    className="font-semibold text-[#0f4c81] hover:underline cursor-pointer shrink-0"
                  >
                    Batal Edit
                  </button>
                </div>
              )}
              <form onSubmit={(e) => void handleSaveSingle(e)} className="space-y-3">
                <div className="space-y-1">
                  <label htmlFor="qa-question" className="block text-xs font-semibold text-slate-700">
                    Teks Soal (tampil di layar)
                  </label>
                  <textarea
                    id="qa-question"
                    rows={3}
                    required
                    maxLength={QA_LIMITS.QUESTION_MAX}
                    value={questionInput}
                    onChange={(e) => setQuestionInput(e.target.value)}
                    placeholder="Tempel atau ambil teks soal dari layar..."
                    className="w-full rounded-lg border border-slate-200 bg-white p-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0f4c81] focus:outline-none"
                  />
                </div>

                {choicesInput.length > 0 && (
                  <div className="space-y-1.5">
                    <span className="block text-[11px] font-medium text-slate-600">
                      Klik salah satu pilihan dari layar untuk mengisi jawaban otomatis:
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {choicesInput.map((choice, idx) => {
                        const selected = answerInput === choice;
                        return (
                          <button
                            key={`choice-${idx}`}
                            type="button"
                            onClick={() => setAnswerInput(choice)}
                            className={`rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                              selected
                                ? 'border-[#0f4c81] bg-[#0f4c81]/10 font-semibold text-[#0f4c81]'
                                : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                            }`}
                          >
                            {choice}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-1">
                  <label htmlFor="qa-answer" className="block text-xs font-semibold text-slate-700">
                    Jawaban Benar
                  </label>
                  <textarea
                    id="qa-answer"
                    rows={2}
                    required
                    maxLength={QA_LIMITS.ANSWER_MAX}
                    value={answerInput}
                    onChange={(e) => setAnswerInput(e.target.value)}
                    placeholder="Teks pilihan jawaban, huruf (A/B/C), atau jawaban isian. Untuk pilihan ganda kompleks pisahkan dengan ||"
                    className="w-full rounded-lg border border-slate-200 bg-white p-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0f4c81] focus:outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex flex-wrap items-center gap-4">
                    <label className="flex items-center gap-1.5 text-xs text-slate-700">
                      <span>Pencocokan:</span>
                      <select
                        value={matchMode}
                        onChange={(e) => setMatchMode(e.target.value as MatchMode)}
                        className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 focus:border-[#0f4c81] focus:outline-none"
                      >
                        <option value="smart">Cerdas (Fleksibel)</option>
                        <option value="exact">Persis (Exact)</option>
                      </select>
                    </label>
                    <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isActive}
                        onChange={(e) => setIsActive(e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-[#0f4c81]"
                      />
                      <span>Aktif saat Play</span>
                    </label>
                  </div>

                  <div className="flex items-center gap-2">
                    {editingId && (
                      <button
                        type="button"
                        onClick={resetForm}
                        className="inline-flex h-9 items-center rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        Batal Edit
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={submitting}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#0f4c81] px-4 text-xs font-semibold text-white hover:bg-[#0c3c66] disabled:opacity-60 cursor-pointer"
                    >
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {submitting
                          ? 'Menyimpan...'
                          : editingId
                          ? 'Simpan Perubahan'
                          : 'Simpan ke Bank Soal'}
                      </span>
                    </button>
                  </div>
                </div>
              </form>
            </div>
          )}

          {activeTab === 'spreadsheet' && (
            <SpreadsheetUploader
              uid="admin"
              currentUrl={currentUrl}
              onSuccess={async (result, detailMessage) => {
                setFormError(null);
                await onRefreshQa();
                await onCheckTampermonkey();
                onNotify(detailMessage || formatSaveNotification(result));
                setActiveTab('list');
              }}
              onError={(msg) => setFormError(msg)}
            />
          )}

          {activeTab === 'bulk' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="space-y-0.5">
                  <p className="text-xs font-semibold text-slate-800">
                    Upload File (.txt, .csv, .json · maks 100 MB) atau Tempel Daftar Soal
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Format per baris: <code className="font-mono">Teks Soal | Teks Jawaban</code>
                  </p>
                </div>
                <label className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer">
                  <FileUp className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{readingBulkFile ? 'Membaca...' : 'Pilih File'}</span>
                  <input
                    type="file"
                    accept=".txt,.csv,.tsv,.json"
                    disabled={readingBulkFile || submitting}
                    onChange={(e) => void handleBulkFile(e)}
                    className="sr-only"
                  />
                </label>
              </div>

              {bulkLargeRows !== null ? (
                <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs">
                  <div className="space-y-0.5">
                    <p className="font-semibold text-emerald-900">
                      File besar dimuat: {bulkLargeFileInfo}
                    </p>
                    <p className="text-emerald-800 tabular-nums">
                      {parsedBulk.length} soal valid siap disimpan ke Bank Soal.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setBulkLargeRows(null);
                      setBulkLargeFileInfo('');
                    }}
                    className="rounded-md border border-emerald-300 bg-white px-2.5 py-1 text-xs font-medium text-emerald-900 hover:bg-emerald-100 cursor-pointer"
                  >
                    Reset
                  </button>
                </div>
              ) : (
                <textarea
                  rows={7}
                  value={bulkText}
                  onChange={(e) => setBulkText(e.target.value)}
                  placeholder={`Contoh:\nApa kepanjangan K3? | Keselamatan dan Kesehatan Kerja\nIbu kota Indonesia adalah | Jakarta`}
                  className="w-full rounded-lg border border-slate-200 bg-white p-3 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0f4c81] focus:outline-none"
                />
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-xs text-slate-600 tabular-nums">
                    Terdeteksi: <strong>{parsedBulk.length}</strong> soal valid
                  </span>
                  <label className="flex items-center gap-1.5 text-xs text-slate-700">
                    <span>Pencocokan:</span>
                    <select
                      value={bulkMatchMode}
                      onChange={(e) => setBulkMatchMode(e.target.value as MatchMode)}
                      className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 focus:border-[#0f4c81] focus:outline-none"
                    >
                      <option value="smart">Cerdas (Fleksibel)</option>
                      <option value="exact">Persis (Exact)</option>
                    </select>
                  </label>
                </div>
                <button
                  type="button"
                  disabled={submitting || readingBulkFile || parsedBulk.length === 0}
                  onClick={() => void handleSaveBulk()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#0f4c81] px-4 text-xs font-semibold text-white hover:bg-[#0c3c66] disabled:opacity-50 cursor-pointer"
                >
                  <FileUp className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {submitting
                      ? bulkProgress
                        ? `Menyimpan ${bulkProgress.done}/${bulkProgress.total}...`
                        : 'Menyimpan...'
                      : `Simpan ${parsedBulk.length} Soal`}
                  </span>
                </button>
              </div>
            </div>
          )}

          {activeTab === 'list' && (
            <div className="space-y-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="relative flex-1">
                  <Search
                    className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={searchTerm}
                    onChange={(e) => {
                      setSearchTerm(e.target.value);
                      setBankLimit(BANK_PAGE_SIZE);
                    }}
                    placeholder="Cari soal atau jawaban..."
                    className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-8 text-xs text-slate-800 placeholder:text-slate-400 focus:border-[#0f4c81] focus:bg-white focus:outline-none"
                  />
                  {searchTerm && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchTerm('');
                        setBankLimit(BANK_PAGE_SIZE);
                      }}
                      aria-label="Hapus pencarian"
                      className="absolute right-2 top-2 inline-flex h-5 w-5 items-center justify-center rounded text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      {id: 'all', label: `Semua (${bankCounts.all})`},
                      {id: 'active', label: `Aktif (${bankCounts.active})`},
                      {id: 'inactive', label: `Nonaktif (${bankCounts.inactive})`},
                    ] as Array<{id: BankFilter; label: string}>
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => {
                        setBankFilter(tab.id);
                        setBankLimit(BANK_PAGE_SIZE);
                      }}
                      className={`h-8 rounded-md px-2.5 text-[11px] font-medium tabular-nums cursor-pointer ${
                        bankFilter === tab.id
                          ? 'bg-[#0f4c81] text-white'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                  {qaItems.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={handleExportBankJson}
                        title="Unduh cadangan Bank Soal (.json)"
                        className="inline-flex h-8 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                      >
                        <Download className="h-3 w-3" aria-hidden="true" />
                        <span>Backup</span>
                      </button>
                      {confirmClearAll ? (
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            disabled={busyItemId !== null}
                            onClick={() => void handleClearAll()}
                            className="inline-flex h-8 items-center rounded-md bg-rose-600 px-2 text-[11px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                          >
                            Ya, Hapus Semua
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmClearAll(false)}
                            className="inline-flex h-8 items-center rounded-md border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                          >
                            Batal
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={busyItemId !== null}
                          onClick={() => setConfirmClearAll(true)}
                          className="inline-flex h-8 items-center rounded-md border border-rose-200 bg-white px-2 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50 cursor-pointer"
                        >
                          Hapus Semua
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>

              {filteredQa.length === 0 ? (
                <p className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-500">
                  {qaItems.length === 0
                    ? 'Belum ada soal tersimpan.'
                    : 'Tidak ada soal yang cocok dengan pencarian atau filter.'}
                </p>
              ) : (
                <div className="space-y-2 max-h-[45vh] overflow-y-auto pr-0.5">
                  {filteredQa.slice(0, bankLimit).map((item) => {
                    const isMutating = busyItemId !== null;
                    return (
                      <div
                        key={item.id}
                        className={`rounded-lg border p-3 space-y-1.5 ${
                          item.isActive
                            ? 'border-slate-200 bg-white'
                            : 'border-slate-200 bg-slate-50 opacity-75'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-wide">
                              <span className="text-slate-500">
                                {item.matchMode === 'exact' ? 'Persis' : 'Cerdas'}
                              </span>
                              <span className="text-slate-300">·</span>
                              <span className={item.isActive ? 'text-emerald-700' : 'text-amber-700'}>
                                {item.isActive ? 'Aktif' : 'Nonaktif'}
                              </span>
                            </div>
                            <p className="text-xs font-medium text-slate-900 whitespace-pre-wrap break-words">
                              {item.question}
                            </p>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={isMutating}
                              onClick={() => void handleToggleActive(item)}
                              className="rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
                            >
                              {busyItemId === item.id
                                ? '...'
                                : item.isActive
                                ? 'Aktif'
                                : 'Nonaktif'}
                            </button>
                            <button
                              type="button"
                              disabled={isMutating}
                              onClick={() => handleStartEdit(item)}
                              aria-label="Edit soal"
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 cursor-pointer"
                            >
                              <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={isMutating}
                              onClick={() => void handleDelete(item)}
                              aria-label="Hapus soal"
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-rose-600 hover:bg-rose-50 disabled:opacity-50 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                        <p className="rounded-md bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-900 whitespace-pre-wrap break-words">
                          Jawaban: {item.answer}
                        </p>
                      </div>
                    );
                  })}
                  {filteredQa.length > bankLimit && (
                    <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
                      <span className="text-slate-500 tabular-nums">
                        Menampilkan {bankLimit} dari {filteredQa.length} soal
                      </span>
                      <button
                        type="button"
                        onClick={() => setBankLimit((prev) => prev + BANK_PAGE_SIZE)}
                        className="font-semibold text-[#0f4c81] hover:underline cursor-pointer"
                      >
                        Tampilkan +{Math.min(BANK_PAGE_SIZE, filteredQa.length - bankLimit)} soal
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {activeTab === 'tampermonkey' && (
            <div className="space-y-3">
              <div
                className={`rounded-xl border p-3.5 space-y-2 ${
                  tmStatus.connected
                    ? 'border-emerald-200 bg-emerald-50'
                    : 'border-slate-200 bg-slate-50'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <p
                      className={`text-xs font-bold ${
                        tmStatus.connected ? 'text-emerald-900' : 'text-slate-900'
                      }`}
                    >
                      {tmStatus.connected
                        ? `Tampermonkey Terhubung (v${tmStatus.version || '1.1.0'})`
                        : 'Tampermonkey Pengganti Firebase'}
                    </p>
                    <p
                      className={`text-[11px] leading-relaxed ${
                        tmStatus.connected ? 'text-emerald-800' : 'text-slate-600'
                      }`}
                    >
                      {tmStatus.connected
                        ? `Penyimpanan Tampermonkey aktif (${tmStatus.count ?? 0} soal tersimpan). Setiap upload spreadsheet otomatis disinkronkan ke Tampermonkey dan langsung aktif di alfalearning.sat.co.id.`
                        : 'Pasang userscript Tampermonkey agar seluruh Bank Soal tersimpan lokal di ekstensi Tampermonkey (tanpa Firebase) dan langsung bisa dipakai di alfalearning.sat.co.id.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={tmChecking}
                    onClick={() => void handleCheckTampermonkeyClick()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 cursor-pointer shrink-0"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${tmChecking ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>{tmChecking ? 'Mengecek...' : 'Cek Koneksi'}</span>
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <a
                  href="/alfalearning-banksoal.user.js"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#0f4c81] px-3.5 text-xs font-semibold text-white hover:bg-[#0c3c66]"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Pasang di Tampermonkey (.user.js)</span>
                </a>
                <a
                  href="/alfalearning-banksoal.user.js"
                  download="alfalearning-banksoal.user.js"
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Unduh File</span>
                </a>
                <button
                  type="button"
                  onClick={() => void handleCopyTampermonkeyScript()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                >
                  {scriptCopied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{scriptCopied ? 'Kode Disalin' : 'Salin Kode Script'}</span>
                </button>
                <button
                  type="button"
                  disabled={tmSyncing}
                  onClick={() => void handleSyncToTampermonkey()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 text-xs font-semibold text-emerald-900 hover:bg-emerald-100 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${tmSyncing ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>{tmSyncing ? 'Menyinkronkan...' : `Sinkronkan (${qaItems.length} Soal)`}</span>
                </button>
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2 text-xs text-slate-700">
                <p className="font-semibold text-slate-900">Cara Pemasangan Singkat:</p>
                <ol className="list-decimal pl-4 space-y-1.5 leading-relaxed">
                  <li>
                    Pastikan ekstensi <strong>Tampermonkey</strong> sudah aktif di browser Anda.
                  </li>
                  <li>
                    Klik <strong>Pasang di Tampermonkey (.user.js)</strong> lalu tekan <strong>Install</strong> (atau klik <strong>Salin Kode Script</strong> dan tempel di menu <em>Create a new script</em> Tampermonkey).
                  </li>
                  <li>
                    Muat ulang halaman ini — Bank Soal otomatis tersimpan di Tampermonkey (tanpa kuota Firebase) dan tombol <strong>Play / Stop</strong> serta <strong>Copy Soal</strong> juga langsung muncul saat membuka <code>alfalearning.sat.co.id</code> secara langsung.
                  </li>
                </ol>
              </div>

              {/* Admin Passcode Rotation */}
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 space-y-2.5">
                <div className="flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5 text-[#0f4c81]" aria-hidden="true" />
                  <p className="text-xs font-semibold text-slate-900">Keamanan Sandi Admin</p>
                </div>
                {adminAuthSource === 'env' ? (
                  <p className="text-[11px] leading-relaxed text-slate-600">
                    Sandi Admin saat ini dikelola melalui konfigurasi lingkungan server dan tidak dapat diubah dari halaman ini.
                  </p>
                ) : (
                  <form onSubmit={(e) => void handleChangePasscode(e)} className="space-y-2">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <input
                        type="password"
                        required
                        maxLength={128}
                        value={currentPasscodeInput}
                        onChange={(e) => setCurrentPasscodeInput(e.target.value)}
                        placeholder="Sandi saat ini"
                        aria-label="Sandi Admin saat ini"
                        className="h-8.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0f4c81] focus:outline-none"
                      />
                      <input
                        type="password"
                        required
                        minLength={6}
                        maxLength={128}
                        value={newPasscodeInput}
                        onChange={(e) => setNewPasscodeInput(e.target.value)}
                        placeholder="Sandi baru (min. 6)"
                        aria-label="Sandi Admin baru"
                        className="h-8.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0f4c81] focus:outline-none"
                      />
                      <input
                        type="password"
                        required
                        minLength={6}
                        maxLength={128}
                        value={confirmNewPasscodeInput}
                        onChange={(e) => setConfirmNewPasscodeInput(e.target.value)}
                        placeholder="Ulangi sandi baru"
                        aria-label="Konfirmasi sandi Admin baru"
                        className="h-8.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0f4c81] focus:outline-none"
                      />
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={passcodeBusy}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-700 disabled:opacity-50 cursor-pointer"
                      >
                        <span>{passcodeBusy ? 'Memperbarui...' : 'Ubah Sandi Admin'}</span>
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
