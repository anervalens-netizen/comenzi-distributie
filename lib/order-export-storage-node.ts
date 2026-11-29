import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, opendirSync, readSync, realpathSync, statfsSync, unlinkSync, writeSync,
  type Stats,
} from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { RequestActorSnapshot } from './authority-repository-async';
import {
  OrderFinalizationRepository, type ExportDisposition, type OrderExportIntent,
  type OrderExportLifecycle, type OrderFinalizationResult,
} from './order-finalization-repository-async';
import { orderFromRow, type FinalizationCatalog } from './order-finalization-state-async';
import type { OrderLimitOptions } from './order-limit-repository-async';
import { orderAgentAllowed } from './order-write-authority-async';
import {
  AccountWriteError, accountClock, captureSessionIdentity, requireSessionInTransaction,
  type SessionIdentity,
} from './session-repository-async';
import { safeSqlInteger, sqlIdentifier, sqlQuery, type AsyncSqlDatabase, type SqlReader, type SqlRow } from './sql-database';
import { repairOrderExport } from './exports';
import type { OrderExportRenderer } from './order-export-renderer';
import type { Order } from './types';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ORDER_ID = /^[a-f0-9-]{36}$/i;
const SHA = /^[a-f0-9]{64}$/;
const JSON_LIMIT = 4 * 1024 * 1024;
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const encoded = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const uid = () => {
  if (process.platform !== 'linux' || !process.getuid) throw new Error('Order export storage requires Linux');
  return process.getuid();
};
function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new OrderExportStorageError(message);
}
export class OrderExportStorageError extends Error {
  readonly status = 503;
  readonly code = 'order_export_reconciliation_required';
  readonly retryUnsafe = true;
  constructor(message: string) { super(message); this.name = 'OrderExportStorageError'; }
}
function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function sameIdentity(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}
function privateDirectory(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    requireValue(s.isDirectory() && s.uid === uid() && (s.mode & 0o077) === 0, 'Private export directory identity differs');
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
function fdPath(fd: number, name = ''): string {
  requireValue(!name.includes('/') && !name.includes('\\') && name !== '..' && name !== '.', 'Invalid private export member');
  return '/proc/self/fd/' + fd + (name ? '/' + name : '');
}
function directoryAt(parent: number, name: string, create = false, exclusive = false): number {
  const path = fdPath(parent, name);
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); fsyncSync(parent); }
    catch (error) { if (exclusive || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const fd = privateDirectory(path);
  try { requireValue(fstatSync(fd).dev === fstatSync(parent).dev, 'Export member crossed a filesystem boundary'); return fd; }
  catch (error) { closeSync(fd); throw error; }
}
function checkedFile(fd: number): Stats {
  const s = fstatSync(fd);
  requireValue(s.isFile() && s.uid === uid() && (s.mode & 0o077) === 0 && s.nlink === 1,
    'Private export file identity differs');
  return s;
}
function readMember(parent: number, name: string, maximum: number): Buffer {
  const fd = openSync(fdPath(parent, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = checkedFile(fd);
    requireValue(before.size <= maximum, 'Export member exceeds the configured bound');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      requireValue(read > 0, 'Export member changed while reading'); offset += read;
    }
    const after = checkedFile(fd), current = lstatSync(fdPath(parent, name));
    requireValue(sameIdentity(before, after) && sameIdentity(after, current)
      && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs,
    'Export member changed while reading');
    return bytes;
  } finally { closeSync(fd); }
}
function optionalMember(parent: number, name: string, maximum: number): Buffer | null {
  try { return readMember(parent, name, maximum); } catch (error) { if (isMissing(error)) return null; throw error; }
}
function parseMember(parent: number, name: string): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readMember(parent, name, JSON_LIMIT)));
}
/** Exclusive hard-link publication. Existing evidence or object bytes are never replaced. */
function writeNew(parent: number, name: string, bytes: Uint8Array): void {
  const temporary = '.pending-' + randomUUID();
  const fd = openSync(fdPath(parent, temporary), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
      requireValue(written > 0, 'Export member write did not progress'); offset += written;
    }
    fsyncSync(fd);
    linkSync(fdPath(parent, temporary), fdPath(parent, name));
    fsyncSync(parent);
    unlinkSync(fdPath(parent, temporary));
    fsyncSync(parent);
  } finally {
    // A partial/unknown write is retained. No catch-and-delete of evidence.
    closeSync(fd);
  }
}
function validateIntent(value: unknown): OrderExportIntent {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), 'Invalid export intent');
  const v = value as Record<string, unknown>;
  const keys = ['kind', 'operationId', 'orderId', 'exportKey', 'draftRevision', 'actorId', 'actorProfileVersion',
    'actorScopeRevision', 'draftPayloadSha256', 'finalOrderSha256', 'createdAt'];
  requireValue(Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key)), 'Export intent fields differ');
  requireValue(v.kind === 'order-finalization-v1' && typeof v.operationId === 'string' && UUID.test(v.operationId)
    && typeof v.orderId === 'string' && ORDER_ID.test(v.orderId), 'Export intent identity differs');
  requireValue(v.exportKey === null || v.exportKey === `exports/${v.orderId}/${v.operationId}.xlsx`, 'Export key is not bound to its intent');
  for (const key of ['draftRevision', 'actorProfileVersion', 'actorScopeRevision'])
    requireValue(typeof v[key] === 'number' && Number.isSafeInteger(v[key]) && Number(v[key]) >= 1
      && Number(v[key]) < Number.MAX_SAFE_INTEGER, 'Invalid export intent revision');
  requireValue(typeof v.actorId === 'string' && v.actorId.length > 0 && v.actorId.length <= 1000, 'Invalid export actor identity');
  requireValue(typeof v.draftPayloadSha256 === 'string' && SHA.test(v.draftPayloadSha256)
    && typeof v.finalOrderSha256 === 'string' && SHA.test(v.finalOrderSha256), 'Invalid export input digest');
  requireValue(typeof v.createdAt === 'string' && Number.isFinite(Date.parse(v.createdAt))
    && new Date(v.createdAt).toISOString() === v.createdAt, 'Invalid export intent time');
  return Object.freeze(Object.fromEntries(keys.map(key => [key, v[key]]))) as OrderExportIntent;
}
function bindIntent(left: OrderExportIntent, right: OrderExportIntent): void {
  requireValue(hash(encoded(validateIntent(left))) === hash(encoded(validateIntent(right))), 'Export intent changed');
}

