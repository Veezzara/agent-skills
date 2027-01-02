import assert from "node:assert/strict";
import test from "node:test";
import { scheduleTickets } from "./scheduler.mjs";

test("Loop возобновляет исправления одной ветки по очереди параллельно с независимой работой", async () => {
  const tickets = new Map([
    ["T1", { state: { id: "T1", status: "needs-fixes", blockedBy: [] } }],
    ["T2", resumedFix("T2")],
    ["T3", resumedFix("T3")],
    ["T4", { state: { id: "T4", status: "todo", blockedBy: [] } }],
  ]);
  const active = new Set();
  const starts = [];

  await scheduleTickets(tickets, 3, [], async ({ state }) => {
    active.add(state.id);
    starts.push([...active]);
    if (state.fixFor) {
      state.runs.push({ stage: "in-progress" });
      await Promise.resolve();
      state.runs.at(-1).outcome = "success";
      state.status = "ready-for-review";
    } else {
      state.status = "done";
    }
    active.delete(state.id);
  });

  assert.equal(starts.some(ids => ids.includes("T2") && ids.includes("T3")), false);
  assert.ok(starts.some(ids => ids.includes("T4") && ids.length === 2));
  assert.equal(tickets.get("T1").state.status, "done");
});

function resumedFix(id) {
  return {
    state: {
      id, fixFor: "T1", status: "in-progress", blockedBy: [],
      runs: [{ stage: "in-progress", outcome: "error" }],
    },
  };
}
