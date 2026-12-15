import { copyRecipientSql, copyScope } from './notification-audience';
import {sqlQuery,safeSqlInteger} from './sql-database';
import {postgresBusinessEnabled} from './business-runtime-node';
import {applicationJsonText} from './application-sql';
import type { NotificationFeed, NotificationItem } from './leave-types';
import { operationalWriteGuard } from './operational-write-guard';
import { db, fail, jsonBody, response } from './server';
import type { User } from './types';

const categories = ['all', 'leave', 'partner', 'activation', 'order'] as const;
type Category = typeof categories[number];
type Filters = { category: Category; unreadOnly: boolean; limit: number; offset: number };
type Guard = { sql: string; args: Parameters<ReturnType<ReturnType<typeof db>['prepare']>['bind']>; postgresql?:(offset?:number)=>string };
function postgresGuard(guard:Guard,offset:number) {
  if(guard.postgresql)return guard.postgresql(offset);
  if(postgresBusinessEnabled())throw new Error('Notification authority requires an explicit PostgreSQL predicate');
  return 'FALSE'; // Unselected dialect for legacy SQLite-only domain callers.
}
type EventInput = {
  copy?: boolean; recipientId: string; eventKey: string; category: string; title: string; body: string;
  targetType: string; targetId: string; createdAt: string;
};

const pageSize = 30;
const legacyPrefix = 'partner:';

// The caller may place this after its domain write in the same transaction.
export function notificationInsert(event: EventInput, guard: Guard = { sql: '1', args: [], postgresql:()=> 'TRUE' }) {
  return db().prepare(sqlQuery('write',`
    INSERT INTO notifications(id,recipient_id,event_key,category,title,body,target_type,target_id,created_at)
    SELECT ?,?,?,?,?,?,?,?,?
    FROM users recipient WHERE recipient.id=? AND recipient.active=1 AND ${event.copy ? copyRecipientSql : 'TRUE'} AND (${guard.sql})
    ON CONFLICT(recipient_id,event_key) DO NOTHING
  `,`INSERT INTO "application".notifications(id,recipient_id,event_key,category,title,body,target_type,target_id,created_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 FROM "application".users recipient
    WHERE recipient.id=$10 AND recipient.active=1 AND ${event.copy ? copyRecipientSql : 'TRUE'} AND (${postgresGuard(guard,10)})
    ON CONFLICT(recipient_id,event_key) DO NOTHING`)).bind(crypto.randomUUID(), event.recipientId, event.eventKey, event.category, event.title, event.body,
    event.targetType, event.targetId, event.createdAt, event.recipientId, ...guard.args);
}

// Notification queries and optional push delivery use the recipient's current access.
export const notificationRecipientScope = (recipientId: string) => `
  CASE WHEN substr(n.event_key,1,9)='observer:' THEN ${copyScope(recipientId,false)} ELSE
  (n.category != 'leave' OR EXISTS (
    SELECT 1 FROM leave_requests lr WHERE lr.id=n.target_id AND (
      (recipient.role='agent' AND lr.agent_id=recipient.id) OR
      (recipient.role='manager' AND (recipient.manager_scope='global' OR EXISTS (
        SELECT 1 FROM manager_agents ma WHERE ma.manager_id=recipient.id AND ma.agent_id=lr.agent_id
      )))
    )
  )) AND
  (n.target_type != 'order-approval' OR EXISTS (
    SELECT 1 FROM order_limit_approvals a WHERE a.id=n.target_id AND (
      (recipient.role='agent' AND a.agent_id=recipient.id) OR
      (recipient.role='manager' AND EXISTS (
        SELECT 1 FROM json_each(a.manager_ids) frozen WHERE frozen.value=recipient.id
      ) AND (recipient.manager_scope='global' OR EXISTS (
        SELECT 1 FROM manager_agents ma WHERE ma.manager_id=recipient.id AND ma.agent_id=a.agent_id
      )))
    )
  )) END`;
