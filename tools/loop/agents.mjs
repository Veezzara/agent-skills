import { getHarness } from "../harness/adapters/index.mjs";

/**
 * @typedef {object} AgentSettings
 * @property {string} harness
 * @property {string} [model] Без модели выбор остаётся за адаптером.
 */

export function buildAgentSettings(harness, model) {
  getHarness(harness);
  if (model === undefined) return { harness };
  if (!model.trim()) throw Error("Нужна непустая модель");
  return { harness, model };
}

/**
 * @param {AgentSettings} defaults Настройки роли исполнителя.
 * @param {string} card Markdown тикета.
 * @returns {AgentSettings}
 */
export function selectExecutorSettings(defaults, card) {
  const overrides = {};
  let inSection = false;
  let fence;
  for (const line of card.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (/^#+\s/.test(line)) {
      inSection = line.trim() === "## Исполнитель";
      continue;
    }
    if (!inSection || !line.trim()) continue;
    const field = line.match(/^\s*(?:-\s+)?(harness|model):\s*(.*)$/);
    if (!field || Object.hasOwn(overrides, field[1])) {
      throw Error("Некорректная настройка исполнителя: " + line);
    }
    overrides[field[1]] = field[2].trim();
  }
  return buildAgentSettings(
    overrides.harness ?? defaults.harness,
    overrides.model ?? defaults.model,
  );
}
