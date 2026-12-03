import type * as ServiceHelpersModule from '../../src/helpers/service-helpers';

jest.mock('fs-extra', () => ({
  pathExistsSync: jest.fn(),
  readJsonSync: jest.fn(),
  readdirSync: jest.fn(),
  removeSync: jest.fn(),
  remove: jest.fn(),
  writeJsonSync: jest.fn(),
}));

jest.mock('../../src/environment-remote', () => ({
  userDataPath: jest.fn((...segments: string[]) => segments.join('/')),
  sessionDataPath: jest.fn((...segments: string[]) =>
    ['browser', ...segments].join('/'),
  ),
}));

const mockPreloadSafeDebug = () => jest.fn();

jest.mock('../../src/preload-safe-debug', () => mockPreloadSafeDebug);

const fsExtra = jest.requireMock('fs-extra') as typeof import('fs-extra');
const {
  cleanupPendingServicePartitionDirectories,
  cleanupDeletedServicePartition,
  getServicePartitionsDirectory,
  removeServicePartitionDirectory,
} = jest.requireActual(
  '../../src/helpers/service-helpers',
) as typeof ServiceHelpersModule;

const mockedPathExistsSync = jest.mocked(fsExtra.pathExistsSync);
const mockedReadJsonSync = jest.mocked(fsExtra.readJsonSync);
const mockedRemoveSync = jest.mocked(fsExtra.removeSync);
const mockedWriteJsonSync = jest.mocked(fsExtra.writeJsonSync);

const pendingRemovalsFile = 'pending-service-partition-removals.json';

describe('service_helpers', () => {
  beforeEach(() => {
    jest.mocked(fsExtra.remove).mockReset();
    mockedPathExistsSync.mockReset();
    mockedReadJsonSync.mockReset();
    mockedRemoveSync.mockReset();
    mockedWriteJsonSync.mockReset();
    mockedPathExistsSync.mockReturnValue(false);
  });

  it('does not remove files before Chromium storage cleanup finishes', async () => {
    let finish!: () => void;
    const clear = new Promise<void>(resolve => {
      finish = resolve;
    });
    const cleanup = cleanupDeletedServicePartition('deleted', () => clear);
    expect(mockedWriteJsonSync).toHaveBeenCalledWith(pendingRemovalsFile, [
      'service-deleted',
    ]);
    expect(fsExtra.remove).not.toHaveBeenCalled();
    finish();
    await cleanup;
    expect(fsExtra.remove).toHaveBeenCalledWith(
      'browser/Partitions/service-deleted',
    );
    expect(mockedRemoveSync).not.toHaveBeenCalledWith(
      'browser/Partitions/service-deleted',
    );
  });

  it('preserves other accounts queued for cleanup after a successful deletion', async () => {
    mockedPathExistsSync.mockReturnValue(true);
    mockedReadJsonSync.mockReturnValue(['service-deleted', 'service-other']);
    await cleanupDeletedServicePartition('deleted', async () => {});
    expect(mockedWriteJsonSync).toHaveBeenLastCalledWith(pendingRemovalsFile, [
      'service-other',
    ]);
    expect(fsExtra.remove).toHaveBeenCalledTimes(1);
    expect(fsExtra.remove).toHaveBeenCalledWith(
      'browser/Partitions/service-deleted',
    );
  });

  it('keeps the restart retry marker when Chromium cleanup fails', async () => {
    await cleanupDeletedServicePartition('deleted', async () => {
      throw new Error('closing');
    });
    expect(fsExtra.remove).not.toHaveBeenCalled();
    expect(mockedWriteJsonSync).toHaveBeenCalledWith(pendingRemovalsFile, [
      'service-deleted',
    ]);
    expect(mockedRemoveSync).not.toHaveBeenCalled();
  });

  it('keeps the restart retry marker when files are locked', async () => {
    jest.mocked(fsExtra.remove).mockImplementationOnce(async () => {
      throw new Error('locked');
    });
    await cleanupDeletedServicePartition('deleted', async () => {});
    expect(mockedRemoveSync).not.toHaveBeenCalled();
    expect(mockedWriteJsonSync).toHaveBeenCalledWith(pendingRemovalsFile, [
      'service-deleted',
    ]);
  });

  it('builds paths inside the Partitions directory', () => {
    expect(getServicePartitionsDirectory('service-id', 'Cache')).toBe(
      'browser/Partitions/service-id/Cache',
    );
  });

  it('removes a service partition immediately when it is not locked', () => {
    removeServicePartitionDirectory('abc123', true);

    expect(mockedRemoveSync).toHaveBeenCalledWith(
      'browser/Partitions/service-abc123',
    );
    expect(mockedWriteJsonSync).not.toHaveBeenCalled();
  });

  it('defers removal when Chromium still has files in use', () => {
    const lockedError = Object.assign(new Error('Partition is locked'), {
      code: 'EBUSY',
    });
    mockedRemoveSync.mockImplementationOnce(() => {
      throw lockedError;
    });

    removeServicePartitionDirectory('abc123', true);

    expect(mockedRemoveSync).toHaveBeenCalledWith(
      'browser/Partitions/service-abc123',
    );
    expect(mockedWriteJsonSync).toHaveBeenCalledWith(pendingRemovalsFile, [
      'service-abc123',
    ]);
  });

  it('preserves existing deferred removals when another partition is locked', () => {
    const lockedError = Object.assign(new Error('Partition is locked'), {
      code: 'EPERM',
    });
    mockedPathExistsSync.mockReturnValue(true);
    mockedReadJsonSync.mockReturnValue(['service-existing']);
    mockedRemoveSync.mockImplementationOnce(() => {
      throw lockedError;
    });

    removeServicePartitionDirectory('abc123', true);

    expect(mockedWriteJsonSync).toHaveBeenCalledWith(pendingRemovalsFile, [
      'service-existing',
      'service-abc123',
    ]);
  });

  it('does not defer errors unrelated to file locks', () => {
    const invalidPathError = Object.assign(new Error('Invalid path'), {
      code: 'EINVAL',
    });
    mockedRemoveSync.mockImplementationOnce(() => {
      throw invalidPathError;
    });

    removeServicePartitionDirectory('abc123', true);

    expect(mockedWriteJsonSync).not.toHaveBeenCalled();
  });

  it('removes deferred partitions on the next startup', () => {
    mockedPathExistsSync.mockReturnValue(true);
    mockedReadJsonSync.mockReturnValue(['service-abc123']);

    cleanupPendingServicePartitionDirectories();

    expect(mockedRemoveSync).toHaveBeenNthCalledWith(
      1,
      'browser/Partitions/service-abc123',
    );
    expect(mockedRemoveSync).toHaveBeenNthCalledWith(2, pendingRemovalsFile);
    expect(mockedWriteJsonSync).not.toHaveBeenCalled();
  });

  it('keeps a deferred partition queued if startup cleanup still cannot remove it', () => {
    const lockedError = Object.assign(new Error('Partition is still locked'), {
      code: 'EBUSY',
    });
    mockedPathExistsSync.mockReturnValue(true);
    mockedReadJsonSync.mockReturnValue(['service-abc123']);
    mockedRemoveSync.mockImplementationOnce(() => {
      throw lockedError;
    });

    cleanupPendingServicePartitionDirectories();

    expect(mockedWriteJsonSync).toHaveBeenCalledWith(pendingRemovalsFile, [
      'service-abc123',
    ]);
  });
});
