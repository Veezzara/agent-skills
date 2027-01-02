import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function createWorkspacePath() {
  return join(mkdtempSync(join(tmpdir(), "loop-work-")), "tree");
}

function checkTaskBranch(directory, ref) {
  const trees = git(directory, "worktree", "list", "--porcelain", "-z");
  if (trees.split("\0").includes("branch " + ref)) {
    throw Error("Ветка задачи открыта в рабочем каталоге: " + ref);
  }
}

export function ensureTaskBranch(planDirectory) {
  const branch = "codex/loop/" + basename(dirname(planDirectory));
  const ref = "refs/heads/" + branch;
  git(planDirectory, "check-ref-format", ref);
  if (!git(planDirectory, "branch", "--list", "--format=%(refname)", branch)) {
    git(planDirectory, "branch", branch, "HEAD");
  }
  checkTaskBranch(planDirectory, ref);
  return ref;
}

export function createTicketWorkspace(planDirectory, runId, base = "HEAD") {
  const branch = "codex/loop-" + runId;
  const path = createWorkspacePath();
  git(planDirectory, "worktree", "add", "-q", "-b", branch, path, base);
  return { branch, path };
}

function commonGitDirectory(path) {
  return realpathSync(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"));
}

export function checkTicketWorkspace(directory, { workspace, id }) {
  const { path, branch } = workspace;
  if (realpathSync(git(path, "rev-parse", "--show-toplevel")) !== realpathSync(path) ||
      commonGitDirectory(path) !== commonGitDirectory(directory) ||
      realpathSync(git(directory, "rev-parse", "--show-toplevel")) === realpathSync(path) ||
      !branch.startsWith("codex/loop-") || git(path, "branch", "--show-current") !== branch) {
    throw Error("Не совпадает рабочий каталог или ветка " + id);
  }
}

function commitTicket({ workspace: { path }, id }) {
  git(path, "add", "-A");
  const mergeHead = git(path, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD");
  if (existsSync(mergeHead) || git(path, "diff", "--cached", "--name-only")) {
    git(path, "commit", "-qm", "Loop: " + id);
  }
  return git(path, "rev-parse", "HEAD");
}

/**
 * @typedef {{base: string, head: string, candidate: string}} Merge
 * Коммиты ветки задачи, тикета и подготовленного результата соответственно.
 */

/** @typedef {{conflict: true, base: string, head: string}} Conflict */

/** @returns {Merge | Conflict} */
export function prepareMerge(directory, ref, state) {
  checkTicketWorkspace(directory, state);
  const head = commitTicket(state);
  return buildMerge(directory, git(directory, "rev-parse", ref), state.id, head);
}

/** @returns {Merge | Conflict} */
function buildMerge(directory, base, id, head) {
  if (head === base) return { base, head, candidate: base };

  let tree;
  try {
    tree = git(directory, "merge-tree", "--write-tree", base, head).split("\n")[0];
  } catch (error) {
    if (error.status === 1) return { conflict: true, base, head };
    throw error;
  }
  const candidate = git(directory, "commit-tree", tree,
    "-p", base, "-p", head, "-m", "Merge " + id);
  return { base, head, candidate };
}

export function createReviewWorkspace(directory, candidate) {
  const path = createWorkspacePath();
  git(directory, "worktree", "add", "-q", "--detach", path, candidate);
  return path;
}

export function checkReviewWorkspace(directory, path, candidate) {
  if (!path || commonGitDirectory(path) !== commonGitDirectory(directory) ||
      realpathSync(git(path, "rev-parse", "--show-toplevel")) !== realpathSync(path) ||
      git(path, "branch", "--show-current") || git(path, "rev-parse", "HEAD") !== candidate) {
    throw Error("Изменился рабочий каталог ревью " + path);
  }
}

export function removeReviewWorkspace(directory, { reviewPath: path, candidate }) {
  // После перезапуска путь из плана может указывать на другую рабочую копию.
  const trees = git(directory, "worktree", "list", "--porcelain", "-z").split("\0\0");
  const expected = ["worktree " + realpathSync(path), "HEAD " + candidate, "detached"].join("\0");
  if (!trees.includes(expected)) throw Error("Не совпадает рабочий каталог ревью");
  git(directory, "worktree", "remove", path);
  rmdirSync(dirname(path));
}

// Существование объекта не доказывает слияние. Проверяем достижимость
// именно результата последней попытки, даже если ветка уже ушла вперёд.
export function isMergeApplied(directory, ref, approved) {
  const { base, candidate } = approved.rebuilt ?? approved;
  // Без изменений candidate уже был в базе до update-ref. Повторяем CAS.
  if (candidate === base) return false;
  return isAncestor(directory, candidate, ref);
}

function isAncestor(directory, commit, ref) {
  try {
    git(directory, "merge-base", "--is-ancestor", commit, ref);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

/** @returns {Conflict | undefined} При успешном обновлении конфликт отсутствует. */
export function applyMerge(directory, ref, id, approved, saveRebuilt) {
  let merge = approved.rebuilt ?? approved;
  while (true) {
    checkTaskBranch(directory, ref);
    try {
      git(directory, "update-ref", ref, merge.candidate, merge.base);
      return;
    } catch (error) {
      const current = git(directory, "rev-parse", ref);
      if (current === merge.base) throw error;
      // Прежний update-ref мог завершиться уже после стартовой сверки.
      if (isMergeApplied(directory, current, merge)) return;
      if (merge.candidate === merge.base && isAncestor(directory, merge.base, current)) {
        // Пустое обновление подтверждаем на новой вершине без лишнего коммита.
        merge = { base: current, candidate: current };
        continue;
      }
      merge = buildMerge(directory, current, id, approved.head);
    }
    if (merge.conflict) return merge;
    saveRebuilt({ base: merge.base, candidate: merge.candidate });
  }
}

export function checkConflictWorkspace(directory, state, { head, base }) {
  checkTicketWorkspace(directory, state);
  const { path } = state.workspace;
  if (git(path, "rev-parse", "HEAD") !== head || git(path, "rev-parse", "MERGE_HEAD") !== base) {
    throw Error("Изменились участники слияния " + state.id);
  }
}

export function prepareConflict(directory, state, merge) {
  checkTicketWorkspace(directory, state);
  const { path } = state.workspace;
  if (git(path, "rev-parse", "HEAD") !== merge.head || git(path, "status", "--porcelain")) {
    throw Error("Изменился рабочий каталог " + state.id);
  }
  try {
    // Решение rerere остаётся в рабочем файле, исполнитель подтверждает его в индексе.
    git(path, "merge", "--no-rerere-autoupdate", "--no-commit", "--no-ff", merge.base);
  } catch (error) {
    if (error.status !== 1 || !git(path, "ls-files", "-u")) throw error;
    checkConflictWorkspace(directory, state, merge);
    return;
  }
  throw Error("Не удалось воспроизвести конфликт " + state.id);
}

export function checkResolution(directory, state, merge) {
  checkConflictWorkspace(directory, state, merge);
  if (git(state.workspace.path, "ls-files", "-u")) {
    throw Error("Остались неразрешённые конфликты " + state.id);
  }
}
