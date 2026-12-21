// Ustawy Jednolite – automatyczne pobieranie i porównywanie aktów prawnych
// Źródło: API Sejmu (ELI) https://api.sejm.gov.pl/eli
// Uruchamiane codziennie przez GitHub Actions (.github/workflows/aktualizacja.yml)
//
// Dla ustaw: tekst ujednolicony Kancelarii Sejmu (PDF typu "U"),
//   przy pierwszym uruchomieniu także ostatni tekst jednolity (obwieszczenie) jako punkt odniesienia.
// Dla rozporządzeń: ostatni tekst jednolity (obwieszczenie) albo tekst podstawowy (HTML),
//   plus lista rozporządzeń zmieniających z informacją, czy są uwzględnione w tekście.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const API = 'https://api.sejm.gov.pl/eli';
const KEEP_VERSIONS = 15;
const FORMAT = 7;
const SAVE_SOURCES = false;   // true = zapis pobranych PDF/HTML do data/_zrodla (do sprawdzania odczytu)
const FIXTURES = process.env.FIXTURES || '';           // tylko do testów
const TODAY = process.env.TODAY || new Date().toISOString().slice(0, 10);

export const ACTS = JSON.parse(fs.readFileSync(process.env.AKTY || path.join(ROOT, 'akty.json'), 'utf8'));

// ---------------------------------------------------------------- pobieranie
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fixturePath(url) {
  return path.join(FIXTURES, url.replace(API, '').replace(/[^a-zA-Z0-9.]+/g, '_'));
}

async function get(url, kind = 'json') {
  if (FIXTURES) {
    const p = fixturePath(url);
    if (!fs.existsSync(p)) throw new Error('Brak pliku testowego: ' + p);
    const buf = fs.readFileSync(p);
    return kind === 'json' ? JSON.parse(buf.toString('utf8')) : kind === 'text' ? buf.toString('utf8') : buf;
  }
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'UstawyJednolite/1.0 (github.com/slesch-software)' } });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      if (kind === 'json') return await res.json();
      if (kind === 'text') return await res.text();
      return Buffer.from(await res.arrayBuffer());
    } catch (e) { lastErr = e; await sleep(2000 * (i + 1)); }
  }
  throw lastErr;
}

const eliUrl = id => `${API}/acts/${id}`;
const metaOf = id => get(eliUrl(id), 'json');
const fileUrl = (id, type, fileName) => `${API}/acts/${id}/text/${type}/${fileName}`;
const htmlUrl = id => `${API}/acts/${id}/text.html`;
export const isapLink = meta => meta && meta.address
  ? `https://isap.sejm.gov.pl/isap.nsf/DocDetails.xsp?id=${meta.address}`
  : meta ? `https://eli.gov.pl/eli/${meta.ELI || ''}` : '';

function refs(meta, key) {
  const r = (meta.references || {})[key];
  return Array.isArray(r) ? r : [];
}
function cmpEli(a, b) { // DU/2024/1251
  const [, ya, pa] = a.split('/').map(Number); const [, yb, pb] = b.split('/').map(Number);
  return ya - yb || pa - pb;
}
const pubDate = m => (m.promulgation || m.announcementDate || '').slice(0, 10);

// ---------------------------------------------------------------- tekst z PDF i HTML
// PDF czytany z położeniem i wielkością każdego słowa (pdftotext -bbox-layout):
// przypisy na dole strony i odnośniki w tekście są pisane mniejszą czcionką – po tym je rozpoznajemy.
const REF = '\u2060';  // znacznik odnośnika do przypisu w treści
const MARGIN = '\u2061'; // znacznik dopisku z marginesu
export function pdfLayout(buf) {
  const tmp = path.join(os.tmpdir(), 'uj-' + crypto.randomBytes(6).toString('hex'));
  fs.writeFileSync(tmp + '.pdf', buf);
  try {
    execFileSync('pdftotext', ['-enc', 'UTF-8', '-q', '-bbox-layout', tmp + '.pdf', tmp + '.html'], { maxBuffer: 1 << 28 });
    return layoutToText(fs.readFileSync(tmp + '.html', 'utf8'));
  } finally { fs.rmSync(tmp + '.pdf', { force: true }); fs.rmSync(tmp + '.html', { force: true }); }
}
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
const isMarkerTxt = t => /^\d{1,4}\)$/.test(t);

