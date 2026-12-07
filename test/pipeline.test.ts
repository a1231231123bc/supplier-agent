import assert from "node:assert/strict";
import { test } from "node:test";
import { dedupeByHost, findSuppliers, localScore, verifyQuote, wholesaleHint } from "../src/agent/pipeline.ts";
import { extractJson, type LLM } from "../src/llm/index.ts";
import { decodeHtml, findContacts, parsePage, pickSectionLinks } from "../src/page.ts";
import { fallbackAdvice, sanitizeAdvice } from "../src/agent/view.ts";
import { guessServices, pickModel } from "../src/llm/auto.ts";
import { docRequirements, findRequisites, pricePerKg } from "../src/agent/extras.ts";
import { companySiteFromProfile, isCatalogHost } from "../src/agent/catalog.ts";
import { assertPublicUrl, isPrivateAddress, redactSecrets, safeGet } from "../src/net.ts";
import { toMarkdown } from "../src/report.ts";
import type { SearchProvider } from "../src/search/index.ts";

const SITES: Record<string, string> = {
  "https://syr-ural.example/": `<html><body><h1>Сыроварня Урал</h1>
    <p>Производим сыр моцарелла и сулугуни для ресторанов.</p>
    <a href="/dostavka">Доставка и оплата</a><a href="/kontakty">Контакты</a>
    <script>var x = "мусор";</script></body></html>`,
  "https://syr-ural.example/dostavka": `<html><body><p>Минимальный заказ от 30 кг.
    Доставка по Екатеринбургу бесплатно при заказе от 50 кг.</p></body></html>`,
  "https://syr-ural.example/kontakty": `<html><body><p>Телефон: 8 (343) 123-45-67,
    почта opt@syr-ural.example. Адрес: г. Екатеринбург.</p></body></html>`,
  "https://catalog.example/": `<html><body><p>Каталог: 120 компаний, продающих сыр оптом в Свердловской области и других регионах.</p>
    <a href="/firm/tagil">Сыроварня Тагил</a> <a href="/firm/other">Другая фирма</a></body></html>`,
  "https://catalog.example/firm/tagil": `<html><body><h1>Сыроварня Тагил</h1><p>Нижний Тагил. Сыр оптом.</p>
    <a href="https://vk.com/tagil">ВКонтакте</a> <a href="https://syr-tagil.example/">Сайт компании</a></body></html>`,
  "https://syr-tagil.example/": `<html><body><h1>Сыроварня Тагил</h1><p>Сыр оптом для ресторанов, Нижний Тагил.</p></body></html>`,
};

const search: SearchProvider = {
  async search() {
    return [
      { url: "https://syr-ural.example/", title: "Сыроварня", snippet: "" },
      { url: "https://www.syr-ural.example/dostavka", title: "Дубль", snippet: "" },
      { url: "https://catalog.example/", title: "Каталог", snippet: "" },
      { url: "https://vk.com/syr", title: "Соцсеть", snippet: "" },
      { url: "https://dead.example/", title: "Не открывается", snippet: "" },
    ];
  },
};

const fetcher = async (url: string) => SITES[url.replace("www.", "")] ?? null;

/** Модель-заглушка: отвечает по содержимому промпта. Первый ответ на извлечение намеренно битый. */
function mockLlm(): LLM {
  let brokenOnce = true;
  return {
    async chat(messages) {
      const prompt = messages.map((m) => m.content).join("\n");
      if (prompt.includes('"queries"')) return 'Вот запросы: {"queries": ["сыр оптом Екатеринбург", "сыр оптом Екатеринбург"]}';
      if (prompt.includes('"reasons"')) {
        return '{"reasons": [{"site": "syr-ural.example", "reason": "Есть условия и контакты, цены нет."}]}';
      }
      if (prompt.includes("разбираешь страницу справочника")) {
        return JSON.stringify({ companies: [
          { name: "Сыроварня Тагил", website: null, profileUrl: "https://catalog.example/firm/tagil", city: "Нижний Тагил" },
          // сайта нет на странице: модель его выдумала, такой адрес брать нельзя
          { name: "Выдуманная", website: "https://fake.example/", profileUrl: null, city: null },
        ] });
      }
      if (prompt.includes("Каталог: 120 компаний")) return '{"kind": "aggregator"}';
      if (brokenOnce && !prompt.includes("не прошёл проверку")) {
        brokenOnce = false;
        return "не JSON";
      }
      return JSON.stringify({
        kind: "supplier",
        name: "Сыроварня Урал",
        summary: "Производитель сыра для ресторанов.",
        address: "г. Екатеринбург",
        products: { value: "моцарелла, сулугуни", quote: "Производим сыр моцарелла и сулугуни", page: 1 },
        minOrder: { value: "от 30 кг", quote: "Минимальный заказ от 30 кг", page: 2 },
        price: { value: "450 ₽/кг", quote: "Цена 450 рублей за килограмм", page: 1 },
        certificates: null,
        delivery: { value: "бесплатно от 50 кг по Екатеринбургу", quote: "Доставка по Екатеринбургу бесплатно", page: 1 },
        region: null,
      });
    },
  };
}

