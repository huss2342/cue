const test = require('node:test');
const assert = require('node:assert/strict');
const { MODES } = require('../src/prompts');

test('assist mode gives a direct answer in first person', () => {
  const system = MODES.assist.buildSystem(null);
  const text = system + '\n' + MODES.assist.build({ transcript: [], userText: '' });
  // System prompt must instruct to answer in first person with no preamble
  assert.match(text, /first person/i);
  assert.match(text, /no preamble|preamble/i);
});

test('say mode produces a spoken answer not a question', () => {
  const system = MODES.say.buildSystem(null);
  const text = system + '\n' + MODES.say.build({ transcript: [], userText: '' });
  assert.match(text, /say out loud|in first person/i);
  // Must instruct to write actual spoken words (not meta-instructions)
  assert.match(text, /actual words|Write the|2.5 sentences/i);
});

test('assist mode includes a typed user request', () => {
  const prompt = MODES.assist.build({ transcript: [], userText: 'Explain the tradeoff in plain English.' });
  assert.match(prompt, /User request or note/);
  assert.match(prompt, /Explain the tradeoff in plain English/);
});

test('every non-leetcode mode is optimized for spoken, glanceable answers', () => {
  for (const [name, mode] of Object.entries(MODES)) {
    if (name === 'leetcode') continue;
    const system = mode.buildSystem(null);
    assert.match(system, /speaking aloud/i, `${name} should optimize for speech`);
    assert.match(system, /short sentences/i, `${name} should require short sentences`);
    assert.match(system, /plain language/i, `${name} should require plain language`);
    assert.match(system, /raw LaTeX/i, `${name} should discourage raw LaTeX`);
    assert.match(system, /ordinary words first/i, `${name} should explain necessary math in words first`);
  }
});

test('say mode prioritizes the latest interviewer question while retaining context', () => {
  const prompt = MODES.say.build({
    transcript: [
      { channel: 'them', text: 'Tell me about yourself.' },
      { channel: 'you', text: 'I am a platform engineer.' },
      { channel: 'them', text: 'What did you personally own on that project?' }
    ],
    userText: ''
  });

  assert.match(prompt, /answer this first/i);
  assert.ok(prompt.indexOf('What did you personally own on that project?') < prompt.indexOf('Recent conversation for context only'));
  assert.ok(prompt.includes('Tell me about yourself.'), 'earlier turns should remain available as context');
  assert.match(MODES.say.buildSystem(null), /continue from their latest words without restarting/i);
});

test('say mode handles an empty transcript without inventing an interviewer question', () => {
  const prompt = MODES.say.build({ transcript: [], userText: '' });
  assert.match(prompt, /no interviewer question captured yet/i);
  assert.match(prompt, /without inventing context/i);
});

test('leetcode mode ignores context block and returns coding prompt', () => {
  const system = MODES.leetcode.buildSystem('IGNORED_CONTEXT');
  assert.match(system, /competitive programmer|coding problem/i);
  assert.ok(!system.includes('IGNORED_CONTEXT'), 'leetcode should not include context block');
});

test('followup mode returns a bullet list', () => {
  const system = MODES.followup.buildSystem(null);
  assert.match(system, /bullet list|bullets/i);
});

test('all modes have a build function', () => {
  for (const [name, mode] of Object.entries(MODES)) {
    assert.equal(typeof mode.build, 'function', `${name}.build must be a function`);
    assert.equal(typeof mode.buildSystem, 'function', `${name}.buildSystem must be a function`);
  }
});

// ── AI rules ────────────────────────────────────────────────────────────────
const RULES = 'Never use em-dashes.\nReply in 2-3 short bullet points.\nUse a casual tone.';

test('every non-leetcode mode injects AI rules into its system prompt', () => {
  for (const [name, mode] of Object.entries(MODES)) {
    if (name === 'leetcode') continue;
    const withRules = mode.buildSystem(null, RULES);
    assert.match(withRules, /--- USER RULES ---/, `${name}.buildSystem should append USER RULES block`);
    assert.ok(withRules.includes(RULES), `${name}.buildSystem should include the user's rules verbatim`);
  }
});

