import { postgresBusinessEnabled } from './business-runtime-node';
import { businessReportingVersion } from './business-projection-node';
import { fileGeneration } from './history-source-generation';

/** HTTP fences use the authority's logical source version in PostgreSQL mode. */
export async function businessReportSourceVersion(directory = process.env.MOBIUP_DATA_DIR || './work/server-data') {
  return postgresBusinessEnabled() ? businessReportingVersion() : fileGeneration(directory);
}