test("полный проход: карточка, проверка цитат, отсев", async () => {
  const outcome = await findSuppliers(
    { product: "сыр", region: "Свердловская область", priority: "delivery" },
    { llm: mockLlm(), search, fetcher },
  );

  // к запросам модели добавляется общий запрос по категории и региону
  assert.deepEqual(outcome.queries, ["сыр оптом Екатеринбург", "сыр оптом Свердловская область"]);
  // второй поставщик найден через справочник: карточка компании → её собственный сайт
  assert.equal(outcome.suppliers.length, 2);
  const viaCatalog = outcome.suppliers.find((c) => c.site === "syr-tagil.example");
  assert.equal(viaCatalog?.via, "catalog.example");
  assert.ok(!outcome.suppliers.some((c) => c.site === "fake.example"));
  const card = outcome.suppliers.find((c) => c.site === "syr-ural.example")!;
  assert.equal(card.site, "syr-ural.example");
  assert.equal(card.fields.minOrder?.verified, true);
  assert.equal(card.fields.minOrder?.sourceUrl, "https://syr-ural.example/dostavka");
  // цитата найдена на другой странице, чем указала модель
  assert.equal(card.fields.delivery?.sourceUrl, "https://syr-ural.example/dostavka");
  // выдуманная цена остаётся неподтверждённой
  assert.equal(card.fields.price?.verified, false);
  assert.equal(card.fields.certificates, undefined);
  assert.deepEqual(card.contacts.phones, ["+73431234567"]);
  assert.deepEqual(card.contacts.emails, ["opt@syr-ural.example"]);
  assert.equal(card.reason, "Есть условия и контакты, цены нет.");
  // products 10 + minOrder 10 + price 4 + delivery 10*2 + телефон 8 + почта 6 − 10 (опт не указан)
  assert.equal(card.score, 48);
  assert.equal(card.wholesale.status, "unknown");

  const skipped = Object.fromEntries(outcome.skipped.map((s) => [s.site, s.why]));
  assert.equal(skipped["catalog.example"], "справочник: взял компаний — 1");
  assert.equal(skipped["dead.example"], "сайт не открылся");

  const md = toMarkdown(outcome);
  assert.match(md, /Цена: 450 ₽\/кг \(цитата не подтверждена\)/);
  assert.match(md, /Документы: не найдено/);
});

test("склейка по домену и стоп-лист", async () => {
  const hosts = dedupeByHost(await search.search("x")).map((r) => r.url);
  assert.deepEqual(hosts, [
    "https://syr-ural.example/",
    "https://catalog.example/",
    "https://dead.example/",
  ]);
});

test("разбор страницы", () => {
  const page = parsePage("https://syr-ural.example/", SITES["https://syr-ural.example/"]!);
  assert.ok(!page.text.includes("мусор"));
  assert.deepEqual(pickSectionLinks(page), [
    "https://syr-ural.example/dostavka",
    "https://syr-ural.example/kontakty",
  ]);
  assert.deepEqual(findContacts([page]), { phones: [], emails: [] });
});

test("цитаты и JSON", () => {
  const pages = [{ url: "u", text: "Минимальный  заказ от 30 кг, всё своё.", links: [] }];
  assert.equal(verifyQuote("«минимальный заказ от 30 кг»", 1, pages), "u");
  assert.equal(verifyQuote("от 5 тонн в месяц", 1, pages), null);
  assert.equal(verifyQuote("30 кг", 1, pages), null);
  // склейка из разных мест одной страницы проходит, если каждое предложение дословное
  const two = [{ url: "v", text: "Развозим заказы по городу. Сроки: завтра. Доставляем по всей России.", links: [] }];
  assert.equal(verifyQuote("Развозим заказы по городу. Доставляем по всей России.", 1, two), "v");
  assert.equal(verifyQuote("Развозим заказы по городу. Доставляем по всей стране.", 1, two), null);
  assert.deepEqual(extractJson('```json\n{"a": "}{", "b": {"c": 1}}\n``` готово'), { a: "}{", b: { c: 1 } });
});

test("кодировка windows-1251", () => {
  // «сыр» в windows-1251
  const bytes = new Uint8Array([...new TextEncoder().encode("<p>"), 0xf1, 0xfb, 0xf0]);
  assert.equal(decodeHtml(bytes, "text/html; charset=windows-1251"), "<p>сыр");
  const meta = new Uint8Array([...new TextEncoder().encode('<meta charset="windows-1251"><p>'), 0xf1, 0xfb, 0xf0]);
  assert.match(decodeHtml(meta, "text/html"), /сыр$/);
  assert.equal(decodeHtml(new TextEncoder().encode("сыр"), "text/html"), "сыр");
});

