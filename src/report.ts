import { FIELD_KEYS, FIELD_LABELS, type SearchOutcome } from "./types.ts";

export function toMarkdown(o: SearchOutcome): string {
  const lines = [`# ${o.request.product}, ${o.request.region}`, ""];
  if (o.suppliers.length === 0) lines.push("Поставщики не найдены.");
  o.suppliers.forEach((s, i) => {
    lines.push(`## ${i + 1}. ${s.name} (${s.site}), балл ${s.score}`);
    if (s.reason) lines.push(s.reason);
    for (const key of FIELD_KEYS) {
      const f = s.fields[key];
      if (!f) {
        lines.push(`- ${FIELD_LABELS[key]}: не найдено`);
      } else {
        lines.push(
          `- ${FIELD_LABELS[key]}: ${f.value}${f.verified ? ` ([источник](${f.sourceUrl}))` : " (цитата не подтверждена)"}`,
        );
      }
    }
    const contacts = [...s.contacts.phones, ...s.contacts.emails, s.contacts.address].filter(Boolean);
    lines.push(`- Контакты: ${contacts.length > 0 ? contacts.join(", ") : "не найдено"}`, "");
  });
  if (o.skipped.length > 0) {
    lines.push("## Отсеяно", ...o.skipped.map((s) => `- ${s.site}: ${s.why}`));
  }
  return lines.join("\n");
}
