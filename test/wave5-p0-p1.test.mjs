import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {Store} from '../native/store.mjs';
import {Runtime} from '../native/runtime.mjs';
import {HostRouter} from '../native/router.mjs';
import {ClaudeHost} from '../native/claude.mjs';
import {serve} from '../native/server.mjs';
import {startMcpServer} from '../native/mcp.mjs';
import {thinkerInstructions,trackerSchema} from '../native/feedback.mjs';

const fakeClaude=fileURLToPath(new URL('./fake-claude.mjs',import.meta.url));
const opus={backend:'claude',modelId:'claude-opus-5-5',speedId:'standard',reasoning:'max'};
const sonnet={backend:'claude',modelId:'claude-sonnet-5-5',speedId:'standard',reasoning:'medium'};
const astra={backend:'codex',modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'};
const terra={backend:'codex',modelId:'gpt-6.1-terra',speedId:'priority',reasoning:'max'};
const tick=()=>new Promise(r=>setImmediate(r));

async function until(pred,limit=600){
  for(let n=0;n<limit;n++){const v=pred();if(v)return v;await tick();}
  throw new Error('Timed out waiting for condition');
}
async function untilReal(pred,timeoutMs=10000){
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline){const v=pred();if(v)return v;await new Promise(r=>setTimeout(r,10));}
  throw new Error('Timed out waiting for real-process condition');
}
function alive(pid){
  try{process.kill(pid,0);return true;}catch(e){return e?.code==='EPERM';}
}
const limits=used=>({
  rateLimits:{limitId:'codex',primary:{usedPercent:used,windowDurationMins:10080}},
  rateLimitsByLimitId:{codex:{limitId:'codex',primary:{usedPercent:used,windowDurationMins:10080}}},
  ordinaryUsageAllowed:used<100
});
const ev=(extra={})=>({
  requestId:'ev-'+Math.random(),
  expectedInputRevision:1,
  text:'Measured latency is 42ms.',
  provenance:'bench-run',
  sourceRevision:'rev-1',
  observedAt:'2026-12-20T06:00:00Z',
  status:'observed',
  ...extra
});

