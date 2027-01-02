export const MAX_REPAIR_REQUESTS = 2;

export class ReplyError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReplyError";
  }
}

function parseJsonReply(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new ReplyError("Пустой ответ: ожидался JSON-объект");
  }
  const trimmed = text.trim();
  let source = trimmed;
  if (trimmed.startsWith("```")) {
    const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
    if (!match) {
      throw new ReplyError("Ожидался один JSON-блок в Markdown без текста до и после него");
    }
    source = match[1].trim();
  }
  let reply;
  try {
    reply = JSON.parse(source);
  } catch (error) {
    throw new ReplyError("Некорректный JSON: " + error.message);
  }
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
    throw new ReplyError("Ожидался JSON-объект");
  }
  return reply;
}

function requireStatus(reply, statuses) {
  if (!statuses.includes(reply.status)) {
    throw new ReplyError(
      "Поле status должно быть " + statuses.map(status => `"${status}"`).join(", "),
    );
  }
}

function requireText(reply, field, status) {
  if (typeof reply[field] !== "string" || !reply[field].trim()) {
    throw new ReplyError(`Для статуса ${status} нужно непустое строковое поле ${field}`);
  }
}

function parseFindings(items, field) {
  if (items === undefined) return [];
  if (!Array.isArray(items) || items.some(item => typeof item !== "string" || !item.trim())) {
    throw new ReplyError(`Поле ${field} должно быть массивом непустых строк`);
  }
  return items.map(item => item.trim());
}

function parseExecutorReply(text) {
  const reply = parseJsonReply(text);
  requireStatus(reply, ["ready-for-review", "blocked"]);
  if (reply.status === "blocked") {
    requireText(reply, "reason", reply.status);
    return { status: "blocked", reason: reply.reason };
  }
  requireText(reply, "result", reply.status);
  return { status: "ready-for-review", result: reply.result };
}

function parseReviewerReply(text) {
  const reply = parseJsonReply(text);
  requireStatus(reply, ["approved", "needs-fixes", "blocked"]);
  if (reply.status === "blocked") {
    requireText(reply, "reason", reply.status);
    return { status: "blocked", reason: reply.reason };
  }
  requireText(reply, "result", reply.status);
  const review = {
    status: reply.status,
    result: reply.result,
    inScope: parseFindings(reply.inScope, "inScope"),
    outOfScope: parseFindings(reply.outOfScope, "outOfScope"),
  };
  if (reply.status === "needs-fixes") {
    review.blockingFindings = parseFindings(reply.blockingFindings, "blockingFindings");
    if (!review.blockingFindings.length) {
      throw new ReplyError("Для статуса needs-fixes нужен непустой массив blockingFindings");
    }
  }
  return review;
}

/**
 * @typedef {{status: "ready-for-review", result: string} |
 *   {status: "blocked", reason: string}} ExecutorReply
 * @typedef {{status: "approved"|"needs-fixes", result: string, inScope: string[],
 *   outOfScope: string[], blockingFindings?: string[]} |
 *   {status: "blocked", reason: string}} ReviewerReply
 */

/**
 * Разбирает весь ответ роли: обычный JSON-объект или единственный Markdown-блок.
 * @returns {ExecutorReply | ReviewerReply}
 */
export function parseReply(role, text) {
  return role === "reviewer" ? parseReviewerReply(text) : parseExecutorReply(text);
}

const formats = {
  executor: [
    '{"status":"ready-for-review","result":"Что сделано и как проверено"}',
    '{"status":"blocked","reason":"Причина и условие продолжения"}',
  ].join("\n"),
  reviewer: [
    '{"status":"approved","result":"Обоснование приёмки и проверки","inScope":[],"outOfScope":[]}',
    '{"status":"needs-fixes","result":"Итог ревью","blockingFindings":["Дефект, место, последствия и способ проверки"],"inScope":[],"outOfScope":[]}',
    '{"status":"blocked","reason":"Причина и условие продолжения"}',
  ].join("\n"),
};

export function buildRepairPrompt(role, error) {
  const action = role === "reviewer" ? "Не проводи ревью заново." : "Не выполняй работу заново.";
  return `Предыдущий ответ не прошёл проверку: ${error}
Верни прежний результат одним JSON-объектом без пояснений и Markdown.
Формат ответа:
${formats[role] ?? formats.executor}
${action}`;
}
