import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const runProcess = promisify(execFile);
const cli = fileURLToPath(new URL("./single.mjs", import.meta.url));
const repository = fileURLToPath(new URL("../../", import.meta.url));
const card = "# C. Задача\n## Источники\n[Спека](../spec.md) R1–R2\n";
const previousRun = { result: "Первая попытка" };
const success = { status: "ready-for-review", result: "Проверено" };

function writeTestPlan(directory, source) {
  mkdirSync(join(directory, "tickets"));
  mkdirSync(join(directory, "other"));
  const write = (path, text) => writeFileSync(join(directory, path), text);
  write("other/a.json", JSON.stringify({ id: "A", status: "todo", blockedBy: [] }));
  write("other/a.md", "# A");
  write("spec.md", `## Ограничения
Без сети
## Требования
- R1. Первое
- R2. Второе
- R10. Постороннее`);

  const tickets = [
    { id: "A", status: "in-progress", blockedBy: [] },
    { id: "B", status: "todo", blockedBy: ["D", "A"] },
    { id: "D", status: "done", blockedBy: [] },
    { id: "C", status: "todo", blockedBy: ["D"] },
  ];
  for (const ticket of tickets) {
    const base = "tickets/" + ticket.id;
    write(base + ".json", JSON.stringify({ ...ticket, runs: [previousRun] }));
    write(base + ".md", ticket.id === "C" ? source : "# " + ticket.id);
  }
}

// Подменяем только исполняемый файл агента. Настоящий harness получает события JSONL.
const fakeAgent = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const { ROOT, ANSWER, OK, EARLY } = process.env;
const assignment = JSON.parse(fs.readFileSync(ROOT + "/tickets/C.json"));
const call = { args, assignment, cwd: process.cwd() };
fs.appendFileSync(ROOT + "/calls", JSON.stringify(call) + "\\n");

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
`;

function createFixture(harness, reply = success, source = card) {
  const cwd = mkdtempSync(join(tmpdir(), "loop-"));
  execFileSync("git", ["clone", "-q", "--shared", repository, cwd]);
  writeTestPlan(cwd, source);
  writeFileSync(join(cwd, harness), fakeAgent, { mode: 0o755 });

  async function runLoop({ intermediate = false } = {}) {
    const { stdout } = await runProcess(process.execPath, [cli, "tickets", harness], {
      cwd,
      timeout: 5000,
      env: {
        ...process.env,
        ROOT: cwd,
        XDG_STATE_HOME: cwd,
        PATH: cwd + ":" + process.env.PATH,
        ANSWER: JSON.stringify(reply),
        OK: JSON.stringify(success),
        EARLY: intermediate ? "1" : "",
      },
    });
    return JSON.parse(stdout);
  }

  const read = path => readFileSync(join(cwd, path), "utf8");
  const write = (path, text) => writeFileSync(join(cwd, path), text);
  const readTicket = () => JSON.parse(read("tickets/C.json"));
  return { runLoop, read, write, readTicket };
}

function assertAssignment({ assignment, cwd }) {
  assert.equal(assignment.status, "in-progress");
  assert.ok(Date.parse(assignment.startedAt));
  assert.equal(assignment.workspace.path, cwd);
  const branch = execFileSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" });
  assert.equal(branch.trim(), assignment.workspace.branch);
  assert.ok(assignment.runs[1].runId);
}

function assertExecutorPrompt(prompt, spec) {
  for (const text of [card, previousRun.result, spec, "план", "реализац", "без обращения к человеку"]) {
    assert.ok(prompt.includes(text), text);
  }
}

for (const harness of ["codex", "opencode"]) {
  test(harness + " назначает только C при гонке", async () => {
    const { runLoop, read, readTicket } = createFixture(harness);
    const otherPlan = read("other/a.json");
    const results = await Promise.all([runLoop(), runLoop()]);
    assert.equal(results.filter(result => result.status === "ready-for-review").length, 1);
    assert.ok(results.some(result => result.status === "busy" || result.status === "idle"));

    const call = JSON.parse(read("calls"));
    assertAssignment(call);
    assertExecutorPrompt(call.args.at(-1), read("spec.md"));

    const ticket = readTicket();
    assert.equal(ticket.runs[1].runId, call.assignment.runs[1].runId);
    assert.equal(ticket.runs[1].result, success.result);
    assert.deepEqual(ticket.runs[0], previousRun);
    assert.deepEqual(ticket.blockedBy, ["D"]);
    assert.equal(ticket.status, "ready-for-review");
    assert.equal(read("tickets/C.md"), card);
    assert.equal(read("other/a.json"), otherPlan);
    assert.equal((await runLoop()).status, "idle");
  });

  test(harness + " сохраняет блокировку", async () => {
    const reason = "Нужна смена границ";
    const { runLoop, readTicket, read } = createFixture(harness, { status: "blocked", reason });
    assert.equal((await runLoop()).status, "blocked");
    assert.deepEqual(readTicket().block, { reason, resumeStatus: "in-progress" });
    assert.equal(read("calls").trim().split("\n").length, 1);
  });

  test(harness + " промежуточный ответ не завершает работу", async () => {
    const { runLoop, readTicket } = createFixture(harness);
    const result = await runLoop({ intermediate: true });
    assert.equal(result.status, "blocked");
    assert.equal(readTicket().runs[1].outcome, undefined);
  });
}

test("ошибка с кодом 0 имеет приоритет", async () => {
  const { runLoop, readTicket } = createFixture("codex", null);
  assert.equal((await runLoop()).status, "blocked");
  assert.match(readTicket().block.reason, /Нет соединения/);
  assert.equal(readTicket().runs[1].outcome, "error");
});

for (const range of ["R1–R100000000", "R9007199254740992"]) {
  test("передаёт без разбора " + range, async () => {
    const { runLoop } = createFixture("codex", success, card.replace("R1–R2", range));
    assert.equal((await runLoop()).status, "ready-for-review");
  });
}

test("передаёт спеку целиком с продолжением пункта и общими правилами", async () => {
  const { runLoop, read, write } = createFixture("codex");
  const spec = read("spec.md") + "\n\n  Продолжение R10.\n\nОбщее правило для всех.\n";
  write("spec.md", spec);
  await runLoop();
  assert.ok(JSON.parse(read("calls")).args.at(-1).includes(spec));
});

for (const [file, missing] of [["Z.md", "Z.json"], ["Z.json", "Z.md"]]) {
  test("ошибка вместо idle при отсутствии " + missing, async () => {
    const { runLoop, write, readTicket } = createFixture("codex");
    write("tickets/C.json", JSON.stringify({ ...readTicket(), status: "done" }));
    const ticket = { id: "Z", status: "todo", blockedBy: [] };
    write("tickets/" + file, file.endsWith(".md") ? "# Z" : JSON.stringify(ticket));
    await assert.rejects(runLoop(), error => error.stderr.includes(missing));
  });
}

test("второй доступный тикет не запускается", async () => {
  const { runLoop, read, write } = createFixture("codex");
  write("tickets/E.json", JSON.stringify({ id: "E", status: "todo", blockedBy: [] }));
  write("tickets/E.md", "# E");
  await runLoop();
  assert.equal(read("calls").trim().split("\n").length, 1);
  assert.equal(JSON.parse(read("tickets/E.json")).status, "todo");
});