export function layoutToText(xml) {
  const pages = xml.split(/<page\b/).slice(1).map(pg => {
    const lines = []; lines.height = +(/height="([\d.]+)"/.exec(pg)?.[1] || 842);
    for (const lm of pg.matchAll(/<line\b[^>]*>([\s\S]*?)<\/line>/g)) {
      const words = [...lm[1].matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([\s\S]*?)<\/word>/g)]
        .map(w => ({ x0: +w[1], y0: +w[2], x1: +w[3], y1: +w[4], h: +w[4] - +w[2], t: decode(w[5]) }));
      if (!words.length) continue;
      const ln = { words, y0: Math.min(...words.map(w => w.y0)), y1: Math.max(...words.map(w => w.y1)), x0: Math.min(...words.map(w => w.x0)) };
      // tekst wyjustowany z dużymi odstępami bywa pocięty na osobne „wiersze” – sklej te z tej samej linii
      const prev = lines[lines.length - 1];
      if (prev) {
        const hp = median(prev.words.map(w => w.h)), hc = median(words.map(w => w.h));
        const px1 = Math.max(...prev.words.map(w => w.x1));
        if (Math.abs(prev.y0 - ln.y0) < 0.3 * hp && Math.abs(prev.y1 - ln.y1) < 0.3 * hp && Math.abs(hp - hc) < 0.15 * hp && ln.x0 > px1 - 1 && ln.x0 - px1 < 120) {
          prev.words.push(...words); continue;
        }
      }
      lines.push(ln);
    }
    return lines;
  });
  // typowa wysokość słowa w treści
  const cnt = new Map();
  for (const p of pages) for (const l of p) for (const w of l.words) { const k = Math.round(w.h * 2) / 2; cnt.set(k, (cnt.get(k) || 0) + w.t.length); }
  const H = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 12;
  const small = l => median(l.words.map(w => w.h)) < 0.86 * H;
  // numer „N)” w indeksie górnym: mniejszy i podniesiony względem reszty wiersza
  const raised = (w, rest) => {
    if (!rest.length) return false;
    const yb = median(rest.map(x => x.y1)), hm = median(rest.map(x => x.h));
    return isMarkerTxt(w.t) && w.h < 0.95 * hm && w.y1 < yb - 0.15 * hm;
  };
  const lineText = l => {
    let s = '';
    l.words.forEach((w, i) => {
      const sup = i > 0 && raised(w, l.words.filter(x => x !== w));
      s += sup ? REF + w.t : (s ? ' ' : '') + w.t;
    });
    return s.replace(/\s+/g, ' ').trim();
  };
  // główna kolumna tekstu – to, co wystaje poza nią małą czcionką, to dopiski na marginesie
  const xs0 = [], xs1 = [];
  for (const p of pages) for (const l of p) if (!small(l) && l.words.length > 3) { xs0.push(l.x0); xs1.push(Math.max(...l.words.map(w => w.x1))); }
  xs0.sort((a, b) => a - b); xs1.sort((a, b) => a - b);
  const colL = xs0[Math.floor(xs0.length * 0.05)] ?? 0, colR = xs1[Math.floor(xs1.length * 0.95)] ?? 1e9;
  const isMargin = l => small(l) && (Math.max(...l.words.map(w => w.x1)) < colL - 2 || l.x0 > colR + 2);
  const LIST_NO = /^(\d{1,4}[a-z]{0,3}\)|[a-z]{1,3}\)|\d{1,4}[a-z]{0,3}\.)$/;

  const body = []; const footnotes = {}; let cur = null;
  for (const lines0 of pages) {
    let lines1 = lines0.filter(l => !HEADER_RES.some(r => r.test(l.words.map(w => w.t).join(' '))));
    // numer punktu/ustępu stojący w osobnym wierszu – dołącz do wiersza treści na tej samej wysokości
    const gone = new Set();
    for (const m of lines1) {
      if (m.words.length !== 1 || !LIST_NO.test(m.words[0].t)) continue;
      const w = m.words[0];
      let best = null, bd = Infinity;
      for (const t of lines1) {
        if (t === m || gone.has(t) || (t.words.length === 1 && LIST_NO.test(t.words[0].t))) continue;
        if (Math.max(...t.words.map(x => x.x1)) < w.x0) continue;
        const th = median(t.words.map(x => x.h));
        const dy0 = Math.abs(t.y0 - w.y0), dy1 = Math.abs(median(t.words.map(x => x.y1)) - w.y1);
        if (dy0 > 0.6 * th || dy1 > 0.6 * th) continue;
        if (dy0 + dy1 < bd) { bd = dy0 + dy1; best = t; }
      }
      if (best) {
        best.words.push(w); best.words.sort((a, b) => a.x0 - b.x0);
        best.x0 = Math.min(best.x0, w.x0); best.y0 = Math.min(best.y0, w.y0); gone.add(m);
      }
    }
    lines1 = lines1.filter(l => !gone.has(l));
    // dopiski na marginesie: łączymy sąsiednie wiersze w jedną notatkę i wstawiamy ją w miejscu wystąpienia
    const lines = []; let mg = null;
    for (const l of lines1) {
      if (isMargin(l)) { const t = l.words.map(w => w.t).join(' '); if (mg) mg.t += ' ' + t; else { mg = { margin: true, t }; lines.push(mg); } }
      else { mg = null; lines.push(l); }
    }
    const real = lines.filter(l => !l.margin);
    const byY = [...real].sort((a, b) => a.y0 - b.y0);
    const midY = lines0.height * 0.3;   // przypisy zaczynają się poniżej górnej części strony
    const startsNote = l => l.words.length > 1 && raised(l.words[0], l.words.slice(1));
    const txt = l => l.words.map(w => w.t).join(' ');
    // początek strefy przypisów: wiersz zaczynający się od numeru w indeksie górnym, pod którym nie ma już przepisów
    let zoneY = Infinity;
    for (const l of byY) {
      if (l.y0 < midY || !startsNote(l)) continue;
      if (byY.some(x => x.y0 >= l.y0 && UNIT_START_RE.test(txt(x)))) continue;
      zoneY = l.y0; break;
    }
    // ciąg dalszy przypisu z poprzedniej strony: mniejsze wiersze na samym dole
    if (cur != null) {
      let k = byY.filter(l => l.y0 < zoneY - 0.5).length;   // wiersze nad strefą przypisów
      const k0 = k;
      while (k > 0) {
        const l = byY[k - 1];
        if (median(l.words.map(w => w.h)) < 0.95 * H && !UNIT_START_RE.test(txt(l))) k--; else break;
      }
      // musi być oddzielony od treści wyraźną przerwą (kreska oddzielająca przypisy)
      if (k < k0 && byY[k].y0 >= midY) {
        const above = byY.slice(0, k).filter(l => l.y1 <= byY[k].y0 + 1);
        const gap = above.length ? byY[k].y0 - Math.max(...above.map(l => l.y1)) : Infinity;
        if (gap > 1.4 * H) zoneY = byY[k].y0;
      }
    }
    const zone = byY.filter(l => l.y0 >= zoneY - 0.5);
    const zoneSet = new Set(zone);
    for (const l of lines) if (!zoneSet.has(l)) body.push(l.margin ? MARGIN + l.t.replace(/(\p{Ll})- (\p{Ll})/gu, '$1$2') : lineText(l));
    for (const l of zone) {
      if (startsNote(l)) { cur = +l.words[0].t.slice(0, -1); footnotes[cur] = txt({ words: l.words.slice(1) }); }
      else if (cur != null) footnotes[cur] += ' ' + txt(l);
    }
  }
  for (const k in footnotes) footnotes[k] = footnotes[k].replace(/(\p{Ll})- (\p{Ll})/gu, '$1$2').replace(/\s+/g, ' ').trim();
  return { body: body.filter(Boolean), footnotes };
}

