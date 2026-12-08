import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {webcrypto} from 'node:crypto';
import {Store} from '../native/store.mjs';
import {Runtime} from '../native/runtime.mjs';
import {serve} from '../native/server.mjs';

const componentSource = readFileSync(new URL('../ui/thinker-config.mjs', import.meta.url), 'utf8').replaceAll('export function ', 'function ');
const studioSource = 'const ThinkerConfig=(()=>{' + componentSource + ';return {mount};})();\n' + readFileSync(new URL('../ui/studio.js', import.meta.url), 'utf8');
const rendererSource = readFileSync(new URL('../native/renderer.mjs', import.meta.url), 'utf8').replace(/^import .*;\r?\n/gm, '');
const browserSource = readFileSync(new URL('../native/browser.js', import.meta.url), 'utf8');

function createMiniDom() {
  const byId = new Map();
  const timers = new Map();
  const intervals = new Map();
  const listeners = {};
  const docListeners = {};
  let seq = 0, iseq = 0;
  let document;

  class ClassList {
    constructor() { this.set = new Set(); }
    add(...xs) { for (const x of xs) this.set.add(x); }
    remove(...xs) { for (const x of xs) this.set.delete(x); }
    toggle(x, force) {
      const on = force === undefined ? !this.set.has(x) : Boolean(force);
      if (on) this.set.add(x); else this.set.delete(x);
      return on;
    }
    contains(x) { return this.set.has(x); }
  }

  class Node {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.classList = new ClassList();
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.value = '';
      this._textContent = '';
      this._innerHTML = '';
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 100;
      this.ownerDocument = document;
      if (id) this.id = id;
    }
    get id() { return this._id || ''; }
    set id(v) { this._id = v; if (v) byId.set(v, this); }
    get className() { return [...this.classList.set].join(' '); }
    set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get textContent() {
      if (this.children.length) return this.children.map(c => c.textContent).join('');
      return this._textContent;
    }
    set textContent(v) { this.children = []; this._textContent = String(v ?? ''); }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v ?? '');
      // Parse elements inside form/limits templates so $(id) and querySelector('button') work in tests
      const matches = [...this._innerHTML.matchAll(/<(textarea|input|select|button|p)\b([^>]*)>/gi)];
      for (const [, tag, attrs] of matches) {
        const idMatch = attrs.match(/\bid="([^"]+)"/i);
        const id = idMatch ? idMatch[1] : '';
        const child = new Node(tag, id);
        if (tag.toLowerCase() === 'select' && id) {
          const block = this._innerHTML.slice(this._innerHTML.indexOf('id="' + id + '"'));
          const opt = block.match(/<option\b[^>]*value="([^"]*)"/i);
          if (opt) child.value = opt[1];
        }
        this.append(child);
      }
    }
    get options() { return this.children.filter(c => c.tagName === 'OPTION'); }
    append(...ns) {
      for (const n of ns) {
        if (typeof n === 'string') {
          const t = new Node('#text'); t._textContent = n; this.children.push(t);
        } else if (n) {
          n.parentNode = this;
          this.children.push(n);
        }
      }
    }
    before(...ns) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      for (const n of ns) n.parentNode = this.parentNode;
      this.parentNode.children.splice(idx, 0, ...ns);
    }
    after(...ns) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      for (const n of ns) n.parentNode = this.parentNode;
      this.parentNode.children.splice(idx + 1, 0, ...ns);
    }
    replaceChildren(...ns) { this.children = []; this._textContent = ''; this.append(...ns); }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const c of node.children) {
          if (sel === 'button' && c.tagName === 'BUTTON') out.push(c);
          else if (sel === 'pre' && c.tagName === 'PRE') out.push(c);
          else if (sel === 'a' && c.tagName === 'A') out.push(c);
          else if (sel.startsWith('.') && c.classList.contains(sel.slice(1))) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    reset() {
      for (const c of this.children) {
        if (c.tagName === 'INPUT' || c.tagName === 'TEXTAREA') c.value = '';
        if (c.tagName === 'SELECT') c.value = c.options[0]?.value ?? '';
      }
    }
    click() { this.onclick?.(); }
    scrollIntoView() {}
    focus() {}
    contains(n) { return this === n || this.children.some(c => c.contains(n)); }
  }

  document = {
    body: null,
    visibilityState: 'visible',
    getElementById(id) {
      return byId.get(id) ?? null;
    },
    createElement(tag) { return new Node(tag); },
    createTextNode(text) { const n = new Node('#text'); n._textContent = String(text ?? ''); return n; },
    addEventListener(type, fn) { (docListeners[type] ??= []).push(fn); }
  };
  const body = new Node('body');
  document.body = body;

  // Seed all static element IDs present in ui/template.html
  for (const id of [
    'stream-state', 'start', 'reset', 'pause', 'stop', 'about', 'close', 'export', 'connection',
    'objective', 'thinker-config', 'mode-label', 'privacy-label', 'demo-note', 'connection-detail',
    'conn-stream', 'conn-adapter-label', 'conn-adapter', 'conn-loop', 'team-count',
    'thinker', 'thinker-model', 'thinker-status', 'tracker', 'tracker-model', 'tracker-status',
    'run-pill', 'run-pill-text', 'doc-tabs', 'paper', 'revision', 'doc-title', 'doc-lede',
    'document-sections', 'empty', 'doc-footer', 'word-count', 'pane-synthesis', 'pane-evidence',
    'pane-sources', 'pane-history', 'elapsed', 'iteration', 'progress', 'run-facts', 'event-count',
    'events', 'banner', 'banner-text', 'banner-action', 'toast'
  ]) {
    body.append(new Node('div', id));
  }

  return {
    byId, timers, intervals, listeners, docListeners, document,
    base: {
      URL, AbortSignal, crypto: webcrypto, document,
      addEventListener(t, f) { (listeners[t] ??= []).push(f); },
      setTimeout(f, ms) { timers.set(++seq, {f, ms}); return seq; },
      clearTimeout(i) { timers.delete(i); },
      setInterval(f, ms) { intervals.set(++iseq, {f, ms}); return iseq; },
      clearInterval(i) { intervals.delete(i); }
    },
    async fireNextTimer() {
      const first = [...timers.entries()][0];
      assert.ok(first, 'Expected a scheduled timer');
      timers.delete(first[0]);
      first[1].f();
      for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r));
      return first[1].ms;
    }
  };
}

