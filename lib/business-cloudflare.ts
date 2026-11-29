export {BUSINESS_DATABASE_KEYS,POSTGRES_BUSINESS_SCHEMAS,BUSINESS_RUNTIME_CONTRACT_VERSION} from './business-runtime-contract';

/** Cloudflare uses its existing D1 binding. PostgreSQL capabilities belong to Node. */
export function postgresBusinessEnabled(): false { return false; }
function unavailable(): never { throw new Error('PostgreSQL business operations are unavailable in the Cloudflare runtime'); }

// These names preserve import contracts without importing a pool, local database,
// filesystem exporter or worker. Reaching one is an explicit runtime error.
export {
  unavailable as businessRuntimeConfig, unavailable as createBusinessRuntime,
  unavailable as withBusinessRead, unavailable as withBusinessWrite,
  unavailable as admitBusinessRuntime, unavailable as createBusinessRuntimeAccessor,
  unavailable as getBusinessRuntime, unavailable as closeBusinessRuntime,
  unavailable as businessApplication, unavailable as businessActor,
  unavailable as businessIdentity, unavailable as businessUser,
  unavailable as businessCoreRoute, unavailable as businessLogin,
  unavailable as businessReportingProfile,
  unavailable as createBusinessImportRuntime, unavailable as getBusinessImportRuntime,
  unavailable as closeBusinessImportRuntime, unavailable as businessImportAuthority,
  unavailable as withBusinessImport,
  unavailable as getBusinessProjection, unavailable as businessReportingVersion,
  unavailable as projectionValue, unavailable as exportProjectionTable,
  unavailable as requestBusinessReport,
};
