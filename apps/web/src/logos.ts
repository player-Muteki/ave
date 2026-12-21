import openai from "@lobehub/icons-static-svg/icons/openai.svg";
import claude from "@lobehub/icons-static-svg/icons/claude.svg";
import gemini from "@lobehub/icons-static-svg/icons/gemini.svg";
import deepseek from "@lobehub/icons-static-svg/icons/deepseek.svg";
import qwen from "@lobehub/icons-static-svg/icons/qwen.svg";
import grok from "@lobehub/icons-static-svg/icons/grok.svg";
import mistral from "@lobehub/icons-static-svg/icons/mistral.svg";

const gpt = { name: "OpenAI", logo: openai };
const brands: Record<string, { name: string; logo: string }> = {
  openai: gpt, "openai-codex": gpt, anthropic: { name: "Anthropic", logo: claude },
  google: { name: "Google", logo: gemini }, deepseek: { name: "DeepSeek", logo: deepseek },
  qwen: { name: "Qwen", logo: qwen }, xai: { name: "xAI", logo: grok }, mistral: { name: "Mistral", logo: mistral },
};
export function brand(provider?: string, label = "") {
  if (!provider) return;
  if (provider !== "ave-local") return brands[provider];
  return brands[Object.entries({ openai: /gpt/i, anthropic: /claude/i, google: /gemini/i, deepseek: /deepseek/i,
    qwen: /qwen/i, xai: /grok/i, mistral: /mistral/i }).find(([, pattern]) => pattern.test(label))?.[0] ?? ""];
}
