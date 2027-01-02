import test from "node:test";
import { readPlan } from "./plan.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const task = "refs/heads/codex/loop/sample";
const cli = join(import.meta.dirname, "cli.mjs");

// Вмешиваемся только в update-ref ветки задачи после сохранения approved.
function installUpdateHook(cwd) {
  const wrapper = `#!/bin/sh
export PATH="$ORIGINAL_PATH"
if [ "$1" = update-ref ] && [ "$2" = "$TASK_REF" ]; then
  if [ -f "$ROOT/parallel" ] && [ ! -e "$ROOT/moved" ]; then
    grep -Eq '"status":[[:space:]]*"approved"' "$ROOT/sample/tickets/T1.json" || exit 1
    git update-ref "$2" "$(cat "$ROOT/parallel")" "$4" || exit 1
    touch "$ROOT/moved"
    exec git "$@"
  fi
  if [ -s "$ROOT/stop" ]; then
    if [ "$(cat "$ROOT/stop")" = after ]; then
      git "$@" || exit 1
    fi
    kill -KILL "$PPID"
    exit 0
  fi
fi
exec git "$@"
`;
  writeFileSync(join(cwd, "git"), wrapper, { mode: 0o755 });
}

function createPlan(nodeOptions = [], environment = {}, fixture = "./fixtures/review-agent.cjs") {
  const cwd = mkdtempSync(join(tmpdir(), "loop-review-"));
  const env = { ...process.env, ...environment };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  git("commit", "--allow-empty", "-qm", "initial");
  const directory = join(cwd, "sample/tickets");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(cwd, "sample/spec.md"), "spec-marker");
  const agent = readFileSync(new URL(fixture, import.meta.url));
  writeFileSync(join(cwd, "codex"), agent, { mode: 0o755 });
  writeFileSync(join(cwd, "opencode"), agent, { mode: 0o755 });
  function add(id, blockedBy = [], status = "todo") {
    writeFileSync(join(directory, id + ".md"), "# " + id + "\ncard-marker");
    writeFileSync(join(directory, id + ".json"), JSON.stringify({ id, status, blockedBy }));
  }
  add("T1");
  const read = id => JSON.parse(readFileSync(join(directory, id + ".json")));
  function run(decision, ...options) {
    return runWithNodeArgs(nodeOptions, decision, ...options);
  }
  function runWithNodeArgs(nodeArgs, decision, ...options) {
    runCli(nodeArgs, decision, ...options);
    return read("T1");
  }
  function runCli(nodeArgs, decision, ...options) {
    if (["move", "late"].includes(decision) || existsSync(join(cwd, "stop"))) {
      installUpdateHook(cwd);
    }
    const args = options.length ? options : ["codex"];
    const stdout = execFileSync(process.execPath, [...nodeArgs, cli, directory, ...args], {
      cwd, timeout: 15000,
      env: {
        ...env, ORIGINAL_PATH: process.env.PATH, PATH: cwd + ":" + process.env.PATH,
        XDG_STATE_HOME: decision === "fail-start" ? "/dev/null" : cwd,
        ROOT: cwd, DECISION: decision, TASK_REF: task,
      },
    });
    return JSON.parse(stdout);
  }
  return { cwd, run, runWithNodeArgs, runCli, git, add, read };
}

for (const decision of ["approved", "move"]) {
  test("Loop восстанавливает done при остановке сразу после update-ref — " + decision, () => {
    const { cwd, add, run, read, git } = createPlan();
    add("T2", ["T1"]);
    const stop = join(cwd, "stop");
    writeFileSync(stop, "after");
    assert.throws(() => run(decision), { signal: "SIGKILL" });
    const interrupted = read("T1");
    assert.equal(interrupted.status, "approved");
    const merged = git("rev-parse", task);
    assert.equal(git("rev-parse", merged + "^2"), interrupted.runs.at(-1).head);
    const next = git("commit-tree", merged + "^{tree}", "-p", merged, "-m", "later");
    git("update-ref", task, next, merged);

    writeFileSync(stop, "");
    const recovered = run("approved");
    assert.equal(recovered.status, "done");
    assert.deepEqual(recovered.runs, interrupted.runs);
    assert.equal(read("T2").status, "done");
    assert.equal(git("rev-parse", task + "^"), next);
  });
}

test("запоздалый update-ref после стартовой сверки не дублирует слияние", () => {
  const { cwd, add, run, read, git } = createPlan();
  add("T2", ["T1"]);
  const stop = join(cwd, "stop");
  writeFileSync(stop, "before");
  assert.throws(() => run("approved"), { signal: "SIGKILL" });
  const interrupted = read("T1");
  assert.equal(interrupted.status, "approved");
  const { base, candidate } = interrupted.runs.at(-1);
  assert.equal(git("rev-parse", task), base);

  // Обёртка применит прежний candidate непосредственно перед повторным CAS.
  writeFileSync(join(cwd, "parallel"), candidate);
  writeFileSync(stop, "");
  const recovered = run("approved");
  assert.equal(recovered.status, "done");
  const dependent = read("T2");
  assert.equal(dependent.status, "done");
  assert.equal(git("rev-parse", dependent.workspace.branch + "^"), candidate);
  assert.deepEqual(recovered.runs, interrupted.runs);
});

test("до update-ref подготовленный коммит не завершает тикет", () => {
  const { cwd, run, read, git } = createPlan();
  const stop = join(cwd, "stop");
  writeFileSync(stop, "before");
  assert.throws(() => run("approved"), { signal: "SIGKILL" });
  const ticket = read("T1");
  assert.equal(ticket.status, "approved");
  const review = ticket.runs.at(-1);
  assert.equal(git("rev-parse", task), review.base);
  assert.equal(git("cat-file", "-t", review.candidate), "commit");
  assert.throws(() => run("approved"), { signal: "SIGKILL" });
  assert.deepEqual(read("T1"), ticket);

  writeFileSync(stop, "");
  assert.equal(run("approved").status, "done");
  assert.equal(git("rev-parse", task), review.candidate);
});

