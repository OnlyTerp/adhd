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
      this.files = [];
      this._textContent = '';
      this._innerHTML = '';
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 100;
      this.ownerDocument = document;
      this.eventListeners = {};
      if (id) this.id = id;
    }
    get id() { return this._id || ''; }
    set id(v) { this._id = v; if (v) byId.set(v, this); }
    get className() { return [...this.classList.set].join(' '); }
    set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get childNodes() { return this.children; }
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
          if (n.parentNode) n.remove();
          n.parentNode = this;
          this.children.push(n);
        }
      }
    }
    insertBefore(node, ref) {
      if (!node) return node;
      if (node.parentNode) node.remove();
      node.parentNode = this;
      if (!ref) { this.children.push(node); return node; }
      const idx = this.children.indexOf(ref);
      if (idx < 0) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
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
    replaceChildren(...ns) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._textContent = '';
      this.append(...ns);
    }
    addEventListener(type, fn) { (this.eventListeners[type] ??= []).push(fn); }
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
        if (c.tagName === 'INPUT' || c.tagName === 'TEXTAREA') { c.value = ''; c.files = []; }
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
    createElementNS(_ns, tag) { return new Node(tag); },
    createTextNode(text) { const n = new Node('#text'); n._textContent = String(text ?? ''); return n; },
    addEventListener(type, fn) { (docListeners[type] ??= []).push(fn); }
  };
  const body = new Node('body');
  document.body = body;

  // Seed all static element IDs present in ui/template.html (including #5 verifier & search elements)
  for (const id of [
    'stream-state', 'start', 'reset', 'pause', 'stop', 'about', 'close', 'export', 'connection',
    'objective', 'thinker-config', 'mode-label', 'privacy-label', 'demo-note', 'connection-detail',
    'conn-stream', 'conn-adapter-label', 'conn-adapter', 'conn-loop', 'team-count',
    'thinker', 'thinker-model', 'thinker-status', 'tracker', 'tracker-model', 'tracker-status',
    'verifier', 'verifier-status', 'studio-search', 'search-panel',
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
      history: {replaceState() {}},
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
    location: {href: 'http://127.0.0.1/?session=s1', hash: '', pathname: '/', search: '?session=s1'},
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
  const ctx = {crypto: webcrypto, marked: {parse: s => s}, DOMPurify: {sanitize: s => s}, renderMathInElement: () => {}, renderVisualBlocks: () => {}};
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

test('native browser viewer preserves #5 sections/verifier/search + #4 controls + Wave 2 client upload validation', async t => {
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
  store.saveVerifications(sessionId, store.latest(sessionId).sequence, [{claimId: 'f1', verdict: 'supported', rationale: 'Directly stated in round 1.', citedSources: [s1.uid], citedEvidence: []}]);
  const ev1 = store.submitEvidence(sessionId, {requestId: 'ev-1', expectedInputRevision: store.packet(sessionId).revision, text: 'Initial measurement 12ms', provenance: 'bench-v1', sourceRevision: '2026-11-01', observedAt: '2026-11-01T10:00:00Z', status: 'observed'});

  const web = await serve(runtime);
  t.after(async () => { await web.close(); await runtime.close(); store.close(); rmSync(dir, {recursive: true, force: true}); });

  const d = createMiniDom();
  const w = {};
  const banners = [];
  let fileReaderCalls = 0;
  class FakeFileReader {
    readAsDataURL() { fileReaderCalls++; this.result = 'data:image/png;base64,AAAA'; this.onload?.(); }
  }
  const ctx = {
    ...d.base,
    parent: w,
    window: w,
    FileReader: FakeFileReader,
    location: {href: web.url(sessionId), hash: '', pathname: '/', search: '?session=' + sessionId},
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
    renderMathInElement: () => {},
    renderVisualBlocks: () => {}
  };
  vm.runInNewContext(rendererSource + '\n' + studioSource + '\n' + browserSource, ctx);
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));

  // 0. #5 sectioned rendering + verification badge preserved
  const docSections = d.document.getElementById('document-sections');
  assert.ok(docSections.querySelectorAll('.nb-section').length >= 4, '#5 sectioned notebook sections rendered');
  const badges = d.document.getElementById('native-feedback-body').querySelectorAll('.verify-badge');
  assert.equal(badges.length, 1, '#5 async verification badge preserved in Evidence & feedback');
  assert.equal(badges[0].dataset.verdict, 'supported');

  // 0b. #5 cross-session search preserved
  const searchInput = d.document.getElementById('studio-search');
  searchInput.value = 'dopamine';
  for (const fn of searchInput.eventListeners.keydown || []) fn({key: 'Enter', preventDefault() {}});
  for (let i = 0; i < 15; i++) await new Promise(r => setImmediate(r));
  assert.equal(d.document.getElementById('search-panel').hidden, false, '#5 cross-session search panel opens');
  assert.ok(d.document.getElementById('search-panel').querySelectorAll('.search-hit').length >= 1);

  // 1. Wave 2 (P1 ee302de0 Req 6): early client-side file validation blocks >4 files and >5 MiB before FileReader
  const form = d.document.getElementById('native-feedback').children.find(c => c.tagName === 'FORM');
  const fileInput = d.document.getElementById('native-evidence-files');
  const evResult = d.document.getElementById('native-evidence-result');
  fileInput.files = Array.from({length: 5}, (_, i) => ({name: `img${i}.png`, type: 'image/png', size: 100}));
  await form.onsubmit({preventDefault() {}});
  assert.equal(fileReaderCalls, 0, 'must reject >4 files BEFORE FileReader');
  assert.match(evResult.textContent, /At most 4/);
  fileInput.files = [{name: 'huge.png', type: 'image/png', size: 5 * 1024 * 1024 + 1}];
  await form.onsubmit({preventDefault() {}});
  assert.equal(fileReaderCalls, 0, 'must reject >5 MiB file BEFORE FileReader');
  assert.match(evResult.textContent, /5 MiB/);
  fileInput.files = [];
  evResult.textContent = '';

  // 2. Evidence supersedes dropdown populated & submits supersedes to /api/runtime/evidence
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
  await form.onsubmit({preventDefault() {}});
  for (let i = 0; i < 15; i++) await new Promise(r => setImmediate(r));
  const storedEvidence = store.evidence(sessionId);
  assert.equal(storedEvidence.length, 2);
  assert.equal(storedEvidence[1].payload.supersedes, ev1.evidenceId, 'Supersedes persisted in store');
  const badgeText = d.document.getElementById(storedEvidence[1].uid).textContent;
  assert.match(badgeText, /Supersedes /, 'Supersedes badge rendered on evidence entry');

  // 3. Load sources and filter by query + thinker chip
  const srcBtn = d.document.getElementById('native-sources').children.find(c => c.tagName === 'BUTTON');
  await srcBtn.onclick();
  assert.equal(d.document.getElementById('native-source-list').children.length, 2);
  const srcSearch = d.document.getElementById('native-sources-filter-search');
  srcSearch.value = 'scaffolding';
  srcSearch.oninput();
  assert.equal(d.document.getElementById('native-source-list').children.filter(c => !c.hidden).length, 1);
  assert.equal(d.document.getElementById('native-sources-filter-count').textContent, 'Showing 1 of 2');

  // 4. Load revisions, verify Line diff (sanitized textContent) and Side by side toggle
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

  // 5. 3 heterogeneous thinkers (claude, codex, openai:local) + tracker + verifier -> team count 5, all 3 models listed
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
        verifier: {status: 'current', verifiedCount: 1, totalCount: 1, error: null},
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
  assert.equal(d.document.getElementById('team-count').textContent, '5', '3 thinkers + 1 tracker + 1 verifier = 5');
  assert.equal(d.document.getElementById('verifier').hidden, false);
  const rosterText = d.document.getElementById('thinker-model').textContent;
  assert.match(rosterText, /Thinker 1/);
  assert.match(rosterText, /Claude Opus 5\.5/);
  assert.match(rosterText, /Thinker 2/);
  assert.match(rosterText, /GPT-6 Astra/);
  assert.match(rosterText, /Thinker 3/);
  assert.match(rosterText, /Qwen3 14B/);

  // 6. Non-Codex session (claude + openai:local) with verifierEnabled=false -> team count 3, omits ChatGPT copy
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
          tracker: {backend: 'claude', modelId: 'claude-sonnet-5-5', speedId: 'standard', reasoning: 'medium'},
          verifierEnabled: false
        },
        receipts: [],
        thinkers: [{thinker: 1, round: 1, status: 'thinking'}, {thinker: 2, round: 1, status: 'thinking'}]
      }
    }
  });
  assert.equal(d.document.getElementById('verifier').hidden, true);
  assert.equal(d.document.getElementById('team-count').textContent, '3', '2 thinkers + 1 tracker (verifier disabled) = 3');
  const connDetail = d.document.getElementById('connection-detail').textContent;
  assert.doesNotMatch(connDetail, /ChatGPT/i, 'Non-Codex session omits ChatGPT copy');
  assert.match(connDetail, /Claude subscription/);
  assert.match(connDetail, /local endpoint local/);
  assert.equal(d.document.getElementById('conn-adapter').textContent, 'claude, openai:local');

  for (const fn of d.listeners.pagehide || []) fn();
});

