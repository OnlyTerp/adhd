import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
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

test('seed files are refused clearly including non-regular files (directories, FIFOs, devices)',t=>{
  const d=dir(t),ok=path.join(d,'ok.txt'),big=path.join(d,'big.txt'),bad=path.join(d,'bad.txt'),sub=path.join(d,'subdir');
  writeFileSync(ok,'x');writeFileSync(big,'x'.repeat(500004));writeFileSync(bad,Buffer.from([0x66,0xff,0x66]));mkdirSync(sub);
  assert.throws(()=>readSeed({requestId:'r',goal:'g',goalFile:ok}),/Pass goal or goalFile, not both/);
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:'relative.md'}),/contextFile must be an absolute path/);
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:path.join(d,'missing.md')}),/contextFile could not be read \(ENOENT\)/);
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:big}),/contextFile is 500004 bytes; the limit is 500000/);
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:bad}),/contextFile is not valid UTF-8/);
  assert.throws(()=>readSeed({requestId:'r',context:'c'}),/Provide goal or goalFile/);
  // Regular-file check: directory rejected immediately for both goalFile and contextFile
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:sub}),/contextFile must be a regular file/);
  assert.throws(()=>readSeed({requestId:'r',goalFile:sub}),/goalFile must be a regular file/);
  // Character devices and FIFOs fail fast without hanging the event loop
  if(process.platform!=='win32'){
    const t0=Date.now();
    assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:'/dev/null'}),/contextFile must be a regular file/);
    const fifo=path.join(d,'seed.fifo');
    const mk=spawnSync('mkfifo',[fifo],{timeout:4000});
    if(mk.status===0){
      assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:fifo}),/contextFile must be a regular file/);
    }
    assert.ok(Date.now()-t0<2000,'non-regular file checks must fail fast without hanging');
  }else{
    const t0=Date.now();
    assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:'\\\\.\\NUL'}),/regular file|could not be read/i);
    assert.ok(Date.now()-t0<2000,'device path check must fail fast without hanging');
  }
  // Explicit allowFilePath:false rejects file paths uniformly before any filesystem probing
  assert.throws(()=>readSeed({requestId:'r',goal:'g',contextFile:ok},{allowFilePath:false}),/contextFile is not allowed over HTTP/);
  assert.throws(()=>readSeed({requestId:'r',goalFile:path.join(d,'missing.md')},{allowFilePath:false}),/goalFile is not allowed over HTTP/);
});

