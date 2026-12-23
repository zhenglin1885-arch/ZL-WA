import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('privileged local bulk attachments', () => {
  let root: string;
  let handlers: Record<string, any>;
  let event: any;
  let open: jest.Mock;
  beforeEach(() => {
    jest.resetModules();
    root = mkdtempSync(join(tmpdir(), 'zl-bulk-'));
    handlers = {};
    const mainWindow = { webContents: { mainFrame: {} } };
    event = {
      sender: mainWindow.webContents,
      senderFrame: mainWindow.webContents.mainFrame,
    };
    open = jest.fn().mockResolvedValue({ canceled: true, filePaths: [] });
    jest.doMock('electron', () => ({
      app: { getPath: () => root },
      dialog: { showOpenDialog: open },
      ipcMain: {
        handle: (name: string, fn: any) => {
          handlers[name] = fn;
        },
      },
    }));
    require('../src/electron/ipc-api/bulkMedia').default(mainWindow);
  });
  afterEach(() => {
    jest.dontMock('electron');
    rmSync(root, { recursive: true, force: true });
  });
  it('copies only a file explicitly chosen through the native file picker and reads by opaque ID', async () => {
    const source = join(root, 'picked.png');
    writeFileSync(source, Buffer.from([1, 2, 3]));
    open.mockResolvedValue({ canceled: false, filePaths: [source] });
    const media = await handlers['account-tools-media-pick'](event, 'image');
    expect(media).toMatchObject({
      name: 'picked.png',
      mime: 'image/png',
      size: 3,
    });
    const pending = handlers['account-tools-media-read'](event, media.id);
    expect(handlers['account-tools-media-read'](event, media.id)).toBe(pending);
    expect(await pending).toBe('data:image/png;base64,AQID');
    expect(readFileSync(join(root, 'bulk-media', media.id))).toEqual(
      Buffer.from([1, 2, 3]),
    );
    writeFileSync(join(root, 'bulk-media', media.id), 'different size');
    await expect(
      handlers['account-tools-media-read'](event, media.id),
    ).rejects.toThrow('变化');
    expect(() =>
      handlers['account-tools-media-read'](event, '../../secret'),
    ).toThrow('无效');
  });
  it.each([
    ['MP4', 'video/mp4'],
    ['mov', 'video/quicktime'],
    ['webm', 'video/webm'],
  ])(
    'retains the original video MIME and bytes for GIF mode (%s)',
    async (ext, mime) => {
      const source = join(root, `clip.${ext}`);
      writeFileSync(source, Buffer.from([1, 2, 3]));
      open.mockResolvedValue({ canceled: false, filePaths: [source] });
      const media = await handlers['account-tools-media-pick'](event, 'gif');
      expect(media).toMatchObject({ name: `clip.${ext}`, mime, size: 3 });
      expect(await handlers['account-tools-media-read'](event, media.id)).toBe(
        `data:${mime};base64,AQID`,
      );
    },
  );
  it('rejects image input in the short video picker', async () => {
    const source = join(root, 'picture.png');
    writeFileSync(source, 'image');
    open.mockResolvedValue({ canceled: false, filePaths: [source] });
    await expect(
      handlers['account-tools-media-pick'](event, 'gif'),
    ).rejects.toThrow('类型');
  });
  it('rejects wrong media types and denies guest/subframe access to file and library handlers', async () => {
    const source = join(root, 'script.exe');
    writeFileSync(source, 'binary');
    open.mockResolvedValue({ canceled: false, filePaths: [source] });
    await expect(
      handlers['account-tools-media-pick'](event, 'image'),
    ).rejects.toThrow('类型');
    event.senderFrame = {};
    await expect(
      handlers['account-tools-media-pick'](event, 'document'),
    ).rejects.toThrow('禁止');
    expect(() => handlers['account-tools-media-read'](event, 'bad')).toThrow(
      '禁止',
    );
    expect(() => handlers['account-tools-library'](event)).toThrow('禁止');
  });
});