test('144befca: Live Notebook unlocks ACP/OpenAI catalogs, disambiguates colliding models, routes explicit backend to POST /api/runtime/start, and fails closed on unverified catalogs', async t => {
  const {AcpHost} = await import('../native/acp.mjs');
  const {OpenAICompatibleHost} = await import('../native/openai.mjs');
  const {HostRouter} = await import('../native/router.mjs');
  const {EventEmitter} = await import('node:events');

  // Helper: mount Live Notebook browser.js + studio.js + thinker-config.mjs against real HTTP serve(runtime)
  async function mountNotebook(catalogObj, onStartRun) {
    const dir = mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP || tmpdir(), 'adhd-w4-nb-'));
    const store = new Store(dir);
    const startedConfigs = [];
    class StartCaptureHost extends EventEmitter {
      async initialize() { this.account = {type: 'test'}; return this; }
      validate() {}
      catalog() { return catalogObj; }
      async thread(choice) {
        return {threadId: 'th-' + Math.random(), backend: choice.backend, model: choice.modelId, modelProvider: choice.backend, serviceTier: choice.speedId, reasoningEffort: choice.reasoning};
      }
      async request(method, p) {
        if (method === 'turn/interrupt') return {};
        const turnId = 't-' + Math.random();
        setImmediate(() => {
          const text = p.outputSchema
            ? JSON.stringify({markdown: '## Note', feedback: {findings: [], questions: [], nextDirections: []}})
            : 'Done.\n<!-- loop:complete -->';
          this.emit('notification', {method: 'item/completed', params: {threadId: p.threadId, turnId, item: {type: 'agentMessage', id: turnId + '-i', text}}});
          this.emit('notification', {method: 'turn/completed', params: {threadId: p.threadId, turn: {id: turnId, status: 'completed'}}});
        });
        return {turn: {id: turnId, status: 'inProgress'}};
      }
      async close() { return {confirmed: true}; }
    }
    const runtime = new Runtime(store, {clientFactory: () => new StartCaptureHost()});
    const origStart = runtime.start.bind(runtime);
    runtime.start = (sid, cfg) => {
      const res = origStart(sid, cfg);
      startedConfigs.push(runtime.runs.get(sid)?.config);
      onStartRun?.(runtime.runs.get(sid)?.config);
      return res;
    };
    const sessionId = store.prepare({goal: 'Verify multi-backend Live Notebook start routing', requestId: 'req-nb-' + Math.random()});
    const web = await serve(runtime);
    t.after(async () => { await web.close(); await runtime.close(); store.close(); rmSync(dir, {recursive: true, force: true}); });

    const d = createMiniDom();
    const w = {};
    const ctx = {
      ...d.base,
      parent: w,
      window: w,
      location: {href: web.url(sessionId), hash: '', pathname: '/', search: '?session=' + sessionId},
      fetch: (pathUrl, options = {}) => fetch(web.origin + pathUrl, {
        ...options,
        headers: {...options.headers, origin: web.origin}
      }),
      formBanner: () => {},
      formToast: () => {},
      formShowPane: () => {},
      renderResearchMarkdown: (el, md) => { el.textContent = md; },
      marked: {parse: s => s},
      DOMPurify: {sanitize: s => s},
      renderMathInElement: () => {},
      renderVisualBlocks: () => {}
    };
    vm.runInNewContext(rendererSource + '\n' + studioSource + '\n' + browserSource, ctx);
    for (let i = 0; i < 25; i++) await new Promise(r => setImmediate(r));
    const findSelect = label => {
      const walk = node => {
        if (node.tagName === 'SELECT' && node.getAttribute('aria-label') === label) return node;
        for (const c of node.children) { const r = walk(c); if (r) return r; }
        return null;
      };
      return walk(d.document.getElementById('thinker-config'));
    };
    const cleanup = () => { for (const fn of d.listeners.pagehide || []) fn(); };
    return {d, ctx, runtime, sessionId, startedConfigs, findSelect, cleanup};
  }

  // Build real catalog directly from AcpHost + two OpenAICompatibleHosts via HostRouter (proving end-to-end catalog emission!)
  const devinHost = await new AcpHost({commands: {devin: {command: process.execPath, args: []}}}).initialize();
  const localOai = await new OpenAICompatibleHost({
    name: 'local', baseUrl: 'http://127.0.0.1:11434/v1', billing: 'local',
    models: [{id: 'qwen3-32b', label: 'Qwen3 Local', contextTokens: 32768}]
  }, {fetch: async () => { throw new Error('no net'); }}).initialize();
  const routerOai = await new OpenAICompatibleHost({
    name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', billing: 'free',
    models: [
      {id: 'qwen3-32b', label: 'Qwen3 OR', contextTokens: 32768, efforts: ['low', 'high']},
      {id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5 OR', contextTokens: 65536, efforts: ['high']},
    ]
  }, {fetch: async () => { throw new Error('no net'); }}).initialize();
  const fakeClaudeCat = Object.assign(new EventEmitter(), {
    async initialize() { this.account = {type: 'claude'}; return this; },
    catalog() {
      return {
        verified: true, source: 'Claude CLI', capabilities: {},
        models: [{id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5 Native', efforts: ['max'], maximumReasoning: {value: 'max'}, speeds: [{id: 'standard', label: 'Standard'}]}]
      };
    },
    async close() { return {confirmed: true}; }
  });
  const realRouter = new HostRouter({
    codexFactory: () => ({on() {}, async initialize() { throw new Error('no codex'); }, async close() { return {confirmed: true}; }}),
    claudeFactory: () => fakeClaudeCat,
    factories: {devin: () => devinHost, 'openai:local': () => localOai, 'openai:openrouter': () => routerOai}
  });
  await realRouter.initialize({backends: ['devin']});
  const acpOnlyCatalog = realRouter.catalog();
  await realRouter.close();

  // 1. ACP-only catalog enables #start and routes thinker + default tracker to devin
  const nb1 = await mountNotebook(acpOnlyCatalog);
  try {
    assert.equal(nb1.d.document.getElementById('start').disabled, false, 'ACP-only catalog must enable Start research');
    nb1.d.document.getElementById('native-rounds').value = '1';
    nb1.d.document.getElementById('native-minutes').value = '1';
    await nb1.d.document.getElementById('start').onclick();
    for (let i = 0; i < 20 && !nb1.startedConfigs.length; i++) await new Promise(r => setImmediate(r));
    assert.equal(nb1.startedConfigs.length, 1);
    assert.equal(nb1.startedConfigs[0].thinkers[0].backend, 'devin');
    assert.equal(nb1.startedConfigs[0].thinkers[0].modelId, 'swe-2');
    assert.equal(nb1.startedConfigs[0].thinkers[0].reasoning, 'default');
    assert.equal(nb1.startedConfigs[0].tracker.backend, 'devin', 'default tracker must stay on devin, not codex');
  } finally { nb1.cleanup(); }

  // 2. Mixed colliding catalog: select openai:local/qwen3-32b and openai:openrouter/claude-sonnet-4-5 -> exact backend routing!
  const mixedRouter = new HostRouter({
    codexFactory: () => ({on() {}, async initialize() { throw new Error('no codex'); }, async close() { return {confirmed: true}; }}),
    claudeFactory: () => fakeClaudeCat,
    factories: {devin: () => devinHost, 'openai:local': () => localOai, 'openai:openrouter': () => routerOai}
  });
  await mixedRouter.initialize({backends: ['claude', 'devin', 'openai:local', 'openai:openrouter']});
  const mixedCatalog = mixedRouter.catalog();
  await mixedRouter.close();

  const nb2 = await mountNotebook(mixedCatalog);
  try {
    assert.equal(nb2.d.document.getElementById('start').disabled, false);
    const modelSel = nb2.findSelect('Thinker 1 model');
    assert.ok(modelSel, 'Thinker 1 model select rendered');
    const optValues = modelSel.options.map(o => o.value);
    assert.ok(optValues.includes('openai:local::qwen3-32b'));
    assert.ok(optValues.includes('openai:openrouter::qwen3-32b'));
    assert.ok(optValues.includes('claude::claude-sonnet-4-5'));
    assert.ok(optValues.includes('openai:openrouter::claude-sonnet-4-5'));
    assert.ok(optValues.includes('devin::swe-2'));
    assert.match(modelSel.options.find(o => o.value === 'openai:local::qwen3-32b').textContent, /\(openai:local\)/);
    assert.match(modelSel.options.find(o => o.value === 'openai:openrouter::claude-sonnet-4-5').textContent, /\(openai:openrouter\)/);

    // Select colliding openai:local::qwen3-32b -> must route to openai:local (NOT codex!)
    modelSel.value = 'openai:local::qwen3-32b';
    modelSel.onchange();
    nb2.d.document.getElementById('native-rounds').value = '1';
    nb2.d.document.getElementById('native-minutes').value = '1';
    await nb2.d.document.getElementById('start').onclick();
    for (let i = 0; i < 20 && !nb2.startedConfigs.length; i++) await new Promise(r => setImmediate(r));
    assert.equal(nb2.startedConfigs[0].thinkers[0].backend, 'openai:local');
    assert.equal(nb2.startedConfigs[0].thinkers[0].modelId, 'qwen3-32b');
    assert.equal(nb2.startedConfigs[0].tracker.backend, 'openai:local');
    // Verify modelText() in status view displays backend-specific label for colliding model ID
    nb2.ctx.goalLoopNative.render({
      structuredContent: {
        id: nb2.sessionId, goal: 'G', revision: 1, contentVersion: 'skip', inputRevision: 1, eventCount: 1, events: [], state: 'running', export: {fresh: true},
        run: {
          state: 'running', hostConnected: true, sourceCount: 0, recordedCount: 0, toolCalls: 0,
          config: {
            thinkers: [{backend: 'openai:openrouter', modelId: 'claude-sonnet-4-5', speedId: 'standard', reasoning: 'high'}],
            tracker: {backend: 'openai:local', modelId: 'qwen3-32b', speedId: 'standard', reasoning: 'default'}
          },
          receipts: [
            {role: 'thinker', thinker: 1, backend: 'openai:openrouter', model: 'claude-sonnet-4-5', reasoningEffort: 'high', serviceTier: 'standard'},
            {role: 'tracker', backend: 'openai:local', model: 'qwen3-32b', reasoningEffort: 'default', serviceTier: 'standard'}
          ],
          thinkers: [{thinker: 1, round: 1, status: 'thinking'}]
        }
      }
    });
    assert.match(nb2.d.document.getElementById('thinker-model').textContent, /Claude Sonnet 4\.5 OR/);
    assert.match(nb2.d.document.getElementById('tracker-model').textContent, /Qwen3 Local/);
  } finally { nb2.cleanup(); }

  // 3. Selecting openai:openrouter::claude-sonnet-4-5 routes to openai:openrouter (NOT claude!)
  const nb3 = await mountNotebook(mixedCatalog);
  try {
    const modelSel = nb3.findSelect('Thinker 1 model');
    modelSel.value = 'openai:openrouter::claude-sonnet-4-5';
    modelSel.onchange();
    nb3.d.document.getElementById('native-rounds').value = '1';
    nb3.d.document.getElementById('native-minutes').value = '1';
    await nb3.d.document.getElementById('start').onclick();
    for (let i = 0; i < 20 && !nb3.startedConfigs.length; i++) await new Promise(r => setImmediate(r));
    assert.equal(nb3.startedConfigs[0].thinkers[0].backend, 'openai:openrouter');
    assert.equal(nb3.startedConfigs[0].thinkers[0].modelId, 'claude-sonnet-4-5');
    assert.equal(nb3.startedConfigs[0].thinkers[0].reasoning, 'high');
    assert.equal(nb3.startedConfigs[0].tracker.backend, 'openai:openrouter', 'default tracker must stay on openai:openrouter, not claude');
  } finally { nb3.cleanup(); }

  // 4. Negative control: unverified catalog keeps #start disabled
  const nbBad = await mountNotebook({...mixedCatalog, verified: false});
  try {
    assert.equal(nbBad.d.document.getElementById('start').disabled, true, 'unverified catalog must keep Start research disabled');
  } finally { nbBad.cleanup(); }
});

test('144befca (Devin Review): OpenAI high-only effort synthesizes cleanly through real HostRouter validation and per-token backends require maxTokens in Live Notebook', async t => {
  const http = await import('node:http');
  const {OpenAICompatibleHost} = await import('../native/openai.mjs');
  const {HostRouter} = await import('../native/router.mjs');

  // Real local SSE mock OpenAI server so real OpenAICompatibleHost + HostRouter validation, billing, thinker, and tracker all execute end-to-end!
  const sseReply = (res, model, text) => {
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write(`data: ${JSON.stringify({id: 'c', model, choices: [{index: 0, delta: {role: 'assistant', content: text}, finish_reason: null}]})}\n\n`);
    res.write(`data: ${JSON.stringify({id: 'c', model, choices: [{index: 0, delta: {}, finish_reason: 'stop'}]})}\n\n`);
    res.write(`data: ${JSON.stringify({id: 'c', model, choices: [], usage: {prompt_tokens: 120, completion_tokens: 40}})}\n\n`);
    res.end('data: [DONE]\n\n');
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const userMsg = body.messages.at(-1)?.content || '';
      const isStructured = Boolean(body.response_format || userMsg.includes('Reply with only one JSON object'));
      const text = isStructured
        ? JSON.stringify({markdown: '## High-effort synthesis\n\nRecorded cleanly.', feedback: {findings: [], questions: [], nextDirections: []}})
        : 'High-effort thinker result.\n<!-- loop:complete -->';
      sseReply(res, body.model, text);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

  async function mountRealOpenAINotebook(endpointSpec) {
    const dir = mkdtempSync(path.join(process.env.GOAL_LOOP_TEST_TMP || tmpdir(), 'adhd-w4-oai-real-'));
    const store = new Store(dir);
    const down = () => ({on() {}, async initialize() { throw new Error('not installed'); }, async close() { return {confirmed: true}; }});
    const runtime = new Runtime(store, {
      clientFactory: o => new HostRouter({
        ...o,
        codexFactory: down,
        claudeFactory: down,
        factories: {
          devin: down,
          ['openai:' + endpointSpec.name]: () => new OpenAICompatibleHost(endpointSpec, {env: {TEST_OAI_KEY: 'sk-test-123'}})
        }
      })
    });
    const sessionId = store.prepare({goal: 'Verify real OpenAI synthesis and per-token budget gating', requestId: 'req-real-oai-' + Math.random()});
    const web = await serve(runtime);
    t.after(async () => { await web.close(); await runtime.close(); store.close(); rmSync(dir, {recursive: true, force: true}); });

    const d = createMiniDom();
    const w = {};
    const ctx = {
      ...d.base, parent: w, window: w,
      location: {href: web.url(sessionId), hash: '', pathname: '/', search: '?session=' + sessionId},
      fetch: (pathUrl, options = {}) => fetch(web.origin + pathUrl, {...options, headers: {...options.headers, origin: web.origin}}),
      formBanner: () => {}, formToast: () => {}, formShowPane: () => {},
      renderResearchMarkdown: (el, md) => { el.textContent = md; },
      marked: {parse: s => s}, DOMPurify: {sanitize: s => s}, renderMathInElement: () => {}, renderVisualBlocks: () => {}
    };
    vm.runInNewContext(rendererSource + '\n' + studioSource + '\n' + browserSource, ctx);
    for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r));
    const cleanup = () => { for (const fn of d.listeners.pagehide || []) fn(); };
    return {d, runtime, store, sessionId, cleanup};
  }

  // 1. Model with efforts: ['high'] (NO 'default'!) -> BOTH thinker AND fallback tracker validate and synthesize!
  const nbHigh = await mountRealOpenAINotebook({
    name: 'localhigh', baseUrl, billing: 'local',
    models: [{id: 'reasoner-high', label: 'Reasoner High', contextTokens: 16384, efforts: ['high']}]
  });
  try {
    assert.equal(nbHigh.d.document.getElementById('start').disabled, false, 'local high-only model enables Start research');
    // Negative control (Devin Review): badInput on optional number input (e.g. '1e') must disable Start rather than submitting without a budget
    const optBudget = nbHigh.d.document.getElementById('native-max-tokens');
    optBudget.value = '';
    optBudget.validity = {badInput: true};
    optBudget.oninput();
    assert.equal(nbHigh.d.document.getElementById('start').disabled, true, 'badInput token budget must disable Start research even when budget is optional');
    assert.match(nbHigh.d.document.getElementById('native-tokens-note').textContent, /at least 10,000/);
    optBudget.validity = {badInput: false};
    optBudget.oninput();
    assert.equal(nbHigh.d.document.getElementById('start').disabled, false);

    nbHigh.d.document.getElementById('native-rounds').value = '1';
    nbHigh.d.document.getElementById('native-minutes').value = '1';
    await nbHigh.d.document.getElementById('start').onclick();
    for (let i = 0; i < 40 && !nbHigh.runtime.runs.get(nbHigh.sessionId); i++) await new Promise(r => setImmediate(r));
    await nbHigh.runtime.runs.get(nbHigh.sessionId).task;
    const st = nbHigh.runtime.status(nbHigh.sessionId);
    assert.equal(st.run.config.thinkers[0].reasoning, 'high');
    assert.equal(st.run.config.tracker.reasoning, 'high', 'fallback tracker must preserve high effort instead of unsupported default');
    assert.equal(st.run.recorder.status, 'current', 'real OpenAI tracker must validate and record published rounds');
    assert.equal(st.run.recordedCount, 1);
    assert.match(nbHigh.store.document(nbHigh.sessionId), /High-effort synthesis/);
  } finally { nbHigh.cleanup(); }

  // 2. Metered per-token endpoint -> fails closed without maxTokens (and with <10000), enables and succeeds once maxTokens >= 10000 is set!
  const nbMetered = await mountRealOpenAINotebook({
    name: 'metered', baseUrl, billing: 'per-token', apiKeyEnv: 'TEST_OAI_KEY',
    models: [{id: 'metered-high', label: 'Metered High', contextTokens: 16384, efforts: ['low', 'high']}]
  });
  try {
    const startBtn = nbMetered.d.document.getElementById('start');
    const budgetInput = nbMetered.d.document.getElementById('native-max-tokens');
    const budgetNote = nbMetered.d.document.getElementById('native-tokens-note');
    assert.equal(startBtn.disabled, true, 'per-token backend without maxTokens must keep Start research disabled');
    assert.equal(budgetNote.hidden, false);
    assert.match(budgetNote.textContent, /per token|token budget/i);

    // Invalid budget (<10000) stays disabled
    budgetInput.value = '500';
    budgetInput.oninput();
    assert.equal(startBtn.disabled, true, 'token budget below 10000 must keep Start research disabled');

    // Valid budget (>=10000) enables Start research and completes run cleanly under real per-token runtime enforcement!
    budgetInput.value = '50000';
    budgetInput.oninput();
    assert.equal(startBtn.disabled, false, 'valid maxTokens >= 10000 must enable Start research for per-token backend');
    nbMetered.d.document.getElementById('native-rounds').value = '1';
    nbMetered.d.document.getElementById('native-minutes').value = '1';
    await startBtn.onclick();
    for (let i = 0; i < 40 && !nbMetered.runtime.runs.get(nbMetered.sessionId); i++) await new Promise(r => setImmediate(r));
    await nbMetered.runtime.runs.get(nbMetered.sessionId).task;
    const st = nbMetered.runtime.status(nbMetered.sessionId);
    assert.equal(st.run.config.maxTokens, 50000);
    assert.equal(st.run.error, null, 'per-token run with maxTokens submitted by Live Notebook must succeed without admission error');
    assert.equal(st.run.recorder.status, 'current');
  } finally { nbMetered.cleanup(); }
});
