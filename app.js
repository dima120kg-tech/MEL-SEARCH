'use strict';

/* ============================================================
   MEL SEARCH — offline PWA core v3
   IndexedDB schema:
     revisions { id, aircraft, revLabel, status, originalStatus?, createdAt, installedAt,
                 sha256, pageCount, counts:{mel,nef,cdl}, parseErrors, checkStatus,
                 items, pdfBlobId, fullNumber? }
     blobs     { id, blob }
   Active revision per aircraft resolved by status === 'ACTIVE'.
   ============================================================ */

const DB_NAME = 'mel-search-v1';
const DB_VERSION = 1;
const STORES = { REV: 'revisions', BLOB: 'blobs' };
const AIRCRAFT = ['ATR-72', 'BOEING 737 CL', 'BOEING 737 NG'];

let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((res, rej) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORES.REV)) {
        const s = db.createObjectStore(STORES.REV, { keyPath: 'id' });
        s.createIndex('byAircraft', 'aircraft');
        s.createIndex('byAircraftStatus', ['aircraft', 'status']);
      }
      if (!db.objectStoreNames.contains(STORES.BLOB)) {
        db.createObjectStore(STORES.BLOB, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
  return dbPromise;
}
async function tx(store, mode) { const db = await openDB(); return db.transaction(store, mode).objectStore(store); }
function reqP(req) { return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); }); }
async function putRecord(store, rec) { const s = await tx(store, 'readwrite'); await reqP(s.put(rec)); }
async function getRecord(store, id) { const s = await tx(store, 'readonly'); return reqP(s.get(id)); }
async function deleteRecord(store, id) { const s = await tx(store, 'readwrite'); await reqP(s.delete(id)); }
async function getRevisionsByAircraft(aircraft) { const s = await tx(STORES.REV, 'readonly'); return reqP(s.index('byAircraft').getAll(aircraft)); }
async function getActiveRevision(aircraft) { const s = await tx(STORES.REV, 'readonly'); return reqP(s.index('byAircraftStatus').get([aircraft, 'ACTIVE'])); }
async function getAllRevisions() { const s = await tx(STORES.REV, 'readonly'); return reqP(s.getAll()); }

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
function showView(id) { $$('.view').forEach(v => v.classList.toggle('active', v.id === id)); }
function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function highlight(text, query) {
  if (!query) return escapeHtml(text);
  const esc = escapeHtml(text);
  const q = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return esc.replace(new RegExp(q, 'gi'), m => '<mark>' + m + '</mark>');
}
let currentAircraft = null;
let currentRevision = null;
let currentItems = [];

async function sha256Hex(arrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', arrayBuffer);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function ensurePdfJs() {
  if (!window.pdfjsLib) throw new Error('PDF.js not loaded (vendor/pdf.min.js missing)');
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
}
async function extractPdfPages(arrayBuffer, onProgress) {
  ensurePdfJs();
  const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const pageCount = pdf.numPages;
  const pages = [];
  let parseErrors = 0;
  for (let i = 1; i <= pageCount; i++) {
    try {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      const items = tc.items.filter(it => it.str && it.str.length);
      const lines = [];
      let lastY = null, buf = [];
      const tol = 2;
      for (const it of items) {
        const y = it.transform[5];
        if (lastY === null || Math.abs(y - lastY) <= tol) { buf.push(it.str); }
        else { lines.push(buf.join(' ')); buf = [it.str]; }
        lastY = y;
      }
      if (buf.length) lines.push(buf.join(' '));
      pages.push({ page: i, text: lines.join('\n') });
    } catch (err) { parseErrors++; pages.push({ page: i, text: '' }); }
    if (onProgress) onProgress(i, pageCount);
  }
  return { pages, pageCount, parseErrors };
}

/* ---------- Parser v5 ----------
   Key rules:
   - ATA tracked from "ATA NN ..." header, stored separately from item number.
   - Item number kept as in document ("50-1"), NOT prefixed with ATA.
   - Same number seen again on later pages (table header repeat, item continuation)
     => extend existing item, do NOT create duplicate. Page = first occurrence.
   - Page header/footer lines filtered out so they never become item text.
   - Section markers only from first 3 non-empty lines of a page.
   - LEP/TOC pages skipped (S0-LEP-N, S1-21-N codes, dots, titles).
   ------------------------------------ */
const TOC_DOTS_RE   = /\.{3,}\s*\d+\s*$/;
const TOC_TITLE_RE  = /TABLE\s+OF\s+CONTENTS|LIST\s+OF\s+EFFECTIVE\s+PAGES|RECORD\s+OF\s+REVISIONS/i;
const LEP_TITLE_RE  = /LIST\s+OF\s+EFFECTIVE\s+PAGES/i;
const PAGE_CODE_RE  = /\bS\d+-[A-Z0-9]+-\d+\b/;
const SECTION_HEAD  = {
  mel: /SECTION\s*2\b|MASTER\s+EQUIPMENT\s+LIST/i,
  cdl: /SECTION\s*3\b|CONFIGURATION\s+DEVIATION\s+LIST/i,
  nef: /NON\s*ESSENTIAL\s*FURNISHINGS?/i
};
const ATA_HEADER_RE  = /^\s*ATA\s+(\d{2})\b.*$/i;
const ITEM_ROW_RE    = /^\s*(\d{1,3}-\d{1,3}[a-z]?(?:-\d{1,3})?)\s+(.{2,})$/;
const CAT_NUM_ROW_RE = /^\s*([ABCD])\s+(\d{1,2}|-)\s+(\d{1,2}|-)\s*$/;
const CAT_ALONE_RE   = /^\s*([ABCD])\s*$/;
const NUM_ALONE_RE   = /^\s*(\d{1,2}|-)\s*$/;

