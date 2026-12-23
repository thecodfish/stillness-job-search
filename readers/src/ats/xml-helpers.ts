// Small helpers for the vendor feeds that are XML (Personio, Homerun). Not a
// general XML parser: just enough to read flat, known element names safely.
//
// CDATA sections are masked first, so markup inside a description (a literal
// "</position>" or "</entry>") can never end a block early. Each section is
// replaced by a placeholder that holds only its index.

import { decodeEntities } from "./http-helpers";

export type MaskedXml = { masked: string; parts: string[] };

/** Replace every CDATA section with \u0000<n>\u0000. */
export function maskCdata(xml: string): MaskedXml {
  const parts: string[] = [];
  const masked = xml.replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>/g,
    (_m, body: string) => {
      parts.push(body);
      return `\u0000${parts.length - 1}\u0000`;
    },
  );
  return { masked, parts };
}

/** Put CDATA bodies back (raw) and decode entities in the rest. */
export function unmask(text: string, parts: string[]): string {
  return text
    .split(/\u0000(\d+)\u0000/)
    .map((piece, i) =>
      i % 2 === 1 ? (parts[Number(piece)] ?? "") : decodeEntities(piece),
    )
    .join("");
}

/** Text of the first <name>…</name> in a masked block, CDATA restored; "" when absent. */
export function tagText(block: string, parts: string[], name: string): string {
  const re = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}\\s*>`, "i");
  const m = re.exec(block);
  return m ? unmask(m[1], parts).trim() : "";
}

/** Every top-level <name>…</name> block in a masked document. */
export function blocks(masked: string, name: string): string[] {
  return (
    masked.match(
      new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?</${name}\\s*>`, "gi"),
    ) ?? []
  );
}

/** Count of opening <name …> tags (not self-closing), to catch unclosed blocks. */
export function openCount(masked: string, name: string): number {
  return (masked.match(new RegExp(`<${name}(?:\\s[^>]*)?>`, "gi")) ?? [])
    .length;
}
