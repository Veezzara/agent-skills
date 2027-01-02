import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFixTickets, getFixes } from "./fixes.mjs";
import { selectAvailableTicket } from "./scheduler.mjs";

test("исправление не подменяет отсутствующую зависимость другого тикета", () => {
  const directory = mkdtempSync(join(tmpdir(), "loop-fixes-"));
  const original = {
    path: join(directory, "T1.json"),
    state: { id: "T1", status: "needs-fixes", blockedBy: [] },
  };
  const tickets = new Map([
    ["T1", original],
    ["T3", { state: { id: "T3", status: "todo", blockedBy: ["T2"] } }],
  ]);

  createFixTickets(tickets, original, "review-1", ["Замечание ревью"]);
  const [fix] = getFixes(tickets, "T1");
  original.state.status = "done";
  fix.state.status = "done";

  assert.equal(selectAvailableTicket(tickets, "T3"), undefined);
  assert.notEqual(fix.state.id, "T2");
});
