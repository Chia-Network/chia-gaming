import 'fake-indexeddb/auto';
import {
  SESSION_DB_NAME,
  StorageAuthorityLostError,
  indexedDbStoragePort,
  readApplicationState,
} from '../session/indexedDb';
import { activeSave } from './session_save_envelope.fixtures';

function openDatabase(version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SESSION_DB_NAME, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

describe('application-state IndexedDB boundary', () => {
  beforeEach(
    () =>
      new Promise<void>((resolve) => {
        const request = indexedDB.deleteDatabase(SESSION_DB_NAME);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
        request.onblocked = () => resolve();
      }),
  );

  it('upgrades to exactly coordination and application-state without migration', async () => {
    const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(SESSION_DB_NAME, 4);
      request.onupgradeneeded = () => {
        for (const name of ['session', 'wallet-reservations', 'rejections']) {
          request.result.createObjectStore(name);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    legacy.close();

    await indexedDbStoragePort.claimAndRead('owner');
    const current = await openDatabase();
    expect([...current.objectStoreNames].sort()).toEqual(['application-state', 'coordination']);
    current.close();
  });

  it('claims coordination and one aggregate generation atomically', async () => {
    const first = await indexedDbStoragePort.claimAndRead('first');
    const state = activeSave();
    await indexedDbStoragePort.writeApplicationState(state, first.authority);

    const second = await indexedDbStoragePort.claimAndRead('second');
    expect(second.applicationState).toEqual(state);
    await expect(
      indexedDbStoragePort.writeApplicationState(
        activeSave({ pairingToken: 'stale' }),
        first.authority,
      ),
    ).rejects.toBeInstanceOf(StorageAuthorityLostError);
    expect(await readApplicationState()).toEqual(state);
  });

  it('queues dependent writes during the authority request event', async () => {
    const { authority } = await indexedDbStoragePort.claimAndRead('owner');
    const state = activeSave();
    const get = IDBObjectStore.prototype.get;
    const put = IDBObjectStore.prototype.put;
    let authorityEvent: Event | undefined;
    const readSpy = jest.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      key,
    ) {
      const request = get.call(this, key);
      if (this.name === 'coordination') {
        request.addEventListener('success', (event) => (authorityEvent = event), { capture: true });
      }
      return request;
    });
    const writeSpy = jest.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key,
    ) {
      expect(authorityEvent?.eventPhase).toBe(Event.AT_TARGET);
      return put.call(this, value, key);
    });
    try {
      await indexedDbStoragePort.writeApplicationState(state, authority);
      expect((await indexedDbStoragePort.claimAndRead('next owner')).applicationState).toEqual(
        state,
      );
      const pending = await indexedDbStoragePort.beginHardReset('next owner');
      await indexedDbStoragePort.validatePendingHardReset(pending);
      expect(writeSpy).toHaveBeenCalledTimes(3);
    } finally {
      writeSpy.mockRestore();
      readSpy.mockRestore();
    }
    expect(await readApplicationState()).toEqual(state);
  });

  it('reports the checkpoint step and preserves the original IndexedDB error', async () => {
    const { authority } = await indexedDbStoragePort.claimAndRead('owner');
    const state = activeSave();
    const failure = new DOMException(
      'Transaction is already committing or done.',
      'InvalidStateError',
    );
    const writeSpy = jest.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw failure;
    });
    try {
      await expect(
        indexedDbStoragePort.writeApplicationState(state, authority),
      ).rejects.toMatchObject({
        message:
          'IndexedDB checkpoint after authority read: InvalidStateError: Transaction is already committing or done.',
        cause: failure,
      });
    } finally {
      writeSpy.mockRestore();
    }
    expect(await readApplicationState()).toBeNull();
    await indexedDbStoragePort.writeApplicationState(state, authority);
    expect(await readApplicationState()).toEqual(state);
  });

  it('reports one aggregate corruption error without salvaging nested state', async () => {
    const claim = await indexedDbStoragePort.claimAndRead('writer');
    const state = activeSave();
    state.rejectionTransports = [
      {
        kind: 'outbound-reject',
        peerId: 'peer',
        sessionId: 'not-hex',
        messageNumber: 1n,
        remoteNumber: 0n,
        unackedMessages: [],
        createdAt: 1,
      },
    ];
    await expect(
      indexedDbStoragePort.writeApplicationState(state, claim.authority),
    ).rejects.toThrow();
    expect(await readApplicationState()).toBeNull();
  });
});
