export default {
  probe: ["opencode", "session", "list", "--format", "json"],
  unavailable: "OpenCode CLI не установлен или не читает список сессий",
  run({ session, title, model = "deepseek/deepseek-flash" }, prompt) {
    if (!session && !title) throw Error("Для новой сессии OpenCode нужен --title");
    const target = session ? ["--session", session] : ["--title", title];
    return ["opencode", "run", "--format", "json", "--model", model, ...target, "--", prompt];
  },
};
