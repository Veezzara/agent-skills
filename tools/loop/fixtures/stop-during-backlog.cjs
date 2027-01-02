const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");

const write = fs.writeFileSync;
fs.writeFileSync = (path, data, options) => {
  const partial = typeof data === "string" &&
    /^<!-- loop-review .+ -->\n- T1 — Добавить экспорт\n/m.exec(data);
  if (partial) {
    write(path, data.slice(0, partial.index + partial[0].length), options);
    process.exit(73);
  }
  return write(path, data, options);
};
syncBuiltinESMExports();
