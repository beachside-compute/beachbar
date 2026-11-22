export type Line = { text: string; kind: string };

export function shell(rows: string[]): Line[] {
  return rows.map((text) => {
    if (text.startsWith("$ ")) return { text, kind: "cmd" };

    if (text.startsWith("next:")) return { text, kind: "next" };

    if (text.startsWith("error:")) return { text, kind: "err" };

    if (text.startsWith("#") && !text.startsWith("# ")) return { text, kind: "head" };

    if (/^(took|posted|done|task #|created)/.test(text)) return { text, kind: "ok" };

    return { text, kind: "out" };
  });
}

export function session(rows: [string, string][]): Line[] {
  return rows.map(([kind, text]) => ({ text, kind }));
}