function pdfToPages(buf) {
  const tmp = path.join(os.tmpdir(), 'uj-' + crypto.randomBytes(6).toString('hex') + '.pdf');
  fs.writeFileSync(tmp, buf);
  try {
    const txt = execFileSync('pdftotext', ['-enc', 'UTF-8', '-q', tmp, '-'], { maxBuffer: 1 << 28 }).toString('utf8');
    return txt.split('\f').map(p => p.split('\n'));   // \f = nowa strona
  } finally { fs.rmSync(tmp, { force: true }); }
}

const ENT = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '–', mdash: '—', bdquo: '„', rdquo: '”', ldquo: '“', sect: '§', shy: '' };
function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e.toLowerCase()] ?? m;
  });
}
function removeBlocks(html, re) { // usuwa elementy (z zagnieżdżeniem) pasujące do re na znaczniku otwierającym
  let out = html, m;
  const guard = 200;
  for (let n = 0; n < guard && (m = re.exec(out)); n++) {
    const tag = m[1].toLowerCase();
    let depth = 0, i = m.index;
    const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    tagRe.lastIndex = i; let t, end = out.length;
    while ((t = tagRe.exec(out))) { depth += t[1] ? -1 : 1; if (depth === 0) { end = tagRe.lastIndex; break; } }
    out = out.slice(0, i) + '\n' + out.slice(end);
    re.lastIndex = 0;
  }
  return out;
}
export function htmlToLines(html, footnotes = {}) {
  let h = html.replace(/<head[\s\S]*?<\/head>/i, '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
  // przypisy w HTML Sejmu: <a class="gloss-link tooltip"><sup>3)</sup><span class="tooltip-text">treść</span></a>
  h = h.replace(/<a\b[^>]*class="[^"]*gloss-link[^"]*"[^>]*>([\s\S]*?)<\/a>/gi, (m, inner) => {
    const n = /<sup[^>]*>\s*(\d{1,4})\)?\s*<\/sup>/i.exec(inner)?.[1];
    if (!n) return '';
    const t = decode(inner.replace(/<sup[^>]*>[\s\S]*?<\/sup>/i, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (t) footnotes[n] = t;
    return REF + n + ')';
  });
  h = removeBlocks(h, /<(div|section|aside|ol|ul|nav)\b[^>]*class="[^"]*(footnote|przypis|toc|spis|gloss-section)[^"]*"[^>]*>/i);
  h = h.replace(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi, (m, c) => /^\s*\d+\)\s*$/.test(c.replace(/<[^>]+>/g, '')) ? '' : c);
  h = h.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h\d|li|tr|section|article|table|header|footer)>/gi, '\n')
       .replace(/<(p|div|h\d|li|tr|section|article|table)\b[^>]*>/gi, '\n').replace(/<\/t[dh]>/gi, ' ');
  h = decode(h.replace(/<[^>]+>/g, ''));
  return h.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// ---------------------------------------------------------------- przypisy (PDF)
