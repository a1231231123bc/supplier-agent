import { chatJson, type LLM } from "../llm/index.ts";
import {
  findContacts,
  hostOf,
  httpFetcher,
  sameCompany,
  parsePage,
  pickSectionLinks,
  type Fetcher,
} from "../page.ts";
import type { SearchProvider } from "../search/index.ts";
import {
  ExtractionSchema,
  FIELD_KEYS,
  QueriesSchema,
  ReasonsSchema,
  type Evidence,
  type Extraction,
  type FieldKey,
  type Page,
  type ProgressEvent,
  type SearchOutcome,
  type SearchRequest,
  type SearchResult,
  type SupplierCard,
} from "../types.ts";
import { extractPrompt, planPrompt, reasonsPrompt } from "./prompts.ts";
import { composeAdvice } from "./view.ts";
import { companiesFromCatalog, isCatalogHost, type CatalogCompany } from "./catalog.ts";
import { DOC_PATTERNS, EXTRA_KEYS, docRequirements, findRequisites, pricePerKg, type ExtraKey } from "./extras.ts";

export interface Deps {
  llm: LLM;
  search: SearchProvider;
  fetcher?: Fetcher;
  onProgress?: (event: ProgressEvent) => void;
}

/** Сайты, которые точно не поставщики. */
const BLOCKED_HOSTS = [
  "wikipedia.org",
  "youtube.com",
  "rutube.ru",
  "vk.com",
  "ok.ru",
  "t.me",
  "dzen.ru",
  "pinterest.com",
  "yandex.ru",
  "google.com",
  "2gis.ru",
  "otzovik.com",
  "irecommend.ru",
  // доски, реестры юрлиц, маркетплейсы, СМИ (справочники поставщиков не здесь: их разбираем, см. catalog.ts)
  "avito.ru",
  "hh.ru",
  "satu.kz",
  "rusprofile.ru",
  "list-org.com",
  "e1.ru",
  "ozon.ru",
  "wildberries.ru",
  "market.yandex.ru",
  "supl.biz",
  "checko.ru",
  "datanewton.ru",
  "companies.rbc.ru",
  "kontur.ru",
  "lenta.com",
  "restorandia.com",
  "spark-interfax.ru",
  "sbis.ru",
];

const CONCURRENCY = 3;