test("повтор пустого обновления после движения базы не создаёт слияние", () => {
  const { cwd, run, git } = createPlan();
  const stop = join(cwd, "stop");
  writeFileSync(stop, "after");
  assert.throws(() => run("empty"), { signal: "SIGKILL" });
  const base = git("rev-parse", task);
  const next = git("commit-tree", base + "^{tree}", "-p", base, "-m", "later");
  git("update-ref", task, next, base);
  writeFileSync(stop, "");
  assert.equal(run("approved").status, "done");
  assert.equal(git("rev-parse", task), next);
});

test("Loop вливает проверенный коммит и открывает работу после всех зависимостей", () => {
  const { cwd, add, run, read, git } = createPlan();
  const initial = git("rev-parse", "HEAD");
  add("T2", ["T1"]);
  add("T3", ["T1", "T4"]);
  add("T4", [], "in-progress");
  const first = run("approved");
  assert.equal(first.status, "done");
  const [executor, review] = first.runs;
  const prompt = readFileSync(join(cwd, "prompt-T1"), "utf8");
  const skill = join(import.meta.dirname, "../../.agents/skills/code-review/SKILL.md");
  assert.doesNotMatch(prompt, /Прими решение самостоятельно|## Перепроверка и результат/);
  for (const text of [
    "/code-review --autonomous", skill, "тикет T1", "git diff " + review.base + " " + review.candidate,
    '"approved"', '"needs-fixes"', '"blocked"', '"result"', '"reason"',
  ]) {
    assert.ok(prompt.includes(text), text);
  }
  assert.notEqual(review.sessionId, executor.sessionId);
  assert.equal(review.base, initial);
  assert.equal(review.head, git("rev-parse", first.workspace.branch));
  const second = read("T2");
  assert.equal(second.status, "done");
  assert.equal(git("rev-parse", second.workspace.branch + "^"), review.candidate);
  assert.equal(git("rev-parse", task), second.runs.at(-1).candidate);
  assert.equal(read("T3").status, "todo");
  assert.equal(git("rev-parse", "HEAD"), initial);
});

test("Loop переиспользует ветку задачи и сохраняет отказ без обновления базы", () => {
  const { run, git, read } = createPlan();
  git("branch", "codex/loop/sample");
  const base = git("rev-parse", task);
  git("commit", "--allow-empty", "-qm", "unrelated");
  const ticket = run("needs-fixes");
  assert.equal(git("merge-base", ticket.workspace.branch, "main"), base);
  assert.equal(ticket.status, "needs-fixes");
  assert.equal(read("T2").status, "blocked");
  assert.equal(ticket.runs.at(-1).result, "reviewed");
  assert.equal(git("rev-parse", task), base);
});

test("чистый сдвиг базы сохраняет обе правки после одного ревью", () => {
  const { run, git } = createPlan();
  const ticket = run("move");
  assert.equal(ticket.status, "done");
  assert.deepEqual(ticket.runs.map(run => run.role), ["executor", "reviewer"]);
  assert.equal(git("show", task + ":other"), "parallel");
  assert.equal(git("show", task + ":T1"), "change");
  assert.equal(git("rev-parse", task + "^2"), ticket.runs[1].head);
});

for (const timing of ["early", "late"]) {
  test("конфликт и ревью разрешения в исходном каталоге — " + timing, () => {
    const { cwd, run, git } = createPlan();
    const ticket = run(timing);
    assert.equal(ticket.status, "done", ticket.block?.reason);
    const initial = JSON.parse(readFileSync(join(cwd, "initial-T1")));
    assert.deepEqual(ticket.workspace, initial.workspace);
    assert.equal(ticket.startedAt, initial.startedAt);
    const roles = timing === "early" ? ["executor"] : ["executor", "reviewer"];
    assert.deepEqual(ticket.runs.map(run => run.role), [...roles, "executor", "reviewer"]);
    const review = ticket.runs.at(-1);
    assert.equal(review.base, readFileSync(join(cwd, "parallel"), "utf8"));
    assert.equal(review.decision, "approved");
    assert.equal(git("rev-parse", task), review.candidate);
    assert.equal(git("show", task + ":T1"), "resolved");
  });
}

test("rerere.autoupdate оставляет решение конфликта исполнителю и ревьюеру", () => {
  const { cwd, git, run } = createPlan();
  git("config", "rerere.enabled", "true");
  git("config", "rerere.autoupdate", "true");
  for (const branch of ["parallel", "change"]) {
    git("switch", "-qc", branch, "main");
    writeFileSync(join(cwd, "T1"), branch);
    git("add", "T1");
    git("commit", "-qm", branch);
  }
  assert.throws(() => git("merge", "parallel"), { status: 1 });
  writeFileSync(join(cwd, "T1"), "cached");
  git("commit", "-qam", "Record resolution");
  git("switch", "-q", "main");

  const ticket = run("late");
  assert.equal(ticket.status, "done", ticket.block?.reason);
  assert.deepEqual(ticket.runs.map(run => run.role), [
    "executor", "reviewer", "executor", "reviewer",
  ]);
  assert.equal(git("show", task + ":T1"), "resolved");
  assert.equal(git("config", "rerere.autoupdate"), "true");
});

test("при обновлении ветки задачи одобрение уже сохранено", () => {
  const { cwd, run, git } = createPlan();
  git("branch", "codex/loop/sample");
  const hook = `#!/bin/sh
while read old new ref; do
  if [ "$1" = prepared ] && [ "$ref" = "${task}" ]; then
    cat "$ROOT/sample/tickets/T1.json" > "$ROOT/at-update"
  fi
done
`;
  writeFileSync(join(cwd, ".git/hooks/reference-transaction"), hook, { mode: 0o755 });
  const ticket = run("approved");
  assert.equal(ticket.status, "done");
  const snapshot = JSON.parse(readFileSync(join(cwd, "at-update")));
  assert.equal(snapshot.status, "approved");
  assert.equal(snapshot.runs.at(-1).decision, "approved");
  assert.equal(snapshot.runs.at(-1).candidate, git("rev-parse", task));
});

for (const decision of ["approved", "needs-fixes", "move", "error", "invalid", "unknown"]) {
  test("рабочий каталог ревьюера после " + decision, () => {
    const { cwd, run, git } = createPlan();
    const ticket = run(decision);
    const path = readFileSync(join(cwd, "review-T1"), "utf8");
    const trees = git("worktree", "list", "--porcelain", "-z").split("\0");
    const keep = ["unknown", "error"].includes(decision);
    assert.equal(trees.includes("worktree " + path), keep);
    assert.equal(existsSync(path), keep);
    assert.equal(existsSync(join(path, "..")), keep);
    assert.ok(trees.includes("worktree " + ticket.workspace.path));
    assert.ok(existsSync(ticket.workspace.path));
  });
}

function readReviewResult(cwd) {
  const tickets = readPlan(join(cwd, "sample/tickets"));
  const source = tickets.get("T1").state;
  return {
    status: source.status,
    decision: source.runs.at(-1).decision,
    dependencies: [...tickets.values()]
      .filter(({ state }) => state.id !== "T1")
      .map(({ state }) => [state.id, state.blockedBy]),
    map: readFileSync(join(cwd, "sample/backlog.md"), "utf8")
      .replaceAll(source.runs.at(-1).runId, "<runId>"),
    reviews: readFileSync(join(cwd, "reviews-T1"), "utf8").trim().split("\n").length,
  };
}

test("после записи находок повторный старт даёт результат непрерывного ревью", () => {
  const control = createPlan();
  control.run("findings");
  const expected = readReviewResult(control.cwd);
  assert.equal(expected.status, "done");
  assert.equal(expected.reviews, 1);
  assert.equal(expected.map.match(/- T1 — Добавить экспорт/g)?.length, 1);
  assert.deepEqual(expected.dependencies, [["T2", ["T1"]]]);

  const hook = join(import.meta.dirname, "fixtures/stop-before-approval.cjs");
  const { cwd, run, read } = createPlan(["--require", hook]);
  assert.throws(() => run("findings"), { status: 73 });
  const interrupted = readReviewResult(cwd);
  assert.equal(interrupted.status, "review");
  assert.deepEqual(interrupted.dependencies, expected.dependencies);
  assert.equal(interrupted.map, expected.map);
  const runId = read("T1").runs.at(-1).runId;

  for (let restart = 0; restart < 2; restart++) {
    run("findings");
    assert.equal(read("T1").runs.at(-1).runId, runId);
    assert.deepEqual(readReviewResult(cwd), expected);
  }
});

test("перезапуск после записи исправлений не дублирует блокирующие находки", () => {
  const hook = join(import.meta.dirname, "fixtures/stop-before-approval.cjs");
  const { cwd, run, read } = createPlan(["--require", hook]);
  assert.throws(() => run("fixes"), { status: 73 });
  assert.equal(read("T1").status, "review");
  const directory = join(cwd, "sample/tickets");
  const ids = () => [...readPlan(directory).keys()].sort();
  assert.deepEqual(ids(), ["T1", "T2", "T3"]);
  const ticket = run("fixes");
  assert.deepEqual(ids(), ["T1", "T2", "T3"]);
  assert.equal(ticket.status, "done");
  assert.deepEqual(ticket.runs.slice(1).map(run => run.decision), ["needs-fixes", "approved"]);
});

test("две блокирующие находки исправляются по очереди до общего ревью и слияния", () => {
  const { cwd, run, git, read } = createPlan();
  const ticket = run("fixes", ...roleOptions);
  assert.match(readFileSync(join(cwd, "sample/backlog.md"), "utf8"), /T1.*Добавить экспорт/);
  assert.equal(ticket.status, "done");
  assert.deepEqual(ticket.runs.slice(1).map(run => run.decision), ["needs-fixes", "approved"]);
  assert.equal(git("show", task + ":T1"), "change first second");
  for (const id of ["T2", "T3"]) {
    const fix = read(id);
    checkCalls(cwd, fix, { harness: "opencode", model: "provider/build" });
    assert.equal(fix.fixFor, "T1");
    assert.deepEqual(fix.blockedBy, []);
    assert.equal(fix.workspace, undefined);
    assert.equal(fix.status, "done");
    assert.deepEqual(fix.runs.map(run => run.role), ["executor"]);
    const card = readFileSync(join(cwd, "sample/tickets", id + ".md"), "utf8");
    assert.match(card, /\[T1\]\(T1\.md\)/);
    assert.ok(card.includes(fix.runs[0].result));
  }
});

test("Loop завершает частичную запись done для исправлений без повторного слияния", () => {
  const { runWithNodeArgs, run, read, git } = createPlan();
  const hook = new URL("./fixtures/stop-after-first-fix.mjs", import.meta.url);
  assert.throws(() => runWithNodeArgs(["--import", hook.href], "fixes", ...roleOptions), {
    signal: "SIGKILL",
  });

  const original = read("T1");
  assert.equal(original.status, "approved");
  assert.equal(read("T2").status, "done");
  assert.equal(read("T3").status, "ready-for-review");
  const merged = git("rev-parse", task);
  assert.equal(merged, original.runs.at(-1).candidate);

  run("approved", ...roleOptions);
  for (const id of ["T1", "T2", "T3"]) {
    assert.equal(read(id).status, "done", id);
  }
  assert.equal(git("rev-parse", task), merged);
});

test("одно ревью добавляет зависимый тикет и сохраняет внешнюю находку в карте", () => {
  const { cwd, add, run, git } = createPlan();
  add("T2", [], "cancelled");
  const map = join(cwd, "sample/backlog.md");
  const before = "# Задача\n\n## Находки вне спеки\n- T0 — Архив\n";
  const after = "## План\nСм. tickets/\n";
  writeFileSync(map, before + "\n" + after);

  const source = run("findings");
  assert.equal(source.status, "done");
  const tickets = readPlan(join(cwd, "sample/tickets"));
  assert.equal(tickets.size, 3);
  assert.equal(tickets.get("T2").state.status, "cancelled");
  const followUp = tickets.get("T3");
  assert.deepEqual(followUp.state.blockedBy, ["T1"]);
  assert.match(followUp.card, /R1\. Уточнить проверку/);
  assert.doesNotMatch(followUp.card, /Добавить экспорт/);
  assert.equal(followUp.state.status, "done", followUp.state.block?.reason);
  assert.equal(git("rev-parse", followUp.state.workspace.branch + "^"), source.runs.at(-1).candidate);

  const updated = readFileSync(map, "utf8");
  assert.ok(updated.startsWith(before));
  assert.ok(updated.endsWith(after));
  assert.match(updated.slice(before.length, -after.length), /T1.*Добавить экспорт/);
  assert.doesNotMatch(updated, /Уточнить проверку/);
});

function unblock(cwd, ticket) {
  const { block, ...state } = ticket;
  state.status = block.resumeStatus;
  writeFileSync(join(cwd, "sample/tickets", state.id + ".json"), JSON.stringify(state));
  return state;
}

test("после восстановления спеки исполнение продолжается один раз в прежнем каталоге", () => {
  const { cwd, run, git } = createPlan();
  const spec = join(cwd, "sample/spec.md");
  writeFileSync(join(cwd, "sample/tickets/T1.md"), "# T1\ncard-marker [Спека](../spec.md)");
  const failed = run("fail-in-progress");
  renameSync(spec, spec + ".bak");
  unblock(cwd, failed);

  const blocked = run("approved");
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.block.resumeStatus, "in-progress");
  assert.match(blocked.block.reason, /spec\.md/);
  assert.equal(blocked.runs.length, failed.runs.length + 1);
  const preparation = blocked.runs.at(-1);
  assert.equal(preparation.result, blocked.block.reason);
  assert.equal(existsSync(join(cwd, "agent-skills/harness", preparation.runId)), false);

  renameSync(spec + ".bak", spec);
  assert.deepEqual(run("approved"), blocked);
  unblock(cwd, blocked);
  const resumed = run("approved");
  assert.equal(resumed.status, "done");
  assert.deepEqual(resumed.workspace, failed.workspace);
  assert.equal(resumed.startedAt, failed.startedAt);
  assert.deepEqual(resumed.runs.slice(0, blocked.runs.length), blocked.runs);
  assert.deepEqual(resumed.runs.slice(blocked.runs.length).map(run => run.role),
    ["executor", "reviewer"]);
  const { path } = failed.workspace;
  assert.equal(git("show", task + ":partial"), path + "\n" + path);
});