export type OrderExportDurableStep = 'begin' | 'stage-intent' | 'object' | 'staged' | 'discarded' | 'settled';
export type HistoricalOrderExport = Readonly<{ key: string; bytes: number; sha256: string; payloadSha256: string }>;
type Outcome = ExportDisposition | 'finalized_without_object';
type Stage = Readonly<{
  kind: 'order-export-stage-v1'; intentSha256: string; orderJson: string; payloadSha256: string;
  catalogSha256: string; templateHashes: Readonly<{ accesorii: string; standuri: string }>;
  objectSha256: string; objectBytes: number;
}>;
type Lease = { root: number; operations: number; locks: number; lock: number; operation: number; intent: OrderExportIntent };
export type OrderExportReconciliation = Readonly<{
  operationId: string; outcome: Outcome; objectRetained: boolean; databaseMutated: false;
}>;
export type NodeOrderExportOptions = Readonly<{
  root: string;
  renderer: OrderExportRenderer;
  maximumObjectBytes?: number;
  minimumFreeBytes?: number;
  flockExecutable?: string;
  historical?: Readonly<{ root: string; inventory: readonly HistoricalOrderExport[] }>;
  /** Metadata-only observer after fsync. A thrown observer error remains an uncertain operation. */
  observeDurableStep?: (step: OrderExportDurableStep, operationId: string) => void;
}>;

/**
 * Prepared Node implementation. The application must call finalize(), not expose
 * private objects or lifecycle methods as arbitrary-key HTTP operations.
 */