test('goal_loop_start stores file content, stays idempotent on retry, and rejects bad config without orphan workspaces',async t=>{
  const d=dir(t),store=new Store(path.join(d,'data'));
  const context=path.join(d,'seed.md');writeFileSync(context,'Seed from an earlier run.\n'.repeat(8000));
  const started=[];const runtime={store,start:(id,configuration)=>{started.push({id,configuration});return {id,state:'starting'};}};
  const call=toolService(runtime,{url:id=>'local/'+id}),args={requestId:'seeded',goal:'Revise the drafts.',contextFile:context,configuration:{thinkers:[{backend:'claude',modelId:'m'}],maxRounds:3,maxMinutes:5}};
  // Negative control: invalid configuration rejected BEFORE prepare() -> 0 orphan workspaces, requestId remains reusable
  await assert.rejects(call('goal_loop_start',{requestId:'retryable-mcp',goal:'Should not persist',contextFile:context,configuration:{thinkers:[{backend:'claude',modelId:'m'}],maxRounds:0,maxMinutes:5}}),/Round\/time limits are invalid/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM workspaces').get().n,0,'rejected goal_loop_start must not persist orphan workspace');
  assert.equal(store.search({query:'Should not persist'}).total,0);
  const okRetry=await call('goal_loop_start',{requestId:'retryable-mcp',goal:'Fixed goal after config error',configuration:{thinkers:[{backend:'claude',modelId:'m'}],maxRounds:2,maxMinutes:5}});
  assert.ok(okRetry.id,'same requestId remains unlocked and succeeds after fixing configuration');

  const a=await call('goal_loop_start',args),b=await call('goal_loop_start',args);
  assert.equal(a.id,b.id);assert.equal(store.workspace(a.id).context,'Seed from an earlier run.\n'.repeat(8000));assert.equal(started.at(-1).configuration.maxRounds,3);
  assert.deepEqual(schemas.goal_loop_start.inputSchema.required,['requestId']);
  store.close();
});

test('POST /api/runtime/start accepts inline seeds, blocks file paths uniformly, and validates config before persisting workspaces',async t=>{
  const d=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'loop-seed-'));
  const store=new Store(path.join(d,'data'));
  const secretPath=path.join(d,'host-secret.txt');
  writeFileSync(secretPath,'TOP_SECRET_HOST_TOKEN_987654');
  const badUtf8Path=path.join(d,'binary.bin');
  writeFileSync(badUtf8Path,Buffer.from([0x80,0xff,0xfe]));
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

  // Negative control (50f08aed + 58b5c07b): HTTP /api/runtime/start blocks contextFile & goalFile uniformly across all path probes
  const contextErrors=new Set();
  for(const probe of [secretPath,badUtf8Path,'relative/seed.md',path.join(d,'does-not-exist.md')]){
    const res=await post('/api/runtime/start',{requestId:'probe-ctx-'+path.basename(probe),goal:'Probe',contextFile:probe,configuration:cfg});
    assert.equal(res.status,400);
    const body=await res.json();
    assert.match(body.error,/contextFile is not allowed over HTTP/i);
    contextErrors.add(body.error);
  }
  assert.equal(contextErrors.size,1,'HTTP contextFile rejection must be uniform across existing, binary, relative, and missing paths');

  const goalErrors=new Set();
  for(const probe of [secretPath,'relative/goal.md',path.join(d,'missing-goal.md')]){
    const res=await post('/api/runtime/start',{requestId:'probe-goal-'+path.basename(probe),goalFile:probe,configuration:cfg});
    assert.equal(res.status,400);
    const body=await res.json();
    assert.match(body.error,/goalFile is not allowed over HTTP/i);
    goalErrors.add(body.error);
  }
  assert.equal(goalErrors.size,1,'HTTP goalFile rejection must be uniform');
  // Conflict with inline context also rejected uniformly as HTTP file-path refusal
  const conflict=await post('/api/runtime/start',{requestId:'bad-1',goal:'G',context:'inline',contextFile:secretPath,configuration:cfg});
  assert.equal(conflict.status,400);
  assert.match((await conflict.json()).error,/contextFile is not allowed over HTTP/i);
  assert.equal(store.db.prepare('SELECT count(*) n FROM workspaces').get().n,0,'blocked HTTP file probes must leave 0 workspaces');
  assert.equal(store.search({query:'TOP_SECRET_HOST_TOKEN_987654'}).total,0,'host file contents must never enter search');

  // Negative control (58b5c07b): rejected configuration leaves 0 orphan workspaces, 0 search hits, and unlocked requestId
  const tooMany=await post('/api/runtime/start',{requestId:'reusable-req',goal:'UNIQUE_ORPHAN_CANARY_42',context:'orphan context',configuration:{thinkers:[cfg.thinkers[0],cfg.thinkers[0],cfg.thinkers[0],cfg.thinkers[0],cfg.thinkers[0]],maxRounds:1,maxMinutes:1}});
  assert.equal(tooMany.status,400);
  assert.match((await tooMany.json()).error,/1–4 thinkers/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM workspaces').get().n,0,'invalid config must not leave orphan workspace');
  assert.equal(store.search({query:'UNIQUE_ORPHAN_CANARY_42'}).total,0,'rejected start must not pollute search index');

  const badLimits=await post('/api/runtime/start',{requestId:'reusable-req',goal:'UNIQUE_ORPHAN_CANARY_42',configuration:{...cfg,maxTokens:50}});
  assert.equal(badLimits.status,400);
  assert.match((await badLimits.json()).error,/maxTokens/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM workspaces').get().n,0);

  const noGoal=await post('/api/runtime/start',{requestId:'bad-3',context:'ctx',configuration:cfg});
  assert.equal(noGoal.status,400);
  assert.match((await noGoal.json()).error,/goal or goalFile/i);
  assert.equal(store.db.prepare('SELECT count(*) n FROM workspaces').get().n,0);

  // Positive control: retrying the SAME requestId ('reusable-req') with valid inline goal+context+config succeeds!
  const payload={requestId:'reusable-req',goal:'Synthesize topology',context:'Compacted Pass 1 synthesis for Apex.',configuration:cfg};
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

  // Even when sessionId is passed, goalFile/contextFile over HTTP is still rejected
  const withSess=await post('/api/runtime/start',{sessionId:s1.id,contextFile:secretPath,configuration:cfg});
  assert.equal(withSess.status,400);
  assert.match((await withSess.json()).error,/contextFile is not allowed over HTTP/i);
});
