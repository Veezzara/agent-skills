import { randomUUID } from "node:crypto";
import { readPlan, saveTicketState, withPlanLock } from "./plan.mjs";
import { scheduleTickets, selectAvailableTicket } from "./scheduler.mjs";
import {
  applyMerge, createReviewWorkspace, createTicketWorkspace,
  ensureTaskBranch, prepareMerge, removeReviewWorkspace,
} from "./git.mjs";
import {
  buildExecutorPrompt, buildReviewerPrompt, hasFinishedRun, runExecutor, runReviewer,
} from "./execution.mjs";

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
  if (run.role === "executor") {
    state.status = "in-progress";
    state.startedAt = new Date().toISOString();
  } else {
    state.status = "review";
  }
  state.runs ??= [];
  state.runs.push(run);
  saveTicketState(ticket);
}

async function executeTicket(planDirectory, ticket, harness, ref) {
  const { state } = ticket;
  const run = { runId: randomUUID(), harness, role: "executor" };
  let prompt;
  try {
    prompt = buildExecutorPrompt(planDirectory, ticket);
    state.workspace = createTicketWorkspace(planDirectory, run.runId, ref);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  return recordAgentRun(ticket, run, () => runExecutor(state, prompt, run));
}

async function recordAgentRun(ticket, run, launch) {
  const { state } = ticket;
  recordAssignment(ticket, run);

  let reply;
  try {
    reply = await launch();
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
  if (run.role === "reviewer") run.decision = reply.status;
  state.status = reply.status;
  saveTicketState(ticket);
  return { id: state.id, ...reply };
}

async function reviewTicket(directory, ticket, harness, ref) {
  const { state } = ticket;
  let run, path, prompt;
  try {
    const merge = prepareMerge(directory, ref, state);
    run = { runId: randomUUID(), harness, role: "reviewer", ...merge };
    prompt = buildReviewerPrompt(directory, ticket, merge);
    path = createReviewWorkspace(directory, merge.candidate);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  try {
    const reply = await recordAgentRun(ticket, run, () =>
      runReviewer(path, state.id, prompt, run)
    );
    if (reply.status === "approved") mergeApprovedTicket(directory, ref, ticket, run);
  } finally {
    releaseReviewWorkspace(directory, path, run);
  }
}

function releaseReviewWorkspace(directory, path, run) {
  try {
    if (hasFinishedRun(run.runId)) removeReviewWorkspace(directory, path);
  } catch (error) {
    console.warn("Не удалось освободить каталог ревью " + path, error.message);
  }
}

function mergeApprovedTicket(directory, ref, ticket, run) {
  try {
    applyMerge(directory, ref, run);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }
  ticket.state.status = "done";
  saveTicketState(ticket);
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
    const ref = ensureTaskBranch(planDirectory);
    await scheduleTickets(tickets, concurrency, ticket => {
      const action = ticket.state.status === "ready-for-review" ? reviewTicket : executeTicket;
      return action(planDirectory, ticket, harness, ref);
    });
    return { status: "idle" };
  });
}