test("неизвестный исход запуска исполнителя исключает повторное назначение", () => {
  const { cwd, run } = createPlan();
  const ticket = run("unknown-executor");
  assert.equal(ticket.status, "blocked");
  assert.equal(ticket.runs.length, 1);
  assert.equal(ticket.runs[0].outcome, undefined);
  assert.ok(existsSync(join(cwd, "initial-T1")));
  const unblocked = unblock(cwd, ticket);
  assert.deepEqual(run("approved"), unblocked);
});

for (const stage of ["in-progress", "review"]) {
  test("сбой старта harness до запуска worker и возобновление " + stage, () => {
    const { cwd, run } = createPlan();
    const previous = run("fail-" + stage);
    unblock(cwd, previous);
    const ticket = run("fail-start");
    assert.equal(ticket.status, "blocked");
    assert.equal(ticket.block.resumeStatus, stage);
    assert.match(ticket.block.reason, /ENOTDIR/);
    const attempts = ticket.runs.slice(previous.runs.length);
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0].runId, attempts[1].runId);
    assert.equal(attempts[1].result, ticket.block.reason);
    const last = previous.runs.at(-1);
    for (const attempt of attempts) {
      assert.equal(attempt.outcome, "error");
      assert.match(attempt.result, /ENOTDIR/);
      assert.equal(attempt.stage, stage);
      assert.equal(attempt.reviewPath, last.reviewPath);
      assert.equal(existsSync(join(cwd, "call-" + attempt.runId)), false);
    }
    const path = last.reviewPath ?? previous.workspace.path;
    assert.equal(readFileSync(join(path, "partial"), "utf8"), path + "\n" + path + "\n");
    assert.deepEqual(run("approved"), ticket);

    unblock(cwd, ticket);
    const resumed = run("approved");
    assert.equal(resumed.status, "done", resumed.block?.reason);
    assert.deepEqual(resumed.workspace, previous.workspace);
    assert.deepEqual(resumed.runs.slice(0, ticket.runs.length), ticket.runs);
    const next = resumed.runs[ticket.runs.length];
    assert.equal(next.stage, stage);
    assert.equal(next.reviewPath, last.reviewPath);
    assert.equal(next.candidate, last.candidate);
  });
}