const HEADER_RES = [
  /^©\s*Kancelaria Sejmu/i, /^s\.\s*\d+\s*\/\s*\d+$/, /^\d{4}-\d{2}-\d{2}$/,
  /^Dziennik Ustaw\s*[–—-]\s*\d+\s*[–—-]\s*Poz\.\s*\d+/i, /^[–—-]\s*\d+\s*[–—-]$/, /^Poz\.\s*\d+$/,
  /^Dziennik Ustaw$/i, /^\d+$/,
];
const UNIT_START_RE = /^(Art\.\s*\d+[a-z]*\.|§\s*\d+[a-z]*\.|Rozdział\s+\d+|Oddział\s+\d+|DZIAŁ\s+[IVXLC]+|Załącznik nr)/;

export function splitFootnotes(pages) {
  const footnotes = {}; let expected = 1; const body = [];
  for (const raw of pages) {
    // puste wiersze zostawiamy jako '' – w strefie przypisów oddzielają ich treści
    const lines = raw.map(l => l.replace(/\s+/g, ' ').trim()).filter(l => !HEADER_RES.some(r => r.test(l)));
    let fnAt = -1;
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\d{1,4})\)\s*(.*)$/.exec(lines[i]);
      if (m && +m[1] === expected && /^[A-ZĄĆĘŁŃÓŚŹŻ„"(]/.test(m[2] || 'X')
          && !lines.slice(i + 1).some(l => UNIT_START_RE.test(l))) { fnAt = i; break; }
    }
    if (fnAt < 0) { body.push(...lines.filter(Boolean)); continue; }
    body.push(...lines.slice(0, fnAt).filter(Boolean));
    // strefa przypisów: numery "N)" mogą stać w osobnych wierszach (przed treścią lub na przemian z nią)
    const groups = []; let g = [];
    for (const l of lines.slice(fnAt)) { if (l === '') { if (g.length) groups.push(g), g = []; } else g.push(l); }
    if (g.length) groups.push(g);
    const pending = []; let last = null;
    const addText = t => {
      if (pending.length) { last = pending.shift(); footnotes[last] = t; }
      else if (last) footnotes[last] += ' ' + t;
    };
    for (const grp of groups) {
      let buf = [];
      const flush = () => { if (buf.length) addText(buf.join(' ')); buf = []; };
      for (const l of grp) {
        const m = /^(\d{1,4})\)\s*(.*)$/.exec(l);
        if (m && +m[1] === expected) {
          flush();
          if (m[2]) { last = expected; footnotes[last] = m[2]; pending.length = 0; }
          else pending.push(expected);
          expected++;
        } else if (!buf.length && !pending.length && last && grp.indexOf(l) > 0) footnotes[last] += ' ' + l;
        else buf.push(l);
      }
      flush();
    }
  }
  for (const k in footnotes) footnotes[k] = footnotes[k].replace(/(\p{Ll})- (\p{Ll})/gu, '$1$2').trim();
  return { body, footnotes };
}

const MONTHS = { stycznia: 1, lutego: 2, marca: 3, kwietnia: 4, maja: 5, czerwca: 6, lipca: 7, sierpnia: 8, września: 9, października: 10, listopada: 11, grudnia: 12 };
export function noteDates(text) { // daty wejścia w życie wspomniane w przypisie
  const out = [];
  const re = /(?:wejdzie|wejdą|wchodzi|wchodzą|weszła|weszły|wszedł)\s+w\s+życie\s+z\s+dniem\s+(\d{1,2})\s+(\p{L}+)\s+(\d{4})/giu;
  let m; while ((m = re.exec(text))) {
    const mo = MONTHS[m[2].toLowerCase()];
    if (mo) out.push(`${m[3]}-${String(mo).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`);
  }
  const re2 = /(?:wejdzie|wejdą|wchodzi|wchodzą|weszła|weszły|wszedł|obowiązuje|obowiązują)[^.]{0,40}?\bz\s*(?:dn\.|dniem)\s*(\d{1,2})\.(\d{1,2})\.(\d{4})/giu;
  while ((m = re2.exec(text))) out.push(`${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`);
  return out;
}

