import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmdirSync } from "node:fs";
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

function checkTicketWorkspace(directory, { workspace, id }) {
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
  if (git(path, "diff", "--cached", "--name-only")) {
    git(path, "commit", "-qm", "Loop: " + id);
  }
  return git(path, "rev-parse", "HEAD");
}

/**
 * @typedef {{base: string, head: string, candidate: string}} Merge
 * Коммиты ветки задачи, тикета и подготовленного результата соответственно.
 */

/** @returns {Merge} */
export function prepareMerge(directory, ref, state) {
  checkTicketWorkspace(directory, state);
  const head = commitTicket(state);
  const base = git(directory, "rev-parse", ref);
  if (head === base) return { base, head, candidate: base };

  const tree = git(directory, "merge-tree", "--write-tree", base, head).split("\n")[0];
  const candidate = git(directory, "commit-tree", tree,
    "-p", base, "-p", head, "-m", "Merge " + state.id);
  return { base, head, candidate };
}

export function createReviewWorkspace(directory, candidate) {
  const path = createWorkspacePath();
  git(directory, "worktree", "add", "-q", "--detach", path, candidate);
  return path;
}

export function removeReviewWorkspace(directory, path) {
  git(directory, "worktree", "remove", path);
  rmdirSync(dirname(path));
}

export function applyMerge(directory, ref, { base, candidate }) {
  checkTaskBranch(directory, ref);
  git(directory, "update-ref", ref, candidate, base);
}
