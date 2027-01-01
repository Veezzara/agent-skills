/**
 * @param {Map<string, import("./plan.mjs").Ticket>} tickets
 * @param {string} [requestedId] Без ID подходит любой доступный тикет.
 */
export function selectAvailableTicket(tickets, requestedId) {
  for (const ticket of tickets.values()) {
    const { status, blockedBy } = ticket.state;
    if (requestedId !== undefined && ticket.state.id !== requestedId) continue;
    if (status !== "todo") continue;

    const dependenciesDone = blockedBy.every(id => tickets.get(id)?.state.status === "done");
    if (dependenciesDone) return ticket;
  }
}

function selectNextAction(tickets) {
  for (const ticket of tickets.values()) {
    if (ticket.state.status === "ready-for-review" && !ticket.state.fixFor) return ticket;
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
