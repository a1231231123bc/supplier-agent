import type { Page } from "../types.ts";

/**
 * Доп. условия, которые закупщик сети выясняет до договора
 * (по исследованию рынка: документы, ЭДО, оплата, график приёма заказов).
 * Каждое поле, как и основные, хранится только с цитатой со страницы.
 */
export const EXTRA_KEYS = ["mercury", "declaration", "honestSign", "haccp", "edo", "payment", "orderSchedule"] as const;
export type ExtraKey = (typeof EXTRA_KEYS)[number];

export const EXTRA_LABELS: Record<ExtraKey, string> = {
  mercury: "ВСД в «Меркурии»",
  declaration: "Декларация ТР ТС / ЕАЭС",
  honestSign: "«Честный знак»",
  haccp: "ХАССП",
  edo: "ЭДО",
  payment: "Оплата",
  orderSchedule: "Приём заказов",
};

export interface DocRequirement {
  key: ExtraKey;
  label: string;
  required: boolean;
  why: string;
}

const ANIMAL = /сыр|молок|молоч|творог|кефир|сметан|йогурт|сливк|масло слив|мяс|говяд|свин|баран|птиц|кур[иа]|индейк|фарш|колбас|сосиск|ветчин|пельмен|вареник|манты|хинкал|рыб|лосос|форел|сельд|кревет|морепрод|кальмар|икр|яйц|яич|мёд|мед\b/i;
const DAIRY = /сыр|молок|молоч|творог|кефир|сметан|йогурт|сливк|масло слив/i;
const PACKAGING = /короб|упаков|пакет|контейнер|стакан|ланч|плёнк|пленк|крафт|посуд|салфет|трубочк|крышк/i;

/** Какие документы нужны закупщику для этой категории товара. */
export function docRequirements(product: string): DocRequirement[] {
  const p = product.toLowerCase();
  if (PACKAGING.test(p)) {
    return [
      { key: "declaration", label: EXTRA_LABELS.declaration, required: true, why: "Упаковка для пищевой продукции: декларация по ТР ТС 005/2011" },
      { key: "edo", label: EXTRA_LABELS.edo, required: false, why: "Сети принимают УПД через ЭДО" },
    ];
  }
  const list: DocRequirement[] = [];
  if (ANIMAL.test(p)) {
    list.push({ key: "mercury", label: EXTRA_LABELS.mercury, required: true, why: "Продукция животного происхождения: без ВСД товар не принять" });
  }
  list.push({ key: "declaration", label: EXTRA_LABELS.declaration, required: true, why: "Подтверждает безопасность продукции по ТР ТС" });
  if (DAIRY.test(p)) {
    list.push({ key: "honestSign", label: EXTRA_LABELS.honestSign, required: true, why: "Молочная продукция подлежит маркировке" });
  }
  list.push({ key: "haccp", label: EXTRA_LABELS.haccp, required: false, why: "Желательно: производство по принципам ХАССП" });
  list.push({ key: "edo", label: EXTRA_LABELS.edo, required: false, why: "Сети (в том числе Сушкоф и Жизньмарт) работают через ЭДО" });
  return list;
}

/** Какой документ упомянут в тексте общего поля «Документы». */
export const DOC_PATTERNS: Partial<Record<ExtraKey, RegExp>> = {
  mercury: /меркури|вет\.?\s*свидет|всд/i,
  declaration: /деклараци|сертификат(ы)? соответств|тр тс|еаэс/i,
  honestSign: /честн\w* знак|маркировк/i,
  haccp: /хассп|haccp/i,
  edo: /\bэдо\b|электронн\w* документооборот|диадок|сбис|saby/i,
};

/** ИНН и ОГРН достаём регулярками со страниц, а не моделью: так их нельзя выдумать. */
export function findRequisites(pages: Page[]): { inn: string | null; ogrn: string | null; sourceUrl: string | null } {
  for (const page of pages) {
    const inn = /ИНН(?:\s*\/\s*КПП)?\s*[:№]?\s*(\d{10}|\d{12})(?!\d)/i.exec(page.text)?.[1] ?? null;
    const ogrn = /ОГРН(?:ИП)?\s*[:№]?\s*(\d{13}|\d{15})(?!\d)/i.exec(page.text)?.[1] ?? null;
    if (inn || ogrn) return { inn, ogrn, sourceUrl: page.url };
  }
  return { inn: null, ogrn: null, sourceUrl: null };
}

export interface PricePerKg {
  value: number;
  /** Как посчитано, чтобы закупщик мог проверить: «245 ₽ за 450 г». */
  from: string;
}

const num = (s: string) => Number(s.replace(/\s/g, "").replace(",", "."));

/**
 * Пересчёт цены в ₽/кг, только если в тексте цены явно есть и рубли, и вес упаковки.
 * «790 ₽ за 400 г» → 1975; «245 ₽/кг» → 245. Штуки, литры и диапазоны не трогаем.
 */
export function pricePerKg(value: string): PricePerKg | null {
  const v = value.toLowerCase().replace(/ /g, " ");
  // «от 2 000 до 3 150 ₽ за кг» → берём нижнюю границу, а не последнее число
  const range = /от\s*(\d[\d\s]*(?:[.,]\d+)?)\s*(?:₽|руб\.?|р\.)?\s*до\s*\d[\d\s]*(?:[.,]\d+)?\s*(?:₽|руб\.?|р\.)\s*(?:\/|за|в)\s*(?:1\s*)?(?:кг|килограмм)/.exec(v);
  if (range?.[1]) {
    const price = num(range[1]);
    return price > 0 ? { value: Math.round(price), from: `от ${range[1].trim()} ₽ за кг` } : null;
  }
  const perKg = /(\d[\d\s]*(?:[.,]\d+)?)\s*(?:₽|руб\.?|р\.)\s*(?:\/|за|в)\s*(?:1\s*)?(?:кг|килограмм)/.exec(v);
  if (perKg?.[1]) {
    const price = num(perKg[1]);
    return price > 0 ? { value: Math.round(price), from: `${perKg[1].trim()} ₽ за кг` } : null;
  }
  const perPack = /(\d[\d\s]*(?:[.,]\d+)?)\s*(?:₽|руб\.?|р\.)\s*(?:\/|за)\s*(?:упаковк[уа]\s*)?(\d+(?:[.,]\d+)?)\s*(кг|грамм|гр|г)(?![а-яa-z])/.exec(v); // \b не работает с кириллицей
  if (perPack?.[1] && perPack[2] && perPack[3]) {
    const price = num(perPack[1]);
    const weight = num(perPack[2]) / (perPack[3] === "кг" ? 1 : 1000);
    if (price > 0 && weight > 0 && weight <= 50) {
      return { value: Math.round(price / weight), from: `${perPack[1].trim()} ₽ за ${perPack[2]} ${perPack[3]}` };
    }
  }
  return null;
}
