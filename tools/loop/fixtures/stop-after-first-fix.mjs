import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

// Останавливаем только процесс CLI после атомарной замены JSON исправления.
const firstFix = join(process.env.ROOT, "sample/tickets/T2.json");
const { renameSync } = fs;
fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (to === firstFix && JSON.parse(fs.readFileSync(to)).status === "done") {
    process.kill(process.pid, "SIGKILL");
  }
};
syncBuiltinESMExports();
