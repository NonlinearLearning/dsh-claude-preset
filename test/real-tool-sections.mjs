/**
 * Load the REAL dsh-tool-* plugins and assemble each preset, so the shadowing
 * contract is checked against the text those packages actually register.
 *
 * preview-prompt.mjs reproduces the tool sections as constants; this script
 * removes that assumption by mounting the packages themselves, with minimal
 * stub services for the ones they inject.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const dshModules = process.env.DSH_MODULES
  ?? join(process.env.APPDATA ?? '', 'npm/node_modules/@deepseek-ai/dsh/node_modules/');

const load = (specifier) => import(pathToFileURL(join(dshModules, specifier, 'lib/index.js')).href);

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
const { shadowedSectionsFor } = await import(pathToFileURL(join(pluginRoot, 'tool-descriptions.js')).href);

/** Minimal stubs for the services the tool packages inject. */
function provideStubs(root) {
  const cwd = process.cwd();
  root.provide('workingDirectory', {
    get: () => cwd,
    resolve: (value) => value,
    current: () => cwd,
  });
  root.provide('fs', {
    readTextFile: async () => ({ content: '' }),
    writeTextFile: async () => {},
    stat: async () => ({ isFile: () => true, size: 0 }),
  });
  root.provide('subprocess', {
    spawn: async () => ({ stdout: '', stderr: '', code: 0 }),
  });
  root.provide('shell', {
    kind: process.platform === 'win32' ? 'pwsh' : 'bash',
    run: async () => ({ stdout: '', stderr: '', code: 0 }),
  });
  root.provide('shellEnv', {
    env: {},
    describe: () => '',
  });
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

async function assemblePreset(presetId) {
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
        schemas: defs.map((definition) => projectToolSchema(definition, false)),
        knownNames: defs.map((definition) => definition.name),
      }),
      execute: async () => ({ results: [] }),
      sections: [],
    });
  }

  // Mount the real tool packages; they register both the tools and their sections.
  for (const pkg of [toolFs, toolFsSearch, toolBash, toolWeb]) {
    try {
      presetCtx.plugin(pkg);
    } catch (error) {
      console.log('mount failed ' + pkg.name + ': ' + String(error).slice(0, 120));
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 300));

  plugin.apply(presetCtx, { presetId });
  await new Promise((resolve) => setTimeout(resolve, 200));

  const agentKey = {};
  scopeMod.bindScopeParent(agentKey, presetKey);
  const { ctx: agentCtx, dispose: disposeAgent } = scopeMod.createScope(root, agentKey);
  await agentCtx.fiber?.await?.();
  for (const { name, orderKey } of shadowedSectionsFor(presetId)) {
    try {
      agentCtx.systemPrompt.section({ name, order: agentCtx.systemPrompt.getSectionOrder(orderKey), text: '' });
    } catch (error) {
      console.log('shadow failed ' + name + ': ' + String(error).slice(0, 100));
    }
  }

  const assembly = await agentCtx.systemPrompt.assemble({ scope: agentKey });
  await disposeAgent();
  await disposePreset();
  return assembly;
}

for (const presetId of ['claude-code', 'claude-code-ptc']) {
  const assembly = await assemblePreset(presetId);
  const toolSections = assembly.sections.filter((s) => s.name.startsWith('tool:'));
  const live = toolSections.filter((s) => (s.text ?? '').length > 0);
  console.log('\n=== ' + presetId + ' ===');
  console.log('tool:* sections registered: ' + toolSections.length);
  console.log('rendered: ' + (live.map((s) => s.name + ' (' + s.text.length + 'c)').join(', ') || 'none'));
  console.log('EMPTY:    ' + (toolSections.filter((s) => (s.text ?? '').length === 0).map((s) => s.name).join(', ') || 'none'));
  console.log('tools visible: ' + (assembly.tools ?? []).map((t) => t.name).join(','));
}
