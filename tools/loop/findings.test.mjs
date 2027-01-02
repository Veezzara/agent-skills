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
  saveReviewFindings(directory, tickets, "A", "run-1", {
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
    "# Задача\n\n## Находки вне спеки\n<!-- loop-review run-1 -->\n- A — Экспорт\n- A — Импорт\n\n");
});

test("повтор ответа сохраняет только недостающие находки и отличает другое ревью", () => {
  const root = mkdtempSync(join(tmpdir(), "loop-findings-"));
  const directory = join(root, "tickets");
  mkdirSync(directory);
  const review = { inScope: ["Проверка", "Проверка"], outOfScope: ["Экспорт"] };
  saveReviewFindings(directory, readPlan(directory), "A", "run-1", {
    inScope: ["Проверка"], outOfScope: [],
  });
  for (const runId of ["run-1", "run-1", "run-2"]) {
    saveReviewFindings(directory, readPlan(directory), "A", runId, review);
  }
  assert.deepEqual([...readPlan(directory).values()].map(ticket => ticket.state.reviewFinding), [
    { runId: "run-1", index: 0 }, { runId: "run-1", index: 1 },
    { runId: "run-2", index: 0 }, { runId: "run-2", index: 1 },
  ]);
  const map = readFileSync(join(root, "backlog.md"), "utf8");
  assert.equal(map.match(/- A — Экспорт/g)?.length, 2);
});