// =============================================================================
// Insight 1 [P0] d5e41390-b505-4e29-88fc-631bc6857541
// Resuming usage-paused runs disables billing caps and verifier
// =============================================================================
test('d5e41390 [P0]: resuming usage-paused Codex run rechecks plan headroom, clears usageGuard, re-arms verifier, re-pause, and 100% credit stop',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w5-usage-'));
  const store=new Store(dir);
  let planResponse=limits(30),planFails=false,host;
  const verifiedClaimIds=[];
  class UsageHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async rateLimits(){
      if(planFails)throw new Error('meter unavailable');
      return planResponse;
    }
    async thread(choice){
      const a={threadId:'u-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};
      this.threads.push(a);
      return a;
    }
    async request(method,p){
      if(method==='turn/interrupt'){
        const open=this.turns.find(x=>x.id===p.turnId&&!x.done);
        if(open)this.complete(open,null,'interrupted');
        return {};
      }
      const turn={id:'ut-'+this.turns.length,p,done:false,isThinker:!p.outputSchema,isTracker:Boolean(p.outputSchema?.properties?.markdown),isVerifier:Boolean(p.outputSchema?.properties?.verdicts)};
      this.turns.push(turn);
      if(turn.isVerifier){
        setImmediate(()=>{
          if(this.closed||turn.done)return;
          const claims=JSON.parse(p.input[0].text.split('Findings to verify (reference data):\n')[1].split('\n\nCited verbatim sources')[0]);
          verifiedClaimIds.push(...claims.map(c=>c.claimId));
          this.complete(turn,JSON.stringify({verdicts:claims.map(c=>({claimId:c.claimId,verdict:'supported',rationale:'Verified '+c.claimId}))}));
        });
      }
      return {turn:{id:turn.id,status:'inProgress'}};
    }
    complete(turn,text,status='completed',usage){
      if(turn.done)return;
      turn.done=true;
      if(text!==null)this.emit('notification',{method:'item/completed',params:{threadId:turn.p.threadId,turnId:turn.id,item:{type:'agentMessage',id:turn.id+'-i',text}}});
      if(usage)this.emit('notification',{method:'thread/tokenUsage/updated',params:{threadId:turn.p.threadId,turnId:turn.id,tokenUsage:{last:usage}}});
      this.emit('notification',{method:'turn/completed',params:{threadId:turn.p.threadId,turn:{id:turn.id,status}}});
    }
    emitRate(used,limitId='codex',extra={}){
      this.emit('notification',{method:'account/rateLimits/updated',params:{rateLimits:{limitId,primary:{usedPercent:used},...extra}}});
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  const runtime=new Runtime(store,{clientFactory:()=>new UsageHost()});
  const id=store.prepare({goal:'Ensure usage pause resume rechecks headroom and re-arms billing caps and verifier',context:'ctx',requestId:'w5-u1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[astra],tracker:terra,verifier:terra,continuous:true,maxUsagePercent:80,allowCredits:false});
  const run=runtime.runs.get(id);
  const t1=await until(()=>host?.turns.find(x=>x.isThinker));
  host.complete(t1,'Round 1 finding.\n<!-- loop:continue -->');
  const tk1=await until(()=>host.turns.find(x=>x.isTracker));
  const t2=await until(()=>host.turns.filter(x=>x.isThinker)[1]);

  // Trigger usage_limit_guard pause at 85% >= maxUsagePercent 80%
  planResponse=limits(85);
  host.emitRate(85);
  host.complete(t2,'Round 2 finding.\n<!-- loop:continue -->');
  await until(()=>runtime.status(id).state==='paused'&&runtime.status(id).run.reason==='usage_limit_guard');
  assert.equal(run.usageGuard,'pause');

  // Tracker finishes recording while paused under usageGuard -> verifier MUST skip while paused!
  const srcs=store.sources(id);
  host.complete(tk1,JSON.stringify({
    markdown:'## Rev 1',
    feedback:{findings:[{id:'claim-during-pause',kind:'new',summary:'Recorded while usage-paused.',sourceIds:[srcs[0].uid],evidenceIds:[]}],questions:[],nextDirections:[]}
  }));
  await until(()=>store.latest(id));
  for(let i=0;i<20;i++)await tick();
  assert.equal(verifiedClaimIds.length,0,'verifier must stay paused while usageGuard is pause');

  // Negative control 1: resume while Codex still at 85% (>= maxUsagePercent 80%) MUST fail closed
  await assert.rejects(runtime.control(id,'resume'),/at or above maxUsagePercent 80/);
  assert.equal(runtime.status(id).state,'paused');
  assert.equal(run.usageGuard,'pause');
  assert.equal(host.turns.filter(x=>x.isThinker).length,2,'no thinker turn admitted while still above maxUsagePercent');

  // Negative control 2: resume while Codex at 100% exhausted MUST fail closed
  planResponse=limits(100);
  await assert.rejects(runtime.control(id,'resume'),/usage limit reached|purchased credits/i);
  assert.equal(runtime.status(id).state,'paused');
  assert.equal(host.turns.filter(x=>x.isThinker).length,2);

  // Negative control 3: resume while plan meter is unreadable MUST fail closed when allowCredits is false
  planFails=true;
  await assert.rejects(runtime.control(id,'resume'),/Could not read Codex plan usage/);
  assert.equal(runtime.status(id).state,'paused');
  assert.equal(host.turns.filter(x=>x.isThinker).length,2);
  planFails=false;

  // Positive resume: window resets to 20% -> resume succeeds, clears usageGuard, wakes thinkers, AND verifies claim-during-pause!
  planResponse=limits(20);
  await runtime.control(id,'resume');
  assert.equal(runtime.status(id).state,'running');
  assert.equal(runtime.status(id).run.reason,null);
  assert.equal(run.usageGuard,null);
  assert.equal(run.metrics.usagePercent,20);
  await until(()=>verifiedClaimIds.includes('claim-during-pause'));
  assert.equal(store.latestVerifications(id)[0]?.verdict,'supported','verifier must resume and verify skipped findings after resume');

  // Verify re-pause works again after resuming!
  const t3=await until(()=>host.turns.filter(x=>x.isThinker)[2]);
  planResponse=limits(84);
  host.emitRate(84);
  host.complete(t3,'Round 3.\n<!-- loop:continue -->');
  await until(()=>runtime.status(id).state==='paused'&&runtime.status(id).run.reason==='usage_limit_guard');
  assert.equal(run.usageGuard,'pause');

  // Reset to 25% and resume again, then verify 100% Codex exhaustion STOPS the run (credit stop re-armed!)
  planResponse=limits(25);
  await runtime.control(id,'resume');
  await until(()=>host.turns.filter(x=>x.isThinker)[3]);
  host.emitRate(100);
  await until(()=>runtime.status(id).state==='stopped');
  await run.task;
  assert.equal(runtime.status(id).run.reason,'usage_limit_reached');
  const guardAudits=store.db.prepare("SELECT data FROM audit WHERE session_id=? AND type='usage_guard'").all(id).map(r=>JSON.parse(r.data));
  assert.deepEqual(guardAudits.map(g=>g.action),['pause','pause','stop']);
});

test('d5e41390 [P0]: token budget and 100% credit stop enforce both during usageGuard=pause and after resume (Codex and Claude)',async t=>{
  // Case A: After resuming usage-paused Codex run, crossing maxTokens stops the run
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w5-tok-'));
  const store=new Store(dir);
  let plan=limits(20),host;
  class TokenHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async rateLimits(){return plan;}
    async thread(choice){const a={threadId:'tk-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt'){
        const open=this.turns.find(x=>x.id===p.turnId&&!x.done);
        if(open)this.complete(open,null,'interrupted');
        return {};
      }
      const turn={id:'tkt-'+this.turns.length,p,done:false,isThinker:!p.outputSchema};
      this.turns.push(turn);
      return {turn:{id:turn.id,status:'inProgress'}};
    }
    complete(turn,text,status='completed',usage){
      if(turn.done)return;
      turn.done=true;
      if(text!==null)this.emit('notification',{method:'item/completed',params:{threadId:turn.p.threadId,turnId:turn.id,item:{type:'agentMessage',id:turn.id+'-i',text}}});
      if(usage)this.emit('notification',{method:'thread/tokenUsage/updated',params:{threadId:turn.p.threadId,turnId:turn.id,tokenUsage:{last:usage}}});
      this.emit('notification',{method:'turn/completed',params:{threadId:turn.p.threadId,turn:{id:turn.id,status}}});
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  const rt=new Runtime(store,{clientFactory:()=>new TokenHost()});
  let rtClaude=null;
  t.after(async()=>{if(rtClaude)await rtClaude.close();await rt.close();store.close();rmSync(dir,{recursive:true,force:true});});

  const id1=store.prepare({goal:'Token cap after usage resume',context:'ctx',requestId:'w5-tok-1'});
  rt.start(id1,{thinkers:[astra],tracker:terra,continuous:true,maxUsagePercent:80,maxTokens:10000});
  const t1=await until(()=>host.turns.find(x=>x.isThinker));
  plan=limits(85);
  host.emit('notification',{method:'account/rateLimits/updated',params:{rateLimits:{limitId:'codex',primary:{usedPercent:85}}}});
  host.complete(t1,'Round 1.\n<!-- loop:continue -->','completed',{inputTokens:4000,outputTokens:500});
  await until(()=>rt.status(id1).state==='paused'&&rt.status(id1).run.reason==='usage_limit_guard');

  // Reset headroom and resume; round 2 pushes total tokens over 10000 -> MUST stop with token_budget!
  plan=limits(15);
  await rt.control(id1,'resume');
  const t2=await until(()=>host.turns.filter(x=>x.isThinker)[1]);
  host.complete(t2,'Round 2.\n<!-- loop:continue -->','completed',{inputTokens:5500,outputTokens:500});
  await until(()=>rt.status(id1).state==='stopped');
  await rt.runs.get(id1).task;
  assert.equal(rt.status(id1).run.reason,'token_budget');

  // Case B: Escalation DURING usageGuard === 'pause' (before resume): 100% exhaustion stops immediately!
  const id2=store.prepare({goal:'Escalate pause to stop at 100%',context:'ctx',requestId:'w5-tok-2'});
  plan=limits(20);
  rt.start(id2,{thinkers:[astra],tracker:terra,continuous:true,maxUsagePercent:80,allowCredits:false});
  const h2=host;
  const b1=await until(()=>h2.turns.find(x=>x.isThinker));
  h2.emit('notification',{method:'account/rateLimits/updated',params:{rateLimits:{limitId:'codex',primary:{usedPercent:85}}}});
  await until(()=>rt.status(id2).state==='pausing');
  assert.equal(rt.runs.get(id2).usageGuard,'pause');
  // While still pausing with usageGuard='pause', 100% arrives -> MUST immediately escalate to stop!
  h2.emit('notification',{method:'account/rateLimits/updated',params:{rateLimits:{limitId:'codex',primary:{usedPercent:100}}}});
  await until(()=>rt.status(id2).state==='stopped');
  await rt.runs.get(id2).task;
  assert.equal(rt.status(id2).run.reason,'usage_limit_reached');

  // Case C: Escalation DURING usageGuard === 'pause': late token usage crossing maxTokens stops immediately!
  const id3=store.prepare({goal:'Escalate pause to stop on maxTokens',context:'ctx',requestId:'w5-tok-3'});
  plan=limits(20);
  rt.start(id3,{thinkers:[astra],tracker:terra,continuous:true,maxUsagePercent:80,maxTokens:10000});
  const h3=host;
  const c1=await until(()=>h3.turns.find(x=>x.isThinker));
  h3.emit('notification',{method:'account/rateLimits/updated',params:{rateLimits:{limitId:'codex',primary:{usedPercent:85}}}});
  await until(()=>rt.status(id3).state==='pausing');
  h3.complete(c1,'Huge turn.\n<!-- loop:continue -->','completed',{inputTokens:9500,outputTokens:1000});
  await until(()=>rt.status(id3).state==='stopped');
  await rt.runs.get(id3).task;
  assert.equal(rt.status(id3).run.reason,'token_budget');

  // Case D: Claude-only run (no rateLimits() RPC): usage pause -> resume -> overage stops run!
  let claudeHost;
  class NoMeterClaudeHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];claudeHost=this;}
    async initialize(){this.account={type:'claude-code subscription'};return this;}
    validate(){}
    async thread(choice){const a={threadId:'cl-'+this.threads.length,model:choice.modelId,modelProvider:'anthropic',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt'){
        const open=this.turns.find(x=>x.id===p.turnId&&!x.done);
        if(open)this.complete(open,null,'interrupted');
        return {};
      }
      const turn={id:'clt-'+this.turns.length,p,done:false,isThinker:!p.outputSchema};
      this.turns.push(turn);
      return {turn:{id:turn.id,status:'inProgress'}};
    }
    complete(turn,text,status='completed'){
      if(turn.done)return;
      turn.done=true;
      if(text!==null)this.emit('notification',{method:'item/completed',params:{threadId:turn.p.threadId,turnId:turn.id,item:{type:'agentMessage',id:turn.id+'-i',text}}});
      this.emit('notification',{method:'turn/completed',params:{threadId:turn.p.threadId,turn:{id:turn.id,status}}});
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  rtClaude=new Runtime(store,{clientFactory:()=>new NoMeterClaudeHost()});
  const id4=store.prepare({goal:'Claude usage pause resume then overage stop',context:'ctx',requestId:'w5-tok-4'});
  rtClaude.start(id4,{thinkers:[opus],tracker:sonnet,continuous:true,maxUsagePercent:80,allowCredits:false});
  const d1=await until(()=>claudeHost.turns.find(x=>x.isThinker));
  claudeHost.emit('notification',{method:'account/rateLimits/updated',params:{rateLimits:{limitId:'claude:five_hour',primary:{usedPercent:86},rateLimitReachedType:null}}});
  claudeHost.complete(d1,'Claude round 1.\n<!-- loop:continue -->');
  await until(()=>rtClaude.status(id4).state==='paused'&&rtClaude.status(id4).run.reason==='usage_limit_guard');
  await rtClaude.control(id4,'resume');
  assert.equal(rtClaude.status(id4).state,'running');
  assert.equal(rtClaude.runs.get(id4).usageGuard,null);
  await until(()=>claudeHost.turns.filter(x=>x.isThinker)[1]);
  // Unrelated 30% update must NOT re-pause from stale 86%
  claudeHost.emit('notification',{method:'account/rateLimits/updated',params:{rateLimits:{limitId:'claude:seven_day',primary:{usedPercent:30},rateLimitReachedType:null}}});
  await tick();
  assert.equal(rtClaude.status(id4).state,'running','stale pre-pause Claude limit must not re-trip after resume');
  // Paid overage after resume MUST immediately stop!
  claudeHost.emit('notification',{method:'account/rateLimits/updated',params:{rateLimits:{limitId:'claude:five_hour',primary:{usedPercent:100},rateLimitReachedType:'overage'}}});
  await until(()=>rtClaude.status(id4).state==='stopped');
  await rtClaude.runs.get(id4).task;
  assert.equal(rtClaude.status(id4).run.reason,'usage_limit_reached');
});

// =============================================================================
// Insight 2 [P1] ed7dc376-7e26-4e9b-966b-5b8b36890b50
// Claude tool and billing boundaries fail open
// =============================================================================
test('ed7dc376 [P1]: failed Claude init on tracker/verifier emits forbiddenRequest, kills process, fails run with toolCalls>=1, and never retries',async t=>{
  for(const [mode,expectedPattern] of [
    ['apikey',/only the subscription login/i],
    ['exposedtools',/exposed tools/i],
    ['mcpservers',/MCP servers/i],
    ['mcpobject',/MCP servers/i],
  ]){
    const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),`adhd-w5-cl-${mode}-`));
    const store=new Store(dir);
    let claudeHost;
    const runtime=new Runtime(store,{
      clientFactory:o=>new HostRouter({
        ...o,
        codexFactory:()=>{throw new Error('no codex');},
        claudeFactory:o2=>{
          claudeHost=new ClaudeHost({...o2,exe:process.execPath,exeArgs:[fakeClaude],env:{...process.env,FAKE_CLAUDE_SCHEMA_MODE:mode}});
          return claudeHost;
        }
      })
    });
    t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

    const id=store.prepare({goal:`Fail closed on Claude tracker init ${mode}`,context:'ctx',requestId:`w5-cl-${mode}`});
    runtime.start(id,{thinkers:[opus],tracker:sonnet,maxRounds:2,maxMinutes:1,recorderRetries:2});
    await runtime.runs.get(id).task;
    const st=runtime.status(id);
    assert.equal(st.state,'failed',`${mode}: compromised tracker init must fail entire run, not finish completed`);
    assert.ok(st.run.toolCalls>=1,`${mode}: toolCalls must be >= 1`);
    assert.match(st.run.error||'',expectedPattern,`${mode}: error should report exact init violation`);
    assert.equal(st.run.recorder.retries,0,`${mode}: compromised tracker must NEVER be retried`);
    assert.equal(claudeHost.threads.size,0,`${mode}: compromised process must be terminated`);
  }

  // Compromised Claude VERIFIER (with clean thinker + clean tracker) MUST also fail the entire run with 0 retries!
  const dirV=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w5-cl-ver-'));
  const storeV=new Store(dirV);
  let verifierSpawns=0;
  class CleanThinkerTrackerHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=0;}
    async initialize(){this.account={type:'acp:devin'};return this;}
    validate(){}
    catalog(){return {source:'clean devin',capabilities:{},models:[{id:'swe-2',speeds:[{id:'standard'}],efforts:['default']}]};}
    async thread(choice){const a={threadId:'dv-'+this.threads.length,model:choice.modelId,modelProvider:'devin',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turnId='dvt-'+(++this.turns);
      setImmediate(()=>{
        if(this.closed)return;
        const srcs=storeV.sources(idV);
        const text=p.outputSchema
          ?JSON.stringify({markdown:'## Note',feedback:{findings:[{id:'f-v1',kind:'new',summary:'Claim to verify',sourceIds:srcs.length?[srcs[0].uid]:[],evidenceIds:[]}],questions:[],nextDirections:[]}})
          :'Clean thinker round.\n<!-- loop:complete -->';
        this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text}}});
        this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
      });
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async release(){}
    async close(){this.closed=true;return {confirmed:true};}
  }
  const rtV=new Runtime(storeV,{
    clientFactory:o=>new HostRouter({
      ...o,
      codexFactory:()=>{throw new Error('no codex');},
      claudeFactory:o2=>{
        const h=new ClaudeHost({...o2,exe:process.execPath,exeArgs:[fakeClaude],env:{...process.env,FAKE_CLAUDE_SCHEMA_MODE:'apikey'}});
        const origThread=h.thread.bind(h);
        h.thread=(...a)=>{verifierSpawns++;return origThread(...a);};
        return h;
      },
      factories:{devin:()=>new CleanThinkerTrackerHost()}
    })
  });
  const idV=storeV.prepare({goal:'Fail run if Claude verifier uses paid API key',context:'ctx',requestId:'w5-cl-ver'});
  t.after(async()=>{await rtV.close();storeV.close();rmSync(dirV,{recursive:true,force:true});});
  rtV.start(idV,{
    thinkers:[{backend:'devin',modelId:'swe-2',speedId:'standard',reasoning:'default'}],
    tracker:{backend:'devin',modelId:'swe-2',speedId:'standard',reasoning:'default'},
    verifier:sonnet,
    maxRounds:2,maxMinutes:1
  });
  await rtV.runs.get(idV).task;
  const stV=rtV.status(idV);
  assert.equal(stV.state,'failed','compromised Claude verifier must fail entire run instead of finishing completed');
  assert.ok(stV.run.toolCalls>=1);
  assert.match(stV.run.error||'',/only the subscription login/i);
  assert.equal(verifierSpawns,1,'compromised Claude verifier must never be retried or rotated');
});