export const notificationRecipientScopePostgresql = (recipientId: string) => `
  CASE WHEN substr(n.event_key,1,9)='observer:' THEN ${copyScope(recipientId,true)} ELSE
  (n.category != 'leave' OR EXISTS (
    SELECT 1 FROM "application".leave_requests lr WHERE lr.id=n.target_id AND (
      (recipient.role='agent' AND lr.agent_id=recipient.id) OR
      (recipient.role='manager' AND (recipient.manager_scope='global' OR EXISTS (
        SELECT 1 FROM "application".manager_agents ma WHERE ma.manager_id=recipient.id AND ma.agent_id=lr.agent_id
      )))
    )
  )) AND
  (n.target_type != 'order-approval' OR EXISTS (
    SELECT 1 FROM "application".order_limit_approvals a WHERE a.id=n.target_id AND (
      (recipient.role='agent' AND a.agent_id=recipient.id) OR
      (recipient.role='manager' AND EXISTS (
        SELECT 1 FROM json_array_elements_text(a.manager_ids::json) AS frozen(value) WHERE frozen.value=recipient.id
      ) AND (recipient.manager_scope='global' OR EXISTS (
        SELECT 1 FROM "application".manager_agents ma WHERE ma.manager_id=recipient.id AND ma.agent_id=a.agent_id
      )))
    )
  )) END`;
const partnerScopePostgresql = `
  recipient.role='manager' AND pr.status='confirmed' AND pr.confirmed_by=pr.agent_id
  AND (recipient.manager_scope='global' OR EXISTS (
    SELECT 1 FROM "application".manager_agents ma WHERE ma.manager_id=recipient.id AND ma.agent_id=pr.agent_id
  ))`;
const partnerScope = `
  recipient.role='manager' AND pr.status='confirmed' AND pr.confirmed_by=pr.agent_id
  AND (recipient.manager_scope='global' OR EXISTS (
    SELECT 1 FROM manager_agents ma WHERE ma.manager_id=recipient.id AND ma.agent_id=pr.agent_id
  ))`;
const recipientCte = (guard: Guard) => `
  recipient AS (
    SELECT id,role,manager_scope FROM users WHERE id=? AND ${guard.sql}
  )`;

type DbRow = NotificationItem & Pick<NotificationFeed, 'unread' | 'categoryUnread' | 'total'>;
function category(value: unknown): Category {
  if (value === null || value === undefined) return 'all';
  if (categories.includes(value as Category)) return value as Category;
  fail(400, 'Categoria notificărilor este invalidă.');
}

function readFilters(req: Request): Filters {
  const params = new URL(req.url).searchParams;
  const offset = Number(params.get('offset') ?? 0);
  const limit = Number(params.get('limit') ?? pageSize);
  const unread = params.get('unread');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > pageSize ||
    (unread !== null && unread !== '0' && unread !== '1')) fail(400, 'Filtrele notificărilor sunt invalide.');
  return { category: category(params.get('category')), unreadOnly: unread === '1', limit, offset };
}

