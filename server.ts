import 'dotenv/config';
import {GoogleGenAI, ThinkingLevel, Type} from '@google/genai';
import express from 'express';
import type {NextFunction, Request, Response} from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import {fileURLToPath} from 'url';
import zlib from 'zlib';
import {
  changeAdminPasscode,
  checkAdminRateLimit,
  claimInitialAdminPasscode,
  clearAdminAuthFailures,
  getAdminAuthConfigStatus,
  qaBankStore,
  recordAdminAuthFailure,
  revokeAdminAuthHeader,
  verifyAdminAuthHeader,
  verifyAdminPasscodeLogin,
} from './serverQaStore.ts';
import {generateTampermonkeyUserscript} from './tampermonkeyScript.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TARGET_ORIGIN = 'https://alfalearning.sat.co.id';
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Server-side cookie jar so MoodleSession persists reliably even when third-party cookies are blocked in iframes
interface CookieJarEntry {
  cookies: Map<string, string>;
  lastAccess: number;
}
const cookieJars = new Map<string, CookieJarEntry>();
const MAX_JARS = 500;
const JAR_TTL_MS = 1000 * 60 * 60 * 6; // 6 hours

function getOrCreateJar(jarId: string): Map<string, string> {
  const now = Date.now();
  let entry = cookieJars.get(jarId);
  if (entry) {
    entry.lastAccess = now;
    return entry.cookies;
  }
  if (cookieJars.size >= MAX_JARS) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, v] of cookieJars.entries()) {
      if (now - v.lastAccess > JAR_TTL_MS || v.lastAccess < oldestTime) {
        oldestTime = v.lastAccess;
        oldestKey = k;
      }
    }
    if (oldestKey) {
      cookieJars.delete(oldestKey);
    }
  }
  entry = {cookies: new Map<string, string>(), lastAccess: now};
  cookieJars.set(jarId, entry);
  return entry.cookies;
}

function updateJarFromSetCookie(jar: Map<string, string>, setCookies: string[]) {
  for (const raw of setCookies) {
    const parts = raw.split(';');
    const first = parts[0] || '';
    const eqIdx = first.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = first.slice(0, eqIdx).trim();
    const value = first.slice(eqIdx + 1).trim();

    const lowerRest = parts.slice(1).join(';').toLowerCase();
    const isDeleted =
      value === 'deleted' ||
      /max-age\s*=\s*0\b/.test(lowerRest) ||
      /expires\s*=\s*thu,\s*01[- ]jan[- ]1970/.test(lowerRest);

    if (isDeleted) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function buildCookieHeader(browserCookieHeader: string | undefined, jar: Map<string, string> | null): string {
  const merged = new Map<string, string>();
  if (browserCookieHeader) {
    for (const part of browserCookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) merged.set(k, v);
      }
    }
  }
  if (jar) {
    for (const [k, v] of jar.entries()) {
      merged.set(k, v);
    }
  }
  const pairs: string[] = [];
  for (const [k, v] of merged.entries()) {
    pairs.push(`${k}=${v}`);
  }
  return pairs.join('; ');
}

const MOODLE_ROOT_PREFIXES = [
  '/lib/',
  '/theme/',
  '/login/',
  '/mod/',
  '/course/',
  '/my/',
  '/user/',
  '/blocks/',
  '/filter/',
  '/question/',
  '/repository/',
  '/webservice/',
  '/h5p/',
  '/pluginfile.php',
  '/draftfile.php',
  '/calendar/',
  '/grade/',
  '/badges/',
  '/admin/',
  '/enrol/',
  '/cohort/',
  '/message/',
  '/local/',
  '/pix/',
  '/auth/',
  '/availability/',
  '/completion/',
  '/files/',
  '/group/',
  '/notes/',
  '/rating/',
  '/report/',
  '/rss/',
  '/search/',
  '/tag/',
  '/backup/',
];

const APP_RESERVED_PREFIXES = [
  '/api/',
  '/src/',
  '/@vite',
  '/@react-refresh',
  '/@fs/',
  '/@id/',
  '/node_modules/',
  '/assets/',
  '/manifest',
  '/sw.js',
  '/dev-sw.js',
  '/registerSW.js',
  '/workbox-',
  '/icon.svg',
  '/pwa-',
  '/apple-touch-icon.png',
  '/favicon.ico',
  '/alfalearning-banksoal.user.js',
];

