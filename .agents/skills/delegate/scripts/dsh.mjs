import { once } from "node:events";
import { parseArgs } from "node:util";
import { constants, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { open } from "node:fs/promises";
import { join } from "node:path";
import WebSocket from "ws";

const origin = "http://127.0.0.1:3080";
const root = realpathSync(process.cwd());
const print = (data) => console.log(JSON.stringify(data));

async function connect(token) {
  const url = new URL("/connect?interactions=none", origin);
  url.searchParams.set("token", token);
  const res = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (res.status !== 302 || !cookie) throw Error("connect HTTP " + res.status);
  const headers = { origin, cookie };
  const socket = new WebSocket("ws://127.0.0.1:3080/api/remote.mux", {
    headers,
    handshakeTimeout: 8000,
    followRedirects: false,
  });
  const controller = new AbortController();
  socket.on("error", () => controller.abort());
  socket.on("close", () => controller.abort());
  await once(socket, "open");
  async function rpc(name, request, timeout = 10000) {
    if (name === "workspace/follow") {
      const streamId = crypto.randomUUID();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
      const reply = once(socket, "message", { signal });
      socket.send(JSON.stringify({
        type: "open", streamId, endpoint: name, payload: { args: {} },
      }));
      const [data] = await reply;
      const frame = JSON.parse(data.toString());
      if (frame.streamId !== streamId || frame.value?.type !== "baseline")
        throw Error(frame.error?.code ?? "Missing workspace baseline");
      socket.send(JSON.stringify({ type: "cancel", streamId }));
      return frame.value.value;
    }
    const method = "session/" + name;
    const rpcId = crypto.randomUUID();
    const args = name === "list" ? { _request: request } : { request };
    const response = await fetch(origin + "/api/" + method, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(timeout),
      ]),
      body: JSON.stringify({
        type: "client-request",
        method,
        rpcId,
        payload: { args },
      }),
    });
    if (!response.ok) throw Error(name + " HTTP " + response.status);
    const reply = await response.json();
    if (reply.rpcId !== rpcId) throw Error("RPC id mismatch");
    if (!reply.result?.ok) throw Error(name + ": " + reply.result?.error?.code);
    return reply.result.value;
  }
  return { rpc, close: () => socket.close() };
}

function summary({ cursor, pendingInput, active, running, queue }) {
  return {
    cursor,
    pendingInput,
    active,
    running,
    queued: queue?.length ?? null,
  };
}

export function extract(output, since) {
  return output.records
    .flatMap(({ event }) => {
      if (event.type !== "assistant/message" || event.seq <= since) return [];
      const text = event.data.message.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("")
        .trim();
      return text ? [{ seq: event.seq, text }] : [];
    })
    .sort((a, b) => a.seq - b.seq);
}

