'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const candidate = process.env.TOOLKIT_CANDIDATE;
if (!candidate || !path.isAbsolute(candidate)) throw new Error('TOOLKIT_CANDIDATE must be an absolute work directory');
// 所有测试有界，防止错误状态机让验收无限挂起。
const boundedTest = (name, fn) => test(name, { timeout: 3000 }, fn);
const runtimeDir = path.join(candidate, 'runtime');
const { decodeReadArgs } = require(path.join(runtimeDir, 'decode.js'));
const { normalizeLegacy } = require(path.join(runtimeDir, 'result.js'));
const { createRuntime } = require(path.join(runtimeDir, 'runtime.js'));
const { createRegistry } = require(path.join(runtimeDir, 'registry.js'));
const { createReadFileAdapter } = require(path.join(runtimeDir, 'adapters/readFile.js'));
const { createLegacyAdapter } = require(path.join(runtimeDir, 'adapters/legacy.js'));

function assertCode(fn, code) {
  assert.throws(fn, (error) => error && error.code === code);
}

function makeRegistry(executors = {}) {
  const entries = {};
  for (const name of ['ShellRun', 'ShellAwait', 'ShellKill', 'WriteFile', 'EditFile', 'Search']) {
    entries[name] = createLegacyAdapter(name, executors[name] || (async () => ({ output: '', details: {} })));
  }
  // [合同演进 2026-10-04] 默认假结果同步为 protocol-v1（ReadFile 已直产），
  // 否则经 protocol-v1 严格校验会被拒。
  entries.ReadFile = createReadFileAdapter(executors.ReadFile
    || (async () => ({ protocolVersion: 1, status: 'success', output: '小说正文', data: {}, meta: { complete: true } })));
  return createRegistry(entries);
}

boundedTest('decodeReadArgs accepts typed and decimal-string positive integers', () => {
  const raw = { path: ' book.txt ', offset: '2', limit: 10, cwd: '/must-not-leak' };
  const decoded = decodeReadArgs(raw);
  assert.deepEqual(decoded, { path: ' book.txt ', offset: 2, limit: 10 });
  assert.equal(raw.offset, '2');
});

boundedTest('decodeReadArgs rejects invalid integer forms with INVALID_ARGUMENT', () => {
  for (const value of [null, true, false, 0, -1, 1.2, '', ' 2', '2 ', '1e2', 'Infinity', Number.MAX_SAFE_INTEGER + 1]) {
    assertCode(() => decodeReadArgs({ path: 'x', offset: value }), 'INVALID_ARGUMENT');
  }
  assertCode(() => decodeReadArgs({ path: '' }), 'INVALID_ARGUMENT');
  assertCode(() => decodeReadArgs({ path: true }), 'INVALID_ARGUMENT');
});

boundedTest('normalizeLegacy preserves empty output and details without mutating input', () => {
  const legacy = { output: '', details: { status: 'ok', marker: 1 } };
  const normalized = normalizeLegacy('ReadFile', legacy, 'inv-1');
  assert.equal(normalized.status, 'success');
  assert.equal(normalized.output, '');
  assert.deepEqual(normalized.data, legacy.details);
  assert.equal(normalized.meta.complete, true);
  assert.equal(legacy.details.marker, 1);
});

boundedTest('normalizeLegacy maps binary blocked and command failures', () => {
  const binary = normalizeLegacy('ReadFile', { output: 'blocked', details: { status: 'binary_blocked' } }, 'i');
  assert.equal(binary.status, 'error');
  assert.equal(binary.error.code, 'UNSUPPORTED_CONTENT');

  const failed = normalizeLegacy('ShellRun', { output: 'bad', details: { status: 'error', exitCode: 2, handle: 'h1' } }, 'i');
  assert.equal(failed.status, 'error');
  assert.equal(failed.error.code, 'COMMAND_FAILED');
  assert.deepEqual(failed.task, { state: 'failed', handle: 'h1' });
});

boundedTest('normalizeLegacy distinguishes running, succeeded, and unknown tasks', () => {
  const running = normalizeLegacy('ShellAwait', { output: 'later', details: { status: 'still_running', handle: 'h' } }, 'i');
  assert.equal(running.status, 'success');
  assert.deepEqual(running.task, { state: 'running', handle: 'h' });
  assert.equal(running.meta.complete, false);

  const done = normalizeLegacy('ShellAwait', { output: 'ok', details: { status: 'done', exitCode: 0 } }, 'i');
  assert.deepEqual(done.task, { state: 'succeeded' });

  const unknown = normalizeLegacy('ShellAwait', { output: 'unknown', details: { status: 'done' } }, 'i');
  assert.deepEqual(unknown.task, { state: 'unknown' });
  assert.equal(unknown.meta.partialReason, 'unknown');
});

