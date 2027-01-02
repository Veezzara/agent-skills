import test from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createTicketWorkspace } from "./git.mjs";

const execute = promisify(execFile);
const cli = join(import.meta.dirname, "cli.mjs");
const claim = join(import.meta.dirname, "claim.mjs");

function createPlan(limit, count = 10) {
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
  const agent = readFileSync(new URL("./fixtures/cli-agent.cjs", import.meta.url));
  writeFileSync(join(cwd, "codex"), agent, { mode: 0o755 });
  function add(id, status = "todo", blockedBy = []) {
    const path = join(cwd, "tickets", id);
    writeFileSync(path + ".md", "# " + id);
    writeFileSync(path + ".json", JSON.stringify({ id, status, blockedBy }));
  }
  add("Busy", "in-progress");
  add("Waiting", "todo", ["Busy"]);
  const ids = Array.from({ length: count }, (_, index) => "T" + index);
  for (const id of ids) add(id);
  const read = id => JSON.parse(readFileSync(join(cwd, "tickets", id + ".json")));
  const run = async (...args) => {
    const { stdout } = await execute(process.execPath, args, { cwd, env, timeout: 15000 });
    return JSON.parse(stdout);
  };
  return { cwd, env, ids, read, run };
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
      assert.equal(status, "done");
      assert.equal(runs.length, 2);
      assert.equal(runs[1].decision, "approved");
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

for (const assignment of ["новое", "восстановленное"]) {
  test("Loop освобождает план после выхода worker до публикации PID — " + assignment, async () => {
    const { cwd, env, read, run } = createPlan(1, 1);
    env.NODE_OPTIONS = "--require=" + join(import.meta.dirname, "fixtures/delay-process.cjs");
    let savedRunId;
    if (assignment === "восстановленное") {
      env.DELAY_RECORD = "assignment";
      await assert.rejects(run(cli, "tickets", "codex"), { signal: "SIGKILL" });
      savedRunId = read("T0").runs[0].runId;
    }
    env.DELAY_RECORD = "exit-worker";

    assert.equal((await run(cli, "tickets", "codex")).status, "idle");
    const ticket = read("T0");
    assert.equal(ticket.status, "blocked");
    assert.match(ticket.block.reason, /Нет подтверждения запуска codex/);
    assert.equal(ticket.runs.length, 1);
    if (savedRunId) assert.equal(ticket.runs[0].runId, savedRunId);
    const directory = join(cwd, "agent-skills/harness", ticket.runs[0].runId);
    assert.ok(existsSync(join(directory, "process.json.tmp")));
    assert.ok(!existsSync(join(directory, "process.json")));
    assert.equal(readFileSync(join(cwd, "calls"), "utf8"), "");
    assert.equal((await run(claim, "tickets")).status, "idle");
  });
}

async function waitUntil(check) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(30);
  }
  assert.fail("Не дождались " + check.name);
}

