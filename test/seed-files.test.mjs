import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../native/store.mjs';
import {Runtime} from '../native/runtime.mjs';
import {serve} from '../native/server.mjs';
import {readSeed,toolService,schemas} from '../native/tools.mjs';
import {readBoundedRegularFile,writeFileAtomic} from '../native/fs-io.mjs';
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

test('a3bc4e99: parseAttachments rejects directories, devices, FIFOs, empty, and >5 MiB or growing files fast and with bounded reads',t=>{
  const d=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'loop-seed-'));
  const store=new Store(path.join(d,'data'));
  t.after(()=>{store.close();rmSync(d,{recursive:true,force:true});});
  const id=store.prepare({goal:'Attachment IO hardening',requestId:'att-io-1'});
  const sub=path.join(d,'subdir');mkdirSync(sub);
  const empty=path.join(d,'empty.png');writeFileSync(empty,Buffer.alloc(0));
  const over=path.join(d,'over.png');writeFileSync(over,Buffer.alloc(5*1024*1024+1,0x41));
  const baseEv=(reqId,fp)=>({
    requestId:reqId,expectedInputRevision:1,text:'probe',provenance:'test',sourceRevision:'r1',
    observedAt:'2026-12-18T10:00:00Z',status:'observed',
    attachments:[{filename:'x.png',mimeType:'image/png',filePath:fp}]
  });

  const t0=Date.now();
  assert.throws(()=>store.submitEvidence(id,baseEv('att-dir',sub)),/Image attachment filePath must be a regular file/);
  assert.throws(()=>store.submitEvidence(id,baseEv('att-empty',empty)),/Image attachment must be 1 byte to 5 MiB/);
  assert.throws(()=>store.submitEvidence(id,baseEv('att-over',over)),/Image attachment must be 1 byte to 5 MiB/);
  if(process.platform!=='win32'){
    assert.throws(()=>store.submitEvidence(id,baseEv('att-dev','/dev/null')),/Image attachment filePath must be a regular file/);
    const fifo=path.join(d,'att.fifo');
    const mk=spawnSync('mkfifo',[fifo],{timeout:4000});
    if(mk.status===0){
      assert.throws(()=>store.submitEvidence(id,baseEv('att-fifo',fifo)),/Image attachment filePath must be a regular file/);
    }
  }else{
    assert.throws(()=>store.submitEvidence(id,baseEv('att-nul','\\\\.\\NUL')),/regular file|could not be read/i);
  }
  assert.ok(Date.now()-t0<2000,'attachment non-regular and oversized checks must fail in under 2 seconds');

  // Negative control: growing file whose fstatSync reports 64 bytes while readSync streams >5 MiB stops at maxBytes+1 and closes fd
  let readCalls=0,closedFd=false;
  const maxBytes=5*1024*1024;
  assert.throws(()=>readBoundedRegularFile(empty,{
    name:'Image attachment filePath',minBytes:1,maxBytes,
    sizeMessage:'Image attachment must be 1 byte to 5 MiB',
    fsOps:{
      openSync:()=>42,
      fstatSync:()=>({isFile:()=>true,size:64}),
      readSync:(_fd,buf,off,len)=>{readCalls++;buf.fill(0x41,off,off+len);return len;},
      closeSync:fd=>{if(fd===42)closedFd=true;},
    },
  }),/Image attachment must be 1 byte to 5 MiB/);
  assert.equal(closedFd,true,'fd must always close on bounded-read overflow');
  assert.ok(readCalls<=Math.ceil((maxBytes+1)/65536)+1,'read loop must stop immediately once maxBytes is exceeded');

  // Negative control: shrinking file (fstatSync reports 64 bytes, readSync returns 0 EOF) rejected when minBytes=1
  let closedShrink=false;
  assert.throws(()=>readBoundedRegularFile(empty,{
    name:'Image attachment filePath',minBytes:1,maxBytes,
    sizeMessage:'Image attachment must be 1 byte to 5 MiB',
    fsOps:{
      openSync:()=>43,
      fstatSync:()=>({isFile:()=>true,size:64}),
      readSync:()=>0,
      closeSync:fd=>{if(fd===43)closedShrink=true;},
    },
  }),/Image attachment must be 1 byte to 5 MiB/);
  assert.equal(closedShrink,true);
});

