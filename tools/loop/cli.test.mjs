import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const execute = promisify(execFile);
const cli = join(import.meta.dirname, "cli.mjs");
const claim = join(import.meta.dirname, "claim.mjs");

// Первая группа ждёт разрешения теста. T0 ждёт ещё и старта следующей работы.
const agent = `#!/usr/bin/env node
const fs = require("node:fs");
const { ROOT, LIMIT } = process.env;
const id = process.argv.at(-1).match(/тикет (T\\d+)/)[1];
const ticket = JSON.parse(fs.readFileSync(ROOT + "/tickets/" + id + ".json"));
if (!ticket.runs.at(-1).runId || ticket.status !== "in-progress") process.exit(1);
fs.appendFileSync(ROOT + "/calls", id + "\\n");
const timer = setInterval(() => {
  if (!fs.existsSync(ROOT + "/release")) return;
  const calls = fs.readFileSync(ROOT + "/calls", "utf8").trim().split("\\n");
  if (id === "T0" && Number(LIMIT) < 10 && calls.length <= Number(LIMIT)) return;
  clearInterval(timer);
  const text = JSON.stringify({ status: "ready-for-review", result: process.cwd() });
  console.log(JSON.stringify({ type: "thread.started", thread_id: "session-" + id }));
  console.log(JSON.stringify({ type: "item.completed",
    item: { type: "agent_message", phase: "final_answer", text } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}, 20);
setTimeout(() => process.exit(1), 8000).unref();
`;

function createPlan(limit) {
  const cwd = mkdtempSync(join(tmpdir(), "loop-cli-"));
  execFileSync("git", ["clone", "-q", "--shared", join(import.meta.dirname, "../.."), cwd]);
  mkdirSync(join(cwd, "tickets"));
  const env = {
    ...process.env,
    ROOT: cwd,
    XDG_STATE_HOME: cwd,
    PATH: cwd + ":" + process.env.PATH,
    LIMIT: String(limit),
  };
  writeFileSync(join(cwd, "calls"), "");
  writeFileSync(join(cwd, "codex"), agent, { mode: 0o755 });
  function add(id, status = "todo", blockedBy = []) {
    const path = join(cwd, "tickets", id);
    writeFileSync(path + ".md", "# " + id);
    writeFileSync(path + ".json", JSON.stringify({ id, status, blockedBy }));
  }
  add("Busy", "in-progress");
  add("Waiting", "todo", ["Busy"]);
  const ids = Array.from({ length: 10 }, (_, index) => "T" + index);
  for (const id of ids) add(id);
  const read = id => JSON.parse(readFileSync(join(cwd, "tickets", id + ".json")));
  const run = async (...args) => {
    const { stdout } = await execute(process.execPath, args, { cwd, env, timeout: 15000 });
    return JSON.parse(stdout);
  };
  return { cwd, ids, read, run };
}

for (const limit of [3, 2, 10]) {
  test("Loop заполняет " + limit + " места и продолжает без ожидания T0", async () => {
    const { cwd, ids, read, run } = createPlan(limit);
    const args = [cli, "tickets", "codex"];
    if (limit !== 3) args.push("--concurrency", String(limit));
    const loop = run(...args);
    const countStarts = () => readFileSync(join(cwd, "calls"), "utf8").split("\n").length - 1;
    const active = () => ids.filter(id => read(id).status === "in-progress");
    try {
      for (let i = 0; i < 150 && countStarts() < limit; i++) {
        await Promise.race([delay(30), loop]);
      }
      assert.equal(countStarts(), limit);
      assert.equal(active().length, limit);
      assert.equal((await run(...args)).status, "busy");
      assert.equal((await run(claim, "tickets")).status, "busy");
      assert.equal(active().length, limit);
    } finally {
      writeFileSync(join(cwd, "release"), "");
    }
    await loop;
    assert.equal(read("Busy").runs, undefined);
    assert.equal(read("Waiting").status, "todo");
    const calls = readFileSync(join(cwd, "calls"), "utf8").trim().split("\n");
    assert.deepEqual(calls.sort(), ids);
    const branches = new Set();
    const paths = new Set();
    for (const id of ids) {
      const { status, workspace, runs } = read(id);
      assert.equal(status, "ready-for-review");
      assert.equal(runs.length, 1);
      const [attempt] = runs;
      assert.equal(attempt.result, workspace.path);
      assert.equal(attempt.sessionId, "session-" + id);
      const result = await run(join(import.meta.dirname, "../harness/cli.mjs"),
        "result", attempt.runId);
      assert.equal(result.sessionId, attempt.sessionId);
      const branch = execFileSync("git", ["branch", "--show-current"],
        { cwd: workspace.path, encoding: "utf8" });
      assert.equal(branch.trim(), workspace.branch);
      branches.add(workspace.branch);
      paths.add(workspace.path);
    }
    assert.equal(branches.size, 10);
    assert.equal(paths.size, 10);
  });
}

test("некорректный лимит отклоняется до чтения плана", async () => {
  for (const value of ["0", "-1", "1.5", "abc", "9007199254740992"]) {
    await assert.rejects(execute(process.execPath, [
      cli, "missing", "codex", "--concurrency=" + value,
    ]), error => error.stderr.includes("положительное целое"));
  }
});
