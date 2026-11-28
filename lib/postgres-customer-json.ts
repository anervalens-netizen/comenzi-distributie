import { sqlIdentifier } from './sql-database';

/** SQL helpers for raw TEXT customer storage. No connection or runtime selection. */
const SQL = String.raw`CREATE FUNCTION @schema@."_customer_json_tokens"(raw pg_catalog.text)
RETURNS pg_catalog.text[]
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE tokens pg_catalog.text[]; token pg_catalog.text; depth pg_catalog.int4 := 0;
BEGIN
 SELECT COALESCE(pg_catalog.array_agg(x.parts[1] ORDER BY x.ordinality), ARRAY[]::pg_catalog.text[])
 INTO tokens
 FROM pg_catalog.regexp_matches(raw,
  $customer_token$("([^"\\]|\\.)*"|[{}\[\],:]|[^"{}\[\],: \t\r\n]+)$customer_token$, 'g')
 WITH ORDINALITY AS x(parts, ordinality);
 FOREACH token IN ARRAY tokens LOOP
  IF token IN ('{','[') THEN
   depth := depth + 1;
   IF depth > 1000 THEN RETURN NULL; END IF;
  ELSIF token IN ('}',']') THEN depth := depth - 1;
  END IF;
 END LOOP;
 IF NOT pg_catalog.pg_input_is_valid(raw,'pg_catalog.json') THEN RETURN NULL; END IF;
 -- PostgreSQL TEXT cannot represent decoded NUL or an unpaired surrogate.
 -- Fail explicitly instead of substituting or silently normalizing that text.
 FOREACH token IN ARRAY tokens LOOP
  IF pg_catalog.left(token,1)='"' THEN
   PERFORM token::pg_catalog.json #>> ARRAY[]::pg_catalog.text[];
  END IF;
 END LOOP;
 RETURN tokens;
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_json_end"(tokens pg_catalog.text[], start_at pg_catalog.int4)
RETURNS pg_catalog.int4
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE at pg_catalog.int4 := start_at; depth pg_catalog.int4 := 0;
BEGIN
 IF tokens[start_at] NOT IN ('{','[') THEN RETURN start_at; END IF;
 WHILE at <= pg_catalog.cardinality(tokens) LOOP
  IF tokens[at] IN ('{','[') THEN depth := depth + 1;
  ELSIF tokens[at] IN ('}',']') THEN
   depth := depth - 1;
   IF depth=0 THEN RETURN at; END IF;
  END IF;
  at := at + 1;
 END LOOP;
 RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid customer JSON token boundary';
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_json_member"(tokens pg_catalog.text[], member_name pg_catalog.text)
RETURNS pg_catalog.text[]
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE at pg_catalog.int4 := 2; last_at pg_catalog.int4; key pg_catalog.text;
BEGIN
 IF tokens[1]<>'{' THEN RETURN NULL; END IF;
 WHILE at < pg_catalog.cardinality(tokens) LOOP
  key := tokens[at]::pg_catalog.json #>> ARRAY[]::pg_catalog.text[];
  last_at := @schema@."_customer_json_end"(tokens,at+2);
  IF key COLLATE "C" = member_name COLLATE "C" THEN RETURN tokens[at+2:last_at]; END IF;
  at := last_at + 2;
 END LOOP;
 RETURN NULL;
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_json_scalar"(tokens pg_catalog.text[])
RETURNS pg_catalog.text[]
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE value pg_catalog.text; exact_integer pg_catalog.numeric;
BEGIN
 -- This is the SQL value after SQLite COALESCE(json_extract(...),'').
 IF tokens IS NULL OR tokens[1]='null' THEN RETURN ARRAY['text','']; END IF;
 value := tokens[1];
 IF value IN ('{','[') THEN
  RETURN ARRAY['text',pg_catalog.array_to_string(tokens,'')];
 ELSIF pg_catalog.left(value,1)='"' THEN
  RETURN ARRAY['text',value::pg_catalog.json #>> ARRAY[]::pg_catalog.text[]];
 ELSIF value='true' THEN RETURN ARRAY['integer','1'];
 ELSIF value='false' THEN RETURN ARRAY['integer','0'];
 END IF;
 IF value COLLATE "C" ~ '^-?[0-9]+$'
  AND pg_catalog.length(pg_catalog.ltrim(value,'-')) <= 19 THEN
  exact_integer := value::pg_catalog.numeric;
  IF exact_integer BETWEEN '-9223372036854775808'::pg_catalog.numeric AND '9223372036854775807'::pg_catalog.numeric THEN
   RETURN ARRAY['integer',exact_integer::pg_catalog.int8::pg_catalog.text];
  END IF;
 END IF;
 IF NOT pg_catalog.pg_input_is_valid(value,'pg_catalog.float8') THEN
  RAISE EXCEPTION USING ERRCODE='22003',MESSAGE='Customer JSON numeric value requires snapshot eligibility';
 END IF;
 RETURN ARRAY['real',value];
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_json_distinct"(left_tokens pg_catalog.text[], right_tokens pg_catalog.text[])
RETURNS pg_catalog.bool
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE a pg_catalog.text[]; b pg_catalog.text[]; integer_value pg_catalog.int8; real_value pg_catalog.float8;
BEGIN
 a := @schema@."_customer_json_scalar"(left_tokens);
 b := @schema@."_customer_json_scalar"(right_tokens);
 IF a[1]='text' OR b[1]='text' THEN
  RETURN a[1]<>b[1] OR a[2] COLLATE "C" IS DISTINCT FROM b[2] COLLATE "C";
 ELSIF a[1]='integer' AND b[1]='integer' THEN RETURN a[2]::pg_catalog.int8 <> b[2]::pg_catalog.int8;
 ELSIF a[1]='real' AND b[1]='real' THEN RETURN a[2]::pg_catalog.float8 <> b[2]::pg_catalog.float8;
 END IF;
 IF a[1]='integer' THEN integer_value:=a[2]::pg_catalog.int8; real_value:=b[2]::pg_catalog.float8;
 ELSE integer_value:=b[2]::pg_catalog.int8; real_value:=a[2]::pg_catalog.float8;
 END IF;
 -- Never round an int64 to float64 before proving that its integral part agrees.
 IF real_value < '-9223372036854775808'::pg_catalog.float8
  OR real_value >= '9223372036854775808'::pg_catalog.float8 THEN RETURN true; END IF;
 IF integer_value <> pg_catalog.trunc(real_value)::pg_catalog.int8 THEN RETURN true; END IF;
 RETURN integer_value::pg_catalog.float8 <> real_value;
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_address_changed"(old_raw pg_catalog.text,new_raw pg_catalog.text)
RETURNS pg_catalog.bool
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE a pg_catalog.text[]; b pg_catalog.text[]; field pg_catalog.text;
BEGIN
 a := @schema@."_customer_json_tokens"(old_raw);
 b := @schema@."_customer_json_tokens"(new_raw);
 IF a IS NULL OR b IS NULL THEN RETURN true; END IF;
 FOREACH field IN ARRAY ARRAY['address','city','county'] LOOP
  IF @schema@."_customer_json_distinct"(@schema@."_customer_json_member"(a,field),@schema@."_customer_json_member"(b,field))
   THEN RETURN true; END IF;
 END LOOP;
 RETURN false;
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_county_distinct"(raw pg_catalog.text,county pg_catalog.text)
RETURNS pg_catalog.bool
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE tokens pg_catalog.text[]; value pg_catalog.text[]; scalar pg_catalog.text[];
BEGIN
 tokens := @schema@."_customer_json_tokens"(raw);
 IF tokens IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='malformed JSON'; END IF;
 value := @schema@."_customer_json_member"(tokens,'county');
 -- County repair uses IS NOT directly, without COALESCE.
 IF value IS NULL OR value[1]='null' THEN RETURN true; END IF;
 scalar := @schema@."_customer_json_scalar"(value);
 -- The scalar subquery on the native county TEXT column supplies TEXT affinity.
 -- INTEGER/boolean converts exactly. SQLite REAL-to-TEXT formatting is a
 -- separate eligibility gate; PostgreSQL's formatter is not a substitute.
 IF scalar[1]='real' THEN
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Customer county REAL text comparison requires snapshot eligibility';
 END IF;
 RETURN scalar[2] COLLATE "C" IS DISTINCT FROM county COLLATE "C";
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_set_county"(raw pg_catalog.text,county pg_catalog.text)
RETURNS pg_catalog.text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE tokens pg_catalog.text[]; at pg_catalog.int4:=2; last_at pg_catalog.int4; key pg_catalog.text; quoted_county pg_catalog.text;
BEGIN
 tokens := @schema@."_customer_json_tokens"(raw);
 IF tokens IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='malformed JSON'; END IF;
 IF tokens[1]<>'{' THEN RETURN pg_catalog.array_to_string(tokens,''); END IF;
 quoted_county := pg_catalog.to_json(county)::pg_catalog.text;
 WHILE at < pg_catalog.cardinality(tokens) LOOP
  key := tokens[at]::pg_catalog.json #>> ARRAY[]::pg_catalog.text[];
  last_at := @schema@."_customer_json_end"(tokens,at+2);
  IF key COLLATE "C" = 'county' COLLATE "C" THEN
   RETURN pg_catalog.array_to_string(tokens[1:at+1] || ARRAY[quoted_county] || tokens[last_at+1:pg_catalog.cardinality(tokens)],'');
  END IF;
  at := last_at+2;
 END LOOP;
 IF pg_catalog.cardinality(tokens)=2 THEN
  RETURN pg_catalog.array_to_string(ARRAY['{','"county"',':',quoted_county,'}'],'');
 END IF;
 RETURN pg_catalog.array_to_string(tokens[1:pg_catalog.cardinality(tokens)-1] || ARRAY[',','"county"',':',quoted_county,'}'],'');
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_warehouses"(raw pg_catalog.text,fallback pg_catalog.text)
RETURNS SETOF pg_catalog.text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE tokens pg_catalog.text[]; value pg_catalog.text[]; at pg_catalog.int4:=2; last_at pg_catalog.int4;
BEGIN
 tokens:=@schema@."_customer_json_tokens"(raw);
 IF tokens IS NULL OR tokens[1]<>'{' THEN RETURN; END IF;
 value:=@schema@."_customer_json_member"(tokens,'warehouseIds');
 IF value IS NULL OR value[1]='null' THEN RETURN NEXT fallback; RETURN; END IF;
 IF value[1]<>'[' THEN RETURN; END IF;
 WHILE at < pg_catalog.cardinality(value) LOOP
  last_at:=@schema@."_customer_json_end"(value,at);
  IF pg_catalog.left(value[at],1)='"' THEN
   RETURN NEXT (value[at]::pg_catalog.json #>> ARRAY[]::pg_catalog.text[]);
  END IF;
  at:=last_at+2;
 END LOOP;
 RETURN;
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_check_membership"(tokens pg_catalog.text[])
RETURNS pg_catalog.void
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE value pg_catalog.text[]; child pg_catalog.text[]; at pg_catalog.int4; last_at pg_catalog.int4;
BEGIN
 value:=@schema@."_customer_json_member"(tokens,'warehouseIds');
 IF value IS NULL OR value[1]='null' THEN RETURN; END IF;
 IF pg_catalog.left(value[1],1)='"' THEN
  value:=@schema@."_customer_json_tokens"(value[1]::pg_catalog.json #>> ARRAY[]::pg_catalog.text[]);
  IF value IS NULL THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Customer embedded membership requires strict JSON eligibility'; END IF;
 END IF;
 -- json_each enumerates object values, array elements or one scalar. The
 -- shared count consumer then CASTs SQL values to TEXT; REAL is unsupported.
 IF value[1] NOT IN ('{','[') THEN
  IF (@schema@."_customer_json_scalar"(value))[1]='real' THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Customer membership REAL text cast requires snapshot eligibility';
  END IF;
  RETURN;
 END IF;
 at:=2;
 WHILE at < pg_catalog.cardinality(value) LOOP
  IF value[1]='{' THEN at:=at+2; END IF;
  last_at:=@schema@."_customer_json_end"(value,at);
  child:=value[at:last_at];
  IF (@schema@."_customer_json_scalar"(child))[1]='real' THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Customer membership REAL text cast requires snapshot eligibility';
  END IF;
  at:=last_at+2;
 END LOOP;
 RETURN;
END
$customer_json$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_consumer_key"(raw pg_catalog.text)
RETURNS pg_catalog.text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER
SET search_path=pg_catalog
AS $customer_json$
DECLARE tokens pg_catalog.text[]; value pg_catalog.text[]; key pg_catalog.text;
BEGIN
 tokens:=@schema@."_customer_json_tokens"(raw);
 IF tokens IS NULL THEN RETURN NULL; END IF;
 value:=@schema@."_customer_json_member"(tokens,'cui');
 IF value IS NULL THEN RETURN NULL; END IF;
 IF value[1] IN ('{','[') THEN key:=pg_catalog.array_to_string(value,'');
 ELSIF pg_catalog.left(value[1],1)='"' THEN key:=value[1]::pg_catalog.json #>> ARRAY[]::pg_catalog.text[];
 ELSE RETURN NULL;
 END IF;
 -- INTEGER, REAL, boolean and null cannot match the original ASCII GLOB.
 IF key COLLATE "C" ~ '[gG]' AND key COLLATE "C" !~ '[0-9]' THEN RETURN key; END IF;
 RETURN NULL;
END
$customer_json$;`;

