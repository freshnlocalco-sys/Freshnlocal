/** One choice of a dropdown (src/components/SearchSelect.tsx). */
export interface SelectOption { value: string; label: string; disabled: boolean }

/** "+ Enter Custom…": an action, offered whatever has been typed. */
const isAction = (o: SelectOption) => /^[+＋]/.test(o.label.trim());

/** A list this short is read at a glance (owner, 31 Dec 2026). */
const SHORT_LIST = 5;

/** Whether the list gets a search bar. The blank "Choose…" is not a choice. */
export const needsSearch = (options: readonly SelectOption[]) => options.filter(o => o.value !== '').length > SHORT_LIST;

/** Where the next choice beginning with `letter` is, going round from `after`. */
export function startingWith(letter: string, options: readonly SelectOption[], after: number): number | undefined {
  for (let step = 1; step <= options.length; step++) {
    const i = (after + step) % options.length;
    if (!options[i].disabled && options[i].label.trim().toLowerCase().startsWith(letter.toLowerCase())) return i;
  }
  return undefined;
}

const wordsOf = (s: string) => s.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

/** One letter wrong, missing, extra, or two swapped ("pulm" for "plum"). */
const nearly = (a: string, b: string): boolean => {
  if (a.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const [x, y] = [a.slice(i), b.slice(i)];
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
};

/**
 * The choices for what has been typed so far. Every typed word must start a
 * word of the choice; choices beginning with the typed text come first,
 * otherwise the list keeps its own order. Then anything containing the text,
 * then spelling mistakes.
 */
export function searchOptions(query: string, options: readonly SelectOption[]): SelectOption[] {
  // A disabled blank is only the "Select…" text on the closed box.
  const all = options.filter(o => !(o.disabled && o.value === ''));
  const text = query.trim().toLowerCase();
  if (text === '') return all;
  const words = wordsOf(text);
  const plain = all.filter(o => !isAction(o));
  const each = (same: (typed: string, word: string) => boolean) => words.length === 0 ? [] : plain.filter(o => {
    const parts = wordsOf(o.label);
    return words.every(w => parts.some(p => same(w, p)));
  });
  let found = each((w, p) => p.startsWith(w));
  if (found.length === 0) found = plain.filter(o => o.label.toLowerCase().includes(text));
  if (found.length === 0) found = each((w, p) => p.startsWith(w) || nearly(w, p) || nearly(w, p.slice(0, w.length)));
  const first = found.filter(o => o.label.toLowerCase().startsWith(text));
  return [...first, ...found.filter(o => !first.includes(o)), ...all.filter(isAction)];
}
