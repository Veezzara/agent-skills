import { spawn } from "node:child_process";
import { closeSync, createReadStream, openSync } from "node:fs";
import { join } from "node:path";
import { readHarnessEvents } from "./events.mjs";
import { processIdentity, publishRecord } from "./runs.mjs";

function runAgent(command, args, stdout, stderr) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", stdout, stderr] });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

function classifyResult({ code, signal }, response) {
  if (response.failure || signal || code !== 0) {
    const reason = response.failure || (signal ? "Сигнал " + signal : "Код выхода " + code);
    return { state: "error", reason };
  }
  if (response.conflict || !response.complete || !response.text?.trim()) {
    return { state: "unknown" };
  }
  return { state: "success", text: response.text };
}

async function executeRun(directory, harness, sessionId, command, ...args) {
  const pid = process.pid;
  publishRecord(directory, "process", { pid, identity: processIdentity(pid), harness });
  closeSync(4); // Блокировка запуска больше не нужна после публикации PID.
  closeSync(3);

  const events = join(directory, "events.jsonl");
  const stdout = openSync(events, "wx", 0o600);
  const stderr = openSync(join(directory, "stderr.log"), "wx", 0o600);
  let exit;
  try {
    exit = await runAgent(command, args, stdout, stderr);
  } catch (error) {
    publishRecord(directory, "result", { state: "error", reason: error.message });
    return;
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }

  const run = { harness, sessionId: sessionId || undefined };
  const response = await readHarnessEvents(createReadStream(events), run);
  publishRecord(directory, "result", {
    ...exit, sessionId: run.sessionId, ...classifyResult(exit, response),
  });
}

await executeRun(...process.argv.slice(2));
