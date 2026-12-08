import type { DurableApplicationState } from './saveEnvelope';
import { decodeDurableApplicationState } from './persistence';
import { decode, encode, type BencodexValue } from 'chia-gaming-bencodex';

export const SESSION_DB_NAME = 'chia-gaming-session';
const SESSION_DB_VERSION = 5;
const APPLICATION_STATE_STORE_NAME = 'application-state';
const APPLICATION_STATE_RECORD_KEY = 'current';
const COORDINATION_STORE_NAME = 'coordination';
const COORDINATION_RECORD_KEY = 'authority';
const COORDINATION_SCHEMA = 'chia-gaming-storage-authority';
const COORDINATION_VERSION = 1;

export interface DurableStorageAuthority {
  ownerTabId: string;
  writeEpoch: bigint;
  resetEpoch: bigint;
}

interface CoordinationRecord extends DurableStorageAuthority {
  schema: typeof COORDINATION_SCHEMA;
  version: typeof COORDINATION_VERSION;
  resetStatus: 'active' | 'pending';
}

let afterNextAuthorityCheckForTests: (() => void) | null = null;
const OBFUSCATION_KEY = new Uint8Array([
  0x4a, 0x7f, 0x2c, 0x91, 0xd3, 0x56, 0xe8, 0x1b, 0xa0, 0x63, 0xf5, 0x38, 0xc4, 0x87, 0x0e, 0x6d,
]);
const SALT_LEN = 16;
const ARRAY_BUFFER_TAG = '\0arrayBuffer';
const NUMBER_TAG = '\0number';

export class InvalidApplicationStateError extends Error {
  constructor(cause: unknown) {
    super('Stored application state is malformed', { cause });
    this.name = 'InvalidApplicationStateError';
  }
}

export class StorageAuthorityLostError extends Error {
  readonly code = 'STORAGE_AUTHORITY_LOST';

  constructor() {
    super('Durable storage authority was lost to another owner or epoch');
    this.name = 'StorageAuthorityLostError';
  }
}

export class StorageAuthorityRequiredError extends Error {
  readonly code = 'STORAGE_AUTHORITY_REQUIRED';

  constructor() {
    super('Durable storage authority must be claimed before this mutation');
    this.name = 'StorageAuthorityRequiredError';
  }
}

export class PendingHardResetError extends Error {
  constructor() {
    super('A durable hard reset is pending');
    this.name = 'PendingHardResetError';
  }
}

export interface ClaimedStorageSnapshot {
  authority: DurableStorageAuthority;
  applicationState: DurableApplicationState | null;
  applicationStateError?: InvalidApplicationStateError;
}

function rc4Keystream(key: Uint8Array, length: number): Uint8Array {
  const state = new Uint8Array(256);
  for (let i = 0; i < state.length; i++) state[i] = i;
  let j = 0;
  for (let i = 0; i < state.length; i++) {
    j = (j + state[i] + key[i % key.length]) & 0xff;
    [state[i], state[j]] = [state[j], state[i]];
  }
  const stream = new Uint8Array(length);
  let i = 0;
  j = 0;
  for (let offset = 0; offset < length; offset++) {
    i = (i + 1) & 0xff;
    j = (j + state[i]) & 0xff;
    [state[i], state[j]] = [state[j], state[i]];
    stream[offset] = state[(state[i] + state[j]) & 0xff];
  }
  return stream;
}

function toBencodexValue(value: unknown): BencodexValue {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    typeof value === 'string' ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  if (typeof value === 'number') {
    return { [NUMBER_TAG]: String(value) };
  }
  if (value instanceof ArrayBuffer) {
    return { [ARRAY_BUFFER_TAG]: new Uint8Array(value) };
  }
  if (Array.isArray(value)) {
    return value.map(toBencodexValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, entry]) =>
        entry === undefined ? [] : [[key, toBencodexValue(entry)]],
      ),
    );
  }
  throw new Error(`Cannot encode session value of type ${typeof value}`);
}