test("сервис и модель по ключу", () => {
  const names = (k: string) => {
    const g = guessServices(k);
    return g === "gigachat" ? g : g.map((s) => s.name);
  };
  assert.deepEqual(names("sk-or-v1-abc"), ["OpenRouter"]);
  assert.deepEqual(names("gsk_abc"), ["Groq"]);
  assert.deepEqual(names("AIzaSyabc"), ["Google Gemini"]);
  assert.deepEqual(names("sk-proj-abc"), ["OpenAI", "DeepSeek"]);
  assert.equal(names("MDE5YjM0NjctZWQ3Ni03YjA4LWFmNTYtZjEzYWY4ZGI0YWM0OmFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6MDEyMzQ1Njc4OQ=="), "gigachat");

  const openrouter = guessServices("sk-or-x") as Exclude<ReturnType<typeof guessServices>, "gigachat">;
  const free = { prompt: "0", completion: "0" };
  // берёт только бесплатные, платную модель пропускает
  assert.equal(
    pickModel(openrouter[0]!, [
      { id: "deepseek/deepseek-chat-v3", pricing: { prompt: "0.000001", completion: "0.000002" } },
      { id: "meta-llama/llama-3.3-70b-instruct:free", pricing: free, context_length: 65000 },
      { id: "deepseek/deepseek-chat-v3:free", pricing: free, context_length: 65000 },
    ]),
    "deepseek/deepseek-chat-v3:free",
  );
  assert.equal(pickModel(openrouter[0]!, [{ id: "x/paid", pricing: { prompt: "1", completion: "1" } }]), null);
  const groq = guessServices("gsk_x") as Exclude<ReturnType<typeof guessServices>, "gigachat">;
  assert.equal(pickModel(groq[0]!, [{ id: "whisper-large-v3" }, { id: "llama-3.3-70b-versatile" }]), "llama-3.3-70b-versatile");
});

test("подсказки модели: чистка", () => {
  const card = (site: string) => ({
    name: site, site, summary: "", fields: {}, contacts: { phones: [], emails: [], address: null },
    sources: [], score: 1, regionMatch: "unknown" as const,
    wholesale: { status: "unknown" as const, quote: null, sourceUrl: null },
    extra: {}, docs: [], requisites: { inn: null, ogrn: null, sourceUrl: null }, pricePerKg: null,
  });
  const cards = [card("a.ru"), card("b.ru")];
  const advice = sanitizeAdvice(
    {
      verdict: "Начать с b.ru: есть цена и доставка",
      pick: "выдуманный.рф",
      flags: [
        { site: "a.ru", text: "мин. 600 кг", tone: "warn" },
        { site: "a.ru", text: "есть Меркурий", tone: "good" },
        { site: "a.ru", text: "третья", tone: "warn" },
        { site: "zzz.ru", text: "чужой", tone: "warn" },
        { site: "b.ru", text: "нет цены", tone: "warn" },
      ],
      questions: [{ site: "zzz.ru", items: ["?"] }, { site: "b.ru", items: ["Какая цена?"] }],
    },
    cards,
  );
  assert.equal(advice.pick, "a.ru"); // неизвестный pick → первый по баллу
  assert.equal(advice.verdict, "Есть цена и доставка");
  assert.deepEqual(advice.flags.map((f) => f.text), ["мин. 600 кг", "есть Меркурий"]);
  assert.deepEqual(advice.questions, [{ site: "b.ru", items: ["Какая цена?"] }]);
  assert.equal(fallbackAdvice(cards).pick, "a.ru");
});

test("местные результаты поиска идут первыми", () => {
  const plan = { cities: ["Екатеринбург", "Нижний Тагил"], domainHints: ["ekb", "ural", "66"] };
  const r = (url: string, title = "") => ({ url, title, snippet: "" });
  assert.equal(localScore(r("https://moscow-pelmeni.ru/", "Пельмени оптом Москва"), "Свердловская область", plan), 0);
  assert.equal(localScore(r("https://pelmeni.ru/", "Пельмени оптом в Екатеринбурге"), "Свердловская область", plan), 2);
  assert.equal(localScore(r("https://pelmeni-ekb.ru/", "Пельмени в Екатеринбурге"), "Свердловская область", plan), 4);
  assert.equal(localScore(r("https://syr66.ru/"), "Свердловская область", plan), 2);
  assert.equal(localScore(r("https://x.ru/", "Доставка по Свердловской области"), "Свердловская область", plan), 2);
});

