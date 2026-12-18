import test from 'node:test';import assert from 'node:assert/strict';import {capabilities,initial,validate,resize,selectModel} from '../ui/thinker-config.mjs';
const catalog={verified:true,source:'test adapter fixture, not host proof',maxThinkers:3,models:[{id:'model-a',label:'Model A',maximumReasoning:{value:'max'},independentSpeed:true,speeds:[{id:'normal',label:'Normal'},{id:'fast',label:'Fast'}]},{id:'model-b',label:'Model B',maximumReasoning:{value:'highest'},speeds:[{id:'inherited',label:'Host session speed'}]}]};
test('unknown and storage-only host fail closed',()=>{for(const c of [undefined,{}, {checkpoints:true}, {...catalog,verified:false}])assert.equal(capabilities(c).available,false);});
test('starts at one maximum thinker',()=>{assert.deepEqual(initial(catalog),{thinkers:[{modelId:'model-a',speedId:'normal',reasoning:'max'}]});});
test('count bounded, clones independent',()=>{const s=resize(initial(catalog),3,catalog);s.thinkers[1].speedId='fast';assert.equal(s.thinkers[0].speedId,'normal');assert.equal(validate(s,catalog).ok,true);assert.throws(()=>resize(s,4,catalog));});
test('models reset to own maximum and supported speed',()=>{const s=selectModel(initial(catalog),0,'model-b',catalog);assert.equal(s.thinkers[0].reasoning,'highest');assert.equal(s.thinkers[0].speedId,'inherited');assert.equal(validate(s,catalog).ok,true);});
test('lower reasoning and invented speeds cannot launch',()=>{const s=initial(catalog);s.thinkers[0].reasoning='low';assert.equal(validate(s,catalog).ok,false);s.thinkers[0].reasoning='max';s.thinkers[0].speedId='ultrafast';assert.equal(validate(s,catalog).ok,false);});
test('revoked capability invalidates prior config',()=>{assert.equal(validate(initial(catalog),{...catalog,verified:false}).ok,false);});
test('inherited speed cannot be selected independently',()=>{const c={...catalog,models:[{...catalog.models[1],speeds:[{id:'inherited',label:'Host session'},{id:'fast',label:'Fast'}]}]};const s=initial(c);s.thinkers[0].speedId='fast';assert.equal(validate(s,c).ok,false);});

test('ACP-only and OpenAI-only catalogs (with maximumReasoning or efforts fallback) unlock start and preserve backend',()=>{
  const acpCatalog={
    verified:true,source:'devin: ACP agent (devin)',maxThinkers:4,
    models:[
      {id:'swe-2',label:'SWE-2',backend:'devin',efforts:['default'],maximumReasoning:{value:'default'},speeds:[{id:'standard',label:'Standard'}]},
      {id:'swe-2-flash',label:'SWE-2 Flash',backend:'devin',efforts:['default'],speeds:[{id:'standard',label:'Standard'}]},
    ],
  };
  const acpCaps=capabilities(acpCatalog);
  assert.equal(acpCaps.available,true);
  assert.equal(acpCaps.models.length,2);
  assert.equal(acpCaps.models[1].maximumReasoning.value,'default','falls back to efforts when maximumReasoning omitted');
  const acpInit=initial(acpCatalog);
  assert.deepEqual(acpInit,{thinkers:[{backend:'devin',modelId:'swe-2',speedId:'standard',reasoning:'default'}]});
  assert.equal(validate(acpInit,acpCatalog).ok,true);
  const acpResized=resize(acpInit,2,acpCatalog);
  assert.equal(acpResized.thinkers[1].backend,'devin');
  const acpSwitched=selectModel(acpResized,1,'devin::swe-2-flash',acpCatalog);
  assert.deepEqual(acpSwitched.thinkers[1],{backend:'devin',modelId:'swe-2-flash',speedId:'standard',reasoning:'default'});
  assert.equal(validate(acpSwitched,acpCatalog).ok,true);

  const openaiCatalog={
    verified:true,source:'openai:local: OpenAI-compatible',maxThinkers:4,
    models:[
      {id:'qwen3-32b',label:'Qwen3 32B',backend:'openai:local',efforts:['low','high','medium'],speeds:[{id:'standard',label:'Standard'}]},
    ],
  };
  const oaiCaps=capabilities(openaiCatalog);
  assert.equal(oaiCaps.available,true);
  assert.equal(oaiCaps.models[0].maximumReasoning.value,'high');
  const oaiInit=initial(openaiCatalog);
  assert.deepEqual(oaiInit,{thinkers:[{backend:'openai:local',modelId:'qwen3-32b',speedId:'standard',reasoning:'high'}]});
  assert.equal(validate(oaiInit,openaiCatalog).ok,true);
});