for (const stage of ["in-progress", "review", "conflict"]) {
  test("два сбоя и явное возобновление этапа " + stage, () => {
    const { run, cwd, add, read, git } = createPlan();
    if (stage !== "conflict") add("T2");
    const ticket = run("fail-" + stage);
    assert.equal(ticket.status, "blocked");
    assert.equal(ticket.block.resumeStatus, stage);
    const attempts = ticket.runs.filter(run => run.outcome === "error");
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0].runId, attempts[1].runId);
    assert.equal(ticket.block.reason, attempts[1].result);
    const path = stage === "review" ? attempts[1].reviewPath : ticket.workspace.path;
    assert.equal(readFileSync(join(path, "partial"), "utf8"), path + "\n" + path + "\n");
    assert.equal(git("-C", ticket.workspace.path, "branch", "--show-current"), ticket.workspace.branch);
    if (stage !== "conflict") assert.equal(read("T2").status, "done");
    assert.deepEqual(run("approved"), ticket);

    unblock(cwd, ticket);
    const resumed = run("approved");
    assert.equal(resumed.status, "done", resumed.block?.reason);
    assert.equal(resumed.startedAt, ticket.startedAt);
    assert.deepEqual(resumed.workspace, ticket.workspace);
    assert.deepEqual(resumed.runs.slice(0, ticket.runs.length), ticket.runs);
    const next = resumed.runs[ticket.runs.length];
    assert.equal(next.role, attempts[1].role);
    if (stage === "review") {
      assert.equal(next.reviewPath, path);
      assert.equal(next.candidate, attempts[0].candidate);
    } else {
      assert.equal(git("show", task + ":partial"), path + "\n" + path);
    }
  });
}

test("содержательная блокировка сохраняется без повтора", () => {
  const { run } = createPlan();
  const ticket = run("blocked");
  assert.equal(ticket.status, "blocked");
  assert.equal(ticket.block.reason, "Нужна спецификация");
  assert.deepEqual(ticket.runs.map(run => run.outcome), ["blocked"]);
  assert.deepEqual(run("approved"), ticket);
});

