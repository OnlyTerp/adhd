import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ClaudeHost, childEnvironment, repairStructured} from '../native/claude.mjs';
import {HostRouter} from '../native/router.mjs';
import {Store} from '../native/store.mjs';
import {Runtime, configuration} from '../native/runtime.mjs';
import {thinkerInstructions, trackerSchema} from '../native/feedback.mjs';
import {sameProcess} from '../native/identity.mjs';

const fake = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const opus = {modelId: 'claude-opus-5-5', speedId: 'standard', reasoning: 'max'};
const sonnet = {modelId: 'claude-sonnet-5-5', speedId: 'standard', reasoning: 'max'};
const newHost = () => new ClaudeHost({exe: process.execPath, exeArgs: [fake], env: {...process.env, ANTHROPIC_API_KEY: 'should-be-dropped'}});

async function setupHost(t) {
  const host = await newHost().initialize(), events = [], forbidden = [];
  host.on('notification', m => events.push(m)); host.on('forbiddenRequest', m => forbidden.push(m));
  t.after(() => host.close());
  const run = async (threadId, text, outputSchema) => {
    const {turn} = await host.request('turn/start', {threadId, input: [{type: 'text', text}], ...(outputSchema ? {outputSchema} : {})});
    for (let n = 0; n < 400; n++) {
      const done = events.find(e => e.method === 'turn/completed' && e.params.turn.id === turn.id);
      if (done) return {turn, done: done.params.turn, items: events.filter(e => e.params.turnId === turn.id)};
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error('turn did not complete');
  };
  return {host, events, forbidden, run};
}

test('Claude turns publish only text, intact across split UTF-8, and never thinking', async t => {
  const {host, run} = await setupHost(t);
  const a = await host.thread(opus, thinkerInstructions);
  assert.equal(a.modelProvider, 'anthropic'); assert.equal(a.environmentAccess, false); assert.match(a.attestation, /requested, not attested/);
  const r = await run(a.threadId, 'round 1 [normal]');
  assert.equal(r.done.status, 'completed');
  const completed = r.items.filter(e => e.method === 'item/completed').map(e => e.params.item.text);
  assert.deepEqual(completed, ['Finding café 🧪 1\n<!-- loop:continue -->']);
  const deltas = r.items.filter(e => e.method === 'item/agentMessage/delta').map(e => e.params.delta).join('');
  assert.equal(deltas, completed[0]);
  assert.ok(!JSON.stringify(r.items).includes('SECRET-THOUGHT'));
  const second = await run(a.threadId, 'round 2 [normal]');
  assert.equal(second.done.status, 'completed');
});

test('wrong admitted model and API-key billing emit forbiddenRequest, fail the turn, and close the thread', async t => {
  const {host, run, forbidden} = await setupHost(t);
  const a = await host.thread(opus, thinkerInstructions);
  const wrong = await run(a.threadId, '[wrongmodel]');
  assert.equal(wrong.done.status, 'failed');
  assert.equal(wrong.done.threadClosed, true);
  assert.match(wrong.done.error.message, /claude-haiku-5-5, not the requested claude-opus-5-5/);
  assert.equal(forbidden.at(-1)?.method, 'init:model');
  await assert.rejects(host.request('turn/start', {threadId: a.threadId, input: [{type: 'text', text: '[normal]'}]}), /closed/);
  const b = await host.thread(opus, thinkerInstructions);
  const key = await run(b.threadId, '[apikey]');
  assert.equal(key.done.status, 'failed');
  assert.equal(key.done.threadClosed, true);
  assert.match(key.done.error.message, /only the subscription login/);
  assert.equal(forbidden.at(-1)?.method, 'init:billing');
  await assert.rejects(host.request('turn/start', {threadId: b.threadId, input: [{type: 'text', text: '[normal]'}]}), /closed/);
});

test('a tool call is reported as a boundary crossing and fails the turn', async t => {
  const {host, run, forbidden} = await setupHost(t);
  const a = await host.thread(opus, thinkerInstructions);
  const r = await run(a.threadId, '[tool]');
  assert.equal(r.done.status, 'failed'); assert.deepEqual(forbidden.map(f => f.method), ['tool_use:Bash']);
});

test('interrupt ends a running turn as interrupted and the thread keeps working', async t => {
  const {host, run, events} = await setupHost(t);
  const a = await host.thread(opus, thinkerInstructions);
  const {turn} = await host.request('turn/start', {threadId: a.threadId, input: [{type: 'text', text: '[slow]'}]});
  for (let n = 0; n < 200 && !events.some(e => e.method === 'item/agentMessage/delta' && e.params.turnId === turn.id); n++) await new Promise(r => setTimeout(r, 10));
  await host.request('turn/interrupt', {threadId: a.threadId, turnId: turn.id});
  for (let n = 0; n < 200 && !events.some(e => e.method === 'turn/completed' && e.params.turn.id === turn.id); n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(events.find(e => e.method === 'turn/completed' && e.params.turn.id === turn.id).params.turn.status, 'interrupted');
  assert.equal((await run(a.threadId, 'round 3 [normal]')).done.status, 'completed');
});

test('a dead Claude process fails only its own thread', async t => {
  const {host, run} = await setupHost(t);
  const a = await host.thread(opus, thinkerInstructions), b = await host.thread(opus, thinkerInstructions);
  const died = await run(a.threadId, '[die]');
  assert.equal(died.done.status, 'failed'); assert.match(died.done.error.message, /exited \(3\)/);
  await assert.rejects(host.request('turn/start', {threadId: a.threadId, input: [{type: 'text', text: 'x'}]}), /closed/);
  assert.equal((await run(b.threadId, 'round 1 [normal]')).done.status, 'completed');
});

test('tracker threads fix the structured output schema and usage limits fail visibly', async t => {
  const {host, run} = await setupHost(t);
  const tr = await host.thread(sonnet, 'tracker', undefined, {outputSchema: trackerSchema});
  assert.equal(tr.structuredOutputTool, 'StructuredOutput');
  const r = await run(tr.threadId, 'organize [normal]', trackerSchema);
  assert.equal(r.done.status, 'completed');
  assert.equal(JSON.parse(r.items.find(e => e.method === 'item/completed').params.item.text).markdown, '## Note\n\nOrganized.');
  await assert.rejects(host.request('turn/start', {threadId: tr.threadId, input: [{type: 'text', text: 'x'}]}), /fixes its output schema/);
  const limit = await run(tr.threadId, '[limit]', trackerSchema);
  assert.equal(limit.done.status, 'failed'); assert.match(limit.done.error.message, /usage limit/);
});

test('a tracker call rejected only for its missing closing brace is kept instead of rewritten', async t => {
  const {host, run} = await setupHost(t);
  const tr = await host.thread(sonnet, 'tracker', undefined, {outputSchema: trackerSchema});
  const r = await run(tr.threadId, 'organize [brokenjson]', trackerSchema);
  assert.equal(r.done.status, 'completed');
  const kept = JSON.parse(r.items.find(e => e.method === 'item/completed').params.item.text);
  assert.equal(kept.markdown, '## Note\n\nRepaired "quoted" {braces} [kept].'); assert.deepEqual(kept.feedback.nextDirections, ['next']);
  // Text cut mid-string is not guessed at: the CLI's own retry answers.
  const cut = await run(tr.threadId, 'organize [cutjson]', trackerSchema);
  assert.equal(cut.done.status, 'completed');
  assert.equal(JSON.parse(cut.items.find(e => e.method === 'item/completed').params.item.text).markdown, '## Rewritten');
  assert.deepEqual(r.done.structured, {rejections: 1, repaired: true}, 'a repair is reported so the runtime restates the reply');
  assert.equal(cut.done.structured.repaired, false); assert.equal(cut.done.structured.unrepaired[0].bytes, 20);
  const after = await run(tr.threadId, 'organize [normal]', trackerSchema);
  assert.equal(after.done.status, 'completed', 'the thread keeps working after a repair');
  assert.equal(after.done.structured, undefined, 'no rejection, no report');
});

test('structured repair adds only missing closers, and only into the tracker shape', () => {
  const ok = JSON.stringify({markdown: 'a "}" b', feedback: {findings: [], questions: [], nextDirections: ['x']}});
  assert.deepEqual(repairStructured(ok.slice(0, -1)), JSON.parse(ok));
  assert.deepEqual(repairStructured(ok.slice(0, -2)), JSON.parse(ok));
  assert.equal(repairStructured(ok), null, 'nothing to repair');
  // The real rejected call: nextDirections written as a JSON string, and the last brace missing.
  const stringified = '{"markdown":"m","feedback":{"findings":[],"questions":[],"nextDirections":"[\\"go \\\\\\"there\\\\\\"\\"]"}';
  assert.deepEqual(repairStructured(stringified).feedback.nextDirections, ['go "there"']);
  assert.equal(repairStructured('{"markdown":"m","feedback":{"findings":[],"questions":[],"nextDirections":"not json"}'), null, 'an undecodable string stays invalid');
  assert.equal(repairStructured(ok.slice(0, -3)), null, 'a cut value is not completed');
  // Every brace present, but nextDirections written as a JSON string: the decode alone is the repair.
  const balanced = '{"markdown":"m","feedback":{"findings":[],"questions":[],"nextDirections":"[\\"a\\",\\"b\\"]"}}';
  assert.deepEqual(repairStructured(balanced).feedback.nextDirections, ['a', 'b']);
  assert.equal(repairStructured('{"markdown":"m","feedback":{"findings":[],"questions":[],"nextDirections":"plain"}}'), null, 'complete and nothing decoded: not accepted');
  assert.equal(repairStructured('{"markdown":"m","feedback":{"findings":[{"a":[1]}'), null, 'more than two closers missing');
  assert.equal(repairStructured('{"other":1'), null, 'wrong shape');
  assert.equal(repairStructured('{"markdown":"m"]'), null, 'mismatched closer');
});

test('child environment drops API-key billing and parent session variables', () => {
  const env = childEnvironment({ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_OAUTH_TOKEN: 'login', PATH: 'p'}, false);
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CODE_OAUTH_TOKEN', 'PATH']);
  assert.ok('ANTHROPIC_API_KEY' in childEnvironment({ANTHROPIC_API_KEY: 'k'}, true));
});

test('router starts only the hosts a run needs and routes by model', async t => {
  let codexBuilt = 0;
  const router = new HostRouter({codexFactory: () => { codexBuilt++; throw new Error('ChatGPT is not open'); }, claudeFactory: o => new ClaudeHost({...o, exe: process.execPath, exeArgs: [fake]})});
  t.after(() => router.close());
  await router.initialize({models: ['claude-opus-5-5', 'claude-sonnet-5-5']});
  assert.equal(codexBuilt, 0);
  assert.throws(() => router.validate({modelId: 'gpt-6-astra', speedId: 'priority', reasoning: 'max'}), /Backend codex is unavailable/);
  router.validate(opus);
  const catalogRouter = new HostRouter({codexFactory: () => { throw new Error('ChatGPT is not open'); }, claudeFactory: o => new ClaudeHost({...o, exe: process.execPath, exeArgs: [fake]})});
  await catalogRouter.initialize();
  const c = catalogRouter.catalog();
  assert.deepEqual(c.models.filter(m => m.backend === 'claude').map(m => m.id), ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5']); assert.match(c.unavailable.codex, /not open/);
  await catalogRouter.close();
  await assert.rejects(new HostRouter({codexFactory: () => { throw new Error('ChatGPT is not open'); }}).initialize({models: ['gpt-6-astra']}), /not open/);
});

test('multi-process host identity is dead only when every member is', () => {
  assert.equal(sameProcess({members: [{pid: 2147483646, start: '1'}, {pid: 2147483645, start: '2'}]}), 'dead');
  assert.equal(sameProcess({members: [{pid: process.pid, start: 'wrong'}, {pid: 2147483646, start: '1'}]}), 'dead');
  assert.equal(sameProcess({members: []}), 'unknown');
});

test('Claude-only configuration defaults to a Sonnet recorder; Astra keeps Terra', () => {
  assert.deepEqual(configuration({thinkers: [opus], maxRounds: 2, maxMinutes: 1}).tracker, {...sonnet, backend: 'claude', reasoning: 'medium'});
  assert.equal(configuration({}).tracker.modelId, 'gpt-6.1-terra');
  assert.equal(configuration({thinkers: [opus], tracker: {modelId: 'gpt-6.1-terra', speedId: 'priority', reasoning: 'max'}}).tracker.modelId, 'gpt-6.1-terra');
  assert.throws(() => configuration({tracker: {speedId: 'y', reasoning: 'high'}}), /modelId/);
});

test('a bounded Opus run with a Sonnet recorder publishes every round verbatim', async t => {
  const dir = mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP || tmpdir(), 'loop-claude-')), store = new Store(dir);
  const runtime = new Runtime(store, {clientFactory: o => new HostRouter({...o, codexFactory: () => { throw new Error('Codex must not start'); }, claudeFactory: o2 => new ClaudeHost({...o2, exe: process.execPath, exeArgs: [fake]})})});
  t.after(async () => { await runtime.close(); store.close(); rmSync(dir, {recursive: true, force: true}); });
  const id = store.prepare({goal: 'Find why checkout times out.', context: 'Pool size 10.', requestId: 'claude-run'});
  runtime.start(id, {thinkers: [opus], maxRounds: 3, maxMinutes: 1});
  let s;
  for (let n = 0; n < 600; n++) { s = runtime.status(id); if (['completed', 'limited', 'failed', 'recording_failed', 'interrupted'].includes(s.state) || s.run?.finishedAt) break; await new Promise(r => setTimeout(r, 10)); }
  assert.equal(s.run.error, null);
  assert.equal(s.run.config.tracker.modelId, 'claude-sonnet-5-5');
  const sources = store.sources(id); assert.equal(sources.length, 3);
  const doc = store.content(id).markdown;
  for (const src of sources) { assert.match(src.text, /Finding café 🧪/); assert.ok(doc.includes(src.text)); }
  assert.ok(doc.includes('Organized.'));
  assert.equal(s.run.toolCalls, 0);
  assert.ok(s.run.receipts.every(r => r.modelProvider === 'anthropic'));
});

test('every thinker round restates the objective and checks for drift', async t => {
  const dir = mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP || tmpdir(), 'loop-drift-')), store = new Store(dir), prompts = [];
  const runtime = new Runtime(store, {clientFactory: o => { const r = new HostRouter({...o, claudeFactory: o2 => new ClaudeHost({...o2, exe: process.execPath, exeArgs: [fake]})}); const req = r.request.bind(r); r.request = (m, p, x) => { if (m === 'turn/start' && !p.outputSchema) prompts.push(p.input[0].text); return req(m, p, x); }; return r; }});
  t.after(async () => { await runtime.close(); store.close(); rmSync(dir, {recursive: true, force: true}); });
  const id = store.prepare({goal: 'UNIQUE-OBJECTIVE-7731: why does checkout time out?', context: 'Pool size 10.', requestId: 'drift-run'});
  runtime.start(id, {thinkers: [opus], maxRounds: 3, maxMinutes: 1});
  for (let n = 0; n < 600 && prompts.length < 3; n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(prompts.length, 3);
  for (const p of prompts) assert.ok(p.includes('UNIQUE-OBJECTIVE-7731'));
  for (const p of prompts.slice(1)) assert.match(p, /drifted into a sub-problem/);
});