export async function run(rpc, argv, emit = print) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      since: { type: "string" },
      observe: { type: "boolean" },
      timeout: { type: "string" },
    },
  });
  const [cmd, sessionId, text] = positionals;
  if (cmd === "create" || cmd === "workspace") {
    if (positionals.length !== 1 || Object.keys(values).length)
      throw Error("Expected " + cmd + " without arguments");
    const { items } = await rpc("workspace/follow");
    const matches = items.filter(({ path }) => {
      if (path === root) return true;
      try {
        return realpathSync(path) === root;
      } catch {
        return false;
      }
    });
    if (matches.length !== 1 || !matches[0].workspaceId)
      throw Error("Expected one workspace for " + root + ", found " + matches.length);
    const { workspaceId } = matches[0];
    if (cmd === "workspace") return emit({ workspaceId, cwd: root });
    const { sessionId: id } = await rpc("create", { workspaceId });
    if (!id) throw Error("Missing session ID, check sessions before retrying");
    return emit({ id, workspaceId, cwd: root });
  }
  const since = Number(values.since ?? -1);
  const seconds = Number(values.timeout ?? 300);
  if (
    !Number.isSafeInteger(since) ||
    since < -1 ||
    !Number.isInteger(seconds) ||
    seconds < 1 ||
    seconds > 3600
  )
    throw Error("Invalid cursor or timeout");
  if (
    !["sessions", "status", "messages", "wait", "send"].includes(cmd) ||
    positionals.length !== (cmd === "sessions" ? 1 : cmd === "send" ? 3 : 2)
  )
    throw Error(
      "Expected sessions | workspace | create | status ID | messages ID | wait ID | send ID TEXT",
    );
  const { items } = await rpc("list", {});
  const local = items.filter((s) => !s.parentSessionId && s.cwd === root);
  const describe = (s) => ({
    id: s.sessionId,
    title: s.projections?.values?.title,
    blank: s.blank,
    running: s.running,
  });
  if (cmd === "sessions") return emit(local.map(describe));
  const target = local.find((s) => s.sessionId === sessionId);
  if (!target) throw Error("Unknown session for " + root);
  const state = await rpc("state", { sessionId });
  if (since > state.cursor) throw Error("Cursor ahead of session");
  if (cmd === "status") return emit({ ...describe(target), ...summary(state) });
  if (cmd === "send") {
    if (
      !text.trim() ||
      state.running ||
      state.pendingInput.length ||
      state.queue?.length
    )
      throw Error("Empty prompt or session busy");
    if (since !== state.cursor)
      throw Error("Pass current status cursor with --since");
    const requestId = crypto.randomUUID();
    emit({ requestId, since });
    const result = await rpc("prompt", {
      sessionId,
      requestId,
      mode: "queue",
      content: [{ type: "text", text }],
    });
    if (!result.accepted) throw Error("No acceptance receipt");
    return emit({ accepted: true, since });
  }
  const deadline = Date.now() + seconds * 1000;
  let afterSeq = since;
  let latest;
  do {
    const timeoutMs =
      cmd === "messages"
        ? 1000
        : Math.max(
            1000,
            Math.min(values.observe ? 5000 : 30000, deadline - Date.now()),
          );
    const {
      state: current,
      output,
      reason,
    } = await rpc(
      "wait",
      {
        sessionId,
        afterSeq,
        timeoutMs,
        maxMessages: 64,
      },
      timeoutMs + 10000,
    );
    const messages = extract(output, afterSeq);
    latest = messages.at(-1) ?? latest;
    const done =
      cmd === "messages" ||
      reason !== "timeout" ||
      output.truncated ||
      (values.observe && messages.length) ||
      Date.now() >= deadline;
    if (done) {
      const selected =
        cmd === "messages" || values.observe
          ? messages.slice(-8)
          : latest
            ? [latest]
            : [];
      return emit({
        ...summary(current),
        reason,
        truncated: output.truncated || messages.length > selected.length,
        messages: selected.map((m) => ({
          seq: m.seq,
          text: m.text.slice(0, 4000),
          chars: m.text.length,
        })),
      });
    }
    afterSeq = current.cursor;
  } while (true);
}

export async function runtimeToken() {
  const uid = process.getuid();
  const dir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const path = join(dir, "dsh-web-3080.token");
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) || stat.size > 512)
      throw Error("Unsafe dsh token file");
    return (await file.readFile("utf8")).trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    await file?.close();
  }
}

async function main() {
  let input = process.env.DSH_WEB_TOKEN || (await runtimeToken());
  if (!input && !process.stdin.isTTY) {
    input = "";
    for await (const chunk of process.stdin) input += chunk;
  }
  input = input?.trim();
  if (input?.startsWith("http"))
    input = new URL(input).searchParams.get("token");
  if (!input) throw Error("Start dsh web via ~/.local/bin/dsh or supply DSH_WEB_TOKEN");
  const client = await connect(input);
  try {
    await run(client.rpc, process.argv.slice(2));
  } finally {
    client.close();
  }
}

if (import.meta.main)
  main().catch((error) => {
    console.error(
      error instanceof TypeError
        ? "Check dsh Web URL and connection"
        : error.message,
    );
    process.exitCode = 1;
  });
