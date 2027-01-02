import { spawn, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { readRun, RunStartError, startRun } from "./runs.mjs";
import harnesses, { getHarness } from "./adapters/index.mjs";

function probe(harness) {
  const [command, ...args] = harness.probe;
  const result = spawnSync(command, args, { stdio: "ignore", timeout: 12000 });
  return result.status === 0
    ? { available: true }
    : { available: false, reason: harness.unavailable };
}

function print(value) {
  console.log(JSON.stringify(value));
}

function discover() {
  return Object.entries(harnesses).map(([name, harness]) => ({ name, ...probe(harness) }));
}

function select(name) {
  if (name !== undefined) {
    const result = probe(getHarness(name));
    if (!result.available) throw Error(`${name}: ${result.reason}`);
    return print({ state: "selected", harness: name });
  }

  const candidates = discover();
  const available = candidates.filter((candidate) => candidate.available);
  if (available.length === 1) return print({ state: "selected", harness: available[0].name });
  print({ state: available.length ? "choice-required" : "unavailable", harnesses: candidates });
}

function parseRun(args) {
  const [name, ...runArgs] = args;
  const harness = getHarness(name);
  const { values, positionals } = parseArgs({
    args: runArgs,
    allowPositionals: true,
    options: {
      recover: { type: "boolean" },
      detached: { type: "boolean" },
      "run-id": { type: "string" },
      session: { type: "string" },
      title: { type: "string" },
      model: { type: "string" },
    },
  });
  if (positionals.length !== 1 || !positionals[0].trim()) throw Error("Нужно одно непустое поручение");
  const [command, ...commandArgs] = harness.run(values, positionals[0]);
  return { name, values, command, commandArgs };
}

async function runForeground(name, command, commandArgs) {
  const child = spawn(command, commandArgs, { stdio: "inherit" });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal) {
        reject(Error(`${name} остановлен сигналом ${signal}. Проверьте состояние перед повтором`));
      } else {
        process.exitCode = code;
        resolve();
      }
    });
  });
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === "list" && args.length === 0) return print(discover());
  if (action === "select" && args.length < 2) return select(args[0]);
  if ((action === "status" || action === "result") && args.length === 1) {
    return print(readRun(args[0], action === "result"));
  }
  if (action !== "run" || !args.length)
    throw Error("Использование: list | select [HARNESS] | status UUID | result UUID | " +
      "run HARNESS [--detached --run-id UUID] [OPTIONS] -- PROMPT");

  const { name, values, command, commandArgs } = parseRun(args);
  if (values.detached) {
    return print(await startRun(
      values["run-id"], name, [command, ...commandArgs], values.session, values.recover,
    ));
  }
  if (values.recover) throw Error("--recover требует --detached");
  if (values["run-id"] !== undefined) throw Error("--run-id требует --detached");
  await runForeground(name, command, commandArgs);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = error instanceof RunStartError ? RunStartError.exitCode : 1;
});
