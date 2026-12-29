import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { getBusinessProjection, businessReportingVersion, type BusinessProjection } from './business-projection-node';
import { ActivationPartnerProjectionChanged } from './activation-portfolio';
import { ReportProjectionWaitExpired, withinReportDeadline } from './business-projection-budget';
import { VodafoneBonusPreparing } from './vodafone-bonus-preparing';

export type BusinessReportOperation = 'activations' | 'combined-activations' | 'verify-sim' | 'client-sales'
  | 'partner-sales' | 'partner-activity' | 'vodafone-bonus' | 'vodafone-ranking' | 'sales-view' | 'warm-vodafone-bonus'
  | 'commercial-focus';
type Task = {run: () => void;heavy:boolean};
const pending: Task[] = [];
let active = 0, activeHeavy=0, admitted = 0;
const MAX_WORKERS = 2, MAX_PENDING = 12;
export const vodafoneReportTimeoutMs = 11 * 60_000;
const deadlines: Partial<Record<BusinessReportOperation, number>> = {
  'commercial-focus': 10_000,
  'vodafone-bonus': vodafoneReportTimeoutMs, 'vodafone-ranking': 75_000, 'combined-activations': 25_000,
  'warm-vodafone-bonus': vodafoneReportTimeoutMs,
};
function pump() {
  while(active<MAX_WORKERS&&pending.length){
    const index=pending.findIndex(task=>!task.heavy||activeHeavy===0);if(index<0)return;
    const [task]=pending.splice(index,1);active++;if(task.heavy)activeHeavy++;task.run();
  }
}

function calculate<T>(operation: BusinessReportOperation, args: unknown[], projection: {directory:string; publicationDirectory?:string; salesOnly?:true}, deadline: number): Promise<T> {
  const file = ['business-report-worker.mjs', 'dist/standalone/business-report-worker.mjs'].map(path => resolve(path)).find(existsSync);
  if (!file) return Promise.reject(new Error('PostgreSQL report worker is missing'));
  return new Promise<T>((accept, reject) => {
    let started = false, expired = false, worker: Worker | undefined;
    const heavy=['vodafone-bonus','vodafone-ranking','warm-vodafone-bonus'].includes(operation);
    const release=()=>{active--;if(heavy)activeHeavy--;pump();};
    const task: Task = {heavy,run: () => {
      started = true;
      if (expired) { release(); return; }
      let settled = false;
      const finish = (error?: Error, result?: T) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        const stopped = worker ? worker.terminate() : Promise.resolve();
        void stopped.then(() => { release(); if(error)reject(error);else accept(result!); }, error => { release(); reject(error); });
      };
      try {
        // Workers receive only the disposable projection. No PostgreSQL or AI
        // credential is needed for deterministic report calculations.
        const environment: Record<string, string> = {};
        for (const key of ['PATH', 'LANG', 'LC_ALL', 'TZ', 'NODE_ENV']) if (process.env[key]) environment[key] = process.env[key]!;
        Object.assign(environment, {MOBIUP_DATA_DIR: projection.directory, MOBIUP_ACTIVATIONS_DIR: projection.directory,
          MOBIUP_DATABASE_ENGINE: 'sqlite', MOBIUP_REPORT_PROJECTION: '1'});
        if (projection.salesOnly) {
          if (operation !== 'sales-view') throw Error('Invalid sales projection consumer');
          environment.MOBIUP_REPORT_SALES_ONLY = '1';
        }
        worker = new Worker(file, {workerData: {operation, args, publicationDirectory: projection.publicationDirectory}, env: environment,
          resourceLimits: {maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32}});
        worker.once('message', (message: {ok: boolean; result?: T; kind?: string}) => {
          if (message.ok) finish(undefined, message.result);
          else finish(message.kind === 'preparing' ? new VodafoneBonusPreparing()
            : message.kind === 'changed' ? new ActivationPartnerProjectionChanged()
              : new Error('Business report calculation failed'));
        });
        worker.once('error', () => finish(new Error('Business report worker failed')));
        worker.once('exit', () => finish(new Error('Business report worker exited')));
      } catch { finish(new Error('Business report worker could not start')); }
      abort = () => finish(new Error('Business report deadline exceeded'));
    }};
    let abort = () => {};
    const timer = setTimeout(() => {
      expired = true;
      if (started) abort();
      else { const index = pending.indexOf(task); if (index >= 0) pending.splice(index, 1); reject(new Error('Business report deadline exceeded')); }
    }, Math.max(1, deadline - performance.now()));
    pending.push(task); pump();
  });
}

/** Scope is supplied per request; no report authorization is stored in the cache. */
export async function requestBusinessReport<T>(operation: BusinessReportOperation, args: unknown[], source?: BusinessProjection, overallDeadline?:number): Promise<T> {
  if (source && ('publicationDirectory' in source || 'salesOnly' in source)) throw Error('Pinned reports require a complete business projection');
  if (admitted >= MAX_PENDING) throw new Error('Business report queue is full');
  admitted++;
  const deadline = Math.min(overallDeadline??Infinity,performance.now() + (deadlines[operation] ?? 30_000));
  try {
    const request = structuredClone(args);
    const readProjection = (): Promise<{directory:string; version:string; publicationDirectory?:string; salesOnly?:true}> =>
      operation === 'activations' || operation === 'combined-activations'
        ? getBusinessProjection(undefined, 'activations')
        : operation === 'sales-view' && typeof request[0] === 'string'
          ? getBusinessProjection(undefined, 'sales', request[0])
          : getBusinessProjection();
    // A report may outlive its publication during an import. Only unpinned
    // reads can restart. Keep one admission slot, scope and absolute deadline.
    for (let attempt = 0; ; attempt++) {
      const projection = source ?? await withinReportDeadline(deadline, readProjection, ReportProjectionWaitExpired);
      const result = await calculate<T>(operation, request, projection, deadline);
      const current = await withinReportDeadline(deadline, businessReportingVersion);
      if (projection.version !== current) {
        if (!source && attempt < 2) continue;
        throw new ActivationPartnerProjectionChanged('Business report source changed');
      }
      if (operation === 'activations' && result && typeof result === 'object') {
        (result as {publication?: string}).publication = projection.version;
      }
      return result;
    }
  } finally { admitted--; }
}
