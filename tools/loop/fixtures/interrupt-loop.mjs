import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { ROOT } = process.env;
const directory = ROOT + "/sample/tickets/";
const point = fs.readFileSync(ROOT + "/point", "utf8");
const { renameSync, readFileSync } = fs;

function stop() {
  process.kill(process.pid, "SIGKILL");
}

fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (point === "assignment" && to === directory + "T1.json") stop();
  if (point === "findings" && to === directory + "T3.md") stop();
  if (point === "done" && to === directory + "T2.json" &&
      JSON.parse(readFileSync(to)).status === "done") stop();
};

// На повторном старте отпускаем живого агента только при чтении его результата.
fs.readFileSync = (path, ...args) => {
  if (!String(path).endsWith("/result.json")) return readFileSync(path, ...args);

  if (fs.existsSync(ROOT + "/waiting")) {
    const runId = readFileSync(ROOT + "/waiting", "utf8");
    if (path.endsWith("/" + runId + "/result.json")) {
      if (point !== "restart") stop();
      fs.writeFileSync(ROOT + "/observed", runId);
    }
  }

  const result = readFileSync(path, ...args);
  if (point === "review") {
    const ticket = JSON.parse(readFileSync(directory + "T1.json"));
    if (ticket.status === "review") stop();
  }
  return result;
};
syncBuiltinESMExports();
