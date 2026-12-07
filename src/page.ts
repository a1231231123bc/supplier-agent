import * as cheerio from "cheerio";
import { safeGet } from "./net.ts";
import { domainToUnicode } from "node:url";
import type { Page } from "./types.ts";

export type Fetcher = (url: string) => Promise<string | null>;

/** Скачивает HTML. null, если страница недоступна или это не HTML. */
/** Только публичные http(s)-адреса, каждый редирект проверяется, не больше 3 МБ (см. net.ts). */
export const httpFetcher: Fetcher = async (url) => {
  const res = await safeGet(url, {
    "User-Agent": "Mozilla/5.0 (compatible; SupplierAgent/0.1)",
    "Accept-Language": "ru-RU,ru;q=0.9",
  });
  if (!res || !res.contentType.includes("html")) return null;
  return decodeHtml(res.body, res.contentType);
};

/** Кодировка из заголовка или <meta charset>: часть русских сайтов до сих пор в windows-1251. */
export function decodeHtml(bytes: Uint8Array, contentType = ""): string {
  const head = new TextDecoder("latin1").decode(bytes.slice(0, 2048));
  const charset = (
    /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ??
    "utf-8"
  ).toLowerCase();
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

const MAX_TEXT = 6000;

export function parsePage(url: string, html: string): Page {
  const $ = cheerio.load(html);
  $("script, style, noscript, svg, iframe, template").remove();
  // Без этого текст соседних блоков слипается: «642-22-05n.ivanov@…».
  $("br").replaceWith(" ");
  $("p, div, li, td, th, tr, h1, h2, h3, h4, h5, h6, a, span, section, header, footer, address").append(" ");
  const links: Page["links"] = [];
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    try {
      const abs = new URL(href, url);
      if (abs.protocol === "http:" || abs.protocol === "https:") {
        abs.hash = "";
        links.push({ href: abs.toString(), text: $(el).text().trim().slice(0, 80) });
      }
    } catch {
      // битая ссылка
    }
  });
  // Меню и выпадающие списки съедают лимит текста, а данных о поставщике в них нет.
  // Шапку и подвал не трогаем: там обычно телефоны и адрес.
  $("nav, [class*='menu'], [class*='dropdown'], [class*='catalog-nav'], select").remove();
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  const main = clean($("main, article, [role='main']").first().text());
  const body = clean($("body").text());
  const text = (main && main.length > 200 ? `${main} ${body}` : body).slice(0, MAX_TEXT);
  return { url, text, links };
}

/** Разделы сайта, где обычно лежат условия работы. */
const SECTION_HINTS = [
  /опт|сотруднич|партн[её]р|horeca|для бизнеса|юр\.? ?лиц/i,
  /доставк/i,
  /прайс|цен[аы]/i,
  /контакт/i,
  /сертификат|документ|декларац|качеств/i,
  /условия/i,
  /реквизит/i,
  /о компании|о нас/i,
];

export function hostOf(url: string): string {
  try {
    // xn--80abec7cbckiq6g.xn--p1ai → сыробогатов.рф
    return domainToUnicode(new URL(url).hostname).replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Выбирает до `limit` внутренних ссылок на разделы с условиями, по одной на тип раздела. */
/** Тот же сайт или его поддомен-брат: sobolevcheese.ru → sobolevcheese-opt.ru, ekat.grossfood.ru → grossfood.ru. */
export function sameCompany(host: string, other: string): boolean {
  if (other === host || other.endsWith(`.${host}`) || host.endsWith(`.${other}`)) return true;
  const label = (h: string) => h.split(".").slice(-2, -1)[0] ?? h;
  const a = label(host);
  return a.length >= 5 && label(other).startsWith(a);
}

export function pickSectionLinks(page: Page, limit = 4): string[] {
  const host = hostOf(page.url);
  const picked: string[] = [];
  for (const hint of SECTION_HINTS) {
    if (picked.length >= limit) break;
    const link = page.links.find(
      (l) =>
        sameCompany(host, hostOf(l.href)) &&
        l.href !== page.url &&
        !picked.includes(l.href) &&
        (hint.test(l.text) || hint.test(decodeSafe(l.href))),
    );
    if (link) picked.push(link.href);
  }
  return picked;
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const PHONE_RE = /(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/g;

/** Контакты достаём регулярками, а не моделью: так их нельзя выдумать. */
export function findContacts(pages: Page[]): { phones: string[]; emails: string[] } {
  const phones = new Set<string>();
  const emails = new Set<string>();
  for (const page of pages) {
    for (const m of page.text.match(PHONE_RE) ?? []) {
      const digits = m.replace(/\D/g, "").replace(/^8/, "7");
      phones.add(`+${digits}`);
    }
    for (const m of page.text.match(EMAIL_RE) ?? []) emails.add(m.toLowerCase());
  }
  return { phones: [...phones].slice(0, 4), emails: [...emails].slice(0, 4) };
}
