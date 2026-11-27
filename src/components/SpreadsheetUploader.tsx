import {
  AlertCircle,
  ArrowLeftRight,
  Check,
  FileSpreadsheet,
  Layers,
  Plus,
  Table2,
  Trash2,
  Upload,
  Zap,
} from 'lucide-react';
import React, {useMemo, useState} from 'react';
import type * as XLSXType from 'xlsx';
import {QA_LIMITS, type MatchMode} from '../qaTypes';
import {saveQaRowsBatch, type BulkSaveResult} from '../qaApi';

interface SpreadsheetUploaderProps {
  uid: string;
  currentUrl: string;
  onSuccess: (result: BulkSaveResult, detailMessage?: string) => Promise<void> | void;
  onError: (msg: string) => void;
}

interface ColumnPair {
  qCol: number;
  aCol: number;
}

interface ParsedRowDraft {
  rowKey: string;
  sheetName: string;
  rowIndex: number;
  pairLabel: string;
  selected: boolean;
  question: string;
  answer: string;
  choices: string[];
}

interface SheetConfig {
  hasHeader: boolean;
  pairs: ColumnPair[];
  choiceCols: number[];
}

interface SheetData {
  name: string;
  grid: string[][];
}

const ALL_SHEETS_KEY = '__ALL_SHEETS__';
const MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_PARSED_ROWS = 500000;
const PREVIEW_PAGE_SIZE = 100;
const ALLOWED_SPREADSHEET_EXT_RE = /\.(xlsx|xls|xlsm|xlsb|ods|csv|tsv)$/i;