/* Lines that appear on every page header/footer of ATR MEL; must not pollute item text */
const PAGE_NOISE_RE = [
  /^\s*UTair\s*$/i,
  /^\s*ATR\s*72\s*$/i,
  /^\s*ATR\s*72-212A\s*$/i,
  /^\s*REVISION\s+\d+\s*$/i,
  /^\s*DATE:\s*\d{2}\.\d{2}\.\d{4}\s*$/i,
  /^\s*PAGE:\s*S\d+-[A-Z0-9]+-\d+\s*$/i,
  /^\s*TR\s*\d+\s*$/i,
  /^\s*Section\s*2\s*$/i,
  /^\s*MEL\s+and\s+\(O\)\s*&\s*\(M\)\s+Procedures\s*$/i,
  /^\s*REPAIR\s+INTERVAL\s*$/i,
  /^\s*NUMBER\s+INSTALLED\s*$/i,
  /^\s*NUMBER\s+REQUIRED\s+FOR\s*$/i,
  /^\s*DISPATCH\s*$/i,
  /^\s*REMARKS\s+OR\s+EXCEPTIONS\s*$/i,
  /^\s*ITEM\s*$/i,
  /^\s*\(O\)\s*$/i,
  /^\s*\(M\)\s*$/i
];
function isPageNoise(line) {
  for (const re of PAGE_NOISE_RE) if (re.test(line)) return true;
  return false;
}

