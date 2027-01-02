import { buildLoopReport } from "./report.mjs";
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
  buildExecutorPrompt, buildReviewerPrompt, hasFinishedRun, observeAgent, startAgent,
} from "./execution.mjs";
import { buildRepairPrompt, MAX_REPAIR_REQUESTS, parseReply, ReplyError } from "./replies.mjs";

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

function checkRecoveredWorkspace(directory, ticket, run, original) {
  if (run.role === "reviewer") {
    checkReviewWorkspace(directory, run.reviewPath, run.candidate);
  } else if (ticket.state.status === "conflict") {
    checkConflictWorkspace(directory, ticket.state, run);
  } else {
    checkTicketWorkspace(directory, (original ?? ticket).state);
  }
}

function prepareAgentPrompt(directory, ticket, run, original, recovering, prompt) {
  try {
    if (recovering) checkRecoveredWorkspace(directory, ticket, run, original);
    if (run.repairOf) return buildRepairPrompt(run.role, run.repairReason);
    if (run.role === "reviewer") return prompt ?? buildReviewerPrompt(directory, ticket, run);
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

  const run = { ...settings, role: "executor", stage: "in-progress", runId };
  recordAssignment(ticket, run);
  return processAgentRun(planDirectory, ticket, run, tickets);
}

function handleAgentError(directory, ticket, run, tickets, error) {
  run.result = error.message;
  if (run.outcome !== "error" || run.retryOf) return blockTicket(ticket, error.message);
  const { result, outcome, sessionId, ...context } = run;
  const retry = {
    role: "executor", stage: ticket.state.status, ...context,
    ...(run.repairOf ? { sessionId } : {}),
    retryOf: run.runId, runId: randomUUID(),
  };
  recordAssignment(ticket, retry);
  return processAgentRun(directory, ticket, retry, tickets, false);
}

function handleInvalidReply(directory, ticket, run, tickets, error) {
  const { state } = ticket;
  run.outcome = "invalid-reply";
  run.result = error.message;
  const role = run.role === "reviewer" ? "ревьюера" : "исполнителя";
  if (!run.sessionId) {
    const reason = `Не удалось запросить исправление ответа ${role}: нет идентификатора сессии. ` +
      error.message;
    return blockTicket(ticket, reason);
  }
  const attempt = run.repairAttempt ?? 0;
  if (attempt >= MAX_REPAIR_REQUESTS) {
    const reason = `Ответ ${role} не прошёл проверку после ${MAX_REPAIR_REQUESTS} ` +
      `запросов на исправление: ${error.message}`;
    return blockTicket(ticket, reason);
  }
  const {
    result, outcome, sessionId, retryOf, repairOf, repairAttempt, repairReason, ...context
  } = run;
  const repair = {
    role: "executor", stage: state.status, ...context,
    runId: randomUUID(),
    sessionId: run.sessionId,
    repairOf: run.runId,
    repairAttempt: attempt + 1,
    repairReason: error.message,
  };
  // Предыдущий ответ и новое назначение сохраняются одной записью.
  recordAssignment(ticket, repair);
  return processAgentRun(directory, ticket, repair, tickets);
}

async function processAgentRun(directory, ticket, run, tickets, recovering = false, prompt) {
  const { state } = ticket;
  const original = state.fixFor ? tickets.get(state.fixFor) : undefined;
  const cwd = run.role === "reviewer" ? run.reviewPath : (original ?? ticket).state.workspace?.path;
  let text;
  try {
    const start = () => startAgent(cwd, state.id, run, () => {
      return prepareAgentPrompt(directory, ticket, run, original, recovering, prompt);
    }, recovering);
    const started = await start();
    text = await observeAgent(run, recovering && !started ? start : undefined);
  } catch (error) {
    return handleAgentError(directory, ticket, run, tickets, error);
  }

  let reply;
  try {
    reply = parseReply(run.role, text);
  } catch (error) {
    if (!(error instanceof ReplyError)) throw error;
    return handleInvalidReply(directory, ticket, run, tickets, error);
  }
  try {
    if (state.status === "conflict" && reply.status === "ready-for-review") {
      checkResolution(directory, state, run);
    }
    if (run.role === "reviewer" && reply.status !== "blocked") {
      saveReviewFindings(directory, tickets, state.id, run.runId, reply);
      if (reply.status === "needs-fixes") {
        createFixTickets(tickets, ticket, run.runId, reply.blockingFindings);
      }
    }
  } catch (error) {
    run.result = error.message;
    return blockTicket(ticket, error.message);
  }
  return recordReply(ticket, run, reply);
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

  const run = {
    ...agents.reviewer, role: "reviewer", stage: "review", reviewPath, ...merge, runId: randomUUID(),
  };
  recordAssignment(ticket, run);
  return processReview(directory, ticket, run, ref, tickets, agents.executor, prompt);
}

async function processReview(directory, ticket, run, ref, tickets, executor, prompt) {
  const reply = await processAgentRun(directory, ticket, run, tickets, prompt === undefined, prompt);
  const last = ticket.state.runs.at(-1);
  if (last.reviewPath && last.outcome !== "error" && last.outcome !== "blocked") {
    releaseReviewWorkspace(directory, last);
  }
  if (reply.status === "approved") {
    return mergeApprovedTicket(directory, tickets, ticket, last, executor, ref);
  }
}

function releaseReviewWorkspace(directory, run) {
  try {
    if (hasFinishedRun(run.runId)) removeReviewWorkspace(directory, run);
  } catch (error) {
    console.warn("Не удалось освободить каталог ревью " + run.reviewPath, error.message);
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
  const run = { ...settings, role: "executor", stage: "conflict", base, head, runId: randomUUID() };
  recordAssignment(ticket, run);
  return processAgentRun(directory, ticket, run);
}

function resumeRuns(directory, tickets, ref, executor) {
  const resumed = [];
  for (const ticket of tickets.values()) {
    const { status, runs } = ticket.state;
    const run = runs?.at(-1);
    if (ticket.state.block || !run?.runId || run.outcome || run.result !== undefined) continue;
    if (status === "review" && run.role === "reviewer") {
      resumed.push(processReview(directory, ticket, run, ref, tickets, executor));
    } else if (["in-progress", "conflict"].includes(status) && run.role !== "reviewer") {
      resumed.push(processAgentRun(directory, ticket, run, tickets, true));
    }
  }
  return resumed;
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
    const resumed = resumeRuns(planDirectory, tickets, ref, agents.executor);
    await scheduleTickets(tickets, concurrency, resumed, async ticket => {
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
    return { status: "idle", report: buildLoopReport(planDirectory, tickets) };
  });
}
