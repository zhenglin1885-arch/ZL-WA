/* eslint-disable no-await-in-loop, no-continue -- Export work yields between bounded batches; files are written in sequence. */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  createHash,
  type Hash,
} from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  unlinkSync,
  statSync,
  lstatSync,
} from 'node:fs';
import {
  type FileHandle,
  open,
  readFile,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  backupDay,
  defaultBackupConfig,
  validateBackupConfig,
  validateBackupPacket,
  type BackupConfig,
  type BackupMessage,
  type BackupState,
} from '../features/chatBackup/types';

interface Codec {
  encrypt: (text: string) => Buffer;
  decrypt: (data: Buffer) => string;
}
interface Shard {
  accountId: string;
  ownerId: string;
  accountName: string;
  accountPhone?: string;
  chatId: string;
  chatName: string;
  day: string;
  revision: number;
  messages: Record<string, BackupMessage>;
}
interface Meta {
  day: string;
  messages: number;
  images: number;
  bytes: number;
  revision: number;
}
const append = async (handle: FileHandle, hash: Hash, html: string) => {
  hash.update(html);
  await handle.writeFile(html);
};
const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const escape = (v: unknown) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const safeName = (v: string) =>
  v
    // eslint-disable-next-line no-control-regex -- Control characters are forbidden in file names.
    .replaceAll(/[\u0000-\u001F"*/:<>?\\|]/g, '_')
    .replace(/[ .]+$/, '')
    .slice(0, 65) || '聊天';
const chatExportLabel = ({ chatName, chatId }: Shard) => {
  // A group subject can itself be a number. Only shorten phone-only private titles.
  if (chatId.endsWith('@g.us')) return chatName;
  const title = chatName
    .normalize('NFKC')
    .replaceAll(/[\p{Bidi_Control}\u200B\uFEFF]/gu, '')
    .trim();
  // WhatsApp sometimes falls back to the chat ID. Only a c.us ID is a phone.
  if (chatId === `${title}@lid`) return chatName;
  const number =
    title === chatId && chatId.endsWith('@c.us') ? title.split('@')[0] : title;
  const digits = number.replaceAll(/[\s().\u2010-\u2015-]/g, '');
  return /^\+?\d{6,16}$/.test(digits) ? digits.slice(-6) : chatName;
};
const page = (title: string, body: string) =>
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"><title>${escape(title)}</title><style>body{font:16px/1.6 system-ui,sans-serif;background:#eef2f5;color:#17212b;max-width:1000px;margin:auto;padding:28px}a{color:#126bc5}header{padding:16px;background:white;border-radius:12px;margin-bottom:20px}.message{white-space:pre-wrap;overflow-wrap:anywhere;background:#fff;padding:12px 18px;margin:14px 15% 14px 0;border-radius:12px}.out{background:#d9fdd3;margin:14px 0 14px 15%}small{color:#62717a}.translation{border-top:1px dashed #95a3ad;padding-top:8px;margin-top:8px;color:#785400}img{max-width:100%;max-height:700px;border-radius:8px}li{margin:12px 0}h1{font-size:24px}</style>${body}</html>`;

export default class ChatBackup {
  config: BackupConfig;

  error = '';

  private key?: Buffer;

  private metas: Record<string, Meta> = {};

  private exported: Record<string, string> = {};

  private folderNames: Record<string, string> = {};

  private accountProfiles: Record<
    string,
    Pick<Shard, 'accountName' | 'accountPhone'>
  > = {};

  private lastExport?: string;

  private loaded = false;

  private exportReaders = 0;

  private exporting: Promise<unknown> = Promise.resolve();

  constructor(
    private root: string,
    private codec: Codec,
    directory: string,
  ) {
    mkdirSync(root, { recursive: true });
    this.config = defaultBackupConfig(directory);
    if (existsSync(join(root, 'settings.json'))) {
      try {
        this.config = validateBackupConfig(
          JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')),
        );
      } catch {
        this.config.enabled = false;
        this.config.automatic = false;
        this.error = '备份设置损坏，请重新设置；已有加密记录保留。';
      }
    }
  }

  private write(path: string, data: Buffer | string) {
    writeFileSync(`${path}.tmp`, data, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }

  private secret() {
    if (this.key) return this.key;
    const p = join(this.root, 'key.secure');
    if (existsSync(p))
      this.key = Buffer.from(this.codec.decrypt(readFileSync(p)), 'base64');
    else {
      const key = randomBytes(32);
      this.write(p, this.codec.encrypt(key.toString('base64')));
      this.key = key;
    }
    if (this.key.length !== 32) throw new Error('备份密钥无效，未写入任何明文');
    return this.key;
  }

  private seal(data: Buffer) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.secret(), iv);
    const output = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), output]);
  }

  private unseal(data: Buffer) {
    const cipher = createDecipheriv(
      'aes-256-gcm',
      this.secret(),
      data.subarray(0, 12),
    );
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
  }

  private load() {
    if (this.loaded) return;
    const p = join(this.root, 'index.enc');
    if (existsSync(p)) {
      const index = JSON.parse(this.unseal(readFileSync(p)).toString());
      this.metas = index.metas;
      this.exported = index.exported || {};
      this.lastExport = index.lastExport;
      this.folderNames = index.folderNames || {};
      this.accountProfiles = index.accountProfiles || {};
    }
    this.loaded = true;
  }

  private saveIndex() {
    this.write(
      join(this.root, 'index.enc'),
      this.seal(
        Buffer.from(
          JSON.stringify({
            metas: this.metas,
            exported: this.exported,
            folderNames: this.folderNames,
            accountProfiles: this.accountProfiles,
            lastExport: this.lastExport,
          }),
        ),
      ),
    );
  }

  state(): BackupState {
    try {
      this.load();
    } catch {
      this.error = '系统加密存储不可用或备份无法解密，请检查系统安全存储。';
    }
    const values = Object.values(this.metas);
    return {
      config: { ...this.config },
      stats: {
        messages: values.reduce((n, m) => n + m.messages, 0),
        images: values.reduce((n, m) => n + m.images, 0),
        bytes: values.reduce((n, m) => n + m.bytes, 0),
        days: [...new Set(values.map(m => m.day))]
          .sort((a, b) => String(a).localeCompare(String(b)))
          .reverse(),
        lastExport: this.lastExport,
        error: this.error || undefined,
      },
    };
  }

  configure(value: unknown) {
    const config = validateBackupConfig(value);
    this.write(join(this.root, 'settings.json'), JSON.stringify(config));
    this.config = config;
    this.prune();
    return this.state();
  }

  ingest(accountId: string, value: unknown) {
    if (!this.config.enabled) return this.state();
    const p = validateBackupPacket(value);
    this.load();
    this.secret();
    const groups = new Map<string, BackupMessage[]>();
    for (const message of p.messages) {
      const day = backupDay(message.time);
      const list = groups.get(day) || [];
      list.push(message);
      groups.set(day, list);
    }
    for (const [day, messages] of groups) {
      const key = digest(`${accountId}:${p.ownerId}:${p.chatId}:${day}`);
      const path = join(this.root, `${key}.enc`);
      const shard: Shard = existsSync(path)
        ? JSON.parse(this.unseal(readFileSync(path)).toString())
        : {
            accountId,
            ownerId: p.ownerId,
            accountName: p.accountName,
            accountPhone: p.accountPhone,
            chatId: p.chatId,
            chatName: p.chatName,
            day,
            revision: 0,
            messages: {},
          };
      let changed = false;
      for (const incoming of messages) {
        const m = { ...incoming };
        const old = shard.messages[m.id];
        if (m.image) {
          const match = /^data:image\/(jpeg|png|webp|gif);base64,(.+)$/.exec(
            m.image,
          )!;
          const data = Buffer.from(match[2], 'base64');
          const good =
            match[1] === 'jpeg'
              ? data[0] === 255 && data[1] === 216
              : match[1] === 'png'
                ? data
                    .subarray(0, 8)
                    .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
                : match[1] === 'gif'
                  ? data.toString('ascii', 0, 3) === 'GIF'
                  : data.toString('ascii', 0, 4) === 'RIFF' &&
                    data.toString('ascii', 8, 12) === 'WEBP';
          if (!good) throw new Error('图片格式校验失败');
          const asset = `${digest(`${accountId}:${p.ownerId}:${m.image}`)}.${match[1]}`;
          if (!existsSync(join(this.root, asset)))
            this.write(join(this.root, asset), this.seal(data));
          m.image = asset;
        } else if (old?.image) m.image = old.image;
        if (!m.translation && old?.translation) m.translation = old.translation;
        if (JSON.stringify(old) !== JSON.stringify(m)) {
          shard.messages[m.id] = m;
          changed = true;
        }
      }
      if (
        changed ||
        shard.chatName !== p.chatName ||
        shard.accountName !== p.accountName ||
        (p.accountPhone !== undefined &&
          shard.accountPhone !== p.accountPhone) ||
        !this.metas[key]
      ) {
        shard.chatName = p.chatName;
        shard.accountName = p.accountName;
        if (p.accountPhone) shard.accountPhone = p.accountPhone;
        shard.revision += 1;
        this.write(path, this.seal(Buffer.from(JSON.stringify(shard))));
        const values = Object.values(shard.messages);
        this.metas[key] = {
          day,
          messages: values.length,
          images: values.filter(m => m.image).length,
          bytes:
            statSync(path).size +
            values.reduce(
              (n, m) =>
                n + (m.image ? statSync(join(this.root, m.image)).size : 0),
              0,
            ),
          revision: shard.revision,
        };
      }
    }
    const identity = digest(`${accountId}:${p.ownerId}`);
    this.accountProfiles[identity] = {
      accountName: p.accountName,
      accountPhone:
        p.accountPhone || this.accountProfiles[identity]?.accountPhone,
    };
    this.error = '';
    this.prune();
    this.saveIndex();
    return this.state();
  }

  prune(now = Date.now()) {
    if (this.exportReaders) return; // A yielded export still needs its snapshot images.
    this.load();
    if (!this.config.retentionDays) return;
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - this.config.retentionDays);
    const day = backupDay(cutoff.getTime());
    const remaining = new Set<string>();
    const removed: string[] = [];
    const expired: string[] = [];
    const previous = this.metas;
    if (!Object.values(previous).some(meta => meta.day < day)) return;
    const next = { ...previous };
    for (const [key, meta] of Object.entries(previous)) {
      if (meta.day >= day) continue;
      const path = join(this.root, `${key}.enc`);
      const shard: Shard = JSON.parse(
        this.unseal(readFileSync(path)).toString(),
      );
      for (const m of Object.values(shard.messages))
        if (m.image) removed.push(m.image);
      expired.push(path);
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- Remove an indexed expired shard only.
      delete next[key];
    }
    this.metas = next;
    try {
      this.saveIndex();
    } catch (error) {
      this.metas = previous;
      throw error;
    }
    // Commit metadata before removing expired data, so an interrupted cleanup cannot break the next startup.
    for (const path of expired) unlinkSync(path);
    if (removed.length > 0) {
      for (const key of Object.keys(next)) {
        const shard: Shard = JSON.parse(
          this.unseal(readFileSync(join(this.root, `${key}.enc`))).toString(),
        );
        for (const m of Object.values(shard.messages))
          if (m.image) remaining.add(m.image);
      }
      for (const image of new Set(removed))
        if (!remaining.has(image) && existsSync(join(this.root, image)))
          unlinkSync(join(this.root, image));
    }
  }

  private manifestPath(directory: string) {
    return join(this.root, `snapshot-${digest(directory)}.manifest`);
  }

  private async cleanExportFolder(
    target: string,
    folder: string,
    currentPeriod: string,
    now: number,
  ) {
    const account = join(target, folder);
    if (
      !lstatSync(account).isDirectory() ||
      lstatSync(account).isSymbolicLink()
    )
      return;
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - 6); // Seven local calendar days, including today.
    const oldest = backupDay(cutoff.getTime());
    for (const entry of readdirSync(account, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        !/^\d{4}-\d{2}-\d{2}$/.test(entry.name) ||
        entry.name >= oldest ||
        entry.name === currentPeriod ||
        backupDay(new Date(`${entry.name}T12:00:00`).getTime()) !== entry.name
      )
        continue;
      const directory = join(account, entry.name);
      const manifest = this.manifestPath(directory);
      // Legacy, mixed and hand-edited snapshots must never be removed recursively.
      if (!existsSync(manifest)) continue;
      const files: Record<string, string> = JSON.parse(
        this.unseal(await readFile(manifest)).toString(),
      );
      const entries = readdirSync(directory, { withFileTypes: true });
      if (
        !files['目录.html'] ||
        entries.length !== Object.keys(files).length ||
        entries.some(file => !file.isFile() || !Object.hasOwn(files, file.name))
      )
        continue;
      let intact = true;
      for (const file of entries) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(join(directory, file.name)))
          hash.update(chunk);
        if (hash.digest('hex') !== files[file.name]) {
          intact = false;
          break;
        }
      }
      if (!intact) continue;
      for (const file of entries) await rm(join(directory, file.name));
      await rmdir(directory);
      await rm(manifest);
    }
  }

  private revision(day: string) {
    return `account-html-cumulative-v4:${digest(this.config.directory)}:${digest(
      JSON.stringify(
        Object.entries(this.metas)
          .filter(([, m]) => day === 'all' || m.day <= day)
          .map(([id, m]) => [id, m.revision])
          .sort((a, b) => String(a).localeCompare(String(b))),
      ),
    )}`;
  }

  export(
    selection: string,
    automatic = false,
    now = Date.now(),
  ): Promise<string> {
    const job = this.exporting
      .catch(() => {})
      .then(async () => {
        this.exportReaders += 1;
        try {
          return await this.exportNow(selection, automatic, now);
        } finally {
          this.exportReaders -= 1;
          this.prune();
        }
      });
    this.exporting = job;
    return job;
  }

  private accountFolder(target: string, shard: Shard): string {
    const identity = digest(`${shard.accountId}:${shard.ownerId}`);
    const slot = `${digest(target)}:${identity}`;
    const phone =
      shard.accountPhone || /^(\d{6,16})@c\.us$/.exec(shard.ownerId)?.[1];
    const base = `${safeName(shard.accountName)}-${phone ? phone.slice(-6) : `号码未知-${identity.slice(0, 8)}`}`;
    const previous = this.folderNames[slot];
    // Keep different accounts separate even when their nickname and last six digits match.
    const folder =
      previous === base || !existsSync(join(target, base))
        ? base
        : `${base}-${identity.slice(0, 8)}`;
    const old =
      previous ||
      readdirSync(target, { withFileTypes: true }).find(
        entry =>
          entry.isDirectory() &&
          entry.name.endsWith(`-${identity.slice(0, 8)}`),
      )?.name;
    if (
      old &&
      old !== folder &&
      existsSync(join(target, old)) &&
      !existsSync(join(target, folder))
    )
      renameSync(join(target, old), join(target, folder));
    this.folderNames[slot] = folder;
    return folder;
  }

  private async exportNow(
    selection: string,
    automatic = false,
    now = Date.now(),
  ) {
    this.load();
    if (!this.config.directory) throw new Error('请先选择导出文件夹');
    if (selection !== 'all' && !/^\d{4}-\d{2}-\d{2}$/.test(selection))
      throw new Error('无效导出日期');
    const revision = this.revision(selection);
    const target = this.config.directory;
    const cleanupErrors: string[] = [];
    const period = selection === 'all' ? '全部聊天记录' : selection;
    const label =
      selection === 'all' ? period : `截至 ${selection} 的全部聊天记录`;
    mkdirSync(target, { recursive: true });
    const chats = new Map<
      string,
      { shard: Shard; messages: BackupMessage[] }
    >();
    for (const [key, meta] of Object.entries(this.metas)) {
      if (selection !== 'all' && meta.day > selection) continue;
      const shard: Shard = JSON.parse(
        this.unseal(readFileSync(join(this.root, `${key}.enc`))).toString(),
      );
      const chatKey = digest(
        `${shard.accountId}:${shard.ownerId}:${shard.chatId}`,
      );
      const saved = chats.get(chatKey) || { shard, messages: [] };
      if (shard.day >= saved.shard.day) {
        shard.accountPhone ||= saved.shard.accountPhone;
        saved.shard = shard;
      }
      saved.messages.push(...Object.values(shard.messages));
      chats.set(chatKey, saved);
    }
    const profiles = new Map<string, Shard>();
    for (const { shard } of chats.values()) {
      const identity = `${shard.accountId}:${shard.ownerId}`;
      const previous = profiles.get(identity);
      if (!previous || shard.day >= previous.day) {
        shard.accountPhone ||= previous?.accountPhone;
        profiles.set(identity, shard);
      } else previous.accountPhone ||= shard.accountPhone;
    }
    const foldersByAccount = new Map<string, string>();
    for (const [identity, shard] of profiles) {
      const current = this.accountProfiles[digest(identity)];
      shard.accountName = current?.accountName || shard.accountName;
      shard.accountPhone = current?.accountPhone || shard.accountPhone;
      const folder = this.accountFolder(target, shard);
      mkdirSync(join(target, folder), { recursive: true });
      foldersByAccount.set(identity, folder);
    }
    const accounts = new Map<
      string,
      { name: string; links: string[]; files: Record<string, string> }
    >();
    for (const [key, { shard, messages }] of chats) {
      chats.delete(key); // Release each conversation after its HTML has been written.
      const folder = foldersByAccount.get(
        `${shard.accountId}:${shard.ownerId}`,
      )!;
      const chatLabel = chatExportLabel(shard);
      const name = `${safeName(chatLabel)}-${key.slice(0, 8)}.html`;
      const account = accounts.get(folder) || {
        name: profiles.get(`${shard.accountId}:${shard.ownerId}`)!.accountName,
        links: [],
        files: {} as Record<string, string>,
      };
      accounts.set(folder, account);
      mkdirSync(join(target, folder, period), { recursive: true });
      const path = join(target, folder, period, name);
      const temporary = `${path}.tmp-${randomBytes(8).toString('hex')}`;
      const hash = createHash('sha256');
      const handle = await open(temporary, 'wx', 0o600);

      try {
        try {
          const prefix = page(
            shard.chatName,
            `<header><a href="目录.html">← 目录</a><h1>${escape(shard.chatName)}</h1><div>${escape(account.name)} · ${escape(shard.chatId)} · ${messages.length} 条消息</div></header>`,
          );
          await append(handle, hash, prefix.slice(0, -'</body></html>'.length));
          let buffer = '';
          for (const [index, m] of messages
            .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id))
            .entries()) {
            if (index % 25 === 0)
              await new Promise<void>(resolve => {
                setImmediate(resolve);
              });
            let image = '';
            if (m.image) {
              const data = this.unseal(
                await readFile(join(this.root, m.image)),
              );
              const mime = m.image.slice(m.image.lastIndexOf('.') + 1);
              image = `<p><img loading="lazy" src="data:image/${mime};base64,${data.toString('base64')}" alt="聊天图片"></p>`;
            } else if (m.hasImage)
              image = '<p><small>图片在网页端尚未下载或未能保存</small></p>';
            buffer += `<article class="message ${m.outgoing ? 'out' : ''}"><small>${escape(m.sender)} · ${escape(new Date(m.time).toLocaleString('zh-CN'))}</small><div>${escape(m.text)}</div>${image}${m.translation ? `<div class="translation">${escape(m.translation)}</div>` : ''}</article>`;
            if (buffer.length >= 65_536) {
              await append(handle, hash, buffer);
              buffer = '';
            }
          }
          await append(handle, hash, `${buffer}</body></html>`);
        } finally {
          await handle.close();
        }
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
      account.files[name] = hash.digest('hex');
      account.links.push(
        `<li><a href="${escape(encodeURIComponent(name))}">${escape(chatLabel)}</a> <small>${messages.length} 条消息</small></li>`,
      );
    }
    for (const [folder, account] of accounts) {
      const directory = join(target, folder, period);
      const indexHtml = page(
        '聊天记录目录',
        `<header><a href="../目录.html">← 账号目录</a><h1>${escape(account.name)}</h1><p>${escape(label)} · ${account.links.length} 个对话</p><small>文字、译文和图片均嵌入 HTML，可离线查看。</small></header><ul>${account.links.join('')}</ul>`,
      );
      this.write(join(directory, '目录.html'), indexHtml);
      if (selection !== 'all') {
        account.files['目录.html'] = digest(indexHtml);
        this.write(
          this.manifestPath(directory),
          this.seal(Buffer.from(JSON.stringify(account.files))),
        );
      }
      if (automatic && this.config.cleanOldExports) {
        try {
          await this.cleanExportFolder(target, folder, period, now);
        } catch (error) {
          // A valid new backup remains successful even if old files are locked.
          cleanupErrors.push(String(error));
        }
      }
      const periods = readdirSync(join(target, folder), { withFileTypes: true })
        .filter(
          entry =>
            entry.isDirectory() &&
            (entry.name === '全部聊天记录' ||
              /^\d{4}-\d{2}-\d{2}$/.test(entry.name)) &&
            existsSync(join(target, folder, entry.name, '目录.html')),
        )
        .map(entry => entry.name)
        .sort((a, b) => a.localeCompare(b));
      this.write(
        join(target, folder, '目录.html'),
        page(
          account.name,
          `<header><a href="../目录.html">← 全部账号</a><h1>${escape(account.name)}</h1></header><ul>${periods.map(day => `<li><a href="${encodeURIComponent(day)}/目录.html">${escape(day === '全部聊天记录' ? day : `截至 ${day} 的全部记录`)}</a></li>`).join('')}</ul>`,
        ),
      );
    }
    const folders = readdirSync(target, { withFileTypes: true }).filter(
      entry =>
        entry.isDirectory() &&
        /-(?:[\da-f]{8}|\d{6})$/.test(entry.name) &&
        existsSync(join(target, entry.name, '目录.html')),
    );
    this.write(
      join(target, '目录.html'),
      page(
        '聊天记录目录',
        `<header><h1>聊天记录目录</h1><p>按账号查看聊天记录</p><small>导出时间：${escape(new Date(now).toLocaleString('zh-CN'))}</small></header><ul>${folders.map(entry => `<li><a href="${encodeURIComponent(entry.name)}/目录.html">${escape(accounts.get(entry.name)?.name || entry.name)}</a></li>`).join('')}</ul>`,
      ),
    );
    this.error =
      cleanupErrors.length > 0
        ? `备份已完成，但旧导出备份清理失败：${cleanupErrors.join('；')}`
        : '';
    this.lastExport = new Date(now).toISOString();
    if (automatic) this.exported[selection] = revision;
    this.saveIndex();
    return join(target, '目录.html');
  }

  async catchUp(now = Date.now()) {
    if (
      !this.config.enabled ||
      !this.config.automatic ||
      !this.config.directory
    )
      return;
    this.load();
    this.prune(now);
    const d = new Date(now);
    const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    // A dated folder is a complete snapshot as of the latest scheduled day,
    // rather than a separate export for each historical message date.
    if (clock < this.config.time) d.setDate(d.getDate() - 1);
    const day = backupDay(d.getTime());
    if (
      Object.values(this.metas).some(meta => meta.day <= day) &&
      (this.exported[day] !== this.revision(day) ||
        !existsSync(join(this.config.directory, '目录.html')))
    )
      await this.export(day, true, now);
  }
}
