import { readExternalFindings } from "./findings.mjs";

/**
 * Снимок плана после остановки планировщика, включая предыдущие запуски.
 * @param {string} directory
 * @param {Map<string, import("./plan.mjs").Ticket>} tickets
 * @returns {{
 *   done: string[],
 *   blocked: {id: string, reason?: string, resumeStatus?: string}[],
 *   unmetDependencies: {id: string, blockedBy: string[]}[],
 *   outOfScope: string[]
 * }} У старой блокировки без block известен только ID.
 */
export function buildLoopReport(directory, tickets) {
  const done = [];
  const blocked = [];
  const unmetDependencies = [];
  for (const { state } of tickets.values()) {
    const { id, status, block } = state;
    if (status === "done") {
      done.push(id);
      continue;
    }
    if (status === "cancelled") continue;
    if (status === "blocked" || block) {
      blocked.push({ id, reason: block?.reason, resumeStatus: block?.resumeStatus });
    }
    const blockedBy = state.blockedBy.filter(dep => tickets.get(dep)?.state.status !== "done");
    if (blockedBy.length) unmetDependencies.push({ id, blockedBy });
  }
  return { done, blocked, unmetDependencies, outOfScope: readExternalFindings(directory) };
}
