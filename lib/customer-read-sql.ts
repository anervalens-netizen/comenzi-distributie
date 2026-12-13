// SQL fragments for a query with application.customers c. The original
// SECURITY DEFINER functions remain authoritative for noncanonical cases.
// Reject escaped Unicode (including NUL and surrogates), duplicate keys and
// documents whose nesting might exceed the token parser's limit.
function ordinaryObject(source: 'c.data' | 'm.summary') {
  return `CASE WHEN strpos(${source},chr(92)||'u')=0
 AND length(${source})-length(translate(${source},'[{',''))<=1000
 THEN ${source} IS JSON OBJECT WITH UNIQUE KEYS ELSE false END`;
}

export function customerFieldSql(key: 'name' | 'cui' | 'positionQuality', type: 'value' | 'text') {
  const source = key === 'positionQuality' ? 'm.summary' : 'c.data';
  const original = `application.business_json_${type}(${source},ARRAY['${key}'])`;
  const value = `${source}::json->>'${key}'`;
  const fast = type === 'value' ? `to_json(${value})` : value;
  return `(CASE WHEN ${ordinaryObject(source)} THEN
    CASE WHEN COALESCE(json_typeof(${source}::json->'${key}'),'null') IN ('string','null')
      THEN ${fast} ELSE ${original} END
    ELSE ${original} END)`;
}

// Keep caller ACL and optional warehouse restriction as independent predicates.
// An assignment can match a different warehouse in the same customer record.
export function customerScopeSql(
  mode: 'agent' | 'manager' | 'filter',
  parameter: number,
) {
  if (!Number.isSafeInteger(parameter) || parameter < 1)
    throw new Error('Invalid parameter index');
  const p = '$' + parameter;
  const members =
    '"application".business_customer_members(c.data,c.warehouse_id) w';
  const selected = `SELECT value FROM json_array_elements_text(${p}::json) AS ids(value)`;
  const assigned = `FROM "application".users a JOIN "application".manager_agents ma ON ma.agent_id=a.id WHERE ma.manager_id=${p} AND a.active=1`;
  const keys =
    mode === 'agent'
      ? `ARRAY[${p}]::text[]`
      : mode === 'manager'
        ? `ARRAY(SELECT a.warehouse_id ${assigned})`
        : `ARRAY(${selected})`;
  const original =
    mode === 'manager'
      ? `EXISTS (SELECT 1 FROM ${members} JOIN "application".users a ON a.warehouse_id=w.value JOIN "application".manager_agents ma ON ma.agent_id=a.id WHERE ma.manager_id=${p} AND a.active=1)`
      : `EXISTS (SELECT 1 FROM ${members} WHERE w.kind='text' AND w.value ${mode === 'agent' ? '=' + p : 'IN (' + selected + ')'})`;
  const membership = `(SELECT CASE WHEN CASE WHEN json_typeof(t.m)='array' THEN
      NOT EXISTS(SELECT 1 FROM json_array_elements(t.m) el WHERE json_typeof(el)<>'string')
      ELSE false END
    THEN ARRAY(SELECT json_array_elements_text(t.m)) COLLATE "C" && ${keys} COLLATE "C"
    ELSE ${original} END
    FROM (SELECT CASE WHEN c.warehouse_id IS NOT NULL AND ${ordinaryObject('c.data')}
      THEN COALESCE(NULLIF((c.data::json->'warehouseIds')::text,'null')::json,json_build_array(c.warehouse_id))
      END m OFFSET 0) t)`;
  if (mode !== 'agent') return membership;
  // A text warehouse must be the fallback, a literal JSON string, or encoded
  // with escapes (including embedded JSON). Reject only impossible matches.
  // A hit anywhere in the document never grants access on its own.
  return `((c.warehouse_id=${p} OR strpos(c.data,chr(92))>0
    OR strpos(c.data,to_json(${p}::text)::text)>0) AND ${membership})`;
}
