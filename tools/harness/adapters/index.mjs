import opencode from "./opencode.mjs";
import codex from "./codex.mjs";

/**
 * parseEvent возвращает только данные текущего события.
 * @typedef {Object} HarnessEvent
 * @property {string} [sessionId] Идентификатор из события сессии.
 * @property {string} [failure] Сообщение о подтверждённой ошибке.
 * @property {string} [text] Текст ответа текущего шага.
 * @property {boolean} [complete] true завершает ответ, false сбрасывает
 *   промежуточный текст. Отсутствует, пока шаг продолжается.
 */
const harnesses = { opencode, codex };
export default harnesses;

export function getHarness(name) {
  if (!Object.hasOwn(harnesses, name)) throw Error(`Неизвестный харнесс: ${name}`);
  return harnesses[name];
}
