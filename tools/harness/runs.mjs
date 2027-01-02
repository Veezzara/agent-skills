import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));

function runDirectory(runId) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(runId)) {
    throw Error("Для запуска нужен UUID");
  }
  const home = process.env.XDG_STATE_HOME;
  const root = home && isAbsolute(home) ? home : join(homedir(), ".local", "state");
  return join(root, "agent-skills", "harness", runId.toLowerCase());
}

export function publishRecord(directory, name, value) {
  const path = join(directory, name + ".json");
  writeFileSync(path + ".tmp", JSON.stringify(value) + "\n", { mode: 0o600 });
  renameSync(path + ".tmp", path);
}

function readRecord(directory, name) {
  try {
    return JSON.parse(readFileSync(join(directory, name + ".json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function processIdentity(pid) {
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  // Имя процесса в скобках может содержать пробелы и скобки. Поле 22 — starttime.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (["Z", "X"].includes(fields[0])) return undefined;
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return boot + ":" + fields[19];
}

function isRunning(record) {
  if (!record?.identity) return false;
  try {
    return processIdentity(record.pid) === record.identity;
  } catch {
    return false;
  }
}

/**
 * running подтверждён живым процессом, error — явным сбоем.
 * unknown не разрешает повтор. sessionId известен при продолжении или из журнала.
 * @returns {{runId: string, state: "running"|"success"|"error"|"unknown",
 *   sessionId?: string, code?: number|null, signal?: string|null,
 *   reason?: string, text?: string}}
 * Полный текст успешного ответа возвращает только result.
 */
export function readRun(runId, includeText = false) {
  return readPublishedRun(runId, includeText) ?? { runId, state: "unknown" };
}

/** До первой публикации возвращает undefined, чтобы Loop мог отложить сверку. */
export function readPublishedRun(runId, includeText = false) {
  const directory = runDirectory(runId);
  // Проверяем запускающий процесс до чтения PID — он может выйти сразу после публикации.
  const launcher = readRecord(directory, "launcher");
  const starting = launcher?.pid !== process.pid && isRunning(launcher);
  const record = readRecord(directory, "process");
  const running = record ? isRunning(record) : starting;
  const result = readRecord(directory, "result");
  if (!record && !result && !starting) return undefined;
  if (!result) return { runId, state: running ? "running" : "unknown" };
  const { text, ...status } = result;
  return { runId, ...(includeText ? result : status) };
}

/** Каталог резервируется атомарно ещё до первой публикации launcher. */
export function isRunReserved(runId) {
  return lstatSync(runDirectory(runId), { throwIfNoEntry: false }) !== undefined;
}

// Только подтверждённый отказ до запуска worker. Занятый runId может быть активен.
export class RunStartError extends Error {
  static exitCode = 73;
}

function reserveRun(runId) {
  const directory = runDirectory(runId);
  try {
    mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST" && error.path === directory) {
      throw Error("runId уже занят: " + runId);
    }
    throw new RunStartError(error.message, { cause: error });
  }

  return directory;
}

function recordStartFailure(directory, runId, reason) {
  const result = { state: "error", reason };
  try {
    publishRecord(directory, "result", result);
  } catch (error) {
    throw new RunStartError(reason + ": " + error.message, { cause: error });
  }
  return { runId, ...result };
}

export async function startRun(runId, harness, command, sessionId) {
  const directory = reserveRun(runId);
  publishRecord(directory, "launcher", { pid: process.pid, identity: processIdentity(process.pid) });
  // Канал готовности закрывается после публикации PID. От читателя worker не зависит.
  let child;
  try {
    child = spawn(process.execPath, [worker, directory, harness, sessionId ?? "", ...command], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    await once(child, "spawn");
  } catch (error) {
    return recordStartFailure(directory, runId, error.message);
  }
  child.unref();
  await once(child.stdio[3].resume(), "end");
  return readRun(runId);
}
