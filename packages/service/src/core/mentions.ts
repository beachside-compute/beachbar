const MENTION = /(^|[^A-Za-z0-9_@/.-])@([a-z0-9][a-z0-9._-]{0,47}(?:\/[a-z0-9][a-z0-9-]{0,31})?)/g;

/** Text with fenced blocks and inline code removed, so `@name` inside code is not a mention. */
function withoutCode(body: string): string {
  return body.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");
}

/** Mention targets in order of appearance, without duplicates. */
export function parseMentions(body: string): string[] {
  const found = new Set<string>();

  for (const match of withoutCode(body).matchAll(MENTION)) {
    found.add(match[2].replace(/[._-]+$/, ""));
  }

  return [...found];
}

function distance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (let row = 1; row <= left.length; row += 1) {
    let diagonal = previous[0];

    previous[0] = row;

    for (let column = 1; column <= right.length; column += 1) {
      const above = previous[column];
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;

      previous[column] = Math.min(previous[column] + 1, previous[column - 1] + 1, diagonal + cost);
      diagonal = above;
    }
  }

  return previous[right.length];
}

/** Up to three known names close to an unknown one, for a warning. */
export function closeNames(name: string, known: string[]): string[] {
  return known
    .flatMap((candidate) => {
      // Lengths that differ by more than two can only match as a prefix; skip the distance work.
      if (Math.abs(candidate.length - name.length) > 2)
        return candidate.startsWith(name) ? [{ candidate, score: 3 }] : [];

      const score = distance(name, candidate);

      return score <= 2 || candidate.startsWith(name) ? [{ candidate, score }] : [];
    })
    .sort((left, right) => left.score - right.score)
    .slice(0, 3)
    .map((entry) => entry.candidate);
}
