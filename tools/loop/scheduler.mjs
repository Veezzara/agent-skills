import { getFixes } from "./fixes.mjs";

/**
 * @param {Map<string, import("./plan.mjs").Ticket>} tickets
 * @param {string} [requestedId] Без ID подходит любой доступный тикет.
 */
export function selectAvailableTicket(tickets, requestedId) {
  for (const ticket of tickets.values()) {
    const { status, blockedBy } = ticket.state;
    if (requestedId !== undefined && ticket.state.id !== requestedId) continue;
    if (status !== "todo" || ticket.state.block) continue;

    if (ticket.state.fixFor) {
      const { fixFor } = ticket.state;
      if (tickets.get(fixFor)?.state.status !== "needs-fixes") continue;
      const fixes = getFixes(tickets, fixFor);
      if (fixes.some(fix => fix.state.status === "in-progress")) continue;
    }

    const dependenciesDone = blockedBy.every(id => tickets.get(id)?.state.status === "done");
    if (dependenciesDone) return ticket;
  }
}

function canResume({ state }) {
  const last = state.runs?.at(-1);
  return !state.block && last?.stage === state.status &&
    ["error", "blocked", "preparation-error"].includes(last.outcome);
}

function selectNextAction(tickets) {
  for (const ticket of tickets.values()) {
    const { id, status, block, fixFor } = ticket.state;
    if (block) continue;
    if (!fixFor && (status === "approved" || status === "ready-for-review")) return ticket;
    if (!fixFor && status === "needs-fixes") {
      const fixes = getFixes(tickets, id);
      if (fixes.length && fixes.every(fix => fix.state.status === "ready-for-review")) {
        return ticket;
      }
    }
    if (!canResume(ticket)) continue;
    if (fixFor) {
      const fixes = getFixes(tickets, fixFor);
      if (fixes.some(fix => fix.state.status === "in-progress" && !canResume(fix))) continue;
    }
    return ticket;
  }
  return selectAvailableTicket(tickets);
}

/**
 * Назначение синхронно меняет состояние тикета до первого ожидания.
 * @param {Map<string, import("./plan.mjs").Ticket>} tickets
 * @param {number} concurrency
 * @param {Promise<unknown>[]} resumed Уже назначенные работы занимают места с самого старта.
 * @param {(ticket: import("./plan.mjs").Ticket) => Promise<unknown>} execute
 */
export async function scheduleTickets(tickets, concurrency, resumed, execute) {
  const active = new Set();
  function track(work) {
    const task = work.finally(() => active.delete(task));
    active.add(task);
  }

  for (const work of resumed) track(work);
  try {
    while (true) {
      while (active.size < concurrency) {
        const ticket = selectNextAction(tickets);
        if (!ticket) break;
        track(execute(ticket));
      }
      if (!active.size) return;
      await Promise.race(active);
    }
  } finally {
    await Promise.allSettled(active);
  }
}
