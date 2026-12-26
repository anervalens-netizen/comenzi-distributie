import { constants, closeSync, createReadStream, fstatSync, fsyncSync, lstatSync, openSync,
  readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { BUSINESS_PROJECTION_VERSION } from './business-projection-contract';
import type { BusinessDatabaseKey } from './business-runtime';

export type ProjectionComponent = {
  key: BusinessDatabaseKey; version: string; path: string; bytes: number; sha256: string;
};

// This is a same-boot memo inside the existing private, same-UID cache. It is
// neither an authenticity signature nor permission to reuse a database snapshot.
const validatorVersion = 'sha256-sqlite-quick-check-v1';
const memoFormat = 'comenzi-pg-component-verification-v1';
const memoName = 'verification.json';
const metadataLimit = 16 * 1024;
const dataLimit = BigInt(64 * 1024 ** 3);
const identityFields = ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'size', 'mtimeNs', 'ctimeNs'] as const;
const directoryFields = ['dev', 'ino', 'mode', 'uid', 'gid'] as const;
type Identity = Record<typeof identityFields[number], string>;
type OpenFile = {fd: number; identity: Identity};
type Directory = {fd: number; path: string; anchor: string; identity: Identity};
type Pair = {directory: Directory; data: OpenFile; receipt: OpenFile; receiptSha256: string;
  component: ProjectionComponent; path: string};

