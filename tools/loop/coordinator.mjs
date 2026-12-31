import { randomUUID } from "node:crypto";
import { readPlan, saveTicketState, withPlanLock } from "./plan.mjs";
import { scheduleTickets, selectAvailableTicket } from "./scheduler.mjs";
import { createTicketWorkspace } from "./git.mjs";
import { buildExecutorPrompt, runExecutor } from "./execution.mjs";

/** @param {import("./plan.mjs").Ticket} ticket */
function blockTicket(ticket, reason) {
  const { state } = ticket;
  state.block = { reason, resumeStatus: state.status };
  state.status = "blocked";
  saveTicketState(ticket);
  return { id: state.id, status: state.status, reason };
}

function recordAssignment(ticket, run) {
  const { state } = ticket;
  state.status = "in-progress";
  state.startedAt = new Date().toISOString();
  state.runs ??= [];
  state.runs.push(run);
  saveTicketState(ticket);
}

async function executeTicket(planDirectory, ticket, harness) {
  const { state } = ticket;
  const run = { runId: randomUUID(), harness };
  let prompt;
  try {
    prompt = buildExecutorPrompt(planDirectory, ticket);
    state.workspace = createTicketWorkspace(planDirectory, run.runId);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  recordAssignment(ticket, run);

  let reply;
  try {
    reply = await runExecutor(state, prompt, run);
  } catch (error) {
    run.result = error.message;
    return blockTicket(ticket, error.message);
  }

  if (reply.status === "blocked") {
    run.outcome = "blocked";
    run.result = reply.reason;
    return blockTicket(ticket, reply.reason);
  }

  run.outcome = "success";
  run.result = reply.result;
  state.status = reply.status;
  saveTicketState(ticket);
  return { id: state.id, ...reply };
}

export function runSingleTicket(planDirectory, harness) {
  return withPlanLock(planDirectory, () => {
    const ticket = selectAvailableTicket(readPlan(planDirectory));
    if (!ticket) return { status: "idle" };
    return executeTicket(planDirectory, ticket, harness);
  });
}

export function runLoop(planDirectory, harness, concurrency) {
  return withPlanLock(planDirectory, async () => {
    const tickets = readPlan(planDirectory);
    await scheduleTickets(tickets, concurrency, ticket =>
      executeTicket(planDirectory, ticket, harness)
    );
    return { status: "idle" };
  });
}