const CYR_TO_LAT = { 'А':'A','В':'B','С':'C','Е':'E','К':'K','М':'M','Н':'H','О':'O','Р':'P','Т':'T','У':'Y','Х':'X' };
function normalizeHomoglyphs(s) {
  return String(s || '').replace(/[АВСЕКМНОРТУХ]/g, ch => CYR_TO_LAT[ch] || ch);
}
function pageHeaderText(txt) {
  const lines = String(txt || '').split('\n').map(l => l.trim()).filter(Boolean);
  return lines.slice(0, 3).join(' ');
}
function isTocPage(txt) {
  const lines = String(txt || '').split('\n').filter(l => l.trim());
  if (!lines.length) return false;
  const head = pageHeaderText(txt);
  if (TOC_TITLE_RE.test(head)) return true;
  if (LEP_TITLE_RE.test(head)) return true;
  const dots = lines.filter(l => TOC_DOTS_RE.test(l)).length;
  if (dots >= 5) return true;
  const codes = lines.filter(l => PAGE_CODE_RE.test(l)).length;
  if (codes >= 5) return true;
  return false;
}
function detectSectionFromPage(txt) {
  const t = String(txt || '');
  // Use the document's page identifier, not incidental mentions in body text.
  const m = /\bPage:\s*S2-([A-Z0-9-]+)-(\d+)\b/i.exec(t);
  if (!m) return null;
  const id = m[1].toUpperCase();
  if (id === 'CDL') return 'CDL';
  if (id === 'NEF' || id === 'APPX-NEF') return 'NEF';
  if (/^\d{2}$/.test(id)) return 'MEL';
  return null;
}
function parseItems(pages) {
  const items = [], byKey = new Map();
  let activeSection = null, currentAta = '';
  let current = null, currentNefGroup = '';
  const add = (type, number, title, page, ata, line) => {
    const key = [type, ata || '', number].join('|').toLowerCase();
    let it = byKey.get(key);
    if (!it) {
      it = {type, number, fullNumber: ata ? ata + '-' + number : number, ata: ata || '',
        title: (title || number).trim(), page, textLines: [], category:'', installed:null, required:null,
        remarks:'', placard:'', operational:'', maintenance:''};
      items.push(it); byKey.set(key,it);
    } else if (title && (it.title === it.number || it.title.length < title.length)) {
      it.title = title.trim();
    }
    current = it;
    if (line && it.textLines[it.textLines.length - 1] !== line) it.textLines.push(line);
    return it;
  };
  const append = (it, line) => {
    if (it && line && it.textLines[it.textLines.length - 1] !== line) it.textLines.push(line);
  };
  for (const p of pages) {
    const txt = String(p.text || '').replace(/\u00a0/g, ' ');
    if (!txt.trim() || isTocPage(txt)) { current = null; continue; }
    const detected = detectSectionFromPage(txt);
    if (!detected) { current = null; continue; } // Section 1/front matter is never indexed.
    if (activeSection !== detected) { current = null; currentAta = ''; currentNefGroup = ''; }
    activeSection = detected;
    const pageCode = /\bPage:\s*S2-([A-Z0-9-]+)-(\d+)\b/i.exec(txt);
    if (pageCode && /^\d{2}$/.test(pageCode[1])) currentAta = pageCode[1];
    const lines = txt.split(/\n/).map(x => x.replace(/[\t ]+/g,' ').trim()).filter(Boolean);
    for (let i=0; i<lines.length; i++) {
      let line = lines[i];
      if (isPageNoise(line) || /^(?:Revision\s+\d+|Date:|Page:|ATR\s*72|UTair)$/i.test(line)) continue;
      if (/^(?:Section\s*2|MEL\s+and\s+\(O\)|REPAIR\s+INTERVAL|NUMBER\s+INSTALLED|NUMBER\s+REQUIRED|DISPATCH|REMARKS\s+OR\s+EXCEPTIONS|ITEM)\b/i.test(line)) continue;
      const ataM = /\bATA\s*(\d{2})\b/i.exec(line);
      if (ataM) currentAta = ataM[1];
      if (activeSection === 'MEL') {
        // Item row: the identifier is at the left edge; metadata columns may
        // follow the title on the same extracted line or on the next line.
        let m = /^\s*(\d{1,3}(?:-\d{1,3}){1,3}[a-z]?)\s*(.*)$/i.exec(line);
        if (m) {
          let number=m[1], rest=(m[2]||'').trim();
          if (!rest && i+1<lines.length && !/^\d{1,3}-\d{1,3}/.test(lines[i+1])) rest=lines[++i];
          const cm=/\s+([ABCD])\s+(-|\d{1,2})\s+(-|\d{1,2})(?=\s|$)/.exec(rest);
          let title=cm ? rest.slice(0,cm.index).trim() : rest;
          const it=add('MEL',number,title||number,p.page,currentAta,line);
          if(cm){it.category=cm[1];it.installed=cm[2]==='-'?null:cm[2];it.required=cm[3]==='-'?null:cm[3];}
          // If the title wraps onto a following line before the conditions,
          // retain it as part of this item rather than losing it.
          continue;
        }
        if (current && current.type==='MEL') {
          // PDF text extraction often separates the table's Category, Installed
          // and Required cells into individual lines. Read only the immediate
          // table-cell sequence; never infer a missing value.
          if (/^[ABCD]$/.test(line) && !current.category) { current.category=line; continue; }
          if (/^(?:\d{1,2}|-)$/.test(line) && current.category) {
            if (current.installed===null) { current.installed=line==='-'?null:line; continue; }
            if (current.required===null) { current.required=line==='-'?null:line; continue; }
          }
          append(current,line);
        }
      } else if (activeSection === 'NEF') {
        const group=/^(\d{2}-\d{2}-\d{1,2}-\d{1,2})(?:\s+(.+))?$/.exec(line);
        if(group){currentNefGroup=group[1];current=null;continue;}
        const row=/^(\d{1,2}[a-z]?)\s+(.{2,})$/i.exec(line);
        if(row && currentNefGroup){const number=currentNefGroup+'-'+row[1];current=add('NEF',number,row[2],p.page,currentAta,line);continue;}
        if(current && current.type==='NEF') append(current,line);
      } else if (activeSection === 'CDL') {
        const row=/^(\d{1,2})\s*-\s*(.{2,})$/.exec(line);
        if(row){current=add('CDL',row[1],row[2],p.page,currentAta,line);continue;}
        if(current && current.type==='CDL') append(current,line);
      }
    }
  }
  for (const it of items) {
    it.text = [...new Set(it.textLines)].join('\n').replace(/\n{3,}/g,'\n\n').trim();
    delete it.textLines;
    enrichItem(it);
  }
  return items.filter(it=>it.number && it.title && it.text);
}
function enrichItem(it) {
  const t=normalizeHomoglyphs(it.text);
  const placardM=/\bPLACARD\b\s*\n?([\s\S]*?)(?=\n\s*(?:\(O\)|\(M\)|OPERATIONAL|MAINTENANCE|NOTE\b)|$)/i.exec(t);
  if(placardM) it.placard=placardM[1].trim();
  const opM=/\(O\)\s*(?:OPERATIONAL\s+PROCEDURES)?\.?([\s\S]*?)(?=\n\s*\(M\)|$)/i.exec(t);
  if(opM) it.operational=opM[1].trim();
  const mmM=/\(M\)\s*(?:MAINTENANCE\s+PROCEDURES)?\.?([\s\S]*)/i.exec(t);
  if(mmM) it.maintenance=mmM[1].trim();
  const titleAt=it.text.indexOf(it.title);
  const afterTitle=titleAt>=0?it.text.slice(titleAt+it.title.length):it.text;
  const remM=/([\s\S]*?)(?=\n\s*(?:PLACARD|\(O\)|\(M\))\b|$)/i.exec(afterTitle);
  if(remM) it.remarks=remM[1].trim();
}
function normSearch(s) { return String(s||'').toLocaleLowerCase().replace(/\.{2,}/g,' ').replace(/\s+/g,' ').trim(); }
function itemIdentity(it) { return [it.type||'',it.ata||'',it.number||''].join('|').toLowerCase(); }
function searchItems(items,query) {
  const q=normSearch(query); if(!q) return [];
  const seen=new Set(), out=[];
  for(const it of items) {
    const key=itemIdentity(it); if(seen.has(key)) continue;
    // Search only source text belonging to the item; no ATA or generated metadata.
    const hay=normSearch(String(it.text||'').split('\n').filter(line => !isPageNoise(line) && !/^(?:SECTION\s*[123]|ATA\s*\d{2}|MEL\s+and\s+\(O\).*PROCEDURES)$/i.test(line.trim())).join(' '));
    if(hay.includes(q)) { seen.add(key); out.push(it); }
  }
  return out;
}

