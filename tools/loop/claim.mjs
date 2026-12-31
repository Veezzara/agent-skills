import { realpathSync } from "node:fs";
import { readPlan, saveTicketState, withPlanLock } from "./plan.mjs";
import { selectAvailableTicket } from "./scheduler.mjs";

function claimTicket(directory, requestedId) {
  return withPlanLock(directory, () => {
    const ticket = selectAvailableTicket(readPlan(directory), requestedId);
    if (!ticket) return { status: "idle" };

    const { state } = ticket;
    state.status = "in-progress";
    state.startedAt = new Date().toISOString();
    saveTicketState(ticket);
    return { id: state.id, status: state.status, path: ticket.path };
  });
}

const [directory, requestedId, ...extra] = process.argv.slice(2);
if (!directory || extra.length) {
  throw Error("Использование: node claim.mjs ПУТЬ/tickets [ID]");
}

const result = await claimTicket(realpathSync(directory), requestedId);
console.log(JSON.stringify(result));
