import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Store} from '../native/store.mjs';
import {Runtime} from '../native/runtime.mjs';
import {serve} from '../native/server.mjs';
import {readSeed,toolService,schemas} from '../native/tools.mjs';
import {EventEmitter} from 'node:events';

function dir(t){const d=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'loop-seed-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;}

test('goal and context can come from absolute UTF-8 files; a BOM is dropped',t=>{
  const d=dir(t),goal=path.join(d,'goal.txt'),context=path.join(d,'context.md');
  writeFileSync(goal,'\uFEFFFind the bound.');writeFileSync(context,'ctx 🧪 '.repeat(30000));
  const seed=readSeed({requestId:'r',goalFile:goal,contextFile:context});
  assert.equal(seed.goal,'Find the bound.');assert.equal(seed.context,'ctx 🧪 '.repeat(30000));assert.equal(seed.goalFile,undefined);
  assert.deepEqual(readSeed({requestId:'r',goal:'g'}),{requestId:'r',goal:'g'},'inline input passes through unchanged');
});

test('seed files are refused clearly',t=>{
  const d=dir(t),ok=path.join(d,'ok.txt'),big=path.join(d,'big.txt'),bad=path.join(d,'bad.txt');
  writeFileSync(ok,'x');writeFileSync(big,'x'.repeat(500004));writeFileSync(bad,Buffer.from([0x66,0xff,0x66]));
  assert.throws(()=>readSeed({requestId:'r',goal:'g',goalFile:ok}),/Pass goal or goalFile, not both/);
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:'relative.md'}),/contextFile must be an absolute path/);
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:path.join(d,'missing.md')}),/contextFile could not be read \(ENOENT\)/);
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:big}),/contextFile is 500004 bytes; the limit is 500000/);
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:bad}),/contextFile is not valid UTF-8/);
  assert.throws(()=>readSeed({requestId:'r',context:'c'}),/Provide goal or goalFile/);
});

test('goal_loop_start stores file content and stays idempotent on retry',async t=>{
  const d=dir(t),store=new Store(path.join(d,'data'));
  const context=path.join(d,'seed.md');writeFileSync(context,'Seed from an earlier run.\n'.repeat(8000));
  const started=[];const runtime={store,start:(id,configuration)=>{started.push({id,configuration});return {id,state:'starting'};}};
  const call=toolService(runtime,{url:id=>'local/'+id}),args={requestId:'seeded',goal:'Revise the drafts.',contextFile:context,configuration:{thinkers:[{backend:'claude',modelId:'m'}],maxRounds:3,maxMinutes:5}};
  const a=await call('goal_loop_start',args),b=await call('goal_loop_start',args);
  assert.equal(a.id,b.id);assert.equal(store.workspace(a.id).context,'Seed from an earlier run.\n'.repeat(8000));assert.equal(started[0].configuration.maxRounds,3);
  assert.deepEqual(schemas.goal_loop_start.inputSchema.required,['requestId']);
  store.close();
});

test('POST /api/runtime/start accepts seed fields without sessionId, stays idempotent, and rejects invalid seeds',async t=>{
  const d=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'loop-seed-'));
  const store=new Store(path.join(d,'data'));
  const contextPath=path.join(d,'pass1-context.md');
  writeFileSync(contextPath,'Compacted Pass 1 synthesis for Apex.');
  class SeedFakeHost extends EventEmitter{
    constructor(){super();this.threads=[];this.closed=false;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async thread(choice){const a={threadId:'t-'+this.threads.length,model:choice.modelId,modelProvider:choice.backend||'codex',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};this.threads.push(a);return a;}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turnId='turn-'+Math.random();
      setImmediate(()=>{
        if(this.closed)return;
        const text=p.outputSchema?JSON.stringify({markdown:'## Note\n\nRecorded.',feedback:{findings:[],questions:[],nextDirections:[]}}):'Seeded round output.\n<!-- loop:continue -->';
        this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text}}});
        this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
      });
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async close(){this.closed=true;return {confirmed:true};}
  }
  const runtime=new Runtime(store,{clientFactory:()=>new SeedFakeHost()});
  const web=await serve(runtime);
  t.after(async()=>{await web.close();await runtime.close();store.close();rmSync(d,{recursive:true,force:true});});
  const post=(route,body)=>fetch(web.origin+route,{method:'POST',headers:{origin:web.origin,'content-type':'application/json'},body:JSON.stringify(body)});
  const cfg={thinkers:[{backend:'codex',modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:1,maxMinutes:1};

  // Positive control: start with goal + contextFile + deterministic requestId (no sessionId)
  const payload={requestId:'pod-tournament-1:pod-a',goal:'Synthesize topology',contextFile:contextPath,configuration:cfg};
  const r1=await post('/api/runtime/start',payload);
  assert.equal(r1.status,200);
  const s1=await r1.json();
  assert.ok(s1.id);
  assert.equal(s1.goal,'Synthesize topology');
  assert.equal(store.workspace(s1.id).context,'Compacted Pass 1 synthesis for Apex.');
  // Idempotent retry returns the same session without re-admitting
  const r2=await post('/api/runtime/start',payload);
  assert.equal(r2.status,200);
  const s2=await r2.json();
  assert.equal(s2.id,s1.id);
  await runtime.runs.get(s1.id).task;
  assert.equal(runtime.status(s1.id).state,'limited');

  // Negative controls: conflicting context + contextFile, relative contextFile, missing goal, >4 thinkers
  const conflict=await post('/api/runtime/start',{requestId:'bad-1',goal:'G',context:'inline',contextFile:contextPath,configuration:cfg});
  assert.equal(conflict.status,400);
  assert.match((await conflict.json()).error,/not both/i);

  const rel=await post('/api/runtime/start',{requestId:'bad-2',goal:'G',contextFile:'relative/seed.md',configuration:cfg});
  assert.equal(rel.status,400);
  assert.match((await rel.json()).error,/absolute path/i);

  const noGoal=await post('/api/runtime/start',{requestId:'bad-3',context:'ctx',configuration:cfg});
  assert.equal(noGoal.status,400);
  assert.match((await noGoal.json()).error,/goal or goalFile/i);

  const tooMany=await post('/api/runtime/start',{requestId:'bad-4',goal:'G',configuration:{thinkers:[cfg.thinkers[0],cfg.thinkers[0],cfg.thinkers[0],cfg.thinkers[0],cfg.thinkers[0]],maxRounds:1,maxMinutes:1}});
  assert.equal(tooMany.status,400);
  assert.match((await tooMany.json()).error,/1–4 thinkers/);
});
