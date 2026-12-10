import { parseGroupLinks } from '../src/features/groups/types';

const first = 'Abcdefghijklmnopqrstuv';
const second = 'BBBBBBBBBBBBBBBBBBBBBB';
it('extracts the numbered, quoted, blank-line and wrapped format in the screenshots', () => {
  expect(
    parseGroupLinks(
      `"\n\n222\nhttps://chat.whatsapp.com/${first.slice(0, 20)}\n${first.slice(20)} -565\n\n263\nhttps://chat.whatsapp.com/${second}\n223\nhttps://chat.whatsapp.com/${first}\n"`,
    ),
  ).toEqual([first, second]);
});
it('supports attached numbering, CRLF, zero-width copying artifacts and wrapped query links', () => {
  expect(
    parseGroupLinks(
      `https://chat.whatsapp.com/${first}-565\r\nchat.whatsapp.com/${second.slice(0, 19)}\r\n${second.slice(19)}?mode=ac_t\r\nhttps://chat.whats\u200Bapp.com/${first}`,
    ),
  ).toEqual([first, second]);
});
it('separates comma-delimited and markdown-wrapped invitations without copying prose as a target', () => {
  expect(
    parseGroupLinks(
      `列表：[群一](https://chat.whatsapp.com/${first}),https://chat.whatsapp.com/${second}，群名说明`,
    ),
  ).toEqual([first, second]);
});
it('does not append separate sequence numbers to a complete or short invite', () => {
  expect(
    parseGroupLinks(
      `https://chat.whatsapp.com/${first}\n85\nhttps://chat.whatsapp.com/short\n84`,
    ),
  ).toEqual([first, 'https://chat.whatsapp.com/short']);
});
it('keeps foreign or invalid URLs as failed entries and never converts another host to an invite', () => {
  expect(
    parseGroupLinks(
      `https://evil.example/chat.whatsapp.com/${first}\nhttps://chat.whatsapp.com/${second}`,
    ),
  ).toEqual([`https://evil.example/chat.whatsapp.com/${first}`, second]);
});
it('does not treat numbering or quote-only input as an invite code', () => {
  expect(() => parseGroupLinks('"\n222\n-565\n"')).toThrow('未识别');
});

it('handles long whitespace from pasted lists without treating it as part of a link', () => {
  expect(parseGroupLinks(`${' '.repeat(100_000)}not-a-link`)).toEqual([
    'not-a-link',
  ]);
});
