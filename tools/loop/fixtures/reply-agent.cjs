#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ROOT } = process.env;

const args = process.argv.slice(2);
const prompt = args.at(-1);
const harness = path.basename(process.argv[1]);
const id = process.env.TICKET_ID || "T1";
const ticketPath = fs.existsSync(ROOT + "/sample/tickets/" + id + ".json")
  ? ROOT + "/sample/tickets/" + id + ".json"
  : ROOT + "/tickets/" + id + ".json";
const ticket = JSON.parse(fs.readFileSync(ticketPath));
const run = ticket.runs.at(-1);
const role = run.role ?? "executor";
const sessionId = process.env.REPLY_SESSION === "omit" ? undefined : (run.sessionId ?? run.runId);

const beforePrompt = args.slice(0, args.indexOf("--"));
if (run.repairOf) {
  assert.ok(run.sessionId, "Для продолжения сессии нужен исходный sessionId");
  if (harness === "codex") {
    assert.ok(beforePrompt.includes("resume"), "Codex должен продолжить сессию через resume");
    assert.ok(beforePrompt.includes(run.sessionId), "Codex не получил исходный sessionId");
  } else {
    const index = beforePrompt.indexOf("--session");
    assert.ok(index >= 0, "OpenCode должен продолжить сессию через --session");
    assert.equal(beforePrompt[index + 1], run.sessionId);
  }
} else if (harness === "codex") {
  assert.ok(!beforePrompt.includes("resume"), "Исходный запуск Codex не должен продолжать сессию");
} else {
  assert.ok(!beforePrompt.includes("--session"), "Исходный запуск OpenCode не должен продолжать сессию");
}

const logPath = ROOT + "/reply-calls.jsonl";
const calls = fs.existsSync(logPath)
  ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
  : [];
const roleCalls = calls.filter(call => call.role === role).length;
calls.push({
  id,
  role,
  harness,
  runId: run.runId,
  repairOf: run.repairOf,
  repairAttempt: run.repairAttempt,
  sessionId,
  args,
  prompt,
});
fs.writeFileSync(logPath, calls.map(call => JSON.stringify(call)).join("\n") + "\n");

if (role === "executor" && !run.repairOf && !fs.existsSync("T1")) {
  fs.writeFileSync("T1", "change");
}

const scripts = JSON.parse(process.env.REPLY_SCRIPT || "{}");
const fallback = { kind: "json", reply: { status: role === "reviewer" ? "approved" : "ready-for-review", result: "ok" } };
const script = scripts[role]?.length ? scripts[role] : [fallback];
const entry = script[Math.min(roleCalls, script.length - 1)];

let text;
if (entry.kind === "prose") {
  text = entry.text;
} else if (entry.kind === "markdown") {
  text = "```json\n" + JSON.stringify(entry.reply) + "\n```";
} else if (entry.kind === "before-json") {
  text = (entry.prefix ?? "Вот результат:\n") + JSON.stringify(entry.reply);
} else {
  text = JSON.stringify(entry.reply);
}

if (harness === "opencode") {
  console.log(JSON.stringify({
    type: "text", ...(sessionId ? { sessionID: sessionId } : {}), part: { text },
  }));
  console.log(JSON.stringify({ type: "step_finish", part: { reason: "stop" } }));
} else {
  if (sessionId) console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
  console.log(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", phase: "final_answer", text },
  }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}
