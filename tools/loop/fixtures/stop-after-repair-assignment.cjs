const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");

const target = process.env.ROOT + "/sample/tickets/T1.json";
const attempt = Number(process.env.STOP_REPAIR_ATTEMPT);
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const result = rename(from, to);
  if (to !== target) return result;
  const ticket = JSON.parse(fs.readFileSync(to, "utf8"));
  const last = ticket.runs?.at(-1);
  if (last?.repairAttempt === attempt && !last.outcome && last.result === undefined) {
    process.kill(process.pid, "SIGKILL");
  }
  return result;
};
syncBuiltinESMExports();
