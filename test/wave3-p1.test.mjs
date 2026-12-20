import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../native/store.mjs';
import {Runtime} from '../native/runtime.mjs';
import {HostRouter} from '../native/router.mjs';
import {CodexClient} from '../native/client.mjs';
import {ClaudeHost} from '../native/claude.mjs';
import {AcpHost} from '../native/acp.mjs';
import {processIdentityAsync} from '../native/identity.mjs';

const fakeClaude=fileURLToPath(new URL('./fake-claude.mjs',import.meta.url));
const fakeAcp=fileURLToPath(new URL('./fake-acp.mjs',import.meta.url));
const opus={backend:'claude',modelId:'claude-opus-5-5',speedId:'standard',reasoning:'max'};
const sonnet={backend:'claude',modelId:'claude-sonnet-5-5',speedId:'standard',reasoning:'medium'};
const terra={backend:'codex',modelId:'gpt-6.1-terra',speedId:'priority',reasoning:'max'};
const TINY_PNG_BASE64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const tick=()=>new Promise(r=>setImmediate(r));
async function until(pred,limit=400){
  for(let n=0;n<limit;n++){const v=pred();if(v)return v;await tick();}
  throw new Error('Timed out waiting for condition');
}
async function untilReal(pred,timeoutMs=10000){
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline){const v=pred();if(v)return v;await new Promise(r=>setTimeout(r,5));}
  throw new Error('Timed out waiting for real-process condition');
}
function alive(pid){
  try{process.kill(pid,0);return true;}catch(e){return e?.code==='EPERM';}
}

// -----------------------------------------------------------------------------
// 60579440-004d-46b7-b0c4-d1505531ca3a: Post-turn token usage, cache telemetry, maxTokens
// -----------------------------------------------------------------------------
test('60579440: post-turn tokenUsage enforces maxTokens cap, accumulates cache telemetry, handles active-next-turn delivery, and avoids double counting',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-tokens-'));
  const store=new Store(dir);
  let host;
  class PostTurnUsageHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async thread(choice){const a={threadId:'tok-'+this.threads.length,model:choice.modelId,modelProvider:choice.backend||'codex',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'turn-'+this.turns.length,p,done:false};
      this.turns.push(turn);
      return {turn:{id:turn.id,status:'inProgress'}};
    }
    complete(turn,text){
      turn.done=true;
      this.emit('notification',{method:'item/completed',params:{threadId:turn.p.threadId,turnId:turn.id,item:{type:'agentMessage',id:turn.id+'-i',text}}});
      this.emit('notification',{method:'turn/completed',params:{threadId:turn.p.threadId,turn:{id:turn.id,status:'completed'}}});
    }
    emitUsage(turn,usage){
      this.emit('notification',{method:'thread/tokenUsage/updated',params:{threadId:turn.p.threadId,turnId:turn.id,tokenUsage:{last:usage}}});
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  const runtime=new Runtime(store,{clientFactory:()=>new PostTurnUsageHost()});
  const id=store.prepare({goal:'Verify post-turn token cap and cache telemetry',context:'ctx',requestId:'w3-tok-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[{backend:'devin',modelId:'swe-2'}],continuous:true,maxTokens:10000});
  const t1=await until(()=>host?.turns.find(x=>!x.p.outputSchema));
  // Complete turn 1 WITHOUT usage -> thinker immediately launches turn 2 (a.pending is now turn 2!)
  host.complete(t1,'Round 1 findings.\n<!-- loop:continue -->');
  const t2=await until(()=>host.turns.filter(x=>!x.p.outputSchema)[1]);
  assert.ok(t2,'turn 2 started while turn 1 usage is still in flight');

  // Late post-turn usage for turn 1 arrives AFTER turn 2 has already started!
  host.emitUsage(t1,{inputTokens:6000,cachedInputTokens:4800,cacheWriteInputTokens:300,outputTokens:500,reasoningOutputTokens:100});
  await tick();
  const mid=runtime.status(id).run.metrics.tokens;
  assert.equal(mid.inputTokens,6000,'late post-turn inputTokens must be accumulated even while next turn is active');
  assert.equal(mid.cachedInputTokens,4800,'late post-turn cachedInputTokens must be accumulated');
  assert.equal(mid.cacheWriteInputTokens,300,'late post-turn cacheWriteInputTokens must be accumulated');
  assert.equal(mid.outputTokens,500);
  assert.equal(mid.thinkerOutputTokens,500);
  assert.equal(mid.cacheHitPercent,80,'cacheHitPercent must reflect late cachedInputTokens');
  assert.equal(runtime.status(id).state,'running','below 10000 cap, run continues');

  // Negative control: duplicate post-turn usage for the same turnId must NOT double-count
  host.emitUsage(t1,{inputTokens:6000,cachedInputTokens:4800,cacheWriteInputTokens:300,outputTokens:500,reasoningOutputTokens:100});
  await tick();
  assert.equal(runtime.status(id).run.metrics.tokens.inputTokens,6000,'duplicate turnId usage must not double-count');

  // Complete turn 2 without usage, then pause so a.pending is null before post-turn usage arrives
  await runtime.control(id,'pause');
  host.complete(t2,'Round 2 findings.\n<!-- loop:continue -->');
  await until(()=>runtime.status(id).state==='paused');

  // Post-turn usage for turn 2 arrives while actor is idle (a.pending === null) and crosses maxTokens (6500 + 4000 = 10500 >= 10000)
  host.emitUsage(t2,{inputTokens:3500,cachedInputTokens:2800,cacheWriteInputTokens:100,outputTokens:500,reasoningOutputTokens:50});
  await until(()=>['stopped','stopping'].includes(runtime.status(id).state));
  await runtime.runs.get(id).task;
  const finalStatus=runtime.status(id);
  assert.equal(finalStatus.state,'stopped');
  assert.equal(finalStatus.run.reason,'token_budget');
  assert.equal(finalStatus.run.metrics.tokens.inputTokens,9500);
  assert.equal(finalStatus.run.metrics.tokens.cachedInputTokens,7600);
  assert.equal(finalStatus.run.metrics.tokens.cacheWriteInputTokens,400);
  assert.equal(finalStatus.run.metrics.tokens.outputTokens,1000);
  assert.equal(finalStatus.run.metrics.tokens.cacheHitPercent,80);
  const guards=store.db.prepare("SELECT data FROM audit WHERE session_id=? AND type='usage_guard'").all(id).map(r=>JSON.parse(r.data));
  assert.equal(guards.length,1);
  assert.equal(guards[0].maxTokens,10000);
  assert.equal(guards[0].usedTokens,10500);
});

// -----------------------------------------------------------------------------
// 60579440-004d-46b7-b0c4-d1505531ca3a: Mixed-backend Codex disconnect rebinds in HostRouter
// -----------------------------------------------------------------------------
test('60579440: mixed-backend Codex disconnect clears and rebinds HostRouter for live recording recovery and verifier retries',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-codex-rebind-'));
  const store=new Store(dir);
  let codexInstances=0,routerRef=null,verifiedClaims=[];
  class FlakyCodexHost extends EventEmitter{
    constructor(){
      super();
      this.instance=++codexInstances;
      this.closed=false;
      this.threads=[];
      this.turns=0;
    }
    async initialize(){this.account={type:'chatgpt',instance:this.instance};return this;}
    validate(){}
    catalog(){return {source:'fake codex #'+this.instance,capabilities:{},models:[{id:'gpt-6.1-terra',speeds:[{id:'priority'}],efforts:['max']}]};}
    async thread(choice){
      if(this.closed)throw new Error('Codex host is disconnected');
      const a={threadId:`codex-${this.instance}-t-${this.threads.length}`,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};
      this.threads.push(a);
      return a;
    }
    async request(method,p){
      if(this.closed)throw new Error('Codex host is disconnected');
      if(method==='account/rateLimits/read')return {rateLimits:{limitId:'codex',primary:{usedPercent:15}},ordinaryUsageAllowed:true};
      if(method==='turn/interrupt')return {};
      const turnId=`codex-${this.instance}-turn-${++this.turns}`;
      if(this.instance===1){
        // Instance #1 disconnects mid-turn!
        setImmediate(()=>{
          this.closed=true;
          this.emit('disconnect',new Error('Codex app-server crashed mid-turn'));
        });
        return {turn:{id:turnId,status:'inProgress'}};
      }
      // Instance #2 succeeds for both tracker and verifier turns!
      setImmediate(()=>{
        if(this.closed)return;
        let text;
        if(p.outputSchema?.properties?.verdicts){
          const prompt=p.input[0].text;
          const claims=JSON.parse(prompt.split('Findings to verify (reference data):\n')[1].split('\n\nCited verbatim sources')[0]);
          verifiedClaims.push(...claims.map(c=>c.claimId));
          text=JSON.stringify({verdicts:claims.map(c=>({claimId:c.claimId,verdict:'supported',rationale:'Rebound Codex verified '+c.claimId}))});
        }else{
          const srcs=store.sources(id);
          text=JSON.stringify({
            markdown:'## Rebound Note\n\nRecorded after Codex rebind.',
            feedback:{findings:[{id:'f-rebind',kind:'new',summary:'Claude finding confirmed after rebind.',sourceIds:srcs.length?[srcs[0].uid]:[],evidenceIds:[]}],questions:[],nextDirections:[]}
          });
        }
        this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text}}});
        this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
      });
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async release(){}
    async close(){this.closed=true;return {confirmed:true};}
  }

  const runtime=new Runtime(store,{
    clientFactory:o=>{
      routerRef=new HostRouter({
        ...o,
        codexFactory:()=>new FlakyCodexHost(),
        claudeFactory:o2=>new ClaudeHost({...o2,exe:process.execPath,exeArgs:[fakeClaude]})
      });
      return routerRef;
    }
  });
  const id=store.prepare({goal:'Recover Codex tracker and verifier live without stopping Claude thinker',context:'ctx',requestId:'w3-rebind-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  // recorderRetries: 0 so disconnect visibly enters blocked (uncertain: false) and tests LIVE recover_recording!
  runtime.start(id,{thinkers:[opus],tracker:terra,verifier:terra,continuous:true,recorderRetries:0});

  // Wait until Codex #1 disconnects and blocks recorder while Claude thinker keeps running
  await untilReal(()=>runtime.status(id).run?.recorder?.status==='blocked');
  const blockedStatus=runtime.status(id);
  assert.equal(blockedStatus.state,'running','Claude thinker must remain running after Codex tracker disconnect');
  assert.equal(blockedStatus.run.recorder.uncertain,false,'disconnected Codex process must not leave recorder uncertain');
  assert.equal(routerRef.codex,null,'HostRouter must clear the disconnected Codex client');
  assert.equal(codexInstances,1);

  // Pause Claude thinker and invoke LIVE recover_recording -> HostRouter must rebind Codex #2!
  await runtime.control(id,'pause');
  await untilReal(()=>runtime.status(id).state==='paused');
  await runtime.control(id,'recover_recording');
  await untilReal(()=>runtime.status(id).run?.recorder?.status==='current'&&runtime.status(id).run?.recorder?.pendingSources===0&&store.latestVerifications(id).length>=1);

  assert.equal(codexInstances,2,'HostRouter must spawn and bind a fresh Codex client on recovery');
  assert.ok(routerRef.codex&&!routerRef.codex.closed,'HostRouter must point to live rebound Codex client');
  assert.equal(runtime.status(id).run.recorder.status,'current');
  assert.equal(runtime.status(id).run.recorder.pendingSources,0);
  assert.ok(verifiedClaims.includes('f-rebind'),'Codex verifier must succeed on rebound client');
  assert.equal(store.latestVerifications(id)[0].verdict,'supported');
  await runtime.control(id,'stop');
});

