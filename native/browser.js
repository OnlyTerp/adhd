// Explicit native adapter for the shared Studio shell.
let contentVersion=null,contentRequest=null,sourceCursor=0,historyCursor=0;
let evidenceRetry=null,loadedRevisions=[];
const renderedSections=new Map();
let searchTimer=null,searchRecordType='';
const nativeTerminal=new Set(['completed','stopped','failed','interrupted','limited','blocked','recording_failed','restored']);
const toneOf=state=>['running','starting','admitted'].includes(state)?'live':['paused','pausing','limited','blocked','interrupted','stopped'].includes(state)?'warn':['failed','recording_failed'].includes(state)?'bad':state==='completed'?'ok':'idle';
const clockText=sec=>{sec=Math.max(0,Math.floor(sec));const h=Math.floor(sec/3600),m=Math.floor(sec%3600/60),x=sec%60;return (h?h+':'+String(m).padStart(2,'0'):String(m).padStart(2,'0'))+':'+String(x).padStart(2,'0');};
document.body.classList.add('is-loading');
let catalogModels=[];
const stateNames={running:'Researching',starting:'Starting',admitted:'Starting',paused:'Paused',pausing:'Pausing after this round',completed:'Complete',stopped:'Stopped',failed:'Failed',interrupted:'Interrupted',limited:'Round limit reached',blocked:'Needs evidence',recording_failed:'Recording failed',restored:'Restored',prepared:'Ready',idle:'Ready'};
const stateText=st=>stateNames[st]||String(st||'').replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
const verdictLabel=v=>({supported:'Supported',unsupported:'Unsupported',contradicted:'Contradicted',unverified:'Unverified'})[v]||'Unverified';
const whenText=iso=>{const d=new Date(iso);return isNaN(d)?String(iso||''):d.toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});};
const nf=n=>Number(n||0).toLocaleString();
const modelText=id=>(catalogModels.find(m=>m.id===id)?.label)||String(id||'').replace(/^gpt-/i,'GPT-').replace(/-([a-z])/g,(m,c)=>' '+c.toUpperCase());
const tierText=t=>({priority:'Fast',default:'Standard',flex:'Flex'})[t]||t;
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
function nativeUpdateStart(){
  const r=snapshot?.run,active=r&&!nativeTerminal.has(r.state);thinkerConfiguration.setLocked(Boolean(r));
  $('start').disabled=Boolean(r)||!thinkerConfiguration.get().ok;$('start').textContent=r?'Research '+r.state:'Start research ↗';
  $('pause').disabled=!active||!['running','paused','pausing'].includes(r.state);$('pause').textContent=['paused','pausing'].includes(r?.state)?'Resume':'Pause after round';
  $('stop').disabled=!active;$('stop').textContent='Stop now';
  $('start').hidden=Boolean(r);const pill=$('run-pill');if(pill){const state=r?.state||snapshot?.state;pill.hidden=!state;if(state){pill.dataset.tone=toneOf(state);$('run-pill-text').textContent=stateText(state);}}
  const recovery=$('native-recover');if(recovery){recovery.disabled=!r||!(r.recorder?.pendingSources||r.recorder?.evidencePending)||(!active&&r.termination?.status!=='confirmed');}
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
  if(links.childNodes.length)pop.append(links);
  badge.onclick=()=>{const open=pop.hidden;pop.hidden=!open;badge.setAttribute('aria-expanded',String(open));};
  head.append(badge);row.append(head,pop);
  return row;
}
function showFeedback(content){
  const panel=$('native-feedback-body');panel.replaceChildren();
  const verMap=new Map((content.verifications??[]).map(v=>[v.claim_id||v.claimId,v]));
  for(const finding of content.feedback?.findings??[]){panel.append(buildClaimElement(finding,verMap.get(finding.id)));}
  for(const question of content.feedback?.questions??[]){const p=document.createElement('p');p.textContent=question.question+' · '+String(question.status).replaceAll('_',' ')+(question.decision?'. Decision: '+question.decision:'');panel.append(p);}
  for(const e of content.evidence??[]){
    const item=document.createElement('details');item.id=e.uid;
    const title=document.createElement('summary');title.textContent=String(e.payload.status).replace(/^./,c=>c.toUpperCase())+' · '+e.payload.provenance;
    const pre=document.createElement('pre');pre.textContent=e.payload.text;
    item.append(title,pre);
    if(e.assets?.length){
      const thumbs=document.createElement('div');thumbs.className='evidence-thumbs';
      for(const a of e.assets){const img=document.createElement('img');img.src=a.url;img.alt=a.filename;img.loading='lazy';thumbs.append(img);}
      item.append(thumbs);
    }
    panel.append(item);
  }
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
    const chevron=document.createElementNS('http://www.w3.org/2000/svg','svg');
    chevron.setAttribute('viewBox','0 0 24 24');chevron.setAttribute('fill','none');
    chevron.setAttribute('stroke','currentColor');chevron.setAttribute('stroke-width','2');
    const path=document.createElementNS('http://www.w3.org/2000/svg','path');
    path.setAttribute('d','M19 9l-7 7-7-7');path.setAttribute('stroke-linecap','round');path.setAttribute('stroke-linejoin','round');
    chevron.append(path);
    toggleBtn.append(toggleLabel,chevron);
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
    if(!wanted.has(id)){entry.sectionEl.remove();renderedSections.delete(id);}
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
    if(currentAtIdx!==entry.sectionEl)container.insertBefore(entry.sectionEl,currentAtIdx||null);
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
    if(location.hash&&location.hash.length>1){
      const targetId=decodeURIComponent(location.hash.slice(1));
      if(jumpToSection(targetId))history.replaceState(null,'',location.pathname+location.search);
    }
  }catch(e){showBanner('notebook',"The notebook couldn't be refreshed. Showing the last saved version.",'Try again',()=>{contentVersion=null;void fetchContent(snapshot);});}finally{document.body.classList.remove('is-loading');contentRequest=null;if(snapshot&&snapshot.contentVersion!==version)void fetchContent(snapshot);}
}
function nativeRender(result){
  const s=result?.structuredContent;if(!s?.id)return;
  if(snapshot?.id===s.id&&s.eventCount<snapshot.eventCount)return;
  if(snapshot?.id&&snapshot.id!==s.id){renderedSections.clear();contentVersion=null;}
  sessionId=s.id;snapshot=s;mode='live';canPoll=true;const r=s.run;
  document.body.classList.add('native');document.body.classList.toggle('has-run',Boolean(r));document.body.dataset.state=r?.state||s.state||'idle';
  if($('team-count'))$('team-count').textContent='3';
  $('objective').value=s.goal;$('objective').readOnly=true;$('objective').disabled=false;$('objective').setAttribute('aria-label','Research objective (read only)');$('revision').textContent='Revision '+s.revision;
  $('doc-title').textContent='Research notebook';$('doc-lede').textContent='A living synthesis of everything the thinker has published. Every claim links back to its source round.';
  $('doc-footer').textContent='End of synthesis';$('privacy-label').textContent='Local workspace';$('mode-label').textContent='';
  $('demo-note').textContent=r?.error?r.error:(r?.toolCalls?r.toolCalls+(r.toolCalls===1?' tool call was':' tool calls were')+' observed. Thinkers normally work without tools.':'Thinkers work without tools, so rounds go to thinking.');
  $('connection-detail').textContent='Your notebook is stored on this computer. Research text is sent through your ChatGPT account for model processing.';renderDiag(s,r);
  if(!r?.config?.maxRounds)$('iteration').textContent=String(r?.sourceCount??0);$('event-count').textContent=String(s.eventCount);
  $('elapsed').textContent=r?.startedAt?'':'—';tickElapsed();clearInterval(elapsedTimer);elapsedTimer=r?.startedAt&&!r.finishedAt&&!nativeTerminal.has(r.state)?setInterval(tickElapsed,1000):null;
  const cfg=r?.config,thinkerCount=cfg?.thinkers?.length||1,maxRounds=cfg?.maxRounds,doneRounds=r?.sourceCount??0;
  if(maxRounds){$('iteration').textContent=doneRounds+' / '+maxRounds*thinkerCount;$('progress').style.width=Math.min(100,doneRounds/(maxRounds*thinkerCount)*100)+'%';}else $('progress').style.width='0%';
  const receipt=role=>(r?.receipts||[]).find(x=>x.role===role),tr=receipt('thinker'),tk=receipt('tracker');
  if(tr)$('thinker-model').textContent=modelText(tr.model)+' · '+tr.reasoningEffort+' · '+tierText(tr.serviceTier);else if(cfg?.thinkers?.[0])$('thinker-model').textContent=modelText(cfg.thinkers[0].modelId)+' · '+cfg.thinkers[0].reasoning;
  if(tk)$('tracker-model').textContent=modelText(tk.model)+' · '+tk.reasoningEffort+' · '+tierText(tk.serviceTier);else if(cfg?.tracker)$('tracker-model').textContent=modelText(cfg.tracker.modelId)+' · '+cfg.tracker.reasoning;
  const running=r?.state==='running';$('thinker').classList.toggle('active',running&&(r.thinkers||[]).some(t=>!['finished','completed','limited','failed','stopped'].includes(t.status)));$('tracker').classList.toggle('active',running&&Boolean(r.trackerBusy));
  $('thinker').classList.toggle('done',r?.state==='completed');$('tracker').classList.toggle('done',r?.state==='completed');
  const v=r?.verifier;
  if($('verifier')){
    const vBusy=Boolean(r?.verifierBusy||v?.status==='verifying');
    const vDone=Boolean(v&&v.totalCount>0&&v.verifiedCount>=v.totalCount&&!vBusy);
    $('verifier').classList.toggle('active',vBusy);
    $('verifier').classList.toggle('done',vDone||r?.state==='completed');
    $('verifier-status').textContent=!r?'Not started':v?.error?'Needs attention · '+v.error:vBusy?'Verifying · '+(v?.verifiedCount??0)+' of '+(v?.totalCount??0)+' claims':v?.totalCount?(v.verifiedCount>=v.totalCount?'Up to date · '+v.verifiedCount+' of '+v.totalCount+' claims verified':'Pending · '+v.verifiedCount+' of '+v.totalCount+' claims'):'Waiting for findings';
  }
  const facts=$('run-facts');if(facts){facts.replaceChildren();fact(facts,'Thinkers',cfg?.thinkers?.length);fact(facts,'Tool calls',r?.toolCalls);if(cfg?.maxMinutes)fact(facts,'Time limit',cfg.maxMinutes+' min');if(r?.startedAt)fact(facts,'Started',new Date(r.startedAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}));}
  const live=r&&!nativeTerminal.has(r.state);const tStat=t=>t.status==='finished'?'Finished':!live?stateText(r.state):t.status==='thinking'?'Thinking'+(t.round?' · round '+t.round:''):t.status==='paused'?'Paused':/^waiting/.test(t.status)?'Waiting for the tracker':'Ready';const multi=(r?.thinkers?.length||0)>1;$('thinker-status').textContent=r?.thinkers?.length?r.thinkers.map(t=>(multi?'Thinker '+t.thinker+': ':'')+tStat(t)).join(' · '):r?'Waiting to start':'Not started';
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
          meta.append(pill,title,when);
          const snip=document.createElement('div');snip.className='search-hit-snippet';
          renderSnippetInto(snip,hit.snippet);
          btn.append(meta,snip);
          btn.onclick=()=>{
            panel.hidden=true;
            if(hit.sessionId===sessionId){
              if(!jumpToSection(hit.recordId)){
                if(hit.recordType==='evidence'){formShowPane('evidence',true);const el=document.getElementById(hit.recordId);if(el){el.open=true;el.scrollIntoView({block:'center'});}}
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
  $('studio-search').addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>void runStudioSearch(),180);});
  $('studio-search').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();clearTimeout(searchTimer);void runStudioSearch();}if(e.key==='Escape'){$('search-panel').hidden=true;}});
}
let bannerKind=null;
function showBanner(kind,text,action,fn){bannerKind=kind;globalThis.formBanner?.(text,action,fn);}
function clearBanner(){bannerKind=null;globalThis.formBanner?.('');}
function renderDiag(s,r){let d=$('diag');if(!d){d=document.createElement('dl');d.id='diag';d.className='diag';$('connection-detail').after(d);}d.replaceChildren();
  fact(d,'Research host',r?.hostConnected?'Active':'Not running');fact(d,'Session',stateText(r?.state||s.state));fact(d,'Saved revisions',s.revision);fact(d,'Export',s.export?.fresh?'Up to date':'Will refresh on export');
  if(r?.termination?.status)fact(d,'Shutdown',stateText(r.termination.status));fact(d,'Tool calls observed',r?.toolCalls??0);}