test('ed7dc376 [P1]: non-streaming assistant tool_use, server_tool_use, and missing init fail closed; valid StructuredOutput and allowApiKey pass',async t=>{
  const setup=async(extraEnv={})=>{
    const host=await new ClaudeHost({exe:process.execPath,exeArgs:[fakeClaude],env:{...process.env,...extraEnv}}).initialize();
    const events=[],forbidden=[];
    host.on('notification',m=>events.push(m));
    host.on('forbiddenRequest',m=>forbidden.push(m));
    t.after(()=>host.close());
    const run=async(threadId,text,outputSchema)=>{
      const {turn}=await host.request('turn/start',{threadId,input:[{type:'text',text}],...(outputSchema?{outputSchema}:{})});
      for(let n=0;n<400;n++){
        const done=events.find(e=>e.method==='turn/completed'&&e.params.turn.id===turn.id);
        if(done)return {turn,done:done.params.turn,items:events.filter(e=>e.params.turnId===turn.id)};
        await new Promise(r=>setTimeout(r,10));
      }
      throw new Error('turn did not complete');
    };
    return {host,events,forbidden,run};
  };

  // 1. Thinker non-streaming assistant tool_use: emits forbiddenRequest, kills process, does NOT publish LEAKED-TEXT
  const s1=await setup();
  const th1=await s1.host.thread(opus,thinkerInstructions);
  const pid1=s1.host.threads.get(th1.threadId).proc.pid;
  const r1=await s1.run(th1.threadId,'[nonstreamtool]');
  assert.equal(r1.done.status,'failed');
  assert.equal(r1.done.threadClosed,true);
  assert.deepEqual(s1.forbidden.map(f=>f.method),['tool_use:Bash']);
  assert.equal(r1.items.filter(e=>e.method==='item/completed').length,0,'text in compromised assistant message must NEVER be published');
  await untilReal(()=>!alive(pid1));

  // 2. Structured-output tracker non-streaming assistant tool_use (Bash) & server_tool_use (web_search): both fail closed!
  const tr1=await s1.host.thread(sonnet,'tracker',undefined,{outputSchema:trackerSchema});
  const r2=await s1.run(tr1.threadId,'[nonstreamtool]',trackerSchema);
  assert.equal(r2.done.status,'failed');
  assert.equal(r2.done.threadClosed,true);
  assert.equal(s1.forbidden.at(-1)?.method,'tool_use:Bash');

  const tr2=await s1.host.thread(sonnet,'tracker',undefined,{outputSchema:trackerSchema});
  const r3=await s1.run(tr2.threadId,'[servertool]',trackerSchema);
  assert.equal(r3.done.status,'failed');
  assert.equal(r3.done.threadClosed,true);
  assert.equal(s1.forbidden.at(-1)?.method,'tool_use:web_search');

  // 3. Turn completing with ZERO init attestation fails closed!
  const thNoInit=await s1.host.thread(opus,thinkerInstructions);
  const rNoInit=await s1.run(thNoInit.threadId,'[noinit]');
  assert.equal(rNoInit.done.status,'failed');
  assert.equal(rNoInit.done.threadClosed,true);
  assert.equal(s1.forbidden.at(-1)?.method,'init:missing');

  // 4. Negative control: valid non-streaming assistant StructuredOutput tool_use succeeds with 0 forbiddenRequests!
  const trOk=await s1.host.thread(sonnet,'tracker',undefined,{outputSchema:trackerSchema});
  const beforeForbidden=s1.forbidden.length;
  const rOk=await s1.run(trOk.threadId,'[nonstream_valid_structured]',trackerSchema);
  assert.equal(rOk.done.status,'completed');
  assert.equal(s1.forbidden.length,beforeForbidden,'valid StructuredOutput tool_use must NOT trigger forbiddenRequest');
  assert.equal(JSON.parse(rOk.items.find(e=>e.method==='item/completed').params.item.text).markdown,'## Clean Non-Streaming Structured');

  // 5. Negative control: explicit GOAL_LOOP_CLAUDE_ALLOW_API_KEY=1 allows apiKeySource !== 'none'
  const sAllow=await setup({GOAL_LOOP_CLAUDE_ALLOW_API_KEY:'1'});
  const thAllow=await sAllow.host.thread(opus,thinkerInstructions);
  // [apikey] only sends init without result; verify no forbiddenRequest fired on init!
  await sAllow.host.request('turn/start',{threadId:thAllow.threadId,input:[{type:'text',text:'[apikey]'}]});
  await new Promise(r=>setTimeout(r,100));
  assert.equal(sAllow.forbidden.length,0,'GOAL_LOOP_CLAUDE_ALLOW_API_KEY=1 must permit API key source');
});