function fromBencodexValue(value: BencodexValue): unknown {
  if (value instanceof Map) {
    if (value.size === 1 && value.has(NUMBER_TAG)) {
      const number = value.get(NUMBER_TAG);
      if (typeof number !== 'string') {
        throw new Error('Session record has an invalid number tag');
      }
      return Number(number);
    }
    if (value.size === 1 && value.has(ARRAY_BUFFER_TAG)) {
      const bytes = value.get(ARRAY_BUFFER_TAG);
      if (!(bytes instanceof Uint8Array)) {
        throw new Error('Session record has an invalid ArrayBuffer tag');
      }
      return bytes.buffer;
    }
    return Object.fromEntries(
      [...value.entries()].map(([key, entry]) => {
        if (typeof key !== 'string') {
          throw new Error('Session record contains a non-text key');
        }
        return [key, fromBencodexValue(entry)];
      }),
    );
  }
  if (Array.isArray(value)) {
    return value.map(fromBencodexValue);
  }
  return value;
}

function obfuscateRecord(record: unknown): Uint8Array {
  const plaintext = encode(toBencodexValue(record));
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const key = new Uint8Array(SALT_LEN + OBFUSCATION_KEY.length);
  key.set(salt);
  key.set(OBFUSCATION_KEY, SALT_LEN);
  const stream = rc4Keystream(key, plaintext.length);
  const masked = new Uint8Array(SALT_LEN + plaintext.length);
  masked.set(salt);
  for (let i = 0; i < plaintext.length; i++) {
    masked[SALT_LEN + i] = plaintext[i] ^ stream[i];
  }
  return masked;
}

/** @internal test-only: encode malformed nested aggregate fixtures without validating them. */
export function _encodeRawApplicationStateForTests(record: unknown): Uint8Array {
  return obfuscateRecord(record);
}

function deobfuscateRecord(masked: Uint8Array): unknown {
  if (masked.length < SALT_LEN) {
    throw new Error('Obfuscated session record is missing its salt');
  }
  const salt = masked.slice(0, SALT_LEN);
  const ciphertext = masked.slice(SALT_LEN);
  const key = new Uint8Array(SALT_LEN + OBFUSCATION_KEY.length);
  key.set(salt);
  key.set(OBFUSCATION_KEY, SALT_LEN);
  const stream = rc4Keystream(key, ciphertext.length);
  const plaintext = new Uint8Array(ciphertext.length);
  for (let i = 0; i < ciphertext.length; i++) {
    plaintext[i] = ciphertext[i] ^ stream[i];
  }
  return fromBencodexValue(decode(plaintext));
}

function decodeRawApplicationState(record: unknown): DurableApplicationState | null {
  if (record == null) return null;
  if (!(record instanceof Uint8Array)) {
    throw new InvalidApplicationStateError(
      new Error('Application state is not an obfuscated binary envelope'),
    );
  }
  try {
    const decoded = deobfuscateRecord(record);
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      Array.isArray(decoded) ||
      decoded instanceof Uint8Array
    ) {
      throw new Error('Obfuscated application state did not decode to an object');
    }
    return decodeDurableApplicationState(decoded).save;
  } catch (error) {
    throw new InvalidApplicationStateError(error);
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SESSION_DB_NAME, SESSION_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(COORDINATION_STORE_NAME)) {
        db.createObjectStore(COORDINATION_STORE_NAME);
      }
      for (const obsolete of ['session', 'wallet-reservations', 'rejections']) {
        if (db.objectStoreNames.contains(obsolete)) db.deleteObjectStore(obsolete);
      }
      if (!db.objectStoreNames.contains(APPLICATION_STATE_STORE_NAME)) {
        db.createObjectStore(APPLICATION_STATE_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open session database'));
    request.onblocked = () => reject(new Error('Session database open was blocked'));
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('Session transaction aborted'));
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('Session transaction failed'));
  });
}

function initialCoordinationRecord(): CoordinationRecord {
  return {
    schema: COORDINATION_SCHEMA,
    version: COORDINATION_VERSION,
    ownerTabId: '',
    writeEpoch: 0n,
    resetEpoch: 0n,
    resetStatus: 'active',
  };
}

function decodeCoordinationRecord(value: unknown): CoordinationRecord {
  if (value === undefined) return initialCoordinationRecord();
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 6
  ) {
    throw new Error('Stored coordination authority is malformed');
  }
  const record = value as Partial<CoordinationRecord>;
  if (
    record.schema !== COORDINATION_SCHEMA ||
    record.version !== COORDINATION_VERSION ||
    typeof record.ownerTabId !== 'string' ||
    typeof record.writeEpoch !== 'bigint' ||
    record.writeEpoch < 0n ||
    typeof record.resetEpoch !== 'bigint' ||
    record.resetEpoch < 0n ||
    (record.resetStatus !== 'active' && record.resetStatus !== 'pending')
  ) {
    throw new Error('Stored coordination authority is malformed');
  }
  return record as CoordinationRecord;
}

