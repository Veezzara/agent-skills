const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");

const base = process.env.ROOT + "/sample/tickets/" +
  (process.env.DECISION === "fixes" ? "T3" : "t02-review");
for (const [method, destination] of [["writeFileSync", 0], ["renameSync", 1]]) {
  const original = fs[method];
  fs[method] = (...args) => {
    const result = original(...args);
    if (args[destination] === base + ".md") process.exit(73);
    return result;
  };
}
syncBuiltinESMExports();