test("успешный повтор исполнения и ревью без разблокировки", () => {
  const { run, cwd } = createPlan();
  const ticket = run("retry");
  assert.equal(ticket.status, "done", ticket.block?.reason);
  assert.deepEqual(ticket.runs.map(run => run.outcome), ["error", "success", "error", "success"]);
  assert.equal(readFileSync(join(cwd, "retry-in-progress"), "utf8"), ticket.workspace.path);
  assert.equal(readFileSync(join(cwd, "retry-review"), "utf8"), ticket.runs.at(-1).reviewPath);
});

const roleOptions = [
  "--executor-harness", "opencode", "--executor-model", "provider/build",
  "--reviewer-harness", "codex", "--reviewer-model", "review",
];

function checkCalls(cwd, ticket, executor) {
  assert.equal(ticket.status, "done", ticket.block?.reason);
  for (const run of ticket.runs) {
    const expected = run.role === "executor" ? executor : { harness: "codex", model: "review" };
    const call = JSON.parse(readFileSync(join(cwd, "call-" + run.runId)));
    assert.deepEqual(call, expected);
    assert.deepEqual({ harness: run.harness, model: run.model }, expected);
  }
}

for (const overrides of [
  { model: "provider/custom" },
  { harness: "codex" },
  { harness: "codex", model: "custom" },
]) {
  test("настройки исполнителя из карточки " + JSON.stringify(overrides), () => {
    const { cwd, add, run, read } = createPlan();
    const fields = Object.entries(overrides).map(([key, value]) => "- " + key + ": " + value);
    writeFileSync(join(cwd, "sample/tickets/T1.md"),
      ["# T1", "## Исполнитель", ...fields, "## Проверка", "card-marker"].join("\n"));
    add("T2");
    const first = run("approved", ...roleOptions);
    const defaults = { harness: "opencode", model: "provider/build" };
    checkCalls(cwd, first, { ...defaults, ...overrides });
    checkCalls(cwd, read("T2"), defaults);
  });
}

test("после сдвига базы конфликт разрешает исполнитель из карточки", () => {
  const { cwd, run } = createPlan();
  writeFileSync(join(cwd, "sample/tickets/T1.md"),
    "# T1\ncard-marker\n## Исполнитель\nharness: opencode\nmodel: provider/fix");
  const ticket = run("late");
  assert.equal(ticket.status, "done", ticket.block?.reason);
  assert.deepEqual(ticket.runs.map(run => JSON.parse(readFileSync(join(cwd, "call-" + run.runId)))), [
    { harness: "opencode", model: "provider/fix" }, { harness: "codex" },
    { harness: "opencode", model: "provider/fix" }, { harness: "codex" },
  ]);
});

for (const decision of ["findings", "fixes"]) {
  test("Loop восстанавливает пару после записи Markdown — " + decision, () => {
    const hook = join(import.meta.dirname, "fixtures/stop-after-card.cjs");
    const { cwd, run, read } = createPlan(["--require", hook]);
    const directory = join(cwd, "sample/tickets");
    const blocking = decision === "fixes";
    const base = join(directory, blocking ? "T3" : "t02-review");
    assert.throws(() => run(decision), { status: 73 });
    assert.ok(existsSync(base + ".md"));
    assert.ok(!existsSync(base + ".json"));
    const runId = read("T1").runs.at(-1).runId;

    for (let restart = 0; restart < 2; restart++) {
      const source = run(decision);
      assert.equal(source.status, "done");
      assert.equal(source.runs[1].runId, runId);
      const tickets = readPlan(directory);
      const ids = blocking ? ["T2", "T3"] : ["T2"];
      assert.equal(tickets.size, ids.length + 1);
      for (const [index, id] of ids.entries()) {
        const { state } = tickets.get(id);
        assert.deepEqual(state.reviewFinding, { runId, index });
        assert.equal(state.fixFor, blocking ? "T1" : undefined);
      }
      const reviews = readFileSync(join(cwd, "reviews-T1"), "utf8").trim().split("\n");
      assert.deepEqual(reviews, source.runs.slice(1).map(run => run.runId));
      assert.equal(reviews.length, blocking ? 2 : 1);
    }
  });
}

test("обрыв после маркера и первой находки сохраняет карту до повторного старта", () => {
  const { cwd, runWithNodeArgs, run, read } = createPlan();
  const map = join(cwd, "sample/backlog.md");
  const before = "# Задача\n\n## Находки вне спеки\n- T0 — Архив\n";
  const after = "## План\nСм. tickets/\n";
  writeFileSync(map, before + after);
  const hook = join(import.meta.dirname, "fixtures/stop-during-backlog.cjs");
  assert.throws(() => runWithNodeArgs(["--require", hook], "findings"), { status: 73 });
  const interrupted = readFileSync(map, "utf8");
  const runId = read("T1").runs.at(-1).runId;
  const expected = before + `<!-- loop-review ${runId} -->\n` +
    "- T1 — Добавить экспорт\n- T1 — Добавить импорт\n\n" + after;

  for (let restart = 0; restart < 2; restart++) {
    const source = run("findings");
    assert.equal(source.status, "done");
    assert.equal(readReviewResult(cwd).reviews, 1);
    assert.equal(readFileSync(map, "utf8"), expected);
  }
  assert.equal(interrupted, before + after);
});

function createRecoveryPlan(pause) {
  const date = "2026-01-01T12:00:00Z";
  const plan = createPlan([], {
    PAUSE_RUN: pause, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
  });
  plan.add("T4", ["T1"]);
  return plan;
}

