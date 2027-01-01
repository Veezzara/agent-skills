import { saveReviewFindings } from "./findings.mjs";
import { randomUUID } from "node:crypto";
import { readPlan, saveTicketState, withPlanLock } from "./plan.mjs";
import { scheduleTickets, selectAvailableTicket } from "./scheduler.mjs";
import {
  applyMerge, createReviewWorkspace, createTicketWorkspace,
  checkResolution, ensureTaskBranch, prepareConflict, prepareMerge, removeReviewWorkspace,
} from "./git.mjs";
import {
  buildExecutorPrompt, buildReviewerPrompt, hasFinishedRun, observeAgent, startAgent,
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

  return processAgentRun(planDirectory, ticket, run, prompt);
}

/** При восстановлении prompt отсутствует — назначение уже записано. */
async function processAgentRun(directory, ticket, run, prompt, tickets) {
  const { state } = ticket;
  if (prompt !== undefined) recordAssignment(ticket, run);

  let reply;
  try {
    if (prompt !== undefined) {
      const cwd = run.reviewPath ?? state.workspace.path;
      await startAgent(cwd, state.id, prompt, run);
    }
    reply = await observeAgent(run);
    if (state.status === "conflict" && reply.status === "ready-for-review") {
      checkResolution(directory, state, run);
    }
    if (run.role === "reviewer" && reply.status !== "blocked") {
      saveReviewFindings(directory, tickets, state.id, reply);
    }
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

async function reviewTicket(directory, ticket, harness, ref, tickets) {
  const { state } = ticket;
  let run, prompt;
  try {
    const merge = prepareMerge(directory, ref, state);
    if (merge.conflict) return resolveConflict(directory, ticket, harness, merge);
    run = { runId: randomUUID(), harness, role: "reviewer", ...merge };
    prompt = buildReviewerPrompt(directory, ticket, merge);
    run.reviewPath = createReviewWorkspace(directory, merge.candidate);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  return processReview(directory, ticket, run, ref, tickets, prompt);
}

async function processReview(directory, ticket, run, ref, tickets, prompt) {
  try {
    const reply = await processAgentRun(directory, ticket, run, prompt, tickets);
    if (reply.status === "approved") return mergeApprovedTicket(directory, ref, ticket, run);
  } finally {
    if (run.reviewPath) releaseReviewWorkspace(directory, run);
  }
}

function releaseReviewWorkspace(directory, run) {
  try {
    if (hasFinishedRun(run.runId)) removeReviewWorkspace(directory, run);
  } catch (error) {
    console.warn("Не удалось освободить каталог ревью " + run.reviewPath, error.message);
  }
}

function mergeApprovedTicket(directory, ref, ticket, run) {
  try {
    const conflict = applyMerge(directory, ref, ticket.state.id, run);
    if (conflict) return resolveConflict(directory, ticket, run.harness, conflict);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }
  ticket.state.status = "done";
  saveTicketState(ticket);
}

// Продолжаем в занятом слоте планировщика, чтобы не назначить конфликт дважды.
function resolveConflict(directory, ticket, harness, merge) {
  const { state } = ticket;
  state.status = "conflict";
  prepareConflict(directory, state, merge);
  const prompt = buildExecutorPrompt(directory, ticket);
  const run = { runId: randomUUID(), harness, role: "executor", base: merge.base, head: merge.head };
  return processAgentRun(directory, ticket, run, prompt);
}

function resumeRuns(directory, tickets, ref) {
  const resumed = [];
  for (const ticket of tickets.values()) {
    const { status, runs } = ticket.state;
    const run = runs?.at(-1);
    if (!run?.runId || run.outcome || run.result !== undefined) continue;
    if (status === "review" && run.role === "reviewer") {
      resumed.push(processReview(directory, ticket, run, ref, tickets));
    } else if (["in-progress", "conflict"].includes(status) && run.role !== "reviewer") {
      resumed.push(processAgentRun(directory, ticket, run));
    }
  }
  return resumed;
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
    const resumed = resumeRuns(planDirectory, tickets, ref);
    await scheduleTickets(tickets, concurrency, resumed, ticket => {
      if (ticket.state.status === "ready-for-review") {
        return reviewTicket(planDirectory, ticket, harness, ref, tickets);
      }
      return executeTicket(planDirectory, ticket, harness, ref);
    });
    return { status: "idle" };
  });
}
