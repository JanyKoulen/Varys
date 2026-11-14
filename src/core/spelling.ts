/** How many single-letter changes turn `a` into `b` (Levenshtein distance). */
export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(
        Math.min((previous[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost),
      );
    }
    previous = row;
  }
  return previous[b.length] ?? 0;
}

/**
 * The name a mistyped word most likely meant, e.g. `start` for `strat` or `cooldown` for
 * `cooldwn`: a name it starts (two letters or more), or one at most two letters away and no
 * more than half the name. Undefined when nothing is that close.
 */
export function closestName(typed: string, names: Iterable<string>): string | undefined {
  const word = typed.toLowerCase();
  if (word === "") return undefined;
  let best: { name: string; distance: number } | undefined;
  for (const name of new Set(names)) {
    const apart = name.startsWith(word) && word.length >= 2 ? 0 : editDistance(word, name);
    if (
      apart <= Math.min(2, Math.floor(name.length / 2)) &&
      (best === undefined || apart < best.distance)
    ) {
      best = { name, distance: apart };
    }
  }
  return best?.name;
}
