#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const prompt = process.argv.at(-1);
const { ROOT } = process.env;
const id = prompt.match(/тикет (T\d+)/)?.[1] ?? "T1";
const directory = ROOT + "/sample/tickets/";
const ticket = fs.readdirSync(directory).filter(name => name.endsWith(".json"))
  .map(name => JSON.parse(fs.readFileSync(directory + name)))
  .find(state => state.id === id);
const run = ticket.runs.at(-1);
const repairPrompt = prompt.startsWith("Предыдущий ответ не прошёл проверку:");
const recovery = process.env.DECISION === "recovery";
const DECISION = recovery ? (id === "T4" ? "early" : "fixes") : process.env.DECISION;
if (recovery) {
  fs.appendFileSync(ROOT + "/calls", run.runId + "\n");
  if (process.env.PAUSE_RUN === id + "-" + ticket.runs.length) {
    fs.writeFileSync(ROOT + "/waiting", run.runId);
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(ROOT + "/observed")) {
      if (Date.now() >= deadline) throw Error("Loop не возобновил наблюдение");
      Atomics.wait(signal, 0, 0, 20);
    }
  }
  if (id === "T4" && run.role === "reviewer" && !run.retryOf) process.exit(1);
}
const harness = require("node:path").basename(process.argv[1]);
const modelIndex = process.argv.indexOf("--model");
const model = modelIndex < 0 ? undefined : process.argv[modelIndex + 1];
fs.writeFileSync(ROOT + "/call-" + run.runId, JSON.stringify({ harness, model }));

function prepareBase(file) {
  const base = git("rev-parse", process.env.TASK_REF);
  const hash = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    input: "parallel", encoding: "utf8",
  }).trim();
  const existing = recovery ? git("ls-tree", base) + "\n" : "";
  const tree = execFileSync("git", ["mktree"], {
    input: existing + `100644 blob ${hash}\t${file}\n`, encoding: "utf8",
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
} else if (ticket.fixFor) {
  const original = JSON.parse(fs.readFileSync(ROOT + "/sample/tickets/T1.json"));
  const previous = fs.readFileSync("T1", "utf8");
  const finding = previous === "change" ? "first" : "second";
  if (original.status !== "needs-fixes" || original.runs.length !== 2 ||
      original.workspace.path !== process.cwd() ||
      original.workspace.branch !== git("branch", "--show-current") ||
      git("rev-parse", process.env.TASK_REF) !== original.runs[1].base ||
      !prompt.includes("card-marker") || !prompt.includes("/next-ticket --autonomous") || !prompt.includes(finding)) {
    throw Error("Неверное назначение исправления");
  }
  if (DECISION === "fixes" && finding === "first") {
    const second = JSON.parse(fs.readFileSync(ROOT + "/sample/tickets/T3.json"));
    if (second.status !== "todo" || second.blockedBy.length) throw Error("Вторая карточка недоступна");
  }
  if (finding === "second") {
    const first = JSON.parse(fs.readFileSync(ROOT + "/sample/tickets/T2.json"));
    if (first.status !== "ready-for-review") throw Error("Исправления пересеклись");
  }
  fs.writeFileSync("T1", previous + " " + finding);
  reply = { status: "ready-for-review", result: finding };
  if (DECISION === "needs-fixes") reply = { status: "blocked", reason: "Нет доступа" };
} else if (ticket.status === "in-progress") {
  fs.writeFileSync(ROOT + "/initial-" + id, JSON.stringify(ticket));
  if (DECISION === "unknown-executor") process.exit(0);
  if (DECISION !== "empty") fs.writeFileSync(id, "change");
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
  fs.appendFileSync(ROOT + "/reviews-" + id, run.runId + "\n");
  fs.writeFileSync(ROOT + "/review-" + id, process.cwd());
  fs.writeFileSync(ROOT + "/prompt-" + id, prompt);
  if (DECISION === "error") process.exit(1);
  if (DECISION === "unknown") process.exit(0);
  const { base, candidate } = run;
  const expectedFiles = ticket.runs.some(attempt => attempt.role === "executor" &&
    attempt.outcome === "error") && DECISION !== "retry"
    ? id + "\npartial" : DECISION === "empty" ? "" : id;
  if (!repairPrompt && (ticket.status !== "review" || !run.runId || git("rev-parse", "HEAD") !== candidate ||
      git("diff", "--name-only", base, candidate) !== expectedFiles ||
      ![base, candidate, "code-review", "spec-marker", "card-marker"].every(s => prompt.includes(s)))) {
    throw Error("Некорректное поручение ревьюеру");
  }
  if (!repairPrompt && ["move", "late"].includes(DECISION) && ticket.runs.length === 2) {
    prepareBase(DECISION === "move" ? "other" : id);
  }
  if (!repairPrompt && fs.existsSync(ROOT + "/parallel") && DECISION !== "move" &&
      fs.readFileSync(id, "utf8") === "resolved" && git("rev-parse", process.env.TASK_REF) !== base) {
    throw Error("База обновлена до ревью разрешения");
  }
  const status = ["move", "early", "late", "empty", "retry"].includes(DECISION) || DECISION.startsWith("fail-")
    ? "approved" : DECISION;
  reply = { status, result: "reviewed" };
  if (DECISION === "needs-fixes") reply.blockingFindings = ["first"];
  if (DECISION === "fixes") {
    if (ticket.runs.length === 2) {
      reply = { status: "needs-fixes", result: "reviewed", blockingFindings: ["first", "second"] };
      reply.outOfScope = ["Добавить экспорт"];
    } else {
      if (fs.readFileSync("T1", "utf8") !== "change first second") throw Error("Нет исправлений");
      reply.status = "approved";
    }
  }
  if (DECISION === "findings" && id === "T1") {
    reply = { status: "approved", result: "reviewed",
      inScope: ["R1. Уточнить проверку card-marker"], outOfScope: ["Добавить экспорт", "Добавить импорт"] };
  } else if (DECISION === "findings") {
    reply.status = "approved";
  }
}
const sessionId = run.sessionId ?? run.runId;
if (harness === "opencode") {
  console.log(JSON.stringify({ type: "text", sessionID: sessionId, part: { text: JSON.stringify(reply) } }));
  console.log(JSON.stringify({ type: "step_finish", part: { reason: "stop" } }));
} else {
  console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
  console.log(JSON.stringify({ type: "item.completed",
    item: { type: "agent_message", phase: "final_answer", text: JSON.stringify(reply) } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}