function requestResult<T>(request: IDBRequest<T>, failure: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error(failure));
  });
}

async function readCoordinationRecord(transaction: IDBTransaction): Promise<CoordinationRecord> {
  return decodeCoordinationRecord(
    await requestResult(
      transaction.objectStore(COORDINATION_STORE_NAME).get(COORDINATION_RECORD_KEY),
      'Failed to read storage coordination authority',
    ),
  );
}

function authorityMatches(
  record: CoordinationRecord,
  authority: DurableStorageAuthority,
  resetStatus: CoordinationRecord['resetStatus'] = 'active',
): boolean {
  return (
    record.ownerTabId === authority.ownerTabId &&
    record.writeEpoch === authority.writeEpoch &&
    record.resetEpoch === authority.resetEpoch &&
    record.resetStatus === resetStatus
  );
}

function storageStepError(step: string, cause: unknown): Error {
  const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
  return new Error(`IndexedDB ${step}: ${detail}`, { cause });
}

function mutateAfterReadingAuthority<T>(
  transaction: IDBTransaction,
  operation: string,
  mutate: (record: CoordinationRecord, store: IDBObjectStore) => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let result: T;
    let failure: Error | undefined;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () =>
      reject(
        failure ??
          storageStepError(
            `${operation} commit`,
            transaction.error ?? new Error('Transaction aborted'),
          ),
      );

    let store: IDBObjectStore;
    let request: IDBRequest;
    try {
      store = transaction.objectStore(COORDINATION_STORE_NAME);
      request = store.get(COORDINATION_RECORD_KEY);
    } catch (error) {
      reject(storageStepError(`${operation} authority read`, error));
      return;
    }
    request.onerror = () => {
      failure = storageStepError(`${operation} authority read`, request.error);
    };
    request.onsuccess = () => {
      // Queue dependent requests while IndexedDB is dispatching this event.
      // The authority check and change must happen in the same transaction.
      try {
        result = mutate(decodeCoordinationRecord(request.result), store);
      } catch (error) {
        failure =
          error instanceof StorageAuthorityLostError || error instanceof PendingHardResetError
            ? error
            : storageStepError(`${operation} after authority read`, error);
        try {
          transaction.abort();
        } catch {
          // Preserve the original failure if the transaction is already closed.
          reject(failure);
        }
      }
    };
  });
}

async function claimAndReadDurableStorageRaw(ownerTabId: string): Promise<ClaimedStorageSnapshot> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('IndexedDB is unavailable; durable storage authority cannot be claimed');
  }
  const db = await openDatabase();
  try {
    const transaction = db.transaction(
      [COORDINATION_STORE_NAME, APPLICATION_STATE_STORE_NAME],
      'readwrite',
    );
    const applicationStateRead = requestResult(
      transaction.objectStore(APPLICATION_STATE_STORE_NAME).get(APPLICATION_STATE_RECORD_KEY),
      'Failed to read application state while claiming storage authority',
    );
    const claim = mutateAfterReadingAuthority(transaction, 'claim storage', (current, store) => {
      if (current.resetStatus === 'pending') throw new PendingHardResetError();
      const claimed: CoordinationRecord = {
        ...current,
        ownerTabId,
        writeEpoch: current.writeEpoch + 1n,
        resetStatus: 'active',
      };
      store.put(claimed, COORDINATION_RECORD_KEY);
      return claimed;
    });
    const [claimed, applicationStateRaw] = await Promise.all([claim, applicationStateRead]);
    const authority = {
      ownerTabId,
      writeEpoch: claimed.writeEpoch,
      resetEpoch: claimed.resetEpoch,
    };
    let applicationState: DurableApplicationState | null = null;
    let applicationStateError: InvalidApplicationStateError | undefined;
    try {
      applicationState = decodeRawApplicationState(applicationStateRaw);
    } catch (error) {
      if (!(error instanceof InvalidApplicationStateError)) throw error;
      applicationStateError = error;
    }
    return {
      authority,
      applicationState,
      ...(applicationStateError ? { applicationStateError } : {}),
    };
  } finally {
    db.close();
  }
}