test('polling uses bounded exponential backoff (1.5s..30s), pauses after 10 failures, and recovers via Retry now / online / visibilitychange', async () => {
  const d = createMiniDom();
  let failMode = true;
  let calls = 0;
  const errors = [];
  const w = {};
  const ctx = {
    ...d.base,
    parent: w,
    window: w,
    location: {href: 'http://127.0.0.1/?session=s1'},
    fetch: async () => {
      calls++;
      if (failMode) return {ok: false, json: async () => ({error: 'Network hiccup'})};
      return {ok: true, json: async () => ({id: 's1', goal: 'Test', revision: 1, eventCount: 1, events: [], document: 'Hello'})};
    },
    goalLoopNative: {
      render: () => {},
      updateStart: () => {},
      onPollError: info => errors.push(info)
    }
  };
  vm.runInNewContext(studioSource, ctx);
  for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r));

  // First failure happened on initial refresh() -> backoff 1500ms
  const observedDelays = [];
  for (let i = 0; i < 9; i++) {
    const ms = await d.fireNextTimer();
    observedDelays.push(ms);
  }
  assert.deepEqual(observedDelays, [1500, 3000, 6000, 12000, 24000, 30000, 30000, 30000, 30000]);
  assert.equal(calls, 10);
  assert.equal(errors.length, 10);
  assert.equal(errors[9].paused, true);
  assert.equal(d.timers.size, 0, 'Automatic polling pauses after 10 consecutive failures');

  // Manual Retry now triggers an immediate poll and recovers on success
  failMode = false;
  ctx.goalLoopRetryNow();
  for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r));
  assert.equal(calls, 11);
  // Next scheduled poll after recovery is back to 1500ms
  const [nextTimer] = [...d.timers.values()];
  assert.equal(nextTimer.ms, 1500);

  // Trigger one failure, then verify online event retries immediately
  failMode = true;
  await d.fireNextTimer(); // fails (#1) -> scheduled at 1500ms
  assert.equal(calls, 12);
  failMode = false;
  for (const fn of d.listeners.online || []) fn();
  for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r));
  assert.equal(calls, 13, 'online event triggers immediate retry');

  // Trigger one failure, then verify visibilitychange retries when becoming visible
  failMode = true;
  await d.fireNextTimer(); // fails (#1)
  assert.equal(calls, 14);
  failMode = false;
  d.document.visibilityState = 'visible';
  for (const fn of d.docListeners.visibilitychange || []) fn();
  for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r));
  assert.equal(calls, 15, 'visibilitychange triggers immediate retry');

  for (const fn of d.listeners.pagehide || []) fn();
  assert.equal(d.timers.size, 0);
});