test('60579440: mixed-backend Codex verifier disconnect rebinds HostRouter and completes verification without failing Claude thinker or tracker',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-codex-vrebind-'));
  const store=new Store(dir);
  let codexInstances=0,verifierSuccesses=0;
  class FindingTrackerHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=0;}
    async initialize(){this.account={type:'acp:devin'};return this;}
    validate(){}
    catalog(){return {source:'fake tracker',capabilities:{},models:[{id:'swe-2',speeds:[{id:'standard'}],efforts:['default']}]};}
    async thread(choice){const a={threadId:'trk-'+this.threads.length,model:choice.modelId,modelProvider:'devin',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turnId='trkt-'+(++this.turns);
      setImmediate(()=>{
        if(this.closed)return;
        const srcs=store.sources(id);
        const text=JSON.stringify({
          markdown:'## Tracker Note\n\nRecorded finding.',
          feedback:{findings:[{id:'cv-claim-1',kind:'new',summary:'Claude finding verified via Codex.',sourceIds:srcs.length?[srcs[0].uid]:[],evidenceIds:[]}],questions:[],nextDirections:[]}
        });
        this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text}}});
        this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
      });
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async release(){}
    async close(){this.closed=true;return {confirmed:true};}
  }
  class FlakyCodexVerifierHost extends EventEmitter{
    constructor(){super();this.instance=++codexInstances;this.closed=false;this.threads=[];}
    async initialize(){this.account={type:'chatgpt',instance:this.instance};return this;}
    validate(){}
    catalog(){return {source:'fake codex #'+this.instance,capabilities:{},models:[{id:'gpt-6.1-terra',speeds:[{id:'priority'}],efforts:['max']}]};}
    async thread(choice){
      if(this.closed)throw new Error('Codex host is disconnected');
      const a={threadId:`cv-${this.instance}-${this.threads.length}`,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};
      this.threads.push(a);return a;
    }
    async request(method,p){
      if(this.closed)throw new Error('Codex host is disconnected');
      if(method==='account/rateLimits/read')return {rateLimits:{limitId:'codex',primary:{usedPercent:10}},ordinaryUsageAllowed:true};
      if(method==='turn/interrupt')return {};
      const turnId=`cvt-${this.instance}-${Math.random()}`;
      if(this.instance===1){
        setImmediate(()=>{this.closed=true;this.emit('disconnect',new Error('Codex verifier disconnected'));});
        return {turn:{id:turnId,status:'inProgress'}};
      }
      setImmediate(()=>{
        if(this.closed)return;
        const claims=JSON.parse(p.input[0].text.split('Findings to verify (reference data):\n')[1].split('\n\nCited verbatim sources')[0]);
        verifierSuccesses++;
        const text=JSON.stringify({verdicts:claims.map(c=>({claimId:c.claimId,verdict:'supported',rationale:'Rebound Codex verified '+c.claimId}))});
        this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text}}});
        this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
      });
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async release(){}
    async close(){this.closed=true;return {confirmed:true};}
  }
  const runtime=new Runtime(store,{
    clientFactory:o=>new HostRouter({
      ...o,
      codexFactory:()=>new FlakyCodexVerifierHost(),
      claudeFactory:o2=>new ClaudeHost({...o2,exe:process.execPath,exeArgs:[fakeClaude]}),
      factories:{devin:()=>new FindingTrackerHost()}
    })
  });
  const id=store.prepare({goal:'Rebind Codex verifier after disconnect',context:'ctx',requestId:'w3-vrebind-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[opus],tracker:{backend:'devin',modelId:'swe-2',speedId:'standard',reasoning:'default'},verifier:terra,maxRounds:1,maxMinutes:1});
  await runtime.runs.get(id).task;
  const st=runtime.status(id);
  assert.equal(st.state,'limited','Codex verifier disconnect must not fail Claude thinker/tracker run');
  assert.equal(codexInstances,2,'HostRouter must rebind Codex client for verifier retry');
  assert.ok(verifierSuccesses>=1,'rebound Codex verifier must verify the claim');
  const ver=store.verifications(id).find(v=>v.claim_id==='cv-claim-1');
  assert.equal(ver?.verdict,'supported');
});

// -----------------------------------------------------------------------------
// 60579440-004d-46b7-b0c4-d1505531ca3a: Concurrent ClaudeHost.close() during thread() prevents orphan subprocess
// -----------------------------------------------------------------------------
test('60579440: concurrent ClaudeHost.close() during thread admission rejects cleanly and leaves zero orphaned subprocesses',async t=>{
  let releaseIdentity,spawnedPid=null,identityCalled=null;
  const identityReady=new Promise(r=>{identityCalled=r;});
  const host=new ClaudeHost({
    exe:process.execPath,
    exeArgs:[fakeClaude],
    identity:async pid=>{
      spawnedPid=pid;
      identityCalled();
      await new Promise(r=>{releaseIdentity=r;});
      return processIdentityAsync(pid);
    }
  });
  await host.initialize();
  t.after(async()=>{if(releaseIdentity)releaseIdentity();await host.close();});

  const admitPromise=host.thread(opus,'You are a research thinker.');
  await identityReady;
  assert.ok(Number.isInteger(spawnedPid)&&spawnedPid>0,'subprocess spawned during admission');
  assert.equal(alive(spawnedPid),true,'subprocess is alive before close');

  // Close the host concurrently while thread() is awaiting processIdentityAsync
  const closeResult=await host.close();
  assert.equal(closeResult.confirmed,true);
  releaseIdentity();

  await assert.rejects(admitPromise,err=>{
    assert.match(err.message,/Claude host is closed/);
    assert.equal(err.code,'HOST_CLOSED');
    return true;
  });
  assert.equal(host.threads.size,0,'closed host must not retain thread handle');
  assert.equal(alive(spawnedPid),false,'concurrently admitted Claude subprocess must be terminated, never orphaned');
});

// -----------------------------------------------------------------------------
// 422a8f5e-9b63-4063-87e3-579c6e74a711: Verifier watermark race across revisions & completion checks
// -----------------------------------------------------------------------------
test('422a8f5e: inputSnapshot preserves contradicted verdicts across newer unverified revisions and blocks completion until thinker sees them',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-watermark-'));
  const store=new Store(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});

  // 1. Direct Store unit proof: Revision 1 has a contradicted verdict (seq 1); Revision 2 lands unverified.
  const sid=store.prepare({goal:'Watermark race unit check',context:'ctx',requestId:'w3-wm-unit'});
  const s1=store.source(sid,{turnId:'t1',threadId:'th',thinker:1,round:1,model:'m',text:'Source 1 says latency is 500ms.'});
  const s2=store.source(sid,{turnId:'t2',threadId:'th',thinker:1,round:2,model:'m',text:'Source 2 discusses retries.'});
  store.record(sid,s1.sequence,'## Rev 1',{findings:[{id:'c-false',kind:'new',summary:'Latency is 5ms.',sourceIds:[s1.uid],evidenceIds:[]}],questions:[],nextDirections:[]});
  const rev1=store.latest(sid);
  store.saveVerifications(sid,rev1.sequence,[{claimId:'c-false',verdict:'contradicted',rationale:'Source 1 says 500ms, not 5ms.',citedSources:[s1.uid],citedEvidence:[]}]);
  // Revision 2 lands BEFORE Revision 2 is verified -> latestVerifications(sid) is []!
  store.record(sid,s2.sequence,'## Rev 2',{findings:[{id:'c-other',kind:'new',summary:'Retries enabled.',sourceIds:[s2.uid],evidenceIds:[]}],questions:[],nextDirections:[]});
  assert.equal(store.latestVerifications(sid).length,0,'Rev 2 has no verifications yet');

  const snap=store.inputSnapshot(sid);
  assert.equal(snap.verifications.length,1,'inputSnapshot must NOT return an empty verdict list alongside an advanced watermark');
  assert.equal(snap.verifications[0].claim_id,'c-false');
  assert.equal(snap.verifications[0].verdict,'contradicted');
  assert.equal(snap.verificationSequence,snap.verifications[0].sequence,'verificationSequence must match returned verdicts');

  // 2. Full runtime proof (bounded mode):
  // - Rev 1 contradicted verdict arrives after Rev 2 lands while Thinker is on round 2 claiming complete ->
  //   completion MUST be blocked, thinker gets round 3 with the contradicted verdict, and only finishes after addressing it!
  const dir2=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-complete-'));
  const store2=new Store(dir2);
  let host;
  const thinkerPrompts=[];
  class CompletionRaceHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async thread(choice){const a={threadId:'cr-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'crt-'+this.turns.length,p,done:false,isThinker:!p.outputSchema,isTracker:Boolean(p.outputSchema?.properties?.markdown)};
      this.turns.push(turn);
      if(turn.isThinker)thinkerPrompts.push(p.input[0].text);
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
  const runtime=new Runtime(store2,{clientFactory:()=>new CompletionRaceHost()});
  const id2=store2.prepare({goal:'Do not complete with unchallenged contradicted claim',context:'ctx',requestId:'w3-comp-1'});
  t.after(async()=>{await runtime.close();store2.close();rmSync(dir2,{recursive:true,force:true});});

  runtime.start(id2,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:6,maxMinutes:1});
  const r1=await until(()=>host?.turns.find(x=>x.isThinker));
  // Round 1 claims complete (earns review round -> claims = 1)
  host.complete(r1,'Claiming latency is 5ms.\n<!-- loop:complete -->');
  const r2=await until(()=>host.turns.filter(x=>x.isThinker)[1]);
  assert.match(thinkerPrompts[1],/marked the objective complete/);

  // While Round 2 is in flight: Tracker saves Rev 1 AND Rev 2, and Rev 1 gets a contradicted verdict!
  const tk1=await until(()=>host.turns.find(x=>x.isTracker));
  const src1=store2.sources(id2)[0];
  host.complete(tk1,JSON.stringify({
    markdown:'## Rev 1',
    feedback:{findings:[{id:'claim-5ms',kind:'new',summary:'Latency is 5ms.',sourceIds:[src1.uid],evidenceIds:[]}],questions:[],nextDirections:[]}
  }));
  await until(()=>store2.latest(id2));
  const rev1Row=store2.latest(id2);
  // Save contradicted verdict on Rev 1, AND immediately add a newer unverified Rev 2 on a second source!
  store2.saveVerifications(id2,rev1Row.sequence,[{claimId:'claim-5ms',verdict:'contradicted',rationale:'Actual latency is 500ms, contradicting 5ms.',citedSources:[src1.uid],citedEvidence:[]}]);
  // Now Round 2 claims complete a SECOND time without having seen the contradicted verdict!
  host.complete(r2,'Double-checked, still 5ms.\n<!-- loop:complete -->');

  // Thinker MUST NOT finish on round 2 — Round 3 MUST launch and receive the contradicted verdict!
  const r3=await until(()=>host.turns.filter(x=>x.isThinker)[2]);
  assert.match(thinkerPrompts[2],/claim-5ms/,'round 3 must receive the contradicted verdict');
  assert.match(thinkerPrompts[2],/contradicted/,'round 3 must see contradicted status');
  assert.doesNotMatch(thinkerPrompts[2],/marked the objective complete/,'contradicted verdict must reset prior completion claim');

  // Now thinker sees the contradiction, corrects it in round 3, confirms in round 4, and completes!
  host.complete(r3,'Corrected latency to 500ms after contradiction.\n<!-- loop:complete -->');
  const r4=await until(()=>host.turns.filter(x=>x.isThinker)[3]);
  assert.match(thinkerPrompts[3],/marked the objective complete/,'review round resumes after seeing contradiction');
  // Negative control: a newly arrived SUPPORTED verdict during round 4 must NOT block completion!
  store2.saveVerifications(id2,rev1Row.sequence,[{claimId:'claim-5ms',verdict:'supported',rationale:'Updated claim matches 500ms.',citedSources:[src1.uid],citedEvidence:[]}]);
  host.complete(r4,'Verified 500ms answer.\n<!-- loop:complete -->');
  // Complete any open tracker/verifier turns so the run drains cleanly
  for(let i=0;i<200;i++){
    if(runtime.status(id2).state==='completed')break;
    for(const open of host.turns.filter(x=>!x.done&&!x.isThinker)){
      if(open.isTracker)host.complete(open,JSON.stringify({markdown:'## Final',feedback:{findings:[],questions:[],nextDirections:[]}}));
      else host.complete(open,JSON.stringify({verdicts:[]}));
    }
    await tick();
  }
  assert.equal(runtime.status(id2).state,'completed');
  assert.equal(host.turns.filter(x=>x.isThinker).length,4,'completed cleanly on round 4 after addressing contradiction');
});

