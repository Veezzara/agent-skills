const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");

const rename = fs.renameSync;
const marker = process.env.ROOT + "/interrupted";
fs.renameSync = (from, to) => {
  if (to === process.env.ROOT + "/sample/tickets/T1.json" &&
      !fs.existsSync(marker) && ["approved", "needs-fixes"].includes(JSON.parse(fs.readFileSync(from)).status)) {
    fs.writeFileSync(marker, "");
    process.exit(73);
  }
  return rename(from, to);
};
syncBuiltinESMExports();