const HEADER_CELL_RE =
  /^(?:no\.?|nomor|#|id|kode|soal(?:\s*\d+)?|pertanyaan(?:\s*\d+)?|question(?:\s*\d+)?|tanya(?:\s*\d+)?|uraian|jawaban(?:\s*\d+)?|kunci(?:\s+jawaban)?(?:\s*\d+)?|answer(?:\s*\d+)?|jawab(?:\s*\d+)?|correct|opsi\s*[a-h1-8]?|pilihan\s*[a-h1-8]?|option\s*[a-h1-8]?|choice\s*[a-h1-8]?|[a-h]|kategori|topik|materi|modul|bab|keterangan|catatan|pembahasan|skor|nilai)$/i;

function colIndexToLetter(idx: number): string {
  let n = idx;
  let s = '';
  while (n >= 0) {
    s = String.fromCharCode((n % 26) + 65) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

function formatPairsLabel(pairs: ColumnPair[]): string {
  return pairs
    .map((p) =>
      p.qCol === p.aCol
        ? colIndexToLetter(p.qCol)
        : `${colIndexToLetter(p.qCol)}→${colIndexToLetter(p.aCol)}`
    )
    .join(', ');
}

function formatCellValue(cell: XLSXType.CellObject | undefined | null, XLSX: typeof XLSXType): string {
  if (!cell) return '';
  if (typeof cell.w === 'string' && cell.w.length > 0) {
    return cell.w.replace(/\r\n/g, '\n').trim();
  }
  if (cell.v !== undefined && cell.v !== null) {
    try {
      const formatted = XLSX.utils.format_cell(cell);
      if (formatted) return String(formatted).replace(/\r\n/g, '\n').trim();
    } catch {
      // Fallback to raw value stringification
    }
    return String(cell.v).replace(/\r\n/g, '\n').trim();
  }
  return '';
}

/**
 * Extracts EVERY cell from a worksheet (dense 0.18 array, dense 0.19+ !data, or sparse keys),
 * ignoring truncated `!ref` bounds, preserving formatted text, and propagating vertical merges.
 */
function extractSheetGrid(ws: XLSXType.WorkSheet, XLSX: typeof XLSXType): string[][] {
  const rawGrid: string[][] = [];
  let maxCols = 0;

  const denseRows = Array.isArray(ws)
    ? (ws as unknown as Array<Array<XLSXType.CellObject | undefined> | undefined>)
    : (ws as unknown as {'!data'?: Array<Array<XLSXType.CellObject | undefined> | undefined>})['!data'];
  if (Array.isArray(denseRows)) {
    const rowLimit = Math.min(denseRows.length, MAX_PARSED_ROWS);
    for (let r = 0; r < rowLimit; r++) {
      const rowCells = denseRows[r];
      if (!Array.isArray(rowCells) || rowCells.length === 0) {
        rawGrid.push([]);
        continue;
      }
      if (rowCells.length > maxCols) maxCols = rowCells.length;
      const outRow: string[] = new Array(rowCells.length);
      for (let c = 0; c < rowCells.length; c++) {
        outRow[c] = formatCellValue(rowCells[c], XLSX);
      }
      rawGrid.push(outRow);
    }
  } else {
    let maxR = -1;
    let maxC = -1;
    const cellCoords: Array<{r: number; c: number; val: string}> = [];
    for (const key of Object.keys(ws)) {
      if (key.startsWith('!')) continue;
      const cell = ws[key] as XLSXType.CellObject | undefined;
      if (!cell) continue;
      const val = formatCellValue(cell, XLSX);
      if (!val) continue;
      try {
        const pos = XLSX.utils.decode_cell(key);
        if (pos.r >= MAX_PARSED_ROWS) continue;
        if (pos.r > maxR) maxR = pos.r;
        if (pos.c > maxC) maxC = pos.c;
        cellCoords.push({r: pos.r, c: pos.c, val});
      } catch {
        // Ignore non-cell properties
      }
    }

    if (maxR >= 0 && maxC >= 0) {
      maxCols = maxC + 1;
      for (let r = 0; r <= maxR; r++) {
        rawGrid.push([]);
      }
      for (const item of cellCoords) {
        rawGrid[item.r][item.c] = item.val;
      }
    }
  }

  if (maxCols === 0 || rawGrid.length === 0) return [];

  // Propagate vertical merges (same column spanning multiple rows) before removing blank rows
  const merges = ws['!merges'];
  if (Array.isArray(merges) && merges.length > 0) {
    for (const m of merges) {
      if (!m || !m.s || !m.e) continue;
      if (m.s.c !== m.e.c) continue;
      const col = m.s.c;
      if (col < 0) continue;
      const startRow = Math.max(0, m.s.r);
      const endRow = Math.min(rawGrid.length - 1, m.e.r);
      const sourceVal = rawGrid[startRow]?.[col] || '';
      if (!sourceVal) continue;
      for (let r = startRow + 1; r <= endRow; r++) {
        if (!rawGrid[r]) rawGrid[r] = [];
        if (!rawGrid[r][col]) {
          rawGrid[r][col] = sourceVal;
          if (col + 1 > maxCols) maxCols = col + 1;
        }
      }
    }
  }

  const cleaned: string[][] = [];
  for (let r = 0; r < rawGrid.length; r++) {
    const row = rawGrid[r];
    if (!row || row.length === 0) continue;
    let hasAny = false;
    const cells = new Array<string>(maxCols);
    for (let c = 0; c < maxCols; c++) {
      const val = row[c] || '';
      cells[c] = val;
      if (val.length > 0) hasAny = true;
    }
    if (hasAny) {
      cleaned.push(cells);
    }
  }
  return cleaned;
}

/**
 * Strict header detection so Row 1 with actual Q&A data is never accidentally skipped.
 */
function looksLikeHeaderRow(row: string[]): boolean {
  const nonEmpty = row.map((c) => c.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;
  if (nonEmpty.some((c) => c.endsWith('?') || c.length > 40)) return false;
  let hits = 0;
  for (const cell of nonEmpty) {
    if (HEADER_CELL_RE.test(cell)) hits++;
  }
  if (nonEmpty.length === 1) return hits === 1;
  return hits >= 2 && hits / nonEmpty.length >= 0.5;
}

function isSerialIndexColumn(
  colIdx: number,
  sampleRows: string[][],
  headerText: string,
  hasHeader: boolean,
  totalPopulatedCols: number
): boolean {
  if (totalPopulatedCols < 3) return false;
  if (hasHeader && /^(?:no\.?|nomor|#|urut)$/i.test(headerText.trim())) {
    return true;
  }
  // Without an explicit "No" header, only treat leftmost Col A as a serial index
  // when total columns is odd (e.g. 3 cols: No | Soal | Jawaban) and values are strictly 1, 2, 3...
  if (colIdx !== 0 || totalPopulatedCols % 2 === 0) return false;

  const nums: number[] = [];
  for (const r of sampleRows) {
    const val = (r[colIdx] || '').trim();
    if (!val) continue;
    if (!/^\d{1,5}\.?$/.test(val)) return false;
    nums.push(parseInt(val, 10));
    if (nums.length >= 10) break;
  }
  if (nums.length < 2 || nums[0] !== 1) return false;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] !== nums[i - 1] + 1) return false;
  }
  return true;
}

/**
 * Automatically detects all (Question, Answer) column pairs on a sheet:
 * - Default & multi-pair layout: Col A = Soal, Col B = Jawaban, Col C = Soal, Col D = Jawaban, ...
 * - Numbered layout: Col A = No, Col B = Soal, Col C = Jawaban (and repeated triplets)
 * - Classic multiple-choice layout: Soal + Opsi A..H + Kunci
 * - Explicit multi-pair headers: Soal 1 | Jawaban 1 | Soal 2 | Jawaban 2 | ...
 */
function autoDetectSheetConfig(grid: string[][], hasHeader: boolean): SheetConfig {
  if (grid.length === 0) {
    return {hasHeader, pairs: [{qCol: 0, aCol: 1}], choiceCols: []};
  }

  const colCount = grid[0].length;
  const headers = hasHeader ? grid[0] : [];
  const dataRows = hasHeader ? grid.slice(1) : grid;
  const sampleRows = dataRows.slice(0, 60);

  // Find all columns that actually contain data anywhere in the sheet
  const populatedCols: number[] = [];
  for (let c = 0; c < colCount; c++) {
    let hasData = false;
    for (let r = 0; r < dataRows.length; r++) {
      if ((dataRows[r][c] || '').trim().length > 0) {
        hasData = true;
        break;
      }
    }
    if (hasData) populatedCols.push(c);
  }

  if (populatedCols.length === 0) {
    return {hasHeader, pairs: [{qCol: 0, aCol: colCount > 1 ? 1 : 0}], choiceCols: []};
  }

  if (populatedCols.length === 1) {
    return {hasHeader, pairs: [{qCol: populatedCols[0], aCol: populatedCols[0]}], choiceCols: []};
  }

  // 1. Check explicit headers when hasHeader is true
  if (hasHeader) {
    const qHeaderCols: number[] = [];
    const aHeaderCols: number[] = [];
    const choiceHeaderCols: number[] = [];

    for (const c of populatedCols) {
      const h = (headers[c] || '').trim().toLowerCase();
      if (!h) continue;
      if (
        /\b(soal|pertanyaan|question|tanya|uraian|pernyataan|prompt)\b/i.test(h) &&
        !/\b(jawaban|kunci|answer|jawab)\b/i.test(h)
      ) {
        qHeaderCols.push(c);
      } else if (
        /\b(jawaban|kunci|answer|jawab|correct|benar|solusi|key)\b/i.test(h) &&
        !/^(?:opsi|pilihan|option|choice)\b/i.test(h)
      ) {
        aHeaderCols.push(c);
      } else if (
        /^(?:opsi|pilihan|option|choice)\s*[a-h1-8]?$/i.test(h) ||
        /^[a-h]$/i.test(h)
      ) {
        choiceHeaderCols.push(c);
      }
    }

    // Classic multiple-choice with explicit choice headers (Soal | Opsi A..E | Kunci)
    if (qHeaderCols.length === 1 && aHeaderCols.length === 1 && choiceHeaderCols.length >= 2) {
      return {
        hasHeader,
        pairs: [{qCol: qHeaderCols[0], aCol: aHeaderCols[0]}],
        choiceCols: choiceHeaderCols,
      };
    }

    // Explicit 1 or more (Soal, Jawaban) pairs in headers
    if (qHeaderCols.length >= 1 && aHeaderCols.length >= 1) {
      const pairs: ColumnPair[] = [];
      const usedA = new Set<number>();
      if (qHeaderCols.length === aHeaderCols.length) {
        for (let i = 0; i < qHeaderCols.length; i++) {
          pairs.push({qCol: qHeaderCols[i], aCol: aHeaderCols[i]});
          usedA.add(aHeaderCols[i]);
        }
      } else {
        for (const qCol of qHeaderCols) {
          const rightA = aHeaderCols.find((a) => a > qCol && !usedA.has(a));
          const anyA = rightA ?? aHeaderCols.find((a) => !usedA.has(a));
          if (anyA !== undefined) {
            pairs.push({qCol, aCol: anyA});
            usedA.add(anyA);
          }
        }
      }

      // Also capture any trailing unnamed populated column pairs to the right (e.g., C→D, E→F)
      const mappedCols = new Set<number>([
        ...pairs.flatMap((p) => [p.qCol, p.aCol]),
        ...choiceHeaderCols,
      ]);
      const trailingUnlabeled = populatedCols.filter(
        (c) =>
          !mappedCols.has(c) &&
          !(headers[c] || '').trim() &&
          !isSerialIndexColumn(c, sampleRows, '', false, populatedCols.length)
      );
      for (let i = 0; i + 1 < trailingUnlabeled.length; i += 2) {
        pairs.push({qCol: trailingUnlabeled[i], aCol: trailingUnlabeled[i + 1]});
      }

      if (pairs.length > 0) {
        return {
          hasHeader,
          pairs,
          choiceCols: pairs.length === 1 ? choiceHeaderCols : [],
        };
      }
    }
  }

  // 2. Filter out serial index columns (e.g. "1, 2, 3" in Col A) when 3+ populated columns exist
  const pairableCols = populatedCols.filter(
    (c) => !isSerialIndexColumn(c, sampleRows, headers[c] || '', hasHeader, populatedCols.length)
  );
  const effectiveCols = pairableCols.length >= 2 ? pairableCols : populatedCols;

  // 3. Detect headerless classic multiple-choice (4+ cols with exactly 1 single-letter A-H key col)
  if (effectiveCols.length >= 4) {
    const colStats = effectiveCols.map((c) => {
      let sum = 0;
      let count = 0;
      let letterHits = 0;
      for (const r of sampleRows) {
        const val = (r[c] || '').trim();
        if (val) {
          sum += val.length;
          count++;
          if (/^[A-Ha-h][\.\)]?$/.test(val)) letterHits++;
        }
      }
      return {
        col: c,
        avg: count > 0 ? sum / count : 0,
        count,
        isLetterKey: count >= 2 && letterHits / count >= 0.75,
      };
    });
    const letterKeyCols = colStats.filter((s) => s.isLetterKey);
    if (letterKeyCols.length === 1) {
      const aCol = letterKeyCols[0].col;
      const nonKey = colStats.filter((s) => s.col !== aCol);
      const qCol = [...nonKey].sort((a, b) => b.avg - a.avg)[0].col;
      const choiceCols = nonKey.filter((s) => s.col !== qCol).map((s) => s.col);
      return {
        hasHeader,
        pairs: [{qCol, aCol}],
        choiceCols,
      };
    }
  }

  // 4. Default sequential column pairing: A→B, C→D, E→F, G→H, ...
  const pairs: ColumnPair[] = [];
  for (let i = 0; i + 1 < effectiveCols.length; i += 2) {
    pairs.push({qCol: effectiveCols[i], aCol: effectiveCols[i + 1]});
  }
  if (pairs.length === 0) {
    pairs.push({qCol: effectiveCols[0], aCol: effectiveCols[0]});
  }

  return {hasHeader, pairs, choiceCols: []};
}

function splitInlineQaCell(text: string): {question: string; answer: string} | null {
  const clean = text.trim();
  if (!clean) return null;
  const sepMatch = clean.match(/^(.+?)\s*(?:\||::|\t|=>)\s*(.+)$/);
  if (sepMatch) {
    const q = sepMatch[1].trim();
    const a = sepMatch[2].trim();
    if (q && a) return {question: q, answer: a};
  }
  return null;
}

function resolveLetterAnswer(
  rawAnswer: string,
  choices: string[],
  choiceCols: number[],
  row: string[],
  headers: string[],
  hasHeader: boolean
): string {
  const trimmed = rawAnswer.trim();
  const singleLetter = trimmed.match(/^([A-Ha-h])[\.\)]?$/);
  if (!singleLetter || choiceCols.length === 0) return trimmed;

  const letter = singleLetter[1].toUpperCase();
  const letterIdx = letter.charCodeAt(0) - 65;

  if (hasHeader) {
    for (let i = 0; i < choiceCols.length; i++) {
      const colIdx = choiceCols[i];
      const h = (headers[colIdx] || '').trim();
      if (new RegExp(`^(?:opsi|pilihan|option|choice)?\\s*${letter}$`, 'i').test(h)) {
        const val = (row[colIdx] || '').trim();
        if (val) return val;
      }
    }
  }

  if (letterIdx >= 0 && letterIdx < choices.length && choices[letterIdx]) {
    return choices[letterIdx];
  }
  return trimmed;
}

