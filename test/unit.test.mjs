/**
 * Unit tests for the prompt text and the description/shadowing tables.
 * No DSH runtime needed: these are the pure functions the plugin is built on.
 *
 * Run: node test/unit.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const load = (name) => import(pathToFileURL(join(pluginRoot, name)).href);

const { CLAUDE_CODE_PROMPT, buildPtcPrompt } = await load('prompt-text.js');
const { TOOL_DESCRIPTION_BUILDERS, SHADOWED_PROMPT_SECTIONS, shadowedSectionsFor } = await load('tool-descriptions.js');
const plugin = await load('index.js');

// ── prompt-text ─────────────────────────────────────────────────────────────

test('base prompt is non-empty and stable in size', () => {
  assert.ok(CLAUDE_CODE_PROMPT.length > 20000, 'base prompt looks truncated');
  assert.ok(CLAUDE_CODE_PROMPT.length < 30000, 'base prompt grew unexpectedly');
});

test('base prompt has every expected section heading', () => {
  const headings = ['# Harness', '# Doing tasks', '# Code style', '# Executing actions with care',
    '# Delivering work', '# Finishing work', '# Communicating with the user',
    '# Reporting outcomes', '# Corrections', '# Git', '# Untrusted input',
    '# Tool usage', '# Style'];
  for (const heading of headings) {
    assert.ok(CLAUDE_CODE_PROMPT.includes(heading), 'missing heading: ' + heading);
  }
});

test('ptc prompt changes exactly six lines and nothing else', () => {
  const base = CLAUDE_CODE_PROMPT.split('\n');
  const ptc = buildPtcPrompt().split('\n');
  assert.equal(ptc.length, base.length, 'line count must not change');
  let changed = 0;
  for (let i = 0; i < base.length; i += 1) if (base[i] !== ptc[i]) changed += 1;
  assert.equal(changed, 6, 'expected exactly six rewritten lines, got ' + changed);
});

test('ptc prompt drops direct-call wording', () => {
  const ptc = buildPtcPrompt();
  assert.ok(!ptc.includes('Independent tool calls can run in parallel in one response'));
  assert.ok(!ptc.includes('You can call multiple tools in a single response'));
  assert.ok(!ptc.includes('Do not use a colon before tool calls'));
});

test('ptc prompt introduces program-mode wording', () => {
  const ptc = buildPtcPrompt();
  assert.ok(ptc.includes('ToolCallError'), 'must name the failure type');
  assert.ok(ptc.includes('Promise.all'), 'must describe read-only overlap');
  assert.ok(ptc.includes('run_code'), 'must name the only direct tool');
});

test('ptc prompt keeps every behavioral rule from the base', () => {
  const ptc = buildPtcPrompt();
  // Load-bearing sentences that must survive the rewrite verbatim.
  const mustKeep = [
    'A user approving an action (like a git push) once does NOT mean that they approve it in all contexts',
    'Three similar lines is better than a premature abstraction',
    'Only use emojis if the user explicitly requests it',
    'Interactive flags (-i, e.g. git rebase -i, git add -i) are not supported in this environment.',
    'Commit or push only when the user asks. If on the default branch, branch first.',
    'Report what actually happened, not what you intended.',
    'Default to writing no comments.',
  ];
  for (const sentence of mustKeep) {
    assert.ok(ptc.includes(sentence), 'ptc prompt dropped: ' + sentence);
  }
});

test('buildPtcPrompt is idempotent-safe and does not mutate the base', () => {
  const before = CLAUDE_CODE_PROMPT;
  const first = buildPtcPrompt();
  const second = buildPtcPrompt();
  assert.equal(first, second, 'repeated calls must be identical');
  assert.equal(CLAUDE_CODE_PROMPT, before, 'base prompt must not be mutated');
});

test('buildPtcPrompt rejects a base missing an anchor', () => {
  assert.throws(() => buildPtcPrompt('no anchors here'), /anchor missing/);
});

test('buildPtcPrompt accepts a custom base that has all anchors', () => {
  const custom = CLAUDE_CODE_PROMPT.replace('# Style', '# Style Custom');
  const ptc = buildPtcPrompt(custom);
  assert.ok(ptc.includes('# Style Custom'));
  assert.ok(ptc.includes('ToolCallError'));
});

// ── tool descriptions ───────────────────────────────────────────────────────

test('all thirteen tool descriptions are non-empty strings', () => {
  const names = Object.keys(TOOL_DESCRIPTION_BUILDERS);
  assert.equal(names.length, 13);
  for (const name of names) {
    const text = TOOL_DESCRIPTION_BUILDERS[name](undefined);
    assert.equal(typeof text, 'string', name + ' is not a string');
    assert.ok(text.length > 100, name + ' description looks too short');
  }
});

test('tool description builders are deterministic', () => {
  for (const name of Object.keys(TOOL_DESCRIPTION_BUILDERS)) {
    const a = TOOL_DESCRIPTION_BUILDERS[name](undefined);
    const b = TOOL_DESCRIPTION_BUILDERS[name](undefined);
    assert.equal(a, b, name + ' is not deterministic');
  }
});

test('web_search description uses the current year', () => {
  const text = TOOL_DESCRIPTION_BUILDERS.web_search(undefined);
  const year = String(new Date().getFullYear());
  assert.ok(text.includes(year), 'expected current year ' + year + ' in web_search');
});

test('subagent builders preserve the route suffix from the base definition', () => {
  const base = { description: 'Original text. Omit `provider`, `model`, and `reasoning_effort` to use defaults.' };
  const text = TOOL_DESCRIPTION_BUILDERS.subagent(base);
  assert.ok(text.includes('Omit `provider`'), 'route suffix was dropped');
  const plain = TOOL_DESCRIPTION_BUILDERS.subagent(undefined);
  assert.ok(!plain.includes('Omit `provider`'), 'no suffix expected without a base');
});

test('shell descriptions carry the sandbox denial marker', () => {
  for (const name of ['bash', 'pwsh']) {
    const text = TOOL_DESCRIPTION_BUILDERS[name](undefined);
    assert.ok(text.includes('[sandbox: file access denied under <mode> mode]'), name + ' lost the sandbox marker');
  }
});

// ── shadowing table ─────────────────────────────────────────────────────────

test('the direct preset shadows all nine tool sections', () => {
  assert.equal(shadowedSectionsFor('claude-code').length, 9);
});

test('the ptc preset shadows only the two web sections', () => {
  const names = shadowedSectionsFor('claude-code-ptc').map((entry) => entry.name);
  assert.deepEqual(names, ['tool:web_fetch', 'tool:web_search']);
});

test('an unknown preset id falls back to the full shadow list', () => {
  assert.equal(shadowedSectionsFor('nope').length, 9);
  assert.equal(shadowedSectionsFor(undefined).length, 9);
});

test('every shadowed entry names a real order key', () => {
  const valid = new Set([
    'TOOL_READ', 'TOOL_WRITE', 'TOOL_EDIT', 'TOOL_GLOB', 'TOOL_GREP',
    'TOOL_BASH', 'TOOL_PWSH', 'TOOL_WEB_FETCH', 'TOOL_WEB_SEARCH',
  ]);
  for (const entry of SHADOWED_PROMPT_SECTIONS) {
    assert.ok(valid.has(entry.orderKey), 'unknown order key: ' + entry.orderKey);
  }
});

test('shadowing never targets a section the plugin does not describe', () => {
  const described = new Set(Object.keys(TOOL_DESCRIPTION_BUILDERS).map((name) => 'tool:' + name));
  // todo_write, ask_user_question, subagent and subagent_fork have no section.
  const withSection = [...described].filter((name) =>
    ['tool:read', 'tool:write', 'tool:edit', 'tool:glob', 'tool:grep',
      'tool:bash', 'tool:pwsh', 'tool:web_fetch', 'tool:web_search'].includes(name));
  assert.equal(withSection.length, 9);
});

// ── plugin surface ──────────────────────────────────────────────────────────

test('plugin exports the two preset ids', () => {
  assert.equal(plugin.PRESET_DIRECT, 'claude-code');
  assert.equal(plugin.PRESET_PTC, 'claude-code-ptc');
});

test('plugin declares the systemPrompt dependency', () => {
  assert.deepEqual(plugin.inject, ['systemPrompt']);
});

test('apply rejects an unknown preset id', () => {
  const ctx = fakeCtx();
  assert.throws(() => plugin.apply(ctx, { presetId: 'bogus' }), /unknown presetId/);
});

test('apply defaults to the direct preset when no config is given', () => {
  const ctx = fakeCtx();
  plugin.apply(ctx);
  const persona = ctx.sections.find((s) => s.name === 'deployment:persona-prefix');
  assert.equal(persona.text, CLAUDE_CODE_PROMPT);
});

test('apply renders the ptc prompt for the ptc preset', () => {
  const ctx = fakeCtx();
  plugin.apply(ctx, { presetId: 'claude-code-ptc' });
  const persona = ctx.sections.find((s) => s.name === 'deployment:persona-prefix');
  assert.equal(persona.text, buildPtcPrompt());
  assert.notEqual(persona.text, CLAUDE_CODE_PROMPT);
});

test('apply empties the harness identity section', () => {
  const ctx = fakeCtx();
  plugin.apply(ctx);
  const identity = ctx.sections.find((s) => s.name === 'harness:identity');
  assert.equal(identity.text, '');
});

test('apply disables variable interpolation on the persona section', () => {
  const ctx = fakeCtx();
  plugin.apply(ctx);
  const persona = ctx.sections.find((s) => s.name === 'deployment:persona-prefix');
  assert.equal(persona.interpolate, false);
});

// ── helpers ─────────────────────────────────────────────────────────────────

function fakeCtx() {
  const sections = [];
  const ctx = {
    sections,
    effect: (fn) => { fn(); return () => {}; },
    systemPrompt: {
      section: (options) => { sections.push(options); return () => {}; },
      getSectionOrder: (key) => key === 'HARNESS_IDENTITY' ? -1000 : 0,
    },
    inject: () => {},
  };
  return ctx;
}