async function refreshHomeStatuses() {
  for (const ac of AIRCRAFT) {
    const el = document.querySelector('[data-status="' + ac + '"]');
    if (!el) continue;
    const rev = await getActiveRevision(ac).catch(() => null);
    if (rev && Array.isArray(rev.items) && rev.items.length > 0) {
      el.textContent = 'ACTIVE: ' + (rev.revLabel || rev.id) + ' · ' + rev.pageCount + ' pages · ' + rev.items.length + ' items';
    } else {
      el.textContent = 'NO DATABASE LOADED';
    }
  }
}
async function openAircraft(aircraft) {
  currentAircraft = aircraft;
  const rev = await getActiveRevision(aircraft).catch(() => null);
  currentRevision = (rev && Array.isArray(rev.items) && rev.items.length > 0) ? rev : null;
  currentItems = currentRevision ? currentRevision.items : [];
  $('#aircraftLabel').textContent = aircraft;
  $('#revisionAircraft').textContent = aircraft;
  updateRevisionLabel();
  clearSearch();
  showView('searchView');
  $('#uploadStatus').textContent = currentRevision
    ? 'Active revision: ' + (currentRevision.revLabel || currentRevision.id)
    : 'No database loaded. Upload a MEL PDF to begin.';
}
function updateRevisionLabel() {
  const el = $('#revisionLabel');
  if (currentRevision) el.innerHTML = 'ACTIVE REVISION: <b>' + escapeHtml(currentRevision.revLabel || currentRevision.id) + '</b> · ' + currentRevision.pageCount + ' pages · ' + currentItems.length + ' items';
  else el.innerHTML = 'ACTIVE REVISION: <b>NO DATABASE LOADED</b>';
}
function clearSearch() {
  $('#query').value = '';
  $('#resultCount').textContent = '0 RESULTS FOUND';
  $('#results').className = 'empty';
  $('#results').innerHTML = currentRevision ? 'Type a keyword to search.' : 'NO DATABASE LOADED<br><br>Upload the aircraft\'s MEL PDF to begin.';
}
function renderResults(results, query) {
  const box = $('#results');
  $('#resultCount').textContent = results.length + ' RESULT' + (results.length === 1 ? '' : 'S') + ' FOUND';
  if (!results.length) { box.className = 'empty'; box.innerHTML = 'No matches for “' + escapeHtml(query) + '”.'; return; }
  box.className = '';
  box.innerHTML = results.map((it, idx) =>
    '<button class="result" data-idx="' + idx + '">' +
      '<div class="result-top">' +
        '<span><span class="tag ' + it.type + '">' + escapeHtml(it.type) + '</span>' +
        ' · ATA ' + escapeHtml(it.ata || '—') +
        (it.category ? ' · CAT ' + escapeHtml(it.category) : '') + '</span>' +
        '<span>PAGE ' + it.page + '</span>' +
      '</div>' +
      '<h3>' + escapeHtml(it.number) + ' — ' + escapeHtml(it.title) + '</h3>' +
      '<p>' + highlight((it.text || '').slice(0, 400), query) + '</p>' +
    '</button>'
  ).join('');
  box.querySelectorAll('.result').forEach(btn => btn.addEventListener('click', () => showDetail(results[Number(btn.dataset.idx)], query)));
}
function showDetail(it, query) {
  const meta =
    '<div class="detail-meta">' +
      '<div><b>' + escapeHtml(it.type) + '</b> · ATA ' + escapeHtml(it.ata || '—') + ' · ' + escapeHtml(it.number) + '</div>' +
      '<div>' + escapeHtml(it.title) + '</div>' +
      '<div>Page ' + it.page + (it.category ? ' · Category ' + escapeHtml(it.category) : '') + '</div>' +
      (it.installed !== null && it.installed !== undefined ? '<div>Number Installed: ' + escapeHtml(it.installed) + '</div>' : '') +
      (it.required !== null && it.required !== undefined ? '<div>Number Required: ' + escapeHtml(it.required) + '</div>' : '') +
      '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap"><button class="btn secondary" id="openPdfBtn">OPEN ORIGINAL PDF PAGE</button><button class="btn secondary" id="copyTextBtn">COPY TEXT</button><label class="detail-meta">TEXT SIZE <select id="detailSize"><option value="14px">SMALL</option><option value="16px" selected>STANDARD</option><option value="20px">LARGE</option></select></label></div>' +
    '</div>';
  $('#detailContent').className = '';
  $('#detailContent').innerHTML = meta + '<div class="detail" id="detailText">' + highlight(it.text, query) + '</div>' +
    (it.remarks ? '<div class="detail-meta"><b>REMARKS / EXCEPTIONS</b></div><div class="detail">' + highlight(it.remarks,query) + '</div>' : '') +
    (it.placard ? '<div class="detail-meta"><b>PLACARD</b></div><div class="detail">' + highlight(it.placard,query) + '</div>' : '') +
    (it.operational ? '<div class="detail-meta"><b>(O) OPERATIONAL PROCEDURES</b></div><div class="detail">' + highlight(it.operational,query) + '</div>' : '') +
    (it.maintenance ? '<div class="detail-meta"><b>(M) MAINTENANCE PROCEDURES</b></div><div class="detail">' + highlight(it.maintenance,query) + '</div>' : '');
  $('#openPdfBtn').addEventListener('click', () => openPdfPage(it.page));
  $('#copyTextBtn').addEventListener('click', async () => { try { await navigator.clipboard.writeText(it.text || ''); alert('Text copied.'); } catch(e) { alert('Copy is not available in this browser context.'); } });
  $('#detailSize').addEventListener('change', e => { $$('#detailContent .detail').forEach(el => el.style.fontSize=e.target.value); });
  showView('detailView');
}
async function openPdfPage(pageNumber) {
  if (!currentRevision || !currentRevision.pdfBlobId) return alert('No PDF stored for this revision.');
  let rec;
  try { rec = await getRecord(STORES.BLOB, currentRevision.pdfBlobId); } catch (e) { rec = null; }
  if (!rec || !rec.blob) return alert('PDF not available in this revision (likely imported without PDF).');
  const view = $('#pdfView'); const stage = $('#pdfStage');
  $('#pdfViewTitle').textContent = (currentRevision.revLabel || 'PDF') + ' — page ' + pageNumber;
  stage.innerHTML = '<div class="pdferr">Rendering…</div>';
  view.classList.add('show');
  try {
    ensurePdfJs();
    const buf = await rec.blob.arrayBuffer();
    const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
    const page = await pdf.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1.5 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width; canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    stage.innerHTML = ''; stage.appendChild(canvas);
  } catch (e) { stage.innerHTML = '<div class="pdferr">Cannot render page: ' + escapeHtml(e.message) + '</div>'; }
}
function closePdfView() {
  // The PDF is an in-app overlay. Closing it returns to the exact detail card;
  // the search input, results, selected item and scroll position remain intact.
  $('#pdfView').classList.remove('show');
  $('#pdfStage').innerHTML = '';
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('#pdfView')?.classList.contains('show')) closePdfView(); });