boundedTest('runtime routes ReadFile and keeps trusted context separate from raw args', async () => {
  let received;
  // [合同演进 2026-10-04] ReadFile 已按裁定 B 直产 protocol-v1（不再经 legacy 桥）。
  // 假执行器同步返回 protocol-v1 形态；断言仍聚焦「路由 / 可信上下文 / 不入 state」不变。
  const registry = makeRegistry({ ReadFile: async (args, ctx, state) => {
    received = { args, ctx, state };
    return { protocolVersion: 1, status: 'success', output: '正文', data: {}, meta: { complete: true } };
  }});
  const services = { getLegacyStateStore() { throw new Error('ReadFile must not acquire state'); } };
  const runtime = createRuntime({ registry, services, config: { cwd: '/configured', limits: { budget: { maxBytes: 100 } }, authorization: { role: 'trusted' } } });
  const result = await runtime.execute({ tool: 'ReadFile', path: 'book.txt', offset: '2', authorization: { role: 'model' } }, { requestIp: '127.0.0.1', sourceNode: 'local' });
  assert.equal(result.status, 'success');
  assert.equal(result.result.output, '正文');
  assert.equal(received.args.offset, 2);
  assert.equal(received.ctx.cwd, '/configured');
  assert.deepEqual(received.ctx.budget, { maxBytes: 100 });
  assert.equal(received.state, undefined);
  assert.equal(received.args.authorization, undefined);
  await runtime.shutdown();
});

boundedTest('runtime rejects cancelled calls before executor', async () => {
  let called = false;
  const runtime = createRuntime({ registry: makeRegistry({ ReadFile: async () => { called = true; return { output: 'bad', details: {} }; } }) });
  const controller = new AbortController();
  controller.abort();
  const result = await runtime.execute({ tool: 'ReadFile', path: 'x' }, { signal: controller.signal });
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'CANCELLED');
  assert.equal(called, false);
});

boundedTest('runtime converts executor exceptions into host-visible errors', async () => {
  const runtime = createRuntime({ registry: makeRegistry({ ReadFile: async () => { throw Object.assign(new Error('no such file'), { code: 'ENOENT' }); } }) });
  const result = await runtime.execute({ tool: 'ReadFile', path: 'missing' });
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'NOT_FOUND');
  assert.equal(result.result.error.code, 'NOT_FOUND');
  assert.equal('stack' in result.result, false);
});

boundedTest('runtime lifecycle initializes once, drains calls, and shuts down idempotently', async () => {
  let initCount = 0;
  let shutdownCount = 0;
  let release;
  const services = {
    async initialize() { initCount++; },
    async shutdown() { shutdownCount++; },
  };
  const runtime = createRuntime({ registry: makeRegistry({ ReadFile: async () => new Promise(resolve => { release = () => resolve({ output: 'ok', details: {} }); }) }), services });
  await Promise.all([runtime.initialize(), runtime.initialize()]);
  assert.equal(initCount, 1);
  const call = runtime.execute({ tool: 'ReadFile', path: 'x' });
  await new Promise(resolve => setImmediate(resolve));
  const closing = runtime.shutdown();
  const rejected = await runtime.execute({ tool: 'ReadFile', path: 'y' });
  assert.equal(rejected.status, 'error');
  assert.equal(rejected.code, 'RUNTIME_CLOSED');
  release();
  await call;
  await closing;
  await runtime.shutdown();
  assert.equal(shutdownCount, 1);
});

boundedTest('invalid routes return host-visible errors', async () => {
  const runtime = createRuntime({ registry: makeRegistry() });
  for (const args of [null, [], {}, { tool: 'Unknown' }]) {
    const result = await runtime.execute(args);
    assert.equal(result.status, 'error');
    assert.equal(result.code, 'INVALID_ARGUMENT');
  }
  await runtime.shutdown();
});

boundedTest('failed initialization is not retried and cleanup runs once', async () => {
  let starts = 0, stops = 0;
  const runtime = createRuntime({ registry: makeRegistry(), services: {
    async initialize() { starts++; throw new Error('init failure'); },
    async shutdown() { stops++; },
  } });
  for (let i = 0; i < 2; i++) {
    assert.equal((await runtime.execute({ tool: 'ReadFile', path: 'x' })).code, 'INTERNAL_ERROR');
  }
  assert.equal(starts, 1);
  await Promise.all([runtime.shutdown(), runtime.shutdown()]);
  assert.equal(stops, 1);
});

boundedTest('legacy adapters only acquire state for Shell', async () => {
  let acquired = 0;
  const state = {};
  const services = { async getLegacyStateStore() { acquired++; return state; } };
  for (const tool of ['ShellRun', 'ShellAwait', 'ShellKill', 'WriteFile', 'EditFile', 'Search']) {
    const legacy = { output: '', details: {} };
    let received;
    const adapter = createLegacyAdapter(tool, async (...args) => { received = args; return legacy; });
    assert.equal(await adapter.execute({}, { limits: { budget: { maxBytes: 64 } } }, services), legacy);
    assert.deepEqual(received[1].budget, { maxBytes: 64 });
    assert.equal(received[2], tool.startsWith('Shell') ? state : undefined);
  }
  assert.equal(acquired, 3);
});

boundedTest('malformed results fail and old kill remains unverified', () => {
  for (const value of [null, [], { output: 1 }, { details: [] }]) {
    assertCode(() => normalizeLegacy('ReadFile', value, 'i'), 'INTERNAL_ERROR');
  }
  const killed = normalizeLegacy('ShellKill', { details: { status: 'killed' } }, 'i');
  assert.equal(killed.task.state, 'unknown');
  assert.equal(killed.meta.partialReason, 'unverified_termination');
});

boundedTest('registry contains exactly the seven public tool names when supplied', () => {
  const registry = makeRegistry();
  assert.deepEqual([...registry.keys()], ['ShellRun', 'ShellAwait', 'ShellKill', 'ReadFile', 'WriteFile', 'EditFile', 'Search']);
});