export async function findSuppliers(req: SearchRequest, deps: Deps): Promise<SearchOutcome> {
  const fetcher = deps.fetcher ?? httpFetcher;
  const emit = deps.onProgress ?? (() => {});
  const maxSites = req.maxSites ?? 10;

  // 1. План поиска: общая категория, города региона
  const plan = await planQueries(req, deps.llm);
  const queries = plan.queries;
  emit({ step: "plan", queries });

  // 2. Поиск (запросы параллельно), склейка по домену, местные вперёд
  const batches = await Promise.all(
    queries.map(async (query) => {
      try {
        return await deps.search.search(query);
      } catch (err) {
        // один упавший запрос не должен ронять весь поиск
        emit({ step: "warn", message: `Поиск «${query}» не сработал: ${err instanceof Error ? err.message : String(err)}` });
        return [];
      }
    }),
  );
  // по очереди из каждого запроса, чтобы первый запрос не занял все места
  const found: SearchResult[] = [];
  for (let i = 0; batches.some((b) => i < b.length); i++) {
    for (const b of batches) {
      const r = b[i];
      if (r) found.push(r);
    }
  }
  const ranked = dedupeByHost(found)
    .map((r, i) => ({ r, i, local: localScore(r, req.region, plan) + wholesaleHint(r) }))
    .sort((a, b) => b.local - a.local || a.i - b.i)
    .map((x) => x.r);
  // Справочники идут отдельной очередью: из них берём компании, а не карточку
  const catalogResults = ranked.filter((r) => isCatalogHost(hostOf(r.url))).slice(0, MAX_CATALOGS);
  const direct = ranked.filter((r) => !isCatalogHost(hostOf(r.url)));
  const sites = direct.slice(0, maxSites);
  emit({ step: "search", found: sites.length });
  // Запас на случай, если много сайтов окажутся каталогами и справочниками
  const reserve = direct.slice(maxSites, maxSites + Math.ceil(maxSites / 2));

  // 3–5. Чтение сайтов и карточки
  const suppliers: SupplierCard[] = [];
  const skipped: SearchOutcome["skipped"] = [];
  // справочники, которые обнаружились при чтении (их нет в списке CATALOG_HOSTS)
  const detectedCatalogs: Page[] = [];
  const readOne = async (result: SearchResult, via?: string) => {
    const site = hostOf(result.url);
    emit({ step: "read", site });
    try {
      const pages = await readSite(result.url, fetcher);
      if (pages.length === 0) throw new Error("сайт не открылся");
      const extraction = await chatJson(deps.llm, extractPrompt(req, pages), ExtractionSchema);
      // Явные признаки надёжнее общего kind: модель охотно называет поставщиком всё подряд.
      if (extraction.manyCompanies || extraction.kind === "aggregator") {
        if (!via && pages[0]) detectedCatalogs.push(pages[0]);
        throw new Error("каталог, а не поставщик");
      }
      if (extraction.hasProduct === false) throw new Error("на сайте нет этого товара");
      if (extraction.forFood === false) throw new Error("товар не пищевой");
      if (extraction.kind !== "supplier") {
        throw new Error("на сайте нет этого товара или не поставщик");
      }
      const card = buildCard(site, extraction, pages, req);
      if (via) card.via = via;
      suppliers.push(card);
      emit({ step: "card", site, ok: true });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      skipped.push({ site, why });
      emit({ step: "card", site, ok: false, why });
    }
  };
  await mapLimit(sites, CONCURRENCY, (r) => readOne(r));
  if (suppliers.length < Math.ceil(maxSites / 2) && reserve.length > 0) {
    emit({ step: "search", found: sites.length + reserve.length });
    await mapLimit(reserve, CONCURRENCY, (r) => readOne(r));
  }

  // 5б. Справочники: достаём из них компании и читаем их собственные сайты
  const catalogPages: Page[] = [...detectedCatalogs];
  await mapLimit(catalogResults, CONCURRENCY, async (r) => {
    const html = await fetcher(r.url);
    if (html) catalogPages.push(parsePage(r.url, html));
    else skipped.push({ site: hostOf(r.url), why: "справочник не открылся" });
  });
  const fromCatalogs: CatalogCompany[] = [];
  await mapLimit(catalogPages.slice(0, MAX_CATALOGS), CONCURRENCY, async (page) => {
    const site = hostOf(page.url);
    try {
      const companies = await companiesFromCatalog(req, page, deps.llm, fetcher);
      fromCatalogs.push(...companies);
      emit({ step: "catalog", site, found: companies.length });
      // справочник не поставщик, но показываем, что его разобрали
      const i = skipped.findIndex((x) => x.site === site);
      const why = `справочник: взял компаний — ${companies.length}`;
      if (i >= 0) skipped[i] = { site, why };
      else skipped.push({ site, why });
    } catch (err) {
      const why = `справочник не разобрался: ${err instanceof Error ? err.message : String(err)}`.slice(0, 120);
      const i = skipped.findIndex((x) => x.site === site);
      if (i >= 0) skipped[i] = { site, why };
      else skipped.push({ site, why });
    }
  });
  const seen = [...suppliers.map((c) => c.site), ...skipped.map((x) => x.site)];
  const candidates = rankCatalogCompanies(fromCatalogs, req.region, plan, seen).slice(0, Math.max(4, Math.ceil(maxSites * 0.6)));
  if (candidates.length > 0) {
    emit({ step: "search", found: sites.length + candidates.length });
    await mapLimit(candidates, CONCURRENCY, (c) => readOne({ url: c.url, title: c.name, snippet: c.city ?? "" }, c.via));
  }

  // 6. Рейтинг и пояснения
  emit({ step: "rank" });
  for (const card of suppliers) card.score = scoreCard(card, req);
  suppliers.sort((a, b) => b.score - a.score);
  await addReasons(req, suppliers, deps.llm);

  // 7. Вывод, с кого начать, метки и вопросы для звонка
  emit({ step: "compose" });
  const advice = await composeAdvice(req, suppliers, deps.llm);

  return { request: req, queries, suppliers, skipped, advice };
}