function readRecoveryResult({ cwd, git }) {
  const directory = join(cwd, "sample/tickets");
  const tickets = readPlan(directory);
  const harness = join(cwd, "agent-skills/harness");
  const calls = readFileSync(join(cwd, "calls"), "utf8").trim().split("\n");
  const ids = new Map();
  const cards = {};
  const results = {};
  for (const [id, { state, card }] of tickets) {
    assert.equal(state.status, "done", JSON.stringify(state));
    cards[id] = { card, state };
    for (const [index, run] of state.runs.entries()) {
      const key = id + "-" + (index + 1);
      ids.set(run.runId, key);
      const result = JSON.parse(readFileSync(join(harness, run.runId, "result.json")));
      assert.equal(result.state, run.outcome);
      assert.equal(result.sessionId, run.sessionId);
      results[key] = result;
    }
  }
  assert.deepEqual(readdirSync(harness).sort(), [...ids.keys()].sort());
  assert.deepEqual([...calls].sort(), [...ids.keys()].sort());
  const backlog = readFileSync(join(cwd, "sample/backlog.md"), "utf8");
  const history = git("log", "--format=%H %P %T %s", task);
  // Даты Git фиксированы. Для случайных UUID сохраняем все связи между записями.
  const snapshot = JSON.stringify({ cards, results, calls, backlog, history }, (key, value) => {
    if (["startedAt", "path", "reviewPath"].includes(key)) return undefined;
    return value;
  });
  let normalized = snapshot;
  for (const [runId, key] of ids) normalized = normalized.replaceAll(runId, key);
  return JSON.parse(normalized);
}

function checkInterruption({ cwd, read, git }, point, pause) {
  const source = read("T1");
  const last = source.runs.at(-1);
  const record = join(cwd, "agent-skills/harness", last.runId);
  if (point === "assignment") assert.ok(!existsSync(record));
  if (point === "review") {
    assert.equal(source.status, "review");
    assert.equal(source.runs.length, 2);
    assert.equal(JSON.parse(readFileSync(join(record, "result.json"))).state, "success");
  }
  if (point === "findings") {
    assert.ok(existsSync(join(cwd, "sample/tickets/T3.json.loop-pending")));
  }
  if (point === "done") {
    assert.equal(source.status, "approved");
    assert.equal(git("rev-parse", task), last.candidate);
  }
  if (pause) {
    const [id, index] = pause.split("-");
    const run = read(id).runs[index - 1];
    assert.equal(readFileSync(join(cwd, "waiting"), "utf8"), run.runId);
    const directory = join(cwd, "agent-skills/harness", run.runId);
    assert.ok(existsSync(join(directory, "process.json")));
    assert.ok(!existsSync(join(directory, "result.json")));
    if (point === "conflict") assert.equal(run.stage, "conflict");
    if (point === "retry") assert.equal(run.retryOf, read(id).runs[index - 2].runId);
  }
  return source;
}

test("Фикстура останавливает Loop на T1-2 при публикации результата в момент чтения", () => {
  const cwd = mkdtempSync(join(tmpdir(), "loop-interrupt-"));
  const tickets = join(cwd, "sample/tickets");
  mkdirSync(tickets, { recursive: true });
  writeFileSync(join(tickets, "T1.json"), JSON.stringify({ status: "review" }));
  writeFileSync(join(cwd, "point"), "review");
  mkdirSync(join(cwd, "T1-2"));
  const interrupt = new URL("./fixtures/interrupt-loop.mjs", import.meta.url);
  const script = `
    import fs from "node:fs";
    const result = "T1-2/result.json";
    const { readFileSync } = fs;
    fs.readFileSync = (path, ...args) => {
      if (path === result) fs.writeFileSync(path, '{"state":"success"}');
      return readFileSync(path, ...args);
    };
    await import(${JSON.stringify(interrupt.href)});
    fs.readFileSync(result, "utf8");
  `;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd, env: { ...process.env, ROOT: cwd },
  }), { signal: "SIGKILL" });
  assert.ok(existsSync(join(cwd, "T1-2/result.json")));
});

test("Обычный перезапуск Loop даёт тот же результат на каждом этапе плана", async t => {
  const control = createRecoveryPlan();
  control.run("recovery");
  const expected = readRecoveryResult(control);
  assert.deepEqual(expected.calls, [
    "T1-1", "T1-2", "T2-1", "T3-1", "T1-3", "T4-1", "T4-2", "T4-3", "T4-4",
  ]);
  assert.equal(expected.results["T4-3"].state, "error");
  assert.equal(expected.results["T4-3"].code, 1);
  const reviews = control.read("T4").runs.slice(-2);
  assert.equal(reviews[0].reviewPath, reviews[1].reviewPath);
  assert.equal(expected.cards.T4.state.runs.at(-1).retryOf, "T4-3");
  assert.equal(control.git("show", task + ":T1"), "change first second");
  assert.equal(control.git("show", task + ":T4"), "resolved");
  assert.equal(expected.backlog.match(/Добавить экспорт/g)?.length, 1);

  for (const [point, pause] of [
    ["assignment"], ["execution", "T1-1"], ["review"], ["findings"],
    ["fix", "T2-1"], ["conflict", "T4-2"], ["retry", "T4-4"], ["done"],
  ]) {
    await t.test(point, () => {
      const plan = createRecoveryPlan(pause);
      const { cwd, read, runWithNodeArgs } = plan;
      const interrupt = join(import.meta.dirname, "fixtures/interrupt-loop.mjs");
      const run = stage => {
        writeFileSync(join(cwd, "point"), stage);
        return runWithNodeArgs(["--import", interrupt], "recovery");
      };
      assert.throws(() => run(point), { signal: "SIGKILL" });
      const source = checkInterruption(plan, point, pause);
      const last = source.runs.at(-1);
      run("restart");
      assert.deepEqual(read("T1").workspace, source.workspace);
      assert.equal(read("T1").startedAt, source.startedAt);
      assert.equal(read("T1").runs.at(source.runs.length - 1).runId, last.runId);
      if (pause) {
        const [id, index] = pause.split("-");
        assert.equal(readFileSync(join(cwd, "observed"), "utf8"), read(id).runs[index - 1].runId);
      }
      assert.deepEqual(readRecoveryResult(plan), expected);
    });
  }
});

