import {env as bindings} from 'cloudflare:workers';
import {cloudflareApplicationDatabase} from './application-database-cloudflare';
export const env={...bindings,DB:cloudflareApplicationDatabase(bindings.DB)};
export const runtimeKind = 'cloudflare';
export const operationalStatus = () => ({ state: 'unsupported' as const });
