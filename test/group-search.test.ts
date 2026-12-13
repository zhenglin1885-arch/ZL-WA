import {
  createGroupSearch,
  normalizeGroupSearch,
} from '../src/features/groups/search';

const rows = [
  { name: 'Alpha', id: '120363001234@g.us' },
  { name: 'Group 112', id: '80008000@g.us' },
  { name: 'Group ⑫', id: '90009000@g.us' },
  { name: '１２', id: '70007000@g.us' },
  { name: 'Group 12 第二个账号', id: '80008000@g.us' },
];
const fields = (row: (typeof rows)[number]) => row;

describe('group name and id search', () => {
  it.each([
    '１２',
    '⑫',
    '⑿',
    '𝟙𝟚',
    '¹²',
    '₁₂',
    '①②',
    '⓬',
    '❶❷',
    '⓵⓶',
    '➀➁',
    '➊➋',
    '1️⃣2️⃣',
    '١٢',
    '۱۲',
    '1\u200B2',
    '\u200E12\u200F',
  ])('finds decorative, localized and invisible-formatted 12: %s', value => {
    expect(normalizeGroupSearch(value)).toBe('12');
    expect(
      createGroupSearch('12').matches(`Group ${value}`, '90009@g.us'),
    ).toBe(true);
    expect(createGroupSearch(value).matches('Group 12', '90009@g.us')).toBe(
      true,
    );
  });
  it('handles every one- and two-digit ASCII query, including zero and leading zeros', () => {
    for (let i = 0; i < 100; i += 1) {
      const query = String(i);
      expect(
        createGroupSearch(query).matches(`Group ${query}`, '80008888@g.us'),
      ).toBe(true);
      expect(
        createGroupSearch(query).matches(
          `Group ${query.replaceAll(/\d/g, digit => String.fromCodePoint(0xff_10 + Number(digit)))}`,
          '80008888@g.us',
        ),
      ).toBe(true);
    }
    expect(createGroupSearch('00').matches('Group 00', '888888@g.us')).toBe(
      true,
    );
    expect(createGroupSearch('0').matches('No number', '888888@g.us')).toBe(
      false,
    );
  });
  it('supports decimal digits beyond Arabic and Persian without changing decimal fractions into integers', () => {
    for (const zero of [
      0x09_66, 0x09_e6, 0x0a_66, 0x0a_e6, 0x0b_e6, 0x0c_66, 0x0c_e6, 0x0d_66,
      0x0e_50, 0x0e_d0, 0x10_40, 0x17_e0, 0x1_e9_50,
    ])
      expect(
        normalizeGroupSearch(String.fromCodePoint(zero + 1, zero + 2)),
      ).toBe('12');
    expect(normalizeGroupSearch('¼')).toBe('1⁄4');
  });
  it('supports zero and ten in enclosed or emoji styles', () => {
    for (const value of ['⓪', '⓿', '🄋', '🄌', '０', '٠'])
      expect(normalizeGroupSearch(value)).toBe('0');
    for (const value of ['⑩', '❿', '⓾', '➉', '➓', '🔟'])
      expect(normalizeGroupSearch(value)).toBe('10');
  });
  it('prioritizes the exact name and complete number, then partial name, then id-only matches', () => {
    const before = [...rows];
    const found = createGroupSearch('12').filterRows(rows, fields);
    expect(found).toEqual([rows[3], rows[2], rows[4], rows[1], rows[0]]);
    expect(rows).toEqual(before);
    expect(found[0]).toBe(rows[3]);
    const single = [
      { name: 'Alpha', id: '120363@g.us' },
      { name: 'Group 11', id: '88888@g.us' },
      { name: 'Group 1', id: '99999@g.us' },
      { name: '1', id: '77777@g.us' },
    ];
    expect(
      createGroupSearch('1')
        .filterRows(single, row => row)
        .map(row => row.name),
    ).toEqual(['1', 'Group 1', 'Group 11', 'Alpha']);
  });
  it('retains full and partial id searches, and stable order for ordinary text or an empty query', () => {
    expect(
      createGroupSearch('120363001234@g.us').filterRows(rows, fields),
    ).toEqual([rows[0]]);
    expect(createGroupSearch('90009').filterRows(rows, fields)).toEqual([
      rows[2],
    ]);
    expect(createGroupSearch('gRoUp').filterRows(rows, fields)).toEqual([
      rows[1],
      rows[2],
      rows[4],
    ]);
    for (const query of ['', '  ', '\u200B'])
      expect(createGroupSearch(query).filterRows(rows, fields)).toEqual(rows);
    expect(createGroupSearch('群组').matches('测试群组 12', '1@g.us')).toBe(
      true,
    );
    expect(createGroupSearch('[1]').matches('Group [1]', '88888@g.us')).toBe(
      true,
    );
    expect(
      createGroupSearch('Alpha 120363').matches(rows[0].name, rows[0].id),
    ).toBe(true);
  });
  it('uses the same matching for counts and visible rows; never rewrites names or ids', () => {
    const matcher = createGroupSearch(' ⑫ ');
    const original = JSON.stringify(rows);
    expect(matcher.filterRows(rows, fields).length).toBe(
      rows.filter(row => matcher.matches(row.name, row.id)).length,
    );
    expect(JSON.stringify(rows)).toBe(original);
    expect(rows[2].name).toBe('Group ⑫');
  });
  it('keeps the previous private chat/contact matching behavior', () => {
    const privateRows = [
      { name: 'Contact １２', id: '555555@c.us', isGroup: false },
      { name: 'Contact 12', id: '666666@c.us', isGroup: false },
    ];
    expect(createGroupSearch('12').filterRows(privateRows, row => row)).toEqual(
      [privateRows[1]],
    );
    expect(
      createGroupSearch('１２').filterRows(privateRows, row => row),
    ).toEqual([privateRows[0]]);
    expect(
      createGroupSearch('contact').filterRows(privateRows, row => row),
    ).toEqual(privateRows);
  });
});

it('can limit short numeric group searches to names without hiding long IDs', () => {
  const id = '120363001234@g.us';
  expect(createGroupSearch('12', false).matches('Alpha', id)).toBe(false);
  expect(createGroupSearch('12', true).matches('Alpha', id)).toBe(true);
  expect(createGroupSearch('⑫', false).matches('Group 12', id)).toBe(true);
  expect(createGroupSearch('120363', false).matches('Alpha', id)).toBe(true);
});
