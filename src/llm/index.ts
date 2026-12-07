import { randomUUID } from "node:crypto";
import type { z } from "zod";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLM {
  chat(messages: ChatMessage[]): Promise<string>;
}

/** Любой OpenAI-совместимый API: /chat/completions. */
export function openAiCompatible(opts: {
  baseUrl: string;
  model: string;
  /** Ключ или функция, которая выдаёт свежий токен. */
  apiKey: string | (() => Promise<string>);
}): LLM {
  return {
    async chat(messages) {
      const token = typeof opts.apiKey === "string" ? opts.apiKey : await opts.apiKey();
      const res = await fetch(`${opts.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: opts.model, messages, temperature: 0.1 }),
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const text = data.choices?.[0]?.message?.content;
      if (!text) throw new Error("LLM вернул пустой ответ");
      return text;
    },
  };
}

/**
 * GigaChat: ключ авторизации меняется на токен на ~30 минут.
 * Не проверено на живом API. Нужны сертификаты Минцифры (NODE_EXTRA_CA_CERTS).
 */
export function gigachat(opts: {
  authKey: string;
  scope: string;
  authUrl: string;
  baseUrl: string;
  model: string;
}): LLM {
  let cached: { token: string; expiresAt: number } | null = null;
  const getToken = async () => {
    if (cached && cached.expiresAt - Date.now() > 60_000) return cached.token;
    const res = await fetch(opts.authUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${opts.authKey}`,
        RqUID: randomUUID(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({ scope: opts.scope }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`GigaChat auth ${res.status}`);
    const data = (await res.json()) as { access_token: string; expires_at: number };
    cached = { token: data.access_token, expiresAt: data.expires_at };
    return cached.token;
  };
  return openAiCompatible({ baseUrl: opts.baseUrl, model: opts.model, apiKey: getToken });
}

/** Достаёт первый JSON-объект из ответа модели: модели любят обёртки и пояснения. */
export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  if (start === -1) throw new Error("в ответе нет JSON");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
  }
  throw new Error("JSON в ответе оборван");
}

/** Запрос с проверкой по схеме и одной попыткой исправиться. */
export async function chatJson<T>(
  llm: LLM,
  messages: ChatMessage[],
  schema: z.ZodType<T>,
  retries = 1,
): Promise<T> {
  let history = messages;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const answer = await llm.chat(history);
    try {
      return schema.parse(extractJson(answer));
    } catch (err) {
      lastError = err;
      history = [
        ...history,
        { role: "assistant", content: answer },
        {
          role: "user",
          content: `Ответ не прошёл проверку: ${String(err).slice(0, 300)}. Верни только валидный JSON по той же схеме, без пояснений.`,
        },
      ];
    }
  }
  throw new Error(`LLM не вернул валидный JSON: ${String(lastError).slice(0, 200)}`);
}

export function llmFromEnv(env: NodeJS.ProcessEnv = process.env): LLM {
  const provider = env.LLM_PROVIDER ?? "openai";
  const need = (key: string) => {
    const value = env[key];
    if (!value) throw new Error(`Не задана переменная ${key} (см. .env.example)`);
    return value;
  };
  if (provider === "gigachat") {
    return gigachat({
      authKey: need("GIGACHAT_AUTH_KEY"),
      scope: env.GIGACHAT_SCOPE ?? "GIGACHAT_API_PERS",
      authUrl: env.GIGACHAT_AUTH_URL ?? "https://ngw.devices.sberbank.ru:9443/api/v2/oauth",
      baseUrl: need("LLM_BASE_URL"),
      model: need("LLM_MODEL"),
    });
  }
  if (provider === "openai") {
    return openAiCompatible({
      baseUrl: need("LLM_BASE_URL"),
      apiKey: need("LLM_API_KEY"),
      model: need("LLM_MODEL"),
    });
  }
  throw new Error(`Неизвестный LLM_PROVIDER: ${provider}`);
}
