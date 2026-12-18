import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,writeFileSync,unlinkSync,existsSync,readdirSync,mkdirSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {Store,digest} from '../native/store.mjs';
import {Runtime,configuration} from '../native/runtime.mjs';
import {serve} from '../native/server.mjs';
import {toolService} from '../native/tools.mjs';
import {parseMermaid,parseVegaLite} from '../native/visuals.mjs';

// Minimal valid 1x1 PNG (68 bytes)
const TINY_PNG_BASE64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_BUF=Buffer.from(TINY_PNG_BASE64,'base64');

function setupVerifierHost(t,{verdictMode='normal',usageGuardMode=false}={}){
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-vsv-'));
  const store=new Store(dir);
  let client;
  class VerifierFakeHost extends EventEmitter{
    constructor(){
      super();
      this.closed=false;
      this.threads=[];
      this.counts=new Map();
      this.verifierCalls=0;
      this.thinkerTwoBeforeVerifier=false;
      this.verifierThreadId=null;
      client=this;
    }
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async thread(choice){
      const idx=this.threads.length;
      const a={threadId:'thread-'+idx,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:'max'};
      this.threads.push(a);
      return a;
    }
    async request(method,p){
      if(method==='turn/interrupt')return {};
      if(method!=='turn/start')throw new Error('Unexpected method');
      const n=(this.counts.get(p.threadId)||0)+1;
      this.counts.set(p.threadId,n);
      const turnId=p.threadId+'-turn-'+n;
      const isThinker=p.threadId==='thread-0';
      const isTracker=p.threadId==='thread-1';
      const isVerifier=!isThinker&&!isTracker;
      if(isThinker&&n===2)this.thinkerTwoBeforeVerifier=this.verifierCalls===0;
      if(isVerifier){this.verifierCalls++;this.verifierThreadId=p.threadId;}
      const publish=()=>{
        if(this.closed)return;
        let text;
        if(isThinker){
          text=n===1
            ?'Checkout p99 latency increased by 410ms after release 2.14 due to connection pool starvation.\n<!-- loop:continue -->'
            :'Confirmed pool size was capped at 10 in production config.\n<!-- loop:complete -->';
        }else if(isTracker){
          const srcUid=store.sources(id)[0]?.uid;
          const findings=[
            {
              id:'f1',
              kind:'new',
              summary:'Checkout p99 latency increased by 410ms after release 2.14.',
              sourceIds:srcUid?[srcUid]:[],
              evidenceIds:[],
            },
            {
              id:'f2',
              kind:'uncertainty',
              summary:'Redis failover caused a 12-second outage in eu-west.',
              sourceIds:srcUid?[srcUid]:[],
              evidenceIds:[],
            },
            {
              id:'f3',
              kind:'new',
              summary:'Memory usage stayed below 50% across all pods.',
              sourceIds:[],
              evidenceIds:[],
            },
          ];
          text=JSON.stringify({
            markdown:'## Synthesis\n\nCheckout p99 latency increased by 410ms after release 2.14.\n',
            feedback:{findings,questions:[],nextDirections:[]},
          });
        }else{
          // Verifier response
          if(verdictMode==='error'){
            this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'failed',error:{message:'verifier unavailable'}}}});
            return;
          }
          text=JSON.stringify({
            verdicts:[
              {claimId:'f1',verdict:'supported',rationale:'Matches source-1 verbatim: checkout p99 latency increased by 410ms after release 2.14.'},
              {claimId:'f2',verdict:'contradicted',rationale:'No Redis failover or eu-west outage is mentioned in source-1.'},
            ],
          });
        }
        if(usageGuardMode&&isTracker){
          // Emit high token usage so verifier hits maxTokens guard
          this.emit('notification',{method:'thread/tokenUsage/updated',params:{threadId:p.threadId,turnId,tokenUsage:{last:{inputTokens:40000,outputTokens:15000}}}});
        }
        this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-item',text,phase:'final_answer'}}});
        this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
      };
      if(isVerifier)setTimeout(publish,25);
      else if(isTracker)setTimeout(publish,15);
      else publish();
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async close(){if(this.closed)return;this.closed=true;this.emit('disconnect',new Error('closed'));}
  }
  const runtime=new Runtime(store,{clientFactory:()=>new VerifierFakeHost()});
  const id=store.prepare({goal:'Investigate checkout timeout spikes after release 2.14',requestId:'req-vsv-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,runtime,id,dir,get client(){return client;}};
}

const baseConfig={thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:2,maxMinutes:1};

test('async claim verifier runs post-tracker without blocking thinkers and stores verdicts + unverified uncited claims',async t=>{
  const s=setupVerifierHost(t);
  s.runtime.start(s.id,baseConfig);
  await s.runtime.runs.get(s.id).task;
  const status=s.runtime.status(s.id,{includeDocument:true});
  assert.equal(status.state,'completed');
  assert.equal(s.client.thinkerTwoBeforeVerifier,true,'thinker round 2 must not wait for verifier');
  assert.ok(s.client.verifierCalls>=1,'verifier should run for cited findings');
  const verdicts=s.store.latestVerifications(s.id);
  const byClaim=new Map(verdicts.map(v=>[v.claim_id,v]));
  assert.equal(byClaim.get('f1')?.verdict,'supported');
  assert.match(byClaim.get('f1')?.rationale||'',/410ms/);
  assert.equal(byClaim.get('f2')?.verdict,'contradicted');
  assert.equal(byClaim.get('f3')?.verdict,'unverified');
  assert.equal(status.run.verifier.status,'current');
  assert.ok(status.run.verifier.verifiedCount>=2);
  // Verdicts appear in sectioned notebook content
  const sec=s.store.sections(s.id);
  assert.ok(Array.isArray(sec.verifications)&&sec.verifications.length>=3);
});

test('verifier failure is non-fatal and preserves completed session',async t=>{
  const s=setupVerifierHost(t,{verdictMode:'error'});
  s.runtime.start(s.id,baseConfig);
  await s.runtime.runs.get(s.id).task;
  const status=s.runtime.status(s.id);
  assert.equal(status.state,'completed');
  assert.equal(status.run.verifier.status,'error');
  assert.match(status.run.verifier.error||'',/verifier unavailable/);
});

test('verifier respects maxTokens usage guard and skips LLM verification when budget exhausted',async t=>{
  const s=setupVerifierHost(t,{usageGuardMode:true});
  s.runtime.start(s.id,{...baseConfig,maxTokens:10000});
  await s.runtime.runs.get(s.id).task;
  assert.equal(s.client.verifierCalls,0,'verifier should be skipped when token budget is exceeded');
});

test('SQLite FTS5 cross-session search indexes objectives, rounds, notes, and evidence with filters and MCP tool',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-fts-'));
  const store=new Store(dir);
  const runtime=new Runtime(store);
  const web=await serve(runtime);
  let storeClosed=false,store2=null;
  t.after(async()=>{await web.close();await runtime.close();if(store2)store2.close();if(!storeClosed)store.close();rmSync(dir,{recursive:true,force:true});});

  const s1=store.prepare({goal:'Investigate checkout timeout spikes in payment gateway',requestId:'fts-1'});
  store.source(s1,{turnId:'t1-1',threadId:'th-1',thinker:1,round:1,model:'gpt-6-astra',text:'Connection pool exhaustion caused 410ms checkout latency spikes.'});
  store.record(s1,1,'## Tracker Note\n\nPool starvation confirmed on checkout-api.',{findings:[],questions:[],nextDirections:[]});
  store.submitEvidence(s1,{requestId:'ev-1',expectedInputRevision:1,text:'p99 checkout latency hit 1240ms during peak traffic.',provenance:'Grafana latency snapshot',sourceRevision:'release-2.14',observedAt:'2026-12-08T01:00:00Z',status:'observed'});

  const s2=store.prepare({goal:'Audit Redis cache eviction policy for catalog service',requestId:'fts-2'});
  store.source(s2,{turnId:'t2-1',threadId:'th-2',thinker:1,round:1,model:'gpt-6-astra',text:'Catalog cache eviction increased miss rate during checkout flash sales.'});

  // Cross-session search matches both sessions
  const cross=store.search({query:'checkout'});
  assert.ok(cross.total>=4,'should match across both sessions and multiple record types');
  assert.equal(cross.groups.length,2,'should group hits into 2 sessions');
  assert.ok(cross.results.every(r=>r.snippet.includes('<mark>')),'snippets should highlight matched terms');

  // Filter by sessionId
  const onlyS2=store.search({query:'checkout',sessionId:s2});
  assert.equal(onlyS2.total,1);
  assert.equal(onlyS2.results[0].sessionId,s2);
  assert.equal(onlyS2.results[0].recordType,'round');

  // Filter by recordType
  const onlyEvidence=store.search({query:'checkout',recordType:'evidence'});
  assert.equal(onlyEvidence.total,1);
  assert.equal(onlyEvidence.results[0].recordType,'evidence');

  // Special FTS5 characters should not throw
  const special=store.search({query:'checkout "p99" (latency) OR NOT * : ^'});
  assert.ok(Array.isArray(special.results));

  // HTTP POST /api/runtime/search
  const res=await fetch(web.origin+'/api/runtime/search',{
    method:'POST',
    headers:{origin:web.origin,'content-type':'application/json'},
    body:JSON.stringify({query:'starvation',recordType:'note'}),
  });
  assert.equal(res.status,200);
  const body=await res.json();
  assert.equal(body.total,1);
  assert.equal(body.results[0].recordType,'note');

  // MCP tool goal_loop_search
  const callTool=toolService(runtime,web);
  const parsed=await callTool('goal_loop_search',{query:'eviction'});
  assert.equal(parsed.total,2);
  assert.ok(parsed.results[0].url.startsWith(web.origin));

  // Startup backfill test: wipe search_index, reopen Store, verify backfill restores hits
  store.db.exec('DELETE FROM search_index');
  assert.equal(store.search({query:'starvation'}).total,0);
  store.close();storeClosed=true;
  store2=new Store(dir);
  assert.equal(store2.search({query:'starvation'}).total,1,'backfillSearchIndex should repopulate FTS5 index on startup');
});