test('Claude tracker crash (exit 137) retires dead actor, rotates to a fresh tracker, and records cleanly', async t => {
  const dir = mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP || tmpdir(), 'loop-claude-crash-')), store = new Store(dir);
  const crashMarker = path.join(dir, 'crashed.flag');
  const runtime = new Runtime(store, {
    clientFactory: o => new HostRouter({
      ...o,
      codexFactory: () => { throw new Error('Codex must not start'); },
      claudeFactory: o2 => new ClaudeHost({
        ...o2, exe: process.execPath, exeArgs: [fake],
        env: {...process.env, FAKE_CLAUDE_CRASH_ONCE: crashMarker, FAKE_CLAUDE_CRASH_CODE: '137'}
      })
    })
  });
  t.after(async () => { await runtime.close(); store.close(); rmSync(dir, {recursive: true, force: true}); });
  const id = store.prepare({goal: 'Survive mid-turn Claude tracker crash.', context: 'ctx', requestId: 'claude-crash-1'});
  runtime.start(id, {thinkers: [opus], maxRounds: 2, maxMinutes: 1, recorderRetries: 1});
  await runtime.runs.get(id).task;
  const s = runtime.status(id);
  assert.notEqual(s.state, 'failed');
  assert.equal(s.run.recorder.status, 'current');
  assert.equal(s.run.recorder.uncertain, false);
  assert.equal(s.run.recorder.pendingSources, 0);
  assert.ok(s.run.metrics.trackerRotations >= 1, 'trackerRotations should increment when dead tracker rotates');
  assert.equal(store.sources(id).length, 2);
});