new MutationObserver(()=>{const t=$('stream-state').textContent;if(/^Refresh stopped/.test(t))document.body.classList.remove('is-loading');if(/^Refresh stopped/.test(t))showBanner('refresh',"Live updates stopped. The last saved notebook is still shown.",'Reconnect',()=>{clearBanner();canPoll=true;void refresh();});}).observe($('stream-state'),{childList:true,characterData:true,subtree:true});
globalThis.goalLoopNative={render:nativeRender,updateStart:nativeUpdateStart};
function details(id,title){const d=document.createElement('details');d.id=id;const summary=document.createElement('summary');summary.textContent=title;d.append(summary);return d;}
const draft=details('native-draft','Being written now');draft.open=true;$('document-sections').before(draft);
const freshness=document.createElement('p');freshness.id='native-freshness';$('document-sections').before(freshness);
const feedback=details('native-feedback','Evidence and feedback'),feedbackBody=document.createElement('div');feedbackBody.id='native-feedback-body';feedback.append(feedbackBody);
const form=document.createElement('form');form.innerHTML='<label>What did you find?<textarea id="native-evidence-text" required maxlength="100000" rows="5"></textarea></label><label>Where it came from<input id="native-evidence-provenance" placeholder="A URL, document or command" required maxlength="4000"></label><label>Version or date<input id="native-evidence-revision" placeholder="e.g. commit, edition or date" required maxlength="256"></label><label>How sure is it?<select id="native-evidence-status"><option value="reported">Reported</option><option value="observed">Observed</option><option value="hypothesis">Hypothesis</option><option value="stale">Stale</option></select></label><label>Attach local images (PNG, JPEG, WebP)<input id="native-evidence-files" type="file" accept="image/png,image/jpeg,image/webp" multiple></label><button type="submit">Add evidence</button><p id="native-evidence-result" role="status"></p>';feedback.append(form);feedback.open=true;$('pane-evidence').append(feedback);
const readFileAsBase64=file=>new Promise((resolve,reject)=>{const fr=new FileReader();fr.onload=()=>{const s=String(fr.result||'');resolve(s.slice(s.indexOf(',')+1));};fr.onerror=()=>reject(new Error('Could not read '+file.name));fr.readAsDataURL(file);});
form.onsubmit=async e=>{e.preventDefault();const fileInput=$('native-evidence-files');const files=[...(fileInput?.files??[])];const button=form.querySelector('button');button.disabled=true;try{const attachments=files.length?await Promise.all(files.map(async f=>({filename:f.name,mimeType:f.type,dataBase64:await readFileAsBase64(f)}))):undefined;const payload={text:$('native-evidence-text').value,provenance:$('native-evidence-provenance').value,sourceRevision:$('native-evidence-revision').value,status:$('native-evidence-status').value,...(attachments?{attachments}:{})};const key=JSON.stringify(payload);if(evidenceRetry?.key!==key)evidenceRetry={key,requestId:crypto.randomUUID(),observedAt:new Date().toISOString(),expectedInputRevision:snapshot.inputRevision};const route=attachments?'evidence-upload':'evidence';await nativeRequest(route,{sessionId,evidence:{...payload,requestId:evidenceRetry.requestId,observedAt:evidenceRetry.observedAt,expectedInputRevision:evidenceRetry.expectedInputRevision}});$('native-evidence-result').textContent='';globalThis.formToast?.('Evidence added · the thinker sees it next round');evidenceRetry=null;form.reset();void refresh();}catch(error){$('native-evidence-result').textContent=error.message;if(error.message.startsWith('Stale input revision')){evidenceRetry=null;$('native-evidence-result').textContent='The research moved on while you were typing. Submit again to add it to the latest round.';}}finally{button.disabled=false;}};
const sources=details('native-sources','Source rounds'),sourceList=document.createElement('div'),sourceButton=document.createElement('button');sourceButton.textContent='Load source rounds';sourceButton.className='secondary';sources.append(sourceList,sourceButton);sources.open=true;$('pane-sources').append(sources);
document.addEventListener('click',event=>{const href=event.target.closest('a')?.getAttribute('href');if(!href?.startsWith('#evidence-'))return;const target=document.getElementById(href.slice(1));if(!target)return;event.preventDefault();formShowPane('evidence',true);feedback.open=true;target.open=true;target.scrollIntoView({block:'center'});});
document.addEventListener('click',async event=>{const href=event.target.closest('a')?.getAttribute('href');if(!href?.startsWith('#source-'))return;event.preventDefault();const id=href.slice(1);try{let target=document.getElementById(id);if(!target){const s=await nativeRequest('source',{sessionId,sourceId:id});target=details(s.uid,'Round '+s.round+' · Thinker '+s.thinker);const body=document.createElement('div');renderResearchMarkdown(body,s.text);target.append(body);sourceList.append(target);}formShowPane('sources',true);sources.open=true;target.open=true;target.scrollIntoView({block:'center'});}catch(e){status(e.message);}});
sourceButton.onclick=async()=>{sourceButton.disabled=true;try{const p=await nativeRequest('sources',{sessionId,after:sourceCursor,limit:4});for(const s of p.items){if(document.getElementById(s.uid))continue;const d=details(s.uid,'Round '+s.round+' · Thinker '+s.thinker),body=document.createElement('div');renderResearchMarkdown(body,s.text);d.append(body);sourceList.append(d);}sourceCursor=p.nextCursor;sourceButton.textContent=p.hasMore?'Load more rounds':'Check for new rounds';}catch(e){showBanner('sources',"Source rounds couldn't be loaded. "+e.message,'Try again',()=>{clearBanner();sourceButton.click();});}finally{sourceButton.disabled=false;}};
const history=details('native-history','Saved revisions'),historyList=document.createElement('div'),historyButton=document.createElement('button');historyButton.textContent='Load revisions';history.append(historyList,historyButton);history.open=true;$('pane-history').append(history);$('doc-tabs').hidden=false;
const compareButton=document.createElement('button'),comparison=document.createElement('div');compareButton.textContent='Compare the last two';compareButton.disabled=true;comparison.className='native-comparison';history.append(compareButton,comparison);
compareButton.onclick=()=>{comparison.replaceChildren();for(const r of loadedRevisions.slice(-2)){const section=document.createElement('section'),title=document.createElement('h3'),body=document.createElement('div');title.textContent='Revision '+r.number+' · '+whenText(r.created_at);renderResearchMarkdown(body,r.markdown);section.append(title,body);comparison.append(section);}formShowPane('history',true);comparison.scrollIntoView({block:'start'});};
historyButton.onclick=async()=>{historyButton.disabled=true;try{const p=await nativeRequest('revisions',{sessionId,after:historyCursor,limit:4});for(const r of p.items){loadedRevisions.push(r);r.number=loadedRevisions.length;const d=details('revision-'+r.sequence,'Revision '+r.number+' · '+whenText(r.created_at)),body=document.createElement('div');renderResearchMarkdown(body,r.markdown);d.append(body);historyList.append(d);}historyCursor=p.nextCursor;compareButton.disabled=loadedRevisions.length<2;historyButton.textContent=p.hasMore?'Load more revisions':'Check for new revisions';}catch(e){showBanner('history',"Revisions couldn't be loaded. "+e.message,'Try again',()=>{clearBanner();historyButton.click();});}finally{historyButton.disabled=false;}};
const recover=document.createElement('button');recover.id='native-recover';recover.textContent='Recover recording';$('stop').after(recover);recover.onclick=async()=>{try{nativeRender({structuredContent:await nativeRequest('control',{sessionId,action:'recover_recording'})});globalThis.formToast?.('Recording recovered');}catch(e){showBanner('control',"Recovery didn't finish. "+e.message);}};
$('start').onclick=async()=>{const c=thinkerConfiguration.get();if(!c.ok||!sessionId)return;try{$('start').disabled=true;nativeRender({structuredContent:await nativeRequest('start',{sessionId,configuration:{thinkers:c.thinkers,maxRounds:Number($('native-rounds').value),maxMinutes:Number($('native-minutes').value)}})});}catch(e){showBanner('control',"Research couldn't start. "+e.message);nativeUpdateStart();}};
$('pause').onclick=async()=>{try{nativeRender({structuredContent:await nativeRequest('control',{sessionId,action:['paused','pausing'].includes(snapshot?.run?.state)?'resume':'pause'})});}catch(e){showBanner('control',"That didn't go through. "+e.message);}};
$('stop').onclick=async()=>{if(globalThis.formConfirmStop&&!(await formConfirmStop()))return;try{$('stop').disabled=true;nativeRender({structuredContent:await nativeRequest('control',{sessionId,action:'stop'})});}catch(e){showBanner('control',"Research didn't stop. "+e.message);nativeUpdateStart();}};
$('export').onclick=async()=>{try{const pack=await nativeRequest('export',{sessionId});const doc=await nativeRequest('document',{sessionId});const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([doc.markdown],{type:'text/markdown'}));a.download='research.md';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);globalThis.formToast?.('Saved research.md · full package kept locally');}catch(e){globalThis.formToast?.("Export failed. "+e.message,'bad');}};
const limits=details('native-limits','Research limits');limits.className='thinker-settings';const limitBody=document.createElement('div');limitBody.className='thinker-settings-body';limitBody.innerHTML='<label>Rounds per thinker <input id="native-rounds" type="number" min="1" max="10000" value="12"></label><label>Minutes <input id="native-minutes" type="number" min="1" max="1440" value="30"></label>';limits.append(limitBody);$('thinker-config').after(limits);
const settingsLoading=document.createElement('div');settingsLoading.className='settings-loading';settingsLoading.textContent='Loading models…';$('thinker-config').before(settingsLoading);$('thinker-config').hidden=true;limits.hidden=true;
function loadCatalog(){settingsLoading.hidden=false;settingsLoading.textContent='Loading models…';return fetch('/api/runtime/catalog').then(async r=>{const c=await r.json();if(!r.ok)throw new Error(c.error);catalogModels=Array.isArray(c.models)?c.models:[];configureThinkers(c);settingsLoading.hidden=true;$('thinker-config').hidden=false;limits.hidden=false;if(bannerKind==='catalog')clearBanner();if(snapshot)nativeRender({structuredContent:snapshot});}).catch(e=>{settingsLoading.textContent='Models unavailable';if(!snapshot?.run)showBanner('catalog',"Models couldn't be loaded, so research can't start yet.",'Try again',()=>{clearBanner();loadCatalog();});});}
loadCatalog();
