import { selectExecutorSettings } from "./agents.mjs";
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

function createExecutorRun(ticket, executor) {
  const settings = selectExecutorSettings(executor, ticket.card);
  return { runId: randomUUID(), role: "executor", ...settings };
}

async function executeTicket(planDirectory, ticket, executor, ref) {
  const { state } = ticket;
  let run, prompt;
  try {
    run = createExecutorRun(ticket, executor);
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
      saveReviewFindings(directory, tickets, state.id, run.runId, reply);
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

async function reviewTicket(directory, ticket, agents, ref, tickets) {
  const { state } = ticket;
  let run, prompt;
  try {
    const merge = prepareMerge(directory, ref, state);
    if (merge.conflict) return resolveConflict(directory, ticket, agents.executor, merge);
    run = { runId: randomUUID(), role: "reviewer", ...agents.reviewer, ...merge };
    prompt = buildReviewerPrompt(directory, ticket, merge);
    run.reviewPath = createReviewWorkspace(directory, merge.candidate);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  return processReview(directory, ticket, run, ref, tickets, agents.executor, prompt);
}

async function processReview(directory, ticket, run, ref, tickets, executor, prompt) {
  try {
    const reply = await processAgentRun(directory, ticket, run, prompt, tickets);
    if (reply.status === "approved") {
      return mergeApprovedTicket(directory, ref, ticket, run, executor);
    }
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

function mergeApprovedTicket(directory, ref, ticket, run, executor) {
  try {
    const conflict = applyMerge(directory, ref, ticket.state.id, run);
    if (conflict) return resolveConflict(directory, ticket, executor, conflict);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }
  ticket.state.status = "done";
  saveTicketState(ticket);
}

// Продолжаем в занятом слоте планировщика, чтобы не назначить конфликт дважды.
function resolveConflict(directory, ticket, executor, merge) {
  const { state } = ticket;
  const run = { ...createExecutorRun(ticket, executor), base: merge.base, head: merge.head };
  state.status = "conflict";
  prepareConflict(directory, state, merge);
  const prompt = buildExecutorPrompt(directory, ticket);
  return processAgentRun(directory, ticket, run, prompt);
}

function resumeRuns(directory, tickets, ref, executor) {
  const resumed = [];
  for (const ticket of tickets.values()) {
    const { status, runs } = ticket.state;
    const run = runs?.at(-1);
    if (!run?.runId || run.outcome || run.result !== undefined) continue;
    if (status === "review" && run.role === "reviewer") {
      resumed.push(processReview(directory, ticket, run, ref, tickets, executor));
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
    return executeTicket(planDirectory, ticket, { harness });
  });
}

export function runLoop(planDirectory, agents, concurrency) {
  return withPlanLock(planDirectory, async () => {
    const tickets = readPlan(planDirectory);
    const ref = ensureTaskBranch(planDirectory);
    const resumed = resumeRuns(planDirectory, tickets, ref, agents.executor);
    await scheduleTickets(tickets, concurrency, resumed, ticket => {
      if (ticket.state.status === "ready-for-review") {
        return reviewTicket(planDirectory, ticket, agents, ref, tickets);
      }
      return executeTicket(planDirectory, ticket, agents.executor, ref);
    });
    return { status: "idle" };
  });
}
