import { app, dialog, ipcMain, type BrowserWindow } from 'electron';
import {
  copyFile,
  mkdir,
  readFile,
  stat as fileStat,
  writeFile,
  unlink,
} from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BulkMedia } from '../../features/accountTools/config';

const mimeTypes: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  txt: 'text/plain',
};
export default function initBulkMedia(mainWindow: BrowserWindow) {
  const directory = join(app.getPath('userData'), 'bulk-media');
  const check = (event: Electron.IpcMainInvokeEvent) => {
    if (
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame
    )
      throw new Error('禁止访问附件');
  };
  ipcMain.handle('account-tools-library', event => {
    check(event);
    return readFile(join(__dirname, '../../wppconnect-wa.js'), 'utf8');
  });
  ipcMain.handle('account-tools-media-pick', async (event, type: string) => {
    check(event);
    const extensions =
      type === 'image' || type === 'caption'
        ? ['jpg', 'jpeg', 'png', 'webp', 'gif']
        : type === 'video' || type === 'gif'
          ? ['mp4', 'mov', 'webm']
          : type === 'audio'
            ? ['ogg', 'opus', 'mp3', 'm4a', 'wav']
            : type === 'document'
              ? ['*']
              : [];
    if (extensions.length === 0) throw new Error('无效附件类型');
    const result = await dialog.showOpenDialog(mainWindow, {
      title: type === 'gif' ? '选择要作为 GIF 发送的短视频' : '选择群发附件',
      properties: ['openFile'],
      filters: [{ name: '支持的附件', extensions }],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const source = result.filePaths[0];
    const stat = await fileStat(source);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 50 * 1024 * 1024)
      throw new Error('请选择 1 字节至 50 MB 的文件');
    const ext = extname(source).slice(1).toLowerCase();
    if (type !== 'document' && !extensions.includes(ext))
      throw new Error('文件类型不匹配');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const meta: BulkMedia = {
      id: randomUUID(),
      name: basename(source),
      mime: mimeTypes[ext] || 'application/octet-stream',
      size: stat.size,
    };
    const path = join(directory, meta.id);
    await copyFile(source, path);
    try {
      const copied = await fileStat(path);
      if (copied.size !== meta.size)
        throw new Error('附件已发生变化，请重新选择');
      await writeFile(`${path}.json`, JSON.stringify(meta), { mode: 0o600 });
    } catch (error) {
      await unlink(path).catch(() => {});
      throw error;
    }
    return meta;
  });
  const reads = new Map<string, Promise<string>>();
  ipcMain.handle('account-tools-media-read', (event, id: string) => {
    check(event);
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id))
      throw new Error('无效附件编号');
    const pending = reads.get(id);
    if (pending) return pending;
    const request = (async () => {
      const path = join(directory, id);
      const meta: BulkMedia = JSON.parse(
        await readFile(`${path}.json`, 'utf8'),
      );
      const info = await fileStat(path);
      if (info.size > 50 * 1024 * 1024) throw new Error('附件超过大小限制');
      if (!info.isFile() || info.size !== meta.size || meta.id !== id)
        throw new Error('附件已发生变化，请重新选择');
      return `data:${meta.mime};base64,${await readFile(path, 'base64')}`;
    })().finally(() => reads.delete(id));
    reads.set(id, request);
    return request;
  });
}