interface SearchPlan {
  queries: string[];
  cities: string[];
  domainHints: string[];
}

async function planQueries(req: SearchRequest, llm: LLM): Promise<SearchPlan> {
  const fallback: SearchPlan = {
    queries: [
      `${req.product} оптом ${req.region}`,
      `поставщик ${req.product} ${req.region}`,
      `производитель ${req.product} ${req.region} опт`,
    ],
    cities: [],
    domainHints: [],
  };
  try {
    const plan = await chatJson(llm, planPrompt(req), QueriesSchema);
    const category = plan.category?.trim() || req.product;
    const cities = (plan.cities ?? []).map((c) => c.trim()).filter(Boolean).slice(0, 5);
    // Свои запросы поверх модельных: общая категория + главный город и регион
    const extra = [
      ...(cities[0] ? [`${category} оптом ${cities[0]}`, `${category} производитель ${cities[0]}`] : []),
      `${category} оптом ${req.region}`,
    ];
    const queries = [...new Set([...plan.queries, ...extra].map((q) => q.trim()).filter(Boolean))].slice(0, 9);
    return {
      queries: queries.length > 0 ? queries : fallback.queries,
      cities,
      domainHints: (plan.domainHints ?? []).map((h) => h.trim().toLowerCase()).filter((h) => h.length >= 2).slice(0, 6),
    };
  } catch {
    return fallback;
  }
}

function regionStem(region: string): string {
  // «Свердловская область» → «свердловск»: ловит и «Свердловской», и «Свердловская»
  const first = region.toLowerCase().split(/\s+/)[0] ?? "";
  return first.length > 6 ? first.slice(0, -2) : first;
}

/** Насколько результат поиска похож на местную компанию: по городам, региону и домену. */
export function localScore(r: SearchResult, region: string, plan: Pick<SearchPlan, "cities" | "domainHints">): number {
  const text = `${r.title} ${r.snippet} ${decodeURIComponentSafe(r.url)}`.toLowerCase();
  const host = hostOf(r.url).toLowerCase();
  let score = 0;
  const stems = [regionStem(region), ...plan.cities.map((c) => c.toLowerCase().slice(0, Math.max(5, c.length - 2)))];
  if (stems.some((s) => s && text.includes(s))) score += 2;
  if (plan.domainHints.some((h) => (h.length <= 3 ? new RegExp(`(^|[^a-z0-9])${h}([^a-z0-9]|$)`).test(host) || host.includes(`${h}.`) || host.includes(`-${h}`) : host.includes(h)))) score += 2;
  return score;
}

const MAX_CATALOGS = 3;

