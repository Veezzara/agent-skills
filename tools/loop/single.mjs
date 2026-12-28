import { realpathSync } from "node:fs";
import { runSingleTicket } from "./coordinator.mjs";

const [planDirectory, harness, ...extra] = process.argv.slice(2);
if (!planDirectory || !["codex", "opencode"].includes(harness) || extra.length) {
  throw Error("Использование: node single.mjs ПУТЬ/tickets codex|opencode");
}

const result = await runSingleTicket(realpathSync(planDirectory), harness);
console.log(JSON.stringify(result));
