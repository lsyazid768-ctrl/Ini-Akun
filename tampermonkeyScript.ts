export const TAMPERMONKEY_SCRIPT_VERSION = '1.1.0';

function sanitizeOriginForMatch(origin: string): string | null {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(parsed.host)) return null;
    return `${parsed.protocol}//${parsed.host}/*`;
  } catch {
    return null;
  }
}

export function generateTampermonkeyUserscript(appOrigin?: string): string {
  const matchLines = new Set<string>([
    'https://alfalearning.sat.co.id/*',
    'http://localhost:3000/*',
    'https://*.run.app/*',
  ]);
  if (appOrigin) {
    const safeOriginMatch = sanitizeOriginForMatch(appOrigin);
    if (safeOriginMatch) {
      matchLines.add(safeOriginMatch);
    }
  }

  const matchHeaders = Array.from(matchLines)
    .map((m) => `// @match        ${m}`)
    .join('\n');

  return `// ==UserScript==
// @name         AlfaLearning Bank Soal & Auto-Jawab (Tampermonkey)
// @namespace    https://alfalearning.sat.co.id/
// @version      ${TAMPERMONKEY_SCRIPT_VERSION}
// @description  Pengganti Firebase: menyimpan Bank Soal secara lokal di Tampermonkey (GM_getValue/GM_setValue), sinkronisasi otomatis dengan aplikasi, serta tombol Play/Stop & Copy Soal langsung di alfalearning.sat.co.id.
${matchHeaders}
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  var VERSION = '${TAMPERMONKEY_SCRIPT_VERSION}';
  var META_KEY = 'alfa_qa_bank_meta_v1';
  var CHUNK_PREFIX = 'alfa_qa_bank_chunk_v1_';
  var CHUNK_SIZE = 2500;
  var TM_REQ_EVENT = 'alfa-tm-req';
  var TM_RES_EVENT = 'alfa-tm-res';
  var TM_UPDATED_EVENT = 'alfa-tm-updated';

  function readMeta() {
    try {
      var raw = GM_getValue(META_KEY, null);
      if (!raw) return { chunks: 0, count: 0, updatedAt: 0 };
      var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object') {
        return {
          chunks: Number(parsed.chunks) || 0,
          count: Number(parsed.count) || 0,
          updatedAt: Number(parsed.updatedAt) || 0
        };
      }
    } catch (e) {}
    return { chunks: 0, count: 0, updatedAt: 0 };
  }

  function readAllQa() {
    var meta = readMeta();
    var all = [];
    for (var i = 0; i < meta.chunks; i++) {
      try {
        var rawChunk = GM_getValue(CHUNK_PREFIX + i, '[]');
        var arr = typeof rawChunk === 'string' ? JSON.parse(rawChunk) : rawChunk;
        if (Array.isArray(arr)) {
          for (var j = 0; j < arr.length; j++) {
            all.push(arr[j]);
          }
        }
      } catch (e) {}
    }
    return all;
  }

  function writeAllQa(items) {
    var list = Array.isArray(items) ? items : [];
    var prevMeta = readMeta();
    var nextChunks = Math.ceil(list.length / CHUNK_SIZE);
    for (var i = 0; i < nextChunks; i++) {
      var slice = list.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      GM_setValue(CHUNK_PREFIX + i, JSON.stringify(slice));
    }
    for (var k = nextChunks; k < prevMeta.chunks; k++) {
      try { GM_deleteValue(CHUNK_PREFIX + k); } catch (e) {}
    }
    GM_setValue(
      META_KEY,
      JSON.stringify({ chunks: nextChunks, count: list.length, updatedAt: Date.now() })
    );
  }

  function clearAllQa() {
    var prevMeta = readMeta();
    for (var i = 0; i < prevMeta.chunks; i++) {
      try { GM_deleteValue(CHUNK_PREFIX + i); } catch (e) {}
    }
    try { GM_deleteValue(META_KEY); } catch (e) {}
  }

  // --- 1. Bridge API for the AlfaLearning Browser App ---
  window.addEventListener(TM_REQ_EVENT, function (ev) {
    var detail = ev && ev.detail;
    if (!detail || typeof detail.reqId !== 'string') return;
    var reqId = detail.reqId;
    var action = detail.action;
    try {
      if (action === 'ping') {
        var meta = readMeta();
        window.dispatchEvent(new CustomEvent(TM_RES_EVENT, {
          detail: { reqId: reqId, ok: true, version: VERSION, count: meta.count }
        }));
        return;
      }
      if (action === 'getAll') {
        var items = readAllQa();
        window.dispatchEvent(new CustomEvent(TM_RES_EVENT, {
          detail: { reqId: reqId, ok: true, version: VERSION, count: items.length, items: items }
        }));
        return;
      }
      if (action === 'setAll') {
        var nextItems = detail.payload && Array.isArray(detail.payload.items) ? detail.payload.items : [];
        writeAllQa(nextItems);
        window.dispatchEvent(new CustomEvent(TM_RES_EVENT, {
          detail: { reqId: reqId, ok: true, version: VERSION, count: nextItems.length }
        }));
        return;
      }
      if (action === 'clear') {
        clearAllQa();
        window.dispatchEvent(new CustomEvent(TM_RES_EVENT, {
          detail: { reqId: reqId, ok: true, version: VERSION, count: 0 }
        }));
        return;
      }
      window.dispatchEvent(new CustomEvent(TM_RES_EVENT, {
        detail: { reqId: reqId, ok: false, error: 'Aksi tidak dikenal.' }
      }));
    } catch (err) {
      window.dispatchEvent(new CustomEvent(TM_RES_EVENT, {
        detail: { reqId: reqId, ok: false, error: String(err && err.message ? err.message : err) }
      }));
    }
  });

  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(META_KEY, function (_name, _oldVal, _newVal, remote) {
      if (!remote) return;
      try {
        var fresh = readAllQa();
        window.dispatchEvent(new CustomEvent(TM_UPDATED_EVENT, {
          detail: { version: VERSION, count: fresh.length, items: fresh }
        }));
      } catch (e) {}
    });
  }

  // --- 2. Direct AlfaLearning Mode (runs directly on https://alfalearning.sat.co.id/*) ---
  if (window.location.hostname !== 'alfalearning.sat.co.id' || window.top !== window) {
    return;
  }

  function cleanText(str) {
    return String(str || '').replace(/\\u00a0/g, ' ').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
  }
  function normAns(str) {
    return cleanText(str).replace(/\\s+/g, ' ').toLowerCase();
  }
  function stripChoicePrefix(str) {
    return normAns(str).replace(/^[a-z0-9]{1,2}[\\.)\\:\\-]\\s+/i, '').trim();
  }
  function tokenize(str) {
    return normAns(str).replace(/[^a-z0-9\\s]/g, ' ').split(/\\s+/).filter(function (w) { return w.length >= 2; });
  }

  // Unlock copy / paste / text selection directly on AlfaLearning
  ['copy', 'cut', 'paste', 'selectstart', 'contextmenu', 'dragstart'].forEach(function (evtName) {
    window.addEventListener(evtName, function (e) { e.stopImmediatePropagation(); }, true);
  });

  function injectUnlockStyle() {
    if (document.getElementById('alfa-tm-unlock-css')) return;
    var style = document.createElement('style');
    style.id = 'alfa-tm-unlock-css';
    style.textContent = '* { -webkit-user-select: text !important; user-select: text !important; }';
    (document.head || document.documentElement).appendChild(style);
  }

  function scoreAnswerMatch(candidateRaw, ansParts) {
    var fullNorm = normAns(candidateRaw);
    var strippedNorm = stripChoicePrefix(candidateRaw);
    var letterMatch = fullNorm.match(/^([a-h])[\\.)\\:\\-]\\s*/);
    var best = 0;
    for (var i = 0; i < ansParts.length; i++) {
      var taFull = normAns(ansParts[i]);
      var taStrip = stripChoicePrefix(ansParts[i]);
      if (!taFull) continue;
      if (fullNorm === taFull) { best = Math.max(best, 100); continue; }
      if (strippedNorm && taStrip && strippedNorm === taStrip) { best = Math.max(best, 98); continue; }
      if (letterMatch && taFull.length === 1 && letterMatch[1] === taFull) { best = Math.max(best, 90); continue; }
      if (taStrip.length >= 4 && strippedNorm.length >= 4 &&
          (strippedNorm.indexOf(taStrip) !== -1 || taStrip.indexOf(strippedNorm) !== -1)) {
        var ratio = Math.min(strippedNorm.length, taStrip.length) / Math.max(strippedNorm.length, taStrip.length);
        best = Math.max(best, 60 + ratio * 25);
      }
    }
    return best;
  }

  function pickBestCandidate(candidates, choiceLabels) {
    if (!candidates || candidates.length === 0) return null;
    if (candidates.length === 1 || !choiceLabels || choiceLabels.length === 0) return candidates[0];
    var best = candidates[0];
    var bestScore = 0;
    for (var i = 0; i < candidates.length; i++) {
      var parts = String(candidates[i].answer || '').split('||').map(function (s) { return s.trim(); }).filter(Boolean);
      var scMax = 0;
      for (var j = 0; j < choiceLabels.length; j++) {
        var sc = scoreAnswerMatch(choiceLabels[j], parts);
        if (sc > scMax) scMax = sc;
      }
      if (scMax > bestScore) { bestScore = scMax; best = candidates[i]; }
    }
    return best;
  }

  function buildIndex(items) {
    var map = Object.create(null);
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || it.isActive === false || !it.question || !it.answer) continue;
      var k = normAns(it.question);
      if (!k) continue;
      if (!map[k]) map[k] = [it];
      else map[k].push(it);
    }
    return map;
  }

  function findBestQa(qText, items, exactIdx, choiceLabels) {
    var ns = normAns(qText);
    if (!ns) return null;
    var exact = exactIdx[ns];
    if (exact && exact.length > 0) return pickBestCandidate(exact, choiceLabels);
    var t1 = tokenize(qText);
    var bestCandidates = [];
    var bestScore = 0;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || it.isActive === false || !it.question || !it.answer) continue;
      var nq = normAns(it.question);
      if (!nq) continue;
      var sc = 0;
      if (it.matchMode === 'exact') {
        if (ns === nq) sc = 100;
      } else if (ns === nq) {
        sc = 100;
      } else if (ns.length >= 6 && nq.length >= 6 && (ns.indexOf(nq) !== -1 || nq.indexOf(ns) !== -1)) {
        sc = 70 + (Math.min(ns.length, nq.length) / Math.max(ns.length, nq.length)) * 25;
      } else if (items.length <= 3000 || Math.abs(ns.length - nq.length) <= 45) {
        var t2 = tokenize(it.question);
        if (t1.length >= 2 && t2.length >= 2) {
          var set2 = {};
          for (var j = 0; j < t2.length; j++) set2[t2[j]] = true;
          var inter = 0;
          for (var k = 0; k < t1.length; k++) if (set2[t1[k]]) inter++;
          var ov = inter / Math.max(t1.length, t2.length);
          if (ov >= 0.72) sc = ov * 85;
        }
      }
      if (sc > 0) {
        if (sc > bestScore + 1) { bestScore = sc; bestCandidates = [it]; }
        else if (sc >= bestScore - 1) { bestCandidates.push(it); }
      }
    }
    return pickBestCandidate(bestCandidates, choiceLabels);
  }

  function getLabelText(inp) {
    if (inp.id && window.CSS && CSS.escape) {
      var lbl = document.querySelector('label[for="' + CSS.escape(inp.id) + '"]');
      if (lbl && cleanText(lbl.innerText)) return cleanText(lbl.innerText);
    }
    var row = inp.closest ? inp.closest('label, .r0, .r1, tr, li') : null;
    if (row && cleanText(row.innerText)) return cleanText(row.innerText);
    return cleanText(inp.value || '');
  }

  var isPlaying = false;
  var playTimer = null;
  var navCooldownUntil = 0;
  var cachedItems = [];
  var cachedIndex = Object.create(null);

  function reloadBank() {
    cachedItems = readAllQa().filter(function (x) { return x && x.isActive !== false; });
    cachedIndex = buildIndex(cachedItems);
  }

  function runAutoAnswerPass() {
    var ques = document.querySelectorAll('.que');
    if (!ques || ques.length === 0) return;
    var answered = 0;
    ques.forEach(function (que) {
      var qEl = que.querySelector('.qtext') || que.querySelector('.formulation');
      var qText = cleanText(qEl ? qEl.innerText : que.innerText);
      if (!qText) return;
      var inputs = Array.prototype.slice.call(
        que.querySelectorAll('.answer input[type="radio"], .answer input[type="checkbox"]')
      ).filter(function (el) { return !el.disabled; });
      var labels = inputs.map(getLabelText).filter(Boolean);
      var qa = findBestQa(qText, cachedItems, cachedIndex, labels);
      if (!qa) return;
      var parts = String(qa.answer || '').split('||').map(function (s) { return s.trim(); }).filter(Boolean);
      if (inputs.length > 0) {
        var isRadio = (inputs[0].type || '').toLowerCase() === 'radio';
        if (isRadio) {
          var bestInp = null;
          var bestSc = 0;
          inputs.forEach(function (inp) {
            var sc = scoreAnswerMatch(getLabelText(inp), parts);
            if (sc > bestSc) { bestSc = sc; bestInp = inp; }
          });
          if (bestInp) {
            if (!bestInp.checked) bestInp.click();
            answered++;
          }
        } else {
          var hit = false;
          inputs.forEach(function (inp) {
            if (scoreAnswerMatch(getLabelText(inp), parts) > 0) {
              if (!inp.checked) inp.click();
              hit = true;
            }
          });
          if (hit) answered++;
        }
      } else {
        var textInput = que.querySelector('.answer input[type="text"], .answer textarea');
        if (textInput && !textInput.disabled && !textInput.readOnly) {
          if (textInput.value !== parts[0]) {
            textInput.value = parts[0];
            textInput.dispatchEvent(new Event('input', { bubbles: true }));
            textInput.dispatchEvent(new Event('change', { bubbles: true }));
          }
          answered++;
        }
      }
    });
    if (answered === ques.length && answered > 0 && Date.now() >= navCooldownUntil) {
      var nextBtn = document.querySelector('input[name="next"], button[name="next"], .submitbtns input[type="submit"]');
      if (nextBtn && !nextBtn.disabled) {
        navCooldownUntil = Date.now() + 3500;
        setTimeout(function () { if (isPlaying) nextBtn.click(); }, 900);
      }
    }
  }

  function mountFloatingBar() {
    if (document.getElementById('alfa-tm-bar') || !document.body) return;
    reloadBank();

    var bar = document.createElement('div');
    bar.id = 'alfa-tm-bar';
    bar.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;display:flex;align-items:center;gap:6px;background:#0f172a;color:#fff;padding:6px 8px;border-radius:10px;box-shadow:0 8px 24px rgba(15,23,42,.32);font-family:system-ui,-apple-system,sans-serif;font-size:12px;';

    var countBadge = document.createElement('span');
    countBadge.textContent = cachedItems.length + ' soal';
    countBadge.style.cssText = 'padding:2px 6px;border-radius:6px;background:rgba(255,255,255,.12);font-weight:600;';

    var copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.textContent = 'Copy Soal';
    copyBtn.style.cssText = 'border:0;border-radius:7px;background:#0f4c81;color:#fff;padding:6px 10px;font-weight:600;cursor:pointer;';
    copyBtn.addEventListener('click', function () {
      var ques = Array.prototype.slice.call(document.querySelectorAll('.que'));
      var txt = ques.map(function (q, i) {
        var qt = cleanText((q.querySelector('.qtext') || q).innerText);
        return (ques.length > 1 ? '[Soal ' + (i + 1) + ']\\n' : '') + qt;
      }).join('\\n\\n---\\n\\n');
      if (txt && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(function () {
          copyBtn.textContent = 'Tersalin';
          setTimeout(function () { copyBtn.textContent = 'Copy Soal'; }, 1500);
        });
      }
    });

    var playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.textContent = 'Play';
    playBtn.style.cssText = 'border:0;border-radius:7px;background:#059669;color:#fff;padding:6px 12px;font-weight:700;cursor:pointer;';
    playBtn.addEventListener('click', function () {
      isPlaying = !isPlaying;
      if (isPlaying) {
        reloadBank();
        countBadge.textContent = cachedItems.length + ' soal';
        playBtn.textContent = 'Stop';
        playBtn.style.background = '#e11d48';
        runAutoAnswerPass();
        playTimer = setInterval(runAutoAnswerPass, 1200);
      } else {
        playBtn.textContent = 'Play';
        playBtn.style.background = '#059669';
        if (playTimer) { clearInterval(playTimer); playTimer = null; }
      }
    });

    bar.appendChild(countBadge);
    bar.appendChild(copyBtn);
    bar.appendChild(playBtn);
    document.body.appendChild(bar);

    if (typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener(META_KEY, function () {
        reloadBank();
        countBadge.textContent = cachedItems.length + ' soal';
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      injectUnlockStyle();
      mountFloatingBar();
    });
  } else {
    injectUnlockStyle();
    mountFloatingBar();
  }
})();
`;
}