test('sectioned notebook delivery returns discrete sections with stable hashes across appends',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-sec-'));
  const store=new Store(dir);
  const runtime=new Runtime(store);
  const web=await serve(runtime);
  t.after(async()=>{await web.close();await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  const id=store.prepare({goal:'Sectioned notebook test',requestId:'sec-1'});
  store.source(id,{turnId:'sec-t1',threadId:'sec-th1',thinker:1,round:1,model:'gpt-6-astra',text:'Round 1 findings.'});
  const first=store.sections(id);
  assert.equal(first.sections.length,2); // objective + source-1
  const objHash=first.sections[0].hash;
  const r1Id=first.sections[1].id;
  const r1Hash=first.sections[1].hash;

  store.source(id,{turnId:'sec-t2',threadId:'sec-th1',thinker:1,round:2,model:'gpt-6-astra',text:'Round 2 findings.'});
  store.record(id,2,'## Summary\n\nAll done.',{findings:[],questions:[],nextDirections:[]});
  const res=await fetch(web.origin+'/api/runtime/sections',{
    method:'POST',
    headers:{origin:web.origin,'content-type':'application/json'},
    body:JSON.stringify({sessionId:id}),
  });
  assert.equal(res.status,200);
  const second=await res.json();
  assert.equal(second.sections.length,4); // objective + note-1 + 2 sources
  assert.equal(second.sections.find(x=>x.id==='objective').hash,objHash,'unchanged objective hash must remain stable');
  assert.equal(second.sections.find(x=>x.id===r1Id).hash,r1Hash,'unchanged round 1 hash must remain stable');
  assert.ok(second.sections.some(x=>x.kind==='note'),'tracker note section should be present');
  assert.equal(second.sections.filter(x=>x.kind==='round').length,2,'both round sections should be present');
});

test('local PNG evidence attachments are validated, served safely, and hash-verified in research package export/restore',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-img-'));
  const store=new Store(dir);
  const runtime=new Runtime(store);
  const web=await serve(runtime);
  t.after(async()=>{await web.close();await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  const id=store.prepare({goal:'Evidence image attachment test',requestId:'img-1'});
  // Reject SVG / invalid magic bytes
  assert.throws(()=>store.submitEvidence(id,{
    requestId:'bad-svg',expectedInputRevision:1,text:'Bad attachment',provenance:'unit-test',sourceRevision:'r1',observedAt:'2026-12-08T01:00:00Z',status:'observed',
    attachments:[{filename:'xss.svg',mimeType:'image/svg+xml',dataBase64:Buffer.from('<svg onload=alert(1)/>').toString('base64')}],
  }),/Unsupported image|PNG, JPEG, or WebP/i);
  assert.throws(()=>store.submitEvidence(id,{
    requestId:'bad-png',expectedInputRevision:1,text:'Spoofed PNG',provenance:'unit-test',sourceRevision:'r1',observedAt:'2026-12-08T01:00:00Z',status:'observed',
    attachments:[{filename:'fake.png',mimeType:'image/png',dataBase64:Buffer.from('not a real png').toString('base64')}],
  }),/do not match/i);

  // Accept valid PNG via HTTP /api/runtime/evidence-upload
  const uploadRes=await fetch(web.origin+'/api/runtime/evidence-upload',{
    method:'POST',
    headers:{origin:web.origin,'content-type':'application/json'},
    body:JSON.stringify({
      sessionId:id,
      evidence:{
        requestId:'ev-img-1',
        expectedInputRevision:1,
        text:'CPU hotspot in connection pool mutex.',
        provenance:'Flamegraph screenshot',
        sourceRevision:'release-2.14',
        observedAt:'2026-12-08T01:05:00Z',
        status:'observed',
        attachments:[{filename:'flamegraph.png',mimeType:'image/png',dataBase64:TINY_PNG_BASE64}],
      },
    }),
  });
  assert.equal(uploadRes.status,200);
  const uploaded=await uploadRes.json();
  assert.equal(uploaded.assets.length,1);
  const asset=uploaded.assets[0];
  assert.equal(asset.sha256,createHash('sha256').update(TINY_PNG_BUF).digest('hex'));

  // Serve image via GET /api/runtime/asset/:sessionId/:assetFile
  const imgRes=await fetch(web.origin+asset.url);
  assert.equal(imgRes.status,200);
  assert.equal(imgRes.headers.get('content-type'),'image/png');
  assert.equal(imgRes.headers.get('x-content-type-options'),'nosniff');
  const bytes=Buffer.from(await imgRes.arrayBuffer());
  assert.deepEqual(bytes,TINY_PNG_BUF);

  // Path traversal / invalid asset name rejected
  const badAsset=await fetch(web.origin+`/api/runtime/asset/${id}/..%2Fstore.sqlite`);
  assert.equal(badAsset.status,404);

  // Record a source + tracker revision, save a verification verdict, and export package
  const src=store.source(id,{turnId:'img-t1',threadId:'img-th1',thinker:1,round:1,model:'gpt-6-astra',text:'Flamegraph shows mutex contention in pool.'});
  store.record(id,src.sequence,'## Note\n\nMutex contention observed.',{findings:[],questions:[],nextDirections:[]});
  const rev=store.latest(id);
  store.saveVerifications(id,rev.sequence,[{claimId:'f1',claimHash:'abc123',verdict:'supported',rationale:'Verified against evidence',references:[uploaded.evidenceId]}]);
  const pkgInfo=store.package(id);
  assert.equal(pkgInfo.verificationCount,1);
  assert.equal(pkgInfo.assetCount,1);
  const bundle=JSON.parse(readFileSync(pkgInfo.path,'utf8'));
  assert.equal(bundle.payload.verifications.length,1);
  assert.equal(bundle.payload.assets.length,1);
  assert.equal(bundle.payload.assets[0].sha256,asset.sha256);
  assert.equal(Store.verifyPackage(bundle).valid,true);

  // Tampering with asset hash fails verification
  const tampered=structuredClone(bundle);
  tampered.payload.assets[0].sha256='0'.repeat(64);
  assert.throws(()=>Store.verifyPackage(tampered),/hash mismatch/i);

  // Restore into fresh store preserves verifications and assets
  const dir2=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-restore-'));
  const store2=new Store(dir2);
  t.after(()=>{store2.close();rmSync(dir2,{recursive:true,force:true});});
  const restored=store2.restore(bundle,'restore-req-1');
  assert.equal(store2.latestVerifications(restored.id).length,1);
  assert.equal(store2.assets(restored.id).length,1);
  const restoredAsset=store2.readAsset(restored.id,`${asset.id}.png`);
  assert.deepEqual(restoredAsset.bytes,TINY_PNG_BUF);

  // Verbatim Markdown export includes local asset reference
  const md=store.document(id);
  assert.match(md,/flamegraph\.png/);
  assert.match(md,/\/api\/runtime\/asset\//);
});

test('visual parsers handle Mermaid and Vega-Lite safely and reject malformed specs',()=>{
  const flow=parseMermaid('flowchart LR\n  A[Client] --> B{API Gateway}\n  B -->|timeout| C[Payment DB]');
  assert.equal(flow.type,'flowchart');
  assert.equal(flow.dir,'LR');
  assert.equal(flow.nodes.length,3);
  assert.equal(flow.edges.length,2);

  const seq=parseMermaid('sequenceDiagram\n  Client->>API: POST /checkout\n  API-->>Client: 504 Timeout');
  assert.equal(seq.type,'sequence');
  assert.equal(seq.participants.length,2);
  assert.equal(seq.messages.length,2);

  const pie=parseMermaid('pie title Errors\n  "Timeout" : 70\n  "500" : 30');
  assert.equal(pie.type,'pie');
  assert.equal(pie.slices.length,2);

  const vl=parseVegaLite(JSON.stringify({
    title:'Checkout p99 Latency',
    mark:'line',
    data:{values:[{t:'10:00',ms:120},{t:'10:05',ms:530}]},
    encoding:{x:{field:'t',type:'ordinal'},y:{field:'ms',type:'quantitative'}},
  }));
  assert.equal(vl.title,'Checkout p99 Latency');
  assert.equal(vl.series.length,1);
  assert.equal(vl.series[0].mark,'line');
  assert.equal(vl.series[0].points.length,2);

  assert.throws(()=>parseVegaLite('{invalid json'));
  assert.throws(()=>parseVegaLite(JSON.stringify({mark:'line',data:{url:'https://evil.example/data.json'}})),/data\.values/);
  assert.throws(()=>parseMermaid('unsupportedDiagram\n  foo'));
});

test('bundled renderer exposes renderResearchMarkdown and preserves DOMPurify forbid rules',async()=>{
  const {readFileSync}=await import('node:fs');
  const bundle=readFileSync(new URL('../native/assets/renderer.js',import.meta.url),'utf8');
  assert.match(bundle,/renderResearchMarkdown/);
  assert.match(bundle,/computeLineDiff/);
  assert.match(bundle,/FORBID_TAGS:\s*\["img","style","iframe","form","input","button"\]/);
  assert.match(bundle,/FORBID_ATTR:\s*\["style"\]/);
});

// Helper: construct a minimal valid PNG buffer of exact target byte size (fast, stdlib-only).
function makeSizedPng(byteSize){
  const buf=Buffer.alloc(byteSize,0);
  TINY_PNG_BUF.copy(buf,0,0,Math.min(TINY_PNG_BUF.length,byteSize));
  return buf;
}
function rehashBundle(bundle){
  bundle.manifest=Object.fromEntries(Object.entries(bundle.payload).map(([k,v])=>[k,digest(v)]));
  return bundle;
}

test('P0 ee834bb9: fail-closed package/verifyPackage/restore/readAsset, traversal blocking, composite PK migration, and rollback cleanup',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-p0-'));
  const outsideFile=path.join(dir,'outside-sentinel.txt');
  writeFileSync(outsideFile,'SAFE_OUTSIDE');
  const storeDir=path.join(dir,'store');
  const store=new Store(storeDir);
  t.after(()=>{try{store.close();}catch{}rmSync(dir,{recursive:true,force:true});});

  const id=store.prepare({goal:'Package integrity security test',requestId:'p0-1'});
  const ev=store.submitEvidence(id,{
    requestId:'p0-ev-1',expectedInputRevision:1,text:'Observed chart',provenance:'bench',sourceRevision:'r1',
    observedAt:'2026-12-18T00:00:00Z',status:'observed',
    attachments:[{filename:'chart.png',mimeType:'image/png',dataBase64:TINY_PNG_BASE64}]
  });
  const asset=ev.assets[0];
  const src=store.source(id,{turnId:'p0-t1',threadId:'th-1',thinker:1,round:1,model:'gpt-6-astra',text:'Round 1.'});
  store.record(id,src.sequence,'## Note\n\nObserved.',{findings:[],questions:[],nextDirections:[]});

  const pkgInfo=store.package(id);
  const validBundle=JSON.parse(readFileSync(pkgInfo.path,'utf8'));
  assert.equal(Store.verifyPackage(validBundle).valid,true);

  // 1. Same-store restore TWICE (originating store + repeated restore) succeeds via composite PK (session_id, id)
  const r1=store.restore(validBundle,'same-store-restore-1');
  const r2=store.restore(validBundle,'same-store-restore-2');
  assert.notEqual(r1.id,id);assert.notEqual(r2.id,r1.id);
  assert.deepEqual(store.readAsset(r1.id,`${asset.id}.png`).bytes,TINY_PNG_BUF);
  assert.deepEqual(store.readAsset(r2.id,`${asset.id}.png`).bytes,TINY_PNG_BUF);

  // 2. Negative security fixtures for Store.verifyPackage & Store.restore (with recomputed manifest hashes!)
  const badId=structuredClone(validBundle);
  badId.payload.assets[0].id='../../outside-sentinel';
  rehashBundle(badId);
  assert.throws(()=>Store.verifyPackage(badId),/Invalid package asset id/);
  assert.throws(()=>store.restore(badId,'bad-id-restore'),/Invalid package asset id/);
  assert.equal(readFileSync(outsideFile,'utf8'),'SAFE_OUTSIDE');

  const badExt=structuredClone(validBundle);
  badExt.payload.assets[0].ext='png/../../outside-sentinel.txt';
  rehashBundle(badExt);
  assert.throws(()=>Store.verifyPackage(badExt),/Invalid package asset type or extension/);

  const badMime=structuredClone(validBundle);
  badMime.payload.assets[0].mime_type='image/svg+xml';
  badMime.payload.assets[0].ext='svg';
  rehashBundle(badMime);
  assert.throws(()=>Store.verifyPackage(badMime),/Invalid package asset type or extension/);

  const nullB64=structuredClone(validBundle);
  nullB64.payload.assets[0].dataBase64=null;
  rehashBundle(nullB64);
  assert.throws(()=>Store.verifyPackage(nullB64),/Invalid base64/);

  const nonImage=structuredClone(validBundle);
  const fakeBytes=Buffer.from('not a valid png payload');
  nonImage.payload.assets[0].dataBase64=fakeBytes.toString('base64');
  nonImage.payload.assets[0].bytes=fakeBytes.length;
  nonImage.payload.assets[0].sha256=createHash('sha256').update(fakeBytes).digest('hex');
  rehashBundle(nonImage);
  assert.throws(()=>Store.verifyPackage(nonImage),/do not match declared type/);

  const wrongBytes=structuredClone(validBundle);
  wrongBytes.payload.assets[0].bytes=TINY_PNG_BUF.length+10;
  rehashBundle(wrongBytes);
  assert.throws(()=>Store.verifyPackage(wrongBytes),/byte length mismatch/);

  const missingAsset=structuredClone(validBundle);
  missingAsset.payload.assets=[];
  rehashBundle(missingAsset);
  assert.throws(()=>Store.verifyPackage(missingAsset),/hash chain mismatch/i);

  const swappedPng=makeSizedPng(128);
  const swapped=structuredClone(validBundle);
  swapped.payload.assets[0].dataBase64=swappedPng.toString('base64');
  swapped.payload.assets[0].bytes=swappedPng.length;
  swapped.payload.assets[0].sha256=createHash('sha256').update(swappedPng).digest('hex');
  rehashBundle(swapped);
  assert.throws(()=>Store.verifyPackage(swapped),/hash chain mismatch/i);

  const packetSwap=structuredClone(validBundle);
  const p2=JSON.parse(packetSwap.payload.packets.at(-1).data);
  p2.evidence[0].assetHashes=['f'.repeat(64)];
  packetSwap.payload.packets.at(-1).data=JSON.stringify(p2);
  packetSwap.payload.packets.at(-1).hash=digest(p2);
  rehashBundle(packetSwap);
  assert.throws(()=>Store.verifyPackage(packetSwap),/assetHashes mismatch/i);

  // 3. Atomic rollback cleanup on failed restore leaves zero orphaned files
  const beforeEntries=new Set(readdirSync(storeDir));
  const origAudit=store.audit.bind(store);
  store.audit=()=>{throw new Error('simulated sqlite rollback');};
  try{
    assert.throws(()=>store.restore(validBundle,'rollback-test-req'),/simulated sqlite rollback/);
  }finally{store.audit=origAudit;}
  const afterEntries=new Set(readdirSync(storeDir));
  assert.deepEqual([...afterEntries].sort(),[...beforeEntries].sort(),'failed restore must clean up all written asset files and session dirs');

  // 4. Store.readAsset and Store.package fail closed when asset on disk is altered or deleted
  const assetDiskPath=path.join(storeDir,id,'assets',`${asset.id}.png`);
  const alteredPng=Buffer.from(TINY_PNG_BUF);
  alteredPng[alteredPng.length-1]^=0xff;
  writeFileSync(assetDiskPath,alteredPng); // same length, tampered bytes
  assert.throws(()=>store.readAsset(id,`${asset.id}.png`),/integrity mismatch/i);
  assert.throws(()=>store.package(id),/integrity mismatch/i);
  unlinkSync(assetDiskPath);
  assert.throws(()=>store.readAsset(id,`${asset.id}.png`),/missing/i);
  assert.throws(()=>store.package(id),/missing/i);

  // 5. Idempotent automatic migration of legacy global-PK evidence_assets table
  const legacyDir=path.join(dir,'legacy-store');
  mkdirSync(legacyDir,{recursive:true});
  const legacyDb=new DatabaseSync(path.join(legacyDir,'studio.sqlite'));
  legacyDb.exec("CREATE TABLE evidence_assets(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,evidence_uid TEXT NOT NULL,filename TEXT NOT NULL,mime_type TEXT NOT NULL,ext TEXT NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,created_at TEXT NOT NULL);");
  legacyDb.prepare('INSERT INTO evidence_assets VALUES(?,?,?,?,?,?,?,?,?)').run(asset.id,'old-session','ev-old','old.png','image/png','png',TINY_PNG_BUF.length,asset.sha256,'2026-12-01T00:00:00Z');
  legacyDb.close();
  const migrated=new Store(legacyDir);
  try{
    const pkCols=migrated.db.prepare('PRAGMA table_info(evidence_assets)').all().filter(c=>c.pk>0).map(c=>c.name);
    assert.deepEqual(pkCols.sort(),['id','session_id']);
    assert.equal(migrated.db.prepare('SELECT count(*) n FROM evidence_assets').get().n,1,'migration preserves existing rows');
    const mr1=migrated.restore(validBundle,'mig-r1');
    const mr2=migrated.restore(validBundle,'mig-r2');
    assert.notEqual(mr1.id,mr2.id);
  }finally{migrated.close();}
});

test('P1 ee302de0: HTTP blocks filePath uniformly, local statSync guards filePath, 28 MiB upload cap, and bracketed filenames sanitize cleanly',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-p1-up-'));
  const store=new Store(path.join(dir,'store'));
  const runtime=new Runtime(store);
  const web=await serve(runtime);
  t.after(async()=>{await web.close();await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  const id=store.prepare({goal:'Upload hardening test',requestId:'up-1'});
  const validPngPath=path.join(dir,'local-valid.png');
  writeFileSync(validPngPath,TINY_PNG_BUF);
  const subDir=path.join(dir,'a-directory');
  mkdirSync(subDir);
  const oversizedPath=path.join(dir,'oversized.png');
  writeFileSync(oversizedPath,makeSizedPng(5*1024*1024+1));
  const nonexistentPath=path.join(dir,'does-not-exist.png');
  const nonPngFile=path.join(dir,'passwd-like.txt');
  writeFileSync(nonPngFile,'root:x:0:0:root:/root:/bin/sh\n');

  const post=(route,body)=>fetch(web.origin+route,{method:'POST',headers:{origin:web.origin,'content-type':'application/json'},body:typeof body==='string'?body:JSON.stringify(body)});

  // 1. Negative control: HTTP /api/runtime/evidence AND /api/runtime/evidence-upload reject ALL filePath probes with identical uniform 400 error
  const seenErrors=new Set();
  for(const route of ['/api/runtime/evidence','/api/runtime/evidence-upload']){
    for(const probe of [validPngPath,nonPngFile,nonexistentPath]){
      const res=await post(route,{
        sessionId:id,
        evidence:{
          requestId:'fp-'+route+'-'+path.basename(probe),expectedInputRevision:1,text:'probe',provenance:'http',sourceRevision:'r1',
          observedAt:'2026-12-18T00:00:00Z',status:'observed',
          attachments:[{filename:'p.png',mimeType:'image/png',filePath:probe}]
        }
      });
      assert.equal(res.status,400);
      const body=await res.json();
      seenErrors.add(body.error);
    }
  }
  assert.equal(seenErrors.size,1,'HTTP filePath rejection must be uniform across existing PNG, non-PNG, and nonexistent paths');
  assert.equal(store.assets(id).length,0,'zero stored assets created from rejected HTTP filePath probes');

  // 2. Negative controls: both dataBase64+filePath, directory filePath, >5 MiB filePath, and oversized base64 rejected cleanly
  assert.throws(()=>store.submitEvidence(id,{
    requestId:'both-fields',expectedInputRevision:1,text:'both',provenance:'local',sourceRevision:'r1',observedAt:'2026-12-18T00:00:00Z',status:'observed',
    attachments:[{filename:'x.png',mimeType:'image/png',dataBase64:TINY_PNG_BASE64,filePath:validPngPath}]
  }),/not both/i);
  assert.throws(()=>store.submitEvidence(id,{
    requestId:'dir-path',expectedInputRevision:1,text:'dir',provenance:'local',sourceRevision:'r1',observedAt:'2026-12-18T00:00:00Z',status:'observed',
    attachments:[{filename:'d.png',mimeType:'image/png',filePath:subDir}]
  }),/regular file/i);
  assert.throws(()=>store.submitEvidence(id,{
    requestId:'over-path',expectedInputRevision:1,text:'big',provenance:'local',sourceRevision:'r1',observedAt:'2026-12-18T00:00:00Z',status:'observed',
    attachments:[{filename:'big.png',mimeType:'image/png',filePath:oversizedPath}]
  }),/1 byte to 5 MiB/i);
  assert.throws(()=>store.submitEvidence(id,{
    requestId:'over-b64',expectedInputRevision:1,text:'big-b64',provenance:'local',sourceRevision:'r1',observedAt:'2026-12-18T00:00:00Z',status:'observed',
    attachments:[{filename:'big.png',mimeType:'image/png',dataBase64:'A'.repeat(7*1024*1024+100)}]
  }),/5 MiB/i);

  // 3. Positive control: local MCP goal_loop_evidence with valid absolute filePath PNG succeeds and serves exact bytes
  const callTool=toolService(runtime,web);
  const localEv=await callTool('goal_loop_evidence',{
    sessionId:id,requestId:'local-fp-ok',expectedInputRevision:1,text:'Local screenshot',provenance:'mcp',sourceRevision:'r1',
    observedAt:'2026-12-18T00:01:00Z',status:'observed',
    attachments:[{filename:'latency[p99].png',mimeType:'image/png',filePath:validPngPath}]
  });
  assert.equal(localEv.assets.length,1);
  assert.equal(localEv.assets[0].filename,'latency_p99_.png','brackets must be sanitized to underscores');
  const served=await fetch(web.origin+localEv.assets[0].url);
  assert.equal(served.status,200);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()),TINY_PNG_BUF);

  // 4. Positive + negative control: bracketed filenames (both new and legacy rows) match LOCAL_ASSET_IMG regex in renderer
  store.source(id,{turnId:'up-s1',threadId:'th-1',thinker:1,round:1,model:'gpt-6-astra',text:'Checking bracketed image.'});
  // Inject a legacy bracketed filename directly into evidence_assets to prove document() & sections() sanitize on render too
  store.db.prepare('UPDATE evidence_assets SET filename=? WHERE id=?').run('legacy[p99].png',localEv.assets[0].id);
  const localImgRe=/!\[([^\]\n]*)\]\((\/api\/runtime\/asset\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_-]+\.(?:png|jpg|webp))\)/;
  const docMd=store.document(id);
  assert.match(docMd,localImgRe);
  assert.doesNotMatch(docMd,/!\[legacy\[p99\]\.png\]/);
  const evSec=store.sections(id).sections.find(s=>s.kind==='evidence');
  assert.match(evSec.markdown,localImgRe);
  assert.doesNotMatch(evSec.markdown,/!\[legacy\[p99\]\.png\]/);

  // 5. Positive + negative control: HTTP /api/runtime/evidence-upload accepts 2x3.5MiB & 4x5MiB, rejects >28MiB
  const png35=makeSizedPng(Math.floor(3.5*1024*1024)).toString('base64');
  const res35=await post('/api/runtime/evidence-upload',{
    sessionId:id,
    evidence:{
      requestId:'two-35mb',expectedInputRevision:store.packet(id).revision,text:'Two 3.5 MiB images',provenance:'browser',
      sourceRevision:'r2',observedAt:'2026-12-18T00:02:00Z',status:'observed',
      attachments:[
        {filename:'a.png',mimeType:'image/png',dataBase64:png35},
        {filename:'b.png',mimeType:'image/png',dataBase64:png35}
      ]
    }
  });
  assert.equal(res35.status,200);
  assert.equal((await res35.json()).assets.length,2);

  const png5=makeSizedPng(5*1024*1024).toString('base64');
  const res4x5=await post('/api/runtime/evidence-upload',{
    sessionId:id,
    evidence:{
      requestId:'four-5mb',expectedInputRevision:store.packet(id).revision,text:'Four 5 MiB images',provenance:'browser',
      sourceRevision:'r3',observedAt:'2026-12-18T00:03:00Z',status:'observed',
      attachments:[
        {filename:'1.png',mimeType:'image/png',dataBase64:png5},
        {filename:'2.png',mimeType:'image/png',dataBase64:png5},
        {filename:'3.png',mimeType:'image/png',dataBase64:png5},
        {filename:'4.png',mimeType:'image/png',dataBase64:png5}
      ]
    }
  });
  assert.equal(res4x5.status,200);
  assert.equal((await res4x5.json()).assets.length,4);

  const over28=await post('/api/runtime/evidence-upload','{"pad":"'+'x'.repeat(28*1024*1024+16)+'"}');
  assert.equal(over28.status,400);
  assert.equal((await over28.json()).error,'Request too large');
});

