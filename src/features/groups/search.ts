// Search copies only: the displayed name, group id and outgoing targets stay intact.
const decimalDigit = /^\p{Decimal_Number}$/u;
const digitCache = new Map<string, string>();
const enclosedRanges = [
  [0x24_eb, 11], // Negative circled 11–20.
  [0x24_f5, 1], // Double circled 1–10.
  [0x27_76, 1], // Dingbat circled 1–10, three styles.
  [0x27_80, 1],
  [0x27_8a, 1],
];
const foldNumber = (character: string): string => {
  const cached = digitCache.get(character);
  if (cached !== undefined) return cached;
  const compatible = character.normalize('NFKC');
  const enclosed = /^\(?(\d+)\)?\.?$/.exec(compatible);
  let value = enclosed?.[1];
  const point = character.codePointAt(0)!;
  if (value === undefined) {
    const range = enclosedRanges.find(
      ([start]) => point >= start && point < start + 10,
    );
    if (range) value = String(point - range[0] + range[1]);
    else if ([0x24_ff, 0x1_f1_0b, 0x1_f1_0c].includes(point)) value = '0';
    else if (decimalDigit.test(compatible)) {
      // Unicode decimal digits occur in contiguous runs of 10 (or multiples
      // of 10). This also covers Arabic/Persian digits without a locale table.
      let zero = compatible.codePointAt(0)!;
      while (decimalDigit.test(String.fromCodePoint(zero - 1))) zero -= 1;
      value = String((compatible.codePointAt(0)! - zero) % 10);
    }
  }
  const result = value ?? compatible;
  digitCache.set(character, result);
  return result;
};

export function normalizeGroupSearch(value: string): string {
  if (/^[\u0020-\u007E]*$/.test(value))
    return value.replaceAll(/\s+/g, ' ').trim().toLowerCase();
  return value
    .replaceAll(/\p{Number}/gu, foldNumber)
    .replaceAll('🔟', '10')
    .normalize('NFKC')
    .replaceAll(/[\p{Cf}\u034F\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u20E3]/gu, '')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

interface SearchFields {
  name: string;
  id: string;
  isGroup?: boolean;
}
// Cache only while a source row is alive. Renames invalidate the derived title.
const titles = new WeakMap<object, { name: string; title: string }>();
export function createGroupSearch(query: string, includeShortIds = true) {
  const term = normalizeGroupSearch(query);
  const shortNumber = /^\d{1,2}$/.test(term);
  const numberToken = shortNumber
    ? new RegExp(`(^|\\D)${term}(?!\\d)`)
    : undefined;
  const privateTerm = query.trim().toLowerCase();
  const rank = (
    { name, id, isGroup = true }: SearchFields,
    row?: unknown,
  ): number | undefined => {
    if (!isGroup)
      return `${name} ${id}`.toLowerCase().includes(privateTerm)
        ? shortNumber
          ? 3
          : 0
        : undefined;
    if (!term) return 0;
    const source = row && typeof row === 'object' ? row : undefined;
    const cached = source && titles.get(source);
    const title =
      cached?.name === name ? cached.title : normalizeGroupSearch(name);
    if (source && cached?.name !== name) titles.set(source, { name, title });
    if (!shortNumber)
      return title.includes(term) ||
        (term.includes(' ')
          ? normalizeGroupSearch(`${name} ${id}`).includes(term)
          : normalizeGroupSearch(id).includes(term))
        ? 0
        : undefined;
    if (title === term) return 0;
    if (numberToken!.test(title)) return 1;
    if (title.includes(term)) return 2;
    return includeShortIds && normalizeGroupSearch(id).includes(term)
      ? 3
      : undefined;
  };
  return {
    shortNumber,
    matches: (name: string, id: string) => rank({ name, id }) !== undefined,
    filterRows<T>(rows: readonly T[], fields: (row: T) => SearchFields): T[] {
      const buckets: T[][] = [[], [], [], []];
      for (const row of rows) {
        const score = rank(fields(row), row);
        if (score !== undefined) buckets[score].push(row);
      }
      return [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]];
    },
  };
}
