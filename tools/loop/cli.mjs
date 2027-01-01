import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { buildAgentSettings } from "./agents.mjs";
import { runLoop } from "./coordinator.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    concurrency: { type: "string", default: "3" },
    "executor-harness": { type: "string" },
    "executor-model": { type: "string" },
    "reviewer-harness": { type: "string" },
    "reviewer-model": { type: "string" },
  },
});
const [directory, harness] = positionals;
if (!directory || positionals.length > 2 ||
    (!harness && (!values["executor-harness"] || !values["reviewer-harness"]))) {
  throw Error("Использование: node cli.mjs ПУТЬ/tickets [codex|opencode] [--concurrency N] " +
    "[--executor-harness NAME] [--executor-model MODEL] [--reviewer-harness NAME] [--reviewer-model MODEL]");
}

const concurrency = Number(values.concurrency);
if (!/^\d+$/.test(values.concurrency) || !Number.isSafeInteger(concurrency) || concurrency < 1) {
  throw Error("--concurrency требует положительное целое число");
}

const agents = {
  executor: buildAgentSettings(values["executor-harness"] ?? harness, values["executor-model"]),
  reviewer: buildAgentSettings(values["reviewer-harness"] ?? harness, values["reviewer-model"]),
};
const result = await runLoop(realpathSync(directory), agents, concurrency);
console.log(JSON.stringify(result));
