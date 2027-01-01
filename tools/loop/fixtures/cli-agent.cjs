#!/usr/bin/env node
const fs = require("node:fs");
const { ROOT, LIMIT } = process.env;
const id = process.argv.at(-1).match(/тикет (T\d+)/)[1];
const ticket = JSON.parse(fs.readFileSync(ROOT + "/tickets/" + id + ".json"));
function reply(status, result) {
  const text = JSON.stringify({ status, result });
  console.log(JSON.stringify({ type: "thread.started", thread_id: "session-" + id }));
  console.log(JSON.stringify({ type: "item.completed",
    item: { type: "agent_message", phase: "final_answer", text } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}
if (!ticket.runs.at(-1).runId) process.exit(1);
if (ticket.status === "review") {
  if (!process.env.PAUSE_REVIEW) return reply("needs-fixes", "Замечание");
  fs.appendFileSync(ROOT + "/reviews", process.cwd() + "\n");
  const pause = setInterval(() => {
    if (!fs.existsSync(ROOT + "/finish-review")) return;
    clearInterval(pause);
    reply("approved", "Проверено");
  }, 20);
  setTimeout(() => process.exit(1), 8000).unref();
  return;
}
if (ticket.status !== "in-progress") process.exit(1);
fs.appendFileSync(ROOT + "/calls", id + "\n");
// Первая группа ждёт разрешения теста. T0 ждёт ещё и старта следующей работы.
const timer = setInterval(() => {
  if (!fs.existsSync(ROOT + "/release")) return;
  const calls = fs.readFileSync(ROOT + "/calls", "utf8").trim().split("\n");
  if (id === "T0" && Number(LIMIT) < 10 && calls.length <= Number(LIMIT)) return;
  clearInterval(timer);
  reply("ready-for-review", process.cwd());
}, 20);
setTimeout(() => process.exit(1), 8000).unref();
