// Never persist binary attachments, file bodies or environment maps in chat diagnostics.
const sensitive = /password|passwd|secret|credential|cookie|authorization|token|api[-_]?key|private[-_]?key|signature|^env$/i;
function safe(value: string) {
  const result = value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, "[已隐藏]")
    .replace(/\b(?:bearer\s+|basic\s+|sk-|gh[pousr]_|github_pat_|eyJ)[\w.+=\/-]+/gi, "[已隐藏]")
    .replace(/(https?:\/\/)[^\s/]+@/gi, "$1[已隐藏]@")
    .replace(/((?:password|passwd|secret|cookie|authorization|token|api[-_]?key|signature|credential)["']?\s*[:=\s]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi, "$1[已隐藏]");
  return result.length > 4096 ? result.slice(0, 4080) + "\n… 已截断" : result;
}

export function toolInput(tool: string, args: unknown) {
  if (!args || typeof args !== "object") return {};
  const params = { ...args } as Record<string, unknown>;
  let command: string | undefined;
  if (tool === "bash" && typeof params.command === "string") {
    command = safe(params.command);
    delete params.command;
  }
  try {
    const parameters = JSON.stringify(params, (key, value) =>
      sensitive.test(key) || /^(content|oldText|newText|base64|data)$/i.test(key) ? "[已隐藏]" : value, 2);
    return { command, parameters: parameters === "{}" ? undefined : safe(parameters) };
  } catch { return { command }; }
}

export function toolOutput(tool: string | undefined, content: unknown, failed: boolean) {
  if (!Array.isArray(content) || (!failed && ["read","write","edit"].includes(tool ?? ""))) return;
  const text = content.filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n");
  return text ? safe(text) : undefined;
}