test('422a8f5e: continuous mode refuses objective_answered pause on unseen contradiction and wakes idle thinker across unverified newer revision',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-cont-contra-'));
  const store=new Store(dir);
  let host;
  const prompts=[];
  class ContHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    async thread(choice){const a={threadId:'cc-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'cct-'+this.turns.length,p,done:false,isThinker:!p.outputSchema};
      this.turns.push(turn);
      if(turn.isThinker)prompts.push(p.input[0].text);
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
  const runtime=new Runtime(store,{clientFactory:()=>new ContHost()});
  const id=store.prepare({goal:'Continuous completion and cross-revision idle wake',context:'ctx',requestId:'w3-cont-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],continuous:true});
  const t1=await until(()=>host?.turns.find(x=>x.isThinker));
  host.complete(t1,'First answer.\n<!-- loop:complete -->');
  const t2=await until(()=>host.turns.filter(x=>x.isThinker)[1]);
  const s1=store.sources(id)[0];
  store.record(id,s1.sequence,'## R1',{findings:[{id:'fc-1',kind:'new',summary:'False claim',sourceIds:[s1.uid],evidenceIds:[]}],questions:[],nextDirections:[]});
  const r1=store.latest(id);
  store.saveVerifications(id,r1.sequence,[{claimId:'fc-1',verdict:'contradicted',rationale:'Direct contradiction.',citedSources:[s1.uid],citedEvidence:[]}]);
  // Second consecutive complete claim while contradiction is unseen -> MUST NOT pause as objective_answered!
  host.complete(t2,'Still claiming complete.\n<!-- loop:complete -->');
  const t3=await until(()=>host.turns.filter(x=>x.isThinker)[2]);
  assert.equal(runtime.status(id).state,'running','continuous run must not pause as objective_answered with unseen contradiction');
  assert.match(prompts[2],/fc-1/);
  assert.match(prompts[2],/contradicted/);

  // Now put thinker idle on round 3, save a Rev 2 contradiction + an UNVERIFIED Rev 3 -> idle thinker MUST still wake!
  host.complete(t3,'Waiting.\n<!-- loop:idle -->');
  await until(()=>runtime.status(id).run.allIdle===true);
  const srcs=store.sources(id);
  store.record(id,srcs[1].sequence,'## R2',{findings:[{id:'fc-2',kind:'new',summary:'Second false claim',sourceIds:[srcs[1].uid],evidenceIds:[]}],questions:[],nextDirections:[]});
  const r2=store.latest(id);
  store.record(id,srcs[2].sequence,'## R3',{findings:[{id:'fc-3',kind:'new',summary:'Third claim unverified',sourceIds:[srcs[2].uid],evidenceIds:[]}],questions:[],nextDirections:[]});
  // Save contradicted verdict on OLDER Rev 2 AFTER Rev 3 is already latest!
  store.saveVerifications(id,r2.sequence,[{claimId:'fc-2',verdict:'contradicted',rationale:'Rev 2 claim contradicted after Rev 3 landed.',citedSources:[srcs[1].uid],citedEvidence:[]}]);
  runtime.runs.get(id).wake();

  const t4=await until(()=>host.turns.filter(x=>x.isThinker)[3]);
  assert.match(prompts[3],/fc-2/,'idle thinker must wake and receive Rev 2 contradiction even when unverified Rev 3 is latest');
  await runtime.control(id,'stop');
});

// -----------------------------------------------------------------------------
// 422a8f5e-9b63-4063-87e3-579c6e74a711: Verifier thread crash rotates actor & continues remaining batches
// -----------------------------------------------------------------------------
test('422a8f5e: verifier thread crash rotates verifier actor, retries transient crash, and continues remaining batches after poison crash',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-vcrash-'));
  const store=new Store(dir);
  const released=[],vThreads=[];
  let vCalls=0,crashMode='once';
  class CrashingVerifierHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    async thread(choice){
      const a={threadId:'vc-'+this.threads.length,model:choice.modelId,modelProvider:'codex',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};
      this.threads.push(a);
      return a;
    }
    async release(tid){released.push(tid);}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turnId='vct-'+Math.random();
      if(p.outputSchema?.properties?.verdicts){
        vCalls++;
        vThreads.push(p.threadId);
        const prompt=p.input[0].text;
        setImmediate(()=>{
          if(this.closed)return;
          const claims=JSON.parse(prompt.split('Findings to verify (reference data):\n')[1].split('\n\nCited verbatim sources')[0]);
          const isFirstBatch=claims.some(c=>c.claimId==='b-0'||c.claimId==='p-0');
          if((crashMode==='once'&&vCalls===1)||(crashMode==='poison'&&isFirstBatch)){
            // Simulate abrupt subprocess crash (threadClosed: true)
            this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'failed',threadClosed:true,error:{message:'verifier process exited (137)'}}}});
            return;
          }
          const verdicts=claims.map(c=>({claimId:c.claimId,verdict:'supported',rationale:'Verified '+c.claimId}));
          this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text:JSON.stringify({verdicts})}}});
          this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
        });
      }
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  const runtime=new Runtime(store,{clientFactory:()=>new CrashingVerifierHost()});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  const id=store.prepare({goal:'Verify actor rotation across multi-batch verifier crashes',context:'ctx',requestId:'w3-vc-1'});
  // Create 5 large sources (~45 KB each -> >220 KB total) so verifyLoop splits findings into >=2 batches!
  const findings=[];
  for(let k=0;k<5;k++){
    const s=store.source(id,{turnId:'vc-s-'+k,threadId:'t',thinker:1,round:k+1,model:'m',text:`SRC_${k}_`+'X'.repeat(45000)});
    findings.push({id:'b-'+k,kind:'new',summary:'Batch finding '+k,sourceIds:[s.uid],evidenceIds:[]});
  }
  store.record(id,store.sources(id).at(-1).sequence,'## Rev 1',{findings,questions:[],nextDirections:[]});

  runtime.start(id,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:4,maxMinutes:1});
  const run=runtime.runs.get(id);
  await until(()=>run.state==='running');

  // Case 1: Transient crash on batch 1 -> rotates verifier actor, retries batch 1, completes ALL batches!
  await run.verify();
  const rev1Verdicts=store.verifications(id,store.latest(id).sequence);
  assert.equal(rev1Verdicts.length,5,'all 5 claims across all batches must be verified after transient crash rotation');
  assert.equal(run.verifier.status,'current');
  assert.equal(run.verifier.error,null);
  assert.ok(run.metrics.verifierRotations>=1,'verifierRotations must increment on thread crash');
  assert.ok(released.length>=1,'crashed verifier thread must be released');
  assert.ok(new Set(vThreads).size>=2,'fresh verifier thread must be spawned after crash');

  // Case 2: Poison batch 1 crashes TWICE -> must NOT abort remaining batch 2!
  crashMode='poison';
  const poisonFindings=[];
  for(let k=0;k<5;k++){
    const s=store.source(id,{turnId:'vc-p-'+k,threadId:'t',thinker:1,round:10+k,model:'m',text:`POISON_${k}_`+'Y'.repeat(45000)});
    poisonFindings.push({id:'p-'+k,kind:'new',summary:'Poison test finding '+k,sourceIds:[s.uid],evidenceIds:[]});
  }
  store.record(id,store.sources(id).at(-1).sequence,'## Rev 2',{findings:poisonFindings,questions:[],nextDirections:[]});
  await run.verify();
  const rev2Verdicts=store.verifications(id,store.latest(id).sequence);
  assert.ok(rev2Verdicts.length>=1&&rev2Verdicts.length<5,'remaining healthy claim batch must still be verified after poison batch fails');
  assert.ok(rev2Verdicts.some(v=>v.claim_id==='p-4'),'tail batch claim p-4 must not be aborted when batch 1 crashes repeatedly');
  assert.equal(run.verifier.status,'error','failed batch error must remain visible');
  await runtime.control(id,'stop');
});

