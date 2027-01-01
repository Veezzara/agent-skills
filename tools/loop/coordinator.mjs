import { randomUUID } from "node:crypto";
import { createFixTickets, getFixes } from "./fixes.mjs";
import { readPlan, saveTicketState, withPlanLock } from "./plan.mjs";
import { scheduleTickets, selectAvailableTicket } from "./scheduler.mjs";
import {
  applyMerge, checkResolution, checkTicketWorkspace, createReviewWorkspace,
  createTicketWorkspace, ensureTaskBranch, prepareConflict, prepareMerge, removeReviewWorkspace,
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
  if (run.role === "executor" && state.status !== "conflict") {
    state.status = "in-progress";
    state.startedAt = new Date().toISOString();
  } else if (run.role === "reviewer") {
    state.status = "review";
  }
  state.runs ??= [];
  state.runs.push(run);
  saveTicketState(ticket);
}

async function executeTicket(planDirectory, tickets, ticket, harness, ref) {
  const { state } = ticket;
  const run = { runId: randomUUID(), harness, role: "executor" };
  let prompt, workspace;
  try {
    const original = tickets.get(state.fixFor);
    prompt = buildExecutorPrompt(planDirectory, ticket, original);
    if (state.fixFor) {
      checkTicketWorkspace(planDirectory, original.state);
      workspace = original.state.workspace;
    } else {
      workspace = createTicketWorkspace(planDirectory, run.runId, ref);
      state.workspace = workspace;
    }
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  return recordAgentRun(ticket, run, () => runExecutor({ id: state.id, workspace }, prompt, run));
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

async function reviewTicket(directory, tickets, ticket, harness, ref) {
  const { state } = ticket;
  let run, path, prompt;
  try {
    const merge = prepareMerge(directory, ref, state);
    if (merge.conflict) return resolveConflict(directory, ticket, harness, merge);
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
    if (reply.status === "needs-fixes") {
      createFixTickets(tickets, ticket, reply.blockingFindings);
    }
    if (reply.status === "approved") {
      return mergeApprovedTicket(directory, ref, ticket, run, getFixes(tickets, state.id));
    }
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

function mergeApprovedTicket(directory, ref, ticket, run, fixes) {
  try {
    const conflict = applyMerge(directory, ref, ticket.state.id, run);
    if (conflict) return resolveConflict(directory, ticket, run.harness, conflict);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }
  for (const merged of [ticket, ...fixes]) {
    merged.state.status = "done";
    saveTicketState(merged);
  }
}

// Продолжаем в занятом слоте планировщика, чтобы не назначить конфликт дважды.
function resolveConflict(directory, ticket, harness, merge) {
  const { state } = ticket;
  state.status = "conflict";
  prepareConflict(directory, state, merge);
  const prompt = buildExecutorPrompt(directory, ticket);
  const run = { runId: randomUUID(), harness, role: "executor" };
  return recordAgentRun(ticket, run, async () => {
    const reply = await runExecutor(state, prompt, run);
    if (reply.status === "ready-for-review") checkResolution(directory, state, merge);
    return reply;
  });
}

export function runSingleTicket(planDirectory, harness) {
  return withPlanLock(planDirectory, () => {
    const tickets = readPlan(planDirectory);
    const ticket = selectAvailableTicket(tickets);
    if (!ticket) return { status: "idle" };
    return executeTicket(planDirectory, tickets, ticket, harness);
  });
}

export function runLoop(planDirectory, harness, concurrency) {
  return withPlanLock(planDirectory, async () => {
    const tickets = readPlan(planDirectory);
    const ref = ensureTaskBranch(planDirectory);
    await scheduleTickets(tickets, concurrency, ticket => {
      const action = ticket.state.status === "todo" ? executeTicket : reviewTicket;
      return action(planDirectory, tickets, ticket, harness, ref);
    });
    return { status: "idle" };
  });
}