export const customerJsonFunctions = Object.freeze(
  [
    {
      name: '_customer_json_tokens',
      args: 'pg_catalog.text',
    },
    {
      name: '_customer_json_end',
      args: 'pg_catalog.text[],pg_catalog.int4',
    },
    {
      name: '_customer_json_member',
      args: 'pg_catalog.text[],pg_catalog.text',
    },
    {
      name: '_customer_json_scalar',
      args: 'pg_catalog.text[]',
    },
    {
      name: '_customer_json_distinct',
      args: 'pg_catalog.text[],pg_catalog.text[]',
    },
    {
      name: '_customer_address_changed',
      args: 'pg_catalog.text,pg_catalog.text',
    },
    {
      name: '_customer_county_distinct',
      args: 'pg_catalog.text,pg_catalog.text',
    },
    {
      name: '_customer_set_county',
      args: 'pg_catalog.text,pg_catalog.text',
    },
    {
      name: '_customer_warehouses',
      args: 'pg_catalog.text,pg_catalog.text',
    },
    {
      name: '_customer_consumer_key',
      args: 'pg_catalog.text',
    },
    {
      name: '_customer_check_membership',
      args: 'pg_catalog.text[]',
    },
  ].map((value) => Object.freeze(value)),
);

export function customerJsonStatements(schema: string): readonly string[] {
  const quoted = sqlIdentifier(schema);
  if (
    schema.startsWith('pg_') ||
    schema === 'public' ||
    schema === 'information_schema'
  )
    throw new Error('Reserved customer schema');
  return Object.freeze(
    SQL.split('\n-- customer-statement --\n').map((value) =>
      value.replaceAll('@schema@', quoted),
    ),
  );
}
