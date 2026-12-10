import { app, ipcMain } from 'electron';
import { join } from 'node:path';
import GroupToolsFile from '../GroupToolsFile';
import {
  validateGroupState,
  type GroupToolsState,
} from '../../features/groups/types';

export default function initGroupTools(
  check: (event: Electron.IpcMainInvokeEvent) => void,
) {
  const path = join(app.getPath('userData'), 'group-tools.json');
  const file = new GroupToolsFile(path);
  let state: GroupToolsState | undefined;
  const load = () => {
    state ??= file.load();
    return structuredClone(state);
  };
  ipcMain.handle('group-tools-load', event => {
    check(event);
    return load();
  });
  ipcMain.handle('group-tools-save', (event, input: unknown) => {
    check(event);
    const next = validateGroupState(input);
    file.save(next);
    state = next;
    return true;
  });
}
