// SQL and server configuration for main's shared read-only login. Pure
// builders, so the exact privilege contract is testable without PostgreSQL.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

export const READONLY_ROLE = "lizardtail_readonly";
const role = READONLY_ROLE;

/** Client-side SCRAM-SHA-256 verifier, so the plaintext never reaches the server. */
export function scramVerifier(
  password: string,
  salt = randomBytes(16),
  iterations = 4096,
) {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** pg_hba rules prepended to main's hba_file: the reader may reach only `app`. */
export const HBA_RULES = [
  `host app ${role} all scram-sha-256`,
  `host all ${role} all reject`,
  `local all ${role} reject`,
];
export const HBA_BEGIN = `# BEGIN ${role} (managed by lizardtail)`;
export const HBA_END = `# END ${role}`;
/** Shell script (argument $1: hba_file) that replaces Lizardtail's block idempotently. */
export const HBA_SCRIPT = `set -eu
f="$1"
{ printf '%s\\n' '${HBA_BEGIN}' ${HBA_RULES.map((r) => `'${r}'`).join(" ")} '${HBA_END}'
  sed '/^# BEGIN ${role} /,/^# END ${role}$/d' "$f"; } > "$f.lizardtail"
cat "$f.lizardtail" > "$f"
rm "$f.lizardtail"`;

/** Committed before setup so a failed validation leaves the reader unable to log in. */
export const SUSPEND_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN
    CREATE ROLE ${role} NOLOGIN;
  END IF;
END $$;
ALTER ROLE ${role} NOLOGIN;
`;
export const TERMINATE_SQL = `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename = '${role}';
`;

// Ordinary roles keep privileges that Lizardtail moves off PUBLIC.
const ordinaryRoles = `SELECT quote_ident(rolname) AS r FROM pg_roles
    WHERE rolname !~ '^pg_' AND rolname <> '${role}' AND NOT rolsuper`;

/**
 * One transaction: explicit read grants, PUBLIC write paths moved to ordinary
 * roles, validation, and LOGIN only as the last statement. Any failed check
 * rolls everything back, leaving the role NOLOGIN from SUSPEND_SQL.
 */
export function setupSql(verifier: string) {
  if (
    !/^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(
      verifier,
    )
  )
    throw Error("Invalid SCRAM verifier");
  return `BEGIN;
ALTER ROLE ${role} WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT PASSWORD '${verifier}';
ALTER ROLE ${role} SET default_transaction_read_only = on;
DO $$
DECLARE x record; o record;
BEGIN
  -- No inherited privileges at all (e.g. pg_read_all_data, which reads pg_authid).
  FOR x IN SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
           WHERE m.member = '${role}'::regrole LOOP
    EXECUTE format('REVOKE %I FROM ${role}', x.rolname);
  END LOOP;
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM ${role}', current_database());
  -- Temporary objects: PUBLIC loses TEMPORARY on this database; ordinary roles keep it.
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  FOR o IN ${ordinaryRoles} LOOP
    EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO %s', current_database(), o.r);
  END LOOP;
  IF EXISTS (SELECT FROM pg_namespace WHERE nspname = 'public') THEN
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  END IF;
  -- Large objects need no table privilege to create: move the creators off PUBLIC.
  FOR x IN SELECT p.oid::regprocedure AS f FROM pg_proc p
           WHERE p.oid IN ('lo_create(oid)'::regprocedure, 'lo_creat(integer)'::regprocedure,
                           'lo_from_bytea(oid,bytea)'::regprocedure, 'lo_import(text)'::regprocedure,
                           'lo_import(text,oid)'::regprocedure)
             AND has_function_privilege('public', p.oid, 'EXECUTE') LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', x.f);
    FOR o IN ${ordinaryRoles} LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s', x.f, o.r);
    END LOOP;
  END LOOP;
  -- SECURITY DEFINER routines run with their owner's rights: same treatment.
  FOR x IN SELECT p.oid::regprocedure AS f, p.prokind FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.prosecdef AND n.nspname <> 'pg_catalog'
             AND has_function_privilege('public', p.oid, 'EXECUTE') LOOP
    EXECUTE format('REVOKE EXECUTE ON %s %s FROM PUBLIC',
                   CASE x.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, x.f);
    FOR o IN ${ordinaryRoles} LOOP
      EXECUTE format('GRANT EXECUTE ON %s %s TO %s',
                     CASE x.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, x.f, o.r);
    END LOOP;
  END LOOP;
  -- Explicit reads of the app's own schemas only (never system catalogs beyond PUBLIC defaults).
  FOR x IN SELECT nspname FROM pg_namespace
           WHERE nspname NOT IN ('pg_catalog', 'information_schema')
             AND nspname !~ '^pg_(toast|temp_)' LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM ${role}', x.nspname);
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM ${role}', x.nspname);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM ${role}', x.nspname);
    EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA %I FROM ${role}', x.nspname);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO ${role}', x.nspname);
    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO ${role}', x.nspname);
    EXECUTE format('GRANT SELECT ON ALL SEQUENCES IN SCHEMA %I TO ${role}', x.nspname);
  END LOOP;