test("признаки опта в выдаче", () => {
  const r = (title: string, snippet = "") => ({ url: "https://x.ru/", title, snippet });
  assert.ok(wholesaleHint(r("Пельмени оптом от производителя")) > 0);
  assert.ok(wholesaleHint(r("Пельмени", "Доставка еды на дом за 30 минут")) < 0);
});

test("документы под категорию", () => {
  const keys = (p: string) => docRequirements(p).filter((d) => d.required).map((d) => d.key);
  assert.deepEqual(keys("сыр"), ["mercury", "declaration", "honestSign"]);
  assert.deepEqual(keys("Пельмени фермерские"), ["mercury", "declaration"]);
  assert.deepEqual(keys("мука"), ["declaration"]);
  assert.deepEqual(keys("коробки для пиццы"), ["declaration"]);
});

test("ИНН и ОГРН со страницы", () => {
  const page = { url: "u", text: "ООО «Сыр» ИНН 6671234567 КПП 667101001 ОГРН 1146671012345 телефон 1234567890123456", links: [] };
  assert.deepEqual(findRequisites([page]), { inn: "6671234567", ogrn: "1146671012345", sourceUrl: "u" });
  assert.deepEqual(findRequisites([{ url: "v", text: "звоните 89120000000", links: [] }]), { inn: null, ogrn: null, sourceUrl: null });
});

test("цена в рублях за кг", () => {
  assert.deepEqual(pricePerKg("розница: 790 ₽ за 400 г пельменей"), { value: 1975, from: "790 ₽ за 400 г" });
  assert.equal(pricePerKg("от 2 000 ₽ за кг (опт)")?.value, 2000);
  assert.equal(pricePerKg("245 ₽/кг")?.value, 245);
  assert.deepEqual(pricePerKg("от 2000 до 3150 ₽ за кг в зависимости от сорта"), { value: 2000, from: "от 2000 ₽ за кг" });
  assert.equal(pricePerKg("от 20,17 ₽ за штуку"), null);
  assert.equal(pricePerKg("Цена по запросу"), null);
});

test("сайт компании со страницы справочника", () => {
  const page = (links: { href: string; text: string }[], text = "") => ({ url: "https://regtorg.ru/firm/1", text, links });
  assert.equal(companySiteFromProfile(page([{ href: "https://vk.com/x", text: "ВК" }, { href: "https://syr.ru/", text: "www.syr.ru" }]), "regtorg.ru"), "https://syr.ru/");
  assert.equal(companySiteFromProfile(page([{ href: "https://regtorg.ru/other", text: "Другие" }], "Сайт: pelmeni-ekb.ru, телефон"), "regtorg.ru"), "https://pelmeni-ekb.ru");
  assert.equal(companySiteFromProfile(page([{ href: "https://yandex.ru/maps", text: "Карта" }]), "regtorg.ru"), null);
  assert.ok(isCatalogHost("ekaterinburg.regtorg.ru"));
});

test("безопасность: внутренние адреса запрещены (SSRF)", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.ok(isPrivateAddress(ip), ip);
  }
  for (const ip of ["8.8.8.8", "77.88.55.242", "2a02:6b8::2:242"]) assert.ok(!isPrivateAddress(ip), ip);
  for (const bad of ["http://localhost:3000/", "http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "file:///etc/passwd", "ftp://example.com/", "http://user:pass@example.com/", "http://router.local/"]) {
    await assert.rejects(assertPublicUrl(bad), bad);
  }
  // загрузчик молча возвращает null, а не ходит во внутреннюю сеть
  assert.equal(await safeGet("http://127.0.0.1:1/", {}), null);
});

test("безопасность: ключи не уходят в сообщения об ошибках", () => {
  const msg = redactSecrets("LLM 401: Incorrect API key provided: sk-proj-abc123DEF456ghi. Authorization: Bearer sk-or-v1-xyz");
  assert.ok(!/sk-proj-abc|sk-or-v1-xyz/.test(msg), msg);
  assert.match(msg, /\[скрыто\]/);
});

test("безопасность: модель не может выбрать поставщика вне первых трёх по баллу", () => {
  const card = (site: string) => ({
    name: site, site, summary: "", fields: {}, contacts: { phones: [], emails: [], address: null },
    sources: [], score: 1, regionMatch: "unknown" as const,
    wholesale: { status: "unknown" as const, quote: null, sourceUrl: null },
    extra: {}, docs: [], requisites: { inn: null, ogrn: null, sourceUrl: null }, pricePerKg: null,
  });
  const cards = ["a.ru", "b.ru", "c.ru", "d.ru"].map(card);
  assert.equal(sanitizeAdvice({ verdict: "x", pick: "c.ru" }, cards).pick, "c.ru");
  assert.equal(sanitizeAdvice({ verdict: "x", pick: "d.ru" }, cards).pick, "a.ru");
});
