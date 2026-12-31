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