for (const stage of [
  "до запуска harness",
  "после смены ветки исправления",
  "до первой записи harness",
  "после гибели launcher до запуска worker",
  "до публикации PID",
  "после гибели launcher до публикации PID",
  "до завершения исполнителя",
  "после завершения исполнителя",
]) {
  test("Перезапуск Loop " + stage, async () => {
    const detached = stage === "после смены ветки исправления";
    const assigned = detached || stage === "до запуска harness";
    const interrupted = stage === "после гибели launcher до запуска worker";
    const orphan = stage === "после гибели launcher до публикации PID";
    const unpublished = stage === "до первой записи harness";
    const publishing = unpublished || orphan || stage === "до публикации PID";
    const active = stage === "до завершения исполнителя";
    const finished = stage === "после завершения исполнителя";
    const { cwd, env, read, run } = createPlan(10, 1);
    const args = [cli, "tickets", "codex"];
    if (interrupted || orphan) args.push("--concurrency", "1");
    // Второе заблокированное исправление удерживает исходный тикет от повторного ревью.
    const directory = join(cwd, "tickets");
    const workspace = createTicketWorkspace(directory, "original");
    writeFileSync(join(directory, "Busy.json"), JSON.stringify({
      ...read("Busy"), status: "needs-fixes", workspace,
    }));
    writeFileSync(join(directory, "Waiting.json"), JSON.stringify({
      ...read("Waiting"), status: "blocked", blockedBy: [], fixFor: "Busy",
    }));
    writeFileSync(join(cwd, "tickets/T0.json"), JSON.stringify({ ...read("T0"), fixFor: "Busy" }));
    const calls = () => readFileSync(join(cwd, "calls"), "utf8");
    const release = () => writeFileSync(join(cwd, "release"), "");
    const preload = "--require=" + join(import.meta.dirname, "fixtures/delay-process.cjs");
    if (assigned || publishing || interrupted) {
      env.DELAY_RECORD = assigned ? "assignment" : unpublished ? "launcher" : "process";
      if (interrupted) env.DELAY_RECORD = "interrupt";
      env.NODE_OPTIONS = preload;
    }
    const options = { cwd, env, timeout: 15000 };
    const first = interrupted || orphan
      ? execute("setsid", [process.execPath, ...args], options)
      : execute(process.execPath, args, options);
    if (!assigned && !interrupted) {
      await waitUntil(function started() {
        return publishing ? existsSync(join(cwd, "publishing")) : calls().length > 0;
      });
      if (orphan) process.kill(-first.child.pid, "SIGKILL");
      else first.child.kill("SIGKILL");
    }
    delete env.DELAY_RECORD;
    await assert.rejects(first, { signal: "SIGKILL" });
    const before = read("T0");
    const { runId } = before.runs[0];
    if (interrupted || orphan) {
      const directory = join(cwd, "agent-skills/harness", runId);
      assert.ok(existsSync(join(directory, "launcher.json")));
      assert.ok(!existsSync(join(directory, "process.json")));
      assert.equal(calls(), "");
    }
    if (assigned) {
      assert.equal(calls(), "");
      assert.ok(!existsSync(join(cwd, "agent-skills/harness", runId)));
    }
    if (detached) {
      execFileSync("git", ["switch", "--detach"], { cwd: workspace.path, stdio: "pipe" });
      release();
      await run(...args);
      assert.equal(calls(), "");
      assert.ok(!existsSync(join(cwd, "agent-skills/harness", runId)));
      const after = read("T0");
      assert.equal(after.status, "blocked");
      assert.equal(after.block.resumeStatus, "in-progress");
      assert.match(after.block.reason, /рабочий каталог или ветка Busy/);
      assert.equal(after.runs[0].outcome, "preparation-error");
      return;
    }
    if (finished) {
      release();
      await waitUntil(async function published() {
        const status = await run(join(import.meta.dirname, "../harness/cli.mjs"), "status", runId);
        return status.state === "success";
      });
    }
    // Отмечаем захват блокировки самим Loop, чтобы проверка не конкурировала за flock.
    if (!finished) {
      env.ORIGINAL_PATH = process.env.PATH;
      writeFileSync(join(cwd, "flock"), `#!/bin/sh
PATH="$ORIGINAL_PATH" flock "$@" || exit $?
touch "$ROOT/locked"
`, { mode: 0o755 });
    }
    if (active) env.NODE_OPTIONS = preload;
    const restart = run(...args);
    if (!finished) {
      await waitUntil(function locked() { return existsSync(join(cwd, "locked")); });
      if (publishing || active) {
        await waitUntil(function observed() { return existsSync(join(cwd, "observed")); });
        if (unpublished) {
          // Публикация launcher может занять больше прежнего лимита в пять секунд.
          await delay(6000);
        } else if (!orphan) {
          const harness = join(import.meta.dirname, "../harness/cli.mjs");
          assert.equal((await run(harness, "status", runId)).state, "running");
        }
        if (publishing) writeFileSync(join(cwd, "publish"), "");
      }
      release();
    }
    assert.equal((await restart).status, "idle");
    if (orphan) {
      const worker = join(cwd, "agent-skills/harness", runId, "process.json");
      const pid = Number(readFileSync(join(cwd, "publishing"), "utf8"));
      assert.equal(JSON.parse(readFileSync(worker, "utf8")).pid, pid);
    }
    const after = read("T0");
    assert.equal(after.status, "ready-for-review");
    assert.equal(after.startedAt, before.startedAt);
    assert.deepEqual(after.runs, [{
      ...before.runs[0], sessionId: "session-T0", outcome: "success", result: workspace.path,
    }]);
    await run(...args);
    assert.deepEqual(read("T0"), after);
    assert.equal(calls(), "T0\n");
  });
}