test("Сквозной сценарий Loop от параллельного старта A и B до разблокировки C", () => {
  const { cwd, runCli, read, add, git } = createPlan();
  const agent = readFileSync(new URL("./fixtures/acceptance-agent.cjs", import.meta.url));
  writeFileSync(join(cwd, "codex"), agent);
  add("T2");
  add("T3", ["T1"]);
  const first = runCli([], "acceptance");
  const a = read("T1");
  const b = read("T2");
  const c = read("T3");
  const fix = read("T4");
  assert.notEqual(a.workspace.path, b.workspace.path);
  assert.notEqual(a.workspace.branch, b.workspace.branch);
  assert.deepEqual(a.runs.slice(1).map(run => run.decision), ["needs-fixes", "approved"]);
  assert.equal(fix.fixFor, "T1");
  assert.equal(fix.runs.length, 1);
  assert.equal(b.runs[1].decision, "approved");
  assert.equal(a.runs[2].base, b.runs[1].candidate);
  assert.equal(git("rev-parse", task), a.runs[2].candidate);
  assert.equal(c.status, "blocked");
  assert.deepEqual(c.runs.map(run => run.outcome), ["error", "error"]);
  assert.equal(c.runs[1].retryOf, c.runs[0].runId);
  for (const attempt of c.runs) {
    assert.equal(readFileSync(join(cwd, "attempt-" + attempt.runId), "utf8"), c.workspace.path);
  }
  assert.deepEqual(first, {
    status: "idle",
    report: {
      done: ["T1", "T2", "T4"],
      blocked: [{ id: "T3", reason: c.runs[1].result, resumeStatus: "in-progress" }],
      unmetDependencies: [],
      outOfScope: [],
    },
  });
  assert.deepEqual(runCli([], "acceptance"), first);
  assert.deepEqual(read("T3"), c);

  // Явная ручная разблокировка по формату плана.
  unblock(cwd, c);
  const last = runCli([], "acceptance");
  const completed = read("T3");
  assert.deepEqual(completed.workspace, c.workspace);
  assert.deepEqual(completed.runs.slice(2).map(run => run.stage), ["in-progress", "review"]);
  assert.equal(completed.runs.at(-1).decision, "approved");
  assert.equal(git("show", task + ":T3"), "continued");
  const ids = ["T1", "T2", "T3", "T4"];
  for (const id of ids) assert.equal(read(id).status, "done");
  assert.deepEqual(last.report, {
    done: ids, blocked: [], unmetDependencies: [], outOfScope: [],
  });
});

function createReplyPlan(script, environment = {}, nodeOptions = []) {
  return createPlan(nodeOptions, {
    REPLY_SCRIPT: JSON.stringify(script),
    ...environment,
  }, "./fixtures/reply-agent.cjs");
}

function readReplyCalls(cwd) {
  const path = join(cwd, "reply-calls.jsonl");
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

for (const harness of ["codex", "opencode"]) {
  test("Loop исправляет ответы обеих ролей в исходной сессии — " + harness, () => {
    const { cwd, run, read, git } = createReplyPlan({
      executor: [
        {
          kind: "before-json",
          prefix: "Вот результат:\n",
          reply: { status: "ready-for-review", result: "implemented" },
        },
        { kind: "json", reply: { status: "ready-for-review", result: "implemented" } },
      ],
      reviewer: [
        { kind: "json", reply: { status: "approved" } },
        {
          kind: "markdown",
          reply: { status: "approved", result: "reviewed", inScope: [], outOfScope: [] },
        },
      ],
    });
    const ticket = run(
      "repair",
      "--executor-harness", harness,
      "--reviewer-harness", harness,
    );
    assert.equal(ticket.status, "done", ticket.block?.reason);
    assert.deepEqual(ticket.runs.map(run => run.role), [
      "executor", "executor", "reviewer", "reviewer",
    ]);
    assert.deepEqual(ticket.runs.map(run => run.outcome), [
      "invalid-reply", "success", "invalid-reply", "success",
    ]);
    const [firstExecutor, secondExecutor, firstReviewer, secondReviewer] = ticket.runs;
    assert.match(firstExecutor.result, /Некорректный JSON/);
    assert.match(firstReviewer.result, /нужно непустое строковое поле result/);
    assert.equal(secondExecutor.repairOf, firstExecutor.runId);
    assert.equal(secondExecutor.repairAttempt, 1);
    assert.equal(secondExecutor.sessionId, firstExecutor.sessionId);
    assert.equal(secondReviewer.repairOf, firstReviewer.runId);
    assert.equal(secondReviewer.repairAttempt, 1);
    assert.equal(secondReviewer.sessionId, firstReviewer.sessionId);
    assert.equal(git("show", task + ":T1"), "change");

    const calls = readReplyCalls(cwd);
    assert.equal(calls.length, 4);
    const executorCalls = calls.filter(call => call.role === "executor");
    const reviewerCalls = calls.filter(call => call.role === "reviewer");
    assert.equal(executorCalls[1].runId, secondExecutor.runId);
    assert.equal(executorCalls[1].prompt.includes(firstExecutor.result), true);
    assert.match(executorCalls[1].prompt, /Верни прежний результат одним JSON-объектом/);
    assert.match(executorCalls[1].prompt, /"ready-for-review"/);
    assert.doesNotMatch(executorCalls[1].prompt, /next-ticket --autonomous/);
    assert.equal(reviewerCalls[1].runId, secondReviewer.runId);
    assert.equal(reviewerCalls[1].prompt.includes(firstReviewer.result), true);
    assert.match(reviewerCalls[1].prompt, /"needs-fixes"/);
    assert.doesNotMatch(reviewerCalls[1].prompt, /code-review --autonomous/);
    if (harness === "codex") {
      assert.ok(executorCalls[1].args.includes("resume"));
      assert.ok(executorCalls[1].args.includes(firstExecutor.sessionId));
      assert.ok(reviewerCalls[1].args.includes("resume"));
      assert.ok(reviewerCalls[1].args.includes(firstReviewer.sessionId));
    } else {
      for (const [call, sessionId] of [
        [executorCalls[1], firstExecutor.sessionId],
        [reviewerCalls[1], firstReviewer.sessionId],
      ]) {
        const index = call.args.indexOf("--session");
        assert.ok(index >= 0);
        assert.equal(call.args[index + 1], sessionId);
      }
    }
  });
}

test("второй запрос на исправление возвращает валидный ответ и сохраняет историю", () => {
  const { cwd, run } = createReplyPlan({
    executor: [
      { kind: "prose", text: "Я всё сделал, вот результат без JSON." },
      { kind: "json", reply: { status: "blocked" } },
      { kind: "json", reply: { status: "ready-for-review", result: "implemented" } },
    ],
    reviewer: [
      { kind: "json", reply: { status: "approved", result: "reviewed", inScope: [], outOfScope: [] } },
    ],
  });
  const ticket = run("repair");
  assert.equal(ticket.status, "done", ticket.block?.reason);
  assert.deepEqual(ticket.runs.slice(0, 3).map(run => run.outcome), [
    "invalid-reply", "invalid-reply", "success",
  ]);
  const [original, firstRepair, secondRepair] = ticket.runs;
  assert.equal(firstRepair.repairAttempt, 1);
  assert.equal(secondRepair.repairOf, firstRepair.runId);
  assert.equal(secondRepair.repairAttempt, 2);
  assert.equal(original.sessionId, firstRepair.sessionId);
  assert.equal(original.sessionId, secondRepair.sessionId);
  const executorCalls = readReplyCalls(cwd).filter(call => call.role === "executor");
  assert.equal(executorCalls.length, 3);
  assert.equal(executorCalls[1].prompt.includes(original.result), true);
  assert.equal(executorCalls[2].prompt.includes(firstRepair.result), true);
  assert.match(firstRepair.result, /нужно непустое строковое поле reason/);
});

test("валидный ответ blocked не вызывает запроса на исправление", () => {
  const executor = createReplyPlan({
    executor: [{ kind: "json", reply: { status: "blocked", reason: "Нужна спецификация" } }],
  });
  const blocked = executor.run("repair");
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.block.reason, "Нужна спецификация");
  assert.deepEqual(blocked.runs.map(run => run.outcome), ["blocked"]);
  assert.equal(readReplyCalls(executor.cwd).length, 1);

  const reviewer = createReplyPlan({
    executor: [{ kind: "json", reply: { status: "ready-for-review", result: "implemented" } }],
    reviewer: [{ kind: "json", reply: { status: "blocked", reason: "Нет доступа" } }],
  });
  const reviewed = reviewer.run("repair");
  assert.equal(reviewed.status, "blocked");
  assert.equal(reviewed.block.reason, "Нет доступа");
  assert.deepEqual(reviewed.runs.map(run => run.outcome), ["success", "blocked"]);
  assert.equal(readReplyCalls(reviewer.cwd).length, 2);
});