function buildRowsForSheet(
  sheet: SheetData,
  config: SheetConfig,
  resolveChoiceLetters: boolean,
  rowOverrides: Record<string, Partial<ParsedRowDraft>>
): ParsedRowDraft[] {
  const {grid, name: sheetName} = sheet;
  if (grid.length === 0 || config.pairs.length === 0) return [];

  const headers = config.hasHeader ? grid[0] : [];
  const dataStartIdx = config.hasHeader ? 1 : 0;
  const rows: ParsedRowDraft[] = [];

  for (let r = dataStartIdx; r < grid.length; r++) {
    const row = grid[r];
    const baseChoices = config.choiceCols
      .map((c) => (row[c] || '').trim())
      .filter(Boolean)
      .slice(0, QA_LIMITS.CHOICES_MAX_ITEMS);

    for (let pIdx = 0; pIdx < config.pairs.length; pIdx++) {
      const pair = config.pairs[pIdx];
      const isSingleColPair = pair.qCol === pair.aCol;
      const rowKey = `${sheetName}::${r}::${pIdx}`;
      const pairLabel = isSingleColPair
        ? colIndexToLetter(pair.qCol)
        : `${colIndexToLetter(pair.qCol)}→${colIndexToLetter(pair.aCol)}`;

      let rawQ = (row[pair.qCol] || '').trim();
      let rawA = isSingleColPair ? '' : (row[pair.aCol] || '').trim();

      // Skip blank secondary pairs (e.g. row has A→B filled but C→D empty)
      if (!rawQ && !rawA && pIdx > 0 && !rowOverrides[rowKey]) {
        continue;
      }

      // Inline split fallback when answer cell is blank or single-column pair
      if (rawQ && !rawA) {
        const inline = splitInlineQaCell(rawQ);
        if (inline) {
          rawQ = inline.question;
          rawA = inline.answer;
        }
      }

      // Single-pair fallback if both mapped cells are empty but other columns have text
      if (!rawQ && !rawA && config.pairs.length === 1) {
        const nonEmptyCells = row
          .map((val, idx) => ({val: val.trim(), idx}))
          .filter((cell) => cell.val.length > 0 && !(cell.idx === 0 && /^\d{1,5}\.?$/.test(cell.val)));
        if (nonEmptyCells.length >= 2) {
          rawQ = nonEmptyCells[0].val;
          rawA = nonEmptyCells[1].val;
        } else if (nonEmptyCells.length === 1) {
          const inline = splitInlineQaCell(nonEmptyCells[0].val);
          if (inline) {
            rawQ = inline.question;
            rawA = inline.answer;
          } else {
            rawQ = nonEmptyCells[0].val;
          }
        }
      }

      if (!rawQ && !rawA && !rowOverrides[rowKey]) {
        continue;
      }

      const resolvedA =
        resolveChoiceLetters && config.choiceCols.length > 0
          ? resolveLetterAnswer(rawA, baseChoices, config.choiceCols, row, headers, config.hasHeader)
          : rawA;

      const override = rowOverrides[rowKey] || {};
      const finalQ = (override.question ?? rawQ).slice(0, QA_LIMITS.QUESTION_MAX);
      const finalA = (override.answer ?? resolvedA).slice(0, QA_LIMITS.ANSWER_MAX);
      const isValid = finalQ.length >= 1 && finalA.length >= 1;

      rows.push({
        rowKey,
        sheetName,
        rowIndex: r,
        pairLabel,
        selected: override.selected ?? isValid,
        question: finalQ,
        answer: finalA,
        choices: override.choices ?? (config.pairs.length === 1 ? baseChoices : []),
      });
    }
  }

  return rows;
}