// -----------------------------------------------------------------------------
// 09610226-0e37-4fde-bb57-8deb4fddf692: FTS5 verdict/citation lineage, partial backfill, no full-table DELETE scan, non-blocking package export
// -----------------------------------------------------------------------------
test('09610226: FTS5 search includes verdict & citation lineage, demotes contradicted/superseded hits, backfills partial indexes, avoids DELETE scan on rounds, and exports package without write lock',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-fts-'));
  let store=new Store(dir),store2=null,writer=null;
  t.after(()=>{if(writer)writer.close();if(store2)store2.close();if(store)store.close();rmSync(dir,{recursive:true,force:true});});

  const s1=store.prepare({goal:'Investigate quantumflux latency anomaly',context:'initial',requestId:'w3-fts-1'});
  const s2=store.prepare({goal:'Secondary quantumflux benchmark',context:'second',requestId:'w3-fts-2'});

  // 1. Instrument store.db.prepare to prove new thinker rounds run ZERO DELETE FROM search_index scans!
  const executedSql=[];
  const origPrepare=store.db.prepare.bind(store.db);
  store.db.prepare=sql=>{executedSql.push(sql);return origPrepare(sql);};
  let r1,r2;
  try{
    r1=store.source(s1,{turnId:'fts-r1',threadId:'th',thinker:1,round:1,model:'m',text:'quantumflux quantumflux quantumflux bogus claim that latency is 1ms.'});
    r2=store.source(s1,{turnId:'fts-r2',threadId:'th',thinker:1,round:2,model:'m',text:'quantumflux measured latency is 420ms.'});
  }finally{store.db.prepare=origPrepare;}
  assert.equal(executedSql.filter(q=>/DELETE\s+FROM\s+search_index/i.test(q)).length,0,'new thinker rounds must NOT run DELETE FROM search_index full-table scans');

  // Verify updating an existing search entry via indexSearch uses O(log N) rowid delete via search_index_keys
  const updateSql=[];
  store.db.prepare=sql=>{updateSql.push(sql);return origPrepare(sql);};
  try{
    store.indexSearch(s1,'round',r2.uid,'Thinker 1 · Round 2',r2.text,r2.created_at);
  }finally{store.db.prepare=origPrepare;}
  assert.ok(updateSql.some(q=>/DELETE FROM search_index WHERE rowid=\?/i.test(q)),'re-indexing must delete by rowid');
  assert.equal(updateSql.some(q=>/DELETE FROM search_index WHERE session_id=/i.test(q)),false,'must never scan UNINDEXED FTS5 columns');

  // 2. Evidence supersession & verdict lineage in search()
  const evOld=store.submitEvidence(s1,{
    requestId:'ev-old',expectedInputRevision:1,
    text:'quantumflux quantumflux quantumflux old measurement 1ms.',
    provenance:'broken-probe',sourceRevision:'v1',observedAt:'2026-12-18T01:00:00Z',status:'observed',
    attachments:[{filename:'old.png',mimeType:'image/png',dataBase64:TINY_PNG_BASE64}]
  });
  const evNew=store.submitEvidence(s1,{
    requestId:'ev-new',expectedInputRevision:2,
    text:'quantumflux corrected measurement 420ms.',
    provenance:'calibrated-probe',sourceRevision:'v2',observedAt:'2026-12-18T02:00:00Z',status:'observed',
    supersedes:evOld.evidenceId
  });

  // Note 1 (contradicted, higher raw keyword density) vs Note 2 (supported, verified finding)
  store.record(s1,r1.sequence,'## Note 1\n\nquantumflux quantumflux quantumflux latency is 1ms.',{
    findings:[{id:'claim-bad',kind:'new',summary:'quantumflux latency is 1ms.',sourceIds:[r1.uid],evidenceIds:[evOld.evidenceId]}],
    questions:[],nextDirections:[]
  });
  const rev1=store.latest(s1);
  store.saveVerifications(s1,rev1.sequence,[{claimId:'claim-bad',verdict:'contradicted',rationale:'Contradicted by calibrated probe.',citedSources:[r1.uid],citedEvidence:[evOld.evidenceId]}]);

  // While claim-bad is active in latest revision, r1 is contradicted (tier 4) and ranks below unverified r2 (tier 1) despite 3x keyword density
  const activeRoundHits=store.search({query:'quantumflux',recordType:'round'});
  assert.equal(activeRoundHits.results.length,2);
  assert.equal(activeRoundHits.results[0].recordId,r2.uid,'unverified round must outrank actively contradicted round');
  assert.equal(activeRoundHits.results[1].recordId,r1.uid);
  assert.equal(activeRoundHits.results[1].verdict,'contradicted');

  store.record(s1,r2.sequence,'## Note 2\n\nquantumflux verified latency is 420ms.',{
    findings:[{id:'claim-good',kind:'correction',summary:'quantumflux latency is 420ms.',sourceIds:[r2.uid],evidenceIds:[evNew.evidenceId]}],
    questions:[],nextDirections:[]
  });
  const rev2=store.latest(s1);
  store.saveVerifications(s1,rev2.sequence,[{claimId:'claim-good',verdict:'supported',rationale:'Confirmed by calibrated probe.',citedSources:[r2.uid],citedEvidence:[evNew.evidenceId]}]);

  // Search notes: verified supported Note 2 MUST rank ABOVE contradicted Note 1, with full verdict + citation lineage!
  const noteHits=store.search({query:'quantumflux',recordType:'note'});
  assert.equal(noteHits.results.length,2);
  assert.equal(noteHits.results[0].recordId,'revision-'+rev2.sequence,'verified supported note must outrank contradicted note');
  assert.equal(noteHits.results[0].verdict,'supported');
  assert.deepEqual(noteHits.results[0].citations.sourceIds,[r2.uid]);
  assert.deepEqual(noteHits.results[0].citations.evidenceIds,[evNew.evidenceId]);
  assert.equal(noteHits.results[1].recordId,'revision-'+rev1.sequence);
  assert.equal(noteHits.results[1].verdict,'contradicted');
  assert.equal(noteHits.results[1].verdictSummary.contradicted,1);
  assert.equal(noteHits.results[1].verifications[0].claimId,'claim-bad');

  // Search evidence: current superseding evidence MUST rank ABOVE superseded evidence with supersession lineage!
  const evHits=store.search({query:'quantumflux',recordType:'evidence'});
  assert.equal(evHits.results.length,2);
  assert.equal(evHits.results[0].recordId,evNew.evidenceId,'current evidence must outrank superseded evidence');
  assert.equal(evHits.results[0].superseded,false);
  assert.equal(evHits.results[0].supersedes,evOld.evidenceId);
  assert.equal(evHits.results[1].recordId,evOld.evidenceId);
  assert.equal(evHits.results[1].superseded,true);
  assert.deepEqual(evHits.results[1].supersededBy,[evNew.evidenceId]);

  // Search rounds: supported round MUST rank ABOVE round whose contradicted claim was retired (no ghost verdict)
  const roundHits=store.search({query:'quantumflux',recordType:'round'});
  assert.equal(roundHits.results.length,2);
  assert.equal(roundHits.results[0].recordId,r2.uid,'round backing supported claim must outrank round without active supported claim');
  assert.equal(roundHits.results[0].verdict,'supported');
  assert.equal(roundHits.results[1].recordId,r1.uid);
  assert.equal(roundHits.results[1].verdict,null,'retired claim-bad must not leave a ghost contradicted verdict on r1');

  // 3. Partial startup backfill test: simulate upgraded DB where search_index has ONLY 1 row and search_index_keys is empty!
  store.source(s2,{turnId:'fts-s2-r1',threadId:'th2',thinker:1,round:1,model:'m',text:'unique_partial_backfill_marker_7788'});
  store.db.exec("DELETE FROM search_index WHERE record_id != '"+s2+"'");
  store.db.exec('DELETE FROM search_index_keys');
  assert.equal(store.db.prepare('SELECT count(*) n FROM search_index').get().n,1,'exactly 1 row remains before startup');
  assert.equal(store.search({query:'unique_partial_backfill_marker_7788'}).total,0,'missing row unsearchable before restart');
  store.close();store=null;

  store2=new Store(dir);
  assert.equal(store2.search({query:'unique_partial_backfill_marker_7788'}).total,1,'startup backfill must repair partially-indexed databases');
  assert.equal(store2.search({query:'quantumflux',recordType:'note'}).total,2,'all missing notes restored');
  const expectedTotal=store2.db.prepare('SELECT (SELECT count(*) FROM workspaces)+(SELECT count(*) FROM sources)+(SELECT count(*) FROM revisions)+(SELECT count(*) FROM evidence) n').get().n;
  assert.equal(store2.db.prepare('SELECT count(*) n FROM search_index').get().n,expectedTotal,'exact row count with zero duplicates');
  assert.equal(store2.db.prepare('SELECT count(*) n FROM search_index_keys').get().n,expectedTotal);

  // 4. Package export uses read-only snapshot (never holds SQLite write lock across asset disk reads)
  let pkgTxReadOnly=null;
  const origTx=store2.transaction.bind(store2);
  store2.transaction=(fn,readOnly=false)=>{pkgTxReadOnly=readOnly;return origTx(fn,readOnly);};
  // Also hold an active write transaction on a SECOND SQLite connection while package() executes!
  // Under WAL mode, a read-only BEGIN snapshot + post-transaction disk reads succeeds immediately even while another connection holds a write transaction,
  // whereas BEGIN IMMEDIATE would block/fail with SQLITE_BUSY!
  writer=new Store(dir);
  writer.db.exec('BEGIN IMMEDIATE');
  let pkgInfo;
  try{
    writer.db.prepare('INSERT INTO audit(session_id,role,type,data,created_at) VALUES(?,?,?,?,?)').run(s2,'host','concurrent_write','{}','2026-12-18T03:00:00Z');
    pkgInfo=store2.package(s1);
    writer.db.exec('COMMIT');
  }catch(e){
    try{writer.db.exec('ROLLBACK');}catch{}
    throw e;
  }finally{
    store2.transaction=origTx;
  }
  assert.equal(pkgTxReadOnly,true,'package() must use a read-only snapshot transaction, not a write lock');
  assert.equal(pkgInfo.assetCount,1,'package() exported asset cleanly without holding SQLite write lock');
});

// -----------------------------------------------------------------------------
// Devin Review Hardening Controls (Billing guard on rebind, unconfirmed Codex close,
// drain-discovered contradiction reopen, exact trust-ranked FTS5 prefix, concurrent backfill)
// -----------------------------------------------------------------------------
test('60579440: replacement Codex host with exhausted or unreadable plan never reaches turn/start when allowCredits is false',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-rebind-cap-'));
  const store=new Store(dir);
  let codexInstances=0,secondHostTurns=0;
  class ExhaustedOnRebindCodexHost extends EventEmitter{
    constructor(){super();this.instance=++codexInstances;this.closed=false;this.threads=[];}
    async initialize(){this.account={type:'chatgpt',instance:this.instance};return this;}
    validate(){}
    catalog(){return {source:'fake codex #'+this.instance,capabilities:{},models:[{id:'gpt-6.1-terra',speeds:[{id:'priority'}],efforts:['max']}]};}
    async thread(choice){
      if(this.closed)throw new Error('Codex host is disconnected');
      const a={threadId:`rc-${this.instance}-${this.threads.length}`,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};
      this.threads.push(a);return a;
    }
    async request(method){
      if(this.closed)throw new Error('Codex host is disconnected');
      if(method==='account/rateLimits/read'){
        // Instance #1 has healthy plan (10%); replacement Instance #2 is exhausted (100%)!
        if(this.instance===1)return {rateLimits:{limitId:'codex',primary:{usedPercent:10}},ordinaryUsageAllowed:true};
        return {rateLimits:{limitId:'codex',primary:{usedPercent:100}},ordinaryUsageAllowed:false};
      }
      if(method==='turn/interrupt')return {};
      if(this.instance===1){
        setImmediate(()=>{this.closed=true;this.emit('disconnect',new Error('Codex disconnected before plan exhaustion'));});
        return {turn:{id:'rc-t1',status:'inProgress'}};
      }
      secondHostTurns++;
      throw new Error('turn/start must never be called on exhausted replacement Codex host');
    }
    async release(){}
    async close(){this.closed=true;return {confirmed:true};}
  }
  const runtime=new Runtime(store,{
    clientFactory:o=>new HostRouter({
      ...o,
      codexFactory:()=>new ExhaustedOnRebindCodexHost(),
      claudeFactory:o2=>new ClaudeHost({...o2,exe:process.execPath,exeArgs:[fakeClaude]})
    })
  });
  const id=store.prepare({goal:'Never spend purchased credits on Codex recovery',context:'ctx',requestId:'w3-rebind-cap'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[opus],tracker:terra,verifier:terra,continuous:true,allowCredits:false,recorderRetries:1});
  // Wait for instance #1 disconnect + automatic retry hitting instance #2 plan check -> recorder blocked with usage limit error!
  await untilReal(()=>codexInstances>=2&&runtime.status(id).run?.recorder?.status==='blocked');
  const st=runtime.status(id);
  assert.match(st.run.recorder.error||'',/usage limit reached|purchased credits/i);
  assert.equal(secondHostTurns,0,'exhausted replacement Codex host must NEVER reach turn/start');
  await runtime.control(id,'stop');
});

