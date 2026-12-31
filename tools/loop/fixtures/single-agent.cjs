#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const { ROOT, ANSWER, OK, EARLY } = process.env;
const assignment = JSON.parse(fs.readFileSync(ROOT + "/tickets/C.json"));
const call = { args, assignment, cwd: process.cwd() };
fs.appendFileSync(ROOT + "/calls", JSON.stringify(call) + "\n");

const emit = event => console.log(JSON.stringify(event));
if (ANSWER === "null") emit({ type: "turn.failed", error: { message: "Нет соединения" } });
if (args.includes("exec")) {
  const text = ANSWER === "null" ? OK : ANSWER;
  const item = { type: "agent_message", phase: "final_answer", text };
  emit({ type: "item.completed", item });
  if (!EARLY) emit({ type: "turn.completed" });
} else {
  emit({ type: "text", part: { text: ANSWER } });
  emit({ type: "step_finish", part: { reason: EARLY ? "tool-calls" : "stop" } });
}
