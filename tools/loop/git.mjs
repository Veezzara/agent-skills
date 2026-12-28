import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createTicketWorkspace(planDirectory, runId) {
  const branch = "codex/loop-" + runId;
  const path = join(mkdtempSync(join(tmpdir(), "loop-work-")), "tree");
  execFileSync("git", [
    "-C", planDirectory,
    "worktree", "add", "-q", "-b", branch, path, "HEAD",
  ]);
  return { branch, path };
}
