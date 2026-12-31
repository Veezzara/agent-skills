import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { runLoop } from "./coordinator.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { concurrency: { type: "string", default: "3" } },
});
const [directory, harness] = positionals;
if (positionals.length !== 2 || !["codex", "opencode"].includes(harness)) {
  throw Error("Использование: node cli.mjs ПУТЬ/tickets codex|opencode [--concurrency N]");
}

const concurrency = Number(values.concurrency);
if (!/^\d+$/.test(values.concurrency) || !Number.isSafeInteger(concurrency) || concurrency < 1) {
  throw Error("--concurrency требует положительное целое число");
}

const result = await runLoop(realpathSync(directory), harness, concurrency);
console.log(JSON.stringify(result));