test('every non-leetcode mode returns the base prompt unchanged when no rules are set', () => {
  for (const [name, mode] of Object.entries(MODES)) {
    if (name === 'leetcode') continue;
    const without = mode.buildSystem(null, '');
    const blank = mode.buildSystem(null, null);
    assert.ok(!without.includes('USER RULES'), `${name} should not include USER RULES when aiRules is empty`);
    assert.ok(!blank.includes('USER RULES'), `${name} should not include USER RULES when aiRules is null`);
  }
});

test('leetcode mode never applies AI rules (coding answers stay strict)', () => {
  const withRules = MODES.leetcode.buildSystem(null, RULES);
  assert.ok(!withRules.includes('USER RULES'), 'leetcode must not include USER RULES');
  assert.ok(!withRules.includes(RULES), 'leetcode must not leak user rules into the prompt');
  assert.match(withRules, /competitive programmer/);
});

test('spoken modes tell the model not to use code formatting unless code is asked for', () => {
  for (const [name, mode] of Object.entries(MODES)) {
    if (name === 'leetcode') continue;
    const system = mode.buildSystem('', '');
    assert.match(system, /no backticks and no code blocks/, `${name} must forbid code formatting`);
    assert.match(system, /explicitly asks for code/, `${name} must still allow code when asked`);
  }
  assert.match(MODES.leetcode.buildSystem('', ''), /fenced code block/);
});

test('words-to-say modes are plain text so stray backticks are dropped before display', () => {
  assert.equal(MODES.say.plainText, true);
  assert.equal(MODES.answerThis.plainText, true);
  assert.ok(!MODES.leetcode.plainText);
  assert.ok(!MODES.assist.plainText);
});

test('non-coding modes ask for a human speaking voice; leetcode stays strict', () => {
  const { HUMAN_VOICE_RULES } = require('../src/prompts');
  assert.match(HUMAN_VOICE_RULES, /Use contractions/);
  assert.match(HUMAN_VOICE_RULES, /Do not use em dashes/);
  assert.match(HUMAN_VOICE_RULES, /Do not add fake personality/);
  for (const [name, mode] of Object.entries(MODES)) {
    const system = mode.buildSystem('', '');
    if (name === 'leetcode') assert.ok(!system.includes(HUMAN_VOICE_RULES));
    else assert.ok(system.includes(HUMAN_VOICE_RULES), `${name} must include the human voice rules`);
  }
});

test('the user\'s own AI rules still come after the built-in voice rules', () => {
  const system = MODES.say.buildSystem('', 'Always mention Python first.');
  const { HUMAN_VOICE_RULES } = require('../src/prompts');
  assert.ok(system.indexOf('Always mention Python first.') > system.indexOf(HUMAN_VOICE_RULES));
});

test('assist puts the interviewer\'s latest question first and tells the model to answer it', () => {
  const text = MODES.assist.build({ transcript: [
    { channel: 'them', text: 'Tell me about yourself.' },
    { channel: 'you', text: 'Sure, I am a software engineer.' },
    { channel: 'them', text: 'How does a load balancer decide where to send traffic?' },
  ], userText: '' });
  assert.match(text, /^Latest thing the interviewer said:\nHow does a load balancer decide where to send traffic\?/);
  assert.match(text, /otherwise answer the interviewer's latest question/);
  assert.match(MODES.assist.buildSystem('', ''), /If the interviewer just asked a question, answer that question/);
});

test('technical answers stay general instead of steering to the candidate\'s projects', () => {
  assert.match(MODES.say.buildSystem('', ''), /Do not bring in your own projects unless the question asks about your experience/);
  assert.match(MODES.assist.buildSystem('', ''), /do not bring in the candidate's own projects unless asked/);
});
