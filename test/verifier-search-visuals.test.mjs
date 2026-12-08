import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {Store} from '../native/store.mjs';
import {Runtime} from '../native/runtime.mjs';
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
  let storeClosed=false;
  t.after(async()=>{await web.close();await runtime.close();if(!storeClosed)store.close();rmSync(dir,{recursive:true,force:true});});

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
  const store2=new Store(dir);
  t.after(()=>store2.close());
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
  assert.match(bundle,/FORBID_TAGS:\s*\["img","style","iframe","form","input","button"\]/);
  assert.match(bundle,/FORBID_ATTR:\s*\["style"\]/);
});