test("невалидный ответ без sessionId блокирует тикет с причиной", () => {
  const { cwd, run } = createReplyPlan({
    executor: [{ kind: "prose", text: "Ответ без JSON." }],
  }, { REPLY_SESSION: "omit" });
  const ticket = run("repair");
  assert.equal(ticket.status, "blocked");
  assert.match(ticket.block.reason, /нет идентификатора сессии/);
  assert.equal(ticket.runs.length, 1);
  assert.equal(ticket.runs[0].outcome, "invalid-reply");
  assert.equal(readReplyCalls(cwd).length, 1);
});

test("после трёх невалидных ответов тикет заблокирован с причиной", () => {
  const { cwd, run, read } = createReplyPlan({
    executor: [
      { kind: "prose", text: "Ответ без JSON." },
      { kind: "json", reply: { status: "unknown", result: "ok" } },
      {
        kind: "before-json",
        prefix: "Результат:\n",
        reply: { status: "ready-for-review", result: "implemented" },
      },
    ],
  });
  const ticket = run("repair");
  assert.equal(ticket.status, "blocked");
  assert.match(ticket.block.reason, /после 2 запросов на исправление/);
  assert.match(ticket.block.reason, /Некорректный JSON/);
  assert.equal(ticket.block.resumeStatus, "in-progress");
  assert.equal(ticket.runs.length, 3);
  assert.deepEqual(ticket.runs.map(run => run.outcome), [
    "invalid-reply", "invalid-reply", "invalid-reply",
  ]);
  assert.deepEqual(ticket.runs.slice(1).map(run => run.repairAttempt), [1, 2]);
  const calls = readReplyCalls(cwd);
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(call => call.sessionId)).size, 1);
  run("repair");
  assert.equal(readReplyCalls(cwd).length, 3);
  assert.deepEqual(read("T1"), ticket);
});

for (const stopAttempt of [1, 2]) {
  test("перезапуск Loop между запросами на исправление сохраняет лимит — " + stopAttempt, () => {
    const hook = join(import.meta.dirname, "fixtures/stop-after-repair-assignment.cjs");
    const { cwd, run, read } = createReplyPlan({
      executor: [
        { kind: "prose", text: "Ответ без JSON." },
        { kind: "json", reply: { status: "other" } },
        { kind: "json", reply: { status: "unknown" } },
      ],
    }, { STOP_REPAIR_ATTEMPT: String(stopAttempt) }, ["--require", hook]);
    assert.throws(() => run("repair"), { signal: "SIGKILL" });
    const interrupted = read("T1");
    assert.equal(interrupted.status, "in-progress");
    assert.equal(interrupted.runs.length, stopAttempt + 1);
    const assigned = interrupted.runs.at(-1);
    assert.equal(assigned.repairAttempt, stopAttempt);
    assert.equal(assigned.outcome, undefined);
    assert.equal(assigned.result, undefined);
    assert.equal(readReplyCalls(cwd).length, stopAttempt);

    const blocked = run("repair");
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.block.reason, /после 2 запросов на исправление/);
    assert.equal(blocked.runs.length, 3);
    assert.equal(blocked.runs[stopAttempt].runId, assigned.runId);
    assert.deepEqual(blocked.runs.map(run => run.outcome), [
      "invalid-reply", "invalid-reply", "invalid-reply",
    ]);
    assert.deepEqual(blocked.runs.slice(1).map(run => run.repairAttempt), [1, 2]);
    const calls = readReplyCalls(cwd);
    assert.equal(calls.length, 3);
    assert.equal(new Set(calls.map(call => call.sessionId)).size, 1);
    assert.equal(calls[stopAttempt].runId, assigned.runId);
    assert.equal(calls[stopAttempt].repairAttempt, stopAttempt);
    run("repair");
    assert.equal(readReplyCalls(cwd).length, 3);
  });
}
