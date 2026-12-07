import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { z } from "zod";
import { findSuppliers } from "./agent/pipeline.ts";
import { autoLlm, type AutoLlm } from "./llm/auto.ts";
import { assertPublicUrl, BlockedUrlError, redactSecrets } from "./net.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import { fixedUrls, searchFromEnv, searxng, type SearchProvider } from "./search/index.ts";

/**
 * Тестовый интерфейс. Ключи приходят из браузера с каждым запросом и на диск не пишутся.
 * По умолчанию слушает только localhost: не выставляйте наружу без защиты.
 */
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "127.0.0.1";
const LOOPBACK = ["127.0.0.1", "localhost", "::1"].includes(HOST);
/** Пароль на вход (Basic). Обязателен, если сервер слушает не только localhost: через него идут ключи. */
const APP_PASSWORD = process.env.APP_PASSWORD ?? "";
/** Имена, по которым к серверу можно обращаться (защита от DNS rebinding). */
const ALLOWED_HOSTS = [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`, ...(process.env.ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean)];
const MAX_ACTIVE_SEARCHES = 2;
let activeSearches = 0;

if (!LOOPBACK && !APP_PASSWORD) {
  console.error("HOST не localhost: задайте APP_PASSWORD (и ALLOWED_HOSTS с вашим доменом), иначе любой сможет тратить ваш ключ.");
  process.exit(1);
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  // скрипты и стили только свои (встроенные в страницу); запросы только к своему серверу
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Значение cookie после входа: подпись от пароля, сам пароль в cookie не лежит. Смена пароля разлогинивает всех. */
const AUTH_COOKIE = "sa_auth";
const authToken = () => createHmac("sha256", APP_PASSWORD).update("supplier-agent-login").digest("hex");

function cookieValue(req: IncomingMessage, name: string): string {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

/** Вход: cookie со страницы входа (только пароль) или Basic для curl. */
function passwordOk(req: IncomingMessage): boolean {
  if (!APP_PASSWORD) return true;
  if (sameSecret(cookieValue(req, AUTH_COOKIE), authToken())) return true;
  const header = req.headers.authorization ?? "";
  const given = header.startsWith("Basic ") ? Buffer.from(header.slice(6), "base64").toString("utf8").split(":").slice(1).join(":") : "";
  return given !== "" && sameSecret(given, APP_PASSWORD);
}

function loginPage(next: string, wrong: boolean): string {
  const safeNext = next.replace(/[&"<>]/g, "");
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Вход</title>
<style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f6f6f4}form{background:#fff;padding:28px;border-radius:12px;box-shadow:0 2px 12px #0001;display:grid;gap:12px;width:min(320px,90vw)}input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #ccc}button{background:#1f6f43;color:#fff;border:0;cursor:pointer}.err{color:#b42318;margin:0}</style></head>
<body><form method="post" action="/login"><b>Поиск поставщиков</b>${wrong ? '<p class="err">Неверный пароль</p>' : ""}
<input type="password" name="password" placeholder="Пароль" autofocus required><input type="hidden" name="next" value="${safeNext}"><button>Войти</button></form></body></html>`;
}

/** Запрос пришёл на наш адрес, а не через чужой домен (DNS rebinding). */
export function hostAllowed(host: string | undefined): boolean {
  if (!host) return false;
  if (!LOOPBACK && !process.env.ALLOWED_HOSTS) return true; // снаружи без списка доменов: защищает пароль
  return ALLOWED_HOSTS.includes(host);
}

/** POST только со своей страницы: чужой сайт в браузере не должен запускать поиск на вашем ключе. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // не браузер (curl, CLI)
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const Body = z.object({
  product: z.string().trim().min(1).max(120),
  region: z.string().trim().min(1).max(120),
  volume: z.string().max(120).optional(),
  priority: z.enum(["price", "docs", "delivery"]).optional(),
  maxSites: z.number().int().min(1).max(20).optional(),
  // Пустые поля модели: берём настройки из .env на сервере (удобно для демо на VPS).
  llm: z.object({
    provider: z.enum(["auto", "openai", "gigachat"]).optional(),
    baseUrl: z.string().max(300).optional(),
    apiKey: z.string().max(500).optional(),
    model: z.string().max(100).optional(),
  }),
  searxngUrl: z.string().max(300).optional(),
  urls: z.array(z.string().url().max(500)).max(20).optional(),
});

const FIELD_NAMES: Record<string, string> = {
  product: "«Что ищем»",
  region: "«Город или регион»",
  maxSites: "«Сколько сайтов проверять» (от 1 до 20)",
  urls: "«Сайты вручную» (нужны полные адреса с https://)",
};

const envKey = () => process.env.LLM_API_KEY || process.env.GIGACHAT_AUTH_KEY || "";

/** Есть ли на сервере настройки по умолчанию. Сами значения наружу не отдаём. */
const serverDefaults = () => ({
  llm: Boolean(envKey()),
  search: Boolean(process.env.SEARXNG_URL),
});

