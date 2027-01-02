import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTicket } from "./plan.mjs";

function selectTicketFiles(directory, tickets) {
  let highest = 0;
  for (const id of tickets.keys()) {
    const match = /^T(\d+)$/.exec(id);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  for (let number = highest + 1; Number.isSafeInteger(number); number++) {
    const base = join(directory, "t" + String(number).padStart(2, "0") + "-review");
    if (!existsSync(base + ".md") && !existsSync(base + ".json")) {
      return { id: "T" + number, base };
    }
  }
  throw Error("Нет свободного номера тикета");
}

function addFindingTicket(directory, tickets, sourceId, finding, reviewFinding) {
  const { id, base } = selectTicketFiles(directory, tickets);
  const state = { id, status: "todo", blockedBy: [sourceId], reviewFinding };
  const title = id + ". " + finding.split(/\r?\n/, 1)[0];
  const card = `# ${title}

## Источники
Ревью тикета ${sourceId}

## Что делаем
${finding}

## Вне тикета
Остальные замечания ревью.

## Проверка
Проверить описанный сценарий по требованию из замечания.

## Результат
`;
  const path = base + ".json";
  const ticket = { state, path, title, card };
  createTicket(ticket);
  tickets.set(id, ticket);
}

function publishBacklog(path, content) {
  const temporaryPath = path + "." + randomUUID() + ".tmp";
  writeFileSync(temporaryPath, content, {
    flag: "wx",
    mode: statSync(path, { throwIfNoEntry: false })?.mode,
  });
  renameSync(temporaryPath, path);
}

function findExternalSection(card) {
  const section = /^##[ \t]+Находки вне спеки[ \t]*$/m.exec(card);
  const start = section ? section.index + section[0].length : card.length;
  const next = card.slice(start).search(/^#{1,2}[ \t]+/m);
  const end = next < 0 ? card.length : start + next;
  return { section, start, end };
}

export function readExternalFindings(directory) {
  const path = join(directory, "../backlog.md");
  if (!existsSync(path)) return [];
  const card = readFileSync(path, "utf8");
  const { start, end } = findExternalSection(card);
  const findings = [];
  for (const line of card.slice(start, end).split(/\r?\n/)) {
    if (/^[-*+]\s+/.test(line)) {
      findings.push(line.slice(2).trimStart());
    } else if (line.startsWith("  ") && findings.length) {
      findings[findings.length - 1] += "\n" + line.slice(2);
    }
  }
  return findings;
}

function appendExternalFindings(directory, sourceId, runId, findings) {
  const path = join(directory, "../backlog.md");
  const card = existsSync(path) ? readFileSync(path, "utf8") : "";
  const marker = `<!-- loop-review ${runId} -->`;
  if (card.split("\n").includes(marker)) return;

  const heading = "## Находки вне спеки";
  const { section, end } = findExternalSection(card);
  const entries = findings.map(text => "- " + sourceId + " — " + text.replace(/\r?\n/g, "\n  "));
  let prefix = card.slice(0, end);
  if (prefix && !prefix.endsWith("\n")) prefix += "\n";
  if (!section) prefix += (prefix ? "\n" : "") + heading + "\n";
  publishBacklog(path, prefix + marker + "\n" + entries.join("\n") + "\n\n" + card.slice(end));
}

/**
 * Под блокировкой плана обновляем также очередь текущего запуска.
 * @param {string} directory
 * @param {Map<string, import("./plan.mjs").Ticket>} tickets
 * @param {string} sourceId
 * @param {string} runId Идентификатор сохранённого ответа ревьюера.
 * @param {{inScope: string[], outOfScope: string[]}} review Неблокирующие находки.
 */
export function saveReviewFindings(directory, tickets, sourceId, runId, { inScope, outOfScope }) {
  const saved = new Set();
  for (const { state } of tickets.values()) {
    if (!state.fixFor && state.reviewFinding?.runId === runId) {
      saved.add(state.reviewFinding.index);
    }
  }
  for (const [index, finding] of inScope.entries()) {
    if (!saved.has(index)) {
      addFindingTicket(directory, tickets, sourceId, finding, { runId, index });
    }
  }
  if (outOfScope.length) appendExternalFindings(directory, sourceId, runId, outOfScope);
}
