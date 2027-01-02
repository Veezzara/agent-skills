#!/usr/bin/env node
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { ROOT, TASK_REF } = process.env;
const read = id => JSON.parse(readFileSync(ROOT + "/sample/tickets/" + id + ".json"));
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const prompt = process.argv.at(-1);
const id = prompt.match(/тикет (T\d+)/)[1];
const ticket = read(id);
const run = ticket.runs.at(-1);

function waitUntil(check) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() >= deadline) throw Error("Не выполнено условие " + check);
    Atomics.wait(signal, 0, 0, 20);
  }
}

function execute() {
  assert.match(prompt, /next-ticket --autonomous/);
  if (id === "T1" || id === "T2") {
    writeFileSync(ROOT + "/started-" + id, "");
    waitUntil(() => existsSync(ROOT + "/started-T1") && existsSync(ROOT + "/started-T2"));
    writeFileSync(id, "change");
  } else if (id === "T4") {
    waitUntil(() => read("T2").status === "done");
    assert.equal(git("show", TASK_REF + ":T2"), "change");
    const { workspace } = read("T1");
    assert.equal(process.cwd(), workspace.path);
    assert.equal(git("branch", "--show-current"), workspace.branch);
    writeFileSync("T1", "fixed");
  } else {
    assert.equal(id, "T3");
    assert.equal(read("T1").status, "done");
    assert.equal(git("show", "HEAD:T1"), "fixed");
    assert.equal(git("show", "HEAD:T2"), "change");
    writeFileSync(ROOT + "/attempt-" + run.runId, process.cwd());
    if (ticket.runs.length <= 2) process.exit(1);
    writeFileSync(id, "continued");
  }
  return { status: "ready-for-review", result: id };
}

function review() {
  assert.match(prompt, /code-review --autonomous/);
  assert.equal(git("rev-parse", "HEAD"), run.candidate);
  if (id === "T2") {
    waitUntil(() => read("T1").status === "needs-fixes");
    assert.equal(read("T4").fixFor, "T1");
  }
  if (id === "T1") {
    if (ticket.runs.length === 2) {
      return { status: "needs-fixes", blockingFindings: ["Исправить T1"], result: "Дефект" };
    }
    assert.equal(readFileSync("T1", "utf8"), "fixed");
    assert.equal(readFileSync("T2", "utf8"), "change");
  }
  return { status: "approved", result: "Проверено" };
}

const reply = ticket.status === "review" ? review() : execute();
console.log(JSON.stringify({ type: "thread.started", thread_id: run.runId }));
console.log(JSON.stringify({ type: "item.completed",
  item: { type: "agent_message", phase: "final_answer", text: JSON.stringify(reply) } }));
console.log(JSON.stringify({ type: "turn.completed" }));