END $$;
-- Future tables/sequences created by the app's owner role are readable at once.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO ${role};
ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON SEQUENCES TO ${role};
${validateSql}
ALTER ROLE ${role} LOGIN;
COMMIT;
`;
}

/** Fail closed: every effective way for the reader to persist or escalate. */
export const validateSql = `DO $$
DECLARE r oid := '${role}'::regrole; bad text;
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE oid = r AND (rolsuper OR rolcreatedb OR rolcreaterole
             OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION '${role} has elevated role attributes; refusing shared access';
  END IF;
  IF EXISTS (SELECT FROM pg_auth_members WHERE member = r) THEN
    RAISE EXCEPTION '${role} has role memberships; refusing shared access';
  END IF;
  IF has_database_privilege(r, current_database(), 'CREATE')
     OR has_database_privilege(r, current_database(), 'TEMPORARY') THEN
    RAISE EXCEPTION '${role} can create schemas or temporary objects; refusing shared access';
  END IF;
  SELECT nspname INTO bad FROM pg_namespace WHERE has_schema_privilege(r, oid, 'CREATE') LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '${role} can create objects in schema %; refusing shared access', bad;
  END IF;
  SELECT c.oid::regclass::text INTO bad FROM pg_class c
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
      -- UPDATE on pg_settings is only a session-local SET.
      AND c.oid <> 'pg_catalog.pg_settings'::regclass
      AND (has_any_column_privilege(r, c.oid, 'INSERT')
        OR has_any_column_privilege(r, c.oid, 'UPDATE')
        OR has_table_privilege(r, c.oid, 'DELETE')
        OR has_table_privilege(r, c.oid, 'TRUNCATE')
        OR has_table_privilege(r, c.oid, 'TRIGGER')
        OR has_any_column_privilege(r, c.oid, 'REFERENCES')) LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '${role} can write % (table or column grant, e.g. to PUBLIC); revoke it or use database.features "copy"', bad;
  END IF;
  SELECT c.oid::regclass::text INTO bad FROM pg_class c
    WHERE c.relkind = 'S' AND (has_sequence_privilege(r, c.oid, 'UPDATE')
                            OR has_sequence_privilege(r, c.oid, 'USAGE')) LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '${role} can advance sequence %; refusing shared access', bad;
  END IF;
  SELECT p.oid::regprocedure::text INTO bad FROM pg_proc p
    WHERE (p.prosecdef OR p.oid IN ('lo_create(oid)'::regprocedure, 'lo_creat(integer)'::regprocedure,
                                    'lo_from_bytea(oid,bytea)'::regprocedure, 'lo_import(text)'::regprocedure,
                                    'lo_import(text,oid)'::regprocedure))
      AND has_function_privilege(r, p.oid, 'EXECUTE') LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '${role} can execute % (SECURITY DEFINER or large-object creator); refusing shared access', bad;
  END IF;
  IF current_setting('lo_compat_privileges')::boolean THEN
    RAISE EXCEPTION 'lo_compat_privileges disables large-object checks; refusing shared access';
  END IF;
  IF EXISTS (SELECT FROM pg_largeobject_metadata m, aclexplode(m.lomacl) a
             WHERE a.privilege_type = 'UPDATE' AND a.grantee IN (0, r)) THEN
    RAISE EXCEPTION '${role} can update a large object; refusing shared access';
  END IF;
  IF EXISTS (SELECT FROM pg_foreign_server s WHERE has_server_privilege(r, s.oid, 'USAGE')) THEN
    RAISE EXCEPTION '${role} can use a foreign server; refusing shared access';
  END IF;
  IF has_table_privilege(r, 'pg_catalog.pg_authid', 'SELECT') THEN
    RAISE EXCEPTION '${role} can read pg_authid; refusing shared access';
  END IF;
  IF (SELECT array_agg(format('%s %s %s %s', type, array_to_string(database, ','),
                              array_to_string(user_name, ','), auth_method) ORDER BY line_number)
      FROM (SELECT * FROM pg_hba_file_rules ORDER BY line_number LIMIT 3) h)
     IS DISTINCT FROM ARRAY['host app ${role} scram-sha-256', 'host all ${role} reject',
                            'local all ${role} reject']
     OR EXISTS (SELECT FROM pg_hba_file_rules WHERE error IS NOT NULL) THEN
    RAISE EXCEPTION 'pg_hba.conf does not restrict ${role} to the app database; refusing shared access';
  END IF;
END $$;`;