test('mixed colliding catalogs keep all models, qualify duplicate labels, preserve backend, and fail closed on invalid/ambiguous selections',()=>{
  const mixed={
    verified:true,source:'claude + devin + openai:local + openai:openrouter',maxThinkers:4,
    models:[
      {id:'claude-sonnet-4-5',label:'Claude Sonnet 4.5',backend:'claude',efforts:['max','high'],maximumReasoning:{value:'max'},speeds:[{id:'standard',label:'Standard'}]},
      {id:'claude-sonnet-4-5',label:'Claude Sonnet 4.5',backend:'openai:openrouter',efforts:['high'],maximumReasoning:{value:'high'},speeds:[{id:'standard',label:'Standard'}]},
      {id:'qwen3-32b',label:'Qwen3 32B',backend:'openai:local',efforts:['default'],maximumReasoning:{value:'default'},speeds:[{id:'standard',label:'Standard'}]},
      {id:'qwen3-32b',label:'Qwen3 32B',backend:'openai:openrouter',efforts:['high'],maximumReasoning:{value:'high'},speeds:[{id:'standard',label:'Standard'}]},
      {id:'swe-2',label:'SWE-2',backend:'devin',efforts:['default'],maximumReasoning:{value:'default'},speeds:[{id:'standard',label:'Standard'}]},
      {id:'broken-no-effort',label:'Broken',backend:'openai:local',speeds:[{id:'standard',label:'Standard'}]},
    ],
  };
  const c=capabilities(mixed);
  assert.equal(c.available,true);
  assert.equal(c.models.length,5,'keeps every colliding (backend, id) model and rejects model missing both maximumReasoning and efforts');
  assert.equal(c.models.find(m=>m.key==='openai:local::qwen3-32b').label,'Qwen3 32B (openai:local)');
  assert.equal(c.models.find(m=>m.key==='openai:openrouter::qwen3-32b').label,'Qwen3 32B (openai:openrouter)');
  assert.equal(c.models.find(m=>m.key==='claude::claude-sonnet-4-5').label,'Claude Sonnet 4.5 (claude)');
  assert.equal(c.models.find(m=>m.key==='openai:openrouter::claude-sonnet-4-5').label,'Claude Sonnet 4.5 (openai:openrouter)');
  assert.equal(c.models.find(m=>m.key==='devin::swe-2').label,'SWE-2','unique model id label stays unqualified');

  let state=resize(initial(mixed),3,mixed);
  state=selectModel(state,0,'openai:local::qwen3-32b',mixed);
  state=selectModel(state,1,'openai:openrouter::claude-sonnet-4-5',mixed);
  state=selectModel(state,2,'devin::swe-2',mixed);
  const v=validate(state,mixed);
  assert.equal(v.ok,true);
  assert.deepEqual(v.thinkers,[
    {backend:'openai:local',modelId:'qwen3-32b',speedId:'standard',reasoning:'default'},
    {backend:'openai:openrouter',modelId:'claude-sonnet-4-5',speedId:'standard',reasoning:'high'},
    {backend:'devin',modelId:'swe-2',speedId:'standard',reasoning:'default'},
  ]);

  // Negative controls:
  // 1. Ambiguous backend-less modelId fails validate() and selectModel()
  assert.equal(validate({thinkers:[{modelId:'qwen3-32b',speedId:'standard',reasoning:'default'}]},mixed).ok,false);
  assert.throws(()=>selectModel(state,0,'qwen3-32b',mixed),/Unsupported model/);
  // 2. Mismatched backend fails validate()
  assert.equal(validate({thinkers:[{backend:'codex',modelId:'swe-2',speedId:'standard',reasoning:'default'}]},mixed).ok,false);
  // 3. Lower reasoning override fails validate()
  assert.equal(validate({thinkers:[{backend:'claude',modelId:'claude-sonnet-4-5',speedId:'standard',reasoning:'high'}]},mixed).ok,false);
  // 4. Model missing both maximumReasoning and efforts fails closed
  const noEffortCat={verified:true,source:'s',maxThinkers:2,models:[{id:'x',label:'X',backend:'openai:local',speeds:[{id:'standard',label:'Standard'}]}]};
  assert.equal(capabilities(noEffortCat).available,false);
  assert.equal(validate({thinkers:[{backend:'openai:local',modelId:'x',speedId:'standard',reasoning:'default'}]},noEffortCat).ok,false);
  // 5. Unverified catalog fails closed
  assert.equal(validate(state,{...mixed,verified:false}).ok,false);
});
