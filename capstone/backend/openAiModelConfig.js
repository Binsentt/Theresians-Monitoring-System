const DEFAULT_OPENAI_MODEL = 'gpt-6.1-terra';

const resolveOpenAiModel = (environment = process.env) => {
  const configuredModel = typeof environment?.OPENAI_MODEL === 'string'
    ? environment.OPENAI_MODEL.trim()
    : '';
  return configuredModel || DEFAULT_OPENAI_MODEL;
};

module.exports = {
  DEFAULT_OPENAI_MODEL,
  resolveOpenAiModel,
};