for (const stage of ["review", "conflict"]) {
  test("Перезапуск Loop проверяет workspace до запуска " + stage, async () => {
    const { cwd, read, run } = createPlan(10, 1);
    const directory = join(cwd, "tickets");
    const workspace = createTicketWorkspace(directory, "T0");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    const runId = randomUUID();
    // В каталоге открыта ветка тикета, нет ни detached HEAD ревью, ни MERGE_HEAD.
    const assignment = stage === "review"
      ? { role: "reviewer", reviewPath: workspace.path, candidate: head }
      : { role: "executor" };
    writeFileSync(join(directory, "T0.json"), JSON.stringify({
      ...read("T0"), status: stage, workspace,
      runs: [{ ...assignment, stage, runId, harness: "codex", head, base: head }],
    }));

    await run(cli, "tickets", "codex");
    assert.ok(!existsSync(join(cwd, "agent-skills/harness", runId)));
    const after = read("T0");
    assert.equal(after.status, "blocked");
    assert.equal(after.block.resumeStatus, stage);
    assert.equal(after.runs.length, 1);
    assert.equal(after.runs[0].outcome, "preparation-error");
  });
}

test("Перезапуск Loop продолжает ревью с тем же кандидатом", async () => {
  const { cwd, env, read, run } = createPlan(10, 1);
  const args = [cli, "tickets", "codex"];
  env.PAUSE_REVIEW = "1";
  writeFileSync(join(cwd, "release"), "");
  const first = execute(process.execPath, args, { cwd, env, timeout: 15000 });
  await waitUntil(function reviewing() { return existsSync(join(cwd, "reviews")); });
  first.child.kill("SIGKILL");
  await assert.rejects(first, { signal: "SIGKILL" });
  const review = read("T0").runs.at(-1);
  writeFileSync(join(cwd, "finish-review"), "");
  await run(...args);
  const after = read("T0");
  assert.equal(after.status, "done");
  assert.equal(after.runs.length, 2);
  assert.equal(after.runs[1].runId, review.runId);
  assert.equal(after.runs[1].decision, "approved");
  assert.equal(after.runs[1].candidate, review.candidate);
  assert.equal(readFileSync(join(cwd, "reviews"), "utf8"), review.reviewPath + "\n");
  assert.ok(!existsSync(review.reviewPath));
});

test("отчёт Loop показывает итог плана и только незакрытые зависимости", async () => {
  const { cwd, run } = createPlan(1, 0);
  const other = join(cwd, "other/tickets");
  mkdirSync(other, { recursive: true });
  const untouched = JSON.stringify({ id: "Missing", status: "todo", blockedBy: [] });
  writeFileSync(join(other, "Missing.json"), untouched);
  writeFileSync(join(other, "Missing.md"), "# Missing");
  const block = { reason: "Нужен доступ", resumeStatus: "review" };
  for (const state of [
    { id: "A", status: "done", blockedBy: [] },
    { id: "B", status: "blocked", blockedBy: [], block },
    { id: "C", status: "todo", blockedBy: ["A", "B", "Missing"] },
  ]) {
    const path = join(cwd, "tickets", state.id);
    writeFileSync(path + ".md", "# " + state.id);
    writeFileSync(path + ".json", JSON.stringify(state));
  }
  writeFileSync(join(cwd, "backlog.md"), [
    "# План", "## Находки вне спеки", "<!-- loop-review example -->",
    "- A — Экспорт", "  в CSV", "- B — Импорт", "", "## Решения", "- Другое",
  ].join("\r\n"));
  assert.deepEqual(await run(cli, "tickets", "codex"), {
    status: "idle",
    report: {
      done: ["A"],
      blocked: [{ id: "B", ...block }],
      unmetDependencies: [
        { id: "C", blockedBy: ["B", "Missing"] },
        { id: "Waiting", blockedBy: ["Busy"] },
      ],
      outOfScope: ["A — Экспорт\nв CSV", "B — Импорт"],
    },
  });
  assert.equal(readFileSync(join(other, "Missing.json"), "utf8"), untouched);
});
