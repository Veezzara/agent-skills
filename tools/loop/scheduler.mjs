/** @param {Map<string, import("./plan.mjs").Ticket>} tickets */
export function selectAvailableTicket(tickets) {
  for (const ticket of tickets.values()) {
    const { status, blockedBy } = ticket.state;
    if (status !== "todo") continue;

    const dependenciesDone = blockedBy.every(id => tickets.get(id)?.state.status === "done");
    if (dependenciesDone) return ticket;
  }
}
