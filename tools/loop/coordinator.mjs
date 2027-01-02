import { selectExecutorSettings } from "./agents.mjs";
import { saveReviewFindings } from "./findings.mjs";
import { randomUUID } from "node:crypto";
import { createFixTickets, getFixes } from "./fixes.mjs";
import { readPlan, saveTicketState, withPlanLock } from "./plan.mjs";
import { scheduleTickets, selectAvailableTicket } from "./scheduler.mjs";
import {
  applyMerge, createReviewWorkspace, createTicketWorkspace,
  checkConflictWorkspace, checkResolution, checkReviewWorkspace, checkTicketWorkspace,
  ensureTaskBranch, isMergeApplied, prepareConflict, prepareMerge, removeReviewWorkspace,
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
  state.status = run.stage;
  state.startedAt ??= new Date().toISOString();
  state.runs ??= [];
  state.runs.push(run);
  saveTicketState(ticket);
}

function prepareExecutorPrompt(directory, ticket, run, original) {
  try {
    return buildExecutorPrompt(directory, ticket, original);
  } catch (error) {
    run.outcome = "preparation-error";
    throw error;
  }
}

async function executeTicket(planDirectory, tickets, ticket, executor, ref) {
  const { state } = ticket;
  const original = tickets.get(state.fixFor);
  const runId = randomUUID();
  let settings;
  try {
    settings = selectExecutorSettings(executor, ticket.card);
    if (!state.fixFor && state.status === "todo") {
      state.workspace = createTicketWorkspace(planDirectory, runId, ref);
    } else {
      checkTicketWorkspace(planDirectory, state.fixFor ? original.state : state);
    }
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  const context = { ...settings, role: "executor", stage: "in-progress" };
  const { workspace } = original ? original.state : state;
  return recordAgentRun(ticket, context, run => {
    const prompt = prepareExecutorPrompt(planDirectory, ticket, run, original);
    return runExecutor({ id: state.id, workspace }, prompt, run);
  }, runId);
}

async function recordAgentRun(ticket, context, launch, runId = randomUUID()) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const run = { ...context, runId: attempt === 0 ? runId : randomUUID() };
    recordAssignment(ticket, run);
    let reply;
    try {
      reply = await launch(run);
    } catch (error) {
      run.result = error.message;
      if (run.outcome === "error" && attempt === 0) continue;
      return blockTicket(ticket, error.message);
    }
    return recordReply(ticket, run, reply);
  }
}

function recordReply(ticket, run, reply) {
  const { state } = ticket;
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
  let merge, reviewPath, prompt;
  try {
    if (state.status === "review") {
      const previous = state.runs.at(-1);
      const { base, head, candidate } = previous;
      merge = { base, head, candidate };
      reviewPath = previous.reviewPath;
      checkReviewWorkspace(directory, reviewPath, candidate);
    } else {
      merge = prepareMerge(directory, ref, state);
      if (merge.conflict) return resolveConflict(directory, ticket, agents.executor, merge);
    }
    prompt = buildReviewerPrompt(directory, ticket, merge);
    reviewPath ??= createReviewWorkspace(directory, merge.candidate);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  const context = { ...agents.reviewer, role: "reviewer", stage: "review", reviewPath, ...merge };
  const reply = await recordAgentRun(ticket, context, async run => {
    const review = await runReviewer(reviewPath, state.id, prompt, run);
    if (review.status !== "blocked") saveReviewFindings(directory, tickets, state.id, review);
    if (review.status === "needs-fixes") {
      createFixTickets(tickets, ticket, review.blockingFindings);
    }
    return review;
  });
  const last = state.runs.at(-1);
  if (last.outcome !== "error" && last.outcome !== "blocked") {
    releaseReviewWorkspace(directory, reviewPath, last);
  }
  if (reply.status === "approved") {
    return mergeApprovedTicket(directory, tickets, ticket, last, agents.executor, ref);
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
async function resolveConflict(directory, ticket, executor, merge) {
  const { state } = ticket;
  const { base, head } = merge;
  let settings;
  try {
    settings = selectExecutorSettings(executor, ticket.card);
    if (state.status === "conflict") checkConflictWorkspace(directory, state, merge);
    else prepareConflict(directory, state, merge);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }
  const context = { ...settings, role: "executor", stage: "conflict", base, head };
  return recordAgentRun(ticket, context, async run => {
    const prompt = prepareExecutorPrompt(directory, ticket, run);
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
      const { status, runs } = ticket.state;
      if (status === "approved") {
        return mergeApprovedTicket(planDirectory, tickets, ticket, runs.at(-1), agents.executor, ref);
      }
      if (status === "conflict") {
        return resolveConflict(planDirectory, ticket, agents.executor, runs.at(-1));
      }
      if (status === "todo" || status === "in-progress") {
        return executeTicket(planDirectory, tickets, ticket, agents.executor, ref);
      }
      return reviewTicket(planDirectory, tickets, ticket, agents, ref);
    });
    return { status: "idle" };
  });
}
