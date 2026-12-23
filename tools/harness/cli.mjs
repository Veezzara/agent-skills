import { spawn, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import harnesses from "./adapters/index.mjs";

function probe(harness) {
  const [command, ...args] = harness.probe;
  const result = spawnSync(command, args, { stdio: "ignore", timeout: 12000 });
  return result.status === 0
    ? { available: true }
    : { available: false, reason: harness.unavailable };
}

function getHarness(name) {
  if (!Object.hasOwn(harnesses, name)) throw Error(`Неизвестный харнесс: ${name}`);
  return harnesses[name];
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

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === "list" && args.length === 0) return print(discover());
  if (action === "select" && args.length < 2) return select(args[0]);
  if (action !== "run" || !args.length)
    throw Error("Использование: list | select [HARNESS] | run HARNESS [OPTIONS] -- PROMPT");

  const [name, ...runArgs] = args;
  const harness = getHarness(name);
  const { values, positionals } = parseArgs({
    args: runArgs,
    allowPositionals: true,
    options: {
      session: { type: "string" },
      title: { type: "string" },
      model: { type: "string" },
    },
  });
  if (positionals.length !== 1 || !positionals[0].trim()) throw Error("Нужно одно непустое поручение");
  const [command, ...commandArgs] = harness.run(values, positionals[0]);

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

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
