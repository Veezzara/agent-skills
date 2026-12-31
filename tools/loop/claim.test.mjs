import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readPlan, withPlanLock } from "./plan.mjs";
import { selectAvailableTicket } from "./scheduler.mjs";

const runProcess = promisify(execFile);
const cli = fileURLToPath(new URL("./claim.mjs", import.meta.url));

function createPlan(...states) {
  const directory = mkdtempSync(join(tmpdir(), "claim-"));
  for (const state of states) {
    const base = join(directory, state.id);
    writeFileSync(base + ".md", "# " + state.id + ". Проверка\n");
    writeFileSync(base + ".json", JSON.stringify(state));
  }
  return directory;
}

async function claim(directory, ...args) {
  const { stdout } = await runProcess(process.execPath, [cli, directory, ...args], {
    timeout: 5000,
  });
  return JSON.parse(stdout);
}

const first = { id: "A", status: "todo", blockedBy: [] };
const second = { ...first, id: "B" };

test("явный ID не допускает подмены другим доступным тикетом", () => {
  const tickets = readPlan(createPlan(first, { ...second, blockedBy: ["A"] }));
  assert.equal(selectAvailableTicket(tickets, "B"), undefined);
  assert.equal(selectAvailableTicket(tickets, "unknown"), undefined);
});

test("назначение по ID сохраняет историю и сразу освобождает план", async () => {
  const previous = { ...second, runs: [{ runId: "old", harness: "codex" }] };
  const directory = createPlan(first, previous);
  const result = await claim(directory, "B");
  assert.equal(result.id, "B");
  assert.equal(result.status, "in-progress");
  const { state } = readPlan(directory).get("B");
  assert.ok(Date.parse(state.startedAt));
  assert.deepEqual(state, { ...previous, status: "in-progress", startedAt: state.startedAt });
  assert.equal((await claim(directory, "B")).status, "idle");
  assert.equal((await claim(directory)).id, "A");
});

test("при занятом flock назначение не меняет план", async () => {
  const directory = createPlan(first);
  await withPlanLock(directory, async () => {
    assert.equal((await claim(directory)).status, "busy");
    assert.deepEqual(readPlan(directory).get("A").state, first);
  });
});

test("при гонке за один тикет назначение одно", async () => {
  const directory = createPlan(first);
  const results = await Promise.all([claim(directory), claim(directory, "A")]);
  assert.equal(results.filter(result => result.status === "in-progress").length, 1);
  assert.ok(results.some(result => ["busy", "idle"].includes(result.status)));
  assert.equal(readPlan(directory).get("A").state.status, "in-progress");
});