test('computeLineDiff computes accurate line additions, deletions, and unchanged context without HTML interpretation', () => {
  const ctx = {crypto: webcrypto, marked: {parse: s => s}, DOMPurify: {sanitize: s => s}, renderMathInElement: () => {}};
  vm.runInNewContext(rendererSource, ctx);
  const diff = ctx.computeLineDiff(
    'Alpha\nOld claim\nShared\n<img src=x onerror=alert(1)>',
    'Alpha\nNew claim\nShared\n<img src=x onerror=alert(1)>\nExtra line'
  );
  assert.deepEqual(Array.from(diff, d => [d.type, d.line]), [
    ['same', 'Alpha'],
    ['remove', 'Old claim'],
    ['add', 'New claim'],
    ['same', 'Shared'],
    ['same', '<img src=x onerror=alert(1)>'],
    ['add', 'Extra line']
  ]);
});

test('native browser viewer: supersedes evidence, filters without losing form state, diffs arbitrary revisions, and shows 3 heterogeneous thinkers + backend-aware copy', async t => {
  const dir = mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP || tmpdir(), 'adhd-ui-'));
  const store = new Store(dir);
  const runtime = new Runtime(store, {
    clientFactory: () => ({
      async initialize() {},
      catalog() {
        return {
          verified: true,
          source: 'claude + codex + openai:local',
          maxThinkers: 4,
          backends: [
            {id: 'claude', source: 'Claude Code', capabilities: {billing: 'plan'}},
            {id: 'codex', source: 'Codex', capabilities: {billing: 'plan'}},
            {id: 'openai:local', source: 'Ollama local', account: {baseUrl: 'http://127.0.0.1:11434/v1'}, capabilities: {billing: 'local'}}
          ],
          models: [
            {id: 'claude-opus-5-5', label: 'Claude Opus 5.5', backend: 'claude', maximumReasoning: {value: 'max'}, independentSpeed: false, speeds: [{id: 'standard', label: 'Standard'}]},
            {id: 'gpt-6-astra', label: 'GPT-6 Astra', backend: 'codex', maximumReasoning: {value: 'max'}, independentSpeed: true, speeds: [{id: 'priority', label: 'Fast'}]},
            {id: 'qwen3:14b', label: 'Qwen3 14B', backend: 'openai:local', maximumReasoning: {value: 'default'}, independentSpeed: false, speeds: [{id: 'standard', label: 'Standard'}]}
          ]
        };
      },
      async close() {}
    })
  });
  const sessionId = store.prepare({goal: 'Evaluate multi-backend synthesis', requestId: 'req-ui-1'});
  const s1 = store.source(sessionId, {turnId: 't1', thinker: 1, round: 1, threadId: 'th1', model: 'claude-opus-5-5', text: 'First finding about dopamine gating'});
  const s2 = store.source(sessionId, {turnId: 't2', thinker: 2, round: 1, threadId: 'th2', model: 'gpt-6-astra', text: 'Second finding about behavioral scaffolding'});
  store.record(sessionId, s1.sequence, 'Line A\nOld tonic hypothesis\nLine C', {findings: [{id: 'f1', kind: 'new', summary: 'Dopamine gating summary', sourceIds: [s1.uid], evidenceIds: []}], questions: [{id: 'q1', question: 'Does caffeine interact?', status: 'open', decision: 'Pending', sourceIds: [s1.uid], evidenceIds: []}], nextDirections: []});
  store.record(sessionId, s2.sequence, 'Line A\nUpdated phasic hypothesis <script>evil()</script>\nLine C\nAdded clinical note', {findings: [{id: 'f1', kind: 'new', summary: 'Dopamine gating summary', sourceIds: [s1.uid], evidenceIds: []}], questions: [{id: 'q1', question: 'Does caffeine interact?', status: 'open', decision: 'Pending', sourceIds: [s1.uid], evidenceIds: []}], nextDirections: []});
  const ev1 = store.submitEvidence(sessionId, {requestId: 'ev-1', expectedInputRevision: store.packet(sessionId).revision, text: 'Initial measurement 12ms', provenance: 'bench-v1', sourceRevision: '2026-11-01', observedAt: '2026-11-01T10:00:00Z', status: 'observed'});

  const web = await serve(runtime);
  t.after(async () => { await web.close(); await runtime.close(); store.close(); rmSync(dir, {recursive: true, force: true}); });

  const d = createMiniDom();
  const w = {};
  const banners = [];
  const ctx = {
    ...d.base,
    parent: w,
    window: w,
    location: {href: web.url(sessionId)},
    fetch: (pathUrl, options = {}) => fetch(web.origin + pathUrl, {
      ...options,
      headers: {...options.headers, origin: web.origin}
    }),
    formBanner: (text, action, fn) => banners.push({text, action, fn}),
    formToast: () => {},
    formShowPane: () => {},
    renderResearchMarkdown: (el, md) => { el.textContent = md; },
    marked: {parse: s => s},
    DOMPurify: {sanitize: s => s},
    renderMathInElement: () => {}
  };
  vm.runInNewContext(rendererSource + '\n' + studioSource + '\n' + browserSource, ctx);
  for (let i = 0; i < 15; i++) await new Promise(r => setImmediate(r));

  // 1. Evidence supersedes dropdown populated & submits supersedes to /api/runtime/evidence
  const supSelect = d.document.getElementById('native-evidence-supersedes');
  assert.ok(supSelect.options.some(o => o.value === ev1.evidenceId), 'Supersedes dropdown lists existing evidence');
  d.document.getElementById('native-evidence-text').value = 'Corrected measurement 9ms';
  d.document.getElementById('native-evidence-provenance').value = 'bench-v2';
  d.document.getElementById('native-evidence-revision').value = '2026-11-02';
  d.document.getElementById('native-evidence-status').value = 'observed';
  supSelect.value = ev1.evidenceId;

  // Test filtering in Evidence does not lose form state
  const evSearch = d.document.getElementById('native-evidence-filter-search');
  evSearch.value = 'caffeine';
  evSearch.oninput();
  const evBody = d.document.getElementById('native-feedback-body');
  assert.equal(evBody.children.filter(c => !c.hidden).length, 1);
  assert.equal(d.document.getElementById('native-evidence-filter-count').textContent, 'Showing 1 of 3');
  assert.equal(d.document.getElementById('native-evidence-text').value, 'Corrected measurement 9ms', 'Filtering preserves form state');
  d.document.getElementById('native-evidence-filter-clear').click();
  assert.equal(evBody.children.filter(c => !c.hidden).length, 3);

  // Submit superseding evidence
  const form = d.document.getElementById('native-feedback').children.find(c => c.tagName === 'FORM');
  await form.onsubmit({preventDefault() {}});
  for (let i = 0; i < 15; i++) await new Promise(r => setImmediate(r));
  const storedEvidence = store.evidence(sessionId);
  assert.equal(storedEvidence.length, 2);
  assert.equal(storedEvidence[1].payload.supersedes, ev1.evidenceId, 'Supersedes persisted in store');
  const badgeText = d.document.getElementById(storedEvidence[1].uid).textContent;
  assert.match(badgeText, /Supersedes /, 'Supersedes badge rendered on evidence entry');

  // 2. Load sources and filter by query + thinker chip
  const srcBtn = d.document.getElementById('native-sources').children.find(c => c.tagName === 'BUTTON');
  await srcBtn.onclick();
  assert.equal(d.document.getElementById('native-source-list').children.length, 2);
  const srcSearch = d.document.getElementById('native-sources-filter-search');
  srcSearch.value = 'scaffolding';
  srcSearch.oninput();
  assert.equal(d.document.getElementById('native-source-list').children.filter(c => !c.hidden).length, 1);
  assert.equal(d.document.getElementById('native-sources-filter-count').textContent, 'Showing 1 of 2');

  // 3. Load revisions, verify Line diff (sanitized textContent) and Side by side toggle
  const histBtn = d.document.getElementById('native-history').children.find(c => c.tagName === 'BUTTON');
  await histBtn.onclick();
  const baseSelect = d.document.getElementById('native-diff-base');
  const targetSelect = d.document.getElementById('native-diff-target');
  assert.equal(baseSelect.options.length, 2);
  assert.equal(baseSelect.value, '0');
  assert.equal(targetSelect.value, '1');
  const diffOut = d.document.getElementById('native-diff-output');
  const removedLines = diffOut.querySelectorAll('.diff-remove');
  const addedLines = diffOut.querySelectorAll('.diff-add');
  assert.equal(removedLines.length, 1);
  assert.match(removedLines[0].textContent, /Old tonic hypothesis/);
  assert.equal(addedLines.length, 2);
  assert.match(addedLines[0].textContent, /<script>evil\(\)<\/script>/);
  assert.equal(addedLines[0].innerHTML, '', 'Diff lines use textContent, never innerHTML');

  // Switch to Side by side
  d.document.getElementById('native-diff-mode-side').click();
  assert.equal(diffOut.querySelectorAll('.native-comparison').length, 1);

  // Filter revisions in History
  const histSearch = d.document.getElementById('native-history-filter-search');
  histSearch.value = 'clinical note';
  histSearch.oninput();
  assert.equal(d.document.getElementById('native-history-list').children.filter(c => !c.hidden).length, 1);

  // 4. 3 heterogeneous thinkers (claude, codex, openai:local) -> team count 4, all 3 models listed
  ctx.goalLoopNative.render({
    structuredContent: {
      id: sessionId,
      goal: 'Evaluate multi-backend synthesis',
      revision: 2,
      contentVersion: 'skip',
      inputRevision: 2,
      eventCount: 99,
      events: [],
      state: 'running',
      export: {fresh: true},
      run: {
        state: 'running',
        hostConnected: true,
        sourceCount: 4,
        recordedCount: 4,
        toolCalls: 0,
        config: {
          thinkers: [
            {backend: 'claude', modelId: 'claude-opus-5-5', speedId: 'standard', reasoning: 'max'},
            {backend: 'codex', modelId: 'gpt-6-astra', speedId: 'priority', reasoning: 'max'},
            {backend: 'openai:local', modelId: 'qwen3:14b', speedId: 'standard', reasoning: 'default'}
          ],
          tracker: {backend: 'codex', modelId: 'gpt-6.1-terra', speedId: 'priority', reasoning: 'max'},
          maxRounds: 12,
          maxMinutes: 30
        },
        receipts: [
          {role: 'thinker', thinker: 1, backend: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'max', serviceTier: 'standard'},
          {role: 'thinker', thinker: 2, backend: 'codex', model: 'gpt-6-astra', reasoningEffort: 'max', serviceTier: 'priority'},
          {role: 'thinker', thinker: 3, backend: 'openai:local', model: 'qwen3:14b', reasoningEffort: 'default', serviceTier: 'standard'},
          {role: 'tracker', backend: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'max', serviceTier: 'priority'}
        ],
        thinkers: [
          {thinker: 1, round: 2, status: 'thinking'},
          {thinker: 2, round: 2, status: 'thinking'},
          {thinker: 3, round: 1, status: 'waiting'}
        ]
      }
    }
  });
  assert.equal(d.document.getElementById('team-count').textContent, '4');
  const rosterText = d.document.getElementById('thinker-model').textContent;
  assert.match(rosterText, /Thinker 1/);
  assert.match(rosterText, /Claude Opus 5\.5/);
  assert.match(rosterText, /Thinker 2/);
  assert.match(rosterText, /GPT-6 Astra/);
  assert.match(rosterText, /Thinker 3/);
  assert.match(rosterText, /Qwen3 14B/);

  // 5. Non-Codex session (claude + openai:local) omits ChatGPT copy
  ctx.goalLoopNative.render({
    structuredContent: {
      id: sessionId,
      goal: 'Evaluate multi-backend synthesis',
      revision: 2,
      contentVersion: 'skip',
      inputRevision: 2,
      eventCount: 100,
      events: [],
      state: 'running',
      export: {fresh: true},
      run: {
        state: 'running',
        hostConnected: true,
        sourceCount: 4,
        recordedCount: 4,
        toolCalls: 0,
        config: {
          thinkers: [
            {backend: 'claude', modelId: 'claude-opus-5-5', speedId: 'standard', reasoning: 'max'},
            {backend: 'openai:local', modelId: 'qwen3:14b', speedId: 'standard', reasoning: 'default'}
          ],
          tracker: {backend: 'claude', modelId: 'claude-sonnet-5-5', speedId: 'standard', reasoning: 'medium'}
        },
        receipts: [],
        thinkers: [{thinker: 1, round: 1, status: 'thinking'}, {thinker: 2, round: 1, status: 'thinking'}]
      }
    }
  });
  assert.equal(d.document.getElementById('team-count').textContent, '3');
  const connDetail = d.document.getElementById('connection-detail').textContent;
  assert.doesNotMatch(connDetail, /ChatGPT/i, 'Non-Codex session omits ChatGPT copy');
  assert.match(connDetail, /Claude subscription/);
  assert.match(connDetail, /local endpoint local/);
  assert.equal(d.document.getElementById('conn-adapter').textContent, 'claude, openai:local');

  for (const fn of d.listeners.pagehide || []) fn();
});
