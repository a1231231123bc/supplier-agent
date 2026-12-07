import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Защита от SSRF: сервер скачивает адреса из поиска, справочников и от пользователя,
 * поэтому ходить можно только в публичный интернет по http(s).
 * Для локальной отладки с заглушками: ALLOW_PRIVATE_URLS=1.
 */
const allowPrivate = () => process.env.ALLOW_PRIVATE_URLS === "1";

export class BlockedUrlError extends Error {}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // в том числе метаданные облаков 169.254.169.254
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    return V4_BLOCKED.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (n & mask) === (ipv4ToInt(base) & mask);
    });
  }
  if (kind === 6) {
    const v6 = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
    if (mapped?.[1]) return isPrivateAddress(mapped[1]);
    return (
      v6 === "::" ||
      v6 === "::1" ||
      /^f[cd]/.test(v6) || // fc00::/7
      /^fe[89ab]/.test(v6) || // fe80::/10
      /^ff/.test(v6) // multicast
    );
  }
  return true; // не адрес вообще: считаем небезопасным
}

/** Бросает BlockedUrlError, если адрес не публичный http(s). */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedUrlError(`Неверный адрес: ${raw.slice(0, 100)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedUrlError("Разрешены только адреса http и https");
  if (url.username || url.password) throw new BlockedUrlError("Адреса с логином и паролем не поддерживаются");
  if (allowPrivate()) return url;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new BlockedUrlError("Локальные адреса запрещены");
  }
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true }).catch(() => [])).map((a) => a.address);
  if (addresses.length === 0) throw new BlockedUrlError(`Не удалось найти сайт ${host}`);
  if (addresses.some(isPrivateAddress)) throw new BlockedUrlError("Адреса внутренней сети запрещены");
  return url;
}

const MAX_BYTES = 3_000_000;
const MAX_REDIRECTS = 5;

/**
 * GET с проверкой каждого редиректа и ограничением размера ответа.
 * Возвращает null для любой ошибки: недоступный сайт для агента — обычное дело.
 */
export async function safeGet(
  raw: string,
  headers: Record<string, string>,
  timeoutMs = 15_000,
): Promise<{ contentType: string; body: Uint8Array } | null> {
  const signal = AbortSignal.timeout(timeoutMs);
  let current = raw;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const url = await assertPublicUrl(current);
      const res = await fetch(url, { headers, redirect: "manual", signal });
      if (res.status >= 300 && res.status < 400) {
        const next = res.headers.get("location");
        await res.body?.cancel();
        if (!next) return null;
        current = new URL(next, url).toString();
        continue;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        return null;
      }
      const declared = Number(res.headers.get("content-length") ?? 0);
      if (declared > MAX_BYTES) {
        await res.body.cancel();
        return null;
      }
      // читаем потоком и обрываем на лимите: длину можно не прислать или соврать
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > MAX_BYTES) break;
        chunks.push(chunk);
      }
      const body = new Uint8Array(Math.min(size, MAX_BYTES));
      let offset = 0;
      for (const c of chunks) {
        body.set(c.subarray(0, body.length - offset), offset);
        offset += c.length;
        if (offset >= body.length) break;
      }
      return { contentType: res.headers.get("content-type") ?? "", body };
    }
    return null; // слишком много редиректов
  } catch {
    return null;
  }
}

/** Ошибки провайдеров уходят в браузер: на всякий случай вырезаем всё, похожее на ключ. */
export function redactSecrets(text: string): string {
  return text.replace(/(sk-[A-Za-z0-9_-]{6,}|gsk_[A-Za-z0-9]{6,}|AIza[0-9A-Za-z_-]{10,}|Bearer\s+\S+|Basic\s+[A-Za-z0-9+/=]{10,})/g, "[скрыто]");
}
