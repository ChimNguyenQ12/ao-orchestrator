// Native Codex protocol values; never interpolate unvalidated text into CLI arguments.
export const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const cleanReasoningEffort = (value) => REASONING_LEVELS.includes(value) ? value : '';
export function reasoningArgument(agent, value) {
  if (value === undefined || value === '') return '';
  const effort = cleanReasoningEffort(value);
  if (!effort) throw new Error('Invalid reasoning effort');
  if (agent.id === 'claude') {
    if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw new Error('Invalid reasoning effort for Claude');
    return `--effort ${effort}`;
  }
  if (agent.id !== 'codex') throw new Error('Reasoning selection is not available for this agent');
  return `-c model_reasoning_effort=${effort}`;
}