// =============================================================================
// Insight 3 [P1] 00eeca47-50c8-4be2-9f66-200c10ec50b3
// MCP shutdown deadlocks on hung catalog requests & catalogPromise forever cache
// =============================================================================
test('00eeca47 [P1]: hung MCP and HTTP catalog requests never deadlock shutdown, active runs stop immediately, mutations are fenced, and SQLite closes last',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w5-mcp-'));
  const store=new Store(dir);
  let catalogInits=0,catalogCloses=0,runHost=null,catalogInitializedResolve;
  const catalogInitialized=new Promise(r=>{catalogInitializedResolve=r;});
  class MixedHungCatalogHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];this.isRunHost=false;}
    async initialize(opts){
      if(!opts?.backends){
        // Catalog probe: hang initialize() FOREVER until closed!
        catalogInits++;
        catalogInitializedResolve?.();
        return new Promise(()=>{});
      }
      this.isRunHost=true;runHost=this;this.account={type:'chatgpt'};return this;
    }
    validate(){}
    catalog(){return {verified:true,backends:[],models:[]};}
    async thread(choice){const a={threadId:'m-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'mt-'+this.turns.length,p,done:false};
      this.turns.push(turn);
      return {turn:{id:turn.id,status:'inProgress'}};
    }
    async close(){
      if(!this.isRunHost)catalogCloses++;
      this.closed=true;
      return {confirmed:true};
    }
  }

  const runtime=new Runtime(store,{clientFactory:()=>new MixedHungCatalogHost()});
  const input=new PassThrough(),output=new PassThrough();
  const responses=[];
  let outBuf='';
  output.on('data',chunk=>{
    outBuf+=chunk.toString('utf8');
    for(let nl;(nl=outBuf.indexOf('\n'))>=0;){
      const line=outBuf.slice(0,nl);outBuf=outBuf.slice(nl+1);
      if(line.trim())responses.push(JSON.parse(line));
    }
  });
  const srv=await startMcpServer({store,runtime,input,output});
  t.after(async()=>{await srv.close();rmSync(dir,{recursive:true,force:true});});

  const sendMcp=msg=>input.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
  // 1. Start an active continuous run via MCP
  sendMcp({id:1,method:'tools/call',params:{name:'goal_loop_start',arguments:{requestId:'mcp-run-1',goal:'Must stop immediately when shutdown begins',configuration:{thinkers:[astra],tracker:terra,continuous:true}}}});
  const startResp=await untilReal(()=>responses.find(r=>r.id===1));
  const sessionId=startResp.result.structuredContent.id;
  await untilReal(()=>runHost?.turns.length>=1);
  assert.equal(runtime.status(sessionId).state,'running');

  // 2. Launch BOTH a hung MCP goal_loop_catalog AND a hung HTTP GET /api/runtime/catalog!
  sendMcp({id:2,method:'tools/call',params:{name:'goal_loop_catalog',arguments:{}}});
  const httpCatalogPromise=fetch(srv.web.origin+'/api/runtime/catalog').catch(e=>({aborted:true,error:e.message}));
  await catalogInitialized;
  assert.ok(catalogInits>=1,'hung catalog client started');
  assert.equal(srv.requests.size,1,'MCP catalog request is pending in requests set');

  // 3. Close MCP stdin (triggering shutdown!) and concurrently fire an HTTP mutation to verify fencing!
  const t0=Date.now();
  input.end();
  const lateStartPromise=fetch(srv.web.origin+'/api/runtime/start',{
    method:'POST',
    headers:{origin:srv.web.origin,'content-type':'application/json'},
    body:JSON.stringify({requestId:'late-mut',goal:'Must be fenced',configuration:{thinkers:[astra],maxRounds:1,maxMinutes:1}})
  }).catch(e=>({networkError:e.message}));

  const closeRes=await Promise.race([
    srv.close().then(()=>'closed'),
    new Promise(r=>setTimeout(()=>r('DEADLOCK'),4000))
  ]);
  const elapsed=Date.now()-t0;
  assert.equal(closeRes,'closed',`MCP shutdown deadlocked on hung catalog requests (elapsed ${elapsed}ms)`);
  assert.ok(elapsed<3000,`shutdown must complete promptly without waiting for hung catalog (${elapsed}ms)`);
  await Promise.allSettled([httpCatalogPromise,lateStartPromise]);

  // 4. Verify active run stopped, hung catalog clients closed once each, and SQLite closed cleanly with zero late mutations
  assert.equal(runHost.closed,true,'active run host must be closed during shutdown');
  assert.equal(catalogCloses,catalogInits,'every hung catalog client must be closed exactly once');
  const lateRes=await lateStartPromise;
  if(!lateRes.networkError)assert.ok(lateRes.status===503||lateRes.status===400,'late HTTP mutation must be fenced');

  const verifyStore=new Store(dir);
  try{
    assert.equal(verifyStore.run(sessionId).state,'stopped','active run must be durably stopped on shutdown');
    assert.equal(verifyStore.db.prepare('SELECT count(*) n FROM workspaces').get().n,1,'fenced late mutation must not persist workspace');
  }finally{verifyStore.close();}
});