async function showRevisions() {
  const list=$('#revisionList'), activeCard=$('#activeRevisionCard');
  if(!currentAircraft){list.textContent='NO AIRCRAFT SELECTED';showView('revisionView');return;}
  const revs=(await getRevisionsByAircraft(currentAircraft).catch(()=>[]))||[];
  const active=revs.find(r=>r.status==='ACTIVE');
  const backups=revs.filter(r=>r.status==='BACKUP').sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));
  const card=r=>'<div class="revitem"><div><b>'+escapeHtml(r.revLabel||r.id)+'</b><small>Uploaded: '+new Date(r.createdAt||0).toLocaleString()+' · '+(r.pageCount||0)+' pages · '+((r.items||[]).length)+' items</small><small>Installed: '+(r.installedAt?new Date(r.installedAt).toLocaleString():'—')+'</small></div><div class="status '+r.status+'">'+r.status+'</div></div>';
  activeCard.className=active?'':'empty'; activeCard.innerHTML=active?card(active):'NO ACTIVE REVISION';
  list.className=backups.length?'':'empty';
  list.innerHTML=backups.length?backups.map(r=>'<div class="revitem"><div><b>'+escapeHtml(r.revLabel||r.id)+'</b><small>Uploaded: '+new Date(r.createdAt||0).toLocaleString()+' · '+(r.pageCount||0)+' pages · '+((r.items||[]).length)+' items</small><small>Installed: '+(r.installedAt?new Date(r.installedAt).toLocaleString():'—')+'</small></div><div><div class="status BACKUP">BACKUP</div><div style="margin-top:8px"><button class="btn secondary" data-restore="'+r.id+'">RESTORE</button> <button class="btn danger" data-delete="'+r.id+'">DELETE</button></div></div></div>').join(''):'NO BACKUP REVISIONS';
  list.querySelectorAll('[data-restore]').forEach(b=>b.addEventListener('click',()=>restoreRevision(b.dataset.restore)));
  list.querySelectorAll('[data-delete]').forEach(b=>b.addEventListener('click',()=>deleteRevision(b.dataset.delete)));
  showView('revisionView');
}
async function setActiveRevisionAtomic(aircraft, targetId) {
  const db=await openDB();
  return new Promise((resolve,reject)=>{
    const t=db.transaction(STORES.REV,'readwrite'), store=t.objectStore(STORES.REV);
    const req=store.index('byAircraft').getAll(aircraft);
    req.onsuccess=()=>{
      const revs=req.result||[], target=revs.find(r=>r.id===targetId);
      if(!target) { t.abort(); reject(new Error('Revision not found')); return; }
      if(!target.pdfBlobId) { t.abort(); reject(new Error('Revision has no linked PDF')); return; }
      for(const r of revs) { r.status=r.id===targetId?'ACTIVE':(r.status==='ACTIVE'?'BACKUP':r.status); store.put(r); }
      target.installedAt=Date.now(); store.put(target);
    };
    req.onerror=()=>{try{t.abort()}catch(e){} reject(req.error)};
    t.oncomplete=resolve; t.onerror=()=>reject(t.error); t.onabort=()=>reject(t.error||new Error('Transaction aborted'));
  });
}
async function restoreRevision(id) {
  if(!confirm('Restore this revision as ACTIVE? Current ACTIVE will become BACKUP.')) return;
  const target=await getRecord(STORES.REV,id);
  if(!target || !target.pdfBlobId) return alert('Revision or linked PDF is missing.');
  const blob=await getRecord(STORES.BLOB,target.pdfBlobId);
  if(!blob || !blob.blob) return alert('Cannot restore: original PDF is missing.');
  try { await setActiveRevisionAtomic(currentAircraft,id); await openAircraft(currentAircraft); await showRevisions(); await refreshHomeStatuses(); }
  catch(e) { alert('Restore failed: '+e.message); }
}
async function deleteRevision(id) {
  if (!confirm('Permanently delete this revision and its stored PDF?')) return;
  const r = await getRecord(STORES.REV, id);
  if (r) { await deleteRecord(STORES.REV,id); if (r.pdfBlobId) { const others=(await getAllRevisions()).filter(x=>x.pdfBlobId===r.pdfBlobId); if(!others.length) await deleteRecord(STORES.BLOB,r.pdfBlobId); } }
  await showRevisions();
  await refreshHomeStatuses();
}
function setProgress(stage, pct) {
  const box = $('#progressBox'); box.classList.add('show');
  $('#progressStage').textContent = stage; $('#progressPct').textContent = pct + '%';
  $('#progressFill').style.width = pct + '%';
}
function hideProgress() { $('#progressBox').classList.remove('show'); }

