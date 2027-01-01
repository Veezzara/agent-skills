import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const task = "refs/heads/codex/loop/sample";
const cli = join(import.meta.dirname, "cli.mjs");

// Сдвигаем ветку между сохранением approved и настоящим git update-ref.
function installBaseChange(cwd) {
  const wrapper = `#!/bin/sh
export PATH="$ORIGINAL_PATH"
if [ "$1" = update-ref ] && [ "$2" = "$TASK_REF" ] && [ ! -e "$ROOT/moved" ]; then
  grep -Eq '"status":[[:space:]]*"approved"' "$ROOT/sample/tickets/T1.json" || exit 1
  git update-ref "$2" "$(cat "$ROOT/parallel")" "$4" || exit 1
  touch "$ROOT/moved"
fi
exec git "$@"
`;
  writeFileSync(join(cwd, "git"), wrapper, { mode: 0o755 });
}

function createPlan() {
  const cwd = mkdtempSync(join(tmpdir(), "loop-review-"));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  git("commit", "--allow-empty", "-qm", "initial");
  const directory = join(cwd, "sample/tickets");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(cwd, "sample/spec.md"), "spec-marker");
  const agent = readFileSync(new URL("./fixtures/review-agent.cjs", import.meta.url));
  writeFileSync(join(cwd, "codex"), agent, { mode: 0o755 });
  function add(id, blockedBy = [], status = "todo") {
    writeFileSync(join(directory, id + ".md"), "# " + id + "\ncard-marker");
    writeFileSync(join(directory, id + ".json"), JSON.stringify({ id, status, blockedBy }));
  }
  add("T1");
  const read = id => JSON.parse(readFileSync(join(directory, id + ".json")));
  function run(decision) {
    if (["move", "late"].includes(decision)) installBaseChange(cwd);
    execFileSync(process.execPath, [cli, directory, "codex"], {
      cwd, timeout: 15000,
      env: {
        ...process.env, ORIGINAL_PATH: process.env.PATH, PATH: cwd + ":" + process.env.PATH,
        XDG_STATE_HOME: cwd, ROOT: cwd, DECISION: decision, TASK_REF: task,
      },
    });
    return read("T1");
  }
  return { cwd, run, git, add, read };
}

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
    const keep = decision === "unknown";
    assert.equal(trees.includes("worktree " + path), keep);
    assert.equal(existsSync(path), keep);
    assert.equal(existsSync(join(path, "..")), keep);
    assert.ok(trees.includes("worktree " + ticket.workspace.path));
    assert.ok(existsSync(ticket.workspace.path));
  });
}

test("две блокирующие находки исправляются по очереди до общего ревью и слияния", () => {
  const { cwd, run, git, read } = createPlan();
  const ticket = run("fixes");
  assert.equal(ticket.status, "done");
  assert.deepEqual(ticket.runs.slice(1).map(run => run.decision), ["needs-fixes", "approved"]);
  assert.equal(git("show", task + ":T1"), "change first second");
  for (const id of ["T2", "T3"]) {
    const fix = read(id);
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
