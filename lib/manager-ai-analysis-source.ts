import {postgresBusinessEnabled} from './business-runtime-node';
import {businessReportingVersion,getBusinessProjection} from './business-projection-node';
import {fail} from './server';

/** One immutable, rebuildable collection from one authoritative PostgreSQL snapshot. */
export type AnalysisSource = Readonly<{directory:string;version:string}>;
export async function managerAiAnalysisSource():Promise<AnalysisSource|null> {
  return postgresBusinessEnabled() ? getBusinessProjection() : null;
}
export async function checkManagerAiAnalysisSource(source:AnalysisSource|null):Promise<void> {
  if(source && source.version!==await businessReportingVersion()) {
    fail(409,'Sursele analizei s-au modificat. Reia analiza.');
  }
}