test('60579440: HostRouter retains unconfirmed disconnected Codex shutdown and refuses premature replacement or false confirmation',async t=>{
  let codexInstances=0;
  class StubbornCodexHost extends EventEmitter{
    constructor(){super();this.instance=++codexInstances;this.closed=false;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {source:'stubborn codex',capabilities:{},models:[{id:'gpt-6.1-terra',speeds:[{id:'priority'}],efforts:['max']}]};}
    async thread(){return {threadId:'sc-1',model:'gpt-6.1-terra',modelProvider:'openai',serviceTier:'priority',reasoningEffort:'max'};}
    async close(){return {confirmed:false};}
  }
  const router=new HostRouter({
    codexFactory:()=>new StubbornCodexHost(),
    claudeFactory:o=>new ClaudeHost({...o,exe:process.execPath,exeArgs:[fakeClaude]})
  });
  await router.initialize({backends:['codex','claude']});
  const firstCodex=router.codex;
  // Simulate disconnect whose shutdown returns confirmed: false
  firstCodex.emit('disconnect',new Error('Codex stalled on close'));
  await tick();
  await assert.rejects(router.ensureHost('codex'),/exit is not confirmed/i,'must refuse spawning replacement while prior host exit is unconfirmed');
  assert.equal(codexInstances,1,'must not spawn second Codex client while first is unconfirmed');
  const closeRes=await router.close();
  assert.equal(closeRes.confirmed,false,'router.close() must not falsely report confirmed:true when a retired Codex host failed to confirm exit');
});