async function feed(user: User, guard: Guard, filters: Filters): Promise<NotificationFeed> {
  // Counts and sorting touch only inbox metadata. Expand text for the selected page.
  const result = await db().prepare(sqlQuery('read',`SELECT * FROM (
    WITH ${recipientCte(guard)},
    selection(selectedCategory,unread_only) AS (VALUES (?,?)),
    inbox AS (
      SELECT n.id rawId,n.id,n.category,n.created_at createdAt,n.read_at readAt,NULL partnerAgentId
      FROM recipient CROSS JOIN notifications n ON n.recipient_id=recipient.id
      WHERE ${notificationRecipientScope(user.id)}
      UNION ALL
      SELECT pr.id,'partner:'||pr.id,'partner',pr.created_at,s.value,pr.agent_id
      FROM recipient CROSS JOIN partner_requests pr
      LEFT JOIN settings s ON s.key='partner-read:'||recipient.id||':'||pr.id
      WHERE ${partnerScope} AND json_valid(pr.payload)
    ), categorized AS (
      SELECT inbox.*,selection.unread_only,selection.selectedCategory='all' OR inbox.category=selection.selectedCategory categoryMatch
      FROM inbox CROSS JOIN selection
    ), page AS (
      SELECT * FROM categorized WHERE categoryMatch AND (NOT unread_only OR readAt IS NULL)
      ORDER BY createdAt DESC,id DESC LIMIT ? OFFSET ?
    ), totals AS (
      SELECT COUNT(*) FILTER (WHERE readAt IS NULL) unread,
        COUNT(*) FILTER (WHERE categoryMatch AND readAt IS NULL) categoryUnread,
        COUNT(*) FILTER (WHERE categoryMatch AND (NOT unread_only OR readAt IS NULL)) total
      FROM categorized
    )
    SELECT page.id,page.category,page.createdAt,page.readAt,totals.*,
      CASE WHEN page.partnerAgentId IS NULL THEN n.title
        ELSE COALESCE(NULLIF(json_extract(pr.payload,'$.company'),''),'Partener nou') END title,
      CASE WHEN page.partnerAgentId IS NULL THEN n.body
        ELSE u.name||COALESCE(' · '||NULLIF(json_extract(pr.payload,'$.location'),''),'')
          ||COALESCE(' · '||NULLIF(json_extract(pr.payload,'$.county'),''),'') END body,
      COALESCE(n.target_type,'partner') targetType,COALESCE(n.target_id,pr.id) targetId
    FROM recipient CROSS JOIN totals LEFT JOIN page ON 1=1
    LEFT JOIN notifications n ON page.partnerAgentId IS NULL AND n.id=page.rawId
    LEFT JOIN partner_requests pr ON page.partnerAgentId IS NOT NULL AND pr.id=page.rawId
    LEFT JOIN users u ON u.id=page.partnerAgentId
    ORDER BY page.createdAt DESC,page.id DESC
  ) AS notification_feed ORDER BY createdAt DESC,id DESC`, `SELECT * FROM (
    WITH recipient AS (SELECT id,role,manager_scope FROM "application".users WHERE id=$1 AND ${postgresGuard(guard,1)}),
    selection("selectedCategory",unread_only) AS (VALUES ($${guard.args.length+2}::text,$${guard.args.length+3}::integer)),
    inbox AS (
      SELECT n.id "rawId",n.id,n.category,n.created_at "createdAt",n.read_at "readAt",NULL::text "partnerAgentId"
      FROM recipient JOIN "application".notifications n ON n.recipient_id=recipient.id
      WHERE ${notificationRecipientScopePostgresql(user.id)}
      UNION ALL
      SELECT pr.id,'partner:'||pr.id,'partner',pr.created_at,s.value,pr.agent_id
      FROM recipient CROSS JOIN "application".partner_requests pr
      LEFT JOIN "application".settings s ON s.key='partner-read:'||recipient.id||':'||pr.id
      WHERE ${partnerScopePostgresql} AND pg_catalog.pg_input_is_valid(pr.payload,'json')
    ), categorized AS (
      SELECT inbox.*,selection.unread_only,selection."selectedCategory"='all' OR inbox.category=selection."selectedCategory" "categoryMatch"
      FROM inbox CROSS JOIN selection
    ), page AS (
      SELECT * FROM categorized WHERE "categoryMatch" AND (unread_only=0 OR "readAt" IS NULL)
      ORDER BY "createdAt" DESC,id DESC LIMIT $${guard.args.length+4} OFFSET $${guard.args.length+5}
    ), totals AS (
      SELECT COUNT(*) FILTER (WHERE "readAt" IS NULL) unread,
        COUNT(*) FILTER (WHERE "categoryMatch" AND "readAt" IS NULL) "categoryUnread",
        COUNT(*) FILTER (WHERE "categoryMatch" AND (unread_only=0 OR "readAt" IS NULL)) total FROM categorized
    )
    SELECT page.id,page.category,page."createdAt",page."readAt",totals.*,
      CASE WHEN page."partnerAgentId" IS NULL THEN n.title
        ELSE COALESCE(NULLIF(${applicationJsonText('pr.payload',['company'],'postgresql')},''),'Partener nou') END title,
      CASE WHEN page."partnerAgentId" IS NULL THEN n.body
        ELSE u.name||COALESCE(' · '||NULLIF(${applicationJsonText('pr.payload',['location'],'postgresql')},''),'')
          ||COALESCE(' · '||NULLIF(${applicationJsonText('pr.payload',['county'],'postgresql')},''),'') END body,
      COALESCE(n.target_type,'partner') "targetType",COALESCE(n.target_id,pr.id) "targetId"
    FROM recipient CROSS JOIN totals LEFT JOIN page ON TRUE
    LEFT JOIN "application".notifications n ON page."partnerAgentId" IS NULL AND n.id=page."rawId"
    LEFT JOIN "application".partner_requests pr ON page."partnerAgentId" IS NOT NULL AND pr.id=page."rawId"
    LEFT JOIN "application".users u ON u.id=page."partnerAgentId"
    ORDER BY page."createdAt" DESC,page.id DESC
  ) AS notification_feed ORDER BY "createdAt" DESC,id DESC`)).bind(user.id, ...guard.args, filters.category, Number(filters.unreadOnly), filters.limit, filters.offset).all<DbRow>();
  const first = result.results[0];
  if (!first) fail(409, 'Sesiunea sau accesul s-a schimbat. Reîncarcă aplicația.');
  const items = result.results
    .filter(row => row.id !== null)
    .map(({ id, category, title, body, targetType, targetId, createdAt, readAt }) =>
      ({ id, category, title: String(title), body, targetType, targetId, createdAt, readAt }));
  return {
    items, unread: safeSqlInteger(first.unread), categoryUnread: safeSqlInteger(first.categoryUnread), total: safeSqlInteger(first.total),
    hasMore: filters.offset + items.length < safeSqlInteger(first.total),
  };
}