async function handlePdfUpload(file) {
  if (!currentAircraft) return alert('Select an aircraft first.');
  if (!file) return;
  const uploadStatus = $('#uploadStatus'); const reportBox = $('#reportBox');
  reportBox.classList.remove('show'); uploadStatus.textContent = 'Reading file…';
  let arrayBuffer;
  try { arrayBuffer = await file.arrayBuffer(); } catch (e) { uploadStatus.textContent = 'ERROR: cannot read file.'; return; }
  const sha = await sha256Hex(arrayBuffer);
  const revLabel = prompt('Enter revision label (e.g. "Rev.16 + TR22"):', file.name.replace(/\.pdf$/i, ''));
  if (revLabel === null) { hideProgress(); return; }
  const revId = currentAircraft + '::' + sha.slice(0, 16) + '::' + Date.now();
  const pending = {
    id: revId, aircraft: currentAircraft, revLabel: revLabel || 'Unnamed',
    status: 'PENDING', originalStatus: null, createdAt: Date.now(), installedAt: null,
    sha256: sha, pageCount: 0, counts: { mel: 0, nef: 0, cdl: 0 },
    parseErrors: 0, checkStatus: 'IN PROGRESS', items: [], pdfBlobId: revId + '::pdf'
  };
  try { await putRecord(STORES.BLOB, { id: pending.pdfBlobId, blob: file }); await putRecord(STORES.REV, pending); }
  catch (e) { uploadStatus.textContent = 'ERROR: cannot write to IndexedDB.'; return; }
  setProgress('Extracting text…', 0);
  let pages, pageCount, parseErrors;
  try {
    ({ pages, pageCount, parseErrors } = await extractPdfPages(arrayBuffer, (i, n) => {
      setProgress('Extracting page ' + i + '/' + n + '…', Math.round(i / n * 80));
    }));
  } catch (e) {
    pending.checkStatus = 'FAILED: ' + e.message; await putRecord(STORES.REV, pending);
    uploadStatus.textContent = 'ERROR: PDF extraction failed — ' + e.message; hideProgress(); return;
  }
  setProgress('Parsing MEL structure…', 88);
  let items = [];
  try { items = parseItems(pages); }
  catch (e) {
    pending.checkStatus = 'FAILED: parse error'; await putRecord(STORES.REV, pending);
    uploadStatus.textContent = 'ERROR: parsing failed — ' + e.message; hideProgress(); return;
  }
  const counts = { mel: 0, nef: 0, cdl: 0 };
  for (const it of items) { if (it.type === 'MEL') counts.mel++; else if (it.type === 'NEF') counts.nef++; else if (it.type === 'CDL') counts.cdl++; }
  const active = await getActiveRevision(currentAircraft).catch(() => null);
  let warn = '';
  if (active && active.items && active.items.length > 0) {
    if (items.length < active.items.length) warn = 'WARNING: new revision has ' + items.length + ' items vs previous ' + active.items.length + '. Confirm before activating.';
  }
  pending.pageCount = pageCount; pending.counts = counts; pending.parseErrors = parseErrors; pending.items = items;
  pending.checkStatus = items.length > 0 ? 'OK' : 'FAILED: 0 items parsed';
  await putRecord(STORES.REV, pending);
  setProgress('Done', 100); hideProgress();
  uploadStatus.textContent = 'Processing complete. Review report and confirm activation.';
  reportBox.classList.add('show');
  reportBox.innerHTML =
    '<div><b>Revision:</b> ' + escapeHtml(pending.revLabel) + '</div>' +
    '<div><b>MEL items:</b> ' + counts.mel + ' · <b>NEF items:</b> ' + counts.nef + ' · <b>CDL items:</b> ' + counts.cdl + '</div>' +
    '<div><b>Pages:</b> ' + pageCount + ' · <b>Extraction errors:</b> ' + parseErrors + '</div>' +
    '<div><b>Check status:</b> ' + escapeHtml(pending.checkStatus) + '</div>' +
    (warn ? '<div style="color:var(--orange);margin-top:6px"><b>' + escapeHtml(warn) + '</b></div>' : '') +
    '<div class="btnrow" style="margin-top:10px">' +
      '<button class="btn" id="activateRevBtn" ' + (items.length ? '' : 'disabled') + '>ACTIVATE AS ACTIVE</button>' +
      '<button class="btn danger" id="discardRevBtn">DISCARD</button>' +
    '</div>';
  $('#activateRevBtn').addEventListener('click', () => activateRevision(pending, warn));
  $('#discardRevBtn').addEventListener('click', async () => {
    await deleteRecord(STORES.BLOB, pending.pdfBlobId).catch(() => {});
    await deleteRecord(STORES.REV, pending.id).catch(() => {});
    reportBox.classList.remove('show');
    uploadStatus.textContent = 'Draft revision discarded. Previous ACTIVE remains unchanged.';
  });
}
async function activateRevision(rev,warn) {
  if(warn && !confirm(warn+'\n\nActivate anyway?')) return;
  try {
    const blob=rev.pdfBlobId?await getRecord(STORES.BLOB,rev.pdfBlobId):null;
    if(!blob || !blob.blob) throw new Error('Stored PDF is missing; activation refused.');
    await setActiveRevisionAtomic(currentAircraft,rev.id);
    await openAircraft(currentAircraft); $('#reportBox').classList.remove('show');
    $('#uploadStatus').textContent='Activated: '+rev.revLabel; await refreshHomeStatuses();
  } catch(e) { alert('Activation failed: '+e.message); }
}