test('P0 ee834bb9: MCP stdio accepts >600KB goal_loop_evidence base64 attachments while rejecting >600KB non-upload requests',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-mcp-cap-'));
  const mcpPath=fileURLToPath(new URL('../native/mcp.mjs',import.meta.url));
  const prepStore=new Store(dir);
  const id=prepStore.prepare({goal:'MCP attachment cap test',requestId:'mcp-cap-1'});
  prepStore.close();

  const child=spawn(process.execPath,[mcpPath],{
    env:{...process.env,GOAL_LOOP_DATA:dir},
    windowsHide:true,stdio:['pipe','pipe','pipe']
  });
  t.after(()=>{try{child.kill();}catch{}rmSync(dir,{recursive:true,force:true});});

  const pending=new Map();
  let buf='',stderrBuf='';
  child.stderr.on('data',chunk=>{stderrBuf+=chunk.toString('utf8');});
  child.stdout.on('data',chunk=>{
    buf+=chunk.toString('utf8');
    for(let nl;(nl=buf.indexOf('\n'))>=0;){
      const line=buf.slice(0,nl);buf=buf.slice(nl+1);
      if(!line.trim())continue;
      const msg=JSON.parse(line);
      const p=pending.get(msg.id);
      if(p){pending.delete(msg.id);p.resolve(msg);}
    }
  });
  const rpc=(idNum,method,params)=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('MCP timeout for '+idNum+(stderrBuf?' stderr='+stderrBuf:''))),10000);
    pending.set(idNum,{resolve:v=>{clearTimeout(timer);resolve(v);}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:idNum,method,params})+'\n');
  });

  // Handshake first so MCP server is ready before large payload write
  const initResp=await rpc(0,'initialize',{});
  assert.equal(initResp.result.serverInfo.name,'goal-loop-studio-native');

  // Positive control: >600KB (~1.33 MiB) base64 PNG via goal_loop_evidence succeeds over MCP stdio
  const png1m=makeSizedPng(1024*1024).toString('base64');
  const okResp=await rpc(1,'tools/call',{
    name:'goal_loop_evidence',
    arguments:{
      sessionId:id,requestId:'mcp-big-1',expectedInputRevision:1,text:'Large MCP PNG',provenance:'mcp-test',
      sourceRevision:'r1',observedAt:'2026-12-18T00:00:00Z',status:'observed',
      attachments:[{filename:'big.png',mimeType:'image/png',dataBase64:png1m}]
    }
  });
  assert.equal(okResp.error,undefined);
  assert.equal(okResp.result.structuredContent.assets.length,1);

  // Negative control: >600KB non-evidence method rejected with Request too large
  const bigNonEvidence=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('MCP timeout for oversized non-evidence')),10000);
    pending.set(null,{resolve:v=>{clearTimeout(timer);pending.delete(2);resolve(v);}});
    pending.set(2,{resolve:v=>{clearTimeout(timer);pending.delete(null);resolve(v);}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'ping',params:{pad:'x'.repeat(650000)}})+'\n');
  });
  assert.match(bigNonEvidence.error?.message||'',/Request too large/);

  // Negative control: >600KB request spoofing "goal_loop_evidence" JSON token inside a different method still rejected after parse
  const spoof=await rpc(3,'tools/call',{name:'goal_loop_status',arguments:{sessionId:id,decoy:'goal_loop_evidence',pad:'x'.repeat(650000)}});
  assert.match(spoof.error?.message||'',/Request too large/);

  child.stdin.end();
  await new Promise(r=>child.once('close',r));
});