function extractSanitizedHost(req: Request): string {
  const rawHost =
    (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.get('host') || '';
  return /^[a-zA-Z0-9.-]+(:\d+)?$/.test(rawHost) ? rawHost : '';
}

function isHttpsRequest(req: Request): boolean {
  const rawProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const forwarded = typeof req.headers.forwarded === 'string' ? req.headers.forwarded : '';
  if (rawProto === 'https' || req.secure || /proto=https/i.test(forwarded)) {
    return true;
  }
  const host = extractSanitizedHost(req);
  if (host && !host.startsWith('localhost') && !host.startsWith('127.0.0.1')) {
    return true;
  }
  return false;
}

function getProxyOrigin(req: Request): string {
  const host = extractSanitizedHost(req);
  if (!host) return '';
  const proto = isHttpsRequest(req) ? 'https' : 'http';
  return `${proto}://${host}`;
}

function rewriteSetCookie(cookieStr: string, https: boolean): string {
  let cleaned = cookieStr
    .replace(/;\s*Domain=[^;]*/gi, '')
    .replace(/;\s*Path=[^;]*/gi, '; Path=/')
    .replace(/;\s*SameSite=[^;]*/gi, '')
    .replace(/;\s*Partitioned/gi, '')
    .replace(/;\s*Secure/gi, '');

  if (!/;\s*Path=/i.test(cleaned)) {
    cleaned += '; Path=/';
  }

  if (https) {
    cleaned += '; SameSite=None; Secure; Partitioned';
  } else {
    cleaned += '; SameSite=Lax';
  }
  return cleaned;
}

function rewriteTargetUrlToProxy(rawUrl: string, proxyPrefix: string): string {
  if (rawUrl.startsWith(TARGET_ORIGIN)) {
    const rest = rawUrl.slice(TARGET_ORIGIN.length);
    return proxyPrefix + (rest.startsWith('/') ? rest : '/' + rest);
  }
  const httpOrigin = 'http://alfalearning.sat.co.id';
  if (rawUrl.startsWith(httpOrigin)) {
    const rest = rawUrl.slice(httpOrigin.length);
    return proxyPrefix + (rest.startsWith('/') ? rest : '/' + rest);
  }
  const protoRelative = '//alfalearning.sat.co.id';
  if (rawUrl.startsWith(protoRelative)) {
    const rest = rawUrl.slice(protoRelative.length);
    return proxyPrefix + (rest.startsWith('/') ? rest : '/' + rest);
  }
  if (rawUrl.startsWith('/') && !rawUrl.startsWith('//') && !rawUrl.startsWith('/alfa')) {
    return proxyPrefix + rawUrl;
  }
  return rawUrl;
}

const HEAD_SHIM = `
<style id="alfa-copy-unlock-style">
  html, body, body *:not(button):not(.btn):not(input[type="button"]):not(input[type="submit"]) {
    -webkit-user-select: text !important;
    -moz-user-select: text !important;
    -ms-user-select: text !important;
    user-select: text !important;
    -webkit-touch-callout: default !important;
  }
</style>
<script id="alfa-copy-bridge">
(function() {
  'use strict';
  try {
    Object.defineProperty(window, '__moodleAntiCopyPasteInit', {
      value: true,
      writable: false,
      configurable: true
    });
  } catch (e) {
    window.__moodleAntiCopyPasteInit = true;
  }

  var pathMatch = window.location.pathname.match(/^(\\/alfa\\/s\\/[a-zA-Z0-9_-]+)/);
  var PROXY_PREFIX = pathMatch ? pathMatch[1] : '/alfa';
  var PROXY_BASE = window.location.origin + PROXY_PREFIX;

  window.addEventListener('keydown', function(e) {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && String(e.key || '').toLowerCase() === 'a') {
      e.preventDefault();
      e.stopImmediatePropagation();
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'ALFA_OPEN_ADMIN' }, window.location.origin);
        }
      } catch (err) {}
    }
  }, true);

  function rewriteUrl(u) {
    if (typeof u !== 'string') return u;
    if (u.indexOf('https://alfalearning.sat.co.id') === 0) {
      return PROXY_BASE + u.slice('https://alfalearning.sat.co.id'.length);
    }
    if (u.indexOf('http://alfalearning.sat.co.id') === 0) {
      return PROXY_BASE + u.slice('http://alfalearning.sat.co.id'.length);
    }
    if (u.indexOf('//alfalearning.sat.co.id') === 0) {
      return PROXY_BASE + u.slice('//alfalearning.sat.co.id'.length);
    }
    if (u.charAt(0) === '/' && u.charAt(1) !== '/' && u.indexOf('/alfa') !== 0 && u.indexOf('/api/') !== 0) {
      return PROXY_PREFIX + u;
    }
    return u;
  }

  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      if (typeof input === 'string') {
        input = rewriteUrl(input);
      } else if (input && typeof input === 'object' && typeof input.url === 'string') {
        var nextUrl = rewriteUrl(input.url);
        if (nextUrl !== input.url) {
          input = new Request(nextUrl, input);
        }
      }
      return origFetch(input, init);
    };
  }

  if (window.XMLHttpRequest && window.XMLHttpRequest.prototype) {
    var origOpen = window.XMLHttpRequest.prototype.open;
    window.XMLHttpRequest.prototype.open = function(method, url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === 'string') {
        args[1] = rewriteUrl(url);
      }
      return origOpen.apply(this, args);
    };
  }

  window.open = function(url) {
    if (typeof url === 'string' && url.trim() !== '' && url !== 'about:blank') {
      window.location.assign(rewriteUrl(url));
    }
    return window;
  };
  window.close = function() {};

  // Prevent any script from calling preventDefault() on copy/cut/paste/select/contextmenu or Ctrl/Cmd+C/X/A/V
  try {
    var origPreventDefault = Event.prototype.preventDefault;
    Event.prototype.preventDefault = function() {
      var t = this && this.type;
      if (t === 'copy' || t === 'cut' || t === 'selectstart' || t === 'contextmenu') {
        return;
      }
      if (t === 'paste') {
        var tgt = this.target;
        var inAtto = tgt && tgt.closest && tgt.closest('.editor_atto_content');
        if (!inAtto) return;
      }
      if (t === 'keydown') {
        var k = (this.key || '').toLowerCase();
        if ((this.ctrlKey || this.metaKey) && (k === 'c' || k === 'x' || k === 'a' || k === 'v')) {
          return;
        }
      }
      return origPreventDefault.apply(this, arguments);
    };
  } catch (e) {}

  function normalizeTargetElement(el) {
    if (!el) return;
    if (el.tagName === 'A') {
      var t = el.getAttribute('target');
      if (t && t !== '_self' && !document.querySelector('iframe[name="' + t + '"]')) {
        el.setAttribute('target', '_self');
      }
      var rawHref = el.getAttribute('href');
      if (rawHref && rawHref.charAt(0) !== '#' && rawHref.indexOf('javascript:') !== 0) {
        var nextHref = rewriteUrl(rawHref);
        if (nextHref !== rawHref) {
          el.setAttribute('href', nextHref);
        }
      }
    } else if (el.tagName === 'FORM') {
      var ft = el.getAttribute('target');
      if (ft && ft !== '_self' && !document.querySelector('iframe[name="' + ft + '"]')) {
        el.setAttribute('target', '_self');
      }
      var rawAction = el.getAttribute('action');
      if (rawAction) {
        var nextAction = rewriteUrl(rawAction);
        if (nextAction !== rawAction) {
          el.setAttribute('action', nextAction);
        }
      }
    }
  }

  function keepNavigationInSameTab(doc) {
    if (!doc || doc.__alfaNavBound) return;
    doc.__alfaNavBound = true;

    doc.addEventListener('click', function(e) {
      var target = e.target;
      var anchor = target && target.closest ? target.closest('a') : null;
      if (anchor) {
        normalizeTargetElement(anchor);
      }
    }, true);

    doc.addEventListener('submit', function(e) {
      var form = e.target;
      if (form && form.tagName === 'FORM') {
        normalizeTargetElement(form);
      }
    }, true);
  }

  function allowNativeClipboard(target) {
    if (!target || target.__alfaAllowBound) return;
    target.__alfaAllowBound = true;

    ['copy', 'cut', 'selectstart', 'contextmenu'].forEach(function(evtName) {
      target.addEventListener(evtName, function(e) {
        e.stopImmediatePropagation();
      }, true);
    });

    target.addEventListener('mousedown', function(e) {
      if (e.button === 2) {
        e.stopImmediatePropagation();
      }
    }, true);

    target.addEventListener('keydown', function(e) {
      var key = (e.key || '').toLowerCase();
      if ((e.ctrlKey || e.metaKey) && (key === 'c' || key === 'x' || key === 'a' || key === 'v')) {
        e.stopImmediatePropagation();
      }
    }, true);

    try {
      target.oncopy = null;
      target.oncut = null;
      target.oncontextmenu = null;
      target.onselectstart = null;
      if (target.body) {
        target.body.oncopy = null;
        target.body.oncut = null;
        target.body.oncontextmenu = null;
        target.body.onselectstart = null;
      }
    } catch (e) {}
  }

  function unlockNestedFrames() {
    var frames = document.querySelectorAll('iframe');
    frames.forEach(function(ifr) {
      try {
        var innerWin = ifr.contentWindow;
        var innerDoc = ifr.contentDocument || (innerWin && innerWin.document);
        if (innerWin) {
          innerWin.__moodleAntiCopyPasteInit = true;
          innerWin.open = window.open;
          innerWin.close = function() {};
          allowNativeClipboard(innerWin);
        }
        if (innerDoc) {
          allowNativeClipboard(innerDoc);
          keepNavigationInSameTab(innerDoc);
          if (innerDoc.head) {
            var existingStyle = innerDoc.getElementById('alfa-copy-unlock-style');
            if (!existingStyle) {
              existingStyle = innerDoc.createElement('style');
              existingStyle.id = 'alfa-copy-unlock-style';
              existingStyle.textContent = 'html, body, body *:not(button):not(.btn):not(input[type="button"]):not(input[type="submit"]) { -webkit-user-select: text !important; -moz-user-select: text !important; user-select: text !important; -webkit-touch-callout: default !important; }';
            }
            innerDoc.head.appendChild(existingStyle);
          }
          if (innerDoc.body && window.MutationObserver && !innerDoc.__alfaObsBound) {
            innerDoc.__alfaObsBound = true;
            var innerObs = new MutationObserver(scheduleScan);
            innerObs.observe(innerDoc.body, { childList: true, subtree: true });
          }
        }
      } catch (e) {}
    });
  }

  function ensureTopUnlockStyle() {
    try {
      if (document.head) {
        var st = document.getElementById('alfa-copy-unlock-style');
        if (st) {
          document.head.appendChild(st);
        }
      }
    } catch (e) {}
  }

  allowNativeClipboard(window);
  allowNativeClipboard(document);
  keepNavigationInSameTab(document);

  function cleanText(str) {
    return (str || '').replace(/\\u00a0/g, ' ').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  }

  function extractFromDoc(doc, items) {
    if (!doc) return;
    var ques = doc.querySelectorAll('.que');
    if (ques && ques.length > 0) {
      ques.forEach(function(que, idx) {
        var numEl = que.querySelector('.qno, .info h3, .info .no');
        var qtextEl = que.querySelector('.qtext');
        var promptEl = que.querySelector('.prompt');

        var numText = cleanText(numEl ? numEl.innerText : String(items.length + idx + 1));
        var questionText = cleanText(qtextEl ? qtextEl.innerText : '');
        if (!questionText) {
          var formEl = que.querySelector('.formulation');
          questionText = cleanText(formEl ? formEl.innerText : que.innerText);
        }

        var choices = extractQueChoices(que);
        var promptText = cleanText(promptEl ? promptEl.innerText : '');

        if (questionText) {
          items.push({
            id: que.id || ('q-' + items.length + '-' + idx),
            number: numText || String(items.length + 1),
            question: questionText,
            prompt: promptText,
            choices: choices
          });
        }
      });
      return;
    }

    var h5pQs = doc.querySelectorAll('.h5p-question, .h5p-question-content');
    if (h5pQs && h5pQs.length > 0) {
      h5pQs.forEach(function(el, idx) {
        var textEl = el.querySelector('.h5p-question-introduction') || el;
        var t = cleanText(textEl.innerText);
        var ansEls = el.querySelectorAll('.h5p-answer .h5p-alternative-inner, .h5p-answer');
        var choices = [];
        var seen = {};
        ansEls.forEach(function(a) {
          var at = cleanText(a.innerText);
          if (at && !seen[at]) {
            seen[at] = true;
            choices.push(at);
          }
        });
        if (t) {
          items.push({
            id: 'h5p-' + items.length + '-' + idx,
            number: String(items.length + 1),
            question: t,
            prompt: '',
            choices: choices
          });
        }
      });
    }
  }

  function extractQuestions() {
    var items = [];
    extractFromDoc(document, items);
    document.querySelectorAll('iframe').forEach(function(ifr) {
      try {
        var innerDoc = ifr.contentDocument || (ifr.contentWindow && ifr.contentWindow.document);
        if (innerDoc) {
          extractFromDoc(innerDoc, items);
        }
      } catch (e) {}
    });

    if (items.length === 0 && document.body && document.body.className.indexOf('path-mod-') !== -1) {
      var mainContent = document.querySelector('#region-main .book_content, #region-main .mod_introbox, #region-main [role="main"]');
      if (mainContent) {
        var bodyText = cleanText(mainContent.innerText);
        if (bodyText && bodyText.length > 20) {
          items.push({
            id: 'page-content',
            number: 'Materi',
            question: bodyText.slice(0, 4000),
            prompt: '',
            choices: []
          });
        }
      }
    }
    return items;
  }

  function postState() {
    try {
      if (window.parent && window.parent !== window) {
        var sel = '';
        try {
          sel = cleanText(window.getSelection ? window.getSelection().toString() : '');
        } catch (e) {}

        var rawPath = window.location.pathname.replace(/^\\/alfa(?:\\/s\\/[a-zA-Z0-9_-]+)?/, '') || '/';
        var currentUrl = 'https://alfalearning.sat.co.id' + rawPath + window.location.search;
        var hasActiveQue = document.querySelectorAll('.que').length > 0;
        var isSummaryPage = rawPath.indexOf('/mod/quiz/summary.php') !== -1 ||
          Boolean(document.querySelector('.quizsummaryofattempt')) ||
          (!hasActiveQue && Boolean(document.querySelector('form[action*="processattempt.php"] input[name="finishattempt"]')));

        window.parent.postMessage({
          type: 'ALFA_PAGE_STATE',
          url: currentUrl,
          path: rawPath + window.location.search,
          title: document.title || 'AlfaLearning',
          selection: sel,
          questions: extractQuestions(),
          isSummaryPage: isSummaryPage,
          needsQaSync: !alfaHasQaData
        }, window.location.origin);
      }
    } catch (e) {}
  }

  function normAns(str) {
    return cleanText(str).replace(/\\s+/g, ' ').toLowerCase();
  }

  function stripChoicePrefix(str) {
    return normAns(str).replace(/^[a-z0-9]{1,2}[\\.)\\:\\-]\\s+/i, '').trim();
  }

  function tokenizeText(str) {
    return normAns(str)
      .replace(/[^a-z0-9\\s]/g, ' ')
      .split(/\\s+/)
      .filter(function(w) { return w.length >= 2; });
  }

  var alfaExactIndex = Object.create(null);

  function rebuildQaIndex(items) {
    var map = Object.create(null);
    if (Array.isArray(items)) {
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it || it.isActive === false || !it.question || !it.answer) continue;
        var key = normAns(it.question);
        if (key) {
          if (!map[key]) {
            map[key] = [it];
          } else {
            map[key].push(it);
          }
        }
      }
    }
    alfaExactIndex = map;
  }

  function pickBestCandidateForChoices(candidates, choiceLabels) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    if (candidates.length === 1 || !Array.isArray(choiceLabels) || choiceLabels.length === 0) {
      return candidates[0];
    }
    var bestCandidate = candidates[0];
    var bestChoiceScore = 0;
    for (var i = 0; i < candidates.length; i++) {
      var cand = candidates[i];
      if (!cand || !cand.answer) continue;
      var parts = String(cand.answer).split('||').map(function(s) { return s.trim(); }).filter(Boolean);
      if (parts.length === 0) continue;
      var candScore = 0;
      for (var j = 0; j < choiceLabels.length; j++) {
        var sc = scoreAnswerMatch(choiceLabels[j], parts);
        if (sc > candScore) candScore = sc;
      }
      if (candScore > bestChoiceScore) {
        bestChoiceScore = candScore;
        bestCandidate = cand;
      }
    }
    return bestCandidate;
  }

  function findBestQaMatch(questionText, qaItems, choiceLabels) {
    var ns = normAns(questionText);
    if (!ns || !Array.isArray(qaItems) || qaItems.length === 0) return null;

    var exactHits = alfaExactIndex[ns];
    if (Array.isArray(exactHits) && exactHits.length > 0) {
      var activeHits = exactHits.filter(function(h) { return h && h.isActive !== false && h.answer; });
      if (activeHits.length > 0) {
        return pickBestCandidateForChoices(activeHits, choiceLabels);
      }
    }

    var t1 = tokenizeText(questionText);
    var bestCandidates = [];
    var bestScore = 0;
    var skipTokenizeForLargeBank = qaItems.length > 3000;

    for (var i = 0; i < qaItems.length; i++) {
      var item = qaItems[i];
      if (!item || item.isActive === false || !item.question || !item.answer) continue;
      var nq = normAns(item.question);
      if (!nq) continue;

      var score = 0;
      if (item.matchMode === 'exact') {
        if (ns === nq) score = 100;
      } else {
        if (ns === nq) {
          score = 100;
        } else if (ns.length >= 6 && nq.length >= 6 && (ns.indexOf(nq) !== -1 || nq.indexOf(ns) !== -1)) {
          var ratio = Math.min(ns.length, nq.length) / Math.max(ns.length, nq.length);
          score = 70 + ratio * 25;
        } else if (!skipTokenizeForLargeBank || Math.abs(ns.length - nq.length) <= 45) {
          var t2 = tokenizeText(item.question);
          if (t1.length >= 2 && t2.length >= 2) {
            var set2 = {};
            for (var j = 0; j < t2.length; j++) set2[t2[j]] = true;
            var inter = 0;
            for (var k = 0; k < t1.length; k++) {
              if (set2[t1[k]]) inter++;
            }
            var overlap = inter / Math.max(t1.length, t2.length);
            if (overlap >= 0.72) {
              score = overlap * 85;
            }
          }
        }
      }

      if (score > 0) {
        if (score > bestScore + 1) {
          bestScore = score;
          bestCandidates = [item];
        } else if (score >= bestScore - 1) {
          bestCandidates.push(item);
        }
      }
    }
    return pickBestCandidateForChoices(bestCandidates, choiceLabels);
  }

  function scoreAnswerMatch(candidateRaw, ansParts) {
    var fullNorm = normAns(candidateRaw);
    var strippedNorm = stripChoicePrefix(candidateRaw);
    var letterMatch = fullNorm.match(/^([a-e])[\\.)\\:\\-]\\s*/);
    var best = 0;

    for (var i = 0; i < ansParts.length; i++) {
      var target = ansParts[i];
      var taFull = normAns(target);
      var taStrip = stripChoicePrefix(target);
      if (!taFull) continue;

      if (fullNorm === taFull) {
        best = Math.max(best, 100);
        continue;
      }
      if (strippedNorm && taStrip && strippedNorm === taStrip) {
        best = Math.max(best, 98);
        continue;
      }
      if (letterMatch && taFull.length === 1 && letterMatch[1] === taFull) {
        best = Math.max(best, 90);
        continue;
      }
      if (
        (strippedNorm === 'benar' && taStrip === 'true') ||
        (strippedNorm === 'true' && taStrip === 'benar') ||
        (strippedNorm === 'salah' && taStrip === 'false') ||
        (strippedNorm === 'false' && taStrip === 'salah') ||
        (strippedNorm === 'ya' && taStrip === 'yes') ||
        (strippedNorm === 'yes' && taStrip === 'ya') ||
        (strippedNorm === 'tidak' && taStrip === 'no') ||
        (strippedNorm === 'no' && taStrip === 'tidak')
      ) {
        best = Math.max(best, 88);
        continue;
      }
      if (taStrip.length >= 4 && strippedNorm.length >= 4 &&
          (strippedNorm.indexOf(taStrip) !== -1 || taStrip.indexOf(strippedNorm) !== -1)) {
        var ratio = Math.min(strippedNorm.length, taStrip.length) / Math.max(strippedNorm.length, taStrip.length);
        best = Math.max(best, 60 + ratio * 25);
      }
    }
    return best;
  }

  function matchAnswerText(candidateRaw, ansParts) {
    return scoreAnswerMatch(candidateRaw, ansParts) > 0;
  }

  function dispatchFieldEvents(el) {
    try {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (e) {}
  }

  function getChoiceLabelText(doc, inp) {
    var labelledBy = inp.getAttribute('aria-labelledby');
    if (labelledBy) {
      var partsText = labelledBy.split(/\\s+/).map(function(lid) {
        var le = doc.getElementById(lid);
        return le ? cleanText(le.innerText) : '';
      }).filter(Boolean);
      if (partsText.length > 0) return partsText.join(' ');
    }
    if (inp.id && window.CSS && typeof window.CSS.escape === 'function') {
      var lbl = doc.querySelector('label[for="' + window.CSS.escape(inp.id) + '"]');
      if (lbl) {
        var lt = cleanText(lbl.innerText);
        if (lt) return lt;
      }
    }
    if (inp.closest) {
      var wrapLbl = inp.closest('label');
      if (wrapLbl) {
        var wlt = cleanText(wrapLbl.innerText);
        if (wlt) return wlt;
      }
      var rowEl = inp.closest('.r0, .r1, tr, li');
      if (rowEl) {
        var rt = cleanText(rowEl.innerText);
        if (rt) return rt;
      }
    }
    if (inp.parentElement) {
      var pt = cleanText(inp.parentElement.innerText);
      if (pt) return pt;
    }
    return cleanText(inp.value || '');
  }

  function extractQueChoices(que) {
    var choices = [];
    var seen = {};
    var answerRows = que.querySelectorAll('.answer .r0, .answer .r1');
    if (!answerRows || answerRows.length === 0) {
      answerRows = que.querySelectorAll('.answer > div, .answer label');
    }
    if (answerRows && answerRows.length > 0) {
      answerRows.forEach(function(el) {
        if (el.querySelector && el.querySelector('select')) return;
        var t = cleanText(el.innerText);
        if (t && !seen[t]) {
          seen[t] = true;
          choices.push(t);
        }
      });
    }
    var tableRows = que.querySelectorAll('.answer table tr');
    if (tableRows && tableRows.length > 0) {
      tableRows.forEach(function(tr) {
        var sel = tr.querySelector('select');
        if (sel) {
          var textCell = tr.querySelector('.text, td:first-child');
          var rowLabel = cleanText(textCell ? textCell.innerText : '');
          var opts = [];
          for (var i = 0; i < sel.options.length; i++) {
            var ot = cleanText(sel.options[i].textContent || '');
            var ol = ot.toLowerCase();
            if (ot && ol.indexOf('choose') !== 0 && ol.indexOf('pilih') !== 0 && ot !== '...') {
              opts.push(ot);
            }
          }
          var desc = rowLabel ? (rowLabel + (opts.length ? ' [Pilihan: ' + opts.join(' / ') + ']' : '')) : opts.join(' / ');
          if (desc && !seen[desc]) {
            seen[desc] = true;
            choices.push(desc);
          }
        } else {
          var trText = cleanText(tr.innerText);
          if (trText && !seen[trText]) {
            seen[trText] = true;
            choices.push(trText);
          }
        }
      });
    }
    if (choices.length === 0) {
      var selectOpts = que.querySelectorAll('.answer select option');
      selectOpts.forEach(function(opt) {
        var t = cleanText(opt.textContent || '');
        var tl = t.toLowerCase();
        if (t && !seen[t] && tl.indexOf('choose') !== 0 && tl.indexOf('pilih') !== 0 && t !== '...') {
          seen[t] = true;
          choices.push(t);
        }
      });
    }
    return choices;
  }

  function hasEditableAnswerField(que) {
    var fields = que.querySelectorAll('.answer input, .answer select, .answer textarea, .answer [contenteditable="true"]');
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      var t = (f.getAttribute('type') || '').toLowerCase();
      var n = f.getAttribute('name') || '';
      if (t !== 'hidden' && n.indexOf(':sequencecheck') === -1 && !f.disabled && !f.readOnly) {
        return true;
      }
    }
    return false;
  }

  function pushUnmatchedQue(que, qText, stats, idx) {
    var numEl = que.querySelector('.qno, .info h3, .info .no');
    var promptEl = que.querySelector('.prompt');
    stats.unmatchedQuestions.push({
      id: que.id || ('q-' + stats.unmatchedQuestions.length + '-' + idx),
      number: cleanText(numEl ? numEl.innerText : String(idx + 1)) || String(idx + 1),
      question: qText,
      prompt: cleanText(promptEl ? promptEl.innerText : ''),
      choices: extractQueChoices(que)
    });
  }

  function applyAnswerToDoc(doc, qaItems, stats) {
    if (!doc) return;

    var ques = doc.querySelectorAll('.que');
    if (ques && ques.length > 0) {
      ques.forEach(function(que, idx) {
        if (!hasEditableAnswerField(que)) return;

        var qtextEl = que.querySelector('.qtext') || que.querySelector('.formulation');
        var qText = cleanText(qtextEl ? qtextEl.innerText : que.innerText);
        if (!qText) return;

        stats.totalCount++;
        stats.questionSigs.push((que.id || ('q' + idx)) + ':' + qText.slice(0, 48));

        var choiceInputs = Array.prototype.slice.call(
          que.querySelectorAll('.answer input[type="radio"], .answer input[type="checkbox"]')
        ).filter(function(inp) { return !inp.disabled; });

        var choiceLabels = choiceInputs.map(function(inp) {
          return getChoiceLabelText(doc, inp);
        }).filter(Boolean);

        if (choiceLabels.length === 0) {
          var selOpts = que.querySelectorAll('.answer select option');
          selOpts.forEach(function(opt) {
            var ot = cleanText(opt.textContent || '');
            if (ot) choiceLabels.push(ot);
          });
        }

        var qa = findBestQaMatch(qText, qaItems, choiceLabels);
        if (!qa) {
          pushUnmatchedQue(que, qText, stats, idx);
          return;
        }
        stats.matchedCount++;

        var rawAns = String(qa.answer || '').trim();
        var ansParts = rawAns.split('||').map(function(s) { return s.trim(); }).filter(Boolean);
        if (ansParts.length === 0) {
          pushUnmatchedQue(que, qText, stats, idx);
          return;
        }

        var didAnswer = false;

        if (choiceInputs.length > 0) {
          var isRadio = (choiceInputs[0].getAttribute('type') || '').toLowerCase() === 'radio';
          if (isRadio) {
            var bestInp = null;
            var bestScore = 0;
            choiceInputs.forEach(function(inp) {
              var labelText = getChoiceLabelText(doc, inp);
              var sc = scoreAnswerMatch(labelText, ansParts);
              if (sc > bestScore) {
                bestScore = sc;
                bestInp = inp;
              }
            });
            if (!bestInp && choiceInputs.length >= 2 && choiceInputs.length <= 6 && ansParts.length === 1) {
              var singleLetter = normAns(ansParts[0]).match(/^([a-e])$/);
              if (singleLetter) {
                var letterIdx = singleLetter[1].charCodeAt(0) - 97;
                if (letterIdx >= 0 && letterIdx < choiceInputs.length) {
                  bestInp = choiceInputs[letterIdx];
                }
              }
            }
            if (bestInp) {
              if (!bestInp.checked) {
                bestInp.click();
                if (!bestInp.checked) {
                  bestInp.checked = true;
                  dispatchFieldEvents(bestInp);
                }
                stats.changedCount++;
              }
              didAnswer = true;
            }
          } else {
            choiceInputs.forEach(function(inp) {
              var labelText = getChoiceLabelText(doc, inp);
              if (matchAnswerText(labelText, ansParts)) {
                if (!inp.checked) {
                  inp.click();
                  if (!inp.checked) {
                    inp.checked = true;
                    dispatchFieldEvents(inp);
                  }
                  stats.changedCount++;
                }
                didAnswer = true;
              }
            });
          }
        }

        var selects = que.querySelectorAll('.answer select');
        if (!didAnswer && selects && selects.length > 0) {
          var matchedSelects = 0;
          selects.forEach(function(sel, sIdx) {
            if (sel.disabled) return;
            var target = ansParts[sIdx] || ansParts[0] || rawAns;
            var bestOptIdx = -1;
            var bestOptScore = 0;
            for (var o = 0; o < sel.options.length; o++) {
              var optScore = scoreAnswerMatch(sel.options[o].textContent || '', [target]);
              if (optScore > bestOptScore) {
                bestOptScore = optScore;
                bestOptIdx = o;
              }
            }
            if (bestOptIdx >= 0) {
              if (sel.selectedIndex !== bestOptIdx) {
                sel.selectedIndex = bestOptIdx;
                dispatchFieldEvents(sel);
                stats.changedCount++;
              }
              matchedSelects++;
            }
          });
          if (matchedSelects > 0) {
            didAnswer = true;
          }
        }

        if (!didAnswer) {
          var textInputs = que.querySelectorAll('.answer input[type="text"], .answer input[type="number"], .answer input:not([type]), .answer textarea:not([readonly])');
          var tIdx = 0;
          textInputs.forEach(function(inp) {
            var typeAttr = (inp.getAttribute('type') || 'text').toLowerCase();
            var nameAttr = inp.getAttribute('name') || '';
            if (typeAttr === 'hidden' || nameAttr.indexOf(':sequencecheck') !== -1 || inp.disabled || inp.readOnly) return;
            var val = ansParts[tIdx] || rawAns;
            tIdx++;
            if (inp.value !== val) {
              inp.value = val;
              dispatchFieldEvents(inp);
              stats.changedCount++;
            }
            didAnswer = true;
          });
        }

        if (!didAnswer) {
          var atto = que.querySelector('.answer .editor_atto_content[contenteditable="true"]');
          if (atto) {
            if (normAns(atto.innerText) !== normAns(rawAns)) {
              atto.innerText = rawAns;
              dispatchFieldEvents(atto);
              stats.changedCount++;
            }
            didAnswer = true;
          }
        }

        if (didAnswer) {
          stats.answeredCount++;
        } else {
          pushUnmatchedQue(que, qText, stats, idx);
        }
      });
      return;
    }

    var h5pQs = doc.querySelectorAll('.h5p-question, .h5p-question-content');
    if (h5pQs && h5pQs.length > 0) {
      h5pQs.forEach(function(el, idx) {
        var textEl = el.querySelector('.h5p-question-introduction') || el;
        var qText = cleanText(textEl.innerText);
        if (!qText) return;

        stats.totalCount++;
        stats.questionSigs.push('h5p' + idx + ':' + qText.slice(0, 48));

        var h5pChoices = el.querySelectorAll('.h5p-answer');
        var qa = findBestQaMatch(qText, qaItems);
        if (!qa) {
          var h5pChoiceTexts = [];
          var seenH5p = {};
          h5pChoices.forEach(function(cEl) {
            var ct = cleanText(cEl.innerText);
            if (ct && !seenH5p[ct]) {
              seenH5p[ct] = true;
              h5pChoiceTexts.push(ct);
            }
          });
          stats.unmatchedQuestions.push({
            id: 'h5p-' + stats.unmatchedQuestions.length + '-' + idx,
            number: String(idx + 1),
            question: qText,
            prompt: '',
            choices: h5pChoiceTexts
          });
          return;
        }
        stats.matchedCount++;

        var rawAns = String(qa.answer || '').trim();
        var ansParts = rawAns.split('||').map(function(s) { return s.trim(); }).filter(Boolean);
        var didAnswer = false;

        h5pChoices.forEach(function(choiceEl) {
          var altText = cleanText(choiceEl.innerText);
          if (matchAnswerText(altText, ansParts)) {
            var isSelected = choiceEl.getAttribute('aria-checked') === 'true' || choiceEl.classList.contains('h5p-selected');
            if (!isSelected) {
              choiceEl.click();
              stats.changedCount++;
            }
            didAnswer = true;
          }
        });

        if (!didAnswer) {
          var h5pInput = el.querySelector('input[type="text"], textarea');
          if (h5pInput && !h5pInput.disabled && !h5pInput.readOnly) {
            if (h5pInput.value !== rawAns) {
              h5pInput.value = rawAns;
              dispatchFieldEvents(h5pInput);
              stats.changedCount++;
            }
            didAnswer = true;
          }
        }

        if (didAnswer) {
          stats.answeredCount++;
        } else {
          var h5pFallbackChoices = [];
          var seenFb = {};
          h5pChoices.forEach(function(cEl) {
            var ct = cleanText(cEl.innerText);
            if (ct && !seenFb[ct]) {
              seenFb[ct] = true;
              h5pFallbackChoices.push(ct);
            }
          });
          stats.unmatchedQuestions.push({
            id: 'h5p-' + stats.unmatchedQuestions.length + '-' + idx,
            number: String(idx + 1),
            question: qText,
            prompt: '',
            choices: h5pFallbackChoices
          });
        }
      });
    }
  }

  var alfaAutoPlayActive = false;
  var alfaQaItems = [];
  var alfaHasQaData = false;
  var alfaNavTimer = null;
  var alfaNavLockedSig = '';
  var alfaNavLockedAt = 0;

  function isElementVisible(el) {
    if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    try {
      return el.getClientRects().length > 0;
    } catch (e) {
      return el.offsetParent !== null;
    }
  }

  function findNextQuizButtonInDoc(doc) {
    if (!doc) return null;
    var direct = doc.querySelector(
      '#mod_quiz-next-nav, .mod_quiz-next-nav, form#responseform input[name="next"], form#responseform button[name="next"], .submitbtns input[name="next"], .submitbtns button[name="next"]'
    );
    if (direct && isElementVisible(direct)) {
      return direct;
    }

    var h5pBtns = doc.querySelectorAll('.h5p-question-next, .h5p-question-finish');
    for (var h = 0; h < h5pBtns.length; h++) {
      if (isElementVisible(h5pBtns[h])) {
        return h5pBtns[h];
      }
    }

    var candidates = doc.querySelectorAll(
      '#responseform .submitbtns input[type="submit"], #responseform .submitbtns button, #region-main .submitbtns input[type="submit"], #region-main .submitbtns button'
    );
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (!isElementVisible(el)) continue;
      var nameAttr = (el.getAttribute('name') || '').toLowerCase();
      if (nameAttr === 'previous' || nameAttr.indexOf('prev') !== -1) continue;
      var label = cleanText(el.value || el.innerText || el.textContent || '').toLowerCase();
      if (!label) continue;
      if (
        label.indexOf('previous') !== -1 ||
        label.indexOf('sebelumnya') !== -1 ||
        label.indexOf('kembali') !== -1 ||
        label.indexOf('return') !== -1 ||
        label.indexOf('submit all') !== -1 ||
        label.indexOf('kirim semua') !== -1
      ) {
        continue;
      }
      if (
        nameAttr === 'next' ||
        label.indexOf('next') !== -1 ||
        label.indexOf('selanjutnya') !== -1 ||
        label.indexOf('berikutnya') !== -1 ||
        label.indexOf('lanjut') !== -1 ||
        label.indexOf('finish attempt') !== -1 ||
        label.indexOf('selesaikan') !== -1 ||
        label.indexOf('selesai') !== -1
      ) {
        return el;
      }
    }
    return null;
  }

  function findNextQuizButtonAcrossFrames() {
    var btn = findNextQuizButtonInDoc(document);
    if (btn) return btn;
    var frames = document.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      try {
        var innerDoc = frames[i].contentDocument || (frames[i].contentWindow && frames[i].contentWindow.document);
        btn = findNextQuizButtonInDoc(innerDoc);
        if (btn) return btn;
      } catch (e) {}
    }
    return null;
  }

  function maybeAdvanceQuiz(stats) {
    if (!alfaAutoPlayActive) return;
    if (window.location.pathname.indexOf('/mod/quiz/summary.php') !== -1) return;
    if (stats.totalCount === 0 || stats.unmatchedQuestions.length > 0 || stats.answeredCount < stats.totalCount) {
      return;
    }

    var pageSig = window.location.pathname + window.location.search + '::' + stats.questionSigs.join('|');
    var now = Date.now();
    if (alfaNavLockedSig === pageSig && (now - alfaNavLockedAt) < 8000) {
      return;
    }

    var previewBtn = findNextQuizButtonAcrossFrames();
    if (!previewBtn) return;

    alfaNavLockedSig = pageSig;
    alfaNavLockedAt = now;
    clearTimeout(alfaNavTimer);

    var delayMs = stats.changedCount > 0 ? 550 : 320;
    alfaNavTimer = setTimeout(function() {
      if (!alfaAutoPlayActive) {
        alfaNavLockedSig = '';
        return;
      }
      var targetBtn = findNextQuizButtonAcrossFrames();
      if (!targetBtn) {
        alfaNavLockedSig = '';
        return;
      }
      if (targetBtn.form) {
        normalizeTargetElement(targetBtn.form);
      }
      var btnLabel = cleanText(targetBtn.value || targetBtn.innerText || targetBtn.textContent || 'Berikutnya');
      var isFinishAttempt = /finish\\s*attempt|selesai/i.test(btnLabel) ||
        Boolean(targetBtn.classList && targetBtn.classList.contains('h5p-question-finish'));

      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({
            type: 'ALFA_AUTO_NAVIGATE',
            label: btnLabel,
            isFinishAttempt: isFinishAttempt
          }, window.location.origin);
        }
      } catch (e) {}

      targetBtn.click();
    }, delayMs);
  }

  function runAutoAnswer(qaItems) {
    var itemsToUse = Array.isArray(qaItems) ? qaItems : alfaQaItems;
    var stats = {
      totalCount: 0,
      matchedCount: 0,
      answeredCount: 0,
      changedCount: 0,
      unmatchedQuestions: [],
      questionSigs: []
    };
    applyAnswerToDoc(document, itemsToUse, stats);
    document.querySelectorAll('iframe').forEach(function(ifr) {
      try {
        var innerDoc = ifr.contentDocument || (ifr.contentWindow && ifr.contentWindow.document);
        if (innerDoc) {
          applyAnswerToDoc(innerDoc, itemsToUse, stats);
        }
      } catch (e) {}
    });
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          type: 'ALFA_AUTO_ANSWER_RESULT',
          totalCount: stats.totalCount,
          matchedCount: stats.matchedCount,
          answeredCount: stats.answeredCount,
          changedCount: stats.changedCount,
          unmatchedQuestions: stats.unmatchedQuestions
        }, window.location.origin);
      }
    } catch (e) {}

    maybeAdvanceQuiz(stats);
  }

  window.addEventListener('message', function(event) {
    if (event.origin !== window.location.origin) return;
    if (!event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'ALFA_RESCAN') {
      ensureTopUnlockStyle();
      allowNativeClipboard(document);
      unlockNestedFrames();
      postState();
      if (alfaAutoPlayActive) {
        runAutoAnswer(alfaQaItems);
      }
    } else if (event.data.type === 'ALFA_AUTO_ANSWER') {
      if (typeof event.data.active === 'boolean') {
        alfaAutoPlayActive = event.data.active;
        if (!alfaAutoPlayActive) {
          clearTimeout(alfaNavTimer);
          alfaNavLockedSig = '';
        }
      }
      if (Array.isArray(event.data.qaItems)) {
        alfaQaItems = event.data.qaItems;
        alfaHasQaData = true;
        rebuildQaIndex(alfaQaItems);
      }
      if (alfaAutoPlayActive) {
        runAutoAnswer(alfaQaItems);
      }
    }
  });

  var scanTimer = null;
  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(function() {
      document.querySelectorAll('a[target], form[target]').forEach(normalizeTargetElement);
      ensureTopUnlockStyle();
      allowNativeClipboard(document);
      unlockNestedFrames();
      postState();
      if (alfaAutoPlayActive) {
        runAutoAnswer(alfaQaItems);
      }
    }, 90);
  }

  document.addEventListener('DOMContentLoaded', function() {
    ensureTopUnlockStyle();
    allowNativeClipboard(document);
    keepNavigationInSameTab(document);
    document.querySelectorAll('a[target], form[target]').forEach(normalizeTargetElement);
    unlockNestedFrames();
    postState();
    if (alfaAutoPlayActive) {
      runAutoAnswer(alfaQaItems);
    }

    if (window.MutationObserver && document.body) {
      var obs = new MutationObserver(scheduleScan);
      obs.observe(document.body, { childList: true, subtree: true });
    }

    document.addEventListener('selectionchange', scheduleScan);
    document.addEventListener('mouseup', scheduleScan);
    document.addEventListener('touchend', scheduleScan);
  });

  window.addEventListener('load', function() {
    ensureTopUnlockStyle();
    allowNativeClipboard(document);
    document.querySelectorAll('a[target], form[target]').forEach(normalizeTargetElement);
    unlockNestedFrames();
    postState();
    if (alfaAutoPlayActive) {
      runAutoAnswer(alfaQaItems);
    }
  });
})();
</script>
`;

function rewriteHtmlBody(html: string, proxyOrigin: string, proxyPrefix: string): string {
  const baseProxy = proxyOrigin ? `${proxyOrigin}${proxyPrefix}` : proxyPrefix;
  const escapedProxy = baseProxy.replace(/\//g, '\\/');
  const escapedTarget = 'https:\\/\\/alfalearning.sat.co.id';
  const escapedTargetHttp = 'http:\\/\\/alfalearning.sat.co.id';

  let out = html
    .replaceAll(TARGET_ORIGIN, baseProxy)
    .replaceAll('http://alfalearning.sat.co.id', baseProxy)
    .replaceAll(escapedTarget, escapedProxy)
    .replaceAll(escapedTargetHttp, escapedProxy)
    .replaceAll('//alfalearning.sat.co.id', proxyPrefix);

  out = out.replace(/\s+on(?:copy|cut|paste|selectstart|contextmenu)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/(-webkit-|-moz-|-ms-)?user-select\s*:\s*none(\s*!important)?/gi, '$1user-select: text$2');
  out = out.replace(/-webkit-touch-callout\s*:\s*none(\s*!important)?/gi, '-webkit-touch-callout: default$1');

  // Force all links/forms (including quizpopup, _blank, _top, _parent) to stay inside the current tab
  out = out.replace(/\btarget\s*=\s*(["'])(?:_blank|_top|_parent|quizpopup)\1/gi, 'target=$1_self$1');

  // Rewrite root-relative attributes like href="/theme/..." -> href="/alfa/s/<id>/theme/..."
  out = out.replace(
    /(\b(?:href|src|action|data-src|poster)\s*=\s*["'])\/(?!\/|alfa(?:\/|$))([^"']*["'])/gi,
    `$1${proxyPrefix}/$2`
  );

  if (/<head\b[^>]*>/i.test(out)) {
    out = out.replace(/<head\b[^>]*>/i, (match) => `${match}\n${HEAD_SHIM}`);
  } else {
    out = `${HEAD_SHIM}\n${out}`;
  }

  return out;
}

function rewriteCssBody(css: string, proxyPrefix: string): string {
  return css
    .replaceAll(TARGET_ORIGIN, proxyPrefix)
    .replaceAll('http://alfalearning.sat.co.id', proxyPrefix)
    .replaceAll('//alfalearning.sat.co.id', proxyPrefix)
    .replace(/url\(\s*(['"]?)\/(?!\/|alfa(?:\/|$))/gi, `url($1${proxyPrefix}/`)
    .replace(/(-webkit-|-moz-|-ms-)?user-select\s*:\s*none(\s*!important)?/gi, '$1user-select: text$2')
    .replace(/-webkit-touch-callout\s*:\s*none(\s*!important)?/gi, '-webkit-touch-callout: default$1');
}

function rewriteJsOrJsonBody(bodyText: string, proxyOrigin: string, proxyPrefix: string): string {
  const baseProxy = proxyOrigin ? `${proxyOrigin}${proxyPrefix}` : proxyPrefix;
  const escapedProxy = baseProxy.replace(/\//g, '\\/');
  return bodyText
    .replaceAll(TARGET_ORIGIN, baseProxy)
    .replaceAll('http://alfalearning.sat.co.id', baseProxy)
    .replaceAll('https:\\/\\/alfalearning.sat.co.id', escapedProxy)
    .replaceAll('http:\\/\\/alfalearning.sat.co.id', escapedProxy)
    .replaceAll('//alfalearning.sat.co.id', proxyPrefix);
}

function parseProxyRouting(req: Request): {rawPath: string; proxyPrefix: string; jarId: string | null} {
  let rawPath = req.originalUrl;
  let proxyPrefix = '/alfa';
  let jarId: string | null = null;

  const sessionMatch = rawPath.match(/^\/alfa\/s\/([a-zA-Z0-9_-]{6,36})(\/.*|\?.*|$)/);
  if (sessionMatch) {
    jarId = sessionMatch[1];
    proxyPrefix = `/alfa/s/${jarId}`;
    rawPath = sessionMatch[2] || '/';
  } else if (rawPath.startsWith('/alfa')) {
    rawPath = rawPath.slice('/alfa'.length) || '/';
  } else if (typeof req.headers.referer === 'string') {
    const refMatch = req.headers.referer.match(/\/alfa\/s\/([a-zA-Z0-9_-]{6,36})/);
    if (refMatch) {
      jarId = refMatch[1];
      proxyPrefix = `/alfa/s/${jarId}`;
    }
  }

  if (!rawPath || rawPath === '') {
    rawPath = '/';
  } else if (!rawPath.startsWith('/') && !rawPath.startsWith('?')) {
    rawPath = '/' + rawPath;
  } else if (rawPath.startsWith('?')) {
    rawPath = '/' + rawPath;
  }

  return {rawPath, proxyPrefix, jarId};
}

async function handleProxy(req: Request, res: Response) {
  try {
    const {rawPath, proxyPrefix, jarId} = parseProxyRouting(req);
    const jar = jarId ? getOrCreateJar(jarId) : null;

    const targetUrl = new URL(rawPath, TARGET_ORIGIN);
    if (targetUrl.origin !== TARGET_ORIGIN) {
      res.status(400).send('Invalid target origin');
      return;
    }

    const upstreamHeaders = new Headers();
    const forwardHeaderKeys = [
      'accept',
      'accept-language',
      'content-type',
      'user-agent',
      'x-requested-with',
      'range',
      'if-modified-since',
      'if-none-match',
      'cache-control',
    ];

    for (const key of forwardHeaderKeys) {
      const val = req.headers[key];
      if (typeof val === 'string' && val.length > 0) {
        upstreamHeaders.set(key, val);
      }
    }

    const combinedCookie = buildCookieHeader(
      typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      jar
    );
    if (combinedCookie) {
      upstreamHeaders.set('cookie', combinedCookie);
    }

    upstreamHeaders.set('host', 'alfalearning.sat.co.id');
    const method = req.method.toUpperCase();
    if (req.headers.origin || (method !== 'GET' && method !== 'HEAD')) {
      upstreamHeaders.set('origin', TARGET_ORIGIN);
    }

    const ref = req.headers.referer;
    if (typeof ref === 'string' && ref.length > 0) {
      try {
        const refUrl = new URL(ref);
        let refPath = refUrl.pathname + refUrl.search;
        refPath = refPath.replace(/^\/alfa(?:\/s\/[a-zA-Z0-9_-]{6,36})?/, '') || '/';
        upstreamHeaders.set('referer', `${TARGET_ORIGIN}${refPath}`);
      } catch {
        upstreamHeaders.set('referer', `${TARGET_ORIGIN}/`);
      }
    } else {
      upstreamHeaders.set('referer', `${TARGET_ORIGIN}/`);
    }

    const hasBody = method !== 'GET' && method !== 'HEAD';
    const rawBody = hasBody && Buffer.isBuffer(req.body) && req.body.length > 0 ? new Uint8Array(req.body) : undefined;

    const upstreamRes = await fetch(targetUrl.toString(), {
      method,
      headers: upstreamHeaders,
      body: rawBody,
      redirect: 'manual',
    });

    const https = isHttpsRequest(req);
    const setCookies = upstreamRes.headers.getSetCookie();
    if (setCookies && setCookies.length > 0) {
      if (jar) {
        updateJarFromSetCookie(jar, setCookies);
      }
      res.setHeader(
        'Set-Cookie',
        setCookies.map((c) => rewriteSetCookie(c, https))
      );
    }

    const locationHeader = upstreamRes.headers.get('location');
    if (locationHeader) {
      res.setHeader('Location', rewriteTargetUrlToProxy(locationHeader, proxyPrefix));
    }

    const skipHeaders = new Set([
      'set-cookie',
      'location',
      'content-encoding',
      'content-length',
      'transfer-encoding',
      'connection',
      'x-frame-options',
      'content-security-policy',
      'content-security-policy-report-only',
      'strict-transport-security',
      'cross-origin-embedder-policy',
      'cross-origin-opener-policy',
      'cross-origin-resource-policy',
    ]);

    upstreamRes.headers.forEach((value, key) => {
      if (!skipHeaders.has(key.toLowerCase())) {
        res.setHeader(key, value);
      }
    });

    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    const proxyOrigin = getProxyOrigin(req);

    if (upstreamRes.status >= 300 && upstreamRes.status < 400 && locationHeader) {
      res.status(upstreamRes.status).end();
      return;
    }

    if (upstreamRes.status === 204 || upstreamRes.status === 304 || method === 'HEAD') {
      res.status(upstreamRes.status).end();
      return;
    }

    if (contentType.includes('text/html')) {
      const html = await upstreamRes.text();
      const rewritten = rewriteHtmlBody(html, proxyOrigin, proxyPrefix);
      res.status(upstreamRes.status).send(rewritten);
      return;
    }

    if (contentType.includes('text/css')) {
      const css = await upstreamRes.text();
      res.status(upstreamRes.status).send(rewriteCssBody(css, proxyPrefix));
      return;
    }

    if (
      contentType.includes('javascript') ||
      contentType.includes('application/json') ||
      contentType.includes('text/plain')
    ) {
      const text = await upstreamRes.text();
      res.status(upstreamRes.status).send(rewriteJsOrJsonBody(text, proxyOrigin, proxyPrefix));
      return;
    }

    const buf = Buffer.from(await upstreamRes.arrayBuffer());
    res.status(upstreamRes.status).send(buf);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Upstream request failed';
    res.status(502).send(`
      <!doctype html>
      <html lang="id">
        <head><meta charset="utf-8"><title>Koneksi Terputus</title></head>
        <body style="font-family:system-ui,sans-serif;padding:32px;max-width:560px;margin:40px auto;color:#0f172a;">
          <h2 style="margin:0 0 8px;">Tidak dapat menjangkau alfalearning.sat.co.id</h2>
          <p style="color:#475569;line-height:1.6;">Server tujuan sedang tidak merespons (${message.replace(/[<>&]/g, '')}).</p>
          <button onclick="window.location.reload()" style="padding:10px 18px;background:#0f4c81;color:#fff;border:0;border-radius:8px;cursor:pointer;font-weight:600;">Muat Ulang</button>
        </body>
      </html>
    `);
  }
}

async function startServer() {
  const app = express();
  app.set('trust proxy', true);

  app.use('/alfa', express.raw({type: '*/*', limit: '25mb'}), handleProxy);

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ok: true, target: TARGET_ORIGIN});
  });

  // --- Tampermonkey Userscript endpoint (replaces Firebase client storage) ---
  app.get('/alfalearning-banksoal.user.js', (req: Request, res: Response) => {
    const origin = getProxyOrigin(req);
    const script = generateTampermonkeyUserscript(origin);
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Disposition', 'inline; filename="alfalearning-banksoal.user.js"');
    res.send(script);
  });

  // --- Independent Admin Auth API (replaces Firebase Auth) ---
  app.get('/api/admin/status', async (req: Request, res: Response) => {
    const cfg = getAdminAuthConfigStatus();
    const admin = await verifyAdminAuthHeader(req.headers.authorization);
    res.json({
      configured: cfg.configured,
      source: cfg.source,
      authenticated: Boolean(admin),
    });
  });

  app.post('/api/admin/setup', express.json({limit: '16kb'}), (req: Request, res: Response) => {
    const clientKey = req.ip || 'unknown';
    if (!checkAdminRateLimit(clientKey)) {
      res.status(429).json({error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.'});
      return;
    }
    const body = req.body as {passcode?: unknown} | null;
    if (!body || typeof body.passcode !== 'string') {
      res.status(400).json({error: 'Sandi Admin wajib diisi.'});
      return;
    }
    const result = claimInitialAdminPasscode(body.passcode);
    if (!result.ok) {
      recordAdminAuthFailure(clientKey);
      res.status(result.status).json({error: result.error});
      return;
    }
    clearAdminAuthFailures(clientKey);
    res.status(201).json({token: result.token, label: 'Admin'});
  });

  app.post('/api/admin/login', express.json({limit: '16kb'}), (req: Request, res: Response) => {
    const clientKey = req.ip || 'unknown';
    if (!checkAdminRateLimit(clientKey)) {
      res.status(429).json({error: 'Terlalu banyak percobaan gagal. Coba lagi beberapa menit lagi.'});
      return;
    }
    const body = req.body as {passcode?: unknown} | null;
    if (!body || typeof body.passcode !== 'string') {
      res.status(400).json({error: 'Sandi Admin wajib diisi.'});
      return;
    }
    const result = verifyAdminPasscodeLogin(body.passcode);
    if (!result.ok) {
      recordAdminAuthFailure(clientKey);
      res.status(result.status).json({error: result.error});
      return;
    }
    clearAdminAuthFailures(clientKey);
    res.json({token: result.token, label: 'Admin'});
  });

  app.post('/api/admin/logout', (req: Request, res: Response) => {
    revokeAdminAuthHeader(req.headers.authorization);
    res.json({ok: true});
  });

  app.post('/api/admin/change-passcode', express.json({limit: '16kb'}), async (req: Request, res: Response) => {
    const admin = await verifyAdminAuthHeader(req.headers.authorization);
    if (!admin) {
      res.status(401).json({error: 'Sesi Admin telah berakhir. Silakan masuk kembali.'});
      return;
    }
    const clientKey = req.ip || 'unknown';
    if (!checkAdminRateLimit(clientKey)) {
      res.status(429).json({error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.'});
      return;
    }
    const body = req.body as {currentPasscode?: unknown; newPasscode?: unknown} | null;
    if (!body || typeof body.currentPasscode !== 'string' || typeof body.newPasscode !== 'string') {
      res.status(400).json({error: 'Sandi lama dan sandi baru wajib diisi.'});
      return;
    }
    const result = changeAdminPasscode(body.currentPasscode, body.newPasscode);
    if (!result.ok) {
      recordAdminAuthFailure(clientKey);
      res.status(result.status).json({error: result.error});
      return;
    }
    revokeAdminAuthHeader(req.headers.authorization);
    clearAdminAuthFailures(clientKey);
    res.json({token: result.token, label: 'Admin'});
  });

  // --- Bank Soal API (Compact Gzip + Fast Server Matching + Cloud Firestore Compatible) ---
  app.get('/api/qa/stats', async (_req: Request, res: Response) => {
    try {
      res.json(qaBankStore.getStats());
    } catch {
      res.status(500).json({error: 'Gagal memuat statistik Bank Soal.'});
    }
  });

  app.post('/api/qa/match', express.json({limit: '256kb'}), (req: Request, res: Response) => {
    try {
      const body = req.body as {questions?: unknown} | null;
      if (!body || !Array.isArray(body.questions)) {
        res.status(400).json({error: 'Daftar soal tidak valid.'});
        return;
      }
      const normalizedQueries = body.questions
        .filter((q): q is {id?: unknown; question?: unknown} => Boolean(q && typeof q === 'object'))
        .slice(0, 40)
        .map((q, idx) => ({
          id: typeof q.id === 'string' ? q.id : `q-${idx}`,
          question: typeof q.question === 'string' ? q.question.slice(0, 4000) : '',
        }))
        .filter((q) => q.question.trim().length > 0);

      const matches = qaBankStore.matchQuestions(normalizedQueries);
      res.json({matches});
    } catch {
      res.status(500).json({error: 'Gagal mencocokkan Bank Soal.'});
    }
  });

  app.get('/api/qa', async (req: Request, res: Response) => {
    try {
      const admin = await verifyAdminAuthHeader(req.headers.authorization);
      const includeInactive = Boolean(admin);

      // Fast paginated mode when limit/page/q/status is supplied
      if (
        req.query.limit !== undefined ||
        req.query.offset !== undefined ||
        req.query.q !== undefined ||
        req.query.status !== undefined
      ) {
        const limit = Number(req.query.limit) || 50;
        const offset = Number(req.query.offset) || 0;
        const search = typeof req.query.q === 'string' ? req.query.q : '';
        const statusRaw = typeof req.query.status === 'string' ? req.query.status : 'all';
        const status: 'all' | 'active' | 'inactive' =
          statusRaw === 'active' || statusRaw === 'inactive' ? statusRaw : 'all';
        res.json(qaBankStore.listPaginated({includeInactive, search, status, offset, limit}));
        return;
      }

      // Compact gzipped response (keeps 93k+ items ~2.5 MB, safely under Cloud Run's 32 MB limit)
      const gz = qaBankStore.getCompactGzipBuffer(includeInactive);
      const acceptEnc = String(req.headers['accept-encoding'] || '');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      if (acceptEnc.includes('gzip')) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.send(gz);
      } else {
        res.send(zlib.gunzipSync(gz));
      }
    } catch {
      res.status(500).json({error: 'Gagal memuat Bank Soal.'});
    }
  });

  app.post('/api/qa', express.json({limit: '1mb'}), async (req: Request, res: Response) => {
    const admin = await verifyAdminAuthHeader(req.headers.authorization);
    if (!admin) {
      res.status(403).json({error: 'Akses ditolak: hanya Admin yang dapat menambah soal.'});
      return;
    }
    const body = req.body as {
      question?: unknown;
      answer?: unknown;
      choices?: unknown;
      matchMode?: unknown;
      isActive?: unknown;
      sourceUrl?: unknown;
    } | null;
    if (!body || typeof body.question !== 'string' || typeof body.answer !== 'string') {
      res.status(400).json({error: 'Soal dan jawaban wajib diisi.'});
      return;
    }
    try {
      const result = qaBankStore.upsertSingle({
        question: body.question,
        answer: body.answer,
        choices: Array.isArray(body.choices)
          ? body.choices.filter((c): c is string => typeof c === 'string')
          : [],
        matchMode: body.matchMode === 'exact' ? 'exact' : 'smart',
        isActive: body.isActive !== false,
        sourceUrl: typeof body.sourceUrl === 'string' ? body.sourceUrl : '',
        createdBy: admin.uid,
      });
      res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
      res.status(400).json({error: err instanceof Error ? err.message : 'Gagal menyimpan soal.'});
    }
  });

  app.post('/api/qa/bulk', express.json({limit: '50mb'}), async (req: Request, res: Response) => {
    const admin = await verifyAdminAuthHeader(req.headers.authorization);
    if (!admin) {
      res.status(403).json({error: 'Akses ditolak: hanya Admin yang dapat upload massal.'});
      return;
    }
    const body = req.body as {
      rows?: unknown;
      matchMode?: unknown;
      sourceUrl?: unknown;
    } | null;
    if (!body || !Array.isArray(body.rows)) {
      res.status(400).json({error: 'Format daftar soal tidak valid.'});
      return;
    }
    try {
      const result = qaBankStore.upsertBulk({
        rows: body.rows as Array<{
          question?: unknown;
          answer?: unknown;
          choices?: unknown;
          matchMode?: unknown;
          isActive?: unknown;
        }>,
        defaultMatchMode: body.matchMode === 'exact' ? 'exact' : 'smart',
        sourceUrl: typeof body.sourceUrl === 'string' ? body.sourceUrl : '',
        createdBy: admin.uid,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({error: err instanceof Error ? err.message : 'Gagal menyimpan massal.'});
    }
  });

  app.patch('/api/qa/:id', express.json({limit: '1mb'}), async (req: Request, res: Response) => {
    const admin = await verifyAdminAuthHeader(req.headers.authorization);
    if (!admin) {
      res.status(403).json({error: 'Akses ditolak: hanya Admin yang dapat mengubah soal.'});
      return;
    }
    const id = req.params.id || '';
    const body = (req.body || {}) as Record<string, unknown>;
    try {
      const updated = qaBankStore.updateByIdOrPair(id, {
        originalQuestion: body.originalQuestion,
        originalAnswer: body.originalAnswer,
        question: body.question,
        answer: body.answer,
        choices: body.choices,
        matchMode: body.matchMode,
        isActive: body.isActive,
        sourceUrl: body.sourceUrl,
      });
      if (!updated) {
        res.status(404).json({error: 'Soal tidak ditemukan.'});
        return;
      }
      res.json({entry: updated});
    } catch (err) {
      res.status(400).json({error: err instanceof Error ? err.message : 'Gagal mengubah soal.'});
    }
  });

  app.post('/api/qa/delete', express.json({limit: '256kb'}), async (req: Request, res: Response) => {
    const admin = await verifyAdminAuthHeader(req.headers.authorization);
    if (!admin) {
      res.status(403).json({error: 'Akses ditolak: hanya Admin yang dapat menghapus soal.'});
      return;
    }
    const body = (req.body || {}) as {id?: unknown; question?: unknown; answer?: unknown};
    const deleted = qaBankStore.deleteByIdOrPair(
      typeof body.id === 'string' ? body.id : '',
      typeof body.question === 'string' ? body.question : undefined,
      typeof body.answer === 'string' ? body.answer : undefined
    );
    res.json({deleted});
  });

  app.delete('/api/qa/:id', async (req: Request, res: Response) => {
    const admin = await verifyAdminAuthHeader(req.headers.authorization);
    if (!admin) {
      res.status(403).json({error: 'Akses ditolak: hanya Admin yang dapat menghapus soal.'});
      return;
    }
    const deleted = qaBankStore.deleteByIdOrPair(req.params.id || '');
    res.json({deleted});
  });

  app.delete('/api/qa', async (req: Request, res: Response) => {
    const admin = await verifyAdminAuthHeader(req.headers.authorization);
    if (!admin) {
      res.status(403).json({error: 'Akses ditolak: hanya Admin yang dapat menghapus Bank Soal.'});
      return;
    }
    if (req.query.confirm !== 'true') {
      res.status(400).json({error: 'Konfirmasi diperlukan.'});
      return;
    }
    const removed = qaBankStore.clearAll();
    res.json({removed});
  });

  app.post('/api/ai-answer', express.json({limit: '256kb'}), async (req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      res.status(503).json({
        error: 'GEMINI_API_KEY belum tersedia di Settings > Secrets.',
      });
      return;
    }

    const body = req.body as {
      questions?: Array<{
        id?: unknown;
        question?: unknown;
        prompt?: unknown;
        choices?: unknown;
      }>;
    } | null;

    if (!body || !Array.isArray(body.questions) || body.questions.length === 0) {
      res.status(400).json({error: 'Daftar soal tidak valid.'});
      return;
    }

    const sanitized = body.questions.slice(0, 15).map((q, idx) => ({
      id: typeof q?.id === 'string' && q.id.trim() ? q.id.trim().slice(0, 128) : `q-${idx}`,
      question: typeof q?.question === 'string' ? q.question.trim().slice(0, 2500) : '',
      prompt: typeof q?.prompt === 'string' ? q.prompt.trim().slice(0, 500) : '',
      choices: Array.isArray(q?.choices)
        ? q.choices
            .filter((c): c is string => typeof c === 'string')
            .map((c) => c.trim().slice(0, 500))
            .filter(Boolean)
            .slice(0, 12)
        : [],
    })).filter((q) => q.question.length > 0);

    if (sanitized.length === 0) {
      res.status(400).json({error: 'Tidak ada teks soal yang dapat diproses AI.'});
      return;
    }

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: JSON.stringify({questions: sanitized}),
        config: {
          systemInstruction:
            'Kamu adalah asisten kuis yang sangat akurat untuk menjawab soal evaluasi dan pelatihan AlfaLearning. ' +
            'Untuk setiap soal pada array input, berikan jawaban yang paling tepat berdasarkan konteks pertanyaan dan pilihan yang tersedia. ' +
            'Jika field choices tidak kosong: nilai answer HARUS persis menyalin teks pilihan yang benar dari choices (tanpa penjelasan tambahan). ' +
            'Untuk soal mencocokkan (matching) dengan format "[Pilihan: A / B]" pada setiap baris choices, berikan jawaban setiap baris secara berurutan dipisahkan dengan " || " menggunakan teks opsi persis di dalam [Pilihan: ...]. ' +
            'Jika soal pilihan ganda memperbolehkan lebih dari satu jawaban benar, pisahkan tiap pilihan yang benar dengan " || ". ' +
            'Jika choices kosong (isian singkat atau esai), berikan jawaban langsung, singkat, dan tepat tanpa kata pengantar.',
          thinkingConfig: {thinkingLevel: ThinkingLevel.LOW},
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: {
                  type: Type.STRING,
                  description: 'ID soal sesuai input.',
                },
                answer: {
                  type: Type.STRING,
                  description: 'Jawaban paling tepat.',
                },
              },
              required: ['id', 'answer'],
            },
          },
        },
      });

      const rawText = (response.text ?? '[]').trim();
      const parsed = JSON.parse(rawText) as unknown;
      const answers = Array.isArray(parsed)
        ? parsed
            .filter(
              (item): item is {id: string; answer: string} =>
                Boolean(
                  item &&
                    typeof item === 'object' &&
                    typeof (item as Record<string, unknown>).id === 'string' &&
                    typeof (item as Record<string, unknown>).answer === 'string'
                )
            )
            .map((item) => ({
              id: item.id,
              answer: item.answer.trim(),
            }))
            .filter((item) => item.answer.length > 0)
        : [];

      res.json({answers});
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal menghubungi layanan AI.';
      const status =
        msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')
          ? 429
          : msg.includes('403') || msg.includes('PERMISSION_DENIED') || msg.includes('API_KEY_INVALID')
          ? 403
          : 502;
      res.status(status).json({
        error:
          status === 429
            ? 'Kuota Gemini API habis. Periksa paket API di Settings > Secrets.'
            : status === 403
            ? 'API key Gemini tidak valid atau ditolak. Periksa Settings > Secrets.'
            : `Gagal mendapatkan jawaban AI: ${msg}`,
      });
    }
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const p = req.path;
    if (APP_RESERVED_PREFIXES.some((prefix) => p.startsWith(prefix))) {
      next();
      return;
    }

    const isMoodlePath = MOODLE_ROOT_PREFIXES.some((prefix) => p.startsWith(prefix));
    const referer = typeof req.headers.referer === 'string' ? req.headers.referer : '';
    const fromProxy = referer.includes('/alfa');

    if (isMoodlePath || (fromProxy && p !== '/' && p !== '/index.html')) {
      const refMatch = referer.match(/\/alfa\/s\/([a-zA-Z0-9_-]{6,36})/);
      if (
        refMatch &&
        req.method.toUpperCase() === 'GET' &&
        req.headers['sec-fetch-dest'] === 'document'
      ) {
        res.redirect(307, `/alfa/s/${refMatch[1]}${req.originalUrl}`);
        return;
      }
      express.raw({type: '*/*', limit: '25mb'})(req, res, () => {
        void handleProxy(req, res);
      });
      return;
    }

    next();
  });

  const httpServer = http.createServer(app);

  if (!IS_PROD) {
    const {createServer: createViteServer} = await import('vite');
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : {server: httpServer},
        ws: {server: httpServer},
        watch: disableHmr ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
