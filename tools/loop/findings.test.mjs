import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveReviewFindings } from "./findings.mjs";
import { readPlan } from "./plan.mjs";
import { selectAvailableTicket } from "./scheduler.mjs";

test("находки ждут done источника, новый раздел карты сохраняет все записи", () => {
  const root = mkdtempSync(join(tmpdir(), "loop-findings-"));
  const directory = join(root, "tickets");
  mkdirSync(directory);
  const map = join(root, "backlog.md");
  writeFileSync(map, "# Задача");
  writeFileSync(join(directory, "t01-review.md"), "# A. Источник");
  writeFileSync(join(directory, "t01-review.json"), JSON.stringify({
    id: "A", status: "needs-fixes", blockedBy: [],
  }));
  const tickets = readPlan(directory);
  saveReviewFindings(directory, tickets, "A", {
    inScope: ["Первое", "Второе"], outOfScope: ["Экспорт", "Импорт"],
  });
  assert.equal(selectAvailableTicket(tickets), undefined);
  assert.deepEqual(readPlan(directory), tickets);
  assert.equal(tickets.size, 3);
  tickets.get("A").state.status = "done";
  for (const id of ["T2", "T3"]) {
    assert.equal(selectAvailableTicket(tickets, id).state.id, id);
  }
  assert.equal(readFileSync(map, "utf8"),
    "# Задача\n\n## Находки вне спеки\n- A — Экспорт\n- A — Импорт\n\n");
});
