import type { SearchResult } from "../types.ts";

export interface SearchProvider {
  search(query: string): Promise<SearchResult[]>;
}

/** SearXNG: бесплатный метапоиск, который ставится на свой VPS. Нужен включённый формат json. */
export function searxng(baseUrl: string): SearchProvider {
  return {
    async search(query) {
      const url = new URL("/search", baseUrl);
      url.searchParams.set("q", query);
      url.searchParams.set("format", "json");
      url.searchParams.set("language", "ru-RU");
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`SearXNG ${res.status}`);
      const data = (await res.json()) as {
        results?: { url?: string; title?: string; content?: string }[];
      };
      return (data.results ?? [])
        .filter((r): r is { url: string; title?: string; content?: string } => Boolean(r.url))
        .map((r) => ({ url: r.url, title: r.title ?? "", snippet: r.content ?? "" }));
    },
  };
}

/** Готовый список сайтов вместо поиска: чтобы проверить чтение и карточки без поисковика. */
export function fixedUrls(urls: string[]): SearchProvider {
  let served = false;
  return {
    async search() {
      if (served) return [];
      served = true;
      return urls.map((url) => ({ url, title: "", snippet: "" }));
    },
  };
}

export function searchFromEnv(env: NodeJS.ProcessEnv = process.env): SearchProvider {
  const provider = env.SEARCH_PROVIDER ?? "searxng";
  if (provider === "searxng") {
    if (!env.SEARXNG_URL) throw new Error("Не задана переменная SEARXNG_URL (см. .env.example)");
    return searxng(env.SEARXNG_URL);
  }
  throw new Error(`Неизвестный SEARCH_PROVIDER: ${provider}`);
}
