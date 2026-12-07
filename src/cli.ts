import { mkdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { findSuppliers } from "./agent/pipeline.ts";
import { autoLlm } from "./llm/auto.ts";
import { searchFromEnv } from "./search/index.ts";
import { toMarkdown } from "./report.ts";
import type { SearchRequest } from "./types.ts";

const { values } = parseArgs({
  options: {
    product: { type: "string", short: "p" },
    region: { type: "string", short: "r" },
    volume: { type: "string" },
    priority: { type: "string" },
    max: { type: "string" },
  },
});

if (!values.product || !values.region) {
  console.error(
    'Пример: npm run search -- --product "сыр" --region "Свердловская область" [--volume "100 кг в неделю"] [--priority price|docs|delivery] [--max 8]',
  );
  process.exit(1);
}

const priority = values.priority as SearchRequest["priority"];
if (priority && !["price", "docs", "delivery"].includes(priority)) {
  console.error("--priority: price, docs или delivery");
  process.exit(1);
}

const request: SearchRequest = {
  product: values.product,
  region: values.region,
  volume: values.volume,
  priority,
  maxSites: values.max ? Number(values.max) : undefined,
};

const outcome = await findSuppliers(request, {
  llm: (
    await autoLlm(process.env.LLM_API_KEY || process.env.GIGACHAT_AUTH_KEY || "", {
      baseUrl: process.env.LLM_BASE_URL || undefined,
      model: process.env.LLM_MODEL || undefined,
      provider: process.env.LLM_PROVIDER,
    })
  ).llm,
  search: searchFromEnv(),
  onProgress(e) {
    if (e.step === "plan") console.error(`Запросы: ${e.queries.join(" | ")}`);
    if (e.step === "search") console.error(`Сайтов для проверки: ${e.found}`);
    if (e.step === "card") console.error(`  ${e.ok ? "✓" : "–"} ${e.site}${e.why ? ` (${e.why})` : ""}`);
  },
});

console.log(toMarkdown(outcome));

await mkdir("results", { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
await writeFile(`results/${stamp}.json`, JSON.stringify(outcome, null, 2));
await writeFile(`results/${stamp}.md`, toMarkdown(outcome));
console.error(`\nСохранено: results/${stamp}.json и .md`);