test('mixed-backend Codex tracker disconnect blocks only the recorder and leaves Claude thinker uninterrupted', async t => {
  const {EventEmitter} = await import('node:events');
  const dir = mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP || tmpdir(), 'loop-mixed-disc-')), store = new Store(dir);
  let codexHost;
  class FakeCodexTrackerHost extends EventEmitter {
    constructor() { super(); this.closed = false; this.threads = []; this.started = 0; codexHost = this; }
    async initialize() { this.account = {type: 'chatgpt'}; return this; }
    validate() {}
    catalog() { return {source: 'fake codex', capabilities: {}, models: [{id: 'gpt-6.1-terra', speeds: [{id: 'priority'}], efforts: ['max']}]}; }
    async thread(choice) {
      const a = {threadId: 'codex-t-' + this.threads.length, model: choice.modelId, modelProvider: 'openai', serviceTier: choice.speedId, reasoningEffort: choice.reasoning};
      this.threads.push(a);
      return a;
    }
    async request(method) {
      if (method === 'account/rateLimits/read') return {rateLimits: {limitId: 'codex', primary: {usedPercent: 10}}, ordinaryUsageAllowed: true};
      if (method === 'turn/interrupt') return {};
      this.started++;
      // Disconnect Codex mid-run on first tracker turn!
      setImmediate(() => this.emit('disconnect', new Error('Codex app-server disconnected')));
      return {turn: {id: 'codex-turn-' + this.started, status: 'inProgress'}};
    }
    async release() {}
    async close() { this.closed = true; return {confirmed: true}; }
  }
  const runtime = new Runtime(store, {
    clientFactory: o => new HostRouter({
      ...o,
      codexFactory: () => new FakeCodexTrackerHost(),
      claudeFactory: o2 => new ClaudeHost({...o2, exe: process.execPath, exeArgs: [fake]})
    })
  });
  t.after(async () => { await runtime.close(); store.close(); rmSync(dir, {recursive: true, force: true}); });
  const id = store.prepare({goal: 'Keep Claude thinker alive if Codex tracker disconnects.', context: 'ctx', requestId: 'mixed-disc-1'});
  runtime.start(id, {
    thinkers: [opus],
    tracker: {backend: 'codex', modelId: 'gpt-6.1-terra', speedId: 'priority', reasoning: 'max'},
    maxRounds: 3, maxMinutes: 1
  });
  await runtime.runs.get(id).task;
  const s = runtime.status(id);
  assert.notEqual(s.state, 'failed', 'Claude thinker must not fail when tracker-only Codex disconnects');
  assert.equal(s.run.error, null);
  assert.equal(s.run.recorder.status, 'blocked');
  assert.equal(store.sources(id).length, 3, 'Claude thinker completed all 3 configured rounds');
  const doc = store.document(id);
  for (const src of store.sources(id)) assert.ok(doc.includes(src.text), 'Every round preserved verbatim in studio.sqlite');
  assert.ok(codexHost.started >= 1);
});