/* ---------- Verified backup helpers ---------- */
function arrayBufferToBase64(buf) { let binary=''; const bytes=new Uint8Array(buf), chunk=0x8000; for(let i=0;i<bytes.length;i+=chunk) binary+=String.fromCharCode.apply(null,bytes.subarray(i,i+chunk)); return btoa(binary); }
function base64ToArrayBuffer(b64) { const bin=atob(b64), bytes=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i); return bytes.buffer; }
function validateBackupRevision(r) { return !!(r&&typeof r==='object'&&typeof r.sha256==='string'&&/^[a-f0-9]{64}$/i.test(r.sha256)&&typeof r.pageCount==='number'&&Array.isArray(r.items)&&r.items.every(it=>it&&typeof it.number==='string'&&typeof it.text==='string'&&typeof it.ata==='string'&&['MEL','NEF','CDL'].includes(it.type))); }
async function serializeRevisionWithPdf(r) {
  if(!validateBackupRevision(r)) throw new Error('Invalid revision record: '+(r.revLabel||r.id));
  if(!r.pdfBlobId) throw new Error('Missing PDF link: '+(r.revLabel||r.id));
  const rec=await getRecord(STORES.BLOB,r.pdfBlobId);
  if(!rec||!rec.blob) throw new Error('PDF missing for revision: '+(r.revLabel||r.id));
  const buf=await rec.blob.arrayBuffer(), digest=await sha256Hex(buf);
  if(digest.toLowerCase()!==r.sha256.toLowerCase()) throw new Error('PDF checksum mismatch: '+(r.revLabel||r.id));
  return Object.assign({},r,{pdfBase64:arrayBufferToBase64(buf)});
}
async function downloadJson(payload,name) { const blob=new Blob([JSON.stringify(payload)],{type:'application/json'}), url=URL.createObjectURL(blob), a=document.createElement('a'); a.href=url; a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(url),1500); return blob.size; }
async function exportBackup() {
  if(!currentAircraft) return alert('Select an aircraft first.');
  try { const revs=await getRevisionsByAircraft(currentAircraft); if(!revs.length) return alert('No revisions to export.');
    const payload={format:'MELSEARCH_BACKUP_V2',aircraft:currentAircraft,exportedAt:new Date().toISOString(),revisions:[]};
    for(const r of revs) payload.revisions.push(await serializeRevisionWithPdf(r));
    const size=await downloadJson(payload,'mel-backup-'+currentAircraft.replace(/\s+/g,'_')+'-'+Date.now()+'.json');
    $('#uploadStatus').textContent='Backup exported and verified ('+(size/1048576).toFixed(1)+' MB).';
  } catch(e) { alert('Backup export failed. No incomplete backup was created. '+e.message); }
}
async function validateImportPayload(file) {
  const payload=JSON.parse(await file.text());
  if(!payload||!Array.isArray(payload.revisions)) throw new Error('Backup format not recognized.');
  const checked=[];
  for(const r of payload.revisions) {
    if(!validateBackupRevision(r)||!r.pdfBase64) throw new Error('Backup contains an invalid revision or missing PDF.');
    const buf=base64ToArrayBuffer(r.pdfBase64), digest=await sha256Hex(buf);
    if(digest.toLowerCase()!==r.sha256.toLowerCase()) throw new Error('Checksum mismatch in '+(r.revLabel||r.id));
    checked.push({source:r,blob:new Blob([buf],{type:'application/pdf'})});
  }
  return {payload,checked};
}
async function importBackup(file) {
  if(!currentAircraft||!file) return;
  try {
    const {payload,checked}=await validateImportPayload(file);
    if(payload.aircraft!==currentAircraft) throw new Error('Backup belongs to '+payload.aircraft+'.');
    if(!confirm('Verified '+checked.length+' revision(s). Import as BACKUP? Existing ACTIVE revision will not be changed.')) return;
    const db=await openDB(); const t=db.transaction([STORES.REV,STORES.BLOB],'readwrite'), rs=t.objectStore(STORES.REV), bs=t.objectStore(STORES.BLOB);
    checked.forEach(({source:r,blob},i)=>{ const id=currentAircraft+'::'+r.sha256.slice(0,16)+'::'+(r.createdAt||Date.now())+'::'+i, blobId=id+'::pdf'; const clone=Object.assign({},r,{id,aircraft:currentAircraft,pdfBlobId:blobId,status:'BACKUP',originalStatus:r.status||null}); delete clone.pdfBase64; bs.put({id:blobId,blob}); rs.put(clone); });
    await new Promise((res,rej)=>{t.oncomplete=res;t.onerror=()=>rej(t.error);t.onabort=()=>rej(t.error||new Error('Import transaction aborted'));});
    alert('Verified and imported '+checked.length+' revision(s) as BACKUP.'); await refreshHomeStatuses(); await showRevisions();
  } catch(e) { alert('Import refused. Existing databases were not changed. '+e.message); }
}
async function exportAllDatabases() {
  try { const all=await getAllRevisions(); if(!all.length) return alert('No revisions in any database.');
    const payload={format:'MELSEARCH_BACKUP_V2',exportedAt:new Date().toISOString(),aircraft:AIRCRAFT,revisions:[]};
    for(const r of all) payload.revisions.push(await serializeRevisionWithPdf(r));
    const size=await downloadJson(payload,'mel-all-databases-'+Date.now()+'.json'); $('#uploadStatus').textContent='All databases exported and verified ('+(size/1048576).toFixed(1)+' MB).';
  } catch(e) { alert('Full backup export failed. '+e.message); }
}
async function importAllDatabases(file) {
  if(!file) return;
  try {
    const {payload,checked}=await validateImportPayload(file);
    const valid=checked.filter(x=>AIRCRAFT.includes(x.source.aircraft));
    if(!valid.length) throw new Error('No supported aircraft databases in backup.');
    const choices=valid.map((x,i)=>i+': '+x.source.aircraft+' | '+(x.source.revLabel||x.source.id)+' | '+x.source.status).join('\n');
    const answer=prompt('Select revisions to import by comma-separated numbers.\n'+choices+'\nExample: 0,2');
    if(answer===null) return;
    const indexes=[...new Set(answer.split(',').map(x=>Number(x.trim())).filter(n=>Number.isInteger(n)&&n>=0&&n<valid.length))];
    if(!indexes.length) throw new Error('No valid revisions selected.');
    const selected=indexes.map(i=>valid[i]);
    const activeChoices=selected.map((x,i)=>i+': '+x.source.aircraft+' | '+(x.source.revLabel||x.source.id)).join('\n');
    const activeAnswer=prompt('Optional: enter selected revision number to set ACTIVE for its aircraft. Leave blank to import all as BACKUP.\n'+activeChoices,'');
    const activeIndex=activeAnswer===''? -1 : Number(activeAnswer);
    if(activeAnswer!==''&&(!Number.isInteger(activeIndex)||activeIndex<0||activeIndex>=selected.length)) throw new Error('Invalid ACTIVE selection.');
    if(!confirm('Import '+selected.length+' selected revision(s)? Unselected revisions and aircraft will remain untouched.')) return;
    const db=await openDB(), t=db.transaction([STORES.REV,STORES.BLOB],'readwrite'), rs=t.objectStore(STORES.REV), bs=t.objectStore(STORES.BLOB);
    const existingReq=rs.getAll();
    existingReq.onsuccess=()=>{
      const existing=existingReq.result||[];
      if(activeIndex>=0) { const activeAircraft=selected[activeIndex].source.aircraft; existing.filter(r=>r.aircraft===activeAircraft&&r.status==='ACTIVE').forEach(r=>{r.status='BACKUP';rs.put(r);}); }
      selected.forEach(({source:r,blob},i)=>{ const id=r.aircraft+'::'+r.sha256.slice(0,16)+'::'+(r.createdAt||Date.now())+'::'+Date.now()+'::'+i, blobId=id+'::pdf'; const makeActive=i===activeIndex; const clone=Object.assign({},r,{id,pdfBlobId:blobId,status:makeActive?'ACTIVE':'BACKUP',originalStatus:r.status||null}); delete clone.pdfBase64; bs.put({id:blobId,blob}); rs.put(clone); });
    };
    await new Promise((res,rej)=>{t.oncomplete=res;t.onerror=()=>rej(t.error);t.onabort=()=>rej(t.error||new Error('Import transaction aborted'));});
    alert('Imported '+selected.length+' verified revision(s).'); await refreshHomeStatuses();
  } catch(e) { alert('Import refused. Existing databases were not changed. '+e.message); }
}