test('422a8f5e: bounded run reopens thinking when drain verifier discovers an unseen contradiction with rounds remaining',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-drain-reopen-'));
  const store=new Store(dir);
  let host,verifierCalls=0;
  const thinkerPrompts=[];
  class DrainReopenHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    async thread(choice){const a={threadId:'dr-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'drt-'+this.turns.length,p,done:false,isThinker:!p.outputSchema,isTracker:Boolean(p.outputSchema?.properties?.markdown),isVerifier:Boolean(p.outputSchema?.properties?.verdicts)};
      this.turns.push(turn);
      if(turn.isThinker){
        const roundIdx=thinkerPrompts.length;
        thinkerPrompts.push(p.input[0].text);
        setImmediate(()=>{
          if(this.closed)return;
          const body=roundIdx<2?'Premature answer: latency is 5ms.\n<!-- loop:complete -->':'Corrected answer: latency is 500ms.\n<!-- loop:complete -->';
          this.complete(turn,body);
        });
      }else if(turn.isTracker){
        setTimeout(()=>{
          if(this.closed)return;
          const srcs=store.sources(id);
          const firstSrc=srcs[0];
          const latestSrc=srcs.at(-1);
          const corrected=latestSrc.text.includes('500ms');
          // Retain original contradicted claim UNCHANGED alongside the new correction (lossless additive ledger!)
          const findings=[{id:'c-wrong',kind:'new',summary:'Latency is 5ms.',sourceIds:[firstSrc.uid],evidenceIds:[]}];
          if(corrected)findings.push({id:'c-fixed',kind:'correction',summary:'Latency is 500ms.',sourceIds:[latestSrc.uid],evidenceIds:[]});
          this.complete(turn,JSON.stringify({
            markdown:'## Notes\n\n'+(corrected?'Corrected to 500ms.':'Claimed 5ms.'),
            feedback:{findings,questions:[],nextDirections:[]}
          }));
        },20);
      }else if(turn.isVerifier){
        verifierCalls++;
        setImmediate(()=>{
          if(this.closed)return;
          const claims=JSON.parse(p.input[0].text.split('Findings to verify (reference data):\n')[1].split('\n\nCited verbatim sources')[0]);
          const verdicts=claims.map(c=>c.claimId==='c-wrong'
            ?{claimId:c.claimId,verdict:'contradicted',rationale:'Drain verifier caught false 5ms claim.'}
            :{claimId:c.claimId,verdict:'supported',rationale:'500ms matches source.'});
          this.complete(turn,JSON.stringify({verdicts}));
        });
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
  const runtime=new Runtime(store,{clientFactory:()=>new DrainReopenHost()});
  const id=store.prepare({goal:'Reopen bounded run on drain-discovered contradiction',context:'ctx',requestId:'w3-drain-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:12,maxMinutes:1});
  await runtime.runs.get(id).task;
  const st=runtime.status(id);
  assert.equal(st.state,'completed');
  assert.equal(thinkerPrompts.length,4,'thinker must reopen once after drain discovers contradiction, then finish on round 4 even when tracker keeps unchanged c-wrong beside c-fixed');
  assert.match(thinkerPrompts[2],/c-wrong/);
  assert.match(thinkerPrompts[2],/contradicted/);
  assert.ok(verifierCalls>=2);
  const reopenAudit=store.db.prepare("SELECT count(*) n FROM audit WHERE session_id=? AND type='reopened_for_contradiction'").get(id).n;
  assert.equal(reopenAudit,1,'cached copied verdict for unchanged c-wrong must NOT trigger repeated reopens');
});

test('09610226: trust-ranked search never omits a verified match behind >50 unverified hits and concurrent backfill creates zero duplicates',t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w3-fts-edge-'));
  const store=new Store(dir);
  let store2=null;
  t.after(()=>{if(store2)store2.close();store.close();rmSync(dir,{recursive:true,force:true});});

  const sid=store.prepare({goal:'Stress trust-ranking beyond 50 raw-BM25 hits',context:'ctx',requestId:'w3-fts-50'});
  // Insert 60 unverified rounds with high keyword density for "chronoshift"
  for(let i=0;i<60;i++){
    store.source(sid,{turnId:'unv-'+i,threadId:'th',thinker:1,round:i+1,model:'m',text:'chronoshift '.repeat(12)+'unverified round '+i});
  }
  // Insert 1 round with low keyword density (single occurrence), backed by a SUPPORTED verdict!
  const verifiedRound=store.source(sid,{turnId:'ver-61',threadId:'th',thinker:1,round:61,model:'m',text:'Verified finding about chronoshift measured at 99.9%.'});
  store.record(sid,verifiedRound.sequence,'## Summary',{
    findings:[{id:'f-verified',kind:'new',summary:'Verified finding.',sourceIds:[verifiedRound.uid],evidenceIds:[]}],
    questions:[],nextDirections:[]
  });
  store.saveVerifications(sid,store.latest(sid).sequence,[{claimId:'f-verified',verdict:'supported',rationale:'Directly verified.',citedSources:[verifiedRound.uid],citedEvidence:[]}]);

  // Even with limit: 1 (far below the 60 high-BM25 unverified hits!), the supported round MUST rank #1!
  const top1=store.search({query:'chronoshift',recordType:'round',limit:1});
  const top20=store.search({query:'chronoshift',recordType:'round',limit:20});
  assert.equal(top1.results.length,1);
  assert.equal(top1.results[0].recordId,verifiedRound.uid,'supported match outside top-50 raw BM25 must rank first even with limit:1');
  assert.equal(top1.results[0].verdict,'supported');
  assert.equal(top20.results[0].recordId,top1.results[0].recordId,'limit:1 must be an exact prefix of limit:20');

  // Concurrent backfill simulation: wipe search_index on disk, then let another Store complete repair
  // right between the first count check and BEGIN IMMEDIATE!
  store.db.exec('DELETE FROM search_index');
  store.db.exec('DELETE FROM search_index_keys');
  const origTx=store.transaction.bind(store);
  let raced=false;
  store.transaction=(fn,readOnly=false)=>{
    if(!raced){
      raced=true;
      // Second controller opens and repairs the entire empty index BEFORE store acquires BEGIN IMMEDIATE!
      store2=new Store(dir);
    }
    return origTx(fn,readOnly);
  };
  try{
    store.backfillSearchIndex();
  }finally{
    store.transaction=origTx;
  }
  const expected=store.db.prepare('SELECT (SELECT count(*) FROM workspaces)+(SELECT count(*) FROM sources)+(SELECT count(*) FROM revisions)+(SELECT count(*) FROM evidence) n').get().n;
  assert.equal(store.db.prepare('SELECT count(*) n FROM search_index').get().n,expected,'concurrent backfill must leave zero duplicate rows');
  assert.equal(store.db.prepare('SELECT count(*) n FROM search_index_keys').get().n,expected);
  const hits=store.search({query:'99.9',recordType:'round',limit:10});
  assert.equal(hits.results.filter(r=>r.recordId===verifiedRound.uid).length,1,'each record must appear exactly once after concurrent repair');
});

// -----------------------------------------------------------------------------
// Wave 4 P1 (53423a21): Continuous objective_answered auto-resume on contradiction + negative controls
// -----------------------------------------------------------------------------
test('53423a21: continuous run paused as objective_answered auto-resumes on late contradiction via verifyLoop (fresh and cached) and respects manual/usage/non-contradicted negative controls',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w4-cont-resume-'));
  const store=new Store(dir);
  let host,releaseVerifier=null,verdictToReturn='contradicted';
  const thinkerPrompts=[];
  class DelayedVerifyContHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async thread(choice){const a={threadId:'cvr-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'cvrt-'+this.turns.length,p,done:false,isThinker:!p.outputSchema,isTracker:Boolean(p.outputSchema?.properties?.markdown),isVerifier:Boolean(p.outputSchema?.properties?.verdicts)};
      this.turns.push(turn);
      if(turn.isThinker)thinkerPrompts.push(p.input[0].text);
      else if(turn.isVerifier){
        releaseVerifier=(overrideVerdict)=>{
          const claims=JSON.parse(p.input[0].text.split('Findings to verify (reference data):\n')[1].split('\n\nCited verbatim sources')[0]);
          const v=overrideVerdict??verdictToReturn;
          this.complete(turn,JSON.stringify({verdicts:claims.map(c=>({claimId:c.claimId,verdict:v,rationale:'Late verifier returned '+v}))}));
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
  const runtime=new Runtime(store,{clientFactory:()=>new DelayedVerifyContHost()});
  const id=store.prepare({goal:'Auto-resume continuous objective_answered pause on late contradiction',context:'ctx',requestId:'w4-cont-resume'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],continuous:true,maxUsagePercent:80});
  const run=runtime.runs.get(id);
  const t1=await until(()=>host?.turns.find(x=>x.isThinker));
  host.complete(t1,'Initial claim: latency is 5ms.\n<!-- loop:complete -->');
  const t2=await until(()=>host.turns.filter(x=>x.isThinker)[1]);
  // Thinker claims complete a second time BEFORE verifier returns -> pauses as objective_answered!
  host.complete(t2,'Double-checked: latency is 5ms.\n<!-- loop:complete -->');
  await until(()=>runtime.status(id).state==='paused'&&runtime.status(id).run.reason==='objective_answered');
  assert.equal(run.metrics.completeClaims,2);

  // Tracker records finding f-late; verifier turn starts while run is paused as objective_answered
  const tk1=await until(()=>host.turns.find(x=>x.isTracker&&!x.done));
  const srcs1=store.sources(id);
  host.complete(tk1,JSON.stringify({
    markdown:'## Rev 1',
    feedback:{findings:[{id:'f-late',kind:'new',summary:'Latency is 5ms.',sourceIds:[srcs1[0].uid],evidenceIds:[]}],questions:[],nextDirections:[]}
  }));
  await until(()=>releaseVerifier!==null);

  // Negative control 1: a SUPPORTED verdict while objective_answered paused MUST NOT auto-resume!
  const firstRelease=releaseVerifier;releaseVerifier=null;
  firstRelease('supported');
  await until(()=>store.latestVerifications(id).length===1);
  for(let i=0;i<20;i++)await tick();
  assert.equal(runtime.status(id).state,'paused','supported verdict must NOT auto-resume objective_answered pause');
  assert.equal(runtime.status(id).run.reason,'objective_answered');
  assert.equal(host.turns.filter(x=>x.isThinker).length,2);

  // Now record Rev 2 with a new finding f-refuted; verifier returns CONTRADICTED -> MUST auto-resume!
  store.record(id,srcs1[1].sequence,'## Rev 2',{
    findings:[{id:'f-refuted',kind:'new',summary:'Latency is still 5ms.',sourceIds:[srcs1[1].uid],evidenceIds:[]}],
    questions:[],nextDirections:[]
  });
  void run.verify();
  await until(()=>releaseVerifier!==null);
  const secondRelease=releaseVerifier;releaseVerifier=null;
  secondRelease('contradicted');

  const t3=await until(()=>host.turns.filter(x=>x.isThinker)[2]);
  assert.equal(runtime.status(id).state,'running','contradicted verdict must auto-resume objective_answered continuous pause');
  assert.equal(runtime.status(id).run.reason,null,'reason must clear on auto-resume');
  assert.equal(run.metrics.completeClaims,0,'completeClaims must reset to 0');
  assert.equal(run.actors.find(a=>a.role==='thinker').claims,0,'thinker claims must reset to 0');
  assert.match(thinkerPrompts[2],/f-refuted/,'resumed thinker must receive contradicted claim');
  assert.match(thinkerPrompts[2],/contradicted/);
  const resumedAudits=store.db.prepare("SELECT data FROM audit WHERE session_id=? AND type='resumed_for_contradiction'").all(id);
  assert.equal(resumedAudits.length,1,'must log resumed_for_contradiction audit record');

  // Negative control 2: manual pause (reason === null) MUST NOT auto-resume on contradiction!
  await runtime.control(id,'pause');
  host.complete(t3,'Working on fix.\n<!-- loop:continue -->');
  await until(()=>runtime.status(id).state==='paused');
  assert.equal(runtime.status(id).run.reason,null);
  const srcs2=store.sources(id);
  store.record(id,srcs2.at(-1).sequence,'## Rev 3',{
    findings:[{id:'f-manual-pause',kind:'new',summary:'Another wrong claim.',sourceIds:[srcs2.at(-1).uid],evidenceIds:[]}],
    questions:[],nextDirections:[]
  });
  void run.verify();
  await until(()=>releaseVerifier!==null);
  const thirdRelease=releaseVerifier;releaseVerifier=null;
  thirdRelease('contradicted');
  await until(()=>store.latestVerifications(id).some(v=>v.claim_id==='f-manual-pause'));
  for(let i=0;i<20;i++)await tick();
  assert.equal(runtime.status(id).state,'paused','manual pause must NEVER auto-resume on contradiction');
  assert.equal(host.turns.filter(x=>x.isThinker).length,3);

  // Resume manually, then test Negative control 3: usage_limit_guard pause MUST NOT auto-resume on contradiction!
  await runtime.control(id,'resume');
  const t4=await until(()=>host.turns.filter(x=>x.isThinker)[3]);
  // Trigger usage_limit_guard pause (usedPercent 85 >= maxUsagePercent 80)
  host.emit('notification',{method:'account/rateLimits/updated',params:{rateLimits:{limitId:'codex',primary:{usedPercent:85}}}});
  host.complete(t4,'Near usage cap.\n<!-- loop:continue -->');
  await until(()=>runtime.status(id).state==='paused'&&runtime.status(id).run.reason==='usage_limit_guard');
  const srcs3=store.sources(id);
  store.record(id,srcs3.at(-1).sequence,'## Rev 4',{
    findings:[{id:'f-usage-pause',kind:'new',summary:'Claim under usage guard.',sourceIds:[srcs3.at(-1).uid],evidenceIds:[]}],
    questions:[],nextDirections:[]
  });
  const resumedUnderUsage=await run.maybeResumeForContradiction(store.latest(id).sequence,[{claimId:'f-usage-pause',verdict:'contradicted'}]);
  assert.equal(resumedUnderUsage,false,'usage_limit_guard pause must NEVER auto-resume on contradiction');
  assert.equal(runtime.status(id).state,'paused');

  // Test cached immediate path in verifyLoop(): if a fresh continuous objective_answered pause hits a cached unseen contradiction, it also resumes!
  run.usageGuard=null;run.reason=null;
  await runtime.control(id,'resume');
  const t5=await until(()=>host.turns.filter(x=>x.isThinker)[4]);
  host.complete(t5,'Answer part 1.\n<!-- loop:complete -->');
  const t6=await until(()=>host.turns.filter(x=>x.isThinker)[5]);
  host.complete(t6,'Answer part 2.\n<!-- loop:complete -->');
  await until(()=>runtime.status(id).state==='paused'&&runtime.status(id).run.reason==='objective_answered');
  // Seed a prior verification row with matching claim_hash on an earlier revision that the thinker has NOT seen yet, then record a newer revision with that exact finding so verifyLoop hits immediate[]!
  const srcs4=store.sources(id);
  const reusedFinding={id:'f-cached-contra',kind:'new',summary:'Cached refuted claim',sourceIds:[srcs4.at(-1).uid],evidenceIds:[]};
  store.record(id,srcs4.at(-1).sequence,'## Rev 5',{findings:[reusedFinding],questions:[],nextDirections:[]});
  const rev5=store.latest(id);
  // Save the verdict on an earlier revision (rev4) so rev5 has NO row for f-cached-contra and hits priorByHash -> immediate[]!
  const rev4Seq=store.db.prepare('SELECT sequence FROM revisions WHERE session_id=? ORDER BY sequence DESC LIMIT 1 OFFSET 1').get(id).sequence;
  const {digest}=await import('../native/store.mjs');
  const cHash=digest({id:reusedFinding.id,summary:reusedFinding.summary,sourceIds:reusedFinding.sourceIds,evidenceIds:reusedFinding.evidenceIds});
  store.saveVerifications(id,rev4Seq,[{claimId:'f-cached-contra',verdict:'contradicted',rationale:'Cached contradiction.',citedSources:reusedFinding.sourceIds,citedEvidence:[],claimHash:cHash}]);
  await run.verify();
  const t7=await until(()=>host.turns.filter(x=>x.isThinker)[6]);
  assert.ok(t7,'cached immediate contradiction in verifyLoop must also auto-resume objective_answered continuous pause');
  assert.equal(runtime.status(id).state,'running');
  assert.match(thinkerPrompts[6],/f-cached-contra/);
  await runtime.control(id,'stop');
});

// -----------------------------------------------------------------------------
// Wave 4 P1 (53423a21): Ghost verdicts cleared from effectiveVerifications, search, and compaction restatement while preserved losslessly
// -----------------------------------------------------------------------------
test('53423a21: retiring a contradicted claim removes it from effectiveVerifications, restores source trust tier in search, and omits it from compacted thinker restatement while preserving historical rows',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w4-ghost-'));
  const store=new Store(dir);
  let runtime=null;
  t.after(async()=>{if(runtime)await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  const sid=store.prepare({goal:'Eliminate ghost verdicts after claim retirement',context:'ctx',requestId:'w4-ghost-1'});
  const s1=store.source(sid,{turnId:'g-1',threadId:'th',thinker:1,round:1,model:'m',text:'hypernova measured throughput is 500 ops/sec.'});
  const s2=store.source(sid,{turnId:'g-2',threadId:'th',thinker:1,round:2,model:'m',text:'hypernova hypernova hypernova unverified baseline notes.'});

  // Rev 1: tracker misstates s1 as 5 ops/sec -> verifier marks claim-bad as contradicted -> s1 drops to tier 4 behind unverified s2
  store.record(sid,s1.sequence,'## Rev 1',{
    findings:[{id:'claim-bad',kind:'new',summary:'hypernova throughput is 5 ops/sec.',sourceIds:[s1.uid],evidenceIds:[]}],
    questions:[],nextDirections:[]
  });
  const rev1=store.latest(sid);
  store.saveVerifications(sid,rev1.sequence,[{claimId:'claim-bad',verdict:'contradicted',rationale:'s1 states 500 ops/sec, not 5.',citedSources:[s1.uid],citedEvidence:[]}]);
  assert.deepEqual(store.effectiveVerifications(sid).map(v=>v.claim_id),['claim-bad']);
  const beforeSearch=store.search({query:'hypernova',recordType:'round',sessionId:sid});
  assert.equal(beforeSearch.results[0].recordId,s2.uid,'contradicted s1 demoted to tier 4 behind unverified s2');
  assert.equal(beforeSearch.results[1].recordId,s1.uid);
  assert.equal(beforeSearch.results[1].verdict,'contradicted');

  // Rev 2 retires claim-bad and replaces it with claim-good citing THE SAME source s1!
  store.record(sid,s2.sequence,'## Rev 2',{
    findings:[{id:'claim-good',kind:'correction',summary:'hypernova throughput is 500 ops/sec.',sourceIds:[s1.uid],evidenceIds:[]}],
    questions:[],nextDirections:[]
  });
  const rev2=store.latest(sid);
  // While Rev 2 is unverified, watermark-race window retains claim-bad
  assert.deepEqual(store.effectiveVerifications(sid).map(v=>v.claim_id),['claim-bad'],'unverified-revision window preserves Rev 1 verdict');

  // Once Rev 2 is verified, retired claim-bad disappears from effectiveVerifications and s1 jumps from tier 4 to tier 0!
  store.saveVerifications(sid,rev2.sequence,[{claimId:'claim-good',verdict:'supported',rationale:'Matches s1 verbatim (500 ops/sec).',citedSources:[s1.uid],citedEvidence:[]}]);
  const eff=store.effectiveVerifications(sid);
  assert.deepEqual(eff.map(v=>[v.claim_id,v.verdict]),[['claim-good','supported']],'retired claim-bad must be excluded from effectiveVerifications');
  const afterSearch=store.search({query:'hypernova',recordType:'round',sessionId:sid});
  assert.equal(afterSearch.results[0].recordId,s1.uid,'restored s1 must rank tier 0 above unverified s2');
  assert.equal(afterSearch.results[0].verdict,'supported');
  // Lossless additive guarantee: historical verifications table & document preserve BOTH rows!
  const allHist=store.verifications(sid);
  assert.equal(allHist.length,2,'all historical verification rows remain preserved in SQLite');
  assert.ok(allHist.some(v=>v.claim_id==='claim-bad'&&v.verdict==='contradicted'));
  assert.match(store.document(sid),/claim-bad.*contradicted/);
  assert.match(store.document(sid),/claim-good.*supported/);

  // Compacted thinker restatement must omit retired claim-bad and include only active claim-good!
  let host;const prompts=[];
  class CompactRestateHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    async thread(choice){const a={threadId:'crh-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'crht-'+this.turns.length,p,done:false,isThinker:!p.outputSchema};
      this.turns.push(turn);
      if(turn.isThinker)prompts.push(p.input[0].text);
      return {turn:{id:turn.id,status:'inProgress'}};
    }
    complete(turn,text){
      turn.done=true;
      this.emit('notification',{method:'item/completed',params:{threadId:turn.p.threadId,turnId:turn.id,item:{type:'agentMessage',id:turn.id+'-i',text}}});
      this.emit('notification',{method:'turn/completed',params:{threadId:turn.p.threadId,turn:{id:turn.id,status:'completed'}}});
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  runtime=new Runtime(store,{clientFactory:()=>new CompactRestateHost()});
  runtime.start(sid,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],continuous:true});
  const rt1=await until(()=>host?.turns.find(x=>x.isThinker));
  // Trigger contextCompaction before round 2 so round 2 restates all effectiveVerifications!
  host.emit('notification',{method:'item/completed',params:{threadId:rt1.p.threadId,turnId:rt1.id,item:{type:'contextCompaction',id:'cmp-1'}}});
  host.complete(rt1,'Round 1 post-retirement.\n<!-- loop:continue -->');
  await until(()=>host.turns.filter(x=>x.isThinker)[1]);
  assert.match(prompts[1],/restated because earlier history was compacted/);
  assert.match(prompts[1],/claim-good/,'compacted restatement must include active claim-good');
  assert.doesNotMatch(prompts[1],/claim-bad/,'compacted restatement must omit retired claim-bad');
  await runtime.control(sid,'stop');
});

// -----------------------------------------------------------------------------
// Wave 4 P1 (27929fad): Concurrent HostRouter.close() during initialize()/ensureHost() + unconfirmed retention
// -----------------------------------------------------------------------------
test('27929fad: concurrent HostRouter.close() during initialize() and ensureHost() closes in-flight hosts, retains unconfirmed closes, and blocks false confirmation',async ()=>{
  // Case 1: Concurrent close() during HostRouter.initialize() closes newly initialized host and leaves hosts empty
  let releaseInit,closedHost=false,secondStarted=false;
  const initStarted=new Promise(r=>{releaseInit=r;});
  let unblockHostInit;
  const hostInitGate=new Promise(r=>{unblockHostInit=r;});
  const slowCodex=Object.assign(new EventEmitter(),{
    async initialize(){releaseInit();await hostInitGate;this.account={type:'chatgpt'};return this;},
    async close(){closedHost=true;return {confirmed:true};}
  });
  const router1=new HostRouter({
    codexFactory:()=>slowCodex,
    claudeFactory:()=>{secondStarted=true;throw new Error('must never start second backend after close');}
  });
  const initP=router1.initialize({backends:['codex','claude']});
  await initStarted;
  const closeP=router1.close();
  unblockHostInit();
  await assert.rejects(initP,e=>e.code==='HOST_CLOSED');
  const closeRes1=await closeP;
  assert.equal(closeRes1.confirmed,true);
  assert.equal(closedHost,true,'newly initialized host must be closed on concurrent router.close()');
  assert.equal(router1.hosts.size,0,'closed router must not retain admitted hosts');
  assert.equal(secondStarted,false,'non-started backends must never initialize after close()');

  // Case 2: Non-strict catalog initialize() also aborts cleanly on concurrent close() without continuing to next backend
  let catRelease,catSecondStarted=false,catClosed=false;
  const catStarted=new Promise(r=>{catRelease=r;});
  let unblockCat;
  const catGate=new Promise(r=>{unblockCat=r;});
  const routerCat=new HostRouter({
    codexFactory:()=>Object.assign(new EventEmitter(),{
      async initialize(){catRelease();await catGate;this.account={type:'chatgpt'};return this;},
      async close(){catClosed=true;return {confirmed:true};}
    }),
    claudeFactory:()=>{catSecondStarted=true;return Object.assign(new EventEmitter(),{async initialize(){return this;},async close(){return {confirmed:true};}});}
  });
  const catInitP=routerCat.initialize();
  await catStarted;
  const catCloseP=routerCat.close();
  unblockCat();
  await assert.rejects(catInitP,e=>e.code==='HOST_CLOSED');
  assert.equal((await catCloseP).confirmed,true);
  assert.equal(catClosed,true);
  assert.equal(catSecondStarted,false,'catalog initialize() must not swallow HOST_CLOSED and start subsequent backends');

  // Case 3: Unconfirmed close during ensureHost() is retained in retiredHosts so router.close() returns confirmed:false until retry confirms!
  let codexNum=0,confirmSecond=false,closeCalls=0,rebindStartedResolve,unblockRebind;
  const rebindStarted=new Promise(r=>{rebindStartedResolve=r;});
  const rebindGate=new Promise(r=>{unblockRebind=r;});
  const router2=new HostRouter({
    codexFactory:()=>{
      const n=++codexNum;
      return Object.assign(new EventEmitter(),{
        async initialize(){
          if(n===2){rebindStartedResolve();await rebindGate;}
          this.account={type:'chatgpt'};return this;
        },
        async close(){
          if(n===1)return {confirmed:true};
          closeCalls++;
          return {confirmed:confirmSecond};
        }
      });
    },
    claudeFactory:()=>Object.assign(new EventEmitter(),{async initialize(){return this;},async close(){return {confirmed:true};}})
  });
  await router2.initialize({backends:['codex']});
  router2.codex.emit('disconnect',new Error('dropped'));
  await tick();
  const ensureP=router2.ensureHost('codex');
  await rebindStarted;
  const closeFirstP=router2.close();
  unblockRebind();
  await assert.rejects(ensureP,e=>e.code==='HOST_CLOSED');
  const rFirst=await closeFirstP;
  assert.equal(rFirst.confirmed,false,'unconfirmed in-flight ensureHost close must cause router.close() to report confirmed:false');
  assert.equal(router2.retiredHosts.size,1,'unconfirmed in-flight host must be retained in retiredHosts');
  assert.equal(closeCalls,1,'must not double-close in the same close cycle');

  // Follow-up retry once process exits confirms and clears retiredHosts
  confirmSecond=true;
  const rRetry=await router2.close();
  assert.equal(rRetry.confirmed,true,'follow-up router.close() must retry retiredHosts and confirm');
  assert.equal(router2.retiredHosts.size,0);
  assert.equal(closeCalls,2);
});

// -----------------------------------------------------------------------------
// Wave 4 P1 (27929fad): Retryable close() after deadline timeout across CodexClient, ClaudeHost/Thread, and AcpHost/Thread
// -----------------------------------------------------------------------------
test('27929fad: timed-out backend close() clears cached promise, retains unconfirmed threads, and succeeds on retry across Codex, Claude, and ACP',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w4-retry-close-'));
  const stubbornScript=path.join(dir,'stubborn.mjs');
  writeFileSync(stubbornScript,'setInterval(()=>{},1000);\n');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));

  // 1. CodexClient.close(): first call times out unconfirmed, clears closePromise, second call immediately kills & confirms!
  const codexProc=spawn(process.execPath,[stubbornScript],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  t.after(()=>{try{codexProc.kill('SIGKILL');}catch{}});
  const codex=Object.assign(Object.create(CodexClient.prototype),{
    proc:codexProc,closing:false,closed:false,closePromise:null,closeAttempted:false,closeForceMs:4000,closeDeadlineMs:80
  });
  const c1=await codex.close();
  assert.equal(c1.confirmed,false,'initial short-deadline close must time out unconfirmed');
  assert.equal(codex.closePromise,null,'unconfirmed timeout must NOT remain permanently cached on closePromise');
  assert.equal(alive(codexProc.pid),true);
  const c2=await codex.close({deadlineMs:5000});
  assert.equal(c2.confirmed,true,'follow-up CodexClient.close() must re-signal termination and confirm');
  assert.equal(alive(codexProc.pid),false,'Codex process must be dead after retry close');

  // 2. ClaudeHost / ClaudeThread: first close times out unconfirmed, RETAINS thread in host.threads, second close kills & confirms!
  const claudeHost=await new ClaudeHost({exe:process.execPath,exeArgs:[stubbornScript],closeForceMs:4000,closeDeadlineMs:80}).initialize();
  t.after(async()=>{claudeHost.closeDeadlineMs=5000;await claudeHost.close();});
  const ct=await claudeHost.thread(opus,'sys');
  const claudePid=claudeHost.threads.get(ct.threadId).proc.pid;
  assert.equal(alive(claudePid),true);
  const cl1=await claudeHost.close();
  assert.equal(cl1.confirmed,false);
  assert.equal(claudeHost.threads.size,1,'ClaudeHost.close() must retain unconfirmed threads instead of deleting them');
  claudeHost.closeDeadlineMs=5000;
  const cl2=await claudeHost.close();
  assert.equal(cl2.confirmed,true,'follow-up ClaudeHost.close() must retry retained thread and confirm');
  assert.equal(claudeHost.threads.size,0);
  assert.equal(alive(claudePid),false);

  // 3. AcpHost / AcpThread: first close times out unconfirmed, RETAINS thread in host.threads, second close kills & confirms!
  const acpHost=await new AcpHost({
    commands:{devin:{command:process.execPath,args:[fakeAcp]}},
    env:{...process.env,FAKE_ACP_STUBBORN:'1'},
    cwd:dir,closeForceMs:4000,closeDeadlineMs:80
  }).initialize();
  t.after(async()=>{acpHost.closeDeadlineMs=5000;await acpHost.close();});
  const at=await acpHost.thread({backend:'devin',modelId:'swe-2',speedId:'standard',reasoning:'default'},'sys');
  const acpPid=acpHost.threads.get(at.threadId).proc.pid;
  assert.equal(alive(acpPid),true);
  const ac1=await acpHost.close();
  assert.equal(ac1.confirmed,false);
  assert.equal(acpHost.threads.size,1,'AcpHost.close() must retain unconfirmed threads');
  acpHost.closeDeadlineMs=5000;
  const ac2=await acpHost.close();
  assert.equal(ac2.confirmed,true,'follow-up AcpHost.close() must retry retained thread and confirm');
  assert.equal(acpHost.threads.size,0);
  assert.equal(alive(acpPid),false);
});

// -----------------------------------------------------------------------------
// Wave 4 P1 (27929fad): Runtime admission fences + MCP ordered shutdown
// -----------------------------------------------------------------------------
test('27929fad: Runtime rejects start, recover_recording, evidence, and catalog once shutdown begins and mcp.mjs drains web and requests before runtime.close and store.close',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w4-rt-gate-'));
  const store=new Store(dir);
  let unblockClose;
  const closeGate=new Promise(r=>{unblockClose=r;});
  class SlowCloseHost extends EventEmitter{
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true,backends:[],models:[]};}
    async thread(choice){return {threadId:'sc-t',model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};}
    async request(method){
      if(method==='turn/interrupt')return {};
      return {turn:{id:'sc-turn',status:'inProgress'}};
    }
    async close(){await closeGate;return {confirmed:true};}
  }
  const runtime=new Runtime(store,{clientFactory:()=>new SlowCloseHost()});
  t.after(async()=>{unblockClose?.();await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  const id1=store.prepare({goal:'Active run during close',context:'ctx',requestId:'w4-gate-1'});
  const id2=store.prepare({goal:'Late start during close',context:'ctx',requestId:'w4-gate-2'});
  runtime.start(id1,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],continuous:true});
  await until(()=>runtime.status(id1).state==='running');

  // Start Runtime.close() (now blocked in SlowCloseHost.close())
  const closeP1=runtime.close();
  const closeP2=runtime.close();
  assert.equal(closeP1,closeP2,'Runtime.close() must be idempotent');
  assert.equal(runtime.closing,true);

  // Negative controls while closing: start(), control('recover_recording'), catalog(), and evidence() MUST fail closed immediately!
  assert.throws(()=>runtime.start(id2,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:1,maxMinutes:1}),e=>e.code==='RUNTIME_CLOSED');
  assert.equal(store.run(id2),null,'rejected start during close must not reserve a run in SQLite');
  await assert.rejects(runtime.control(id1,'recover_recording'),e=>e.code==='RUNTIME_CLOSED');
  await assert.rejects(runtime.catalog(),e=>e.code==='RUNTIME_CLOSED');
  assert.throws(()=>runtime.evidence(id1,{requestId:'ev-late',expectedInputRevision:1,text:'x',provenance:'p',sourceRevision:'r',observedAt:'2026-12-18T10:00:00Z',status:'observed'}),e=>e.code==='RUNTIME_CLOSED');

  unblockClose();
  await closeP1;
  assert.equal(runtime.closed,true);
  // Still closed after shutdown finishes
  assert.throws(()=>runtime.start(id2,{thinkers:[{modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:1,maxMinutes:1}),e=>e.code==='RUNTIME_CLOSED');
  await assert.rejects(runtime.catalog(),e=>e.code==='RUNTIME_CLOSED');

  // Verify mcp.mjs shutdown ordering in real child process under in-flight request + immediate EOF
  const mcpDir=path.join(dir,'mcp-shutdown');
  const mcpPath=fileURLToPath(new URL('../native/mcp.mjs',import.meta.url));
  const {readFileSync}=await import('node:fs');
  const mcpSrc=readFileSync(mcpPath,'utf8');
  const closeFn=mcpSrc.slice(mcpSrc.indexOf('function close()'));
  assert.ok(closeFn.indexOf('activeRuntime.close()')<closeFn.indexOf('Promise.allSettled')&&closeFn.indexOf('activeWeb.close()')<closeFn.indexOf('Promise.allSettled')&&closeFn.indexOf('Promise.allSettled')<closeFn.indexOf('activeStore.close()'),'mcp.mjs close() must initiate runtime.close and web.close before draining requests, and close SQLite last');

  const cp=spawn(process.execPath,[mcpPath],{env:{...process.env,GOAL_LOOP_DATA:mcpDir},windowsHide:true,stdio:['pipe','pipe','pipe']});
  let stderr='';cp.stderr.on('data',c=>{stderr+=c.toString('utf8');});
  cp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{}})+'\n');
  cp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'goal_loop_start',arguments:{requestId:'mcp-sd-1',goal:'Shutdown ordering test',configuration:{thinkers:[{backend:'openai:nonexistent-sd',modelId:'m'}],maxRounds:1,maxMinutes:1}}}})+'\n');
  cp.stdin.end();
  const code=await new Promise(r=>cp.once('close',r));
  assert.equal(code,0,'MCP process must exit cleanly (0) without SQLite teardown race: '+stderr);
  assert.doesNotMatch(stderr,/database is not open|ERR_SQLITE/i);
});

