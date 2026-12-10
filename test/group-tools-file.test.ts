import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import GroupToolsFile from '../src/electron/GroupToolsFile';
import GroupQueue from '../src/features/groups/GroupQueue';
import { defaultGroupState } from '../src/features/groups/types';

let directory: string;
let path: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'zl-group-history-'));
  path = join(directory, 'group-tools.json');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));
it('backs up the previous valid history before atomically saving new settings', () => {
  const file = new GroupToolsFile(path);
  const first = defaultGroupState();
  file.save(first);
  const second = defaultGroupState();
  second.intervals.join = 10;
  file.save(second);
  expect(file.load()).toEqual(second);
  expect(JSON.parse(readFileSync(`${path}.bak`, 'utf8'))).toEqual(first);
  expect(readdirSync(directory).filter(name => name.includes('.tmp-'))).toEqual(
    [],
  );
});
it('preserves zero-filled bytes and restores a validated backup without starting old tasks', async () => {
  const saved = defaultGroupState();
  saved.batches = [
    {
      id: 'old',
      mode: 'leave',
      interval: 5,
      created: new Date().toISOString(),
      tasks: [
        {
          id: 'task',
          operation: 'leave',
          accountId: 'account-a',
          accountName: 'A',
          ownerId: '11111@c.us',
          target: '12345@g.us',
          name: 'Group',
          status: 'running',
          attempts: 1,
          message: '',
          deleteGroup: true,
        },
      ],
    },
  ];
  writeFileSync(`${path}.bak`, JSON.stringify(saved));
  const original = Buffer.alloc(500);
  writeFileSync(path, original);
  const file = new GroupToolsFile(path);
  const execute = jest.fn();
  const check = jest.fn();
  const queue = new GroupQueue({
    load: async () => file.load(),
    save: async state => file.save(state),
    execute,
    check,
  });
  await queue.load();
  expect(queue.state.batches[0].tasks[0].status).toBe('uncertain');
  expect(queue.error).toContain('恢复有效备份');
  expect(execute).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
  const preserved = readdirSync(directory).find(name =>
    name.includes('.preserved-'),
  )!;
  expect(readFileSync(join(directory, preserved))).toEqual(original);
});
it('preserves unrecoverable zero-filled history and allows fresh group tasks to load', () => {
  const original = Buffer.alloc(32);
  writeFileSync(path, original);
  const state = new GroupToolsFile(path).load();
  expect(state).toMatchObject({ batches: [], recovery: 'zero-filled-rebuilt' });
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(defaultGroupState());
  const preserved = readdirSync(directory).find(name =>
    name.includes('.preserved-'),
  )!;
  expect(readFileSync(join(directory, preserved))).toEqual(original);
});
it('recovers a complete interrupted temporary snapshot when no normal backup exists', () => {
  const saved = defaultGroupState();
  saved.intervals.leave = 11;
  writeFileSync(`${path}.tmp`, JSON.stringify(saved));
  writeFileSync(path, Buffer.alloc(64));
  expect(new GroupToolsFile(path).load()).toMatchObject({
    ...saved,
    recovery: 'zero-filled-restored',
  });
});
it('does not silently replace non-zero malformed history or accept an invalid save', () => {
  const raw = Buffer.from('{incomplete');
  writeFileSync(path, raw);
  const file = new GroupToolsFile(path);
  expect(() => file.load()).toThrow('原文件已保留');
  expect(() => file.save(defaultGroupState())).toThrow('损坏');
  expect(readFileSync(path)).toEqual(raw);
  expect(() => file.save({ batches: [] })).toThrow();
  expect(readFileSync(path)).toEqual(raw);
});
