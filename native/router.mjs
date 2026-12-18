// Routes each research thread to the backend that serves it (see BACKENDS.md):
// codex (Codex app-server, ChatGPT login), claude (Claude Code CLI, Claude login),
// ACP agent profiles such as devin, and user-configured OpenAI-compatible endpoints
// (openai:<name>). A run can mix them, for example an Opus thinker with a Terra
// tracker. Backends are started only when a run needs them.
import {EventEmitter} from 'node:events';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {CodexClient} from './client.mjs';
import {ClaudeHost} from './claude.mjs';
import {processIdentityAsync, sameProcess} from './identity.mjs';

// Selections made before backends existed name only a model.
export const backendOf = s => s?.backend ?? (typeof s?.modelId === 'string' && s.modelId.startsWith('claude-') ? 'claude' : 'codex');

// Optional OpenAI-compatible endpoints: GOAL_LOOP_ENDPOINTS names a JSON file, else
// <data directory>/endpoints.json. Keys are read from the environment at request time.
export function endpointFile(cwd, env = process.env) {
  if (env.GOAL_LOOP_ENDPOINTS) return env.GOAL_LOOP_ENDPOINTS;
  const f = cwd ? join(cwd, 'endpoints.json') : null;
  return f && existsSync(f) ? f : null;
}

