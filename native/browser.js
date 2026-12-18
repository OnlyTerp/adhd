// Explicit native adapter for the shared Studio shell.
let contentVersion=null,contentRequest=null,sourceCursor=0,historyCursor=0;
let evidenceRetry=null,loadedRevisions=[],loadedSources=[];
let pollCountdownTimer=null,diffMode='line',diffSelectionInitialized=false;
const renderedSections=new Map();
let searchTimer=null,searchRecordType='';
const MAX_EVIDENCE_FILES=4,MAX_EVIDENCE_FILE_BYTES=5*1024*1024;
const ALLOWED_EVIDENCE_IMAGE_TYPES=new Set(['image/png','image/jpeg','image/webp']);
const nativeTerminal=new Set(['completed','stopped','failed','interrupted','limited','blocked','recording_failed','restored']);
const toneOf=state=>['running','starting','admitted'].includes(state)?'live':['paused','pausing','limited','blocked','interrupted','stopped'].includes(state)?'warn':['failed','recording_failed'].includes(state)?'bad':state==='completed'?'ok':'idle';
const clockText=sec=>{sec=Math.max(0,Math.floor(sec));const h=Math.floor(sec/3600),m=Math.floor(sec%3600/60),x=sec%60;return (h?h+':'+String(m).padStart(2,'0'):String(m).padStart(2,'0'))+':'+String(x).padStart(2,'0');};
document.body.classList.add('is-loading');
let catalogModels=[],catalogBackends=[];
const stateNames={running:'Researching',starting:'Starting',admitted:'Starting',paused:'Paused',pausing:'Pausing after this round',completed:'Complete',stopped:'Stopped',failed:'Failed',interrupted:'Interrupted',limited:'Round limit reached',blocked:'Needs evidence',recording_failed:'Recording failed',restored:'Restored',prepared:'Ready',idle:'Ready'};
const stateText=st=>stateNames[st]||String(st||'').replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
const verdictLabel=v=>({supported:'Supported',unsupported:'Unsupported',contradicted:'Contradicted',unverified:'Unverified'})[v]||'Unverified';
const whenText=iso=>{const d=new Date(iso);return isNaN(d)?String(iso||''):d.toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});};
const nf=n=>Number(n||0).toLocaleString();
const modelText=(id,backend)=>((backend?catalogModels.find(m=>m.id===id&&m.backend===backend):null)||catalogModels.find(m=>m.id===id))?.label||String(id||'').replace(/^gpt-/i,'GPT-').replace(/-([a-z])/g,(m,c)=>' '+c.toUpperCase());
const tierText=t=>({priority:'Fast',default:'Standard',standard:'Standard',flex:'Flex'})[t]||t;
const shortEvidenceId=uid=>String(uid||'').replace(/^evidence-/,'').slice(0,8);
const inferBackend=item=>{if(item?.backend)return item.backend;const id=item?.modelId||item?.model||'';if(typeof id==='string'&&/^claude-/i.test(id))return 'claude';return 'codex';};
function backendInfo(id){
  const b=catalogBackends.find(x=>x.id===id);
  if(id==='codex')return {id,label:'codex',destination:'your ChatGPT account',local:false};
  if(id==='claude')return {id,label:'claude',destination:'your Claude subscription',local:false};
  if(id==='devin')return {id,label:'devin',destination:'your Devin CLI account',local:false};
  if(String(id).startsWith('openai:')){
    const name=id.slice('openai:'.length);
    const baseUrl=b?.account?.baseUrl||'';
    const isLocal=b?.capabilities?.billing==='local'||name==='local'||/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(baseUrl);
    return {id,label:id,destination:(isLocal?'local endpoint ':'OpenAI-compatible endpoint ')+name+(baseUrl?' ('+baseUrl+')':''),local:isLocal};
  }
  return {id,label:String(id),destination:String(id),local:false};
}
function activeBackends(cfg,r){
  const ids=[];
  const add=id=>{if(id&&!ids.includes(id))ids.push(id);};
  if(r){
    for(const rc of r.receipts||[])if(rc.backend)add(rc.backend);
    for(const t of cfg?.thinkers||[])add(inferBackend(t));
    if(cfg?.tracker)add(inferBackend(cfg.tracker));
    if(cfg?.verifier)add(inferBackend(cfg.verifier));
  }else{
    for(const b of catalogBackends)add(b.id);
  }
  return ids;
}
function connectionSummary(cfg,r){
  const infos=activeBackends(cfg,r).map(backendInfo);
  if(!infos.length)return {detail:'Your notebook is stored on this computer. Model processing uses the backends configured in your local workspace.',adapterLabel:'Model backends',adapterValue:'Not configured'};
  if(infos.every(x=>x.local))return {detail:'Your notebook is stored on this computer. Research text is processed locally via '+infos.map(x=>x.destination).join(' and ')+'.',adapterLabel:'Local backends',adapterValue:infos.map(x=>x.label).join(', ')};
  return {detail:'Your notebook is stored on this computer. Research text is processed via '+infos.map(x=>x.destination).join(', ')+'.',adapterLabel:r?'Active backends':'Configured backends',adapterValue:infos.map(x=>x.label).join(', ')};
}
function eventView(e){const d=e.data||{},T='Thinker'+(d.thinker?' '+d.thinker:'');
  if(e.role==='thinker'&&e.type==='checkpoint')return [T+' published '+(d.round?'round '+d.round:'a round'),'ok'];
  if(e.role==='thinker'&&e.type==='turn_started')return [T+' started '+(d.round?'round '+d.round:'thinking')];
  if(e.role==='tracker'&&e.type==='turn_started')return ['Tracker began updating the synthesis'];
  if(e.role==='tracker'&&e.type==='document')return ['Synthesis saved','ok'];
  if(e.role==='verifier'&&e.type==='verified')return [d.count?'Verifier checked '+d.count+(d.count===1?' claim':' claims'):'Verifier checked claims','ok'];
  if(e.role==='host'&&e.type==='completed')return ['Research completed','ok'];
  if(/fail|error/.test(e.type)||d.error)return [e.role+' · '+String(e.type).replaceAll('_',' ')+(d.error?' · '+d.error:''),'bad'];
  return [e.role+' · '+String(e.type).replaceAll('_',' ')];}
