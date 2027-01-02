#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const prompt = process.argv.at(-1);
const { ROOT, DECISION } = process.env;
const id = prompt.match(/тикет (T\d+)/)[1];
const directory = ROOT + "/sample/tickets/";
const ticket = fs.readdirSync(directory).filter(name => name.endsWith(".json"))
  .map(name => JSON.parse(fs.readFileSync(directory + name)))
  .find(state => state.id === id);
const run = ticket.runs.at(-1);

function prepareBase(file) {
  const base = git("rev-parse", process.env.TASK_REF);
  const hash = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    input: "parallel", encoding: "utf8",
  }).trim();
  const tree = execFileSync("git", ["mktree"], {
    input: `100644 blob ${hash}\t${file}\n`, encoding: "utf8",
  }).trim();
  const commit = git("commit-tree", tree, "-p", base, "-m", "parallel");
  if (["early", "fail-conflict"].includes(DECISION)) git("update-ref", process.env.TASK_REF, commit, base);
  fs.writeFileSync(ROOT + "/parallel", commit);
}

let reply;
if (DECISION === "retry" && ticket.runs.at(-2)?.outcome !== "error") {
  fs.writeFileSync(ROOT + "/retry-" + ticket.status, process.cwd());
  process.exit(1);
}
if (id === "T1" && DECISION === "fail-" + ticket.status) {
  fs.appendFileSync("partial", process.cwd() + "\n");
  process.exit(1);
}
if (DECISION === "blocked") {
  reply = { status: "blocked", reason: "Нужна спецификация" };
} else if (ticket.status === "in-progress") {
  fs.writeFileSync(ROOT + "/initial-" + id, JSON.stringify(ticket));
  if (DECISION === "unknown-executor") process.exit(0);
  fs.writeFileSync(id, "change");
  if (["early", "fail-conflict"].includes(DECISION)) prepareBase(id);
  reply = { status: "ready-for-review", result: "implemented" };
} else if (ticket.status === "conflict") {
  if (!prompt.includes("конфликт") || !prompt.includes("implemented") ||
      git("diff", "--name-only", "--diff-filter=U") !== id ||
      git("rev-parse", "MERGE_HEAD") !== fs.readFileSync(ROOT + "/parallel", "utf8")) {
    throw Error("Нет поручения или конфликта в рабочем каталоге");
  }
  fs.writeFileSync(id, "resolved");
  git("add", id);
  reply = { status: "ready-for-review", result: "implemented" };
} else {
  fs.writeFileSync(ROOT + "/review-" + id, process.cwd());
  fs.writeFileSync(ROOT + "/prompt-" + id, prompt);
  if (DECISION === "error") process.exit(1);
  if (DECISION === "unknown") process.exit(0);
  const { base, candidate } = run;
  const expectedFiles = ticket.runs.some(attempt => attempt.role === "executor" &&
    attempt.outcome === "error") && DECISION !== "retry"
    ? id + "\npartial" : id;
  if (ticket.status !== "review" || !run.runId || git("rev-parse", "HEAD") !== candidate ||
      git("diff", "--name-only", base, candidate) !== expectedFiles ||
      ![base, candidate, "code-review", "spec-marker", "card-marker"].every(s => prompt.includes(s))) {
    throw Error("Некорректное поручение ревьюеру");
  }
  if (["move", "late"].includes(DECISION) && ticket.runs.length === 2) {
    prepareBase(DECISION === "move" ? "other" : id);
  }
  if (fs.existsSync(ROOT + "/parallel") && DECISION !== "move" &&
      fs.readFileSync(id, "utf8") === "resolved" && git("rev-parse", process.env.TASK_REF) !== base) {
    throw Error("База обновлена до ревью разрешения");
  }
  const status = ["move", "early", "late", "retry"].includes(DECISION) || DECISION.startsWith("fail-")
    ? "approved" : DECISION;
  reply = { status, result: "reviewed" };
  if (DECISION === "findings" && id === "T1") {
    reply = { status: "approved", result: "reviewed",
      inScope: ["R1. Уточнить проверку card-marker"], outOfScope: ["Добавить экспорт"] };
  } else if (DECISION === "findings") {
    reply.status = "approved";
  }
}
console.log(JSON.stringify({ type: "thread.started", thread_id: run.runId }));
console.log(JSON.stringify({ type: "item.completed",
  item: { type: "agent_message", phase: "final_answer", text: JSON.stringify(reply) } }));
console.log(JSON.stringify({ type: "turn.completed" }));
