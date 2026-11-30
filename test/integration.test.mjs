/**
 * Integration tests against the REAL DSH runtime and the REAL tool packages.
 *
 * These mount dsh-tool-fs, dsh-tool-fs-search, dsh-tool-bash and dsh-tool-web,
 * then assemble the prompt through dsh-system-prompt exactly as a live agent
 * would. Nothing here is a hand-copied constant.
 *
 * Run: node --test test/integration.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const dshModules = process.env.DSH_MODULES
  ?? join(process.env.APPDATA ?? '', 'npm/node_modules/@deepseek-ai/dsh/node_modules/');
const load = (name) => import(pathToFileURL(join(dshModules, name, 'lib/index.js')).href);

const { Context } = await load('@deepseek-ai/cordis');
const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
const { ToolsService, projectToolSchema } = await load('@deepseek-ai/dsh-tools');
const scopeMod = await load('@deepseek-ai/dsh-scope');
const ptcExecutor = await load('@deepseek-ai/dsh-tool-executor-ptc');
const toolFs = await load('@deepseek-ai/dsh-tool-fs');
const toolFsSearch = await load('@deepseek-ai/dsh-tool-fs-search');
const toolBash = await load('@deepseek-ai/dsh-tool-bash');
const toolWeb = await load('@deepseek-ai/dsh-tool-web');
const plugin = await import(pathToFileURL(join(pluginRoot, 'index.js')).href);
const { CLAUDE_CODE_PROMPT, buildPtcPrompt } = await import(pathToFileURL(join(pluginRoot, 'prompt-text.js')).href);
const { shadowedSectionsFor } = await import(pathToFileURL(join(pluginRoot, 'tool-descriptions.js')).href);

/** Minimal stubs for the services the tool packages inject. */
function provideStubs(root) {
  const cwd = process.cwd();
  root.provide('workingDirectory', { get: () => cwd, resolve: (v) => v, current: () => cwd });
  root.provide('fs', {
    readTextFile: async () => ({ content: '' }),
    writeTextFile: async () => {},
    stat: async () => ({ isFile: () => true, size: 0 }),
  });
  root.provide('subprocess', { spawn: async () => ({ stdout: '', stderr: '', code: 0 }) });
  root.provide('shell', {
    kind: process.platform === 'win32' ? 'pwsh' : 'bash',
    run: async () => ({ stdout: '', stderr: '', code: 0 }),
  });
  root.provide('shellEnv', { env: {}, describe: () => '' });
  root.provide('web', {
    fetchReady: () => true,
    searchReady: () => true,
    fetch: async () => ({ content: '' }),
    search: async () => ({ results: [] }),
  });
  root.provide('ptcRuntime', {
    language: 'typescript',
    programFormat: 'function-body',
    isolation: 'process',
    retainsState: false,
    release: () => {},
  });
}

/** Mount one preset end to end and return its assembled prompt. */
async function assemble(presetId) {
  const root = new Context();
  new SystemPrompt(root, { includeHarnessIdentity: true, personaPrefix: '' });
  new ToolsService(root, {});
  provideStubs(root);

  const presetKey = {};
  const { ctx: presetCtx, dispose: disposePreset } = scopeMod.createScope(root, presetKey);
  await presetCtx.fiber?.await?.();

  if (presetId === 'claude-code-ptc') {
    ptcExecutor.apply(presetCtx, {});
  } else {
    root.tools.setExecutor({
      describe: (defs) => ({
        schemas: defs.map((d) => projectToolSchema(d, false)),
        knownNames: defs.map((d) => d.name),
      }),
      execute: async () => ({ results: [] }),
      sections: [],
    });
  }

  for (const pkg of [toolFs, toolFsSearch, toolBash, toolWeb]) presetCtx.plugin(pkg);
  await new Promise((r) => setTimeout(r, 300));

  plugin.apply(presetCtx, { presetId });
  await new Promise((r) => setTimeout(r, 200));

  const agentKey = {};
  scopeMod.bindScopeParent(agentKey, presetKey);
  const { ctx: agentCtx, dispose: disposeAgent } = scopeMod.createScope(root, agentKey);
  await agentCtx.fiber?.await?.();

  for (const entry of shadowedSectionsFor(presetId)) {
    try {
      agentCtx.systemPrompt.section({ name: entry.name, order: agentCtx.systemPrompt.getSectionOrder(entry.orderKey), text: '' });
    } catch {
      // The mounted packages may not register this section in this preset.
    }
  }

  const assembly = await agentCtx.systemPrompt.assemble({ scope: agentKey });
  await disposeAgent();
  await disposePreset();
  return assembly;
}

