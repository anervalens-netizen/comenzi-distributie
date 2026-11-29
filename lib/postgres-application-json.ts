import {sqlIdentifier} from './sql-database';

/** Additive readers over the qualified raw-token parser. No jsonb conversion. */
const SQL=String.raw`CREATE FUNCTION @s@."_business_json_path"(raw text,path text[])
RETURNS text[] LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE value text[]; member text;
BEGIN
 value:=@s@."_customer_json_tokens"(raw);
 IF value IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='malformed JSON'; END IF;
 IF cardinality(path)<1 OR cardinality(path)>16 OR array_position(path,NULL) IS NOT NULL THEN
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid application JSON path';
 END IF;
 FOREACH member IN ARRAY path LOOP
  value:=@s@."_customer_json_member"(value,member);
  IF value IS NULL THEN RETURN NULL; END IF;
 END LOOP;
 RETURN value;
END $body$;
-- application-json --
CREATE FUNCTION @s@."business_json_text"(raw text,path text[])
RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE value text[]; scalar text[];
BEGIN
 value:=@s@."_business_json_path"(raw,path);
 IF value IS NULL OR value[1]='null' THEN RETURN NULL; END IF;
 scalar:=@s@."_customer_json_scalar"(value);
 IF scalar[1]='real' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Application JSON REAL text conversion requires eligibility'; END IF;
 RETURN scalar[2];
END $body$;
-- application-json --
CREATE FUNCTION @s@."business_json_value"(raw text,path text[])
RETURNS json LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE value text[]; scalar text[]; integer_value bigint;
BEGIN
 value:=@s@."_business_json_path"(raw,path);
 IF value IS NULL OR value[1]='null' THEN RETURN NULL; END IF;
 scalar:=@s@."_customer_json_scalar"(value);
 IF scalar[1]='text' THEN RETURN to_json(scalar[2]); END IF;
 IF scalar[1]='integer' THEN
  integer_value:=scalar[2]::bigint;
  IF integer_value NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN
   RAISE EXCEPTION USING ERRCODE='22003',MESSAGE='Application JSON integer exceeds the native JavaScript safe range';
  END IF;
  RETURN to_json(integer_value);
 END IF;
 -- JSON transport preserves the numeric value (including real negative zero).
 -- Containers above are transported as compact TEXT, preserving their lexemes.
 RETURN value[1]::json;
END $body$;
-- application-json --
CREATE FUNCTION @s@."business_customer_members"(raw text,fallback text)
RETURNS TABLE(kind text,value text) LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE tokens text[]; members text[]; child text[]; scalar text[]; at integer; last_at integer;
BEGIN
 tokens:=@s@."_customer_json_tokens"(raw);
 IF tokens IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='malformed JSON'; END IF;
 members:=@s@."_customer_json_member"(tokens,'warehouseIds');
 IF members IS NULL OR members[1]='null' THEN kind:='text';value:=fallback;RETURN NEXT;RETURN;END IF;
 IF left(members[1],1)='"' THEN
  members:=@s@."_customer_json_tokens"(members[1]::json #>> ARRAY[]::text[]);
  IF members IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='malformed embedded membership JSON'; END IF;
 END IF;
 at:=CASE WHEN members[1] IN ('{','[') THEN 2 ELSE 1 END;
 WHILE at<=cardinality(members) LOOP
  IF members[1] IN ('{','[') AND at=cardinality(members) THEN EXIT; END IF;
  IF members[1]='{' THEN at:=at+2; END IF;
  last_at:=@s@."_customer_json_end"(members,at);child:=members[at:last_at];
  IF child[1]='null' THEN kind:='null';value:=NULL;
  ELSE
   scalar:=@s@."_customer_json_scalar"(child);kind:=scalar[1];value:=scalar[2];
   IF kind='real' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Customer membership REAL text conversion requires eligibility'; END IF;
  END IF;
  RETURN NEXT;
  IF members[1] NOT IN ('{','[') THEN EXIT; END IF;
  at:=last_at+2;
 END LOOP;
END $body$;
-- application-json --
CREATE FUNCTION @s@."business_add_warehouse"(raw text,fallback text,warehouse text)
RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE tokens text[]; members text[]; replacement text[]; at integer:=2; last_at integer; member text;
BEGIN
 tokens:=@s@."_customer_json_tokens"(raw);
 IF tokens IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='malformed JSON'; END IF;
 IF tokens[1]<>'{' THEN RETURN array_to_string(tokens,'');END IF;
 members:=@s@."_customer_json_member"(tokens,'warehouseIds');
 IF members IS NULL OR members[1]='null' THEN members:=ARRAY['[',to_json(fallback)::text,']'];
 ELSIF left(members[1],1)='"' THEN
  members:=@s@."_customer_json_tokens"(members[1]::json #>> ARRAY[]::text[]);
  IF members IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='malformed embedded membership JSON';END IF;
 END IF;
 replacement:=members;
 IF members[1]='[' THEN
  replacement:=members[1:cardinality(members)-1]
   ||CASE WHEN cardinality(members)=2 THEN ARRAY[]::text[] ELSE ARRAY[','] END
   ||ARRAY[to_json(warehouse)::text,']'];
 END IF;
 WHILE at<cardinality(tokens) LOOP
  member:=tokens[at]::json #>> ARRAY[]::text[];last_at:=@s@."_customer_json_end"(tokens,at+2);
  IF member COLLATE "C"='warehouseIds' COLLATE "C" THEN
   RETURN array_to_string(tokens[1:at+1]||replacement||tokens[last_at+1:cardinality(tokens)],'');
  END IF;
  at:=last_at+2;
 END LOOP;
 RETURN array_to_string(tokens[1:cardinality(tokens)-1]
  ||CASE WHEN cardinality(tokens)=2 THEN ARRAY[]::text[] ELSE ARRAY[','] END
  ||ARRAY['"warehouseIds"',':']||replacement||ARRAY['}'],'');
END $body$`;

export const APPLICATION_JSON_FUNCTIONS=Object.freeze([
 {name:'_business_json_path',args:'text,text[]',public:false},
 {name:'business_json_text',args:'text,text[]',public:true},
 {name:'business_json_value',args:'text,text[]',public:true},
 {name:'business_customer_members',args:'text,text',public:true},
 {name:'business_add_warehouse',args:'text,text,text',public:true},
]);
export function applicationJsonStatements(schema:string):readonly string[]{
 if(schema.startsWith('pg_')||['public','information_schema'].includes(schema))throw new Error('Reserved application schema');
 return Object.freeze(SQL.split('\n-- application-json --\n').map(statement=>statement.replaceAll('@s@',sqlIdentifier(schema))));
}
