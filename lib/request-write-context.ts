import {AsyncLocalStorage} from 'node:async_hooks';
import type {SqlAuthority} from './sql-database';
import type {RequestActorSnapshot} from './authority-repository-async';
import type {SessionIdentity} from './session-repository-async';

export type RequestAuthority = {sql:string; args:(string|number|null)[]; denied:()=>never;
  postgresql?:SqlAuthority; actor?:RequestActorSnapshot};
export const writeAuthority = new AsyncLocalStorage<RequestAuthority>();
/** Authenticated reads and composed repositories share identity, never a live connection. */
export const requestIdentity = new AsyncLocalStorage<{identity?:SessionIdentity}>();