function fact(list,label,value){if(value===undefined||value===null||value==='')return;const row=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=value;row.append(dt,dd);list.append(row);}
let elapsedTimer=null,eventsKey='';
function tickElapsed(){const r=snapshot?.run;if(!r?.startedAt)return;$('elapsed').textContent=clockText(((r.finishedAt?Date.parse(r.finishedAt):Date.now())-Date.parse(r.startedAt))/1000);}
async function nativeRequest(route,body){const r=await fetch('/api/runtime/'+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});const data=await r.json();if(!r.ok)throw new Error(data.error||'Native host request failed');return data;}
function selectedUsesPerToken(){
  const c=thinkerConfiguration.get();
  if(!c.ok)return false;
  return c.thinkers.some(t=>catalogBackends.find(b=>b.id===t.backend)?.capabilities?.billing==='per-token');
}
function parseMaxTokens(){
  const el=$('native-max-tokens');
  if(el?.validity?.badInput)return NaN;
  const raw=String(el?.value??'').trim();
  if(!raw)return null;
  const n=Number(raw);
  return Number.isSafeInteger(n)&&n>=10000?n:NaN;
}
function nativeUpdateStart(){
  const r=snapshot?.run,active=r&&!nativeTerminal.has(r.state);thinkerConfiguration.setLocked(Boolean(r));
  const needsBudget=selectedUsesPerToken(),tokenBudget=parseMaxTokens();
  const budgetInvalid=Number.isNaN(tokenBudget)||(needsBudget&&!(tokenBudget>=10000));
  const budgetInput=$('native-max-tokens');if(budgetInput){budgetInput.disabled=Boolean(r);budgetInput.placeholder=needsBudget?'Required (min 10000)':'Optional';}
  const budgetNote=$('native-tokens-note');
  if(budgetNote){
    const msg=Number.isNaN(tokenBudget)?'Token budget must be an integer of at least 10,000.':(needsBudget&&!(tokenBudget>=10000)?'Selected backend bills per token. Set a token budget (at least 10,000) under Research limits before starting.':'');
    budgetNote.textContent=msg;budgetNote.hidden=!msg;
  }
  $('start').disabled=Boolean(r)||!thinkerConfiguration.get().ok||budgetInvalid;$('start').textContent=r?'Research '+r.state:'Start research ↗';
  $('pause').disabled=!active||!['running','paused','pausing'].includes(r.state);$('pause').textContent=['paused','pausing'].includes(r?.state)?'Resume':'Pause after round';
  $('stop').disabled=!active;$('stop').textContent='Stop now';
  $('start').hidden=Boolean(r);const pill=$('run-pill');if(pill){const state=r?.state||snapshot?.state;pill.hidden=!state;if(state){pill.dataset.tone=toneOf(state);$('run-pill-text').textContent=stateText(state);}}
  const recovery=$('native-recover');if(recovery){recovery.disabled=!r||!(r.recorder?.pendingSources||r.recorder?.evidencePending)||(!active&&r.termination?.status!=='confirmed');}
}
function createFilterBar({id,placeholder,chips=[],onChange}){
  let query='',chip='all';
  const el=document.createElement('div');el.className='filter-bar';el.id=id;
  const row=document.createElement('div');row.className='filter-row';
  const input=document.createElement('input');input.type='search';input.className='filter-search';input.id=id+'-search';input.placeholder=placeholder;input.setAttribute('aria-label',placeholder);
  const meta=document.createElement('span');meta.className='filter-meta';meta.id=id+'-count';
  const clear=document.createElement('button');clear.type='button';clear.className='filter-clear';clear.id=id+'-clear';clear.textContent='Clear';clear.hidden=true;
  row.append(input,meta,clear);el.append(row);
  const chipsRow=document.createElement('div');chipsRow.className='filter-chips';chipsRow.id=id+'-chips';
  const syncClear=()=>{clear.hidden=!query&&chip==='all';};
  const renderChips=list=>{
    chipsRow.replaceChildren();chipsRow.hidden=!list.length;
    if(list.length&&!list.some(c=>c.id===chip))chip='all';
    for(const c of list){
      const b=document.createElement('button');b.type='button';b.className='filter-chip';b.dataset.chip=c.id;b.textContent=c.label;b.setAttribute('aria-pressed',String(chip===c.id));
      b.onclick=()=>{chip=c.id;for(const btn of chipsRow.querySelectorAll('button'))btn.setAttribute('aria-pressed',String(btn.dataset.chip===chip));syncClear();onChange({query,chip});};
      chipsRow.append(b);
    }
  };
  el.append(chipsRow);renderChips(chips);
  input.oninput=()=>{query=input.value.trim().toLowerCase();syncClear();onChange({query,chip});};
  clear.onclick=()=>{input.value='';query='';chip='all';for(const btn of chipsRow.querySelectorAll('button'))btn.setAttribute('aria-pressed',String(btn.dataset.chip==='all'));syncClear();onChange({query,chip});};
  return {
    el,
    getState:()=>({query,chip}),
    setChips:renderChips,
    updateCount:(shown,total)=>{meta.textContent=total===0?'0 items':(query||chip!=='all')?'Showing '+shown+' of '+total:total+(total===1?' item':' items');}
  };
}
function applyListFilter(container,bar){
  const {query,chip}=bar.getState();let shown=0,total=0;
  for(const item of container.children){
    total++;
    const kind=item.dataset.filterKind||'';
    const text=item.dataset.filterText||'';
    const match=(chip==='all'||kind===chip)&&(!query||text.includes(query));
    item.hidden=!match;
    if(match)shown++;
  }
  bar.updateCount(shown,total);
}
function buildClaimElement(finding,verification){
  const row=document.createElement('div');row.className='claim-row';row.dataset.claimId=finding.id;
  const head=document.createElement('div');head.className='claim-head';
  const kind=document.createElement('strong');kind.className='claim-kind';
  kind.textContent=String(finding.kind||'finding').replace(/^./,c=>c.toUpperCase()).replaceAll('_',' ')+':';
  const text=document.createElement('span');text.textContent=finding.summary;
  head.append(kind,text);
  const verdict=verification?.verdict||'unverified';
  const badge=document.createElement('button');
  badge.type='button';badge.className='verify-badge';badge.dataset.verdict=verdict;
  badge.setAttribute('aria-expanded','false');
  badge.textContent=verdictLabel(verdict);
  const pop=document.createElement('div');pop.className='verify-popover';pop.dataset.verdict=verdict;pop.hidden=true;
  const lbl=document.createElement('span');lbl.className='verify-popover-label';lbl.textContent='Verification note:';
  const rat=document.createElement('span');rat.textContent=verification?.rationale||'Pending verification against cited sources.';
  pop.append(lbl,rat);
  const links=document.createElement('span');links.className='verify-popover-links';
  for(const sid of (finding.sourceIds??[])){const a=document.createElement('a');a.href='#'+sid;a.textContent='View '+sid.slice(0,14);links.append(a);}
  for(const eid of (finding.evidenceIds??[])){const a=document.createElement('a');a.href='#'+eid;a.textContent='View '+eid.slice(0,16);links.append(a);}
  if(links.childNodes?.length||links.children?.length)pop.append(links);
  badge.onclick=()=>{const open=pop.hidden;pop.hidden=!open;badge.setAttribute('aria-expanded',String(open));};
  head.append(badge);row.append(head,pop);
  return row;
}
function showFeedback(content){
  const panel=$('native-feedback-body');panel.replaceChildren();
  const verMap=new Map((content.verifications??[]).map(v=>[v.claim_id||v.claimId,v]));
  for(const finding of content.feedback?.findings??[]){
    const ver=verMap.get(finding.id);
    const row=buildClaimElement(finding,ver);
    row.dataset.filterKind='finding';
    row.dataset.filterText=(String(finding.kind||'')+' '+finding.summary+' '+(ver?.verdict||'')+' '+(ver?.rationale||'')).toLowerCase();
    panel.append(row);
  }
  for(const question of content.feedback?.questions??[]){
    const p=document.createElement('p');
    const label=question.question+' · '+String(question.status).replaceAll('_',' ')+(question.decision?'. Decision: '+question.decision:'');
    p.textContent=label;p.dataset.filterKind='question';p.dataset.filterText=label.toLowerCase();
    panel.append(p);
  }
  const evidenceList=content.evidence??[];
  for(const e of evidenceList){
    const item=document.createElement('details');item.id=e.uid;
    const title=document.createElement('summary');
    const label=document.createElement('span');
    const heading=String(e.payload.status).replace(/^./,c=>c.toUpperCase())+' · '+e.payload.provenance;
    label.textContent=heading;title.append(label);
    if(e.payload.supersedes){
      const badge=document.createElement('span');badge.className='evidence-badge';
      badge.textContent='Supersedes '+shortEvidenceId(e.payload.supersedes);
      badge.title='Supersedes '+e.payload.supersedes;
      title.append(badge);
    }
    const pre=document.createElement('pre');pre.textContent=e.payload.text;
    item.append(title,pre);
    if(e.assets?.length){
      const thumbs=document.createElement('div');thumbs.className='evidence-thumbs';
      for(const a of e.assets){const img=document.createElement('img');img.src=a.url;img.alt=a.filename;img.loading='lazy';thumbs.append(img);}
      item.append(thumbs);
    }
    item.dataset.filterKind=String(e.payload.status||'').toLowerCase();
    item.dataset.filterText=(heading+' '+(e.payload.supersedes||'')+' '+e.payload.text).toLowerCase();
    panel.append(item);
  }
  const supSelect=$('native-evidence-supersedes');
  if(supSelect){
    const prev=supSelect.value;supSelect.replaceChildren();
    const none=document.createElement('option');none.value='';none.textContent='None (new evidence)';supSelect.append(none);
    for(const e of evidenceList){
      const opt=document.createElement('option');opt.value=e.uid;
      const st=String(e.payload.status||'').replace(/^./,c=>c.toUpperCase());
      opt.textContent=st+' · '+e.payload.provenance+' ('+shortEvidenceId(e.uid)+')';
      supSelect.append(opt);
    }
    if(prev&&[...supSelect.options].some(o=>o.value===prev))supSelect.value=prev;
  }
  applyListFilter(panel,evidenceFilter);
}
function createSectionElement(sec){
  const sectionEl=document.createElement('section');
  sectionEl.className='nb-section';
  sectionEl.dataset.sectionId=sec.id;
  sectionEl.dataset.kind=sec.kind;
  sectionEl.dataset.sectionHash=sec.hash;
  let toggleBtn=null,toggleLabel=null,collapsed=false;
  if(sec.collapsible){
    collapsed=!sec.defaultOpen;
    sectionEl.classList.toggle('is-collapsed',collapsed);
    toggleBtn=document.createElement('button');
    toggleBtn.type='button';toggleBtn.className='nb-section-toggle';
    toggleBtn.setAttribute('aria-expanded',String(!collapsed));
    toggleLabel=document.createElement('span');
    toggleLabel.textContent=sec.title+(collapsed?' · Expand':' · Collapse');
    if(typeof document.createElementNS==='function'){
      const chevron=document.createElementNS('http://www.w3.org/2000/svg','svg');
      chevron.setAttribute('viewBox','0 0 24 24');chevron.setAttribute('fill','none');
      chevron.setAttribute('stroke','currentColor');chevron.setAttribute('stroke-width','2');
      const path=document.createElementNS('http://www.w3.org/2000/svg','path');
      path.setAttribute('d','M19 9l-7 7-7-7');path.setAttribute('stroke-linecap','round');path.setAttribute('stroke-linejoin','round');
      chevron.append(path);
      toggleBtn.append(toggleLabel,chevron);
    }else{
      toggleBtn.append(toggleLabel);
    }
    sectionEl.append(toggleBtn);
  }
  const bodyEl=document.createElement('div');bodyEl.className='nb-section-body';
  const mdEl=document.createElement('div');mdEl.className='nb-section-md';
  const findingsEl=document.createElement('div');findingsEl.className='nb-section-findings';findingsEl.hidden=true;
  bodyEl.append(mdEl,findingsEl);
  sectionEl.append(bodyEl);
  const entry={id:sec.id,hash:sec.hash,sectionEl,toggleBtn,toggleLabel,bodyEl,mdEl,findingsEl,collapsed};
  if(toggleBtn){
    toggleBtn.onclick=()=>{
      entry.collapsed=!entry.collapsed;
      sectionEl.classList.toggle('is-collapsed',entry.collapsed);
      toggleBtn.setAttribute('aria-expanded',String(!entry.collapsed));
      toggleLabel.textContent=sec.title+(entry.collapsed?' · Expand':' · Collapse');
    };
  }
  return entry;
}
function renderSectionContent(entry,sec){
  renderResearchMarkdown(entry.mdEl,sec.markdown||'');
  entry.findingsEl.replaceChildren();
  const findings=sec.meta?.findings??[];
  if(sec.kind==='note'&&findings.length){
    const verMap=new Map((sec.meta?.verifications??[]).map(v=>[v.claim_id||v.claimId,v]));
    const hdr=document.createElement('div');hdr.className='nb-section-findings-title';hdr.textContent='Claim verification';
    entry.findingsEl.append(hdr);
    for(const f of findings)entry.findingsEl.append(buildClaimElement(f,verMap.get(f.id)));
    entry.findingsEl.hidden=false;
  }else{
    entry.findingsEl.hidden=true;
  }
  entry.hash=sec.hash;
  entry.sectionEl.dataset.sectionHash=sec.hash;
}
function reconcileSections(sections){
  const container=$('document-sections');
  const wanted=new Set(sections.map(s=>s.id));
  for(const [id,entry] of [...renderedSections.entries()]){
    if(!wanted.has(id)){entry.sectionEl.remove?.();renderedSections.delete(id);}
  }
  if(!sections.length){
    container.replaceChildren();
    const p=document.createElement('p');p.textContent='The first synthesis will appear after a published source is recorded.';
    container.append(p);
    return;
  }
  if(!renderedSections.size)container.replaceChildren();
  sections.forEach((sec,idx)=>{
    let entry=renderedSections.get(sec.id);
    if(!entry){
      entry=createSectionElement(sec);
      renderSectionContent(entry,sec);
      renderedSections.set(sec.id,entry);
    }else if(entry.hash!==sec.hash){
      renderSectionContent(entry,sec);
    }
    const currentAtIdx=container.children[idx];
    if(currentAtIdx!==entry.sectionEl){
      if(typeof container.insertBefore==='function')container.insertBefore(entry.sectionEl,currentAtIdx||null);
      else container.append(entry.sectionEl);
    }
  });
}
function jumpToSection(recordId){
  const entry=renderedSections.get(recordId);
  if(entry){
    formShowPane('synthesis',true);
    if(entry.collapsed&&entry.toggleBtn)entry.toggleBtn.click();
    entry.sectionEl.scrollIntoView({behavior:'smooth',block:'start'});
    entry.sectionEl.classList.add('nb-section-highlight');
    setTimeout(()=>entry.sectionEl.classList.remove('nb-section-highlight'),1800);
    return true;
  }
  return false;
}
async function fetchContent(s){
  if(contentVersion===s.contentVersion||contentRequest)return;
  const version=s.contentVersion;contentRequest=version;
  try{
    const content=await nativeRequest('sections',{sessionId:s.id});
    if(snapshot?.id!==s.id)return;
    const paper=$('paper'),top=paper.scrollTop;
    reconcileSections(content.sections??[]);
    $('empty').hidden=Boolean(content.sections?.length);
    const words=content.wordCount??0,rounds=content.roundCount??snapshot?.run?.sourceCount??0;
    $('word-count').textContent=nf(words)+' words · '+rounds+(rounds===1?' round':' rounds');
    showFeedback(content);
    paper.scrollTop=top;
    contentVersion=version;
    if(bannerKind==='notebook')clearBanner();
    if(typeof location!=='undefined'&&location.hash&&location.hash.length>1){
      const targetId=decodeURIComponent(location.hash.slice(1));
      if(jumpToSection(targetId)&&typeof history!=='undefined')history.replaceState(null,'',location.pathname+location.search);
    }
  }catch(e){showBanner('notebook',"The notebook couldn't be refreshed. Showing the last saved version.",'Try again',()=>{contentVersion=null;void fetchContent(snapshot);});}finally{document.body.classList.remove('is-loading');contentRequest=null;if(snapshot&&snapshot.contentVersion!==version)void fetchContent(snapshot);}
}
function nativeRender(result){
  const s=result?.structuredContent;if(!s?.id)return;
  if(snapshot?.id===s.id&&s.eventCount<snapshot.eventCount)return;
  if(snapshot?.id&&snapshot.id!==s.id){renderedSections.clear();contentVersion=null;loadedRevisions=[];loadedSources=[];sourceCursor=0;historyCursor=0;diffSelectionInitialized=false;}
  sessionId=s.id;snapshot=s;mode='live';canPoll=true;const r=s.run;
  clearPollCountdown();
  document.body.classList.add('native');document.body.classList.toggle('has-run',Boolean(r));document.body.dataset.state=r?.state||s.state||'idle';
  $('objective').value=s.goal;$('objective').readOnly=true;$('objective').disabled=false;$('objective').setAttribute('aria-label','Research objective (read only)');$('revision').textContent='Revision '+s.revision;
  $('doc-title').textContent='Research notebook';$('doc-lede').textContent='A living synthesis of everything the thinker has published. Every claim links back to its source round.';
  $('doc-footer').textContent='End of synthesis';$('privacy-label').textContent='Local workspace';$('mode-label').textContent='';
  $('demo-note').textContent=r?.error?r.error:(r?.toolCalls?r.toolCalls+(r.toolCalls===1?' tool call was':' tool calls were')+' observed. Thinkers normally work without tools.':'Thinkers work without tools, so rounds go to thinking.');
  const cfg=r?.config,thinkerCount=cfg?.thinkers?.length||1,maxRounds=cfg?.maxRounds,doneRounds=r?.sourceCount??0;
  const conn=connectionSummary(cfg,r);
  $('connection-detail').textContent=conn.detail;
  if($('conn-stream'))$('conn-stream').textContent='Live polling · 1.5s';
  if($('conn-adapter-label'))$('conn-adapter-label').textContent=conn.adapterLabel;
  if($('conn-adapter'))$('conn-adapter').textContent=conn.adapterValue;
  if($('conn-loop'))$('conn-loop').textContent=r?stateText(r.state):'Ready';
  renderDiag(s,r);
  const verifierShown=Boolean($('verifier'))&&cfg?.verifierEnabled!==false;
  if($('verifier'))$('verifier').hidden=!verifierShown;
  if($('team-count'))$('team-count').textContent=String(thinkerCount+1+(verifierShown?1:0));
  if(!r?.config?.maxRounds)$('iteration').textContent=String(r?.sourceCount??0);$('event-count').textContent=String(s.eventCount);
  $('elapsed').textContent=r?.startedAt?'':'—';tickElapsed();clearInterval(elapsedTimer);elapsedTimer=r?.startedAt&&!r.finishedAt&&!nativeTerminal.has(r.state)?setInterval(tickElapsed,1000):null;
  if(maxRounds){$('iteration').textContent=doneRounds+' / '+maxRounds*thinkerCount;$('progress').style.width=Math.min(100,doneRounds/(maxRounds*thinkerCount)*100)+'%';}else $('progress').style.width='0%';
  const running=r?.state==='running',live=r&&!nativeTerminal.has(r.state);
  const tStat=t=>t.status==='finished'?'Finished':!live?stateText(r.state):t.status==='thinking'?'Thinking'+(t.round?' · round '+t.round:''):t.status==='paused'?'Paused':/^waiting/.test(t.status)?'Waiting for tracker':'Ready';
  const receipts=r?.receipts||[];
  const findThinkerReceipt=(idx,total)=>[...receipts].reverse().find(x=>x.role==='thinker'&&(x.thinker===idx||(total===1&&!x.thinker)));
  const tk=[...receipts].reverse().find(x=>x.role==='tracker');
  if(r){
    const thinkerList=cfg?.thinkers?.length?cfg.thinkers:(r.thinkers?.length?r.thinkers.map(()=>({})):[{}]);
    const roster=document.createElement('div');roster.className='thinker-roster';
    for(const [i,tc] of thinkerList.entries()){
      const idx=i+1,tr=findThinkerReceipt(idx,thinkerList.length),ts=(r.thinkers||[]).find(t=>t.thinker===idx);
      const item=document.createElement('div');item.className='thinker-item';
      const activeT=Boolean(running&&ts&&!['finished','completed','limited','failed','stopped'].includes(ts.status));
      const doneT=Boolean(ts?.status==='finished'||r.state==='completed');
      if(activeT)item.dataset.active='true';if(doneT)item.dataset.done='true';
      const head=document.createElement('div');head.className='thinker-head';
      const name=document.createElement('b');name.textContent='Thinker '+idx;
      const st=document.createElement('span');st.className='thinker-state';
      const dot=document.createElement('i');st.append(dot,document.createTextNode(ts?tStat(ts):(live?'Waiting to start':stateText(r.state))));
      head.append(name,st);
      const backend=tr?.backend||tc.backend||(tr?.model||tc.modelId?inferBackend(tr||tc):'');
      const model=tr?.model||tc.modelId?modelText(tr?.model||tc.modelId,backend):'';
      const effort=tr?.reasoningEffort||tc.reasoning||'';
      const rawTier=tr?.serviceTier||tc.speedId||'';
      const tier=rawTier&&rawTier!=='inherited'?tierText(rawTier):'';
      const meta=document.createElement('div');meta.className='thinker-meta';
      meta.textContent=[backend,model,effort,tier].filter(Boolean).join(' · ')||'Configured thinker';
      item.append(head,meta);roster.append(item);
    }
    $('thinker-model').replaceChildren(roster);
    $('thinker').classList.add('has-roster');
  }else{
    $('thinker').classList.remove('has-roster');
    $('thinker-model').textContent='Deep reasoning, no tool calls';
  }
  if(tk||cfg?.tracker){
    const tkBackend=tk?.backend||cfg?.tracker?.backend||(tk?.model||cfg?.tracker?.modelId?inferBackend(tk||cfg?.tracker):'');
    const tkModel=tk?.model||cfg?.tracker?.modelId?modelText(tk?.model||cfg?.tracker?.modelId,tkBackend):'';
    const tkEffort=tk?.reasoningEffort||cfg?.tracker?.reasoning||'';
    const tkRawTier=tk?.serviceTier||cfg?.tracker?.speedId||'';
    const tkTier=tkRawTier&&tkRawTier!=='inherited'?tierText(tkRawTier):'';
    $('tracker-model').textContent=[tkBackend,tkModel,tkEffort,tkTier].filter(Boolean).join(' · ');
  }
  $('thinker').classList.toggle('active',running&&(r.thinkers||[]).some(t=>!['finished','completed','limited','failed','stopped'].includes(t.status)));$('tracker').classList.toggle('active',running&&Boolean(r.trackerBusy));
  $('thinker').classList.toggle('done',r?.state==='completed');$('tracker').classList.toggle('done',r?.state==='completed');
  const v=r?.verifier;
  if($('verifier')){
    const vBusy=Boolean(r?.verifierBusy||v?.status==='verifying');
    const vDone=Boolean(v&&v.totalCount>0&&v.verifiedCount>=v.totalCount&&!vBusy);
    $('verifier').classList.toggle('active',vBusy);
    $('verifier').classList.toggle('done',vDone||r?.state==='completed');
    if($('verifier-status'))$('verifier-status').textContent=!r?'Not started':v?.error?'Needs attention · '+v.error:vBusy?'Verifying · '+(v?.verifiedCount??0)+' of '+(v?.totalCount??0)+' claims':v?.totalCount?(v.verifiedCount>=v.totalCount?'Up to date · '+v.verifiedCount+' of '+v.totalCount+' claims verified':'Pending · '+v.verifiedCount+' of '+v.totalCount+' claims'):'Waiting for findings';
  }
  const facts=$('run-facts');if(facts){facts.replaceChildren();fact(facts,'Thinkers',cfg?.thinkers?.length);fact(facts,'Tool calls',r?.toolCalls);if(cfg?.maxMinutes)fact(facts,'Time limit',cfg.maxMinutes+' min');if(r?.startedAt)fact(facts,'Started',new Date(r.startedAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}));}
  const multi=(r?.thinkers?.length||0)>1;$('thinker-status').textContent=r?.thinkers?.length?r.thinkers.map(t=>(multi?'Thinker '+t.thinker+': ':'')+tStat(t)).join(' · '):r?'Waiting to start':'Not started';
  const rec=r?.recordedCount??0,src=r?.sourceCount??0;$('tracker-status').textContent=!r?'Not started':r.recorder?.error?'Needs attention · '+r.recorder.error:r.trackerBusy?'Writing · '+rec+' of '+src+' rounds':src&&rec>=src?'Up to date · '+rec+' of '+src+' rounds':src?'Catching up · '+rec+' of '+src+' rounds':'Waiting for the first round';
  $('document-sections').style.whiteSpace='normal';
  const lastEvent=(s.events||[]).at(-1),nextEventsKey=s.eventCount+'|'+(lastEvent?.sequence??'')+'|'+(s.events||[]).length;const rebuildEvents=nextEventsKey!==eventsKey;eventsKey=nextEventsKey;if(rebuildEvents)$('events').replaceChildren();
  if(rebuildEvents&&!(s.events||[]).length){const q=document.createElement('p');q.className='quiet';q.textContent='The useful signals, without the noise.';$('events').append(q);}
  if(rebuildEvents)for(const e of (s.events||[]).slice(-40).reverse()){const row=document.createElement('div'),[text,tone]=eventView(e),p=document.createElement('p'),t=document.createElement('time');row.className='event';row.dataset.role=e.role;if(tone)row.dataset.tone=tone;p.textContent=text;if(e.created_at){t.dateTime=e.created_at;t.textContent=new Date(e.created_at).toLocaleTimeString([],{hour:'numeric',minute:'2-digit',second:'2-digit'});p.append(t);}row.append(p);$('events').append(row);}
  const pend=r?.recorder?.pendingSources??0;$('native-freshness').hidden=!pend;$('native-freshness').textContent=pend?pend+(pend===1?' new round is':' new rounds are')+' waiting to be added to the synthesis.':'';
  let draft=$('native-draft');const draftScroll=[...draft.querySelectorAll('pre')].map(p=>({top:p.scrollTop,end:p.scrollTop+p.clientHeight>=p.scrollHeight-12}));draft.replaceChildren();draft.hidden=!r?.drafts?.some(d=>d.text);if(!draft.hidden){const title=document.createElement('summary');title.textContent='Being written now';draft.append(title);for(const [i,d] of r.drafts.entries()){const pre=document.createElement('pre');pre.textContent='Thinker '+d.thinker+'\n'+d.text;draft.append(pre);const keep=draftScroll[i];pre.scrollTop=!keep||keep.end?pre.scrollHeight:keep.top;}}
  status(stateText(r?.state||s.state)+' · revision '+s.revision);if(bannerKind==='refresh')clearBanner();nativeUpdateStart();void fetchContent(s);schedule();
}
function renderSnippetInto(el,snippet){
  const parts=String(snippet||'').split(/(<mark>[\s\S]*?<\/mark>)/g);
  for(const p of parts){
    if(p.startsWith('<mark>')&&p.endsWith('</mark>')){
      const m=document.createElement('mark');
      m.textContent=p.slice(6,-7).replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
      el.append(m);
    }else if(p){
      el.append(document.createTextNode(p.replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&')));
    }
  }
}
async function runStudioSearch(){
  const input=$('studio-search'),panel=$('search-panel');
  if(!input||!panel)return;
  const query=input.value.trim();
  if(!query){panel.hidden=true;panel.replaceChildren();return;}
  try{
    const res=await nativeRequest('search',{query,...(searchRecordType?{recordType:searchRecordType}:{}),limit:25});
    panel.replaceChildren();
    const head=document.createElement('div');head.className='search-panel-head';
    const filters=document.createElement('div');filters.className='search-filters';
    for(const [val,label] of [['','All'],['objective','Objectives'],['round','Rounds'],['note','Notes'],['evidence','Evidence']]){
      const btn=document.createElement('button');btn.type='button';btn.className='search-filter';
      btn.setAttribute('aria-pressed',String(searchRecordType===val));btn.textContent=label;
      btn.onclick=()=>{searchRecordType=val;void runStudioSearch();};
      filters.append(btn);
    }
    const closeBtn=document.createElement('button');closeBtn.type='button';closeBtn.className='search-close';
    closeBtn.textContent='Close ('+res.total+')';
    closeBtn.onclick=()=>{panel.hidden=true;};
    head.append(filters,closeBtn);panel.append(head);
    if(!res.groups?.length){
      const empty=document.createElement('div');empty.className='search-empty';
      empty.textContent='No matches across local sessions for “'+query+'”.';
      panel.append(empty);
    }else{
      for(const group of res.groups){
        const gEl=document.createElement('div');gEl.className='search-group';
        const gt=document.createElement('div');gt.className='search-group-title';
        const gName=document.createElement('span');gName.textContent=(group.sessionGoal||'Untitled session').slice(0,90);
        const gBadge=document.createElement('span');gBadge.className='search-group-badge';
        gBadge.textContent=group.sessionId===sessionId?'Current session':'Other session';
        gt.append(gName,gBadge);gEl.append(gt);
        for(const hit of group.matches){
          const btn=document.createElement('button');btn.type='button';btn.className='search-hit';
          const meta=document.createElement('div');meta.className='search-hit-meta';
          const pill=document.createElement('span');pill.className='search-type-pill';pill.textContent=hit.recordType;
          const title=document.createElement('span');title.textContent=hit.title;
          const when=document.createElement('span');when.textContent=whenText(hit.createdAt);
          meta.append(pill,title);
          if(hit.verdict){const vb=document.createElement('span');vb.className='verify-badge';vb.dataset.verdict=hit.verdict;vb.textContent=verdictLabel(hit.verdict);meta.append(vb);}
          if(hit.superseded){const sb=document.createElement('span');sb.className='evidence-badge';sb.textContent='Superseded';meta.append(sb);}
          meta.append(when);
          const snip=document.createElement('div');snip.className='search-hit-snippet';
          renderSnippetInto(snip,hit.snippet);
          btn.append(meta,snip);
          btn.onclick=()=>{
            panel.hidden=true;
            if(hit.sessionId===sessionId){
              if(!jumpToSection(hit.recordId)){
                if(hit.recordType==='evidence'){formShowPane('evidence',true);const el=document.getElementById(hit.recordId);if(el){el.hidden=false;el.open=true;el.scrollIntoView({block:'center'});}}
                else if(hit.recordType==='round'){formShowPane('sources',true);}
              }
            }else{
              location.href='/?session='+encodeURIComponent(hit.sessionId)+'#'+encodeURIComponent(hit.recordId);
            }
          };
          gEl.append(btn);
        }
        panel.append(gEl);
      }
    }
    panel.hidden=false;
  }catch(e){showBanner('search','Search failed: '+e.message);}
}
if($('studio-search')){
  $('studio-search').addEventListener?.('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>void runStudioSearch(),180);});
  $('studio-search').addEventListener?.('keydown',e=>{if(e.key==='Enter'){e.preventDefault();clearTimeout(searchTimer);void runStudioSearch();}if(e.key==='Escape'){$('search-panel').hidden=true;}});
}
let bannerKind=null;
function clearPollCountdown(){if(pollCountdownTimer){clearInterval(pollCountdownTimer);pollCountdownTimer=null;}}
function showBanner(kind,text,action,fn){bannerKind=kind;globalThis.formBanner?.(text,action,fn);}
function clearBanner(){bannerKind=null;globalThis.formBanner?.('');}
function onPollError({failCount,maxFailures,retryDelay,paused}){
  document.body.classList.remove('is-loading');
  clearPollCountdown();
  if($('conn-stream'))$('conn-stream').textContent=paused?'Paused after '+maxFailures+' errors':'Reconnecting ('+failCount+'/'+maxFailures+')';
  const triggerRetry=()=>{clearPollCountdown();clearBanner();globalThis.goalLoopRetryNow?.();};
  if(paused){
    showBanner('refresh','Live updates paused after '+maxFailures+' connection errors. Last saved notebook shown.','Retry now',triggerRetry);
    return;
  }
  let remMs=retryDelay;
  const fmt=ms=>ms>=2000?Math.ceil(ms/1000)+'s':(ms/1000).toFixed(1).replace(/\.0$/,'')+'s';
  showBanner('refresh','Connection hiccup · retrying in '+fmt(remMs)+'. Last saved notebook shown.','Retry now',triggerRetry);
  if(remMs>=2000){
    pollCountdownTimer=setInterval(()=>{
      remMs=Math.max(1000,remMs-1000);
      if(bannerKind==='refresh'&&$('banner-text'))$('banner-text').textContent='Connection hiccup · retrying in '+fmt(remMs)+'. Last saved notebook shown.';
      else clearPollCountdown();
    },1000);
  }
}
function renderDiag(s,r){let d=$('diag');if(!d){d=document.createElement('dl');d.id='diag';d.className='diag';$('connection-detail').after(d);}d.replaceChildren();
  fact(d,'Research host',r?.hostConnected?'Active':'Not running');fact(d,'Session',stateText(r?.state||s.state));fact(d,'Saved revisions',s.revision);fact(d,'Export',s.export?.fresh?'Up to date':'Will refresh on export');
  if(r?.termination?.status)fact(d,'Shutdown',stateText(r.termination.status));fact(d,'Tool calls observed',r?.toolCalls??0);}
globalThis.goalLoopNative={render:nativeRender,updateStart:nativeUpdateStart,onPollError};
function details(id,title){const d=document.createElement('details');d.id=id;const summary=document.createElement('summary');summary.textContent=title;d.append(summary);return d;}
const draft=details('native-draft','Being written now');draft.open=true;$('document-sections').before(draft);
const freshness=document.createElement('p');freshness.id='native-freshness';$('document-sections').before(freshness);
const feedback=details('native-feedback','Evidence and feedback'),feedbackBody=document.createElement('div');feedbackBody.id='native-feedback-body';
const evidenceFilter=createFilterBar({
  id:'native-evidence-filter',
  placeholder:'Filter findings, questions, and evidence…',
  chips:[{id:'all',label:'All'},{id:'finding',label:'Findings'},{id:'question',label:'Questions'},{id:'observed',label:'Observed'},{id:'reported',label:'Reported'},{id:'hypothesis',label:'Hypothesis'},{id:'stale',label:'Stale'}],
  onChange:()=>applyListFilter(feedbackBody,evidenceFilter)
});
feedback.append(evidenceFilter.el,feedbackBody);
const form=document.createElement('form');form.innerHTML='<label>What did you find?<textarea id="native-evidence-text" required maxlength="100000" rows="5"></textarea></label><label>Where it came from<input id="native-evidence-provenance" placeholder="A URL, document or command" required maxlength="4000"></label><label>Version or date<input id="native-evidence-revision" placeholder="e.g. commit, edition or date" required maxlength="256"></label><label>How sure is it?<select id="native-evidence-status"><option value="reported">Reported</option><option value="observed">Observed</option><option value="hypothesis">Hypothesis</option><option value="stale">Stale</option></select></label><label>Supersedes (optional)<select id="native-evidence-supersedes"><option value="">None (new evidence)</option></select></label><label>Attach local images (PNG, JPEG, WebP · up to 4, max 5 MiB each)<input id="native-evidence-files" type="file" accept="image/png,image/jpeg,image/webp" multiple></label><button type="submit">Add evidence</button><p id="native-evidence-result" role="status"></p>';feedback.append(form);feedback.open=true;$('pane-evidence').append(feedback);
const readFileAsBase64=file=>new Promise((resolve,reject)=>{const fr=new FileReader();fr.onload=()=>{const s=String(fr.result||'');resolve(s.slice(s.indexOf(',')+1));};fr.onerror=()=>reject(new Error('Could not read '+file.name));fr.readAsDataURL(file);});
function validateEvidenceFiles(files){
  if(files.length>MAX_EVIDENCE_FILES)return 'At most '+MAX_EVIDENCE_FILES+' image attachments are allowed per evidence record.';
  for(const f of files){
    const label=f?.name||'Image';
    if(typeof f?.size==='number'){
      if(f.size<=0)return label+' is empty. Attach a valid PNG, JPEG, or WebP image up to 5 MiB.';
      if(f.size>MAX_EVIDENCE_FILE_BYTES)return label+' exceeds the 5 MiB per-image limit.';
    }
    const type=String(f?.type||'').toLowerCase();
    if(type&&!ALLOWED_EVIDENCE_IMAGE_TYPES.has(type))return 'Unsupported image type for '+label+': only PNG, JPEG, and WebP are allowed.';
  }
  return null;
}
form.onsubmit=async e=>{e.preventDefault();const fileInput=$('native-evidence-files');const files=[...(fileInput?.files??[])];const fileError=validateEvidenceFiles(files);if(fileError){$('native-evidence-result').textContent=fileError;return;}const button=form.querySelector('button');button.disabled=true;try{const attachments=files.length?await Promise.all(files.map(async f=>({filename:f.name,mimeType:f.type,dataBase64:await readFileAsBase64(f)}))):undefined;const supersedes=$('native-evidence-supersedes')?.value||'';const payload={text:$('native-evidence-text').value,provenance:$('native-evidence-provenance').value,sourceRevision:$('native-evidence-revision').value,status:$('native-evidence-status').value,...(supersedes?{supersedes}:{}),...(attachments?{attachments}:{})};const key=JSON.stringify(payload);if(evidenceRetry?.key!==key)evidenceRetry={key,requestId:crypto.randomUUID(),observedAt:new Date().toISOString(),expectedInputRevision:snapshot.inputRevision};const route=attachments?'evidence-upload':'evidence';await nativeRequest(route,{sessionId,evidence:{...payload,requestId:evidenceRetry.requestId,observedAt:evidenceRetry.observedAt,expectedInputRevision:evidenceRetry.expectedInputRevision}});$('native-evidence-result').textContent='';globalThis.formToast?.('Evidence added · the thinker sees it next round');evidenceRetry=null;form.reset();void refresh();}catch(error){$('native-evidence-result').textContent=error.message;if(error.message.startsWith('Stale input revision')){evidenceRetry=null;$('native-evidence-result').textContent='The research moved on while you were typing. Submit again to add it to the latest round.';}}finally{button.disabled=false;}};
const sources=details('native-sources','Source rounds'),sourceList=document.createElement('div'),sourceButton=document.createElement('button');sourceList.id='native-source-list';sourceButton.textContent='Load source rounds';sourceButton.className='secondary';
const sourceFilter=createFilterBar({
  id:'native-sources-filter',
  placeholder:'Filter loaded source rounds…',
  chips:[],
  onChange:()=>applyListFilter(sourceList,sourceFilter)
});
sources.append(sourceFilter.el,sourceList,sourceButton);sources.open=true;$('pane-sources').append(sources);
function syncSourceChips(){
  const thinkers=[...new Set(loadedSources.map(s=>s.thinker))].sort((a,b)=>a-b);
  sourceFilter.setChips(thinkers.length>1?[{id:'all',label:'All'},...thinkers.map(n=>({id:'thinker-'+n,label:'Thinker '+n}))]:[]);
  applyListFilter(sourceList,sourceFilter);
}
function appendSourceItem(s){
  if(document.getElementById(s.uid))return document.getElementById(s.uid);
  loadedSources.push(s);
  const d=details(s.uid,'Round '+s.round+' · Thinker '+s.thinker),body=document.createElement('div');
  renderResearchMarkdown(body,s.text);d.append(body);
  d.dataset.filterKind='thinker-'+s.thinker;
  d.dataset.filterText=('round '+s.round+' thinker '+s.thinker+' '+s.text).toLowerCase();
  sourceList.append(d);
  return d;
}
document.addEventListener('click',event=>{const href=event.target.closest('a')?.getAttribute('href');if(!href?.startsWith('#evidence-'))return;const target=document.getElementById(href.slice(1));if(!target)return;event.preventDefault();formShowPane('evidence',true);feedback.open=true;target.hidden=false;target.open=true;target.scrollIntoView({block:'center'});});
document.addEventListener('click',async event=>{const href=event.target.closest('a')?.getAttribute('href');if(!href?.startsWith('#source-'))return;event.preventDefault();const id=href.slice(1);try{let target=document.getElementById(id);if(!target){const s=await nativeRequest('source',{sessionId,sourceId:id});target=appendSourceItem(s);syncSourceChips();}formShowPane('sources',true);sources.open=true;target.hidden=false;target.open=true;target.scrollIntoView({block:'center'});}catch(e){status(e.message);}});
sourceButton.onclick=async()=>{sourceButton.disabled=true;try{const p=await nativeRequest('sources',{sessionId,after:sourceCursor,limit:4});for(const s of p.items)appendSourceItem(s);syncSourceChips();sourceCursor=p.nextCursor;sourceButton.textContent=p.hasMore?'Load more rounds':'Check for new rounds';}catch(e){showBanner('sources',"Source rounds couldn't be loaded. "+e.message,'Try again',()=>{clearBanner();sourceButton.click();});}finally{sourceButton.disabled=false;}};
const history=details('native-history','Saved revisions'),historyList=document.createElement('div'),historyButton=document.createElement('button');historyList.id='native-history-list';historyButton.textContent='Load revisions';
const historyFilter=createFilterBar({
  id:'native-history-filter',
  placeholder:'Filter loaded revisions…',
  chips:[],
  onChange:()=>applyListFilter(historyList,historyFilter)
});
const diffControls=document.createElement('div');diffControls.className='diff-controls';
const diffPickers=document.createElement('div');diffPickers.className='diff-pickers';
const baseWrap=document.createElement('label');baseWrap.className='diff-picker';const baseLbl=document.createElement('span');baseLbl.textContent='Base revision:';const baseSelect=document.createElement('select');baseSelect.id='native-diff-base';baseSelect.setAttribute('aria-label','Base revision');baseSelect.disabled=true;baseWrap.append(baseLbl,baseSelect);
const targetWrap=document.createElement('label');targetWrap.className='diff-picker';const targetLbl=document.createElement('span');targetLbl.textContent='Target revision:';const targetSelect=document.createElement('select');targetSelect.id='native-diff-target';targetSelect.setAttribute('aria-label','Target revision');targetSelect.disabled=true;targetWrap.append(targetLbl,targetSelect);
diffPickers.append(baseWrap,targetWrap);
const diffModeWrap=document.createElement('div');diffModeWrap.className='diff-mode';diffModeWrap.setAttribute('role','group');diffModeWrap.setAttribute('aria-label','Diff view mode');
const lineModeBtn=document.createElement('button');lineModeBtn.type='button';lineModeBtn.id='native-diff-mode-line';lineModeBtn.textContent='Line diff';lineModeBtn.setAttribute('aria-pressed','true');
const sideModeBtn=document.createElement('button');sideModeBtn.type='button';sideModeBtn.id='native-diff-mode-side';sideModeBtn.textContent='Side by side';sideModeBtn.setAttribute('aria-pressed','false');
diffModeWrap.append(lineModeBtn,sideModeBtn);
diffControls.append(diffPickers,diffModeWrap);
const diffOutput=document.createElement('div');diffOutput.id='native-diff-output';
history.append(historyFilter.el,diffControls,diffOutput,historyList,historyButton);history.open=true;$('pane-history').append(history);$('doc-tabs').hidden=false;
function setDiffMode(next){
  diffMode=next;
  lineModeBtn.setAttribute('aria-pressed',String(next==='line'));
  sideModeBtn.setAttribute('aria-pressed',String(next==='side'));
  renderRevisionDiff();
}
lineModeBtn.onclick=()=>setDiffMode('line');
sideModeBtn.onclick=()=>setDiffMode('side');
baseSelect.onchange=()=>renderRevisionDiff();
targetSelect.onchange=()=>renderRevisionDiff();
function renderRevisionDiff(){
  diffOutput.replaceChildren();
  if(loadedRevisions.length<2){
    const empty=document.createElement('p');empty.className='diff-empty';empty.textContent='Load at least two revisions to compare changes.';diffOutput.append(empty);return;
  }
  const baseRev=loadedRevisions[Number(baseSelect.value)]??loadedRevisions[0];
  const targetRev=loadedRevisions[Number(targetSelect.value)]??loadedRevisions.at(-1);
  if(diffMode==='side'){
    const comp=document.createElement('div');comp.className='native-comparison';
    for(const [label,r] of [['Base · Revision '+baseRev.number,baseRev],['Target · Revision '+targetRev.number,targetRev]]){
      const section=document.createElement('section'),title=document.createElement('h3'),body=document.createElement('div');
      title.textContent=label+' · '+whenText(r.created_at);renderResearchMarkdown(body,r.markdown);section.append(title,body);comp.append(section);
    }
    diffOutput.append(comp);return;
  }
  const view=document.createElement('div');view.className='native-diff-view';
  const rows=globalThis.computeLineDiff?globalThis.computeLineDiff(baseRev.markdown,targetRev.markdown):[];
  let added=0,removed=0;for(const row of rows){if(row.type==='add')added++;else if(row.type==='remove')removed++;}
  const summary=document.createElement('div');summary.className='diff-summary';
  const left=document.createElement('span');left.textContent='Revision '+baseRev.number+' → Revision '+targetRev.number;
  const right=document.createElement('span');right.textContent=added||removed?'+'+added+' / -'+removed+' lines':'No differences';
  summary.append(left,right);view.append(summary);
  for(const row of rows){
    if(!row.line.trim()){const gap=document.createElement('div');gap.style.height='6px';view.append(gap);continue;}
    const div=document.createElement('div');div.className='diff-line diff-'+row.type;
    div.textContent=(row.type==='add'?'+ ':row.type==='remove'?'- ':'  ')+row.line;
    view.append(div);
  }
  diffOutput.append(view);
}
function syncDiffPickers(){
  const prevBase=baseSelect.value,prevTarget=targetSelect.value;
  baseSelect.replaceChildren();targetSelect.replaceChildren();
  for(const [i,r] of loadedRevisions.entries()){
    const label='Revision '+r.number+' · '+whenText(r.created_at);
    const o1=document.createElement('option');o1.value=String(i);o1.textContent=label;baseSelect.append(o1);
    const o2=document.createElement('option');o2.value=String(i);o2.textContent=label;targetSelect.append(o2);
  }
  const ready=loadedRevisions.length>=2;
  baseSelect.disabled=!ready;targetSelect.disabled=!ready;
  if(ready){
    if(diffSelectionInitialized&&prevBase!==''&&Number(prevBase)<loadedRevisions.length)baseSelect.value=prevBase;
    else baseSelect.value=String(loadedRevisions.length-2);
    if(diffSelectionInitialized&&prevTarget!==''&&Number(prevTarget)<loadedRevisions.length)targetSelect.value=prevTarget;
    else targetSelect.value=String(loadedRevisions.length-1);
    diffSelectionInitialized=true;
  }
  renderRevisionDiff();
}
renderRevisionDiff();
historyButton.onclick=async()=>{historyButton.disabled=true;try{const p=await nativeRequest('revisions',{sessionId,after:historyCursor,limit:4});for(const r of p.items){loadedRevisions.push(r);r.number=loadedRevisions.length;const d=details('revision-'+r.sequence,'Revision '+r.number+' · '+whenText(r.created_at)),body=document.createElement('div');renderResearchMarkdown(body,r.markdown);d.append(body);d.dataset.filterKind='revision';d.dataset.filterText=('revision '+r.number+' '+whenText(r.created_at)+' '+r.markdown).toLowerCase();historyList.append(d);}historyCursor=p.nextCursor;syncDiffPickers();applyListFilter(historyList,historyFilter);historyButton.textContent=p.hasMore?'Load more revisions':'Check for new revisions';}catch(e){showBanner('history',"Revisions couldn't be loaded. "+e.message,'Try again',()=>{clearBanner();historyButton.click();});}finally{historyButton.disabled=false;}};
const recover=document.createElement('button');recover.id='native-recover';recover.textContent='Recover recording';$('stop').after(recover);recover.onclick=async()=>{try{nativeRender({structuredContent:await nativeRequest('control',{sessionId,action:'recover_recording'})});globalThis.formToast?.('Recording recovered');}catch(e){showBanner('control',"Recovery didn't finish. "+e.message);}};
$('start').onclick=async()=>{const c=thinkerConfiguration.get();const tokenBudget=parseMaxTokens();if(!c.ok||!sessionId||Number.isNaN(tokenBudget)||(selectedUsesPerToken()&&!(tokenBudget>=10000)))return;try{$('start').disabled=true;nativeRender({structuredContent:await nativeRequest('start',{sessionId,configuration:{thinkers:c.thinkers,maxRounds:Number($('native-rounds').value),maxMinutes:Number($('native-minutes').value),...(tokenBudget>=10000?{maxTokens:tokenBudget}:{})}})});}catch(e){showBanner('control',"Research couldn't start. "+e.message);nativeUpdateStart();}};
$('pause').onclick=async()=>{try{nativeRender({structuredContent:await nativeRequest('control',{sessionId,action:['paused','pausing'].includes(snapshot?.run?.state)?'resume':'pause'})});}catch(e){showBanner('control',"That didn't go through. "+e.message);}};
$('stop').onclick=async()=>{if(globalThis.formConfirmStop&&!(await formConfirmStop()))return;try{$('stop').disabled=true;nativeRender({structuredContent:await nativeRequest('control',{sessionId,action:'stop'})});}catch(e){showBanner('control',"Research didn't stop. "+e.message);nativeUpdateStart();}};
$('export').onclick=async()=>{try{const pack=await nativeRequest('export',{sessionId});const doc=await nativeRequest('document',{sessionId});const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([doc.markdown],{type:'text/markdown'}));a.download='research.md';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);globalThis.formToast?.('Saved research.md · full package kept locally');}catch(e){globalThis.formToast?.("Export failed. "+e.message,'bad');}};
const limits=details('native-limits','Research limits');limits.className='thinker-settings';const limitBody=document.createElement('div');limitBody.className='thinker-settings-body';limitBody.innerHTML='<label>Rounds per thinker <input id="native-rounds" type="number" min="1" max="10000" value="12"></label><label>Minutes <input id="native-minutes" type="number" min="1" max="1440" value="30"></label><label>Token budget <input id="native-max-tokens" type="number" min="10000" step="10000" placeholder="Optional"></label><p id="native-tokens-note" class="quiet" hidden></p>';limits.append(limitBody);$('thinker-config').after(limits);$('native-max-tokens').oninput=()=>nativeUpdateStart();
const settingsLoading=document.createElement('div');settingsLoading.className='settings-loading';settingsLoading.textContent='Loading models…';$('thinker-config').before(settingsLoading);$('thinker-config').hidden=true;limits.hidden=true;
function loadCatalog(){settingsLoading.hidden=false;settingsLoading.textContent='Loading models…';return fetch('/api/runtime/catalog').then(async r=>{const c=await r.json();if(!r.ok)throw new Error(c.error);catalogModels=Array.isArray(c.models)?c.models:[];catalogBackends=Array.isArray(c.backends)?c.backends:[];configureThinkers(c);settingsLoading.hidden=true;$('thinker-config').hidden=false;limits.hidden=false;if(bannerKind==='catalog')clearBanner();if(snapshot)nativeRender({structuredContent:snapshot});}).catch(e=>{settingsLoading.textContent='Models unavailable';if(!snapshot?.run)showBanner('catalog',"Models couldn't be loaded, so research can't start yet.",'Try again',()=>{clearBanner();loadCatalog();});});}
loadCatalog();