// -----------------------------------------------------------------------------
// Wave 4 P1 (27929fad): checkCodexPlan() enforces rateLimitReachedType on boot and replacement rebind
// -----------------------------------------------------------------------------
test('27929fad: checkCodexPlan rejects boot and replacement Codex rebind when rateLimitReachedType is truthy and allowCredits is false',async t=>{
  // 1. Initial boot negative control: usedPercent=35 (<100), ordinaryUsageAllowed=true, rateLimitReachedType='weekly'
  const dir1=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w4-codex-boot-'));
  const store1=new Store(dir1);
  let bootTurns=0;
  class BootRateLimitedCodex extends EventEmitter{
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {source:'fake codex',capabilities:{},models:[{id:'gpt-6-astra',speeds:[{id:'priority'}],efforts:['max']}]};}
    async rateLimits(){return {rateLimits:{limitId:'codex',primary:{usedPercent:35},rateLimitReachedType:'weekly'},ordinaryUsageAllowed:true};}
    async thread(choice){return {threadId:'bl-1',model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};}
    async request(method){
      if(method==='turn/interrupt')return {};
      bootTurns++;
      return {turn:{id:'bl-t',status:'inProgress'}};
    }
    async close(){return {confirmed:true};}
  }
  const rt1=new Runtime(store1,{clientFactory:()=>new BootRateLimitedCodex()});
  let rt1Ok=null;
  const sid1=store1.prepare({goal:'Block boot on rateLimitReachedType',context:'ctx',requestId:'w4-rl-boot'});
  t.after(async()=>{if(rt1Ok)await rt1Ok.close();await rt1.close();store1.close();rmSync(dir1,{recursive:true,force:true});});

  rt1.start(sid1,{thinkers:[{backend:'codex',modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:1,maxMinutes:1,allowCredits:false});
  await rt1.runs.get(sid1).task;
  const st1=rt1.status(sid1);
  assert.equal(st1.state,'failed');
  assert.match(st1.run.error||'',/usage limit reached|purchased credits/i);
  assert.equal(bootTurns,0,'boot with rateLimitReachedType and allowCredits=false must NEVER reach turn/start');

  // Positive control: allowCredits: true permits boot even with rateLimitReachedType
  const sid1Ok=store1.prepare({goal:'Allow boot when allowCredits is true',context:'ctx',requestId:'w4-rl-boot-ok'});
  let okTurns=0;
  class BootAllowedCodex extends EventEmitter{
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    async rateLimits(){return {rateLimits:{limitId:'codex',primary:{usedPercent:35},rateLimitReachedType:'weekly'},ordinaryUsageAllowed:true};}
    async thread(choice){return {threadId:'bla-'+Math.random(),model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      okTurns++;
      const turnId='bla-t-'+okTurns;
      setImmediate(()=>{
        const text=p.outputSchema?JSON.stringify({markdown:'## OK',feedback:{findings:[],questions:[],nextDirections:[]}}):'Allowed.\n<!-- loop:complete -->';
        this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text}}});
        this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
      });
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async close(){return {confirmed:true};}
  }
  rt1Ok=new Runtime(store1,{clientFactory:()=>new BootAllowedCodex()});
  rt1Ok.start(sid1Ok,{thinkers:[{backend:'codex',modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:1,maxMinutes:1,allowCredits:true});
  await rt1Ok.runs.get(sid1Ok).task;
  assert.ok(okTurns>=1,'allowCredits:true must permit Codex turn despite rateLimitReachedType');

  // 2. Replacement rebind negative control: Instance #1 healthy -> disconnects -> Instance #2 has usedPercent=20 + rateLimitReachedType='five_hour'
  const dir2=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w4-codex-rebind-rl-'));
  const store2=new Store(dir2);
  let codexCount=0,rebindTurns=0;
  class RebindRateLimitedCodex extends EventEmitter{
    constructor(){super();this.n=++codexCount;this.closed=false;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {source:'fake codex',capabilities:{},models:[{id:'gpt-6.1-terra',speeds:[{id:'priority'}],efforts:['max']}]};}
    async thread(choice){
      if(this.closed)throw new Error('Codex host is disconnected');
      return {threadId:`rlr-${this.n}-${Math.random()}`,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};
    }
    async request(method){
      if(this.closed)throw new Error('Codex host is disconnected');
      if(method==='account/rateLimits/read'){
        if(this.n===1)return {rateLimits:{limitId:'codex',primary:{usedPercent:10}},ordinaryUsageAllowed:true};
        return {rateLimitsByLimitId:{codex:{limitId:'codex',primary:{usedPercent:20},rateLimitReachedType:'five_hour'}},ordinaryUsageAllowed:true};
      }
      if(method==='turn/interrupt')return {};
      if(this.n===1){
        setImmediate(()=>{this.closed=true;this.emit('disconnect',new Error('Codex dropped'));});
        return {turn:{id:'rlr-t1',status:'inProgress'}};
      }
      rebindTurns++;
      throw new Error('turn/start must NEVER be called on rate-limited replacement Codex host');
    }
    async release(){}
    async close(){this.closed=true;return {confirmed:true};}
  }
  const rt2=new Runtime(store2,{
    clientFactory:o=>new HostRouter({
      ...o,
      codexFactory:()=>new RebindRateLimitedCodex(),
      claudeFactory:o2=>new ClaudeHost({...o2,exe:process.execPath,exeArgs:[fakeClaude]})
    })
  });
  const sid2=store2.prepare({goal:'Block replacement rebind on rateLimitReachedType',context:'ctx',requestId:'w4-rl-rebind'});
  t.after(async()=>{await rt2.close();store2.close();rmSync(dir2,{recursive:true,force:true});});

  rt2.start(sid2,{thinkers:[opus],tracker:terra,verifier:terra,continuous:true,allowCredits:false,recorderRetries:1});
  await untilReal(()=>codexCount>=2&&rt2.status(sid2).run?.recorder?.status==='blocked');
  assert.match(rt2.status(sid2).run.recorder.error||'',/usage limit reached|purchased credits/i);
  assert.equal(rebindTurns,0,'rate-limited replacement Codex host must NEVER reach turn/start');
  await rt2.control(sid2,'stop');
});

// -----------------------------------------------------------------------------
// Devin Review PR #8: Stopping during unanswered startup RPC closes initializing host immediately
// -----------------------------------------------------------------------------
test('27929fad: stopping during an unanswered startup RPC immediately closes initializing host and confirms exit within runtime deadline',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w4-stop-init-'));
  const store=new Store(dir);
  let closeCalls=0,initStartedResolve;
  const initStarted=new Promise(r=>{initStartedResolve=r;});
  class HangingStartupCodex extends EventEmitter{
    constructor(){super();this.closed=false;this.rejectInit=null;}
    initialize(){
      initStartedResolve();
      return new Promise((_resolve,reject)=>{this.rejectInit=reject;});
    }
    async close(){
      closeCalls++;
      this.closed=true;
      // Closing the underlying process immediately aborts the pending 20s startup RPC
      this.rejectInit?.(Object.assign(new Error('Codex host closed during startup'),{code:'HOST_CLOSED'}));
      return {confirmed:true};
    }
  }
  const runtime=new Runtime(store,{
    clientFactory:o=>new HostRouter({...o,codexFactory:()=>new HangingStartupCodex()})
  });
  const id=store.prepare({goal:'Stop cleanly during slow Codex startup RPC',context:'ctx',requestId:'w4-stop-init'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[{backend:'codex',modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:1,maxMinutes:1});
  await initStarted;
  const t0=Date.now();
  await runtime.control(id,'stop');
  await runtime.runs.get(id).task;
  const elapsed=Date.now()-t0;
  const st=runtime.status(id);
  assert.ok(elapsed<2000,'stop during hanging startup RPC must confirm immediately without waiting for 20s RPC timeout (took '+elapsed+'ms)');
  assert.equal(st.run.termination.status,'confirmed','stopping during startup must confirm host termination so future recovery is unblocked');
  assert.equal(closeCalls,1,'concurrent router close and initialize catch must deduplicate host.close()');
});