// ---------------------------------------------------------------- podział na jednostki
const norm = s => s.replace(/[ \s]+/g, ' ').replace(/[–—‑−]/g, '-').replace(/[„”“"]/g, '"').replace(/\s+([,.;:)])/g, '$1').trim();
// skrót do porównań: bez odstępów, żeby różny podział wierszy w PDF nie dawał fałszywych zmian
const hash = s => crypto.createHash('sha1').update(norm(s).replace(/[\s-]+/g, '')).digest('hex').slice(0, 16);

export function parseLines(lines, { kind, footnotes = {} }) {
  // łączenie przeniesień wyrazów
  const L = [];
  for (let l of lines) {
    l = l.replace(/^[\u2010\u2011]/, '-'); if (L.length) L[L.length - 1] = L[L.length - 1].replace(/[\u2010\u2011\u00ad]$/, '-');
    if (L.length && /\p{L}-$/u.test(L[L.length - 1]) && /^-\p{L}/u.test(l)) L[L.length - 1] += l.slice(1);       // „higieniczno-” / „-sanitarne”
    else if (L.length && /\p{Ll}-$/u.test(L[L.length - 1]) && /^\p{Ll}/u.test(l)) L[L.length - 1] = L[L.length - 1].slice(0, -1) + l;
    else L.push(l);
  }
  // początek załącznika do obwieszczenia (tekst jednolity)
  let start = L.findIndex(l => /^Załącznik do obwieszczenia/i.test(l));
  if (start < 0 && L.slice(0, 5).some(l => /^Obwieszczenie/i.test(l)))   // HTML obwieszczenia: „Załącznik” / „-” / „Rozporządzenie …”
    start = L.findIndex(l => /^Załącznik\s*([-–].*)?$/i.test(l));
  const head = L.slice(0, start < 0 ? Math.min(L.length, 60) : start);
  const basisIdx = L.findIndex(l => /^Opracowano na podstawie/i.test(l));
  let basis = '';
  if (basisIdx >= 0) {
    const b = [];
    for (let i = basisIdx; i < L.length && i < basisIdx + 12; i++) {
      if (i > basisIdx && (/^(USTAWA|ROZPORZĄDZENIE|DZIAŁ|Rozdział|Art\.|§)/.test(L[i]))) break;
      b.push(L[i]);
    }
    basis = b.join(' ').replace(/^Opracowano na podstawie:?\s*/i, '').trim();
  }
  void head;
  if (start < 0) start = 0; else start += 1;

  // „Art. 5a.”, „Art. 87–99. (uchylone)”, „§ 3.”
  const art = kind === 'ustawa'
    ? /^[<\[]?Art\.\s*(\d+[a-z]*(?:\s*[–—-]\s*\d+[a-z]*)?)\.(?:\d{1,4}\))?(?:\s+|$)(.*)$/
    : /^[<\[]?§\s*(\d+[a-z]*(?:\s*[–—-]\s*\d+[a-z]*)?)\.(?:\d{1,4}\))?(?:\s+|$)(.*)$/;
  const zal = /^Załącznik(?:i)?\s+nr\s+(\d+[a-z]*)\b(.*)$/;
  const hd = /^(DZIAŁ\s+[IVXLC]+[A-Za-z]{0,2}|Dział\s+[IVXLC]+[A-Za-z]{0,2}|Rozdział\s+\d+[a-z]*|Oddział\s+\d+[a-z]*)(?:\s+(.*))?$/;
  const paraStart = /^(\d+[a-z]*\.\s|\d+[a-z]*\)\s|[a-z]{1,3}\)\s|[–—-]\s|§\s*\d+[a-z]*\.\s)/;
  const fnRef = /([^\s\d(\/-])(\d{1,4})\)/g;

  const units = []; const seen = new Map(); let cur = null; let inAnnex = false; let pendingHeading = null;
  const push = u => {
    const key = u.id;
    if (seen.has(key)) {
      const prev = units[seen.get(key)];
      const prevLen = (prev.p || []).join(' ').length + (prev.title || '').length;
      if (prevLen < 60) { units[seen.get(key)] = u; return; }   // np. spis treści w HTML
      let k = 2; while (seen.has(key + '-' + k)) k++; u.id = key + '-' + k;
    }
    seen.set(u.id, units.length); units.push(u);
  };
  const begin = u => { cur = u; push(u); };

  for (let i = start; i < L.length; i++) {
    let l = L[i];
    if (l.startsWith(MARGIN)) { // dopisek z marginesu
      const t = l.slice(1).trim();
      if (/^Opracowano na podstawie/i.test(t)) { if (!basis) basis = t.replace(/^Opracowano na podstawie:?\s*/i, ''); }
      else if (cur) (cur.margin ||= []).push(t);
      continue;
    }
    // przypisy w treści
    const refsHere = [];
    l = l.replace(/\u2060(\d{1,4})\)/g, (m, n) => (refsHere.push(n), '')).replace(/\s+/g, ' ').trim();
    l = l.replace(fnRef, (m, pre, n) => footnotes[n] ? (refsHere.push(n), pre) : m);
    if (!l) { if (cur) (cur.refs ||= []).push(...refsHere); continue; }
    if (!cur && !art.test(l) && !hd.test(l) && !zal.test(l)) continue; // przed pierwszym przepisem

    let m;
    if (!inAnnex && (m = hd.exec(l))) {
      const id = 'h-' + m[1].replace(/\s+/g, '-').toLowerCase();
      begin({ t: 'h', id, n: m[1].replace(/\s+/g, ' '), title: (m[2] || '').trim(), p: [] });
      pendingHeading = cur; continue;
    }
    if (!inAnnex && (m = art.exec(l))) {
      pendingHeading = null;
      const n = m[1].replace(/\s*[–—-]\s*/, '–');
      begin({ t: kind === 'ustawa' ? 'art' : 'par', id: (kind === 'ustawa' ? 'art-' : 'par-') + n.replace('–', '-'), n, p: m[2] ? [m[2]] : [], refs: refsHere });
      continue;
    }
    if ((m = zal.exec(l))) {
      inAnnex = true; pendingHeading = null;
      begin({ t: 'zal', id: 'zal-' + m[1], n: m[1], title: m[2].trim(), p: [], refs: refsHere });
      continue;
    }
    if (pendingHeading && pendingHeading === cur) { // tytuł rozdziału w kolejnych wierszach
      pendingHeading.title = (pendingHeading.title ? pendingHeading.title + ' ' : '') + l;
      if (pendingHeading.title.length > 160) pendingHeading = null;
      continue;
    }
    if (!cur) continue;
    (cur.refs ||= []).push(...refsHere);
    if (!cur.p.length || paraStart.test(l)) cur.p.push(l);
    else cur.p[cur.p.length - 1] += ' ' + l;
  }

  // punkty i ustępy zapisane w jednym akapicie (np. w HTML) – rozdziel
  const splitRe = /(?<=[:;])\s+(?=(?:\d+[a-z]*\)|[a-z]{1,2}\)|[–—-])\s)|(?<=[.;:])\s+(?=\d{1,3}[a-z]*\.\s+\p{Lu})/u;
  for (const u of units) if (u.p) u.p = u.p.flatMap(t => t.split(splitRe)).map(t => t.trim()).filter(Boolean);

  for (const u of units) {
    const notes = [...new Set(u.refs || [])].map(n => footnotes[n]).filter(Boolean).concat(u.margin || []);
    delete u.refs; delete u.margin;
    if (notes.length) {
      u.notes = notes;
      const dates = notes.flatMap(noteDates);
      if (dates.length) u.dates = [...new Set(dates)].sort();
    }
    const joined = (u.title || '') + ' ' + u.p.join(' ');
    if (u.t !== 'h' && /^\((uchylony|uchylona|uchylone|uchylonych|pominięty|pominięta|pominięte|pominiętych)\)\.?$/i.test(u.p.join(' ').trim())) u.x = 1;
    u.h = hash(joined);
  }
  return { units: units.filter(u => u.t !== 'h' || u.title || true), basis };
}

