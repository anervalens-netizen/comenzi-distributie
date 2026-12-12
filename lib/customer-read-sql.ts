// SQL fragments for a query with application.customers c. The original
// SECURITY DEFINER functions remain authoritative for noncanonical cases.
// Reject escaped Unicode (including NUL and surrogates), duplicate keys and
// documents whose nesting might exceed the token parser's limit.
const ordinary = `CASE WHEN strpos(c.data,chr(92)||'u')=0
 AND length(c.data)-length(translate(c.data,'[{',''))<=1000
 THEN c.data IS JSON OBJECT WITH UNIQUE KEYS ELSE false END`;

export function customerFieldSql(key: 'name' | 'cui', type: 'value' | 'text') {
  const original = `application.business_json_${type}(c.data,ARRAY['${key}'])`;
  const value = `c.data::json->>'${key}'`;
  const fast = type === 'value' ? `to_json(${value})` : value;
  return `(CASE WHEN ${ordinary} THEN
    CASE WHEN COALESCE(json_typeof(c.data::json->'${key}'),'null') IN ('string','null')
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
  return `(SELECT CASE WHEN CASE WHEN json_typeof(t.m)='array' THEN
      NOT EXISTS(SELECT 1 FROM json_array_elements(t.m) el WHERE json_typeof(el)<>'string')
      ELSE false END
    THEN ARRAY(SELECT json_array_elements_text(t.m)) COLLATE "C" && ${keys} COLLATE "C"
    ELSE ${original} END
    FROM (SELECT CASE WHEN c.warehouse_id IS NOT NULL AND ${ordinary}
      THEN COALESCE(NULLIF((c.data::json->'warehouseIds')::text,'null')::json,json_build_array(c.warehouse_id))
      END m OFFSET 0) t)`;
}