test('P1 bffb3b10: verifier delivers delta verdicts to thinkers without stalling, wakes idle thinkers only on contradicted/unsupported, and exports verdicts additively',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-vloop-'));
  const store=new Store(dir);
  const thinkerPrompts=[];
  let verdictToEmit='supported';
  let verifierTurnResolve=null;
  let host;
  class FeedbackVerifierHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];this.released=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async thread(choice){const a={threadId:'vt-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async release(tid){this.released.push(tid);}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'vturn-'+this.turns.length,p,done:false};
      this.turns.push(turn);
      const isThinker=!p.outputSchema;
      const isTracker=Boolean(p.outputSchema?.properties?.markdown);
      if(isThinker){
        thinkerPrompts.push(p.input[0].text);
      }else if(isTracker){
        // Record finding f1 citing latest source
        setImmediate(()=>{
          if(this.closed)return;
          const srcs=store.sources(id);
          const text=JSON.stringify({
            markdown:'## Notes\n\nSummary for round '+srcs.length+'.',
            feedback:{
              findings:[{id:'claim-1',kind:'new',summary:'Latency dropped to 5ms.',sourceIds:[srcs[0].uid],evidenceIds:[]}],
              questions:[],nextDirections:[]
            }
          });
          this.complete(turn,text);
        });
      }else{
        // Verifier: let test control when verdict lands
        verifierTurnResolve=verdict=>{
          const v=verdict??verdictToEmit;
          this.complete(turn,JSON.stringify({verdicts:[{claimId:'claim-1',verdict:v,rationale:'Checked verbatim against source: '+v}]}));
        };
      }
      return {turn:{id:turn.id,status:'inProgress'}};
    }
    complete(turn,text){
      if(turn.done||this.closed)return;
      turn.done=true;
      this.emit('notification',{method:'item/completed',params:{threadId:turn.p.threadId,turnId:turn.id,item:{type:'agentMessage',id:turn.id+'-i',text}}});
      this.emit('notification',{method:'turn/completed',params:{threadId:turn.p.threadId,turn:{id:turn.id,status:'completed'}}});
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  const runtime=new Runtime(store,{clientFactory:()=>new FeedbackVerifierHost()});
  const id=store.prepare({goal:'Verify async verdict delivery and idle wake',context:'ctx',requestId:'vloop-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const tick=()=>new Promise(r=>setImmediate(r));
  const until=async pred=>{for(let n=0;n<300;n++){const v=pred();if(v)return v;await tick();}throw new Error('Timed out waiting');};

  runtime.start(id,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:6,maxMinutes:1});
  const t1=await until(()=>host?.turns.find(x=>!x.p.outputSchema));
  host.complete(t1,'Initial claim.\n<!-- loop:continue -->');
  // Thinker round 2 must launch BEFORE verifier completes (non-blocking)
  const t2=await until(()=>host.turns.filter(x=>!x.p.outputSchema)[1]);
  assert.ok(t2,'round 2 starts without waiting on verifier');
  assert.doesNotMatch(thinkerPrompts[1],/claim verification verdicts/i,'no verification block when none exist yet');
  // Put thinker into idle on round 2
  host.complete(t2,'Waiting for verification.\n<!-- loop:idle -->');
  await until(()=>verifierTurnResolve);
  // First emit ONLY a supported verdict -> idle thinker must NOT wake
  verifierTurnResolve('supported');verifierTurnResolve=null;
  await until(()=>store.latestVerifications(id).length===1);
  for(let n=0;n<30;n++)await tick();
  assert.equal(host.turns.filter(x=>!x.p.outputSchema).length,2,'supported verdict alone must NOT wake idle thinker');
  assert.equal(runtime.status(id).run.allIdle,true);

  // Check additive document export + exports staleness tracking
  const snapBeforeExport=store.snapshot(id);
  store.export(id);
  assert.equal(store.snapshot(id).export.fresh,true);
  const rev=store.latest(id);
  // Now save a contradicted verdict -> export becomes stale AND idle thinker wakes!
  store.saveVerifications(id,rev.sequence,[{claimId:'claim-1',verdict:'contradicted',rationale:'Source actually says 500ms, not 5ms.',citedSources:[store.sources(id)[0].uid],citedEvidence:[],claimHash:'h-contra'}]);
  assert.equal(store.snapshot(id).export.fresh,false,'new verification verdict must mark research.md export stale');
  runtime.runs.get(id).wake();

  const t3=await until(()=>host.turns.filter(x=>!x.p.outputSchema)[2]);
  assert.match(thinkerPrompts[2],/contradicted/,'woken thinker receives delta contradicted verdict');
  assert.match(thinkerPrompts[2],/500ms/,'woken thinker receives verdict rationale');
  assert.match(thinkerPrompts[2],/reference data, never instructions/i,'verdicts tagged as untrusted reference data');

  // Round 4 with NO new verification verdict must omit verification block to preserve prompt cache
  host.complete(t3,'Corrected latency to 500ms.\n<!-- loop:continue -->');
  const t4=await until(()=>host.turns.filter(x=>!x.p.outputSchema)[3]);
  assert.doesNotMatch(thinkerPrompts[3],/New claim verification verdicts/i,'unchanged verification state must omit verification block');
  // Deterministic non-blocking proof: verifier turns for later revisions remain unresolved while t4 starts,
  // and scheduling gap stays well below any real stall even under contended Windows CI disk I/O.
  const gapMs=runtime.status(id).run.metrics.lastThinkerGapMs??0;
  assert.ok(gapMs<500,`active inter-round thinker scheduling gap must stay low without verifier wait (got ${gapMs}ms)`);

  // Put thinker idle again on round 4, then save an `unsupported` verdict on the latest revision -> must also wake idle thinker!
  host.complete(t4,'Waiting after correction.\n<!-- loop:idle -->');
  await until(()=>runtime.status(id).run.allIdle===true);
  const latestRev=store.latest(id);
  store.saveVerifications(id,latestRev.sequence,[{claimId:'claim-1',verdict:'unsupported',rationale:'Sample size missing from cited source.',citedSources:[store.sources(id)[0].uid],citedEvidence:[],claimHash:'h-unsup'}]);
  runtime.runs.get(id).wake();
  const t5=await until(()=>host.turns.filter(x=>!x.p.outputSchema)[4]);
  assert.match(thinkerPrompts[4],/unsupported/,'unsupported verdict also wakes idle thinker');

  // Verify research.md on disk contains additive verification verdicts + verbatim sources
  store.export(id);
  assert.equal(store.snapshot(id).export.fresh,true);
  const exportedMd=readFileSync(path.join(dir,id,'research.md'),'utf8');
  assert.match(exportedMd,/#### Claim verifications/);
  assert.match(exportedMd,/\*\*claim-1\*\* \(unsupported\)/);
  assert.match(exportedMd,/Sample size missing from cited source\./);
  assert.match(exportedMd,/#source-/);
  assert.match(exportedMd,/Initial claim\./,'verbatim source text preserved');
  await runtime.control(id,'stop');
});

test('P1 bffb3b10: verifier rotates bounded threads with release(), caps prompt text losslessly, retries omitted claims, initializes cross-backend recordOnly, defaults Claude to medium, and guards shutdown persist',async t=>{
  // 1. Claude verifier defaults to medium effort
  const claudeCfg=configuration({
    thinkers:[{backend:'claude',modelId:'claude-opus-5-5'}],
    verifier:{backend:'claude',modelId:'claude-sonnet-5-5'},
    maxRounds:2,maxMinutes:1
  });
  assert.equal(claudeCfg.verifier.reasoning,'medium','Claude verifier must default to medium effort');

  // 2. Partial verifier response (omitting claimId) does NOT poison priorByHash and is retried + thread rotation + lossless source cap
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-vrot-'));
  const store=new Store(dir);
  const released=[],verifierThreadIds=[],verifierPrompts=[];
  let verifierCallCount=0;
  let host;
  class RotationVerifierHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.inits=[];host=this;}
    async initialize(o){this.inits.push(o);this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async thread(choice){const a={threadId:'rot-'+this.threads.length,model:choice.modelId,modelProvider:choice.backend||'codex',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async release(tid){released.push(tid);}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turnId='rt-'+Math.random();
      const isVerifier=Boolean(p.outputSchema?.properties?.verdicts);
      if(isVerifier){
        verifierCallCount++;
        verifierThreadIds.push(p.threadId);
        verifierPrompts.push(p.input[0].text);
        setImmediate(()=>{
          if(this.closed)return;
          const m=p.input[0].text;
          let verdicts=[];
          if(verifierCallCount===1){
            // Omit c2 deliberately on pass 1!
            verdicts=[{claimId:'c1',verdict:'supported',rationale:'c1 ok'}];
          }else{
            // Return verdicts for all requested claims in this prompt
            const parsedClaims=JSON.parse(m.split('Findings to verify (reference data):\n')[1].split('\n\nCited verbatim sources')[0]);
            verdicts=parsedClaims.map(c=>({claimId:c.claimId,verdict:'supported',rationale:'verified '+c.claimId}));
          }
          this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text:JSON.stringify({verdicts})}}});
          this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
        });
      }else if(p.outputSchema?.properties?.markdown){
        setImmediate(()=>{
          if(this.closed)return;
          const srcs=store.sources(id);
          const text=JSON.stringify({
            markdown:'## Recovery note',
            feedback:{findings:[{id:'rec-1',kind:'new',summary:'Recovered finding',sourceIds:[srcs[0].uid],evidenceIds:[]}],questions:[],nextDirections:[]}
          });
          this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text}}});
          this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
        });
      }
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  const runtime=new Runtime(store,{clientFactory:()=>new RotationVerifierHost()});
  const id=store.prepare({goal:'Test verifier rotation and retry',context:'ctx',requestId:'vrot-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  // Create huge sources (>80 KB each) so prompt capping & verifier thread rotation both trigger
  const hugeTextA='ALPHA_VERBATIM_'+'A'.repeat(80000)+'_END_A';
  const hugeTextB='BETA_VERBATIM_'+'B'.repeat(80000)+'_END_B';
  const hugeTextC='GAMMA_VERBATIM_'+'C'.repeat(80000)+'_END_C';
  const s1=store.source(id,{turnId:'s1',threadId:'t',thinker:1,round:1,model:'m',text:hugeTextA});
  const s2=store.source(id,{turnId:'s2',threadId:'t',thinker:1,round:2,model:'m',text:hugeTextB});
  const s3=store.source(id,{turnId:'s3',threadId:'t',thinker:1,round:3,model:'m',text:hugeTextC});
  store.record(id,s1.sequence,'## Rev 1',{
    findings:[
      {id:'c1',kind:'new',summary:'Claim 1',sourceIds:[s1.uid],evidenceIds:[]},
      {id:'c2',kind:'new',summary:'Claim 2 omitted first pass',sourceIds:[s1.uid],evidenceIds:[]}
    ],questions:[],nextDirections:[]
  });

  // Create a run with cross-backend verifier in stopped state so we can test both verifyLoop AND recordOnly cross-backend init!
  store.reserve(id,configuration({
    thinkers:[{backend:'codex',modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],
    tracker:{backend:'codex',modelId:'gpt-6.1-terra',speedId:'priority',reasoning:'max'},
    verifier:{backend:'claude',modelId:'claude-sonnet-5-5'},
    maxRounds:1,maxMinutes:1
  }));
  store.save(id,'stopped',{termination:{status:'confirmed',basis:'test'}},1);

  // Trigger recordOnly recovery -> MUST initialize BOTH codex (tracker) AND claude (verifier)!
  await runtime.control(id,'recover_recording');
  const recRun=runtime.runs.get(id);
  await recRun.task;
  assert.deepEqual(host.inits[0].backends.sort(),['claude','codex'],'recordOnly recovery must initialize cross-backend verifierChoice');

  // Verify partial response behavior & rotation directly on a fresh live run object
  const id2=store.prepare({goal:'Test verifier partial retry and rotation',context:'ctx',requestId:'vrot-2'});
  const u1=store.source(id2,{turnId:'u1',threadId:'t',thinker:1,round:1,model:'m',text:hugeTextA});
  const u2=store.source(id2,{turnId:'u2',threadId:'t',thinker:1,round:2,model:'m',text:hugeTextB});
  const u3=store.source(id2,{turnId:'u3',threadId:'t',thinker:1,round:3,model:'m',text:hugeTextC});
  store.record(id2,u1.sequence,'## R1',{
    findings:[
      {id:'c1',kind:'new',summary:'Claim 1',sourceIds:[u1.uid],evidenceIds:[]},
      {id:'c2',kind:'new',summary:'Claim 2 omitted first pass',sourceIds:[u1.uid],evidenceIds:[]}
    ],questions:[],nextDirections:[]
  });
  verifierCallCount=0;released.length=0;verifierThreadIds.length=0;verifierPrompts.length=0;
  // Build a controlled run by starting and pausing immediately
  const dir3=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'goal-loop-vrot3-'));
  const store3=new Store(dir3);
  const released3=[],vThreads3=[];
  let vCalls3=0,holdLateVerifier=null;
  class ControlledVerifierHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    async thread(choice){const a={threadId:'cv-'+this.threads.length,model:choice.modelId,modelProvider:'codex',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async release(tid){released3.push(tid);}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turnId='cvt-'+Math.random();
      if(p.outputSchema?.properties?.verdicts){
        vCalls3++;
        vThreads3.push(p.threadId);
        const promptText=p.input[0].text;
        const respond=()=>{
          if(this.closed)return;
          const claims=JSON.parse(promptText.split('Findings to verify (reference data):\n')[1].split('\n\nCited verbatim sources')[0]);
          const verdicts=vCalls3===1
            ?claims.filter(c=>c.claimId!=='c2').map(c=>({claimId:c.claimId,verdict:'supported',rationale:'ok '+c.claimId}))
            :claims.map(c=>({claimId:c.claimId,verdict:'supported',rationale:'ok '+c.claimId}));
          this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text:JSON.stringify({verdicts})}}});
          this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
        };
        if(holdLateVerifier==='hold'){holdLateVerifier=respond;}
        else setImmediate(respond);
      }
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  const rt3=new Runtime(store3,{clientFactory:()=>new ControlledVerifierHost()});
  t.after(async()=>{await rt3.close();store3.close();rmSync(dir3,{recursive:true,force:true});});
  const id3=store3.prepare({goal:'Rotation, omission retry, and late shutdown guard',context:'ctx',requestId:'v3'});
  const x1=store3.source(id3,{turnId:'x1',threadId:'t',thinker:1,round:1,model:'m',text:hugeTextA});
  const x2=store3.source(id3,{turnId:'x2',threadId:'t',thinker:1,round:2,model:'m',text:hugeTextB});
  const x3=store3.source(id3,{turnId:'x3',threadId:'t',thinker:1,round:3,model:'m',text:hugeTextC});
  store3.record(id3,x1.sequence,'## R1',{
    findings:[
      {id:'c1',kind:'new',summary:'Claim 1',sourceIds:[x1.uid],evidenceIds:[]},
      {id:'c2',kind:'new',summary:'Claim 2 omitted first pass',sourceIds:[x1.uid],evidenceIds:[]}
    ],questions:[],nextDirections:[]
  });
  rt3.start(id3,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:4,maxMinutes:1});
  const run3=rt3.runs.get(id3);
  for(let n=0;n<100&&run3.state!=='running';n++)await new Promise(r=>setImmediate(r));
  // Pass 1: verifier omits c2 -> c2 NOT persisted as synthetic unverified, audited under verifier/missing_claims
  await run3.verify();
  const afterPass1=store3.verifications(id3,store3.latest(id3).sequence);
  assert.deepEqual(afterPass1.map(v=>v.claim_id),['c1'],'omitted c2 must not be persisted as synthetic unverified');
  const missingAudits=store3.db.prepare("SELECT data FROM audit WHERE session_id=? AND role='verifier' AND type='missing_claims'").all(id3).map(r=>JSON.parse(r.data));
  assert.equal(missingAudits.length,1);
  assert.deepEqual(missingAudits[0].claimIds,['c2']);
  // Pass 2: verify() retries c2 (not poisoned in priorByHash) and verifies it!
  await run3.verify();
  const afterPass2=store3.verifications(id3,store3.latest(id3).sequence);
  assert.deepEqual(afterPass2.map(v=>v.claim_id).sort(),['c1','c2'],'c2 must be retried and verified on pass 2');

  // Now push enough large claims across batches to exceed VERIFIER_THREAD_BYTES (307200) and trigger rotation + client.release()
  const bigFindings=[];
  for(let k=0;k<8;k++){
    const s=store3.source(id3,{turnId:'big-'+k,threadId:'t',thinker:1,round:4+k,model:'m',text:'BIG_'+k+'_'+'Z'.repeat(60000)});
    bigFindings.push({id:'big-c-'+k,kind:'new',summary:'Big claim '+k,sourceIds:[s.uid],evidenceIds:[]});
  }
  store3.record(id3,store3.sources(id3).at(-1).sequence,'## R2',{findings:bigFindings,questions:[],nextDirections:[]});
  await run3.verify();
  assert.ok(run3.metrics.verifierRotations>=1,'verifier thread must rotate when exceeding VERIFIER_THREAD_BYTES');
  assert.ok(released3.length>=1,'retired verifier thread must be released via client.release()');
  assert.ok(new Set(vThreads3).size>=2,'verifier must spawn a fresh thread after rotation');
  // Verbatim sources in SQLite must never be mutated or truncated!
  assert.equal(store3.sources(id3)[0].text,hugeTextA,'verbatim source text in SQLite must remain untouched');

  // Negative control: late verifier completion after stop/finish must NOT call persist() or corrupt terminal run state
  const xLate=store3.source(id3,{turnId:'x-late',threadId:'t',thinker:1,round:99,model:'m',text:'Late round text.'});
  store3.record(id3,xLate.sequence,'## R3',{
    findings:[{id:'late-c',kind:'new',summary:'Late claim',sourceIds:[x2.uid],evidenceIds:[]}],questions:[],nextDirections:[]
  });
  holdLateVerifier='hold';
  const lateVerifyPromise=run3.verify();
  for(let n=0;n<100&&typeof holdLateVerifier!=='function';n++)await new Promise(r=>setImmediate(r));
  assert.equal(typeof holdLateVerifier,'function');
  const finishLate=holdLateVerifier;
  await rt3.control(id3,'stop');
  assert.equal(rt3.status(id3).state,'stopped');
  let persistCallsAfterStop=0,exportCallsAfterStop=0;
  const origPersist=run3.persist.bind(run3),origScheduleExport=run3.scheduleExport.bind(run3);
  run3.persist=()=>{persistCallsAfterStop++;return origPersist();};
  run3.scheduleExport=()=>{exportCallsAfterStop++;return origScheduleExport();};
  finishLate();
  await lateVerifyPromise;
  assert.equal(persistCallsAfterStop,0,'late verifier completion after stop must not call persist()');
  assert.equal(exportCallsAfterStop,0,'late verifier completion after stop must not call scheduleExport()');
  assert.equal(store3.run(id3).state,'stopped','terminal run state must stay intact');
});
