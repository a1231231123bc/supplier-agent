import { gigachat, openAiCompatible, type LLM } from "./index.ts";

/**
 * Пользователь вводит только ключ. По его виду угадываем сервис,
 * а модель выбираем из списка моделей, который сервис отдаёт сам.
 */
export interface AutoLlm {
  llm: LLM;
  /** Для показа пользователю: «OpenRouter, deepseek/...». */
  label: string;
}

interface Service {
  name: string;
  baseUrl: string;
  /** Какие модели брать в первую очередь, по порядку. */
  prefer: RegExp[];
  /** Только бесплатные модели (OpenRouter отдаёт цены в списке). */
  freeOnly?: boolean;
  /** Где проверить ключ, если список моделей открыт без ключа. */
  keyCheckUrl?: string;
}

const OPENROUTER: Service = {
  name: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  // Бесплатный список на OpenRouter часто меняется: сначала известные сильные семейства, потом что угодно, кроме мелких.
  prefer: [
    /deepseek.*(chat|v3)/i,
    /qwen.*(72|235|32)b/i,
    /llama-(3\.3|4).*70b|llama-4/i,
    /gemma-4-31b/i,
    /gemma-[3-9]/i,
    /nemotron.*super/i,
    /gemini/i,
    /mistral/i,
    /^[^~](?!.*(nano|1\.7b|toolcall|mini)).*/i,
  ],
  freeOnly: true,
  keyCheckUrl: "https://openrouter.ai/api/v1/key",
};
const GROQ: Service = {
  name: "Groq",
  baseUrl: "https://api.groq.com/openai/v1",
  prefer: [/llama-3\.3-70b/i, /qwen/i, /llama/i, /./],
};
const GEMINI: Service = {
  name: "Google Gemini",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  prefer: [/gemini-[\d.]+-flash$/i, /flash/i, /gemini/i],
};
const OPENAI: Service = { name: "OpenAI", baseUrl: "https://api.openai.com/v1", prefer: [/^gpt-4\.1-mini$/, /^gpt-4o-mini$/, /mini/i, /^gpt/] };
const DEEPSEEK: Service = { name: "DeepSeek", baseUrl: "https://api.deepseek.com", prefer: [/deepseek-chat/, /./] };
const MISTRAL: Service = { name: "Mistral", baseUrl: "https://api.mistral.ai/v1", prefer: [/mistral-small-latest/, /mistral-large-latest/, /small/, /./] };

const GIGACHAT_BASE = "https://gigachat.devices.sberbank.ru/api/v1";
const GIGACHAT_AUTH = "https://ngw.devices.sberbank.ru:9443/api/v2/oauth";

/** Сервисы, которые стоит попробовать для этого ключа, по порядку. */
export function guessServices(key: string): Service[] | "gigachat" {
  if (key.startsWith("sk-or-")) return [OPENROUTER];
  if (key.startsWith("gsk_")) return [GROQ];
  if (key.startsWith("AIza")) return [GEMINI];
  if (key.startsWith("sk-")) return [OPENAI, DEEPSEEK];
  // Ключ авторизации GigaChat: длинная строка base64 (client_id:secret)
  if (/^[A-Za-z0-9+/]{40,}={0,2}$/.test(key) && key.length > 60) return "gigachat";
  return [MISTRAL, OPENROUTER, GROQ];
}

type ModelInfo = { id: string; pricing?: { prompt?: string; completion?: string }; context_length?: number };

async function listModels(service: Service, key: string): Promise<ModelInfo[] | null> {
  try {
    if (service.keyCheckUrl) {
      const check = await fetch(service.keyCheckUrl, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
      if (!check.ok) return null;
    }
    const res = await fetch(`${service.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { data?: ModelInfo[] };
    return data.data ?? [];
  } catch {
    return null;
  }
}

export function pickModel(service: Service, models: ModelInfo[]): string | null {
  let pool = models.filter((m) => !/embed|whisper|tts|audio|image|vision|guard|moderation|realtime|transcribe|search|dall-e/i.test(m.id));
  if (service.freeOnly) {
    pool = pool.filter((m) => m.id.endsWith(":free") || (m.pricing?.prompt === "0" && m.pricing?.completion === "0"));
    pool = pool.filter((m) => (m.context_length ?? 32_000) >= 16_000);
  }
  // Gemini отдаёт id вида models/gemini-...
  const id = (m: ModelInfo) => m.id.replace(/^models\//, "");
  for (const re of service.prefer) {
    const hit = pool.find((m) => re.test(id(m)));
    if (hit) return id(hit);
  }
  return null;
}

const cache = new Map<string, AutoLlm>();

export async function autoLlm(key: string, overrides: { baseUrl?: string; model?: string; provider?: string } = {}): Promise<AutoLlm> {
  key = key.trim();
  if (!key) throw new Error("Не задан ключ модели");
  const cacheKey = JSON.stringify([key, overrides]);
  const hit = cache.get(cacheKey);
  if (hit) return hit;

  const guess = overrides.provider === "gigachat" ? "gigachat" : guessServices(key);
  let result: AutoLlm | null = null;

  if (guess === "gigachat") {
    const model = overrides.model || "GigaChat";
    result = {
      llm: gigachat({
        authKey: key,
        scope: process.env.GIGACHAT_SCOPE ?? "GIGACHAT_API_PERS",
        authUrl: process.env.GIGACHAT_AUTH_URL ?? GIGACHAT_AUTH,
        baseUrl: overrides.baseUrl || GIGACHAT_BASE,
        model,
      }),
      label: `GigaChat, ${model}`,
    };
  } else {
    const services = overrides.baseUrl
      ? [{ name: new URL(overrides.baseUrl).hostname, baseUrl: overrides.baseUrl.replace(/\/$/, ""), prefer: [/./] }]
      : guess;
    for (const service of services) {
      if (overrides.model) {
        result = { llm: openAiCompatible({ baseUrl: service.baseUrl, apiKey: key, model: overrides.model }), label: `${service.name}, ${overrides.model}` };
        break;
      }
      const models = await listModels(service, key);
      if (!models) continue;
      const model = pickModel(service, models);
      if (!model) {
        throw new Error(
          service.freeOnly
            ? `${service.name}: ключ рабочий, но бесплатных моделей сейчас нет`
            : `${service.name}: ключ рабочий, но подходящей модели не нашлось`,
        );
      }
      result = { llm: openAiCompatible({ baseUrl: service.baseUrl, apiKey: key, model }), label: `${service.name}, ${model}` };
      break;
    }
  }

  if (!result) {
    throw new Error("Ключ не подошёл. Проверьте, что скопировали его целиком. Подходят ключи OpenRouter, Groq, Google Gemini, OpenAI, DeepSeek, Mistral и GigaChat.");
  }
  cache.set(cacheKey, result);
  return result;
}