function identity(stat: BigIntStats): Identity {
  return Object.fromEntries(identityFields.map(key => [key, String(stat[key])])) as Identity;
}
function sameIdentity(expected: Identity, value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === identityFields.length
    && identityFields.every(key => (value as Identity)[key] === expected[key]);
}
function owner(): bigint {
  if (!process.getuid) throw Error('Reporting component ownership is unavailable');
  return BigInt(process.getuid());
}
function componentPath(path: string) {
  if (path !== resolve(path) || path !== join(dirname(path), 'data.sqlite')) {
    throw Error('Invalid reporting component path');
  }
}
function privateDirectory(path: string): Directory {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, {bigint: true});
    if (!stat.isDirectory() || stat.uid !== owner() || (stat.mode & BigInt(0o7777)) !== BigInt(0o700)) {
      throw Error('Reporting component directory must be private');
    }
    const value = {fd, path, anchor: process.platform === 'linux' ? '/proc/self/fd/' + fd : path, identity: identity(stat)};
    assertDirectory(value);
    return value;
  } catch (error) { closeSync(fd); throw error; }
}
function assertDirectory(directory: Directory) {
  const descriptor = fstatSync(directory.fd, {bigint: true});
  const entry = lstatSync(directory.path, {bigint: true});
  // Publishing the memo changes directory times, but must not change its inode,
  // ownership, permissions or relationship to the caller's canonical path.
  for (const stat of [descriptor, entry]) {
    if (!stat.isDirectory() || directoryFields.some(key => String(stat[key]) !== directory.identity[key])) {
      throw Error('Reporting component directory changed');
    }
  }
}
function openFile(path: string, maximum: bigint, minimum = BigInt(1)): OpenFile {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return {fd, identity: checkedFileIdentity(fstatSync(fd, {bigint: true}), maximum, minimum)};
  } catch (error) { closeSync(fd); throw error; }
}
function checkedFileIdentity(stat: BigIntStats, maximum: bigint, minimum = BigInt(1), links = BigInt(1)): Identity {
  if (!stat.isFile() || stat.nlink !== links || stat.uid !== owner()
    || (stat.mode & BigInt(0o7777)) !== BigInt(0o400) || stat.size < minimum || stat.size > maximum) {
    throw Error('Invalid reporting component file');
  }
  return identity(stat);
}
function assertFile(file: OpenFile, path: string) {
  if (!sameIdentity(file.identity, identity(fstatSync(file.fd, {bigint: true})))
    || !sameIdentity(file.identity, identity(lstatSync(path, {bigint: true})))) {
    throw Error('Reporting component file changed');
  }
}
function noJournal(directory: Directory) {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    try { lstatSync(join(directory.anchor, 'data.sqlite' + suffix)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    throw Error('Published reporting component has a journal');
  }
}
function boundedBytes(file: OpenFile): Uint8Array {
  const buffer = Buffer.alloc(metadataLimit + 1);
  let bytes = 0;
  for (;;) {
    const count = readSync(file.fd, buffer, bytes, buffer.length - bytes, bytes);
    bytes += count;
    if (bytes > metadataLimit) throw Error('Reporting component metadata exceeds its bound');
    if (count === 0) break;
  }
  return buffer.subarray(0, bytes);
}
function assertPair(pair: Pair) {
  assertDirectory(pair.directory);
  assertFile(pair.data, join(pair.directory.anchor, 'data.sqlite'));
  assertFile(pair.receipt, join(pair.directory.anchor, 'receipt.json'));
  noJournal(pair.directory);
}
function closePair(pair: Pair) {
  closeSync(pair.receipt.fd); closeSync(pair.data.fd); closeSync(pair.directory.fd);
}
function openPair(path: string, key: BusinessDatabaseKey, version: string, declaredPath = path): Pair {
  componentPath(path); componentPath(declaredPath);
  if (!/^[a-f0-9]{64}$/.test(version)) {
    throw Error('Invalid reporting component identity');
  }
  const directory = privateDirectory(dirname(path));
  let data: OpenFile | undefined, receipt: OpenFile | undefined;
  try {
    data = openFile(join(directory.anchor, 'data.sqlite'), dataLimit);
    receipt = openFile(join(directory.anchor, 'receipt.json'), BigInt(metadataLimit));
    const bytes = boundedBytes(receipt);
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (value.format !== BUSINESS_PROJECTION_VERSION || value.key !== key || value.version !== version
      || value.path !== declaredPath || !Number.isSafeInteger(value.bytes) || value.bytes < 1
      || String(value.bytes) !== data.identity.size || !/^[a-f0-9]{64}$/.test(value.sha256)) {
      throw Error('Invalid reporting component receipt');
    }
    const pair = {directory, data, receipt, receiptSha256: createHash('sha256').update(bytes).digest('hex'), path,
      component: {key, version, path: declaredPath, bytes: value.bytes, sha256: value.sha256}};
    assertPair(pair);
    return pair;
  } catch (error) { if (receipt) closeSync(receipt.fd); if (data) closeSync(data.fd); closeSync(directory.fd); throw error; }
}
function bootIdentity(): string | null {
  if (process.platform !== 'linux') return null;
  try {
    const value = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value) ? value : null;
  } catch { return null; }
}
const boot = bootIdentity();
function memoMatches(pair: Pair): boolean {
  if (!boot) return false;
  let fd: number;
  const path = join(pair.directory.anchor, memoName);
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  try {
    const opened = fstatSync(fd, {bigint: true});
    // Atomic republishing can unlink the opened memo before this first fstat.
    // Only that optional descriptor may have zero links; its shape stays strict.
    const unlinked = opened.nlink === BigInt(0);
    const file = {fd, identity: checkedFileIdentity(opened, BigInt(metadataLimit), BigInt(0),
      unlinked ? BigInt(0) : BigInt(1))};
    const bytes = unlinked ? undefined : boundedBytes(file);
    let entry: BigIntStats;
    try { entry = lstatSync(path, {bigint: true}); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    const current = checkedFileIdentity(entry, BigInt(metadataLimit), BigInt(0));
    // A second verifier can atomically republish or remove this optional memo.
    // Discard a raced memo and fully verify; the data/receipt fences stay strict.
    if (bytes === undefined || !sameIdentity(file.identity, identity(fstatSync(file.fd, {bigint: true})))
      || !sameIdentity(file.identity, current)) return false;
    let value;
    try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { return false; }
    return value?.format === memoFormat && value.validator === validatorVersion && value.boot === boot
      && value.receiptSha256 === pair.receiptSha256
      && sameIdentity(pair.data.identity, value.data) && sameIdentity(pair.receipt.identity, value.receipt);
  } finally { closeSync(fd); }
}
// SQLite may scan several GiB. Keep a single thread only while this projection
// needs integrity checks. No request context, credentials or runtime arguments.
const integrityModule = new URL('data:text/javascript,' + encodeURIComponent(`
  import { DatabaseSync } from 'node:sqlite';
  import { parentPort } from 'node:worker_threads';
  parentPort.on('message', path => {
    const database = new DatabaseSync(path, {readOnly: true});
    try {
      if (database.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('SQLite integrity failed');
    } finally { database.close(); }
    parentPort.postMessage(true);
  });
`));

export class ProjectionChecks {
  #worker?: Worker;
  #pending?: (passed: boolean) => void;
  #closed = false;

  async check(path: string) {
    if (this.#closed || this.#pending) throw Error('Reporting component checker unavailable');
    if (!this.#worker) {
      this.#worker = new Worker(integrityModule, {env: {}, execArgv: []});
      this.#worker.on('message', passed => this.#pending?.(passed === true));
      // Wait for exit even on error before releasing the anchored descriptor.
      this.#worker.once('error', () => { this.#closed = true; });
      this.#worker.once('exit', () => { this.#closed = true; this.#pending?.(false); });
    }
    const worker = this.#worker;
    try {
      const passed = await new Promise<boolean>(resolve => {
        this.#pending = resolve;
        worker.postMessage(path);
      });
      if (!passed || this.#closed) throw Error('Reporting component integrity failed');
    } finally { this.#pending = undefined; }
  }

  async close() {
    this.#closed = true;
    await this.#worker?.terminate();
  }
}

async function fullVerification(data: OpenFile, directory: Directory, checks?: ProjectionChecks): Promise<string> {
  const path = join(directory.anchor, 'data.sqlite');
  const validate = () => { assertDirectory(directory); assertFile(data, path); noJournal(directory); };
  validate();
  async function digest() {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of createReadStream(path, {fd: data.fd, autoClose: false, start: 0,
      end: Number(data.identity.size) - 1, highWaterMark: 1024 * 1024})) {
      hash.update(chunk); bytes += chunk.length;
    }
    if (String(bytes) !== data.identity.size) throw Error('Reporting component read was incomplete');
    validate();
    return hash.digest('hex');
  }
  // Both independent scans must finish before the directory and file can
  // close, even on failure. Revalidate each scan and the final joined result.
  const scanner = checks ?? new ProjectionChecks();
  try {
    const [sha, integrity] = await Promise.allSettled([digest(), scanner.check(path).then(validate)]);
    if (sha.status === 'rejected') throw sha.reason;
    if (integrity.status === 'rejected') throw integrity.reason;
    validate();
    return sha.value;
  } finally { if (!checks) await scanner.close(); }
}
function publishMemo(pair: Pair) {
  if (!boot) return;
  assertPair(pair);
  const temporary = join(pair.directory.anchor, '.verification-' + randomUUID());
  let created = false;
  try {
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
    created = true;
    try {
      writeFileSync(fd, JSON.stringify({format: memoFormat, validator: validatorVersion, boot,
        data: pair.data.identity, receipt: pair.receipt.identity, receiptSha256: pair.receiptSha256}));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    assertPair(pair);
    renameSync(temporary, join(pair.directory.anchor, memoName));
    created = false;
    fsyncSync(pair.directory.fd);
    assertPair(pair);
  } finally { if (created) rmSync(temporary, {force: true}); }
}

/** Reuse only the exact verified pair in this boot; legacy cache verifies once. */
export async function readVerifiedProjectionComponent(path: string, key: BusinessDatabaseKey,
  version: string, checks?: ProjectionChecks): Promise<ProjectionComponent | undefined> {
  try { lstatSync(dirname(path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  const pair = openPair(path, key, version);
  try {
    if (!memoMatches(pair)) {
      if (await fullVerification(pair.data, pair.directory, checks) !== pair.component.sha256) {
        throw Error('Reporting component checksum differs');
      }
      assertPair(pair);
      publishMemo(pair);
    }
    assertPair(pair);
    return pair.component;
  } finally { closePair(pair); }
}

/** The builder closes SQLite and makes data read-only before this verification. */
export async function prepareProjectionComponent(path: string,
  expected: Pick<ProjectionComponent, 'key' | 'version' | 'path'>, checks?: ProjectionChecks) {
  componentPath(path); componentPath(expected.path);
  if (!/^[a-f0-9]{64}$/.test(expected.version)) throw Error('Invalid reporting component identity');
  const directory = privateDirectory(dirname(path));
  let data: OpenFile | undefined;
  try {
    data = openFile(join(directory.anchor, 'data.sqlite'), dataLimit);
    const sha256 = await fullVerification(data, directory, checks);
    const component: ProjectionComponent = {...expected, bytes: Number(data.identity.size), sha256};
    writeFileSync(join(directory.anchor, 'receipt.json'), JSON.stringify({format: BUSINESS_PROJECTION_VERSION, ...component}),
      {mode: 0o400, flag: 'wx'});
    const pair = openPair(path, expected.key, expected.version, expected.path);
    try {
      assertFile(data, join(directory.anchor, 'data.sqlite'));
      if (!sameIdentity(data.identity, pair.data.identity)) throw Error('Reporting component changed before receipt');
      const verified = {data: pair.data.identity, receipt: pair.receipt.identity, receiptSha256: pair.receiptSha256};
      return {component, publishVerification() {
        // Called only after this builder wins the directory rename. A losing
        // builder cannot apply its proof to another publisher's equal-path file.
        const published = openPair(expected.path, expected.key, expected.version);
        try {
          if (!sameIdentity(verified.data, published.data.identity) || !sameIdentity(verified.receipt, published.receipt.identity)
            || verified.receiptSha256 !== published.receiptSha256) throw Error('Reporting component publication changed');
          publishMemo(published);
        } finally { closePair(published); }
      }};
    } finally { closePair(pair); }
  } finally { if (data) closeSync(data.fd); closeSync(directory.fd); }
}
