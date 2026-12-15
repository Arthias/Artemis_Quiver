import { expect, it } from "vitest";
import en from "./locales/en.json?raw";
import es from "./locales/es.json?raw";

// JSON.parse keeps the last of two equal keys, so a reused key silently
// replaces an existing text. Every key here is one line at a fixed indent.
it.each([["en", en], ["es", es]])("%s.json repeats no key within a section", (_lang, text) => {
  const seen = new Set<string>();
  const repeated: string[] = [];
  const path: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [, indent, name] = /^( *)"([^"]+)": /.exec(line) ?? [];
    if (indent === undefined || !name) continue;
    path.length = indent.length / 2 - 1;
    path.push(name);
    const key = path.join(".");
    if (seen.has(key)) repeated.push(key);
    seen.add(key);
  }
  expect(seen.size).toBeGreaterThan(100);
  expect(repeated).toEqual([]);
});