async function beginDurableHardResetRaw(ownerTabId: string): Promise<DurableStorageAuthority> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('IndexedDB is unavailable; hard reset cannot be durably fenced');
  }
  const db = await openDatabase();
  try {
    const transaction = db.transaction(COORDINATION_STORE_NAME, 'readwrite');
    const reset = await mutateAfterReadingAuthority(
      transaction,
      'begin hard reset',
      (current, store) => {
        const pending: CoordinationRecord = {
          ...current,
          ownerTabId,
          writeEpoch: current.writeEpoch + 1n,
          resetEpoch: current.resetEpoch + 1n,
          resetStatus: 'pending',
        };
        store.put(pending, COORDINATION_RECORD_KEY);
        return pending;
      },
    );
    return {
      ownerTabId,
      writeEpoch: reset.writeEpoch,
      resetEpoch: reset.resetEpoch,
    };
  } finally {
    db.close();
  }
}

async function validatePendingHardResetAuthority(
  authority: DurableStorageAuthority,
): Promise<void> {
  const db = await openDatabase();
  try {
    const transaction = db.transaction(COORDINATION_STORE_NAME, 'readonly');
    const [record] = await Promise.all([
      readCoordinationRecord(transaction),
      transactionComplete(transaction),
    ]);
    if (!authorityMatches(record, authority, 'pending')) {
      throw new StorageAuthorityLostError();
    }
  } finally {
    db.close();
  }
}

/** @internal test-only: run once after authority validation, before mutation commit. */
export function _afterNextStorageAuthorityCheckForTests(callback: () => void): void {
  afterNextAuthorityCheckForTests = callback;
}

export async function readApplicationState(): Promise<DurableApplicationState | null> {
  if (typeof indexedDB === 'undefined') return null;
  const db = await openDatabase();
  try {
    const transaction = db.transaction(APPLICATION_STATE_STORE_NAME, 'readonly');
    const request = transaction
      .objectStore(APPLICATION_STATE_STORE_NAME)
      .get(APPLICATION_STATE_RECORD_KEY);
    const [record] = await Promise.all([
      requestResult(request, 'Failed to read application state'),
      transactionComplete(transaction),
    ]);
    return decodeRawApplicationState(record);
  } finally {
    db.close();
  }
}

export async function inspectApplicationState(): Promise<{
  applicationState: DurableApplicationState | null;
  applicationStateError?: InvalidApplicationStateError;
}> {
  try {
    return { applicationState: await readApplicationState() };
  } catch (error) {
    if (!(error instanceof InvalidApplicationStateError)) throw error;
    return { applicationState: null, applicationStateError: error };
  }
}

async function writeApplicationStateRaw(
  record: DurableApplicationState,
  authority: DurableStorageAuthority,
): Promise<void> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('IndexedDB is unavailable; application state remains dirty');
  }
  const snapshot = decodeDurableApplicationState(structuredClone(record)).save;
  const encoded = obfuscateRecord(snapshot);
  const db = await openDatabase().catch((error) => {
    throw storageStepError('checkpoint open', error);
  });
  try {
    const transaction = db.transaction(
      [COORDINATION_STORE_NAME, APPLICATION_STATE_STORE_NAME],
      'readwrite',
    );
    await mutateAfterReadingAuthority(transaction, 'checkpoint', (current) => {
      if (!authorityMatches(current, authority)) throw new StorageAuthorityLostError();
      const afterAuthorityCheck = afterNextAuthorityCheckForTests;
      afterNextAuthorityCheckForTests = null;
      afterAuthorityCheck?.();
      transaction
        .objectStore(APPLICATION_STATE_STORE_NAME)
        .put(encoded, APPLICATION_STATE_RECORD_KEY);
    });
  } finally {
    db.close();
  }
}

/** Stateless transaction port consumed only by StorageRepository. */
export const indexedDbStoragePort = {
  claimAndRead: claimAndReadDurableStorageRaw,
  beginHardReset: beginDurableHardResetRaw,
  validatePendingHardReset: validatePendingHardResetAuthority,
  writeApplicationState: writeApplicationStateRaw,
};
