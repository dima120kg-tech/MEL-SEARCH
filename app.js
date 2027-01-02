'use strict';
const $=s=>document.querySelector(s),app=$('#app');
const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
let db,base=null,tab='search',q='',type='',ata='',open=null,status='',pending=null,busy=false;
let fav=[];try{fav=JSON.parse(localStorage.getItem('mel-fav'))||[]}catch(e){}
const key=i=>i.type+'|'+i.ata+'|'+i.num;
const norm=s=>s.toLowerCase().replace(/\s+/g,' ').trim();
const text=i=>[i.num,i.title,...i.vars.map(v=>v.label),...i.remarks,...i.body].join(' ');
const req=r=>new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)});
const done=t=>new Promise((ok,no)=>{t.oncomplete=ok;t.onerror=t.onabort=()=>no(t.error)});
const get=k=>req(db.transaction('kv').objectStore('kv').get(k));
const prep=b=>{if(b)for(const i of b.items){i.hay=norm(text(i));i.th=norm(i.num+' '+i.title)}return b};
const hl=s=>{const h=esc(s);if(!q.trim())return h;return h.replace(new RegExp(esc(q.trim()).replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/\s+/g,'\\s+'),'gi'),'<mark>$&</mark>')};
const badge=c=>/^[ABCDN]$/.test(c)?`<span class="cat ${c}">${c}</span>`:'';
function card(i){
  const n=norm(q),p=n?i.hay.indexOf(n):-1;
  const full=text(i).replace(/\s+/g,' ');
  const sn=p>=0?(p>40?'…':'')+full.slice(Math.max(0,p-40),p+90):i.remarks.join(' ').slice(0,110);
  return `<button class="card" data-k="${esc(key(i))}"><div class="row"><span class="num">${i.type} · ${i.ata?i.ata+'-':''}${esc(i.num)}</span><span>${i.tr?'<span class="cat TR">TR</span>':''}${badge(i.vars[0]?.cat)}</span></div><div class="ttl">${hl(i.title)}</div><div class="sn">${hl(sn)}</div></button>`;
}
function results(){
  const n=norm(q);let r=base.items.filter(i=>(!type||i.type===type)&&(!ata||i.ata===ata)&&(!n||i.hay.includes(n)));
  if(!n&&!ata&&!type)return '<p class="sub">Введите слово, фразу или номер пункта.</p>';
  if(n)r=[...r].sort((a,b)=>b.th.includes(n)-a.th.includes(n));
  return `<p class="sub">Найдено: ${r.length}${r.length>100?' (показаны первые 100)':''}</p>`+r.slice(0,100).map(card).join('');
}
const chips=()=>['','MEL','NEF','CDL','PL'].map(t=>`<button class="chip ${type===t?'on':''}" data-type="${t}">${t||'Все'}</button>`).join('')+(ata?`<button class="chip on" data-ata="">ATA ${ata} ✕</button>`:'');
function flow(lines){
  const out=[];
  for(const l of lines){
    const head=/^(PLACARDS?$|\(O\) ?OPER|\(M\) ?MAIN|OPERATIONAL PROC|MAINTENANCE PROC)/i.test(l),brk=head||/^([•▶▪■\-–]|\(?\w{1,2}\)|\d{1,2}\.|NOTE)/.test(l);
    const prev=out[out.length-1];
    if(prev&&!brk&&!prev.h&&!/[.:;]$/.test(prev.t))prev.t+=' '+l;else out.push({t:l,h:head});
  }
  return out;
}
function section(name,lines){return lines.length?`<div class="sec"><h3>${name}</h3>${flow(lines).map(o=>o.h?`<h3>${esc(o.t)}</h3>`:`<p>${hl(o.t)}</p>`).join('')}</div>`:''}
function detail(i){
  const v=i.vars;
  return `<button class="btn s" data-back>‹ Назад</button><button class="btn s" data-fav>${fav.includes(key(i))?'★ В избранном':'☆ В избранное'}</button>
  <div class="num" style="margin-top:12px">${i.type}${i.ata?' · ATA '+i.ata:''} · ${esc(i.num)} ${i.tr?'<span class="cat TR">TR</span>':''}</div><h1 style="font-size:24px">${hl(i.title)}</h1>
  ${v.map(x=>`<div class="sec">${x.label?`<p>${hl(x.label)}</p>`:''}<div class="grid"><div><b>${badge(x.cat)||'—'}</b><span>Category</span></div><div><b>${esc(x.inst||'—')}</b><span>Installed</span></div><div><b>${esc(x.req||'—')}</b><span>Required</span></div></div></div>`).join('')}
  ${section('REMARKS OR EXCEPTIONS',i.remarks)}${section(i.type==='PL'||i.num.startsWith('APPX')?'СОДЕРЖАНИЕ СТРАНИЦЫ':'PLACARD / PROCEDURES',i.body)}
  <button class="btn" data-page="${i.page}">Оригинал: стр. ${i.pages.join(', ')}</button>`;
}
function render(){
  document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('on',b.dataset.tab===tab));
  if(open){app.innerHTML=detail(open);return}
  if(tab!=='base'&&!base){app.innerHTML='<h1>MEL SEARCH</h1><p class="sub">База ещё не загружена.</p><button class="btn" data-load>Загрузить MEL PDF</button>';tab==='search'&&status&&(app.innerHTML+=`<p>${esc(status)}</p>`);return}
  if(tab==='search')app.innerHTML=`<h1>MEL SEARCH</h1><div class="sub">ATR 72 · ${esc(base.label)}</div><div class="top"><input type="search" id="q" placeholder="Например: ACW" autocorrect="off" autocapitalize="off" value="${esc(q)}"><div class="chips" id="chips">${chips()}</div></div><div id="res">${results()}</div>`;
  if(tab==='ata'){const c={};base.items.forEach(i=>{if(i.ata)c[i.ata]=(c[i.ata]||0)+1});app.innerHTML='<h1>Разделы ATA</h1>'+Object.keys(c).sort().map(a=>`<button class="card row" data-ata="${a}"><b>ATA ${a}</b><span class="meta">${c[a]} ›</span></button>`).join('')}
  if(tab==='fav'){const r=base.items.filter(i=>fav.includes(key(i)));app.innerHTML='<h1>Избранное</h1>'+(r.length?r.map(card).join(''):'<p class="sub">Откройте пункт и нажмите ☆.</p>')}
  if(tab==='base')baseView();
}
async function baseView(){
  const prev=await get('backup');if(tab!=='base'||open)return;
  const info=b=>{const c={};b.items.forEach(i=>c[i.type]=(c[i.type]||0)+1);return `<b>${esc(b.label)}</b><div class="meta">${b.pages} стр. · ${b.items.length} записей · ${Object.entries(c).map(e=>e.join(' ')).join(' · ')}<br>Загружена ${new Date(b.date).toLocaleString('ru')}</div>`};
  app.innerHTML=`<h1>База</h1>${status?`<div class="sec">${esc(status)}</div>`:''}
  ${pending?`<div class="sec"><h3>НОВАЯ РЕВИЗИЯ</h3>${info(pending)}${base&&pending.items.length<base.items.length?'<p>⚠️ Записей меньше, чем в действующей.</p>':''}<button class="btn" data-activate>Активировать</button><button class="btn s" data-discard>Отменить</button></div>`:''}
  <div class="sec"><h3>ДЕЙСТВУЮЩАЯ</h3>${base?info(base):'нет'}</div>${prev?`<div class="sec"><h3>РЕЗЕРВНАЯ</h3>${info(prev)}<button class="btn s" data-restore>Восстановить</button></div>`:''}
  <button class="btn" data-load>Загрузить MEL PDF</button><p class="sub">PDF разбирается на этом устройстве и никуда не отправляется.</p>`;
}
const pdfOpen=buf=>pdfjsLib.getDocument({data:new Uint8Array(buf.slice(0))}).promise;
async function importPdf(f){
  if(busy)return;busy=true;tab='base';open=null;pending=null;
  try{
    const buf=await f.arrayBuffer(),doc=await pdfOpen(buf),pages=[];
    for(let n=1;n<=doc.numPages;n++){
      const t=await(await doc.getPage(n)).getTextContent();
      pages.push(t.items.filter(x=>x.str.trim()).map(x=>({s:x.str,x:x.transform[4],y:x.transform[5],w:x.width})));
      if(n%10===0){status=`Читаю страницу ${n} из ${doc.numPages}…`;render()}
    }
    const {items,stats}=MEL.parse(pages);
    if(!items.some(i=>i.type==='MEL'))throw new Error('пункты MEL не найдены, формат документа не распознан');
    pending={label:f.name.replace(/\.pdf$/i,''),date:Date.now(),pages:doc.numPages,items,pdf:buf};
    status='Проверьте и активируйте.'+(stats.empty.length?' Страницы без текста: '+stats.empty.join(', '):'')+(stats.uncoded.length?' Без кода страницы: '+stats.uncoded.join(', '):'');
    doc.destroy();
  }catch(e){status='Ошибка: '+e.message}
  busy=false;render();
}
async function swap(next,old){
  try{const t=db.transaction('kv','readwrite'),s=t.objectStore('kv');if(old)s.put(old,'backup');s.put(next,'active');await done(t);
    base=prep(await get('active'));pending=null;status='Активна: '+base.label;navigator.storage?.persist?.();
  }catch(e){status='Не сохранено: '+e.message}
  render();
}
let vdoc,vpage,zoom=1,task;
async function draw(){
  const page=await vdoc.getPage(vpage),stage=$('#stage'),w=stage.clientWidth*zoom;
  const s=w/page.getViewport({scale:1}).width,vp=page.getViewport({scale:s*Math.min(devicePixelRatio,2.5)});
  const c=document.createElement('canvas');c.width=vp.width;c.height=vp.height;c.style.width=w+'px';
  task?.cancel();task=page.render({canvasContext:c.getContext('2d'),viewport:vp});
  try{await task.promise}catch(e){return}
  stage.replaceChildren(c);$('#vt').textContent=vpage+' / '+vdoc.numPages;
}
document.addEventListener('click',async e=>{
  const b=e.target.closest('button');if(!b)return;const d=b.dataset;
  if(d.tab){tab=d.tab;open=null;render()}
  else if(d.type!==undefined){type=d.type;render()}
  else if(d.ata!==undefined){ata=d.ata;tab='search';q='';type='';render();scrollTo(0,0)}
  else if(d.k){open=base.items.find(i=>key(i)===d.k);b.blur();app.dataset.y=scrollY;render();scrollTo(0,0)}
  else if('back'in d){open=null;render();scrollTo(0,+app.dataset.y||0)}
  else if('fav'in d){const k=key(open);fav=fav.includes(k)?fav.filter(x=>x!==k):[...fav,k];try{localStorage.setItem('mel-fav',JSON.stringify(fav))}catch(e){}render()}
  else if('load'in d)$('#file').click();
  else if('activate'in d)swap(pending,base&&await get('active'));
  else if('discard'in d){pending=null;status='';render()}
  else if('restore'in d){if(confirm('Вернуть резервную ревизию?'))swap(await get('backup'),await get('active'))}
  else if(d.page){vpage=+d.page;zoom=1;$('#view').classList.add('on');$('#stage').textContent='Открываю…';vdoc=vdoc||await pdfOpen((await get('active')).pdf);draw()}
  else if(d.v){
    if(d.v==='close'){$('#view').classList.remove('on');vdoc?.destroy();vdoc=null;return}
    if(!vdoc)return;
    if(d.v==='prev')vpage=Math.max(1,vpage-1);if(d.v==='next')vpage=Math.min(vdoc.numPages,vpage+1);if(d.v==='zoom')zoom=zoom>=3?1:zoom+.75;draw();
  }
});
document.addEventListener('input',e=>{if(e.target.id==='q'){q=e.target.value;$('#res').innerHTML=results()}});
$('#file').addEventListener('change',e=>{const f=e.target.files[0];e.target.value='';if(f)importPdf(f)});
(async()=>{
  pdfjsLib.GlobalWorkerOptions.workerSrc='pdf.worker.min.js';
  const r=indexedDB.open('mel-app-v7',1);r.onupgradeneeded=()=>r.result.createObjectStore('kv');db=await req(r);
  base=prep(await get('active'))||null;render();
  navigator.serviceWorker?.register('service-worker.js',{updateViaCache:'none'});
})();