test('a3bc4e99: concurrent Store.export(), Store.package(), and Store.restore() use unique atomic temp files with zero ENOENT or stray .tmp files',async t=>{
  const d=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'loop-seed-'));
  const dataDir=path.join(d,'data');
  const store=new Store(dataDir);
  t.after(()=>{store.close();rmSync(d,{recursive:true,force:true});});
  const TINY_PNG='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const id=store.prepare({goal:'Concurrent atomic export and package stress',context:'ctx',requestId:'atomic-1'});
  const s1=store.source(id,{turnId:'at-1',threadId:'th',thinker:1,round:1,model:'m',text:'Round 1 atomic content.'});
  store.record(id,s1.sequence,'## Note\n\nAtomic synthesis.',{findings:[{id:'f1',kind:'new',summary:'Atomic summary.',sourceIds:[s1.uid],evidenceIds:[]}],questions:[],nextDirections:[]});
  store.submitEvidence(id,{
    requestId:'ev-at-1',expectedInputRevision:1,text:'Atomic screenshot',provenance:'test',sourceRevision:'v1',
    observedAt:'2026-12-18T10:00:00Z',status:'observed',
    attachments:[{filename:'shot.png',mimeType:'image/png',dataBase64:TINY_PNG}]
  });
  const basePkg=store.package(id);
  const bundle=JSON.parse(readFileSync(basePkg.path,'utf8'));

  // Spawn 4 parallel child processes simultaneously hammering Store.export() and Store.package() on the SAME session directory!
  const storeUrl=new URL('../native/store.mjs',import.meta.url).href;
  const workerScript=`
    import {Store} from ${JSON.stringify(storeUrl)};
    const s = new Store(process.argv[1]);
    const id = process.argv[2];
    try {
      for (let i = 0; i < 12; i++) {
        const exp = s.export(id);
        if (exp.error) throw new Error('export error: ' + exp.error);
        const pkg = s.package(id);
        if (!pkg.hash) throw new Error('missing package hash');
      }
    } finally { s.close(); }
  `;
  const runWorker=()=>new Promise((resolve,reject)=>{
    const cp=spawn(process.execPath,['--input-type=module','-e',workerScript,dataDir,id],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    let stderr='';cp.stderr.on('data',c=>{stderr+=c.toString('utf8');});
    cp.once('close',code=>code===0?resolve():reject(new Error('worker exited '+code+': '+stderr)));
  });
  // Run parallel multi-process export/package alongside in-process export/package/restore!
  const restoreRuns=Array.from({length:4},(_,i)=>Promise.resolve().then(()=>store.restore(bundle,'conc-restore-'+i)));
  await Promise.all([runWorker(),runWorker(),runWorker(),runWorker(),...restoreRuns]);

  // Verify final research.md and research.goal-loop.json are intact and valid
  const sessionDir=path.join(dataDir,id);
  const md=readFileSync(path.join(sessionDir,'research.md'),'utf8');
  assert.match(md,/Round 1 atomic content\./);
  const parsedBundle=JSON.parse(readFileSync(path.join(sessionDir,'research.goal-loop.json'),'utf8'));
  assert.equal(Store.verifyPackage(parsedBundle).valid,true);

  // Verify ZERO stray *.tmp files anywhere in sessionDir or assets or restored sessions
  const findTmps=root=>{
    const out=[];
    for(const entry of readdirSync(root,{withFileTypes:true})){
      const full=path.join(root,entry.name);
      if(entry.isDirectory())out.push(...findTmps(full));
      else if(entry.name.endsWith('.tmp'))out.push(full);
    }
    return out;
  };
  assert.deepEqual(findTmps(dataDir),[],'zero leftover .tmp files after concurrent export/package/restore');

  // Negative control: writeFileAtomic failure cleans up its temp file
  assert.throws(()=>writeFileAtomic(path.join(d,'missing-parent-dir','out.txt'),'data'));
  assert.deepEqual(findTmps(d),[],'failed writeFileAtomic must leave zero .tmp files');
});

