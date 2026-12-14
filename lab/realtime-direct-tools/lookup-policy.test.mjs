import test from 'node:test';
import assert from 'node:assert/strict';
import {directInstructions,routerNotes,VOICE_HANDOFF_RULE} from './session.mjs';
import {TOOLS} from './tools.mjs';
import {GPT_LIVE_SELF_TOOL} from './gpt-live-router.mjs';
import {gptLiveDelegationPolicy} from './gpt-live-provider.mjs';
import {toolBriefs} from './capabilities.mjs';

// One rule for every model: look up the caller's people, projects and plans before answering about them.
const RULE = /认人认事/u;

test('a function-tool model is told to look up people and projects it does not know before answering', () => {
  const text = directInstructions([{id: 'memory_search', description: '记忆'}], '', 'seedrealtime', {surface: 'phone'});
  assert.match(text, RULE);
  assert.match(VOICE_HANDOFF_RULE, /quick|一两秒/u);
  // The speed rule is about handing work to the backend, not about a quick lookup of its own.
  assert.match(VOICE_HANDOFF_RULE, /深挖说的是交后台，不是这种快查/u);
});

test('the GPT Live router reads the same rule, and saying it itself is not chosen for someone it does not know', () => {
  assert.match(routerNotes({}), RULE);
  assert.match(GPT_LIVE_SELF_TOOL.description, /没讲明的人/u);
  // The quick chooser sees only the first 300 characters of a description.
  assert.ok(GPT_LIVE_SELF_TOOL.description.length <= 300);
});

test('GPT Live itself is told to hand over a lookup for people, projects and plans it has nothing on', () => {
  const policy = gptLiveDelegationPolicy(new Set(['memory_search', 'web_search', 'delegate_to_v']));
  assert.match(policy, /先委派去查记忆再答/u);
  assert.match(policy, /有取舍的看法/u);
  assert.match(toolBriefs(new Set(['memory_search'])).join('\n'), /一两秒/u);
});

test('memory_search says what it holds, that it is quick, and how to write a query that finds a person', () => {
  const tool = TOOLS.find(item => item.name === 'memory_search');
  assert.match(tool.description, /一两秒/u);
  assert.match(tool.description, /照来电者说的原样/u);
  assert.ok(tool.description.slice(0, 300).includes('先查再答'));
});
