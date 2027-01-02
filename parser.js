/* MEL parser: UTair ATR 72 table layout, column positions in PDF points */
(function(G){
const VERSION='7.0';
function rows(items){
  const out=[];
  for(const it of [...items].sort((a,b)=>b.y-a.y)){
    const r=out[out.length-1];
    if(r&&Math.abs(r.y-it.y)<=2.5)r.c.push(it);else out.push({y:it.y,c:[it]});
  }
  for(const r of out){r.c.sort((a,b)=>a.x-b.x);r.x=r.c[0].x;r.t=join(r.c)}
  return out;
}
function join(c){let s='',e=null;for(const i of c){if(e!==null&&i.x-e>1)s+=' ';s+=i.s;e=i.x+i.w}return s.replace(/\s+/g,' ').trim()}
const HEAD=/^(PLACARDS?\b|\(O\)\s*OPER|\(M\)\s*MAIN|OPERATIONAL PROC|MAINTENANCE PROC)/i;
function parse(pages){
  const items=[],map=new Map(),st={uncoded:[],empty:[]};
  let cur=null,body=false,type='',ata='',group='',started=false,lastY=0,titleOpen=false;
  const open=(t,a,num,title,page)=>{
    const k=t+'|'+a+'|'+num;let it=map.get(k);
    if(!it){it={type:t,ata:a,num,title:title||num,page,pages:[page],vars:[],remarks:[],body:[],tr:false};map.set(k,it);items.push(it)}
    return it;
  };
  const addPage=(it,p)=>{if(!it.pages.includes(p))it.pages.push(p)};
  pages.forEach((raw,ix)=>{
    const page=ix+1,R=rows(raw);
    const headTxt=R.filter(r=>r.y>500).map(r=>r.t).join(' ');
    const m=/S([1-9])-(APPX:?-?NEF|NEF|CDL|PL|\d{2})-(\d+)/i.exec(headTxt.replace(/\s/g,''));
    if(m&&+m[1]>=2)started=true;
    if(!started)return;
    if(!raw.length){st.empty.push(page);return}
    const tr=/\bTR ?\d+/.test(headTxt);
    if(m){
      const id=m[2].toUpperCase();
      if(id==='PL'||id.startsWith('APPX')){
        const t=id==='PL'?'PL':'NEF',it=open(t,'',(id==='PL'?'PL-':'APPX-')+m[3],id==='PL'?'Inoperative placards, page '+m[3]:'NEF appendix, page '+m[3],page);
        it.body=R.filter(r=>r.y<505).map(r=>r.t);it.tr=tr;cur=null;type='';return;
      }
      const t=id==='NEF'?'NEF':id==='CDL'?'CDL':'MEL',a=/^\d/.test(id)?id:(t===type?ata:'');
      if(t!==type||(t==='MEL'&&a!==ata)){cur=null;group=''}
      type=t;ata=a;
    }else st.uncoded.push(page);
    let h=R.findIndex(r=>/EXCEPTIONS$/.test(r.t)&&r.y>420);
    const L=h>=0?R.slice(h+1):R.filter(r=>r.y<500);
    lastY=999;let pageHead=false;
    for(let k=0;k+1<L.length;k++){const a=L[k],b=L[k+1];
      if(a.x>=180&&b.x<100&&a.y-b.y<=8&&/^[ABCDАВСN-]$/.test(a.c[0].s.trim())&&/^\d{2}-\d/.test(b.t)){b.c=[...a.c,...b.c].sort((p,q)=>p.x-q.x);b.x=b.c[0].x;b.t=join(b.c);L.splice(k,1)}}
    for(const r of L){
      const col=(a,b)=>join(r.c.filter(i=>i.x>=a&&i.x<b));
      const s=r.t;
      if(type==='CDL'){const a=/^ATA ?(\d{2})/.exec(s);if(a&&r.x<60){ata=a[1];cur=null;continue}}
      if(type==='NEF'&&r.x<60){const g=/^(\d{2}-\d{2}-\d+(?:-\d+)*)/.exec(s);if(g){group=g[1];cur=null;continue}}
      const catX=type==='CDL'?196:182,L0=col(0,catX);
      let cat=type==='CDL'?'':col(182,202).replace(/[АВС]/g,c=>({'А':'A','В':'B','С':'C'}[c])),inst=col(catX===196?196:202,222),req=col(222,241),rem=col(241,999);
      const table=/^([ABCDN]|-)?$/.test(cat)&&/^(\d{1,3}|-|\*)?$/.test(inst)&&/^(\d{1,3}|-|\*)?$/.test(req);
      const data=table&&(cat||inst||req);
      let n=null;
      if(r.x<100){
        if(type==='MEL')n=/^(\d{2}-\d{1,2}(?:-\d{1,2})*[a-z]?)(?![\d-])\s*(.*)$/i.exec(L0);
        else if(type==='CDL')n=/^(\d{1,2}[a-z]?) ?- ?(.*)$/i.exec(L0);
        else if(group)n=/^(\d{1,2}(?:-\d{1,2})?[a-z]?)(?![\d-])\s*([A-Za-z("].*)$/.exec(L0);
        if(n&&!data&&!rem&&(pageHead||(body&&r.x<40)))n=null;
        if(n&&n[2]&&!/^[A-Za-z("“'‘*]/.test(n[2]))n=null;
      }
      if(n){
        const num=type==='NEF'?group+'-'+n[1]:n[1];
        cur=open(type,ata||(type==='NEF'?num.slice(0,2):''),num,n[2],page);
        body=false;titleOpen=true;lastY=r.y;cur.tr=cur.tr||tr;addPage(cur,page);
        if(data)cur.vars.push({label:'',cat,inst,req});
        if(rem)cur.remarks.push(rem);
        continue;
      }
      if(!cur)continue;
      addPage(cur,page);cur.tr=cur.tr||tr;
      if(r.x<60&&HEAD.test(s)){body=true;pageHead=true;titleOpen=false}
      if(body){cur.body.push(s);continue}
      if(!table){cur.remarks.push(s);continue}
      let label=L0;
      if(titleOpen&&label&&!data&&lastY-r.y<=10&&!/^(\(?\d{1,2}\)|[a-z]\)|\d{1,2}\.|[-•▶])/i.test(label)){cur.title+=' '+label;lastY=r.y;label=''}
      else if(label||data)titleOpen=false;
      if(data)cur.vars.push({label,cat,inst,req});
      else if(label)cur.remarks.push('▪ '+label);
      if(rem)cur.remarks.push(rem);
    }
  });
  for(const it of items)if(it.title===it.num){
    let n=it.num,p=null;
    while(!p&&/(-\d+[a-z]?|[a-z])$/i.test(n)){n=/\d[a-z]$/i.test(n)?n.slice(0,-1):n.replace(/-\d+[a-z]?$/i,'');const q=map.get(it.type+'|'+it.ata+'|'+n);if(q&&q.title!==q.num)p=q}
    if(p)it.title=p.title;
  }
  return{items,stats:st};
}
G.MEL={VERSION,parse};
})(typeof module!=='undefined'?module.exports:self);
