import { selectExecutorSettings } from "./agents.mjs";
import { saveReviewFindings } from "./findings.mjs";
import { randomUUID } from "node:crypto";
import { createFixTickets, getFixes } from "./fixes.mjs";
import { readPlan, saveTicketState, withPlanLock } from "./plan.mjs";
import { scheduleTickets, selectAvailableTicket } from "./scheduler.mjs";
import {
  applyMerge, checkResolution, checkTicketWorkspace, createReviewWorkspace,
  createTicketWorkspace, ensureTaskBranch, isMergeApplied,
  prepareConflict, prepareMerge, removeReviewWorkspace,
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

function createExecutorRun(ticket, executor) {
  const settings = selectExecutorSettings(executor, ticket.card);
  return { runId: randomUUID(), role: "executor", ...settings };
}

async function executeTicket(planDirectory, tickets, ticket, executor, ref) {
  const { state } = ticket;
  let run, prompt, workspace;
  try {
    run = createExecutorRun(ticket, executor);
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

async function reviewTicket(directory, tickets, ticket, agents, ref) {
  const { state } = ticket;
  let run, path, prompt;
  try {
    const merge = prepareMerge(directory, ref, state);
    if (merge.conflict) return resolveConflict(directory, ticket, agents.executor, merge);
    run = { runId: randomUUID(), role: "reviewer", ...agents.reviewer, ...merge };
    prompt = buildReviewerPrompt(directory, ticket, merge);
    path = createReviewWorkspace(directory, merge.candidate);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  try {
    const reply = await recordAgentRun(ticket, run, async () => {
      const review = await runReviewer(path, state.id, prompt, run);
      if (review.status !== "blocked") saveReviewFindings(directory, tickets, state.id, review);
      if (review.status === "needs-fixes") {
        createFixTickets(tickets, ticket, review.blockingFindings);
      }
      return review;
    });
    if (reply.status === "approved") {
      return mergeApprovedTicket(directory, tickets, ticket, run, agents.executor, ref);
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

function finishMergedTickets(tickets, ticket) {
  // Пока исходный тикет approved, перезапуск может завершить запись исправлений.
  for (const merged of [...getFixes(tickets, ticket.state.id), ticket]) {
    merged.state.status = "done";
    saveTicketState(merged);
  }
}

function recoverMerges(directory, ref, tickets) {
  for (const ticket of tickets.values()) {
    if (ticket.state.status !== "approved") continue;
    const run = ticket.state.runs?.at(-1);
    if (run?.role !== "reviewer" || run.decision !== "approved" ||
        !run.base || !run.head || !run.candidate) {
      blockTicket(ticket, "Нет данных одобренного слияния");
      continue;
    }
    if (isMergeApplied(directory, ref, run)) finishMergedTickets(tickets, ticket);
  }
}

function mergeApprovedTicket(directory, tickets, ticket, run, executor, ref) {
  try {
    const conflict = applyMerge(directory, ref, ticket.state.id, run, rebuilt => {
      run.rebuilt = rebuilt;
      saveTicketState(ticket);
    });
    if (conflict) return resolveConflict(directory, ticket, executor, conflict);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }
  finishMergedTickets(tickets, ticket);
}

// Продолжаем в занятом слоте планировщика, чтобы не назначить конфликт дважды.
function resolveConflict(directory, ticket, executor, merge) {
  const { state } = ticket;
  const run = createExecutorRun(ticket, executor);
  state.status = "conflict";
  prepareConflict(directory, state, merge);
  const prompt = buildExecutorPrompt(directory, ticket);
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
    return executeTicket(planDirectory, tickets, ticket, { harness });
  });
}

export function runLoop(planDirectory, agents, concurrency) {
  return withPlanLock(planDirectory, async () => {
    const tickets = readPlan(planDirectory);
    const ref = ensureTaskBranch(planDirectory);
    recoverMerges(planDirectory, ref, tickets);
    await scheduleTickets(tickets, concurrency, async ticket => {
      if (ticket.state.status === "approved") {
        const run = ticket.state.runs.at(-1);
        return mergeApprovedTicket(planDirectory, tickets, ticket, run, agents.executor, ref);
      }
      if (ticket.state.status === "todo") {
        return executeTicket(planDirectory, tickets, ticket, agents.executor, ref);
      }
      return reviewTicket(planDirectory, tickets, ticket, agents, ref);
    });
    return { status: "idle" };
  });
}