test('00eeca47 [P1]: HTTP /api/runtime/catalog expires cached catalogPromise after TTL, coalesces in-flight calls, supports refresh=1, and recovers after error',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w5-cat-ttl-'));
  const store=new Store(dir);
  let fakeNow=0,catalogCalls=0,usageNow=15,endpoints=['local'],failNext=false,holdResolve=null;
  const runtime=new Runtime(store,{
    now:()=>fakeNow,
    clientFactory:()=>({
      async initialize(){
        catalogCalls++;
        if(holdResolve){await new Promise(r=>{holdResolve(r);});holdResolve=null;}
        if(failNext){failNext=false;throw new Error('temporary catalog glitch');}
      },
      catalog(){
        return {
          verified:true,
          source:'fake',
          backends:[{id:'codex',source:'fake'},...endpoints.map(n=>({id:'openai:'+n,source:'fake'}))],
          models:[{id:'gpt-6-astra',backend:'codex',efforts:['max'],speeds:[{id:'priority'}]}]
        };
      },
      async rateLimits(){return limits(usageNow);},
      async close(){return {confirmed:true};}
    })
  });
  const web=await serve(runtime,{catalogTtlMs:60000});
  t.after(async()=>{await web.close();await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  // 1. Initial read at t=0 (proving catalogAt=0 does not disable TTL!)
  const r1=await (await fetch(web.origin+'/api/runtime/catalog')).json();
  assert.equal(catalogCalls,1);
  assert.equal(r1.backends.find(b=>b.id==='codex').usage.usedPercent,15);
  assert.deepEqual(r1.backends.map(b=>b.id),['codex','openai:local']);

  // 2. Negative control: within TTL (t=30000), cache serves without hitting runtime.catalog() again
  fakeNow=30000;
  usageNow=77;endpoints=['local','openrouter'];
  const r2=await (await fetch(web.origin+'/api/runtime/catalog')).json();
  assert.equal(catalogCalls,1,'within TTL must reuse cached catalog');
  assert.equal(r2.backends.find(b=>b.id==='codex').usage.usedPercent,15);

  // 3. After TTL expires (t=60000), catalog refreshes plan usage and endpoints!
  fakeNow=60000;
  const r3=await (await fetch(web.origin+'/api/runtime/catalog')).json();
  assert.equal(catalogCalls,2,'expired TTL must refresh catalog');
  assert.equal(r3.backends.find(b=>b.id==='codex').usage.usedPercent,77);
  assert.deepEqual(r3.backends.map(b=>b.id),['codex','openai:local','openai:openrouter']);

  // 4. Explicit ?refresh=1 refreshes immediately even within TTL
  fakeNow=65000;
  usageNow=92;
  const r4=await (await fetch(web.origin+'/api/runtime/catalog?refresh=1')).json();
  assert.equal(catalogCalls,3);
  assert.equal(r4.backends.find(b=>b.id==='codex').usage.usedPercent,92);

  // 5. Concurrent requests during in-flight refresh coalesce into one runtime.catalog() call
  fakeNow=130000;
  let releaseInfl;
  holdResolve=r=>{releaseInfl=r;};
  const pA=fetch(web.origin+'/api/runtime/catalog').then(r=>r.json());
  const pB=fetch(web.origin+'/api/runtime/catalog').then(r=>r.json());
  await untilReal(()=>typeof releaseInfl==='function');
  usageNow=40;
  releaseInfl();
  const [cA,cB]=await Promise.all([pA,pB]);
  assert.equal(catalogCalls,4,'concurrent refreshes must coalesce');
  assert.equal(cA.backends.find(b=>b.id==='codex').usage.usedPercent,40);
  assert.equal(cB.backends.find(b=>b.id==='codex').usage.usedPercent,40);

  // 6. Failure clears cache so next call retries and succeeds
  fakeNow=200000;
  failNext=true;
  const errRes=await fetch(web.origin+'/api/runtime/catalog');
  assert.equal(errRes.status,400);
  usageNow=12;
  const okRes=await (await fetch(web.origin+'/api/runtime/catalog')).json();
  assert.equal(okRes.backends.find(b=>b.id==='codex').usage.usedPercent,12);
});

// =============================================================================
// Insight 4 [P1] a5a992e3-8cc2-49ff-8c54-df8eaeae76d9
// Continuous runs skip review and wedge recording recovery
// =============================================================================
test('a5a992e3 [P1]: continuous multi-thinker resume and new evidence clear peer completion claims so every thinker reviews before re-pausing',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w5-review-'));
  const store=new Store(dir);
  let host;
  class PeerReviewHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    async thread(choice){const a={threadId:'pr-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'prt-'+this.turns.length,p,done:false,isThinker:!p.outputSchema};
      this.turns.push(turn);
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
  const runtime=new Runtime(store,{clientFactory:()=>new PeerReviewHost()});
  const id=store.prepare({goal:'Verify all peer thinkers review new evidence and manual resume in continuous mode',context:'ctx',requestId:'w5-rev-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[astra,astra],tracker:terra,continuous:true,verifierEnabled:false});
  const run=runtime.runs.get(id);
  const byThread=tid=>host.turns.filter(x=>x.isThinker&&x.p.threadId===tid);
  const t1r1=await until(()=>host.turns.filter(x=>x.isThinker)[0]);
  const t2r1=await until(()=>host.turns.filter(x=>x.isThinker)[1]);
  const tid1=t1r1.p.threadId,tid2=t2r1.p.threadId;

  // Both thinkers claim complete twice -> pauses as objective_answered
  host.complete(t1r1,'T1 R1.\n<!-- loop:complete -->');
  host.complete(t2r1,'T2 R1.\n<!-- loop:complete -->');
  const t1r2=await until(()=>byThread(tid1)[1]);
  const t2r2=await until(()=>byThread(tid2)[1]);
  host.complete(t1r2,'T1 R2.\n<!-- loop:complete -->');
  host.complete(t2r2,'T2 R2.\n<!-- loop:complete -->');
  await until(()=>runtime.status(id).state==='paused'&&runtime.status(id).run.reason==='objective_answered');
  assert.equal(run.metrics.completeClaims,2);

  // Part A: New evidence auto-resumes -> ALL thinkers' claims reset; neither 1 turn nor 1 thinker alone may re-pause!
  const ev1=ev({requestId:'ev-rev-2',expectedInputRevision:1,text:'NEW_EVIDENCE_ALPHA: latency is 900ms'});
  const receipt1=runtime.evidence(id,ev1);
  assert.match(receipt1.notice,/resumed/i);
  await until(()=>runtime.status(id).state==='running');
  assert.equal(run.metrics.completeClaims,0);

  const t1r3=await until(()=>byThread(tid1)[2]);
  const t2r3=await until(()=>byThread(tid2)[2]);
  assert.match(t1r3.p.input[0].text,/NEW_EVIDENCE_ALPHA/);
  assert.match(t2r3.p.input[0].text,/NEW_EVIDENCE_ALPHA/);
  assert.doesNotMatch(t1r3.p.input[0].text,/marked the objective complete/,'T1 R3 must not inherit stale completion claim');
  assert.doesNotMatch(t2r3.p.input[0].text,/marked the objective complete/,'T2 R3 must not inherit stale completion claim');

  // T1 completes R3 (claims=1) AND R4 (review round, claims=2) while T2 has NOT even finished R3 yet!
  host.complete(t1r3,'T1 R3 checked evidence.\n<!-- loop:complete -->');
  const t1r4=await until(()=>byThread(tid1)[3]);
  assert.equal(runtime.status(id).state,'running','one turn on T1 must NOT re-pause');
  assert.match(t1r4.p.input[0].text,/marked the objective complete/,'T1 R4 is its fresh review round');
  host.complete(t1r4,'T1 R4 confirmed.\n<!-- loop:complete -->');
  for(let i=0;i<15;i++)await tick();
  assert.equal(runtime.status(id).state,'running','T1 confirming twice while T2 has not finished R3 must NOT re-pause');

  // Negative control: replaying the SAME evidence requestId must NOT reset T1's active claims!
  const replay=runtime.evidence(id,ev1);
  assert.equal(replay.replayed,true);
  assert.equal(run.actors.find(a=>a.threadId===tid1).claims,2,'replayed evidence must not reset active claims');

  // Now T2 finishes R3 (claims=1) -> STILL must not pause because T2 needs its own review round!
  host.complete(t2r3,'T2 R3 checked evidence.\n<!-- loop:complete -->');
  const t2r4=await until(()=>byThread(tid2)[3]);
  assert.equal(runtime.status(id).state,'running','T2 must get its review round before re-pausing');
  assert.match(t2r4.p.input[0].text,/marked the objective complete/);
  // T2 finishes R4 -> NOW both thinkers reviewed evidence AND completed review rounds -> pauses!
  host.complete(t2r4,'T2 R4 confirmed.\n<!-- loop:complete -->');
  await until(()=>['paused','pausing'].includes(runtime.status(id).state)&&runtime.status(id).run.reason==='objective_answered');
  const openT1=byThread(tid1).find(x=>!x.done);
  if(openT1)host.complete(openT1,'T1 in-flight round finishes.\n<!-- loop:complete -->');
  await until(()=>runtime.status(id).state==='paused'&&runtime.status(id).run.reason==='objective_answered');

  // Part B: Manual resume WITHOUT new evidence also clears stale claims so 1 turn cannot immediately re-pause!
  await runtime.control(id,'resume');
  assert.equal(runtime.status(id).state,'running');
  assert.equal(run.metrics.completeClaims,0);
  const t1rNext=await until(()=>byThread(tid1).find(x=>!x.done));
  const t2rNext=await until(()=>byThread(tid2).find(x=>!x.done));
  assert.doesNotMatch(t1rNext.p.input[0].text,/marked the objective complete/);
  host.complete(t1rNext,'T1 post-manual-resume 1.\n<!-- loop:complete -->');
  for(let i=0;i<15;i++)await tick();
  assert.equal(runtime.status(id).state,'running','single turn after manual resume must NOT re-pause');

  // Part C: Evidence arriving while RUNNING clears peer thinker's existing claims!
  const t1rNext2=await until(()=>byThread(tid1).find(x=>!x.done));
  host.complete(t1rNext2,'T1 post-manual-resume 2.\n<!-- loop:complete -->');
  await until(()=>run.actors.find(a=>a.threadId===tid1).claims===2);
  // New evidence arrives while T1 already has claims=2 and T2 is still on rev 2 -> clears T1's stale claims!
  runtime.evidence(id,ev({requestId:'ev-rev-3',expectedInputRevision:2,text:'NEW_EVIDENCE_BETA: pool leak confirmed'}));
  assert.equal(run.actors.find(a=>a.threadId===tid1).claims,0,'new evidence while running must clear peer claims');
  host.complete(t2rNext,'T2 old round.\n<!-- loop:complete -->');
  const t2r6=await until(()=>byThread(tid2).find(x=>!x.done));
  host.complete(t2r6,'T2 rev 3 claim 1.\n<!-- loop:complete -->');
  const t2r7=await until(()=>byThread(tid2).find(x=>!x.done));
  host.complete(t2r7,'T2 rev 3 claim 2.\n<!-- loop:complete -->');
  for(let i=0;i<15;i++)await tick();
  assert.equal(runtime.status(id).state,'running','T2 completing rev 3 must not pause before peer T1 reviews rev 3');
  await runtime.control(id,'stop');
});

test('a5a992e3 [P1]: initial tracker boot failure recovers live via recover_recording, stays blocked on repeated failure, and still blocks uncertain failures',async t=>{
  const dir=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'adhd-w5-rec-boot-'));
  const store=new Store(dir);
  let trackerThreadAttempts=0,failTrackerBoot=true,failUncertain=false,host;
  const verifiedClaims=[];
  class FlakyTrackerBootHost extends EventEmitter{
    constructor(){super();this.closed=false;this.threads=[];this.turns=[];host=this;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    async thread(choice,instructions,cwd,opts){
      const isTracker=Boolean(opts?.outputSchema?.properties?.markdown);
      if(isTracker){
        trackerThreadAttempts++;
        if(failTrackerBoot){
          const err=new Error(`Transient tracker boot failure #${trackerThreadAttempts}`);
          if(failUncertain)err.uncertain=true;
          throw err;
        }
      }
      const a={threadId:'ftb-'+this.threads.length,model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};
      this.threads.push(a);
      return a;
    }
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turn={id:'ftbt-'+this.turns.length,p,done:false,isThinker:!p.outputSchema,isTracker:Boolean(p.outputSchema?.properties?.markdown),isVerifier:Boolean(p.outputSchema?.properties?.verdicts)};
      this.turns.push(turn);
      if(turn.isTracker){
        setImmediate(()=>{
          if(this.closed||turn.done)return;
          const srcs=store.sources(id);
          this.complete(turn,JSON.stringify({
            markdown:'## Recovered Live Synthesis\n\nRecorded '+srcs.length+' sources.',
            feedback:{findings:srcs.map((s,i)=>({id:'f-rec-'+i,kind:'new',summary:'Recorded source '+s.round,sourceIds:[s.uid],evidenceIds:[]})),questions:[],nextDirections:[]}
          }));
        });
      }else if(turn.isVerifier){
        setImmediate(()=>{
          if(this.closed||turn.done)return;
          const claims=JSON.parse(p.input[0].text.split('Findings to verify (reference data):\n')[1].split('\n\nCited verbatim sources')[0]);
          verifiedClaims.push(...claims.map(c=>c.claimId));
          this.complete(turn,JSON.stringify({verdicts:claims.map(c=>({claimId:c.claimId,verdict:'supported',rationale:'Verified after recovery'} ))}));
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
  const runtime=new Runtime(store,{clientFactory:()=>new FlakyTrackerBootHost()});
  const id=store.prepare({goal:'Recover live recording after initial tracker startup failure',context:'ctx',requestId:'w5-rec-1'});
  t.after(async()=>{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});});

  runtime.start(id,{thinkers:[astra],tracker:terra,verifier:terra,continuous:true});
  const run=runtime.runs.get(id);
  const t1=await until(()=>host.turns.find(x=>x.isThinker));
  await until(()=>runtime.status(id).run?.recorder?.status==='blocked');
  assert.equal(trackerThreadAttempts,1);
  assert.equal(run.trackerReady,undefined);
  assert.equal(run.actors.some(a=>a.role==='tracker'),false);

  // Thinker publishes 2 rounds while tracker never booted
  host.complete(t1,'Round 1 while tracker boot failed.\n<!-- loop:continue -->');
  const t2=await until(()=>host.turns.filter(x=>x.isThinker)[1]);
  host.complete(t2,'Round 2 while tracker boot failed.\n<!-- loop:continue -->');
  const t3=await until(()=>host.turns.filter(x=>x.isThinker)[2]);
  assert.equal(runtime.status(id).run.recorder.pendingSources,2);

  // Attempt recovery while tracker backend is STILL failing -> must stay 'blocked' (NOT wedged in 'waiting'!)
  await runtime.control(id,'recover_recording');
  assert.equal(trackerThreadAttempts,2);
  assert.equal(runtime.status(id).run.recorder.status,'blocked','failed recovery boot must return to blocked, not wedge in waiting');
  assert.match(runtime.status(id).run.recorder.error||'',/Transient tracker boot failure #2/);

  // Now backend recovers -> live recover_recording MUST admit tracker actor, drain all pending rounds, and trigger verifier!
  failTrackerBoot=false;
  await runtime.control(id,'recover_recording');
  await until(()=>runtime.status(id).run.recorder.status==='current'&&runtime.status(id).run.recorder.pendingSources===0);
  assert.equal(trackerThreadAttempts,3);
  assert.equal(run.trackerReady,true);
  assert.equal(run.actors.some(a=>a.role==='tracker'&&!a.retired),true);
  await until(()=>verifiedClaims.includes('f-rec-0')&&verifiedClaims.includes('f-rec-1'));

  // Subsequent thinker round 3 must ALSO be recorded live without another manual recovery!
  host.complete(t3,'Round 3 recorded automatically.\n<!-- loop:continue -->');
  await until(()=>runtime.status(id).run.recordedCount===3&&runtime.status(id).run.recorder.pendingSources===0);
  await runtime.control(id,'stop');

  // Negative control: uncertain initial tracker boot failure MUST block live recover_recording
  failTrackerBoot=true;failUncertain=true;trackerThreadAttempts=0;
  const id2=store.prepare({goal:'Uncertain tracker boot must block live recovery',context:'ctx',requestId:'w5-rec-2'});
  runtime.start(id2,{thinkers:[astra],tracker:terra,continuous:true});
  await until(()=>runtime.status(id2).run?.recorder?.status==='blocked');
  assert.equal(runtime.status(id2).run.recorder.uncertain,true);
  await assert.rejects(runtime.control(id2,'recover_recording'),/Recorder outcome is unresolved/);
  await runtime.control(id2,'stop');
});