export class HostRouter extends EventEmitter {
  constructor({cwd, env = process.env, codexFactory = o => new CodexClient(o), claudeFactory = o => new ClaudeHost(o), factories = {}} = {}) {
    super(); this.cwd = cwd; this.env = env;
    this.factories = {codex: codexFactory, claude: claudeFactory, ...factories};
    this.hosts = new Map(); this.threads = new Map(); this.initializedBackends = new Set();
    this.connecting = new Map(); this.initializingHosts = new Map(); this.retiredHosts = new Set(); this.hostCloseCalls = new WeakMap();
    this.closing = false; this.closed = false; this.closeCycle = 0; this.closePromise = null; this.unavailable = {};
  }
  routerClosed() { return Object.assign(new Error('Host router is closed'), {code: 'HOST_CLOSED'}); }
  closeAndRetire(backend, host, identity = null) {
    if (!host) return Promise.resolve({confirmed: true});
    const existing = this.hostCloseCalls.get(host);
    if (existing && (existing.inflight || existing.confirmed || existing.cycle === this.closeCycle)) return existing.promise;
    const cycleAtStart = this.closeCycle;
    const state = {inflight: true, confirmed: false, cycle: cycleAtStart, promise: null};
    state.promise = (async () => {
      try {
        const r = typeof host.close === 'function'
          ? await Promise.resolve(host.close()).catch(() => ({confirmed: false}))
          : undefined;
        const procExited = !host.proc || host.proc.exitCode !== null || host.proc.signalCode !== null;
        const ok = r?.confirmed === true || (r === undefined && procExited);
        state.confirmed = ok;
        if (!ok && ![...this.retiredHosts].some(rec => rec.host === host)) {
          this.retiredHosts.add({backend, host, identity: identity ?? null, confirmed: false, closing: null, failedInCycle: cycleAtStart});
        }
        return {confirmed: ok};
      } finally {
        state.inflight = false;
      }
    })();
    this.hostCloseCalls.set(host, state);
    return state.promise;
  }
  // Every backend this installation could offer. ACP profiles and endpoints load lazily.
  async known() {
    const ids = Object.keys(this.factories);
    const {ACP_PROFILES, AcpHost} = await import('./acp.mjs');
    for (const p of ACP_PROFILES) if (!this.factories[p.id]) { this.factories[p.id] = o => new AcpHost({...o, profile: p.id}); ids.push(p.id); }
    const file = endpointFile(this.cwd, this.env);
    if (file) {
      const {parseEndpoints, OpenAICompatibleHost} = await import('./openai.mjs');
      // A broken endpoints file disables only the endpoints, never the other backends.
      let list = [];
      try { list = parseEndpoints(readFileSync(file, 'utf8')); delete this.unavailable.endpoints; }
      catch (e) { this.unavailable.endpoints = `${file}: ${e.code === 'ENOENT' ? 'file not found' : e.message}`; }
      for (const e of list) {
        const id = 'openai:' + e.name;
        if (!this.factories[id]) { this.factories[id] = o => new OpenAICompatibleHost({...o, endpoint: e}); ids.push(id); }
      }
    }
    return [...new Set(ids)];
  }
  // backends: the backend IDs a run will use; each must start. Omitted (catalog), every
  // known backend is tried and an unavailable one is reported, not fatal.
  // models: legacy form, mapped to backends by model ID.
  async initialize({backends, models} = {}) {
    if (this.closed || this.closing) throw this.routerClosed();
    const wanted = backends ?? models?.map(m => backendOf({modelId: m}));
    const strict = Boolean(wanted);
    const ids = wanted ? [...new Set(wanted)] : await this.known();
    if (this.closed || this.closing) throw this.routerClosed();
    if (wanted && ids.some(id => !this.factories[id])) {
      await this.known();
      if (this.closed || this.closing) throw this.routerClosed();
    }
    for (const id of ids) {
      if (this.closed || this.closing) throw this.routerClosed();
      const task = (async () => {
        let host = null, codexId = null;
        try {
          const factory = this.factories[id];
          if (!factory) throw new Error(`Unknown backend ${id}.` + (id.startsWith('openai:') && this.unavailable.endpoints ? ` Endpoints are unavailable: ${this.unavailable.endpoints}.` : '') + ' Read goal_loop_catalog for the backends this installation offers.');
          if (this.closed || this.closing) throw this.routerClosed();
          host = factory({cwd: this.cwd});
          const entry = {id, host, identity: null};
          this.initializingHosts.set(host, entry);
          const idTask = id === 'codex' && host.proc?.pid ? processIdentityAsync(host.proc.pid).then(ci => { entry.identity = ci; return ci; }).catch(() => null) : null;
          this.wire(host, id === 'codex', id);
          if (this.closed || this.closing) throw this.routerClosed();
          await host.initialize();
          if (this.closed || this.closing) throw this.routerClosed();
          if (id === 'codex') {
            codexId = idTask ? await idTask : (host.proc?.pid ? await processIdentityAsync(host.proc.pid) : null);
            entry.identity = codexId;
          }
          if (this.closed || this.closing) throw this.routerClosed();
          if (id === 'codex') this.codexIdentity = codexId;
          this.initializingHosts.delete(host);
          this.hosts.set(id, host);
          this.initializedBackends.add(id);
          host = null;
        } catch (e) {
          if (host) {
            const entry = this.initializingHosts.get(host);
            this.initializingHosts.delete(host);
            await this.closeAndRetire(id, host, codexId ?? entry?.identity ?? null);
          }
          throw e;
        }
      })();
      this.connecting.set(id, task);
      try {
        await task;
      } catch (e) {
        if (this.closed || this.closing) throw this.routerClosed();
        if (strict) throw e;
        this.unavailable[id] = e.message;
      } finally {
        if (this.connecting.get(id) === task) this.connecting.delete(id);
      }
    }
    if (this.closed || this.closing) throw this.routerClosed();
    if (!this.hosts.size) throw new Error('No research backend is available. ' + Object.entries(this.unavailable).map(([k, v]) => `${k}: ${v}`).join('. '));
    this.account = Object.fromEntries([...this.hosts].map(([id, h]) => [id, h.account]));
    return this;
  }
  get codex() { return this.hosts.get('codex') ?? null; }
  get claude() { return this.hosts.get('claude') ?? null; }
  wire(host, global, backend) {
    host.on('notification', m => this.emit('notification', m));
    host.on('forbiddenRequest', m => this.emit('forbiddenRequest', m));
    // Only the shared Codex app-server can take every Codex thread down at once.
    if (global) host.on('disconnect', e => {
      const err = e instanceof Error ? e : new Error(String(e ?? 'Host disconnected'));
      if (backend && !err.backend) err.backend = backend;
      const procExited = !host.proc || host.proc.exitCode !== null || host.proc.signalCode !== null;
      if (procExited) {
        if (err.threadClosed === undefined) err.threadClosed = true;
        if (err.turnEnded === undefined) err.turnEnded = true;
      }
      if (backend && this.hosts.get(backend) === host) {
        const priorIdentity = backend === 'codex' ? this.codexIdentity : null;
        this.hosts.delete(backend);
        if (backend === 'codex') this.codexIdentity = null;
        for (const [tid, h] of this.threads) if (h === host) this.threads.delete(tid);
        this.account = Object.fromEntries([...this.hosts].map(([id, h]) => [id, h.account]));
        if (!this.closing && !this.closed) {
          const record = {backend, host, identity: priorIdentity, confirmed: false, closing: null};
          this.retiredHosts.add(record);
          record.closing = (typeof host.close === 'function' ? Promise.resolve(host.close()) : Promise.resolve({confirmed: procExited}))
            .then(r => {
              const ok = r?.confirmed === true || (r === undefined && procExited);
              record.confirmed = ok;
              if (ok) this.retiredHosts.delete(record);
              return {confirmed: ok};
            }, () => { record.confirmed = false; return {confirmed: false}; });
        }
      }
      this.emit('disconnect', err);
    });
  }
  async confirmRetired(record) {
    if (record.confirmed) { this.retiredHosts.delete(record); return true; }
    if (record.closing) await record.closing;
    if (record.confirmed) { this.retiredHosts.delete(record); return true; }
    if (record.identity && sameProcess(record.identity) === 'dead') {
      record.confirmed = true; this.retiredHosts.delete(record); return true;
    }
    if (record.host?.proc && (record.host.proc.exitCode !== null || record.host.proc.signalCode !== null)) {
      record.confirmed = true; this.retiredHosts.delete(record); return true;
    }
    if (typeof record.host?.close === 'function') {
      const r = await Promise.resolve(record.host.close()).catch(() => ({confirmed: false}));
      if (r?.confirmed === true) { record.confirmed = true; this.retiredHosts.delete(record); return true; }
    }
    return false;
  }
  async ensureHost(id) {
    if (this.closed || this.closing) throw this.routerClosed();
    const current = this.hosts.get(id);
    if (current && !current.closed) return current;
    if (!this.initializedBackends.has(id)) {
      throw new Error(`Backend ${id} is unavailable` + (this.unavailable[id] ? ': ' + this.unavailable[id] : ''));
    }
    const inflight = this.connecting.get(id);
    if (inflight) return inflight;
    const task = (async () => {
      for (const record of [...this.retiredHosts].filter(r => r.backend === id)) {
        const ok = await this.confirmRetired(record);
        if (!ok) throw new Error(`Prior ${id} host exit is not confirmed; refusing replacement admission.`);
      }
      if (this.closed || this.closing) throw this.routerClosed();
      if (!this.factories[id]) {
        await this.known();
        if (this.closed || this.closing) throw this.routerClosed();
      }
      const factory = this.factories[id];
      if (!factory) throw new Error(`Unknown backend ${id}.`);
      let host = null, codexId = null;
      try {
        if (this.closed || this.closing) throw this.routerClosed();
        host = factory({cwd: this.cwd});
        const entry = {id, host, identity: null};
        this.initializingHosts.set(host, entry);
        const idTask = id === 'codex' && host.proc?.pid ? processIdentityAsync(host.proc.pid).then(ci => { entry.identity = ci; return ci; }).catch(() => null) : null;
        this.wire(host, id === 'codex', id);
        if (this.closed || this.closing) throw this.routerClosed();
        await host.initialize();
        if (this.closed || this.closing) throw this.routerClosed();
        if (id === 'codex') {
          codexId = idTask ? await idTask : (host.proc?.pid ? await processIdentityAsync(host.proc.pid) : null);
          entry.identity = codexId;
        }
        if (this.closed || this.closing) throw this.routerClosed();
        if (id === 'codex') this.codexIdentity = codexId;
        this.initializingHosts.delete(host);
        this.hosts.set(id, host);
        delete this.unavailable[id];
        this.account = Object.fromEntries([...this.hosts].map(([k, h]) => [k, h.account]));
        const admitted = host;
        host = null;
        return admitted;
      } catch (e) {
        if (host) {
          const entry = this.initializingHosts.get(host);
          this.initializingHosts.delete(host);
          await this.closeAndRetire(id, host, codexId ?? entry?.identity ?? null);
        }
        throw e;
      }
    })();
    this.connecting.set(id, task);
    try { return await task; } finally { if (this.connecting.get(id) === task) this.connecting.delete(id); }
  }
  hostFor(selection) {
    const id = backendOf(selection), host = this.hosts.get(id);
    if (!host || host.closed) throw new Error(`Backend ${id} is unavailable for ${selection?.modelId}` + (this.unavailable[id] ? ': ' + this.unavailable[id] : ''));
    return host;
  }
  validate(selection) { return this.hostFor(selection).validate(selection); }
  // Declared capabilities of one backend (see BACKENDS.md), or {} when it declares none.
  capabilities(backend) { return this.hosts.get(backend)?.catalog?.().capabilities ?? {}; }
  catalog() {
    const backends = [...this.hosts].map(([id, h]) => {
      const c = h.catalog();
      return {id, source: c.source, account: c.account ?? h.account, capabilities: c.capabilities ?? {}, models: (c.models ?? []).map(m => ({...m, backend: id}))};
    });
    return {verified: true, source: backends.map(b => b.id + ': ' + b.source).join(' + '), maxThinkers: 4, account: this.account,
      backends: backends.map(({models, ...b}) => b),
      ...(Object.keys(this.unavailable).length ? {unavailable: this.unavailable} : {}), models: backends.flatMap(b => b.models)};
  }
  async thread(selection, instructions, cwd, options) {
    const routerClosed = () => Object.assign(new Error('Host router is closed'), {code: 'HOST_CLOSED'});
    if (this.closed || this.closing) throw routerClosed();
    const id = backendOf(selection);
    let host = this.hosts.get(id);
    if (!host || host.closed) host = this.initializedBackends.has(id) ? await this.ensureHost(id) : this.hostFor(selection);
    const receipt = await host.thread(selection, instructions, cwd, options);
    if (this.closed || this.closing || this.hosts.get(id) !== host) {
      await host.release?.(receipt.threadId).catch(() => {});
      throw routerClosed();
    }
    this.threads.set(receipt.threadId, host);
    return {...receipt, backend: id};
  }
  request(method, params = {}, options) {
    const host = this.threads.get(params.threadId);
    if (!host) return Promise.reject(new Error('Unknown research thread'));
    return host.request(method, params, options);
  }
  async release(threadId) { const host = this.threads.get(threadId); this.threads.delete(threadId); await host?.release?.(threadId); }
  hostIdentity() {
    const members = [...(this.codexIdentity?.status === 'alive' ? [this.codexIdentity] : [])];
    for (const r of this.retiredHosts) if (!r.confirmed && r.identity?.status === 'alive') members.push(r.identity);
    for (const [id, h] of this.hosts) if (id !== 'codex') members.push(...(h.identities?.() ?? []));
    return members.length === 0 ? null : members.length === 1 ? members[0] : {members};
  }
  // Free read of the ChatGPT plan's usage pools; null when no Codex host runs.
  async rateLimits() { return this.codex && !this.codex.closed ? this.codex.request('account/rateLimits/read', {}, {timeoutMs: 10000}) : null; }
  get proc() { return this.codex?.proc; }
  async close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true; this.closed = true;
    const cycle = ++this.closeCycle;
    const promise = (async () => {
      const closeHostEntry = async (id, h) => {
        const identity = id === 'codex' ? this.codexIdentity : null;
        this.hosts.delete(id);
        if (id === 'codex') this.codexIdentity = null;
        for (const [tid, owner] of this.threads) if (owner === h) this.threads.delete(tid);
        const r = await this.closeAndRetire(id, h, identity);
        return r.confirmed;
      };
      const results = [];
      for (;;) {
        const active = [...this.hosts.entries()];
        const initEntries = [...this.initializingHosts.values()];
        const connecting = [...this.connecting.values()];
        if (!active.length && !initEntries.length && !connecting.length) break;
        const activeRes = await Promise.all([
          ...active.map(([id, h]) => closeHostEntry(id, h)),
          ...initEntries.map(entry => {
            this.initializingHosts.delete(entry.host);
            return this.closeAndRetire(entry.id, entry.host, entry.identity).then(r => r.confirmed);
          }),
        ]);
        results.push(...activeRes);
        if (connecting.length) await Promise.allSettled(connecting);
      }
      const retiredOk = await Promise.all([...this.retiredHosts].map(r => {
        if (r.failedInCycle === cycle) {
          if (r.identity && sameProcess(r.identity) === 'dead') { r.confirmed = true; this.retiredHosts.delete(r); return true; }
          if (r.host?.proc && (r.host.proc.exitCode !== null || r.host.proc.signalCode !== null)) { r.confirmed = true; this.retiredHosts.delete(r); return true; }
          return false;
        }
        return this.confirmRetired(r);
      }));
      const confirmed = results.every(Boolean) && retiredOk.every(Boolean);
      if (!confirmed && this.closePromise === promise) this.closePromise = null;
      return {confirmed};
    })();
    this.closePromise = promise;
    return promise;
  }
}
