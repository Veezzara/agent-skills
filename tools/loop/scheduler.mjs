/**
 * @param {Map<string, import("./plan.mjs").Ticket>} tickets
 * @param {string} [requestedId] Без ID подходит любой доступный тикет.
 */
export function selectAvailableTicket(tickets, requestedId) {
  for (const ticket of tickets.values()) {
    const { status, blockedBy } = ticket.state;
    if (requestedId !== undefined && ticket.state.id !== requestedId) continue;
    if (status !== "todo" || ticket.state.block) continue;

    const dependenciesDone = blockedBy.every(id => tickets.get(id)?.state.status === "done");
    if (dependenciesDone) return ticket;
  }
}

function selectNextAction(tickets) {
  for (const ticket of tickets.values()) {
    const { status, block, runs, fixFor } = ticket.state;
    if (block) continue;
    if (status === "ready-for-review" && !fixFor) return ticket;
    const last = runs?.at(-1);
    if (last?.stage !== status) continue;
    if (["error", "blocked", "preparation-error"].includes(last.outcome)) return ticket;
  }
  return selectAvailableTicket(tickets);
}

/**
 * Назначение синхронно меняет состояние тикета до первого ожидания.
 * @param {Map<string, import("./plan.mjs").Ticket>} tickets
 * @param {number} concurrency
 * @param {(ticket: import("./plan.mjs").Ticket) => Promise<unknown>} execute
 */
export async function scheduleTickets(tickets, concurrency, execute) {
  const active = new Set();
  try {
    while (true) {
      while (active.size < concurrency) {
        const ticket = selectNextAction(tickets);
        if (!ticket) break;
        const task = execute(ticket).finally(() => active.delete(task));
        active.add(task);
      }
      if (!active.size) return;
      await Promise.race(active);
    }
  } finally {
    await Promise.allSettled(active);
  }
}
