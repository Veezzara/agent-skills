import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * @typedef {object} AgentRun
 * @property {"executor"|"reviewer"} [role] В старых запусках исполнителя отсутствует.
 * @property {"in-progress"|"review"|"conflict"} [stage] Этап для продолжения новых запусков.
 * @property {string} [reviewPath] Отдельный каталог ревью до завершения проверки.
 * @property {string} [base] Версия ветки задачи для ревью или разрешения конфликта.
 * @property {string} [head] Коммит тикета для ревью или разрешения конфликта.
 * @property {string} [retryOf] runId первой попытки при автоматическом повторе.
 * @property {string} [candidate] Только у ревьюера — проверяемый коммит.
 * @property {{base: string, candidate: string}} [rebuilt] Последняя попытка
 * слияния после сдвига базы. Сохраняется до update-ref, исходное ревью не меняется.
 * @property {"approved"|"needs-fixes"} [decision] При явном решении ревьюера.
 * @property {string} runId
 * @property {string} harness
 * @property {string} [model] Отсутствует при выборе модели адаптером.
 * @property {string} [sessionId] Появляется при получении события с ID сессии.
 * @property {string} [repairOf] У запроса на исправление ответа — runId невалидной попытки.
 * @property {number} [repairAttempt] Номер запроса на исправление, начиная с 1.
 * @property {string} [repairReason] Ошибка проверки, которую нужно сообщить агенту.
 * @property {"success"|"blocked"|"error"|"preparation-error"|"invalid-reply"} [outcome]
 *   Отсутствует, пока исход неизвестен. При preparation-error поручение не подготовлено,
 *   harness не запускался. При invalid-reply ответ получен, но не прошёл проверку формата.
 * @property {string} [result] Итоговый ответ или причина остановки.
 */

/**
 * @typedef {object} TicketState
 * @property {string} id
 * @property {string} status
 * @property {string[]} blockedBy
 * @property {{runId: string, index: number}} [reviewFinding] Только для тикета из ревью.
 * Индекс в blockingFindings при fixFor, иначе в inScope.
 * @property {string} [fixFor] ID исходного тикета у блокирующего исправления.
 * @property {string} [startedAt] Время назначения первого исполнителя.
 * @property {{branch: string, path: string}} [workspace] У исправлений хранится только в исходном тикете.
 * @property {AgentRun[]} [runs] История с момента первого запуска.
 * @property {{reason: string, resumeStatus: string}} [block] Только при блокировке.
 */

/**
 * @typedef {object} Ticket
 * @property {TicketState} state Содержимое JSON.
 * @property {string} path Путь к JSON.
 * @property {string} title Заголовок H1.
 * @property {string} card Полный текст Markdown.
 */

export async function withPlanLock(directory, work) {
  const fd = openSync(directory, "r");
  try {
    // flock получает дескриптор каталога под номером 3. Родитель удерживает
    // блокировку до завершения work, даже когда JSON заменяется через rename.
    const lock = spawnSync("flock", ["-xn", "3"], {
      stdio: ["ignore", "ignore", "inherit", fd],
    });
    if (lock.error) throw lock.error;
    if (lock.status === 1) return { status: "busy" };
    if (lock.status !== 0) throw Error("Не удалось заблокировать план");
    restorePendingTickets(directory);
    return await work();
  } finally {
    closeSync(fd);
  }
}

function readRegularFile(path) {
  if (!lstatSync(path).isFile()) throw Error("Ожидался обычный файл " + path);
  return readFileSync(path, "utf8");
}

const pendingSuffix = ".json.loop-pending";

function restorePendingTickets(directory) {
  for (const name of readdirSync(directory)) {
    if (!name.endsWith(pendingSuffix)) continue;
    const base = join(directory, name.slice(0, -pendingSuffix.length));
    if (!lstatSync(base + ".md", { throwIfNoEntry: false })) continue;
    if (lstatSync(base + ".json", { throwIfNoEntry: false })) {
      throw Error("Тикет уже существует " + base);
    }
    renameSync(base + pendingSuffix, base + ".json");
  }
}

/** Создаёт пару под блокировкой плана. @param {Ticket} ticket */
export function createTicket({ state, path, card }) {
  const base = path.slice(0, -".json".length);
  const cardPath = base + ".md";
  if (lstatSync(path, { throwIfNoEntry: false }) ||
      lstatSync(cardPath, { throwIfNoEntry: false })) {
    throw Error("Тикет уже существует " + base);
  }

  // До публикации Markdown ответ можно обработать заново. После неё
  // следующий владелец блокировки завершит запись из готового JSON.
  const temporary = base + "." + randomUUID();
  writeFileSync(temporary + ".json.tmp", JSON.stringify(state, null, 2) + "\n", { flag: "wx" });
  writeFileSync(temporary + ".md.tmp", card, { flag: "wx" });
  renameSync(temporary + ".json.tmp", base + pendingSuffix);
  renameSync(temporary + ".md.tmp", cardPath);
  renameSync(base + pendingSuffix, path);
}

function findTicketPairs(directory) {
  const files = new Set(readdirSync(directory));
  const pairs = [];
  for (const name of files) {
    if (!name.endsWith(".md") && !name.endsWith(".json")) continue;

    const base = name.slice(0, name.lastIndexOf("."));
    const partner = base + (name.endsWith(".md") ? ".json" : ".md");
    if (!files.has(partner)) {
      throw Error("Неполная пара для " + name + ". Отсутствует " + partner);
    }
    if (name.endsWith(".json")) {
      pairs.push({ path: join(directory, name), cardPath: join(directory, partner) });
    }
  }
  return pairs;
}

/** @returns {Ticket} */
function readTicket({ path, cardPath }) {
  const state = JSON.parse(readRegularFile(path));
  const { id, status, blockedBy, runs = [] } = state;
  if (typeof id !== "string" || !id.trim() || !status ||
      !Array.isArray(blockedBy) || !Array.isArray(runs)) {
    throw Error("Некорректный тикет " + path);
  }

  const card = readRegularFile(cardPath);
  const title = card.match(/^#[ \t]+(.+)$/m)?.[1].trim();
  if (!title) throw Error("Нет H1 для " + id);
  return { state, path, title, card };
}

/** @returns {Map<string, Ticket>} */
export function readPlan(directory) {
  const tickets = new Map();
  for (const pair of findTicketPairs(directory)) {
    const ticket = readTicket(pair);
    const { id } = ticket.state;
    if (tickets.has(id)) throw Error("Некорректный тикет " + ticket.path);
    tickets.set(id, ticket);
  }
  return tickets;
}

/** @param {Ticket} ticket */
export function saveTicketState({ state, path }) {
  const temporaryPath = path + "." + process.pid + ".tmp";
  writeFileSync(temporaryPath, JSON.stringify(state, null, 2) + "\n", {
    flag: "wx",
    mode: lstatSync(path).mode,
  });
  renameSync(temporaryPath, path);
}