/** Нужен только ключ: сервис и модель определяются сами. Адрес и модель можно задать вручную. */
async function makeLlm(input: z.infer<typeof Body>["llm"]): Promise<AutoLlm> {
  const apiKey = input.apiKey?.trim();
  if (apiKey) {
    // адрес API от клиента: только публичный, чтобы через сервер нельзя было ходить во внутреннюю сеть
    if (input.baseUrl) await assertPublicUrl(input.baseUrl);
    return autoLlm(apiKey, { baseUrl: input.baseUrl || undefined, model: input.model || undefined, provider: input.provider });
  }
  if (!serverDefaults().llm) throw new Error("Вставьте ключ в «Подключение»");
  return autoLlm(envKey(), {
    baseUrl: process.env.LLM_BASE_URL || undefined,
    model: process.env.LLM_MODEL || undefined,
    provider: process.env.LLM_PROVIDER,
  });
}

async function makeSearch(body: z.infer<typeof Body>): Promise<SearchProvider> {
  if (body.urls && body.urls.length > 0) return fixedUrls(body.urls);
  // свой SearXNG из браузера: только публичный адрес; локальный задаётся в .env на сервере
  if (body.searxngUrl && body.searxngUrl !== process.env.SEARXNG_URL) {
    await assertPublicUrl(body.searxngUrl);
    return searxng(body.searxngUrl);
  }
  if (serverDefaults().search) return searchFromEnv();
  throw new Error("Укажите адрес SearXNG в настройках или список сайтов вручную");
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 100_000) throw new Error("Слишком большой запрос");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const server = createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (!hostAllowed(req.headers.host)) {
    res.writeHead(421).end("Misdirected request");
    return;
  }
  if (APP_PASSWORD && req.method === "POST" && (req.url ?? "").split("?")[0] === "/login") {
    // Без проверки Origin: при Referrer-Policy no-referrer браузер шлёт форму с Origin: null
    const form = new URLSearchParams(await readBody(req).catch(() => ""));
    const rawNext = form.get("next") ?? "/";
    const next = rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "/";
    if (sameSecret(form.get("password") ?? "", APP_PASSWORD)) {
      const secure = LOOPBACK ? "" : "; Secure";
      res.writeHead(303, { Location: next, "Set-Cookie": `${AUTH_COOKIE}=${authToken()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}` }).end();
    } else {
      res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" }).end(loginPage(next, true));
    }
    return;
  }
  if (!passwordOk(req)) {
    const url = req.url ?? "/";
    if (req.method === "GET" && !url.startsWith("/api/")) {
      res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" }).end(loginPage(url, false));
    } else {
      res.writeHead(401).end("Нужен пароль");
    }
    return;
  }
  const path = (req.url ?? "/").split("?")[0] ?? "/";
  if (req.method === "GET" && (path === "/" || path === "/index.html")) {
    const html = await readFile(new URL("../public/index.html", import.meta.url));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    return;
  }

  // Сохранённые примеры для демо без ключа: только файлы вида /demo/имя.json
  const demo = req.method === "GET" && /^\/demo\/([a-z0-9-]+)\.json$/.exec(path);
  if (demo) {
    try {
      const json = await readFile(new URL(`../public/demo/${demo[1]}.json`, import.meta.url));
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(json);
    } catch {
      res.writeHead(404).end("Not found");
    }
    return;
  }

  if (req.method === "GET" && path === "/api/config") {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(serverDefaults()));
    return;
  }

  if (req.method === "POST" && path === "/api/search") {
    // Только JSON со своей страницы: так браузер не даст чужому сайту отправить запрос без preflight
    if (!(req.headers["content-type"] ?? "").startsWith("application/json") || !sameOrigin(req)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    if (activeSearches >= MAX_ACTIVE_SEARCHES) {
      res.writeHead(429, { "Content-Type": "application/x-ndjson; charset=utf-8" }).end(`${JSON.stringify({ step: "error", message: "Сервер занят другим поиском, попробуйте через минуту" })}\n`);
      return;
    }
    activeSearches++;
    res.on("close", () => activeSearches--);
    // Ответ идёт построчно (NDJSON): события прогресса, в конце done или error.
    res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
    const send = (event: unknown) => res.write(`${JSON.stringify(event)}\n`);
    try {
      const body = Body.parse(JSON.parse(await readBody(req)));
      const search = await makeSearch(body);
      const llm = await makeLlm(body.llm);
      send({ step: "llm", label: llm.label });
      const outcome = await findSuppliers(
        {
          product: body.product,
          region: body.region,
          volume: body.volume || undefined,
          priority: body.priority,
          maxSites: body.maxSites,
        },
        { llm: llm.llm, search, onProgress: send },
      );
      send({ step: "done", outcome });
    } catch (err) {
      const message =
        err instanceof BlockedUrlError
          ? `Этот адрес нельзя использовать: ${err.message}`
          : err instanceof z.ZodError
          ? `Проверьте поле ${[...new Set(err.issues.map((i) => FIELD_NAMES[String(i.path[0])] ?? String(i.path[0])))].join(", ")}`
          : err instanceof Error
            ? err.message
            : String(err);
      send({ step: "error", message: redactSecrets(message) });
    }
    res.end();
    return;
  }

  res.writeHead(404).end("Not found");
});

server.listen(PORT, HOST, () => {
  console.log(`Интерфейс: http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
});
