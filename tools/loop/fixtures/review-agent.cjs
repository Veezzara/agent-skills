#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const prompt = process.argv.at(-1);
const { ROOT, DECISION } = process.env;
const id = prompt.match(/тикет (T\d+)/)[1];
const ticket = JSON.parse(fs.readFileSync(ROOT + "/sample/tickets/" + id + ".json"));
const run = ticket.runs.at(-1);
let reply;
if (ticket.status === "in-progress") {
  fs.writeFileSync(id, "change");
  reply = { status: "ready-for-review", result: "implemented" };
} else {
  fs.writeFileSync(ROOT + "/review-" + id, process.cwd());
  fs.writeFileSync(ROOT + "/prompt-" + id, prompt);
  if (DECISION === "error") process.exit(1);
  if (DECISION === "unknown") process.exit(0);
  const { base, candidate } = run;
  if (ticket.status !== "review" || !run.runId || git("rev-parse", "HEAD") !== candidate ||
      git("diff", "--name-only", base, candidate) !== id ||
      ![base, candidate, "code-review", "spec-marker", "card-marker"].every(s => prompt.includes(s))) {
    throw Error("Некорректное поручение ревьюеру");
  }
  if (DECISION === "move") git("update-ref", process.env.TASK_REF, run.head, base);
  reply = { status: DECISION === "move" ? "approved" : DECISION, result: "reviewed" };
}
console.log(JSON.stringify({ type: "thread.started", thread_id: run.runId }));
console.log(JSON.stringify({ type: "item.completed",
  item: { type: "agent_message", phase: "final_answer", text: JSON.stringify(reply) } }));
console.log(JSON.stringify({ type: "turn.completed" }));