// ---------------------------------------------------------------- pobranie tekstu aktu
async function loadText(id, meta, prefer) {
  const texts = meta.texts || [];
  for (const type of prefer) {
    if (type === 'H') {
      if (!meta.textHTML && !texts.some(t => t.type === 'H')) continue;
      const html = await get(htmlUrl(id), 'text');
      if (SAVE_SOURCES) {
        const p = path.join(DATA, '_zrodla', `${id.replace(/\//g, '_')}-H.html`);
        if (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== html) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, html); }
      }
      const footnotes = {};
      return { lines: htmlToLines(html, footnotes), footnotes, type: 'H', file: 'text.html' };
    }
    const t = texts.find(x => x.type === type && /\.pdf$/i.test(x.fileName));
    if (!t) continue;
    const buf = await get(fileUrl(id, type, t.fileName), 'buf');
    if (SAVE_SOURCES) { // kopia pobranego PDF – do sprawdzania poprawności odczytu
      const p = path.join(DATA, '_zrodla', `${id.replace(/\//g, '_')}-${type}.pdf`);
      if (!fs.existsSync(p) || !fs.readFileSync(p).equals(buf)) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); }
    }
    const { body, footnotes } = pdfLayout(buf);
    return { lines: body, footnotes, type, file: t.fileName };
  }
  return null;
}

