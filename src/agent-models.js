import { binOf, which, cleanModel } from './agents.js';
import { codexUsage, codexUsageFresh, claudeModelCatalog } from './info.js';
import { cleanReasoningEffort } from './reasoning.js';

// Reuse native metadata queries; listing choices never sends an inference prompt.
const nativeCodex = async ({ installed, refresh }) => {
  const cached = codexUsage({ installed });
  return refresh || (installed && !cached?.models?.length) ? codexUsageFresh({ installed }) : cached;
};

export async function agentModelChoices(agent, { cwd, refresh = false, codex = nativeCodex, claude = claudeModelCatalog } = {}) {
  const binaryPath = which(binOf(agent)), installed = !!binaryPath;
  let found = [], live = false, cliDefaultModel = '', configuredReasoningEffort = '';
  if (agent.id === 'codex' && installed) {
    const result = await codex({ installed, refresh });
    found = result?.models || [];
    live = !!result?.live;
    cliDefaultModel = cleanModel(result?.cliDefaultModel);
    configuredReasoningEffort = cleanReasoningEffort(result?.configuredReasoningEffort);
  } else if (agent.id === 'claude' && installed) {
    const options = { installed, command: `"${binaryPath}"`, binaryPath, cwd, force: refresh };
    let result = await claude(options);
    if (result.loading) result = await claude({ ...options, force: true });
    found = result.models || [];
    live = !!result.live;
  }
  const models = new Map();
  for (const row of [...found, ...(agent.id === 'claude' && live ? [] : agent.models || [])]) {
    const id = cleanModel(row?.id);
    if (!id || models.has(id)) continue;
    const model = { id, name: String(row.name || id).slice(0, 160), isDefault: !!row.isDefault };
    if (agent.id === 'codex') {
      model.reasoningEfforts = (row.supportedReasoningEfforts || []).filter(e => cleanReasoningEffort(e?.reasoningEffort)).map(e => ({ id: e.reasoningEffort, name: e.reasoningEffort.charAt(0).toUpperCase() + e.reasoningEffort.slice(1), description: String(e.description || '').slice(0, 300) }));
      model.defaultReasoningEffort = cleanReasoningEffort(row.defaultReasoningEffort);
    } else if (agent.id === 'claude' && Array.isArray(row.reasoningEfforts)) {
      model.reasoningEfforts = row.reasoningEfforts.filter(e => ['low', 'medium', 'high', 'xhigh', 'max'].includes(e.id)).map(e => ({ id: e.id, name: e.name || e.id, description: String(e.description || '').slice(0, 300) }));
    }
    models.set(id, model);
  }
  const defaultModel = cleanModel(agent.model);
  if (defaultModel && !models.has(defaultModel)) models.set(defaultModel, { id: defaultModel, name: defaultModel, configured: true });
  return { agent: agent.id, defaultModel, models: [...models.values()], live, cliDefaultModel, configuredReasoningEffort };
}
