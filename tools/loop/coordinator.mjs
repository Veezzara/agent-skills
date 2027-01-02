import { saveReviewFindings } from "./findings.mjs";
import { randomUUID } from "node:crypto";
import { readPlan, saveTicketState, withPlanLock } from "./plan.mjs";
import { scheduleTickets, selectAvailableTicket } from "./scheduler.mjs";
import {
  applyMerge, createReviewWorkspace, createTicketWorkspace,
  checkConflictWorkspace, checkResolution, checkReviewWorkspace, checkTicketWorkspace,
  ensureTaskBranch, prepareConflict, prepareMerge, removeReviewWorkspace,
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

async function executeTicket(planDirectory, ticket, harness, ref) {
  const { state } = ticket;
  const runId = randomUUID();
  try {
    if (state.status === "todo") {
      state.workspace = createTicketWorkspace(planDirectory, runId, ref);
    } else {
      checkTicketWorkspace(planDirectory, state);
    }
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  const context = { harness, role: "executor", stage: "in-progress" };
  return recordAgentRun(ticket, context, run => {
    let prompt;
    try {
      prompt = buildExecutorPrompt(planDirectory, ticket);
    } catch (error) {
      run.outcome = "preparation-error";
      throw error;
    }
    return runExecutor(state, prompt, run);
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

async function reviewTicket(directory, ticket, harness, ref, tickets) {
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
      if (merge.conflict) return resolveConflict(directory, ticket, harness, merge);
    }
    prompt = buildReviewerPrompt(directory, ticket, merge);
    reviewPath ??= createReviewWorkspace(directory, merge.candidate);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }

  const context = { harness, role: "reviewer", stage: "review", reviewPath, ...merge };
  const reply = await recordAgentRun(ticket, context, async run => {
    const review = await runReviewer(reviewPath, state.id, prompt, run);
    if (review.status !== "blocked") saveReviewFindings(directory, tickets, state.id, review);
    return review;
  });
  const last = state.runs.at(-1);
  if (last.outcome !== "error" && last.outcome !== "blocked") {
    releaseReviewWorkspace(directory, reviewPath, last);
  }
  if (reply.status === "approved") return mergeApprovedTicket(directory, ref, ticket, last);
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
    const conflict = applyMerge(directory, ref, ticket.state.id, run);
    if (conflict) return resolveConflict(directory, ticket, run.harness, conflict);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }
  ticket.state.status = "done";
  saveTicketState(ticket);
}

// Продолжаем в занятом слоте планировщика, чтобы не назначить конфликт дважды.
async function resolveConflict(directory, ticket, harness, merge) {
  const { state } = ticket;
  const { base, head } = merge;
  try {
    if (state.status === "conflict") checkConflictWorkspace(directory, state, merge);
    else prepareConflict(directory, state, merge);
  } catch (error) {
    return blockTicket(ticket, error.message);
  }
  const context = { harness, role: "executor", stage: "conflict", base, head };
  return recordAgentRun(ticket, context, async run => {
    const prompt = buildExecutorPrompt(directory, ticket);
    const reply = await runExecutor(state, prompt, run);
    if (reply.status === "ready-for-review") checkResolution(directory, state, merge);
    return reply;
  });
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
      const { status, runs } = ticket.state;
      if (status === "conflict") {
        return resolveConflict(planDirectory, ticket, harness, runs.at(-1));
      }
      if (status === "ready-for-review" || status === "review") {
        return reviewTicket(planDirectory, ticket, harness, ref, tickets);
      }
      return executeTicket(planDirectory, ticket, harness, ref);
    });
    return { status: "idle" };
  });
}