async function deleteAircraft() {
  if (!currentAircraft) return;
  if (!confirm('Permanently delete ALL revisions and stored PDFs for ' + currentAircraft + '?')) return;
  const revs = await getRevisionsByAircraft(currentAircraft);
  for (const r of revs) { await deleteRecord(STORES.REV,r.id); if(r.pdfBlobId) { const others=(await getAllRevisions()).filter(x=>x.pdfBlobId===r.pdfBlobId); if(!others.length) await deleteRecord(STORES.BLOB,r.pdfBlobId); } }
  currentRevision = null; currentItems = [];
  updateRevisionLabel(); clearSearch();
  await refreshHomeStatuses(); alert('Database deleted.');
}

document.addEventListener('DOMContentLoaded', async () => {
  await refreshHomeStatuses();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('service-worker.js').catch(() => {});
  $$('.aircraft').forEach(btn => btn.addEventListener('click', () => openAircraft(btn.dataset.aircraft)));
  document.addEventListener('click', (e) => {
    const act = e.target.closest('[data-action]');
    if (!act) return;
    const a = act.dataset.action;
    if (a === 'home') { showView('home'); refreshHomeStatuses(); }
    if (a === 'search') showView('searchView');
    if (a === 'revisions') showRevisions();
    if (a === 'clear') { clearSearch(); $('#query').focus(); }
    if (a === 'closePdf') closePdfView();
  });
  let searchTimer = null;
  $('#query').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      const q = $('#query').value;
      if (!q.trim()) { clearSearch(); return; }
      renderResults(searchItems(currentItems, q), q);
    }, 180);
  });
  $('#uploadPdfBtn').addEventListener('click', () => { if (!currentAircraft) return alert('Select an aircraft first.'); $('#pdfInput').click(); });
  $('#pdfInput').addEventListener('change', async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) await handlePdfUpload(f); });
  $('#exportBackupBtn').addEventListener('click', exportBackup);
  $('#backupInput').addEventListener('change', async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) await importBackup(f); });
});
