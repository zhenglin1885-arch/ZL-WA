import {
  readFileSync,
  writeFileSync,
  renameSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import {
  defaultGroupState,
  validateGroupState,
  type GroupToolsState,
} from '../features/groups/types';

// Group history is independent of login and proxy settings. Only an entirely
// zero-filled history can be rebuilt automatically, after preserving its bytes.
export default class GroupToolsFile {
  constructor(readonly path: string) {}

  private decode(raw: Buffer): GroupToolsState {
    try {
      return validateGroupState(
        JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')),
      );
    } catch {
      throw new Error(
        '群组任务记录损坏，原文件已保留，请检查 group-tools.json 或其备份',
      );
    }
  }

  private replace(path: string, raw: Buffer) {
    const temp = `${path}.tmp-${randomUUID()}`;
    writeFileSync(temp, raw, { mode: 0o600, flush: true });
    renameSync(temp, path);
  }

  load(): GroupToolsState {
    let raw: Buffer;
    try {
      raw = readFileSync(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return defaultGroupState();
      throw error;
    }
    if (raw.length === 0 || !raw.every(byte => byte === 0))
      return this.decode(raw);
    const name = basename(this.path);
    const candidates = [
      `${this.path}.bak`,
      `${this.path}.tmp`,
      ...readdirSync(dirname(this.path))
        .filter(entry => entry.startsWith(`${name}.tmp-`))
        .flatMap(entry => {
          try {
            const path = join(dirname(this.path), entry);
            return [{ path, modified: statSync(path).mtimeMs }];
          } catch {
            return [];
          }
        })
        .sort((a, b) => b.modified - a.modified)
        .slice(0, 10)
        .map(entry => entry.path),
    ];
    const backups = candidates
      .flatMap(path => {
        try {
          const bytes = readFileSync(path);
          const state = this.decode(bytes);
          return [{ bytes, state, modified: statSync(path).mtimeMs }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.modified - a.modified);
    const backup = backups[0];
    const state = backup?.state || defaultGroupState();
    writeFileSync(`${this.path}.preserved-${Date.now()}-${randomUUID()}`, raw, {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    this.replace(
      this.path,
      backup?.bytes || Buffer.from(JSON.stringify(state)),
    );
    return {
      ...state,
      recovery: backup ? 'zero-filled-restored' : 'zero-filled-rebuilt',
    };
  }

  save(input: unknown) {
    const next = validateGroupState(input);
    delete next.recovery;
    const json = JSON.stringify(next);
    if (json.length > 5_000_000)
      throw new Error('群组任务记录过大，请减少执行对象');
    const raw = Buffer.from(json);
    let previous: Buffer | undefined;
    try {
      previous = readFileSync(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (previous) {
      if (previous.length > 0 && previous.every(byte => byte === 0)) {
        this.load();
        previous = readFileSync(this.path);
      }
      this.decode(previous);
      this.replace(`${this.path}.bak`, previous);
    }
    this.replace(this.path, raw);
  }
}