/** Компании из справочников: без дублей и уже прочитанных, местные первыми. */
export function rankCatalogCompanies(
  companies: CatalogCompany[],
  region: string,
  plan: Pick<SearchPlan, "cities" | "domainHints">,
  alreadySeen: string[],
): CatalogCompany[] {
  const out: CatalogCompany[] = [];
  const hosts: string[] = [...alreadySeen];
  for (const c of companies) {
    const host = hostOf(c.url);
    if (!host || hosts.some((h) => h === host || sameCompany(h, host))) continue;
    if (BLOCKED_HOSTS.some((b) => host === b || host.endsWith(`.${b}`))) continue;
    hosts.push(host);
    out.push(c);
  }
  const score = (c: CatalogCompany) => localScore({ url: c.url, title: `${c.name} ${c.city ?? ""}`, snippet: "" }, region, plan);
  return out.map((c, i) => ({ c, i, s: score(c) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.c);
}

/** Признаки опта или розницы в заголовке и сниппете выдачи. */
export function wholesaleHint(r: SearchResult): number {
  const text = `${r.title} ${r.snippet} ${r.url}`.toLowerCase();
  let score = 0;
  if (/опт|производ|horeca|хорека|юрлиц|юр\. ?лиц|дистрибьют|поставщик|optom|opt\b/.test(text)) score += 1;
  if (/доставка (еды|на дом)|интернет-магазин|в корзину|купить с доставкой|отзывы покупателей/.test(text)) score -= 2;
  return score;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Поисковики, справочники и медиа в любой доменной зоне: yandex.uz, google.kz и т. п. */
const BLOCKED_PATTERNS = [/(^|\.)(yandex|google|bing|mail)\.[a-z]+$/, /(^|\.)(t-j|restaurantguru|tripadvisor)\.[a-z]+$/];

export function dedupeByHost(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of results) {
    const host = hostOf(r.url);
    // nash-souz.ru и nash-souz.su, sobolevcheese.ru и sobolevcheese-opt.ru: одна компания
    if (seen.has(host) || [...seen].some((h) => sameCompany(h, host))) continue;
    if (BLOCKED_HOSTS.some((b) => host === b || host.endsWith(`.${b}`))) continue;
    if (BLOCKED_PATTERNS.some((re) => re.test(host))) continue;
    seen.add(host);
    out.push(r);
  }
  return out;
}

/** Найденная страница, главная и до трёх разделов с условиями. */
async function readSite(url: string, fetcher: Fetcher): Promise<Page[]> {
  const pages: Page[] = [];
  const load = async (target: string) => {
    if (pages.some((p) => p.url === target)) return;
    const html = await fetcher(target);
    if (html) pages.push(parsePage(target, html));
  };
  await load(url);
  const home = new URL("/", url).toString();
  await load(home);
  const base = pages.find((p) => p.url === home) ?? pages[0];
  if (base) {
    for (const link of pickSectionLinks(base)) await load(link);
  }
  return pages.filter((p) => p.text.length > 50);
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").replace(/[\s ]+/g, " ").trim();
}

/** Цитата должна дословно встречаться на прочитанной странице. */
export function verifyQuote(
  quote: string | null | undefined,
  pageNo: number | null | undefined,
  pages: Page[],
): string | null {
  if (!quote) return null;
  // Модели любят склеивать куски (через «...» или просто подряд): тогда каждый кусок
  // и каждое предложение должны дословно найтись на одной и той же странице.
  const parts = quote
    .split(/\.{3}|…|(?<=[.!?])\s+/)
    .map((p) => normalize(p).replace(/^["«„\s]+|["»“.\s]+$/g, ""))
    .filter((p) => p.length >= 8);
  if (parts.length === 0) return null;
  const hinted = pageNo ? pages[pageNo - 1] : undefined;
  const ordered = hinted ? [hinted, ...pages.filter((p) => p !== hinted)] : pages;
  for (const page of ordered) {
    const text = normalize(page.text);
    if (parts.every((p) => text.includes(p))) return page.url;
  }
  return null;
}

function evidenceOf(raw: Extraction[FieldKey], pages: Page[]): Evidence | null {
  if (!raw?.value) return null;
  const sourceUrl = verifyQuote(raw.quote, raw.page, pages);
  return { value: raw.value, quote: raw.quote ?? null, sourceUrl, verified: sourceUrl !== null };
}

function buildCard(site: string, ex: Extraction, pages: Page[], req: SearchRequest): SupplierCard {
  const fields: Partial<Record<FieldKey, Evidence>> = {};
  for (const key of FIELD_KEYS) {
    const e = evidenceOf(ex[key], pages);
    if (e) fields[key] = e;
  }
  const extra: Partial<Record<ExtraKey, Evidence>> = {};
  for (const key of EXTRA_KEYS) {
    const e = evidenceOf(ex[key], pages);
    if (e) extra[key] = e;
  }
  // Модель часто пишет «Меркурий, декларации» в общее поле «Документы»: засчитываем
  // отдельный документ, если он упомянут в подтверждённой цитате этого поля
  const cert = fields.certificates;
  if (cert?.verified && cert.quote) {
    for (const [key, re] of Object.entries(DOC_PATTERNS) as [ExtraKey, RegExp][]) {
      if (!extra[key]?.verified && re.test(cert.quote)) extra[key] = { ...cert };
    }
  }
  // документ «найден», только если его подтверждает цитата со страницы
  const docs = docRequirements(req.product).map((d) => ({ ...d, found: Boolean(extra[d.key]?.verified) }));
  const price = fields.price;
  return {
    name: ex.name?.trim() || site,
    site,
    summary: ex.summary?.trim() ?? "",
    fields,
    contacts: { ...findContacts(pages), address: ex.address?.trim() || null },
    sources: pages.map((p) => p.url),
    score: 0,
    regionMatch: ex.basedInRegion ? "local" : (ex.servesRegion ?? "unknown"),
    wholesale: wholesaleOf(ex, pages),
    extra,
    docs,
    requisites: findRequisites(pages),
    pricePerKg: price?.verified ? pricePerKg(price.value) : null,
  };
}

/** Опт засчитываем, только если цитата про опт действительно есть на странице. */
function wholesaleOf(ex: Extraction, pages: Page[]): SupplierCard["wholesale"] {
  // Розницу не отсеиваем (так решил Павел), она просто ниже в списке
  if (ex.wholesale === "no") return { status: "no", quote: null, sourceUrl: null };
  if (ex.wholesale !== "yes") return { status: "unknown", quote: null, sourceUrl: null };
  // цитата должна быть именно про опт, а не просто любой текст с сайта
  if (!/опт|horeca|хорека|юр\.? ?лиц|юридическ|договор|ндс|дилер|партн[её]р|сотруднич|дистрибьют|оптов|отгруз|для бизнеса/i.test(ex.wholesaleQuote ?? "")) {
    return { status: "unknown", quote: null, sourceUrl: null };
  }
  const sourceUrl = verifyQuote(ex.wholesaleQuote, null, pages);
  return sourceUrl ? { status: "yes", quote: ex.wholesaleQuote ?? null, sourceUrl } : { status: "unknown", quote: null, sourceUrl: null };
}

const PRIORITY_FIELD = { price: "price", docs: "certificates", delivery: "delivery" } as const;

/**
 * Простой прозрачный рейтинг: подтверждённое поле весит больше неподтверждённого,
 * поле из приоритета пользователя весит вдвое, контакты обязательны для связи.
 */
export function scoreCard(card: SupplierCard, req: SearchRequest): number {
  let score = 0;
  const priorityField = req.priority ? PRIORITY_FIELD[req.priority] : null;
  for (const key of FIELD_KEYS) {
    const field = card.fields[key];
    if (!field) continue;
    const weight = key === priorityField ? 2 : 1;
    score += (field.verified ? 10 : 4) * weight;
  }
  if (card.contacts.phones.length > 0) score += 8;
  if (card.contacts.emails.length > 0) score += 6;
  // Регион из ТЗ: свой регион поднимаем, чужой заметно опускаем, но не прячем.
  // Сервис для оптовиков: подтверждённый опт выше, неясный ниже
  score += { yes: 15, unknown: -10, no: -25 }[card.wholesale.status];
  // обязательные для категории документы, подтверждённые на сайте; ЭДО и ИНН — плюс для сети
  score += 5 * card.docs.filter((d) => d.required && d.found).length;
  if (card.extra.edo?.verified) score += 3;
  if (card.requisites.inn) score += 3;
  // Регион из ТЗ: местные сильно выше, «возим по всей России» чуть выше нейтрального, чужие вниз.
  if (card.regionMatch === "local") score += 25;
  if (card.regionMatch === "yes") score += 5;
  if (card.regionMatch === "no") score -= 20;
  return score;
}

async function addReasons(req: SearchRequest, cards: SupplierCard[], llm: LLM): Promise<void> {
  const top = cards.slice(0, 5);
  if (top.length === 0) return;
  try {
    const { reasons } = await chatJson(llm, reasonsPrompt(req, top), ReasonsSchema);
    for (const card of top) {
      card.reason = reasons.find((r) => hostOf(`https://${r.site}`) === card.site)?.reason;
    }
  } catch {
    // без пояснений рейтинг всё равно полезен
  }
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
