import { z } from "zod";
import type { Advice } from "./agent/view.ts";
import type { ExtraKey, PricePerKg } from "./agent/extras.ts";

/** Что ищет пользователь. */
export interface SearchRequest {
  product: string;
  region: string;
  volume?: string;
  /** Что важнее при выборе. */
  priority?: "price" | "docs" | "delivery";
  maxSites?: number;
}

export interface SearchResult {
  url: string;
  title: string;
  snippet: string;
}

export interface Page {
  url: string;
  text: string;
  links: { href: string; text: string }[];
}

/** Одно поле карточки: значение и откуда оно взято. */
export interface Evidence {
  value: string;
  /** Дословная цитата со страницы. */
  quote: string | null;
  sourceUrl: string | null;
  /** true, если цитата действительно найдена в тексте страницы. */
  verified: boolean;
}

export const FIELD_KEYS = [
  "products",
  "minOrder",
  "price",
  "certificates",
  "delivery",
  "region",
] as const;
export type FieldKey = (typeof FIELD_KEYS)[number];

export const FIELD_LABELS: Record<FieldKey, string> = {
  products: "Ассортимент",
  minOrder: "Мин. заказ",
  price: "Цена",
  certificates: "Документы",
  delivery: "Доставка",
  region: "Регион работы",
};

export interface SupplierCard {
  name: string;
  site: string;
  summary: string;
  fields: Partial<Record<FieldKey, Evidence>>;
  contacts: { phones: string[]; emails: string[]; address: string | null };
  /** Страницы, которые агент прочитал. */
  sources: string[];
  score: number;
  /** Возит ли в регион закупщика, по словам сайта: да, нет или не сказано. */
  regionMatch: "local" | "yes" | "no" | "unknown";
  /** Документы, ЭДО, оплата, приём заказов: только с цитатой. */
  extra: Partial<Record<ExtraKey, Evidence>>;
  /** Чек-лист документов, нужных для этой категории товара, и найдено ли каждое на сайте. */
  docs: { key: ExtraKey; label: string; required: boolean; why: string; found: boolean }[];
  /** ИНН и ОГРН с сайта (регулярками), для проверки в ФНС. */
  requisites: { inn: string | null; ogrn: string | null; sourceUrl: string | null };
  /** Цена, пересчитанная в ₽/кг, если на сайте есть и цена, и вес. */
  pricePerKg: PricePerKg | null;
  /** Найден через справочник (его домен), а не напрямую в поиске. */
  via?: string;
  /** Работа с оптом: подтверждена цитатой со страницы или не указана. */
  wholesale: { status: "yes" | "no" | "unknown"; quote: string | null; sourceUrl: string | null };
  /** Почему стоит (или не стоит) писать первым. */
  reason?: string;
}

export interface SearchOutcome {
  request: SearchRequest;
  queries: string[];
  suppliers: SupplierCard[];
  /** Сайты, которые отсеяны, и почему. */
  skipped: { site: string; why: string }[];
  /** Подсказки модели поверх таблицы: вывод, с кого начать, метки, вопросы. */
  advice?: Advice;
}

// --- Схемы ответов LLM ---

const rawField = z
  .object({
    // модель иногда присылает поле без value: такое поле просто пустое, а не повод выбросить всю карточку
    value: z.string().nullable().optional(),
    quote: z.string().nullable().optional(),
    page: z.number().int().nullable().optional(),
  })
  .nullable()
  .optional();

export const ExtractionSchema = z.object({
  /** Нужный товар прямо назван на страницах. */
  hasProduct: z.boolean().optional(),
  /** Товар пищевой или упаковка/расходники для еды (не строительный, не кормовой и т. п.). */
  forFood: z.boolean().optional(),
  /** Компания сама находится в регионе закупщика (адрес, склад, производство). */
  basedInRegion: z.boolean().optional(),
  /** Работает ли с оптовыми покупателями: yes — прямо написано, no — только розница, unknown — не сказано. */
  wholesale: z.string().nullable().optional(), // "yes" | "no" | "unknown"; строкой, чтобы не падать на неожиданном ответе
  /** Короткая цитата, по которой понятно, что это опт (оптовый прайс, юрлица, HoReCa, договор). */
  wholesaleQuote: z.string().nullable().optional(),
  /** Страница — список предложений разных компаний. */
  manyCompanies: z.boolean().optional(),
  servesRegion: z.enum(["yes", "no", "unknown"]).optional(),
  kind: z.enum(["supplier", "aggregator", "irrelevant"]),
  name: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  address: z.string().nullable().optional(),
  products: rawField,
  minOrder: rawField,
  price: rawField,
  certificates: rawField,
  delivery: rawField,
  region: rawField,
  mercury: rawField,
  declaration: rawField,
  honestSign: rawField,
  haccp: rawField,
  edo: rawField,
  payment: rawField,
  orderSchedule: rawField,
});
export type Extraction = z.infer<typeof ExtractionSchema>;

export const QueriesSchema = z.object({
  /** Общая категория без сортов и брендов: «пельмени», а не «пельмени фермерские свинина». */
  category: z.string().optional(),
  /** Крупные города региона. */
  cities: z.array(z.string()).optional(),
  /** Латинские кусочки доменов, типичные для региона: ekb, ural, 66, 96. */
  domainHints: z.array(z.string()).optional(),
  queries: z.array(z.string()).min(1),
});

export const ReasonsSchema = z.object({
  reasons: z.array(z.object({ site: z.string(), reason: z.string() })),
});

export type ProgressEvent =
  | { step: "plan"; queries: string[] }
  | { step: "search"; found: number }
  | { step: "read"; site: string }
  | { step: "card"; site: string; ok: boolean; why?: string }
  | { step: "rank" }
  | { step: "compose" }
  | { step: "catalog"; site: string; found: number }
  | { step: "llm"; label: string }
  | { step: "warn"; message: string };