test('a3bc4e99: HTTP POST /api/runtime/start and MCP goal_loop_start accept >600KB JSON-escaped valid inline seeds while enforcing route caps and SEED_LIMITS',async t=>{
  const d=mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP||tmpdir(),'loop-seed-'));
  const dataDir=path.join(d,'data');
  const store=new Store(dataDir);
  let child=null;
  class QuickFakeHost extends EventEmitter{
    constructor(){super();this.n=0;}
    async initialize(){this.account={type:'chatgpt'};return this;}
    validate(){}
    catalog(){return {verified:true};}
    async thread(choice){return {threadId:'qt-'+(++this.n),model:choice.modelId,modelProvider:'openai',serviceTier:choice.speedId,reasoningEffort:choice.reasoning};}
    async request(method,p){
      if(method==='turn/interrupt')return {};
      const turnId='qt-turn-'+Math.random();
      setImmediate(()=>{
        const text=p.outputSchema?JSON.stringify({markdown:'## Note',feedback:{findings:[],questions:[],nextDirections:[]}}):'OK.\n<!-- loop:complete -->';
        this.emit('notification',{method:'item/completed',params:{threadId:p.threadId,turnId,item:{type:'agentMessage',id:turnId+'-i',text}}});
        this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn:{id:turnId,status:'completed'}}});
      });
      return {turn:{id:turnId,status:'inProgress'}};
    }
    async close(){return {confirmed:true};}
  }
  const runtime=new Runtime(store,{clientFactory:()=>new QuickFakeHost()});
  const web=await serve(runtime);
  t.after(async()=>{if(child){try{child.kill();}catch{}}await web.close();await runtime.close();store.close();rmSync(d,{recursive:true,force:true});});

  const post=(route,body)=>fetch(web.origin+route,{method:'POST',headers:{origin:web.origin,'content-type':'application/json'},body:typeof body==='string'?body:JSON.stringify(body)});
  const cfg={thinkers:[{backend:'codex',modelId:'gpt-6-astra',speedId:'priority',reasoning:'max'}],maxRounds:1,maxMinutes:1};

  // Build valid inline context (~480,000 raw UTF-8 bytes <= 500,000) that expands past 960,000 JSON bytes due to quotes/backslashes/newlines!
  const escapedContext='\\"\\n'.repeat(0)+'"\\\n'.repeat(160000); // 480,000 raw bytes -> 960,000 JSON bytes!
  assert.equal(Buffer.byteLength(escapedContext),480000);
  const startBody=JSON.stringify({requestId:'big-seed-http',goal:'Large escaped HTTP seed',context:escapedContext,configuration:cfg});
  assert.ok(Buffer.byteLength(startBody)>900000&&Buffer.byteLength(startBody)<4*1024*1024,'serialized body exceeds 600KB but fits 4 MiB');

  // 1. Positive control: HTTP POST /api/runtime/start accepts heavily JSON-escaped valid inline seed
  const okHttp=await post('/api/runtime/start',startBody);
  assert.equal(okHttp.status,200);
  const sHttp=await okHttp.json();
  assert.ok(sHttp.id);
  assert.equal(store.workspace(sHttp.id).context,escapedContext,'persisted context matches raw decoded string exactly');
  await runtime.runs.get(sHttp.id).task;

  // 2. Negative control: HTTP non-start route (/api/runtime/control) STILL rejects >600KB body with Request too large
  const bigControl=await post('/api/runtime/control',JSON.stringify({sessionId:sHttp.id,action:'repair_export',pad:'x'.repeat(650000)}));
  assert.equal(bigControl.status,400);
  assert.equal((await bigControl.json()).error,'Request too large');

  // 3. Negative control: HTTP /api/runtime/start rejects >4 MiB body with Request too large
  const over4M=await post('/api/runtime/start','{"pad":"'+'x'.repeat(4*1024*1024+16)+'"}');
  assert.equal(over4M.status,400);
  assert.equal((await over4M.json()).error,'Request too large');

  // 4. Negative control: HTTP /api/runtime/start rejects raw UTF-8 context > 500,000 bytes in Store.prepare() (even when JSON < 4 MiB)
  const overSeed=await post('/api/runtime/start',{requestId:'over-seed-http',goal:'Too big context',context:'a'.repeat(500001),configuration:cfg});
  assert.equal(overSeed.status,400);
  assert.match((await overSeed.json()).error,/Provide bounded project context/);

  // 5. MCP stdio integration test for goal_loop_start (>600KB JSON-escaped valid seed + negative controls)
  const mcpDir=path.join(d,'mcp-data');
  const mcpPath=fileURLToPath(new URL('../native/mcp.mjs',import.meta.url));
  child=spawn(process.execPath,[mcpPath],{env:{...process.env,GOAL_LOOP_DATA:mcpDir},windowsHide:true,stdio:['pipe','pipe','pipe']});
  const pending=new Map();let buf='',stderrBuf='';
  child.stderr.on('data',c=>{stderrBuf+=c.toString('utf8');});
  child.stdout.on('data',c=>{
    buf+=c.toString('utf8');
    for(let nl;(nl=buf.indexOf('\n'))>=0;){
      const line=buf.slice(0,nl);buf=buf.slice(nl+1);if(!line.trim())continue;
      const msg=JSON.parse(line);const p=pending.get(msg.id);
      if(p){pending.delete(msg.id);p.resolve(msg);}
    }
  });
  const rpc=(idNum,method,params)=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('MCP timeout for '+idNum+(stderrBuf?' stderr='+stderrBuf:''))),10000);
    pending.set(idNum,{resolve:v=>{clearTimeout(timer);resolve(v);}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:idNum,method,params})+'\n');
  });

  const initResp=await rpc(0,'initialize',{});
  assert.equal(initResp.result.serverInfo.name,'goal-loop-studio-native');

  // Positive control: MCP goal_loop_start with >960KB JSON-escaped valid seed succeeds!
  const mcpStart=await rpc(1,'tools/call',{
    name:'goal_loop_start',
    arguments:{
      requestId:'big-seed-mcp',goal:'Large escaped MCP seed',context:escapedContext,
      configuration:{thinkers:[{backend:'openai:nonexistent-test-only',modelId:'m'}],maxRounds:1,maxMinutes:1}
    }
  });
  assert.equal(mcpStart.error,undefined,'MCP goal_loop_start must accept >600KB JSON-escaped valid seed');
  const mcpSessionId=mcpStart.result.structuredContent.id;
  assert.ok(mcpSessionId);

  // Negative control: MCP non-start method spoofing "goal_loop_start" token >600KB still rejected with Request too large
  const spoofStart=await rpc(2,'tools/call',{name:'goal_loop_status',arguments:{sessionId:mcpSessionId,decoy:'goal_loop_start',pad:'x'.repeat(650000)}});
  assert.match(spoofStart.error?.message||'',/Request too large/);

  // Negative control: MCP goal_loop_start >4 MiB rejected with Request too large
  const mcpOver4M=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('MCP timeout for >4M start')),10000);
    pending.set(null,{resolve:v=>{clearTimeout(timer);pending.delete(3);resolve(v);}});
    pending.set(3,{resolve:v=>{clearTimeout(timer);pending.delete(null);resolve(v);}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'goal_loop_start',arguments:{requestId:'over4m',goal:'G',context:'x'.repeat(4*1024*1024+16)}}})+'\n');
  });
  assert.match(mcpOver4M.error?.message||'',/Request too large/);

  // Negative control: MCP goal_loop_start with raw UTF-8 context > 500,000 bytes rejected by Store.prepare()
  const mcpOverSeed=await rpc(4,'tools/call',{
    name:'goal_loop_start',
    arguments:{
      requestId:'mcp-over-seed',goal:'Too big MCP context',context:'a'.repeat(500001),
      configuration:{thinkers:[{backend:'openai:nonexistent-test-only',modelId:'m'}],maxRounds:1,maxMinutes:1}
    }
  });
  assert.match(mcpOverSeed.error?.message||'',/Provide bounded project context/);

  child.stdin.end();
  const exitCode=await new Promise(r=>child.once('close',r));
  assert.equal(exitCode,0,'MCP server must shut down cleanly');
  const checkStore=new Store(mcpDir);
  try{assert.equal(checkStore.workspace(mcpSessionId).context,escapedContext);}finally{checkStore.close();}
});