const TYPE_LABEL = { U: 'tekst ujednolicony (Kancelaria Sejmu)', T: 'tekst jednolity', H: 'tekst HTML', O: 'tekst ogłoszony' };

// ---------------------------------------------------------------- wersje
function readJSON(p, def) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return def; } }
function writeJSON(p, obj) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(obj)); }

export function compareUnits(a, b) { // a = starsza, b = nowsza
  const A = new Map(a.filter(u => u.t !== 'h').map(u => [u.id, u]));
  const B = new Map(b.filter(u => u.t !== 'h').map(u => [u.id, u]));
  const added = [], changed = [], removed = [], repealed = [];
  for (const [id, u] of B) {
    const o = A.get(id);
    if (!o) added.push(id);
    else if (o.h !== u.h) (u.x && !o.x ? repealed : changed).push(id);
  }
  for (const id of A.keys()) if (!B.has(id)) removed.push(id);
  return { added, changed, repealed, removed };
}
const docHash = units => crypto.createHash('sha1').update(units.map(u => u.id + ':' + u.h).join('|')).digest('hex').slice(0, 16);

function saveVersion(act, state, { units, basis, source, date, label }) {
  const dir = path.join(DATA, act.id);
  const vers = state.versions || (state.versions = []);
  const last = vers[vers.length - 1];
  const dh = docHash(units);
  if (last && last.hash === dh) return false;
  if (last) {
    const prev = readJSON(path.join(dir, last.v + '.json'), null);
    if (prev && units.filter(u => u.t !== 'h').length < 0.5 * prev.units.filter(u => u.t !== 'h').length)
      throw new Error(`${act.id}: podejrzanie mało przepisów (${units.length}) – przerywam, nie nadpisuję danych`);
  }
  let v = date; let k = 2;
  while (vers.some(x => x.v === v)) v = `${date}-${k++}`;
  let changes = null;
  if (last) {
    const prev = readJSON(path.join(dir, last.v + '.json'), null);
    if (prev) changes = compareUnits(prev.units, units);
  }
  writeJSON(path.join(dir, v + '.json'), { v, date, label, basis, source, units });
  vers.push({ v, date, label, basis, source, hash: dh, found: TODAY, count: units.filter(u => u.t !== 'h').length, changes });
  while (vers.length > KEEP_VERSIONS) { const old = vers.shift(); fs.rmSync(path.join(dir, old.v + '.json'), { force: true }); }
  return true;
}

// ---------------------------------------------------------------- jeden akt
async function amendmentsOf(meta, basisDate, cache) {
  const list = refs(meta, 'Akty zmieniające')
    .filter(r => !basisDate || !r.date || r.date >= basisDate)
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || cmpEli(b.id, a.id))
    .slice(0, 60);
  const out = [];
  for (const r of list) {
    let c = cache[r.id];
    if (!c) {
      try {
        const m = await metaOf(r.id);
        c = { title: m.title, pub: pubDate(m), url: isapLink(m) };
      } catch { c = { title: r.id, pub: '', url: `https://eli.gov.pl/eli/${r.id}` }; }
      cache[r.id] = c;
    }
    out.push({ id: r.id, ...c, date: r.date || '' });
  }
  return out;
}