export class NodeOrderExportStorage {
  private readonly root: string;
  private readonly rootIdentity: { dev: number; ino: number };
  private readonly schema: string;
  private readonly maximum: number;
  private readonly reserve: number;
  private readonly flock: string;
  private readonly finalizer: OrderFinalizationRepository;
  private readonly clock: () => number;
  private readonly historical = new Map<string, HistoricalOrderExport>();
  private readonly historicalRoot: string | null;
  private readonly historicalIdentity: { dev: number; ino: number } | null;
  constructor(private readonly database: AsyncSqlDatabase, finalization: OrderLimitOptions,
    private readonly options: NodeOrderExportOptions) {
    this.root = this.validateRoot(options.root);
    this.rootIdentity = lstatSync(this.root);
    this.schema = sqlIdentifier(finalization.applicationSchema);
    this.clock = finalization.clock ?? Date.now;
    this.finalizer = new OrderFinalizationRepository(database, finalization);
    this.options = { ...options, renderer: Object.freeze({
      templateHashes: Object.freeze({ ...options.renderer.templateHashes }),
      render: options.renderer.render.bind(options.renderer),
    }) };
    this.maximum = options.maximumObjectBytes ?? 32 * 1024 * 1024;
    requireValue(Number.isSafeInteger(this.maximum) && this.maximum > 0 && this.maximum <= 64 * 1024 * 1024, 'Invalid export object budget');
    this.reserve = options.minimumFreeBytes ?? 40 * 1024 ** 3;
    requireValue(Number.isSafeInteger(this.reserve) && this.reserve >= 0, 'Invalid export free-space reserve');
    this.flock = options.flockExecutable ?? '/usr/bin/flock';
    requireValue(isAbsolute(this.flock), 'The flock executable must be explicit and absolute');
    const executable = lstatSync(this.flock);
    requireValue(executable.isFile() && !executable.isSymbolicLink() && (executable.mode & 0o022) === 0,
      'The flock executable is not a protected regular file');
    const root = this.openRoot();
    try {
      for (const name of ['operations', 'locks']) closeSync(directoryAt(root, name, true));
    } finally { closeSync(root); }
    this.historicalRoot = options.historical ? this.validateRoot(options.historical.root) : null;
    this.historicalIdentity = this.historicalRoot ? lstatSync(this.historicalRoot) : null;
    for (const item of options.historical?.inventory ?? []) {
      requireValue(/^exports\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.xlsx$/i.test(item.key)
        && SHA.test(item.sha256) && SHA.test(item.payloadSha256) && Number.isSafeInteger(item.bytes)
        && item.bytes > 0 && item.bytes <= this.maximum && !this.historical.has(item.key), 'Invalid historical export inventory');
      this.historical.set(item.key, Object.freeze({ ...item }));
    }
  }
  private validateRoot(input: string): string {
    requireValue(isAbsolute(input) && resolve(input) === input && realpathSync(input) === input, 'Export root must be a canonical existing directory');
    let path: string = sep;
    for (const segment of input.split(sep).filter(Boolean)) {
      path = join(path, segment); requireValue(!lstatSync(path).isSymbolicLink(), 'Export root contains a symlink');
    }
    const fd = privateDirectory(input);
    try {
      // Linux local filesystems only. NFS/CIFS/SMB/FUSE publication is not qualified.
      const type = statfsSync(fdPath(fd)).type;
      requireValue(![0x6969, 0xff534d42, 0xfe534d42, 0x65735546, 0x01021997].includes(type), 'Export storage must use a qualified local filesystem');
    } finally { closeSync(fd); }
    return input;
  }
  private openRoot(): number {
    const fd = privateDirectory(this.root);
    try { requireValue(sameIdentity(fstatSync(fd), this.rootIdentity), 'Export root was replaced'); return fd; }
    catch (error) { closeSync(fd); throw error; }
  }
  private acquire(intent: OrderExportIntent, create: boolean): Lease {
    const fds: number[] = [];
    try {
      const root = this.openRoot(); fds.push(root);
      const operations = directoryAt(root, 'operations'); fds.push(operations);
      const locks = directoryAt(root, 'locks'); fds.push(locks);
      const lock = openSync(fdPath(locks, intent.operationId + '.lock'), constants.O_RDWR | constants.O_NOFOLLOW
        | (create ? constants.O_CREAT : 0), 0o600); fds.push(lock);
      checkedFile(lock); fsyncSync(lock); fsyncSync(locks);
      // fd 3 shares this parent's open file description. Linux flock remains held
      // after the short helper exits, until THIS fd closes (including process death).
      const result = spawnSync(this.flock, ['--exclusive', '--nonblock', '3'], {
        stdio: ['ignore', 'pipe', 'pipe', lock], env: { LC_ALL: 'C', PATH: '/usr/bin:/bin', NODE_ENV: 'production', APP_NAME: 'Mobiup' },
        timeout: 5000, maxBuffer: 4096,
      });
      requireValue(!result.error && result.status === 0 && result.signal === null,
        result.status === 1 ? 'Export operation is still active' : 'Export operation lock is uncertain');
      requireValue(sameIdentity(checkedFile(lock), lstatSync(fdPath(locks, intent.operationId + '.lock'))), 'Export lock path was replaced');
      const operation = directoryAt(operations, intent.operationId, create, create); fds.push(operation);
      return { root, operations, locks, lock, operation, intent };
    } catch (error) { for (const fd of fds.reverse()) closeSync(fd); throw error; }
  }
  private release(lease: Lease): void {
    for (const fd of [lease.operation, lease.lock, lease.locks, lease.operations, lease.root]) closeSync(fd);
  }
  private attest(lease: Lease): void {
    requireValue(sameIdentity(lstatSync(this.root), this.rootIdentity)
      && sameIdentity(fstatSync(lease.operations), lstatSync(fdPath(lease.root, 'operations')))
      && sameIdentity(fstatSync(lease.locks), lstatSync(fdPath(lease.root, 'locks')))
      && sameIdentity(fstatSync(lease.operation), lstatSync(fdPath(lease.operations, lease.intent.operationId)))
      && sameIdentity(checkedFile(lease.lock), lstatSync(fdPath(lease.locks, lease.intent.operationId + '.lock'))), 'Export operation paths changed');
    bindIntent(lease.intent, validateIntent(parseMember(lease.operation, 'intent.json')));
  }
  private step(name: OrderExportDurableStep, intent: OrderExportIntent): void {
    this.options.observeDurableStep?.(name, intent.operationId);
  }
  private capacity(fd: number): void {
    const space = statfsSync(fdPath(fd), { bigint: true });
    requireValue(space.bavail * space.bsize >= BigInt(this.reserve + this.maximum + 2 * JSON_LIMIT),
      'Export staging would violate the configured free-space reserve');
  }
  private stage(lease: Lease, order: Readonly<Order>, catalog: FinalizationCatalog): void {
    this.attest(lease);
    this.capacity(lease.operation);
    const intent = lease.intent, orderJson = JSON.stringify(order);
    requireValue(intent.exportKey !== null && order.id === intent.orderId && order.status === 'finalized'
      && order.revision === intent.draftRevision && order.finalizedAt === intent.createdAt
      && order.kind !== 'stand_client' && hash(orderJson) === intent.finalOrderSha256, 'Rendered order differs from durable intent');
    requireValue(Buffer.byteLength(orderJson) < JSON_LIMIT / 2, 'Export order snapshot exceeds the bound');
    const object = this.options.renderer.render(structuredClone(order), structuredClone(catalog));
    requireValue(object instanceof Uint8Array && object.byteLength > 0 && object.byteLength <= this.maximum, 'Rendered export exceeds the configured bound');
    const stage: Stage = { kind: 'order-export-stage-v1', intentSha256: hash(encoded(intent)), orderJson,
      payloadSha256: hash(JSON.stringify({ ...JSON.parse(orderJson), exportKey: intent.exportKey })),
      catalogSha256: hash(JSON.stringify(catalog)), templateHashes: { ...this.options.renderer.templateHashes },
      objectSha256: hash(object), objectBytes: object.byteLength };
    writeNew(lease.operation, 'stage-intent.json', encoded(stage)); this.step('stage-intent', intent);
    writeNew(lease.operation, 'object.xlsx', object); this.step('object', intent);
    writeNew(lease.operation, 'staged.json', encoded({ kind: 'order-export-staged-v1', stageSha256: hash(encoded(stage)) }));
    this.step('staged', intent);
  }
  private stageRecord(lease: Lease, complete: boolean): Stage | null {
    const bytes = optionalMember(lease.operation, 'stage-intent.json', JSON_LIMIT);
    if (!bytes) { requireValue(!complete, 'Export staging receipt is missing'); return null; }
    const stage = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Stage;
    requireValue(stage.kind === 'order-export-stage-v1' && stage.intentSha256 === hash(encoded(lease.intent))
      && typeof stage.orderJson === 'string' && hash(stage.orderJson) === lease.intent.finalOrderSha256
      && SHA.test(stage.payloadSha256) && SHA.test(stage.catalogSha256) && SHA.test(stage.objectSha256)
      && SHA.test(stage.templateHashes?.accesorii) && SHA.test(stage.templateHashes?.standuri)
      && Number.isSafeInteger(stage.objectBytes) && stage.objectBytes > 0 && stage.objectBytes <= this.maximum
      && hash(JSON.stringify({ ...JSON.parse(stage.orderJson), exportKey: lease.intent.exportKey })) === stage.payloadSha256,
    'Export staging identity differs');
    if (complete) {
      const receipt = parseMember(lease.operation, 'staged.json') as Record<string, unknown>;
      requireValue(receipt.kind === 'order-export-staged-v1' && receipt.stageSha256 === hash(bytes), 'Export staging acknowledgement differs');
    }
    return stage;
  }
  private object(lease: Lease, stage: Stage): Buffer {
    const bytes = readMember(lease.operation, 'object.xlsx', this.maximum);
    requireValue(bytes.length === stage.objectBytes && hash(bytes) === stage.objectSha256, 'Staged export bytes differ');
    return bytes;
  }
  private async row(tx: SqlReader, id: string): Promise<SqlRow | null> {
    const result = await tx.query(sqlQuery('read', 'SELECT * FROM ' + this.schema + '.orders WHERE id=?',
      'SELECT * FROM ' + this.schema + '.orders WHERE id=$1'), [id]);
    requireValue(result.rows.length <= 1, 'Order identity is not unique');
    return result.rows[0] ?? null;
  }
  private classify(lease: Lease, row: SqlRow | null): Outcome {
    const intent = lease.intent;
    if (!row) return 'rolled_back';
    requireValue(typeof row.payload === 'string', 'Order payload is not exact text');
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    if (row.status !== 'finalized') {
      requireValue(payload.exportKey !== intent.exportKey || intent.exportKey === null, 'An unfinished order references a staged export');
      return 'rolled_back';
    }
    if (intent.exportKey !== null && payload.exportKey !== intent.exportKey) return 'concurrent_finalization';
    if (intent.exportKey === null && (row.kind !== 'stand_client' || hash(row.payload) !== intent.finalOrderSha256)) return 'concurrent_finalization';
    const stage = intent.exportKey === null ? null : this.stageRecord(lease, true);
    requireValue(row.id === intent.orderId && safeSqlInteger(row.revision) === intent.draftRevision + 1
      && row.finalized_at === intent.createdAt && payload.status === 'finalized'
      && payload.id === row.id && payload.number === row.number && payload.userId === row.user_id
      && payload.warehouseId === row.warehouse_id && payload.kind === row.kind
      && payload.createdAt === row.created_at && payload.finalizedAt === row.finalized_at
      && (payload.sourceOrderId ?? null) === row.source_order_id && payload.revision === intent.draftRevision
      && hash(row.payload) === (stage?.payloadSha256 ?? intent.finalOrderSha256), 'Finalized database row differs from its export intent');
    if (stage) this.object(lease, stage);
    return stage ? 'committed' : 'finalized_without_object';
  }
  private outcome(lease: Lease): Record<string, unknown> | null {
    const bytes = optionalMember(lease.operation, 'settled.json', JSON_LIMIT);
    if (!bytes) return null;
    const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Record<string, unknown>;
    requireValue(record.kind === 'order-export-settled-v1' && record.intentSha256 === hash(encoded(lease.intent))
      && ['committed', 'rolled_back', 'concurrent_finalization', 'finalized_without_object'].includes(String(record.outcome)), 'Export settlement identity differs');
    return record;
  }
  private discardKnown(lease: Lease): void {
    this.attest(lease);
    requireValue(this.outcome(lease) === null, 'A settled export cannot be discarded');
    const prior = optionalMember(lease.operation, 'discarded.json', JSON_LIMIT);
    if (prior) {
      const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(prior)) as Record<string, unknown>;
      requireValue(record.kind === 'order-export-discarded-v1' && record.intentSha256 === hash(encoded(lease.intent))
        && optionalMember(lease.operation, 'object.xlsx', this.maximum) === null, 'Discarded export identity differs');
      return;
    }
    const stage = this.stageRecord(lease, false), bytes = optionalMember(lease.operation, 'object.xlsx', this.maximum);
    if (bytes) {
      requireValue(stage && hash(bytes) === stage.objectSha256 && bytes.length === stage.objectBytes, 'Unknown staged bytes are retained');
      unlinkSync(fdPath(lease.operation, 'object.xlsx')); fsyncSync(lease.operation);
    }
    writeNew(lease.operation, 'discarded.json', encoded({ kind: 'order-export-discarded-v1', intentSha256: hash(encoded(lease.intent)) }));
    this.step('discarded', lease.intent);
  }
  private settleKnown(lease: Lease, outcome: Outcome, row: SqlRow | null, source: 'acknowledged' | 'reconciled'): void {
    this.attest(lease);
    const previous = this.outcome(lease);
    if (previous) { requireValue(previous.outcome === outcome, 'Export settlement is terminal'); return; }
    if (outcome === 'rolled_back' || outcome === 'concurrent_finalization') {
      if (lease.intent.exportKey !== null) this.discardKnown(lease);
    }
    writeNew(lease.operation, 'settled.json', encoded({ kind: 'order-export-settled-v1', intentSha256: hash(encoded(lease.intent)),
      outcome, source, observedRowSha256: hash(JSON.stringify(row, (_key, value) => typeof value === 'bigint' ? { bigint: value.toString() } : value)),
      databaseMutated: false }));
    this.step('settled', lease.intent);
  }
  async finalize(identity: RequestActorSnapshot, id: string, input: unknown): Promise<OrderFinalizationResult> {
    let lease: Lease | undefined;
    const current = (intent: OrderExportIntent) => {
      requireValue(lease, 'Export lifecycle has not begun'); bindIntent(lease.intent, intent); this.attest(lease); return lease;
    };
    const lifecycle: OrderExportLifecycle = {
      begin: async supplied => {
        requireValue(!lease, 'Export lifecycle cannot begin twice');
        const intent = validateIntent(supplied); lease = this.acquire(intent, true);
        this.capacity(lease.operation);
        writeNew(lease.operation, 'intent.json', encoded(intent)); this.step('begin', intent);
      },
      stage: async (intent, order, catalog) => { this.stage(current(intent), order, catalog); },
      discard: async intent => {
        const active = current(intent);
        await this.database.write(async tx => {
          const outcome = this.classify(active, await this.row(tx, intent.orderId));
          requireValue(outcome === 'rolled_back' || outcome === 'concurrent_finalization', 'A referenced export cannot be discarded');
          this.discardKnown(active);
        });
      },
      settle: async (intent, disposition) => {
        const active = current(intent);
        await this.database.write(async tx => {
          const row = await this.row(tx, intent.orderId), outcome = this.classify(active, row);
          requireValue(disposition === 'committed' ? outcome === 'committed' || outcome === 'finalized_without_object'
            : outcome === 'rolled_back' || outcome === 'concurrent_finalization'
              || disposition === 'concurrent_finalization' && outcome === 'finalized_without_object',
          'Database disposition differs from finalization acknowledgement');
          this.settleKnown(active, disposition, row, 'acknowledged');
        });
      },
    };
    try { return await this.finalizer.finalize(identity, id, input, lifecycle); }
    finally { if (lease) this.release(lease); }
  }
  private intentFor(operationId: string): OrderExportIntent {
    requireValue(UUID.test(operationId), 'Invalid export operation identifier');
    const root = this.openRoot(); let operations: number | undefined, operation: number | undefined;
    try {
      operations = directoryAt(root, 'operations'); operation = directoryAt(operations, operationId);
      let value: unknown;
      try { value = parseMember(operation, 'intent.json'); }
      catch (error) { if (isMissing(error)) throw new OrderExportStorageError('Incomplete export begin is retained for explicit inspection'); throw error; }
      const intent = validateIntent(value);
      requireValue(intent.operationId === operationId, 'Export journal operation differs'); return intent;
    } finally { if (operation !== undefined) closeSync(operation); if (operations !== undefined) closeSync(operations); closeSync(root); }
  }
  /** Operator recovery only. SELECTs share the business writer lock; no transaction is replayed. */
  async reconcile(operationId: string): Promise<OrderExportReconciliation> {
    const intent = this.intentFor(operationId), lease = this.acquire(intent, false);
    try {
      return await this.database.write(async tx => {
        this.attest(lease);
        const row = await this.row(tx, intent.orderId), observed = this.classify(lease, row), previous = this.outcome(lease);
        const outcome = previous?.outcome as Outcome | undefined;
        requireValue(!previous || outcome === observed || observed === 'finalized_without_object'
          && (outcome === 'committed' || outcome === 'concurrent_finalization')
          || (outcome === 'rolled_back' || outcome === 'concurrent_finalization')
            && (observed === 'rolled_back' || observed === 'concurrent_finalization')
            && optionalMember(lease.operation, 'object.xlsx', this.maximum) === null,
        'Terminal export and database disposition differ');
        this.settleKnown(lease, outcome ?? observed, row, 'reconciled');
        return { operationId, outcome: outcome ?? observed,
          objectRetained: intent.exportKey !== null && observed === 'committed', databaseMutated: false };
      });
    } finally { this.release(lease); }
  }
  private readHistorical(key: string, payload: string): Buffer {
    const item = this.historical.get(key);
    requireValue(item && this.historicalRoot && this.historicalIdentity && hash(payload) === item.payloadSha256,
      'Historical export lacks an exact migration inventory binding');
    const root = privateDirectory(this.historicalRoot); let exports: number | undefined, order: number | undefined;
    try {
      requireValue(sameIdentity(fstatSync(root), this.historicalIdentity), 'Historical export root was replaced');
      const parts = key.split('/'); exports = directoryAt(root, parts[0]); order = directoryAt(exports, parts[1]);
      const bytes = readMember(order, parts[2], this.maximum);
      requireValue(bytes.length === item.bytes && hash(bytes) === item.sha256, 'Historical export bytes differ from the migration inventory');
      return bytes;
    } finally { if (order !== undefined) closeSync(order); if (exports !== undefined) closeSync(exports); closeSync(root); }
  }
  /** Same national-manager read semantics as OrderDraftRepository; no arbitrary-key getter. */
  async readFinalized(identity: SessionIdentity, id: string): Promise<Readonly<{ order: Order; bytes: Uint8Array | null; storedSha256: string | null }>> {
    const actor = captureSessionIdentity(identity);
    return this.database.read(async tx => {
      const { user } = await requireSessionInTransaction(tx, this.schema, actor, accountClock(this.clock));
      if (user.mustChangePassword) throw new AccountWriteError(428, 'password_change_required');
      if (!ORDER_ID.test(id)) throw new AccountWriteError(404, 'order_not_found');
      const row = await this.row(tx, id);
      if (!row || row.status === 'deleted' || typeof row.user_id !== 'string'
        || !await orderAgentAllowed(tx, this.schema, user, row.user_id, true)) throw new AccountWriteError(404, 'order_not_found');
      if (row.status !== 'finalized') throw new AccountWriteError(400, 'order_not_finalized');
      const order = orderFromRow(row);
      if (order.kind === 'stand_client') return { order, bytes: null, storedSha256: null };
      const key = (order as Order & { exportKey?: string }).exportKey;
      requireValue(typeof key === 'string' && key.startsWith('exports/' + id + '/')
        && /^exports\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.xlsx$/i.test(key), 'Finalized export key is invalid');
      const operationId = key.split('/')[2].slice(0, -5);
      let intent: OrderExportIntent | null = null;
      try { intent = this.intentFor(operationId); }
      catch (error) { if (!isMissing(error)) throw error; }
      let raw: Buffer;
      if (intent) {
        requireValue(intent.orderId === id && intent.exportKey === key, 'Export journal does not bind this order');
        const lease = this.acquire(intent, false);
        try {
          this.attest(lease);
          requireValue(this.outcome(lease)?.outcome === 'committed' && this.classify(lease, row) === 'committed', 'Export is not durably settled for this finalized row');
          raw = this.object(lease, this.stageRecord(lease, true)!);
        } finally { this.release(lease); }
      } else raw = this.readHistorical(key, String(row.payload));
      const bytes = repairOrderExport(raw, order);
      requireValue(bytes.byteLength <= this.maximum, 'Repaired export exceeds the configured bound');
      return { order, bytes: new Uint8Array(bytes), storedSha256: hash(raw) };
    });
  }
  /** Bounded operator inventory: returns only operation identifiers, never order contents. */
  operations(maximum = 1000): string[] {
    requireValue(Number.isSafeInteger(maximum) && maximum > 0 && maximum <= 10000, 'Invalid export inventory bound');
    const root = this.openRoot(); let operations: number | undefined;
    try {
      operations = directoryAt(root, 'operations'); const names: string[] = [], entries = opendirSync(fdPath(operations));
      try {
        for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
          requireValue(names.length < maximum && UUID.test(entry.name) && entry.isDirectory(), 'Export inventory requires a narrower offline scan');
          names.push(entry.name);
        }
      } finally { entries.closeSync(); }
      return names.sort();
    } finally { if (operations !== undefined) closeSync(operations); closeSync(root); }
  }
}
