const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { ROOT, DELAY_RECORD } = process.env;

const rename = fs.renameSync;
fs.renameSync = (source, target) => {
  if (DELAY_RECORD === "exit-worker") {
    if (target.endsWith("/process.json")) process.exit(1);
    if (target.endsWith("/launcher.json") && fs.existsSync(target)) {
      throw Error("Повторный запуск launcher для " + target);
    }
  }
  if (DELAY_RECORD === "interrupt" && target.endsWith("/launcher.json")) {
    rename(source, target);
    process.kill(-process.ppid, "SIGKILL");
    return;
  }
  if (DELAY_RECORD === "assignment" && target.endsWith("/T0.json")) {
    rename(source, target);
    process.kill(process.pid, "SIGKILL");
    return;
  }
  if (target.endsWith("/" + DELAY_RECORD + ".json")) {
    fs.writeFileSync(ROOT + "/publishing", String(process.pid));
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(ROOT + "/publish") && Date.now() < deadline) {
      Atomics.wait(signal, 0, 0, 20);
    }
  }
  return rename(source, target);
};

// Разрешаем публикацию только после чтения обеих отсутствующих записей.
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  try {
    return read(path, ...args);
  } catch (error) {
    if (!DELAY_RECORD && error.code === "ENOENT" && String(path).endsWith("/result.json")) {
      fs.writeFileSync(ROOT + "/observed", "");
    }
    throw error;
  }
};
syncBuiltinESMExports();
