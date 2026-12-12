const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_OPENAI_MODEL, resolveOpenAiModel } = require('./openAiModelConfig');

test('uses the approved server-side default when OPENAI_MODEL is unset or blank', () => {
  assert.equal(DEFAULT_OPENAI_MODEL, 'gpt-6.1-terra');
  assert.equal(resolveOpenAiModel({}), 'gpt-6.1-terra');
  assert.equal(resolveOpenAiModel({ OPENAI_MODEL: '   ' }), 'gpt-6.1-terra');
});

test('uses a trimmed server-side OPENAI_MODEL override', () => {
  assert.equal(resolveOpenAiModel({ OPENAI_MODEL: '  gpt-6.1-luna  ' }), 'gpt-6.1-luna');
});
