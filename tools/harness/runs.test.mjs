import assert from "node:assert/strict";
import { RunStartError } from "./runs.mjs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const invoke = promisify(execFile);
const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const agent = `#!/usr/bin/env node
const fs = require("node:fs");
const text = process.argv.at(-1);
const session = process.env.TEST_SESSION;
fs.appendFileSync("starts", text + "\\n");
console.error("diagnostic");
const emit = (event) => console.log(JSON.stringify(event));
const codex = process.argv.includes("exec");
emit(codex ? { type: "thread.started", thread_id: session } : { sessionID: session });
if (text === "lost" && process.ppid > 1) process.kill(process.ppid, "SIGKILL");
if (text === "error") emit({ type: "error", message: "failed" });
setTimeout(() => {
  if (codex) {
    const phase = text === "early" ? "commentary" : "final_answer";
    emit({ type: "item.completed", item: { type: "agent_message", phase, text } });
    emit({ type: "turn.completed" });
  } else {
    emit({ type: "text", part: { text } });
    const reason = text === "early" ? "tool-calls" : "stop";
    emit({ type: "step_finish", part: { reason } });
  }
}, text === "first" ? 600 : 0);
`;

function createFixture(name) {
  const cwd = mkdtempSync(join(tmpdir(), "harness-"));
  const session = randomUUID();
  writeFileSync(join(cwd, name), agent, { mode: 0o700 });
  const env = {
    ...process.env, XDG_STATE_HOME: cwd, TEST_SESSION: session,
    PATH: cwd + ":" + process.env.PATH,
  };
  async function call(...args) {
    const { stdout } = await invoke(process.execPath, [cli, ...args], { cwd, env, timeout: 5000 });
    return JSON.parse(stdout);
  }
  function start(id, text, options = ["--title", id]) {
    return call("run", name, "--detached", "--run-id", id, ...options, "--", text);
  }
  async function result(id) {
    for (let i = 0; i < 60; i++) {
      const reply = await call("result", id);
      if (reply.state !== "running") return reply;
      await delay(40);
    }
    assert.fail("Запуск не завершился");
  }
  return { call, start, result, session, cwd };
}

for (const name of ["codex", "opencode"]) {
  test(name + ": повторный runId и два поручения одной сессии", async () => {
    const { start, call, result, session, cwd } = createFixture(name);
    const id = randomUUID();
    const starts = await Promise.allSettled([start(id, "first"), start(id, "first")]);
    assert.equal(starts.filter(entry => entry.status === "fulfilled").length, 1);
    const duplicate = starts.find(entry => entry.status === "rejected");
    assert.notEqual(duplicate.reason.code, RunStartError.exitCode);
    assert.match(duplicate.reason.stderr, /runId уже занят/);
    assert.equal((await call("status", id)).state, "running");
    const first = await result(id);
    assert.equal(first.state, "success");
    assert.equal(first.sessionId, session);
    assert.equal(first.text, "first");
    const second = randomUUID();
    await start(second, "second", ["--session", first.sessionId]);
    assert.equal((await result(second)).text, "second");
    assert.deepEqual(await call("result", id), first);
    assert.equal(readFileSync(join(cwd, "starts"), "utf8"), "first\nsecond\n");
    const directory = join(cwd, "agent-skills", "harness", id);
    assert.match(readFileSync(join(directory, "events.jsonl"), "utf8"), /first/);
    assert.equal(readFileSync(join(directory, "stderr.log"), "utf8"), "diagnostic\n");
  });

  for (const [text, expected] of [["early", "unknown"], ["error", "error"], ["lost", "unknown"]]) {
    test(name + ": " + text, async () => {
      const { start, result } = createFixture(name);
      const id = randomUUID();
      await start(id, text);
      assert.equal((await result(id)).state, expected);
    });
  }
}