export function SpreadsheetUploader({
  uid,
  currentUrl,
  onSuccess,
  onError,
}: SpreadsheetUploaderProps) {
  const [fileName, setFileName] = useState<string>('');
  const [fileSizeLabel, setFileSizeLabel] = useState<string>('');
  const [sheetsData, setSheetsData] = useState<SheetData[]>([]);
  const [sheetConfigs, setSheetConfigs] = useState<Record<string, SheetConfig>>({});
  const [selectedSheet, setSelectedSheet] = useState<string>('');
  const [autoSaveOnUpload, setAutoSaveOnUpload] = useState<boolean>(true);
  const [resolveChoiceLetters, setResolveChoiceLetters] = useState<boolean>(true);
  const [matchMode, setMatchMode] = useState<MatchMode>('smart');
  const [pasteMode, setPasteMode] = useState<boolean>(false);
  const [pasteRaw, setPasteRaw] = useState<string>('');
  const [rowOverrides, setRowOverrides] = useState<Record<string, Partial<ParsedRowDraft>>>({});
  const [onlyValidFilter, setOnlyValidFilter] = useState<boolean>(false);
  const [previewLimit, setPreviewLimit] = useState<number>(PREVIEW_PAGE_SIZE);
  const [parsingStatus, setParsingStatus] = useState<string | null>(null);
  const [autoSaveNotice, setAutoSaveNotice] = useState<string | null>(null);
  const [uploading, setUploading] = useState<boolean>(false);
  const [uploadProgress, setUploadProgress] = useState<{done: number; total: number} | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const saveRowsNow = async (
    rowsToSave: ParsedRowDraft[],
    summaryDetail?: string
  ): Promise<boolean> => {
    if (rowsToSave.length === 0) return false;
    setAutoSaveNotice(null);
    setUploading(true);
    setUploadProgress({done: 0, total: rowsToSave.length});
    try {
      const result = await saveQaRowsBatch({
        rows: rowsToSave.map((item) => ({
          question: item.question,
          answer: item.answer,
          choices: item.choices,
          matchMode,
        })),
        matchMode,
        sourceUrl: currentUrl,
        uid,
        title: fileName || 'Upload Spreadsheet',
        onProgress: (done, total) => setUploadProgress({done, total}),
      });
      await onSuccess(result, summaryDetail);
      setSheetsData([]);
      setSheetConfigs({});
      setSelectedSheet('');
      setFileName('');
      setFileSizeLabel('');
      setRowOverrides({});
      setPasteRaw('');
      setPasteMode(false);
      setPreviewLimit(PREVIEW_PAGE_SIZE);
      return true;
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Gagal menyimpan data spreadsheet.');
      return false;
    } finally {
      setUploading(false);
      setUploadProgress(null);
    }
  };

  const loadWorkbookIntoState = async (
    wb: XLSXType.WorkBook,
    XLSX: typeof XLSXType,
    nextFileName: string,
    nextSizeLabel: string
  ) => {
    const names = wb.SheetNames || [];
    if (names.length === 0) {
      onError('Spreadsheet tidak memiliki sheet.');
      return;
    }

    const extractedSheets: SheetData[] = [];
    const nextConfigs: Record<string, SheetConfig> = {};

    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (names.length > 1) {
        setParsingStatus(`Membaca sheet ${i + 1}/${names.length}: ${name}...`);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const ws = wb.Sheets[name];
      if (!ws) continue;
      const grid = extractSheetGrid(ws, XLSX);
      if (grid.length === 0) continue;
      const detectedHeader = grid.length > 1 && looksLikeHeaderRow(grid[0]);
      nextConfigs[name] = autoDetectSheetConfig(grid, detectedHeader);
      extractedSheets.push({name, grid});
    }

    if (extractedSheets.length === 0) {
      onError('Tidak ada data yang terbaca di semua sheet spreadsheet.');
      return;
    }

    // Collect all extracted rows across every sheet and every detected column pair (A→B, C→D, ...)
    const allValidRows: ParsedRowDraft[] = [];
    const pairSummarySet = new Set<string>();
    for (const sheet of extractedSheets) {
      const cfg = nextConfigs[sheet.name];
      pairSummarySet.add(formatPairsLabel(cfg.pairs));
      const sheetRows = buildRowsForSheet(sheet, cfg, resolveChoiceLetters, {});
      for (const row of sheetRows) {
        if (row.question.trim() && row.answer.trim()) {
          allValidRows.push(row);
        }
      }
    }

    setFileName(nextFileName);
    setFileSizeLabel(nextSizeLabel);
    setSheetsData(extractedSheets);
    setSheetConfigs(nextConfigs);
    setRowOverrides({});
    setPreviewLimit(PREVIEW_PAGE_SIZE);
    setPasteMode(false);
    setSelectedSheet(extractedSheets.length > 1 ? ALL_SHEETS_KEY : extractedSheets[0].name);

    // Immediately auto-save everything read from the spreadsheet when Auto-Save is enabled
    if (autoSaveOnUpload && allValidRows.length > 0) {
      setAutoSaveNotice(null);
      setParsingStatus(null);
      const pairSummary = Array.from(pairSummarySet).slice(0, 3).join(' / ');
      const detail = `Otomatis membaca ${extractedSheets.length} sheet (${pairSummary}) & menyimpan ${allValidRows.length} soal ke Bank Soal`;
      await saveRowsNow(allValidRows, detail);
    } else if (autoSaveOnUpload && allValidRows.length === 0) {
      setAutoSaveNotice(
        'Tidak ada pasangan soal & jawaban yang terdeteksi otomatis. Sesuaikan pasangan kolom di bawah lalu klik Simpan.'
      );
    } else {
      setAutoSaveNotice(null);
    }
  };

  const processSpreadsheetFile = async (file: File) => {
    setAutoSaveNotice(null);
    if (!ALLOWED_SPREADSHEET_EXT_RE.test(file.name)) {
      onError('Format file tidak didukung. Gunakan file .xlsx, .xls, .csv, .tsv, atau .ods.');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      onError('Ukuran spreadsheet maksimal 100 MB.');
      return;
    }

    setParsingStatus('Membaca data langsung dari spreadsheet...');
    await new Promise((resolve) => setTimeout(resolve, 30));
    try {
      const XLSX = await import('xlsx');
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const wb = XLSX.read(bytes, {
        type: 'array',
        dense: true,
        cellDates: true,
        cellNF: true,
        cellText: true,
      });
      const mb = (file.size / (1024 * 1024)).toFixed(1);
      await loadWorkbookIntoState(wb, XLSX, file.name, `${mb} MB`);
    } catch {
      onError('Gagal membaca file spreadsheet. Pastikan format .xlsx, .xls, .csv, atau .ods valid.');
    } finally {
      setParsingStatus(null);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await processSpreadsheetFile(file);
  };

  const handleDropFile = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (parsingStatus !== null || uploading) return;
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    await processSpreadsheetFile(file);
  };

  const handleParsePastedTable = async () => {
    const raw = pasteRaw.trim();
    if (!raw) return;
    setParsingStatus('Membaca tabel tempel...');
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.read(raw, {
        type: 'string',
        dense: true,
        FS: raw.includes('\t') ? '\t' : undefined,
      });
      await loadWorkbookIntoState(wb, XLSX, 'Data Tempel Spreadsheet', '');
    } catch {
      onError('Gagal memproses tabel tempel.');
    } finally {
      setParsingStatus(null);
    }
  };

  const isAllSheetsMode = selectedSheet === ALL_SHEETS_KEY && sheetsData.length > 1;
  const activeSingleSheet = useMemo(
    () =>
      isAllSheetsMode
        ? null
        : sheetsData.find((s) => s.name === selectedSheet) || sheetsData[0] || null,
    [isAllSheetsMode, selectedSheet, sheetsData]
  );

  const activeConfig: SheetConfig | null = activeSingleSheet
    ? sheetConfigs[activeSingleSheet.name] || {
        hasHeader: false,
        pairs: [{qCol: 0, aCol: 1}],
        choiceCols: [],
      }
    : null;

  const updateActiveSheetConfig = (patch: Partial<SheetConfig>) => {
    if (!activeSingleSheet || !activeConfig) return;
    const name = activeSingleSheet.name;
    setSheetConfigs((prev) => ({
      ...prev,
      [name]: {...(prev[name] || activeConfig), ...patch},
    }));
    setRowOverrides((prev) => {
      const prefix = `${name}::`;
      const next: Record<string, Partial<ParsedRowDraft>> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (!k.startsWith(prefix)) next[k] = v;
      }
      return next;
    });
  };

  const updatePairAt = (pairIdx: number, patch: Partial<ColumnPair>) => {
    if (!activeConfig) return;
    const nextPairs = activeConfig.pairs.map((p, idx) =>
      idx === pairIdx ? {...p, ...patch} : p
    );
    updateActiveSheetConfig({pairs: nextPairs});
  };

  const swapPairAt = (pairIdx: number) => {
    if (!activeConfig) return;
    const target = activeConfig.pairs[pairIdx];
    if (!target) return;
    updatePairAt(pairIdx, {qCol: target.aCol, aCol: target.qCol});
  };

  const addColumnPair = () => {
    if (!activeConfig || !activeSingleSheet) return;
    const colCount = activeSingleSheet.grid[0]?.length || 2;
    const usedCols = new Set(activeConfig.pairs.flatMap((p) => [p.qCol, p.aCol]));
    const unused: number[] = [];
    for (let c = 0; c < colCount; c++) {
      if (!usedCols.has(c)) unused.push(c);
    }
    const qCol = unused[0] ?? 0;
    const aCol = unused[1] ?? Math.min(colCount - 1, qCol + 1);
    updateActiveSheetConfig({
      pairs: [...activeConfig.pairs, {qCol, aCol}],
      choiceCols: [],
    });
  };

  const removeColumnPair = (pairIdx: number) => {
    if (!activeConfig || activeConfig.pairs.length <= 1) return;
    updateActiveSheetConfig({
      pairs: activeConfig.pairs.filter((_, idx) => idx !== pairIdx),
    });
  };

  const toggleChoiceCol = (colIdx: number) => {
    if (!activeConfig) return;
    const usedPairCols = new Set(activeConfig.pairs.flatMap((p) => [p.qCol, p.aCol]));
    if (usedPairCols.has(colIdx)) return;
    const prevCols = activeConfig.choiceCols;
    const nextCols = prevCols.includes(colIdx)
      ? prevCols.filter((c) => c !== colIdx)
      : [...prevCols, colIdx].sort((a, b) => a - b);
    updateActiveSheetConfig({choiceCols: nextCols});
  };

  const sheetSummaries = useMemo(() => {
    return sheetsData.map((sheet) => {
      const cfg = sheetConfigs[sheet.name] || {
        hasHeader: false,
        pairs: [{qCol: 0, aCol: 1}],
        choiceCols: [],
      };
      const rows = buildRowsForSheet(sheet, cfg, resolveChoiceLetters, rowOverrides);
      const validCount = rows.filter((r) => r.question.trim() && r.answer.trim()).length;
      return {
        name: sheet.name,
        totalGridRows: sheet.grid.length,
        validCount,
        pairsLabel: formatPairsLabel(cfg.pairs),
        hasChoiceCols: cfg.choiceCols.length > 0,
      };
    });
  }, [resolveChoiceLetters, rowOverrides, sheetConfigs, sheetsData]);

  const totalRawRowsAllSheets = useMemo(
    () => sheetsData.reduce((acc, s) => acc + s.grid.length, 0),
    [sheetsData]
  );

  const anySheetHasChoices = useMemo(
    () => sheetSummaries.some((s) => s.hasChoiceCols),
    [sheetSummaries]
  );

  const columnOptions = useMemo(() => {
    if (!activeSingleSheet || !activeConfig) return [];
    const grid = activeSingleSheet.grid;
    const colCount = grid[0]?.length || 0;
    const headers = activeConfig.hasHeader && grid.length > 0 ? grid[0] : [];
    const dataStartIdx = activeConfig.hasHeader ? 1 : 0;
    return Array.from({length: colCount}, (_, idx) => {
      const letter = colIndexToLetter(idx);
      const headerLabel = activeConfig.hasHeader ? headers[idx] : '';
      const firstDataSample = grid[dataStartIdx]?.[idx] || '';
      const preview = (headerLabel || firstDataSample || `Kolom ${letter}`).slice(0, 36);
      return {
        idx,
        letter,
        label: `Kolom ${letter}: ${preview}`,
      };
    });
  }, [activeConfig, activeSingleSheet]);

  const parsedRows: ParsedRowDraft[] = useMemo(() => {
    if (sheetsData.length === 0) return [];
    if (isAllSheetsMode) {
      const combined: ParsedRowDraft[] = [];
      for (const sheet of sheetsData) {
        const cfg = sheetConfigs[sheet.name] || {
          hasHeader: false,
          pairs: [{qCol: 0, aCol: 1}],
          choiceCols: [],
        };
        const rows = buildRowsForSheet(sheet, cfg, resolveChoiceLetters, rowOverrides);
        for (const row of rows) {
          combined.push(row);
        }
      }
      return combined;
    }
    if (!activeSingleSheet || !activeConfig) return [];
    return buildRowsForSheet(activeSingleSheet, activeConfig, resolveChoiceLetters, rowOverrides);
  }, [
    activeConfig,
    activeSingleSheet,
    isAllSheetsMode,
    resolveChoiceLetters,
    rowOverrides,
    sheetConfigs,
    sheetsData,
  ]);

  const selectedValidRows = useMemo(
    () => parsedRows.filter((r) => r.selected && r.question.trim() && r.answer.trim()),
    [parsedRows]
  );

  const displayedRows = useMemo(
    () => (onlyValidFilter ? parsedRows.filter((r) => r.question.trim() && r.answer.trim()) : parsedRows),
    [onlyValidFilter, parsedRows]
  );

  const updateRowOverride = (rowKey: string, patch: Partial<ParsedRowDraft>) => {
    setRowOverrides((prev) => ({
      ...prev,
      [rowKey]: {...prev[rowKey], ...patch},
    }));
  };

  const handleSelectAllValid = (select: boolean) => {
    const next: Record<string, Partial<ParsedRowDraft>> = {...rowOverrides};
    for (const r of parsedRows) {
      const valid = Boolean(r.question.trim() && r.answer.trim());
      next[r.rowKey] = {...next[r.rowKey], selected: select ? valid : false};
    }
    setRowOverrides(next);
  };

  const handleUploadSelected = async () => {
    await saveRowsNow(selectedValidRows);
  };

  const parsingFile = parsingStatus !== null;
  const colCount = activeSingleSheet?.grid[0]?.length || 0;
  const usedPairColSet = new Set(activeConfig ? activeConfig.pairs.flatMap((p) => [p.qCol, p.aCol]) : []);
  const hasSameColPair =
    !isAllSheetsMode &&
    activeConfig !== null &&
    colCount > 1 &&
    activeConfig.pairs.some((p) => p.qCol === p.aCol);

  return (
    <div className="space-y-3">
      {/* File Upload, Auto-Save Toggle & Drag-and-Drop Bar */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => void handleDropFile(e)}
        className={`rounded-xl border p-3 space-y-2.5 transition-colors ${
          isDragging
            ? 'border-[#0f4c81] bg-[#0f4c81]/5'
            : 'border-slate-200 bg-slate-50'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5 min-w-0">
            <p className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900">
              <FileSpreadsheet className="h-4 w-4 text-emerald-700 shrink-0" aria-hidden="true" />
              <span>Upload Spreadsheet (.xlsx, .xls, .csv, .ods · maks 100 MB)</span>
            </p>
            <p className="text-[11px] text-slate-500">
              {uploading && uploadProgress
                ? `Otomatis menyimpan ${uploadProgress.done}/${uploadProgress.total} soal ke Bank Soal...`
                : parsingStatus
                ? parsingStatus
                : fileName
                ? `File aktif: ${fileName}${fileSizeLabel ? ` (${fileSizeLabel})` : ''} · ${sheetsData.length} sheet · ${totalRawRowsAllSheets} baris terbaca`
                : 'Otomatis membaca semua sheet & pasangan kolom (A=Soal, B=Jawaban, C=Soal, D=Jawaban, dst.) lalu langsung tersimpan'}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setPasteMode((prev) => !prev)}
              disabled={parsingFile || uploading}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
            >
              <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{pasteMode ? 'Tutup Tempel' : 'Tempel Tabel'}</span>
            </button>
            <label className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#0f4c81] px-3 text-xs font-semibold text-white hover:bg-[#0c3c66] cursor-pointer">
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {uploading
                  ? 'Menyimpan...'
                  : parsingFile
                  ? 'Membaca...'
                  : 'Pilih Spreadsheet'}
              </span>
              <input
                type="file"
                accept=".xlsx,.xls,.ods,.csv,.tsv"
                disabled={parsingFile || uploading}
                onChange={(e) => void handleFileUpload(e)}
                className="sr-only"
              />
            </label>
          </div>
        </div>

        {/* Auto-save toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 pt-2">
          <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={autoSaveOnUpload}
              disabled={parsingFile || uploading}
              onChange={(e) => setAutoSaveOnUpload(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-300 text-[#0f4c81]"
            />
            <Zap className="h-3 w-3 text-amber-600 shrink-0" aria-hidden="true" />
            <span>
              Langsung baca &amp; simpan otomatis saat pilih file (A=Soal, B=Jawaban, C=Soal, D=Jawaban, dst.)
            </span>
          </label>
          {uploading && uploadProgress && (
            <span className="text-[11px] font-semibold text-[#0f4c81] tabular-nums">
              {Math.min(100, Math.round((uploadProgress.done / Math.max(1, uploadProgress.total)) * 100))}%
            </span>
          )}
        </div>

        {pasteMode && (
          <div className="space-y-2 border-t border-slate-200 pt-2.5">
            <textarea
              rows={4}
              value={pasteRaw}
              onChange={(e) => setPasteRaw(e.target.value)}
              placeholder="Salin sel dari Excel / Google Sheets (Kolom A=Soal, B=Jawaban, C=Soal, D=Jawaban, dst.) lalu tempel di sini (Ctrl+V)..."
              className="w-full rounded-lg border border-slate-200 bg-white p-2.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0f4c81] focus:outline-none"
            />
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void handleParsePastedTable()}
                disabled={!pasteRaw.trim() || parsingFile || uploading}
                className="inline-flex h-8 items-center gap-1 rounded-lg bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-700 disabled:opacity-50 cursor-pointer"
              >
                <span>{autoSaveOnUpload ? 'Baca & Simpan Otomatis' : 'Pilah Tabel Ini'}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {autoSaveNotice && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <AlertCircle className="h-4 w-4 shrink-0 text-amber-700 mt-0.5" aria-hidden="true" />
          <span>{autoSaveNotice}</span>
        </div>
      )}

      {/* Manual Review / Multi-Sheet & Multi-Pair Mapping Panel (shown when auto-save is off or reviewing) */}
      {sheetsData.length > 0 && !uploading && (
        <>
          <div className="rounded-xl border border-slate-200 bg-white p-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-900">
                <Layers className="h-3.5 w-3.5 text-[#0f4c81]" aria-hidden="true" />
                <span>
                  {isAllSheetsMode
                    ? `Semua Sheet Digabung (${sheetsData.length} sheet)`
                    : 'Pasangan Kolom Soal & Jawaban'}
                </span>
              </span>
              <div className="flex flex-wrap items-center gap-3">
                {sheetsData.length > 1 && (
                  <label className="flex items-center gap-1.5 text-xs text-slate-700">
                    <span>Sheet:</span>
                    <select
                      value={selectedSheet}
                      onChange={(e) => {
                        setSelectedSheet(e.target.value);
                        setPreviewLimit(PREVIEW_PAGE_SIZE);
                      }}
                      className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs font-medium text-slate-800 focus:border-[#0f4c81] focus:outline-none"
                    >
                      <option value={ALL_SHEETS_KEY}>
                        Semua Sheet ({sheetsData.length} sheet ·{' '}
                        {sheetSummaries.reduce((acc, s) => acc + s.validCount, 0)} soal)
                      </option>
                      {sheetSummaries.map((s) => (
                        <option key={s.name} value={s.name}>
                          {s.name} ({s.pairsLabel} · {s.validCount} soal)
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {!isAllSheetsMode && activeConfig && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={activeConfig.hasHeader}
                      onChange={(e) => updateActiveSheetConfig({hasHeader: e.target.checked})}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-[#0f4c81]"
                    />
                    <span>Baris 1 = Header</span>
                  </label>
                )}
              </div>
            </div>

            {isAllSheetsMode ? (
              <div className="space-y-2">
                <p className="text-[11px] leading-relaxed text-slate-600">
                  Seluruh {sheetsData.length} sheet dan seluruh pasangan kolom (A→B, C→D, dst.) telah dideteksi otomatis. Klik salah satu sheet jika ingin mengubah pemetaan kolom:
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {sheetSummaries.map((s) => (
                    <button
                      key={`sum-${s.name}`}
                      type="button"
                      onClick={() => {
                        setSelectedSheet(s.name);
                        setPreviewLimit(PREVIEW_PAGE_SIZE);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] text-slate-700 hover:border-[#0f4c81] hover:bg-[#0f4c81]/5 cursor-pointer"
                    >
                      <span className="font-semibold text-slate-900">{s.name}</span>
                      <span className="font-mono text-[10px] text-[#0f4c81]">{s.pairsLabel}</span>
                      <span className="tabular-nums text-emerald-700 font-medium">
                        {s.validCount} soal
                      </span>
                    </button>
                  ))}
                </div>
                {anySheetHasChoices && (
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={resolveChoiceLetters}
                      onChange={(e) => setResolveChoiceLetters(e.target.checked)}
                      className="h-3 w-3 rounded border-slate-300 text-[#0f4c81]"
                    />
                    <span>Konversi huruf kunci (A/B/C/D) ke teks opsi pilihan ganda</span>
                  </label>
                )}
              </div>
            ) : (
              activeConfig && (
                <div className="space-y-2.5">
                  {activeConfig.pairs.map((pair, pairIdx) => (
                    <div
                      key={`pair-${pairIdx}`}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto_1fr_auto] sm:items-end"
                    >
                      <div className="space-y-1">
                        <label
                          htmlFor={`ss-q-col-${pairIdx}`}
                          className="block text-[11px] font-semibold text-[#0f4c81]"
                        >
                          {activeConfig.pairs.length > 1
                            ? `Kolom SOAL #${pairIdx + 1}`
                            : 'Kolom SOAL'}
                        </label>
                        <select
                          id={`ss-q-col-${pairIdx}`}
                          value={pair.qCol}
                          onChange={(e) => updatePairAt(pairIdx, {qCol: Number(e.target.value)})}
                          className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs text-slate-900 focus:border-[#0f4c81] focus:bg-white focus:outline-none"
                        >
                          {columnOptions.map((opt) => (
                            <option key={`q-${pairIdx}-${opt.idx}`} value={opt.idx}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <button
                        type="button"
                        onClick={() => swapPairAt(pairIdx)}
                        title="Tukar kolom Soal dan Jawaban"
                        aria-label="Tukar kolom Soal dan Jawaban"
                        className="inline-flex h-9 items-center justify-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                      >
                        <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
                        <span className="sm:hidden">Tukar Kolom</span>
                      </button>

                      <div className="space-y-1">
                        <label
                          htmlFor={`ss-a-col-${pairIdx}`}
                          className="block text-[11px] font-semibold text-emerald-700"
                        >
                          {activeConfig.pairs.length > 1
                            ? `Kolom JAWABAN #${pairIdx + 1}`
                            : 'Kolom JAWABAN'}
                        </label>
                        <select
                          id={`ss-a-col-${pairIdx}`}
                          value={pair.aCol}
                          onChange={(e) => updatePairAt(pairIdx, {aCol: Number(e.target.value)})}
                          className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs text-slate-900 focus:border-emerald-700 focus:bg-white focus:outline-none"
                        >
                          {columnOptions.map((opt) => (
                            <option key={`a-${pairIdx}-${opt.idx}`} value={opt.idx}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      {activeConfig.pairs.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeColumnPair(pairIdx)}
                          title="Hapus pasangan kolom ini"
                          aria-label="Hapus pasangan kolom ini"
                          className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-rose-200 bg-white text-rose-600 hover:bg-rose-50 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  ))}

                  {colCount >= 4 && activeConfig.pairs.length * 2 < colCount && (
                    <button
                      type="button"
                      onClick={addColumnPair}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-[#0f4c81] hover:bg-slate-100 cursor-pointer"
                    >
                      <Plus className="h-3 w-3" aria-hidden="true" />
                      <span>Tambah Pasangan Kolom Soal &amp; Jawaban</span>
                    </button>
                  )}

                  {hasSameColPair && (
                    <div className="flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>Ada pasangan dengan kolom Soal dan Jawaban yang sama. Pilih kolom berbeda atau gunakan format &quot;Soal | Jawaban&quot;.</span>
                    </div>
                  )}

                  {/* Optional Multiple Choice Columns (only when single pair) */}
                  {activeConfig.pairs.length === 1 && colCount > 2 && (
                    <div className="space-y-1.5 border-t border-slate-100 pt-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-slate-600">
                          Kolom Pilihan Ganda / Opsi A–H (opsional):
                        </span>
                        {activeConfig.choiceCols.length > 0 && (
                          <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={resolveChoiceLetters}
                              onChange={(e) => setResolveChoiceLetters(e.target.checked)}
                              className="h-3 w-3 rounded border-slate-300 text-[#0f4c81]"
                            />
                            <span>Konversi huruf kunci (A/B/C/D) ke teks opsi</span>
                          </label>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {columnOptions
                          .filter((opt) => !usedPairColSet.has(opt.idx))
                          .map((opt) => {
                            const active = activeConfig.choiceCols.includes(opt.idx);
                            return (
                              <button
                                key={`opt-${opt.idx}`}
                                type="button"
                                onClick={() => toggleChoiceCol(opt.idx)}
                                className={`rounded-md border px-2 py-1 text-[11px] transition-colors cursor-pointer ${
                                  active
                                    ? 'border-[#0f4c81] bg-[#0f4c81]/10 font-semibold text-[#0f4c81]'
                                    : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100'
                                }`}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                      </div>
                    </div>
                  )}
                </div>
              )
            )}
          </div>

          {/* Row-by-Row Preview & Sorting */}
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold text-slate-800 tabular-nums">
                  Pratinjau &amp; Pilah Baris ({selectedValidRows.length}/{parsedRows.length} siap disimpan)
                </span>
                <label className="inline-flex items-center gap-1 text-[11px] text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={onlyValidFilter}
                    onChange={(e) => setOnlyValidFilter(e.target.checked)}
                    className="h-3 w-3 rounded border-slate-300"
                  />
                  <span>Hanya baris lengkap</span>
                </label>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleSelectAllValid(true)}
                  className="text-[11px] font-semibold text-[#0f4c81] hover:underline cursor-pointer"
                >
                  Pilih Semua Valid
                </button>
                <span className="text-slate-300">|</span>
                <button
                  type="button"
                  onClick={() => handleSelectAllValid(false)}
                  className="text-[11px] font-medium text-slate-600 hover:underline cursor-pointer"
                >
                  Kosongkan
                </button>
              </div>
            </div>

            <div className="max-h-56 overflow-y-auto divide-y divide-slate-100">
              {displayedRows.length === 0 ? (
                <p className="p-4 text-center text-xs text-slate-500">
                  Tidak ada baris data ditemukan.
                </p>
              ) : (
                <>
                  {displayedRows.slice(0, previewLimit).map((row) => {
                    const isRowValid = Boolean(row.question.trim() && row.answer.trim());
                    return (
                      <div
                        key={row.rowKey}
                        className={`flex items-start gap-2.5 p-2.5 text-xs ${
                          !isRowValid ? 'bg-amber-50/50' : row.selected ? 'bg-white' : 'bg-slate-50 opacity-65'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={row.selected}
                          disabled={!isRowValid}
                          onChange={(e) =>
                            updateRowOverride(row.rowKey, {selected: e.target.checked})
                          }
                          aria-label={`Pilih baris ${row.rowIndex + 1}`}
                          className="mt-1 h-3.5 w-3.5 shrink-0 rounded border-slate-300 text-[#0f4c81]"
                        />
                        <div className="min-w-0 flex-1 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          <div>
                            <span className="block text-[10px] font-semibold uppercase tracking-wide text-[#0f4c81] truncate">
                              {isAllSheetsMode
                                ? `${row.sheetName} · Baris ${row.rowIndex + 1} · ${row.pairLabel}`
                                : `Soal (Baris ${row.rowIndex + 1} · ${row.pairLabel})`}
                            </span>
                            <input
                              type="text"
                              value={row.question}
                              maxLength={QA_LIMITS.QUESTION_MAX}
                              onChange={(e) =>
                                updateRowOverride(row.rowKey, {
                                  question: e.target.value,
                                  selected: Boolean(e.target.value.trim() && row.answer.trim()),
                                })
                              }
                              placeholder="Soal kosong..."
                              className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs text-slate-900 focus:border-[#0f4c81] focus:outline-none"
                            />
                          </div>
                          <div>
                            <span className="block text-[10px] font-semibold uppercase tracking-wide text-emerald-700">
                              Jawaban
                            </span>
                            <input
                              type="text"
                              value={row.answer}
                              maxLength={QA_LIMITS.ANSWER_MAX}
                              onChange={(e) =>
                                updateRowOverride(row.rowKey, {
                                  answer: e.target.value,
                                  selected: Boolean(row.question.trim() && e.target.value.trim()),
                                })
                              }
                              placeholder="Jawaban kosong..."
                              className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-emerald-900 focus:border-emerald-700 focus:outline-none"
                            />
                          </div>
                        </div>
                        <div className="flex flex-col gap-1 shrink-0 pt-3">
                          <button
                            type="button"
                            onClick={() =>
                              updateRowOverride(row.rowKey, {
                                question: row.answer,
                                answer: row.question,
                              })
                            }
                            title="Tukar soal & jawaban pada baris ini"
                            aria-label="Tukar soal dan jawaban baris ini"
                            className="inline-flex h-6 w-6 items-center justify-center rounded border border-slate-200 text-slate-500 hover:bg-slate-100 hover:text-slate-800 cursor-pointer"
                          >
                            <ArrowLeftRight className="h-3 w-3" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => updateRowOverride(row.rowKey, {selected: false})}
                            title="Kecualikan baris ini"
                            aria-label="Kecualikan baris ini"
                            className="inline-flex h-6 w-6 items-center justify-center rounded border border-slate-200 text-rose-500 hover:bg-rose-50 cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  {displayedRows.length > previewLimit && (
                    <div className="flex items-center justify-between bg-slate-50 px-3 py-2 text-xs">
                      <span className="text-slate-500 tabular-nums">
                        Menampilkan {previewLimit} dari {displayedRows.length} baris
                      </span>
                      <button
                        type="button"
                        onClick={() => setPreviewLimit((prev) => prev + PREVIEW_PAGE_SIZE)}
                        className="font-semibold text-[#0f4c81] hover:underline cursor-pointer"
                      >
                        Tampilkan +{Math.min(PREVIEW_PAGE_SIZE, displayedRows.length - previewLimit)} baris
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Footer Action */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="flex items-center gap-1.5 text-xs text-slate-700">
              <span>Mode pencocokan:</span>
              <select
                value={matchMode}
                onChange={(e) => setMatchMode(e.target.value as MatchMode)}
                className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 focus:border-[#0f4c81] focus:outline-none"
              >
                <option value="smart">Cerdas (Fleksibel)</option>
                <option value="exact">Persis (Exact)</option>
              </select>
            </label>

            <button
              type="button"
              disabled={uploading || selectedValidRows.length === 0}
              onClick={() => void handleUploadSelected()}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#0f4c81] px-4 text-xs font-semibold text-white hover:bg-[#0c3c66] disabled:opacity-50 cursor-pointer"
            >
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {uploading
                  ? uploadProgress
                    ? `Menyimpan ${uploadProgress.done}/${uploadProgress.total}...`
                    : 'Menyimpan...'
                  : isAllSheetsMode
                  ? `Simpan Semua ${selectedValidRows.length} Soal (${sheetsData.length} Sheet)`
                  : `Simpan ${selectedValidRows.length} Soal ke Bank Soal`}
              </span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
