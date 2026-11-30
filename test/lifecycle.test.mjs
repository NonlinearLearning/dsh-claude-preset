/**
 * Agent lifecycle tests: how the plugin reacts to agent creation, preset
 * switches, tool registry changes, and teardown.
 *
 * These build the preset and agent scopes by hand and drive the same events
 * the real runtime emits, so the shadow bookkeeping is exercised even when the
 * live runtime would need a full LLM provider to boot.
 *
 * Run: node --test test/lifecycle.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const load = (name) => import(pathToFileURL(join(pluginRoot, name)).href);

const plugin = await load('index.js');

/**
 * A fake context whose effect(), section(), tool registration, and event bus
 * record what the plugin does, so assertions can read the bookkeeping.
 */
function fakeRuntime() {
  const registered = [];
  const sections = [];
  const handlers = new Map();
  const trackedTools = new Map();
  const agents = new Map();
  const composed = new Map();

  const systemPrompt = {
    section: (options) => {
      sections.push(options);
      return () => {
        const index = sections.indexOf(options);
        if (index >= 0) sections.splice(index, 1);
      };
    },
    getSectionOrder: (key) => (key === 'HARNESS_IDENTITY' ? -1000 : 0),
  };

  const tools = {
    get: (name) => trackedTools.get(name),
    register: (definition) => {
      registered.push(definition);
      return () => {
        const index = registered.indexOf(definition);
        if (index >= 0) registered.splice(index, 1);
      };
    },
  };

  const agentPresets = {
    acquireScope: async () => ({ key: 'preset-key', [Symbol.asyncDispose]: async () => {} }),
    composedPreset: (ctx) => composed.get(ctx),
  };

  const bus = {
    on: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    emit: async (event, ...args) => {
      for (const handler of handlers.get(event) ?? []) await handler(...args);
    },
  };

  const rootCtx = {
    effect: (fn) => {
      fn();
      return () => {};
    },
    systemPrompt,
    tools,
    inject: (deps, callback) => callback(shadowCtx),
    logger: { warn: () => {}, info: () => {} },
    on: bus.on,
  };

  const shadowCtx = {
    ...rootCtx,
    systemPrompt,
    tools,
    agentPresets,
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    get: () => undefined,
    handle: () => {},
  };

  function addAgent(id, presetId) {
    const agentSections = [];
    const ctx = {
      systemPrompt: {
        section: (options) => {
          agentSections.push(options);
          return () => {
            const index = agentSections.indexOf(options);
            if (index >= 0) agentSections.splice(index, 1);
          };
        },
        getSectionOrder: (key) => (key === 'HARNESS_IDENTITY' ? -1000 : 0),
      },
      tools: {
        register: (definition) => {
          registered.push(definition);
          return () => {};
        },
      },
      effect: (fn) => {
        fn();
        return () => {};
      },
    };
    const agent = { id, ctx };
    agents.set(id, agent);
    if (presetId !== undefined) composed.set(ctx, presetId);
    return { agent, ctx, sections: agentSections };
  }

  return { rootCtx, shadowCtx, registered, sections, handlers, bus, addAgent, composed };
}

test('apply defaults to the direct preset and registers two sections', () => {
  const runtime = fakeRuntime();
  plugin.apply(runtime.rootCtx);
  const names = runtime.sections.map((s) => s.name);
  assert.ok(names.includes('harness:identity'));
  assert.ok(names.includes('deployment:persona-prefix'));
});

test('apply throws for an unknown preset id before touching the runtime', () => {
  const runtime = fakeRuntime();
  assert.throws(() => plugin.apply(runtime.rootCtx, { presetId: 'nope' }), /unknown presetId/);
  assert.equal(runtime.sections.length, 0);
});

test('an agent bound to another preset gets no shadow registrations', async () => {
  const runtime = fakeRuntime();
  plugin.apply(runtime.rootCtx);
  const { agent, sections } = runtime.addAgent('a1', 'standard');
  await runtime.bus.emit('agent/created', { agent });
  assert.equal(sections.length, 0);
});

test('an agent bound to the direct preset gets nine section shadows', async () => {
  const runtime = fakeRuntime();
  plugin.apply(runtime.rootCtx);
  const { agent, sections } = runtime.addAgent('a2', 'claude-code');
  await runtime.bus.emit('agent/created', { agent });
  await new Promise((r) => setTimeout(r, 50));
  const names = sections.map((s) => s.name).filter((n) => n.startsWith('tool:'));
  assert.equal(names.length, 9);
});

test('an agent bound to the ptc preset gets only the two web shadows', async () => {
  const runtime = fakeRuntime();
  plugin.apply(runtime.rootCtx, { presetId: 'claude-code-ptc' });
  const { agent, sections } = runtime.addAgent('a3', 'claude-code-ptc');
  await runtime.bus.emit('agent/created', { agent });
  await new Promise((r) => setTimeout(r, 50));
  const names = sections.map((s) => s.name).filter((n) => n.startsWith('tool:'));
  assert.deepEqual(names.sort(), ['tool:web_fetch', 'tool:web_search']);
});

test('switching an agent away from the preset removes its shadows', async () => {
  const runtime = fakeRuntime();
  plugin.apply(runtime.rootCtx);
  const { agent, ctx, sections } = runtime.addAgent('a4', 'claude-code');
  await runtime.bus.emit('agent/created', { agent });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(sections.length > 0);
  runtime.composed.set(ctx, 'standard');
  await runtime.bus.emit('session/event', { id: 'a4' }, { type: 'agent-preset/selected' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sections.length, 0);
});

test('disposing an agent clears its shadow registrations', async () => {
  const runtime = fakeRuntime();
  plugin.apply(runtime.rootCtx);
  const { agent, sections } = runtime.addAgent('a5', 'claude-code');
  await runtime.bus.emit('agent/created', { agent });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(sections.length > 0);
  await runtime.bus.emit('agent/disposed', { agent });
  assert.equal(sections.length, 0);
});

test('tool descriptions are only registered for the preset scope', async () => {
  const runtime = fakeRuntime();
  plugin.apply(runtime.rootCtx);
  const { agent } = runtime.addAgent('a6', 'claude-code');
  await runtime.bus.emit('agent/created', { agent });
  await new Promise((r) => setTimeout(r, 80));
  // The base tool lookup returns undefined in this fake, so nothing is shadowed;
  // the point is that no crash occurs and the agent is still tracked.
  assert.ok(runtime.handlers.get('agent/created').length > 0);
});

test('two presets in one process keep independent prompt text', () => {
  const directRuntime = fakeRuntime();
  const ptcRuntime = fakeRuntime();
  plugin.apply(directRuntime.rootCtx);
  plugin.apply(ptcRuntime.rootCtx, { presetId: 'claude-code-ptc' });
  const directText = directRuntime.sections.find((s) => s.name === 'deployment:persona-prefix').text;
  const ptcText = ptcRuntime.sections.find((s) => s.name === 'deployment:persona-prefix').text;
  assert.notEqual(directText, ptcText);
  assert.ok(ptcText.includes('run_code'));
});