async function markRead(req: Request, user: User, guard: Guard) {
  const body = await jsonBody(req);
  const selectedCategory = category(body.category);
  const all = body.all === true;
  const ids = body.ids;
  if ((all && ids !== undefined) || (!all && (!Array.isArray(ids) || ids.length < 1 || ids.length > pageSize ||
    ids.some(id => typeof id !== 'string' || !/^(?:partner:)?[0-9a-f-]{36}$/i.test(id))))) {
    fail(400, 'Notificările selectate sunt invalide.');
  }
  const nativeIds: string[] = [];
  const partnerIds: string[] = [];
  if (Array.isArray(ids)) {
    for (const id of new Set<string>(ids)) {
      if (id.startsWith(legacyPrefix)) partnerIds.push(id.slice(legacyPrefix.length));
      else nativeIds.push(id);
    }
  }

  const statements = [];
  const now = new Date().toISOString();
  if (all || nativeIds.length) {
    const selection = all ? "(?='all' OR n.category=?)" : `n.id IN (${nativeIds.map(() => '?').join(',')})`;
    const offset=2+guard.args.length;
    const pgSelection=all ? `($${offset+1}::text='all' OR n.category=$${offset+2})`
      : `n.id IN (${nativeIds.map((_,i)=>'$'+(offset+i+1)).join(',')})`;
    statements.push(db().prepare(sqlQuery('write',`
      UPDATE notifications SET read_at=? WHERE id IN (
        SELECT n.id FROM notifications n JOIN (SELECT id,role,manager_scope FROM users WHERE id=? AND ${guard.sql}) recipient ON n.recipient_id=recipient.id
        WHERE n.read_at IS NULL AND ${notificationRecipientScope(user.id)} AND ${selection}
      )`, `UPDATE "application".notifications SET read_at=$1 WHERE id IN (
        SELECT n.id FROM "application".notifications n JOIN (SELECT id,role,manager_scope FROM "application".users WHERE id=$2 AND ${postgresGuard(guard,2)}) recipient ON n.recipient_id=recipient.id
        WHERE n.read_at IS NULL AND ${notificationRecipientScopePostgresql(user.id)} AND ${pgSelection}
      )`)).bind(now, user.id, ...guard.args, ...(all ? [selectedCategory, selectedCategory] : nativeIds)));
  }
  if ((all && (selectedCategory === 'all' || selectedCategory === 'partner')) || partnerIds.length) {
    const selection = all ? '1' : `pr.id IN (${partnerIds.map(() => '?').join(',')})`;
    const offset=2+guard.args.length;
    const pgSelection=all ? 'TRUE' : `pr.id IN (${partnerIds.map((_,i)=>'$'+(offset+i+1)).join(',')})`;
    statements.push(db().prepare(sqlQuery('write',`
      INSERT INTO settings(key,value)
      SELECT 'partner-read:'||recipient.id||':'||pr.id,?
      FROM (SELECT id,role,manager_scope FROM users WHERE id=? AND ${guard.sql}) recipient
      CROSS JOIN partner_requests pr WHERE ${partnerScope} AND json_valid(pr.payload) AND ${selection}
      ON CONFLICT(key) DO NOTHING`, `INSERT INTO "application".settings(key,value)
      SELECT 'partner-read:'||recipient.id||':'||pr.id,$1 FROM
      (SELECT id,role,manager_scope FROM "application".users WHERE id=$2 AND ${postgresGuard(guard,2)}) recipient
      CROSS JOIN "application".partner_requests pr WHERE ${partnerScopePostgresql} AND pg_catalog.pg_input_is_valid(pr.payload,'json') AND ${pgSelection}
      ON CONFLICT(key) DO NOTHING`)).bind(now, user.id, ...guard.args, ...partnerIds));
  }
  if (statements.length) await db().batch(statements);
  return feed(user, guard, { category: selectedCategory, unreadOnly: body.unread === true, limit: pageSize, offset: 0 });
}

export async function notificationCenter(req: Request, user: User, path: string[]): Promise<Response | null> {
  if (path.length !== 2 || path[0] !== 'notifications') return null;
  if (path[1] === 'feed' && req.method === 'GET') {
    return response(await feed(user, operationalWriteGuard(req, user), readFilters(req)));
  }
  if (path[1] === 'read' && req.method === 'POST') {
    return response(await markRead(req, user, operationalWriteGuard(req, user)));
  }
  return null;
}