const direct = await assemble('claude-code');
const ptc = await assemble('claude-code-ptc');

const textOf = (assembly, name) => assembly.sections.find((s) => s.name === name)?.text ?? '';
const toolSections = (assembly) => assembly.sections.filter((s) => s.name.startsWith('tool:'));
const liveToolSections = (assembly) => toolSections(assembly).filter((s) => (s.text ?? '').length > 0);

// ── prompt wiring ──────────────────────────────────────────────────────────

test('both presets replace the harness identity', () => {
  assert.equal(textOf(direct, 'harness:identity'), '');
  assert.equal(textOf(ptc, 'harness:identity'), '');
});

test('direct preset carries the base prompt verbatim', () => {
  assert.equal(textOf(direct, 'deployment:persona-prefix'), CLAUDE_CODE_PROMPT);
});

test('ptc preset carries the ptc prompt verbatim', () => {
  assert.equal(textOf(ptc, 'deployment:persona-prefix'), buildPtcPrompt());
});

test('the two presets differ by exactly the six rewritten lines', () => {
  const a = textOf(direct, 'deployment:persona-prefix').split('\n');
  const b = textOf(ptc, 'deployment:persona-prefix').split('\n');
  assert.equal(a.length, b.length);
  let changed = 0;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) changed += 1;
  assert.equal(changed, 6);
});

// ── shadowing in the merged assembly ───────────────────────────────────────

test('direct preset renders no tool section text at all', () => {
  assert.equal(liveToolSections(direct).length, 0);
});

test('direct preset empties every tool section the packages registered', () => {
  const registered = toolSections(direct).length;
  assert.ok(registered > 0, 'expected the tool packages to register sections');
  const empty = toolSections(direct).filter((s) => (s.text ?? '') === '').length;
  assert.equal(empty, registered);
});

test('ptc preset keeps the non-web tool sections', () => {
  const live = liveToolSections(ptc).map((s) => s.name);
  for (const name of ['tool:read', 'tool:write', 'tool:edit']) {
    assert.ok(live.includes(name), name + ' should stay visible in ptc mode');
  }
});

test('ptc preset shadows the two web sections', () => {
  assert.equal(textOf(ptc, 'tool:web_fetch'), '');
  assert.equal(textOf(ptc, 'tool:web_search'), '');
});

test('ptc preset never renders fewer tool sections than the direct preset', () => {
  assert.ok(liveToolSections(ptc).length >= liveToolSections(direct).length);
});

// ── executor behaviour ─────────────────────────────────────────────────────

test('direct preset exposes the tools the packages registered', () => {
  const names = (direct.tools ?? []).map((t) => t.name);
  assert.ok(names.includes('read'), 'read missing');
  assert.ok(names.includes('write'), 'write missing');
  assert.ok(!names.includes('run_code'), 'direct mode must not expose run_code');
});

test('ptc preset exposes run_code and nothing else', () => {
  assert.deepEqual((ptc.tools ?? []).map((t) => t.name), ['run_code']);
});

test('ptc preset injects the ptc-only instruction', () => {
  const text = textOf(ptc, 'tools:ptc-only');
  assert.ok(text.includes('only tool you can call directly'), 'ptc-only section missing');
});

test('ptc preset injects a non-trivial SDK declaration', () => {
  const text = textOf(ptc, 'tools:sdk');
  assert.ok(text.includes('declare const tools'), 'sdk declaration missing');
  assert.ok(text.includes('ToolArgsMap'), 'sdk arg map missing');
  assert.ok(text.length > 1500, 'sdk section looks too small: ' + text.length);
});

test('direct preset has no ptc sections', () => {
  assert.equal(textOf(direct, 'tools:ptc-only'), '');
  assert.equal(textOf(direct, 'tools:sdk'), '');
});

// ── section ordering ──────────────────────────────────────────────────────

test('ptc persona renders before the ptc-only instruction', () => {
  const names = ptc.sections.map((s) => s.name);
  assert.ok(names.indexOf('deployment:persona-prefix') < names.indexOf('tools:ptc-only'));
});

test('ptc sdk section renders after the tool sections', () => {
  const names = ptc.sections.map((s) => s.name);
  const sdk = names.indexOf('tools:sdk');
  for (const name of ['tool:read', 'tool:bash']) {
    const index = names.indexOf(name);
    if (index >= 0) assert.ok(index < sdk, name + ' must render before tools:sdk');
  }
});

test('no duplicate section names in either assembly', () => {
  for (const assembly of [direct, ptc]) {
    const names = assembly.sections.map((s) => s.name);
    assert.equal(names.length, new Set(names).size, 'duplicate section name');
  }
});
