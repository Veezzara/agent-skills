import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export function getFixes(tickets, originalId) {
  return [...tickets.values()].filter(ticket => ticket.state.fixFor === originalId);
}

/**
 * @param {Map<string, import("./plan.mjs").Ticket>} tickets План под блокировкой Loop.
 * @param {import("./plan.mjs").Ticket} original Проверенный тикет из задания ревью.
 * @param {string[]} findings По одному описанию дефекта с проверкой на карточку.
 */
export function createFixTickets(tickets, original, findings) {
  const fixFor = original.state.id;
  const source = basename(original.path, ".json") + ".md";
  const directory = dirname(original.path);
  const dependencyIds = new Set();
  for (const { state } of tickets.values()) {
    for (const id of state.blockedBy) dependencyIds.add(id);
  }
  let number = 1;
  for (const finding of findings) {
    let id, path;
    do {
      id = "T" + number++;
      path = join(directory, id + ".json");
    } while (tickets.has(id) || dependencyIds.has(id) || existsSync(path));
    const state = { id, status: "todo", blockedBy: [], fixFor };
    const title = id + ". Исправить замечание ревью " + fixFor;
    const card = `# ${title}

## Источники
Ревью [${fixFor}](${encodeURIComponent(source)})

## Что делаем
${finding}

## Проверка
Воспроизведи дефект и проверь исправление по критериям исходного тикета.

## Результат
`;
    writeFileSync(join(directory, id + ".md"), card, { flag: "wx" });
    writeFileSync(path, JSON.stringify(state, null, 2) + "\n", { flag: "wx" });
    tickets.set(id, { state, path, title, card });
  }
}