async function processAct(act, state, cache) {
  const meta = await metaOf(act.eli);
  state.title = meta.title; state.status = meta.status; state.url = isapLink(meta);
  state.changeDate = meta.changeDate; state.checked = TODAY;

  const tjRefs = refs(meta, 'Inf. o tekście jednolitym').map(r => r.id).sort(cmpEli);
  const lastTj = tjRefs[tjRefs.length - 1] || null;
  let tjMeta = null;
  if (lastTj) { try { tjMeta = await metaOf(lastTj); } catch { tjMeta = null; } }
  state.tj = tjMeta ? { id: lastTj, title: tjMeta.title, pub: pubDate(tjMeta), url: isapLink(tjMeta) } : null;

  const isUstawa = act.kind === 'ustawa';
  const hasU = (meta.texts || []).some(t => t.type === 'U');
  let src, srcId, srcMeta, label, basisDate;

  if (hasU) {
    srcId = act.eli; srcMeta = meta;
    src = await loadText(srcId, meta, ['U']);
    label = 'Tekst ujednolicony';
    basisDate = (meta.changeDate || '').slice(0, 10) || TODAY;
  } else if (tjMeta) {
    srcId = lastTj; srcMeta = tjMeta;
    src = await loadText(srcId, tjMeta, ['H', 'T', 'U', 'O']);
    label = 'Tekst jednolity ' + eliShort(lastTj);
    basisDate = pubDate(tjMeta);
  } else {
    srcId = act.eli; srcMeta = meta;
    src = await loadText(srcId, meta, ['H', 'U', 'T', 'O']);
    label = 'Tekst podstawowy ' + eliShort(act.eli);
    basisDate = pubDate(meta);
  }
  if (!src) throw new Error(`${act.id}: brak tekstu do pobrania`);

  const parsed = parseLines(src.lines, { kind: act.kind, footnotes: src.footnotes });
  if (parsed.units.filter(u => u.t !== 'h').length < 3) throw new Error(`${act.id}: nie udało się podzielić tekstu na przepisy`);

  // punkt odniesienia przy pierwszym uruchomieniu: ostatni tekst jednolity
  if (!(state.versions || []).length && hasU && tjMeta && isUstawa) {
    try {
      const b = await loadText(lastTj, tjMeta, ['T', 'H', 'O']);
      if (b) {
        const bp = parseLines(b.lines, { kind: act.kind, footnotes: b.footnotes });
        if (bp.units.filter(u => u.t !== 'h').length > 0.5 * parsed.units.filter(u => u.t !== 'h').length)
          saveVersion(act, state, { ...bp, date: pubDate(tjMeta), label: 'Tekst jednolity ' + eliShort(lastTj),
            source: { id: lastTj, type: b.type, file: b.file, url: isapLink(tjMeta), desc: TYPE_LABEL[b.type] } });
      }
    } catch (e) { console.warn(`${act.id}: nie udało się pobrać tekstu jednolitego jako punktu odniesienia: ${e.message}`); }
  }

  const changed = saveVersion(act, state, {
    ...parsed, date: hasU ? basisDate : (pubDate(srcMeta) || TODAY), label,
    source: { id: srcId, type: src.type, file: src.file, url: isapLink(srcMeta), desc: TYPE_LABEL[src.type] },
  });

  // akty zmieniające (od ostatniego tekstu jednolitego)
  const since = state.tj ? state.tj.pub : '';
  const am = await amendmentsOf(meta, since, cache);
  const textPub = hasU ? basisDate : pubDate(srcMeta);
  state.amendments = am.map(a => ({ ...a, included: hasU ? (!a.pub || a.pub <= textPub) : (!!a.pub && a.pub <= textPub) }));
  state.textBasis = { date: textPub, kind: hasU ? 'U' : (srcId === act.eli ? 'base' : 'tj') };
  return changed;
}

const eliShort = id => { const [p, y, n] = id.split('/'); return `${p === 'DU' ? 'Dz.U.' : 'M.P.'} ${y} poz. ${n}`; };

// ---------------------------------------------------------------- główna pętla
async function main() {
  const idxPath = path.join(DATA, 'akty.json');
  let idx = readJSON(idxPath, { acts: {} });
  if (idx.format !== FORMAT) { // nowy sposób dzielenia tekstu – stare wersje są nieporównywalne, zaczynamy od nowa
    for (const act of ACTS) fs.rmSync(path.join(DATA, act.id), { recursive: true, force: true });
    idx = { acts: {} };
  }
  idx.format = FORMAT;
  const cache = readJSON(path.join(DATA, 'cache.json'), {});
  const errors = []; const changedActs = [];
  for (const act of ACTS) {
    const state = idx.acts[act.id] || (idx.acts[act.id] = {});
    Object.assign(state, { id: act.id, eli: act.eli, kind: act.kind, short: act.short, icon: act.icon, order: ACTS.indexOf(act) });
    try {
      if (await processAct(act, state, cache)) changedActs.push(act.id);
      state.error = null; state.failCount = 0;
      console.log(`✓ ${act.id}: ${state.versions.length} wersji, ostatnia ${state.versions.at(-1).v}`);
    } catch (e) {
      state.error = String(e.message || e); state.failCount = (state.failCount || 0) + 1;
      errors.push({ id: act.id, msg: state.error, n: state.failCount });
      console.error(`✗ ${act.id}: ${e.stack || e}`);
    }
  }
  for (const id of Object.keys(idx.acts)) if (!ACTS.some(a => a.id === id)) delete idx.acts[id];
  idx.checked = new Date().toISOString();
  writeJSON(idxPath, idx);
  writeJSON(path.join(DATA, 'cache.json'), cache);
  console.log(changedActs.length ? `Nowe wersje: ${changedActs.join(', ')}` : 'Bez zmian w tekstach.');
  // chwilowa niedostępność strony Sejmu nie jest błędem – stare dane zostają; alarm (czerwona akcja + e-mail)
  // dopiero gdy ten sam akt nie da się pobrać 4 razy z rzędu (ok. 2 dni)
  for (const e of errors) console.warn(`! ${e.id}: ${e.msg} (nieudana próba nr ${e.n})`);
  if (errors.some(e => e.n >= 4)) { console.error('Akt nie daje się pobrać od kilku uruchomień – sprawdź.'); process.exitCode = 1; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