test('pre-dispatch closed Claude and OpenAI threads tag threadClosed and turnEnded', async t => {
  const {host, run} = await setupHost(t);
  const a = await host.thread(opus, thinkerInstructions);
  const died = await run(a.threadId, '[die]');
  assert.equal(died.done.status, 'failed');
  assert.equal(died.done.threadClosed, true);
  await assert.rejects(host.request('turn/start', {threadId: a.threadId, input: [{type: 'text', text: 'x'}]}), err => {
    assert.equal(err.threadClosed, true);
    assert.equal(err.turnEnded, true);
    return /closed/.test(err.message);
  });
  const {OpenAICompatibleHost} = await import('../native/openai.mjs');
  const ohost = await new OpenAICompatibleHost({name: 'local', baseUrl: 'http://127.0.0.1:1/v1', billing: 'local', models: [{id: 'm1', contextTokens: 8192}]}, {fetch: async () => { throw new Error('no network'); }}).initialize();
  const ot = await ohost.thread({backend: 'openai:local', modelId: 'm1', speedId: 'standard', reasoning: 'default'}, 'sys');
  await ohost.threads.get(ot.threadId).stop();
  await assert.rejects(ohost.request('turn/start', {threadId: ot.threadId, input: [{type: 'text', text: 'x'}]}), err => {
    assert.equal(err.threadClosed, true);
    assert.equal(err.turnEnded, true);
    return /closed/.test(err.message);
  });
  await ohost.close();
});
