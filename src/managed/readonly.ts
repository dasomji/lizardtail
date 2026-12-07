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
/**
 * Shell script (argument $1: hba_file) that replaces Lizardtail's block
 * atomically: the new file is written next to the live one (same owner and
 * mode) and renamed into place; the previous version stays as `.lizardtail.prev`.
 * It prints `changed` or `unchanged`; an unchanged file is left untouched.
 */
export const HBA_SCRIPT = `set -eu
f="$1"
tmp="$f.lizardtail.$$"
trap 'rm -f "$tmp"' EXIT
cp -p "$f" "$tmp"
{ printf '%s\\n' '${HBA_BEGIN}' ${HBA_RULES.map((r) => `'${r}'`).join(" ")} '${HBA_END}'
  sed '/^# BEGIN ${role} /,/^# END ${role}$/d' "$f"; } > "$tmp"
if cmp -s "$tmp" "$f"; then echo unchanged; exit 0; fi
cp -p "$f" "$f.lizardtail.prev"
mv -f "$tmp" "$f"
echo changed`;
/** Put the previous hba_file back (argument $1: hba_file), again by rename. */
export const HBA_RESTORE_SCRIPT = `set -eu
f="$1"
[ -f "$f.lizardtail.prev" ] || exit 0
tmp="$f.lizardtail.$$"
trap 'rm -f "$tmp"' EXIT
cp -p "$f.lizardtail.prev" "$tmp"
mv -f "$tmp" "$f"`;
/**
 * The server's parsed hba rules: no errors anywhere, and the first three rules
 * (by rule order across include files on PostgreSQL 16+) are Lizardtail's, in
 * the main hba_file itself.
 */
export const HBA_CHECK_SQL = `DO $$
DECLARE got text[]; bad text;
BEGIN
  SELECT error INTO bad FROM pg_hba_file_rules WHERE error IS NOT NULL LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'pg_hba.conf has an error (%); refusing shared access', bad;
  END IF;
  IF current_setting('server_version_num')::int >= 160000 THEN
    EXECUTE $q$SELECT array_agg(CASE WHEN file_name = current_setting('hba_file')
                                THEN format('%s %s %s %s', type, array_to_string(database, ','),
                                            array_to_string(user_name, ','), auth_method) END
                                ORDER BY rule_number)
               FROM (SELECT * FROM pg_hba_file_rules ORDER BY rule_number LIMIT 3) h$q$ INTO got;
  ELSE
    SELECT array_agg(format('%s %s %s %s', type, array_to_string(database, ','),
                            array_to_string(user_name, ','), auth_method) ORDER BY line_number)
      INTO got FROM (SELECT * FROM pg_hba_file_rules ORDER BY line_number LIMIT 3) h;
  END IF;
  IF got IS DISTINCT FROM ARRAY['host app ${role} scram-sha-256', 'host all ${role} reject',
                                'local all ${role} reject'] THEN
    RAISE EXCEPTION 'pg_hba.conf does not restrict ${role} to the app database; refusing shared access';
  END IF;
END $$;
`;

/**
 * Errors the server would hit when it next loads its configuration from disk:
 * pg_hba_file_rules and pg_file_settings parse the files as they are now, not
 * as loaded. A postgresql.conf entry that only waits for a restart is fine.
 */
export const CONFIG_ERRORS_SQL = `SELECT format('pg_hba.conf line %s: %s', line_number, error)
  FROM pg_hba_file_rules WHERE error IS NOT NULL
UNION ALL
SELECT format('%s line %s: %s (%s)', f.sourcefile, f.sourceline, f.error, f.name)
  FROM pg_file_settings f WHERE f.error IS NOT NULL
   AND NOT EXISTS (SELECT FROM pg_settings s WHERE s.name = f.name AND s.pending_restart);
`;
/** Steps of applying Lizardtail's hba block to main's server, injectable for tests. */
export interface HbaOps {
  /** Errors in the on-disk configuration (CONFIG_ERRORS_SQL). */
  configErrors(): Promise<string[]>;
  /** A durable marker: the file may have been replaced but not yet validated. */
  pending(): Promise<boolean>;
  mark(): Promise<void>;
  unmark(): Promise<void>;
  /** HBA_SCRIPT: replace the block, keeping the previous file; true if changed. */
  write(): Promise<boolean>;
  /** HBA_CHECK_SQL against the on-disk rules. */
  check(): Promise<void>;
  restart(): Promise<void>;
  reload(): Promise<void>;
  /** Disable the reader and drain its sessions. */
  suspend(): Promise<void>;
  /** Put the previous file back while the server runs, and reload. */
  restore(): Promise<void>;
  /** Put the previous file back with the server stopped (or down), then start it. */
  restoreStopped(): Promise<void>;
}
/**
 * Apply the hba block so that main never goes offline for it: refuse when the
 * on-disk configuration already has errors, check the candidate file as the
 * server parses it before anything loads it, restart once when the block is
 * new or changed (or a previous run replaced it without validating, per the
 * marker), and put the previous file back if anything fails, also when the
 * server did not come back. The marker is cleared only after `validate`.
 */
export async function applyHbaPolicy(
  ops: HbaOps,
  validate: () => Promise<void>,
) {
  const existing = await ops.configErrors();
  if (existing.length)
    throw Error(
      `Main's PostgreSQL configuration on disk has errors (${existing.join("; ")}); fix them first. Shared read-only access stays disabled and nothing was changed.`,
    );
  const pending = await ops.pending();
  if (!pending) await ops.mark();
  let changed = false;
  try {
    changed = await ops.write();
    if (!changed && !pending) await ops.unmark();
    const candidate = await ops.configErrors();
    if (candidate.length)
      throw Error(
        `The pg_hba.conf with Lizardtail's block would not load (${candidate.join("; ")}); refusing shared access`,
      );
    await ops.check();
    if (changed || pending) {
      try {
        await ops.restart();
      } catch (e) {
        changed = false;
        await ops.restoreStopped().catch((undo) => {
          throw Error(
            `Main's PostgreSQL did not come back after the restart for shared read-only access, and putting the previous pg_hba.conf back failed: ${String(e)}; ${String(undo)}`,
          );
        });
        throw Error(
          `Main's PostgreSQL did not come back after the restart for shared read-only access; the previous pg_hba.conf was put back and the server started again: ${String(e)}`,
        );
      }
    } else await ops.reload();
    await validate();
    await ops.unmark();
  } catch (e) {
    await ops.suspend().catch(() => {});
    if (changed) await ops.restore().catch(() => {});
    throw e;
  }
}

export interface Probes {
  allowed: string;
  wrong: string;
  denied: string;
}
/**
 * Outcomes of the reader's probe connections. Into `app` the right password
 * must pass authentication and then, while the role is still NOLOGIN, be
 * refused the login (once enabled, connect); a wrong one must fail
 * authentication (so the rule is a password method, not `trust`), and any
 * other database must be rejected by pg_hba.conf.
 */
export function assertProbes(r: Probes, enabled = false) {
  if (
    enabled
      ? !/^connected: 1\s*$/.test(r.allowed)
      : !new RegExp(`role "${role}" is not permitted to log in`).test(r.allowed)
  )
    throw Error(
      `Shared read-only login is not authenticated into main's app database by the loaded pg_hba.conf: ${r.allowed}`,
    );
  if (
    !new RegExp(`password authentication failed for user "${role}"`).test(
      r.wrong,
    )
  )
    throw Error(
      `The loaded pg_hba.conf does not authenticate the shared read-only login by password (a wrong password was not rejected): ${r.wrong}`,
    );
  if (!/pg_hba\.conf rejects connection/.test(r.denied))
    throw Error(
      `The loaded pg_hba.conf does not reject the shared read-only login outside app: ${r.denied}`,
    );
}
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

// Ordinary roles that effectively hold a privilege keep it when Lizardtail
// moves it off PUBLIC; roles that never had it do not gain it.
const holders = (
  check: string,
) => `ARRAY(SELECT quote_ident(rolname) FROM pg_roles
    WHERE rolname !~ '^pg_' AND rolname <> '${role}' AND NOT rolsuper AND ${check})`;

/**
 * One transaction: explicit read grants (including a direct CONNECT, so it
 * works when PUBLIC has none), PUBLIC write paths moved to the roles that held
 * them, and validation. The role stays NOLOGIN: ENABLE_SQL sets LOGIN only
 * after the loaded hba policy was probed. A failed check rolls everything back.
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
DECLARE x record; o text; had text[];
BEGIN
  -- No inherited privileges at all (e.g. pg_read_all_data, which reads pg_authid).
  FOR x IN SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
           WHERE m.member = '${role}'::regrole LOOP
    EXECUTE format('REVOKE %I FROM ${role}', x.rolname);
  END LOOP;
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM ${role}', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO ${role}', current_database());
  -- Temporary objects: PUBLIC loses TEMPORARY on this database; roles that had it keep it.
  had := ${holders("has_database_privilege(oid, current_database(), 'TEMPORARY')")};
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  FOREACH o IN ARRAY had LOOP
    EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO %s', current_database(), o);
  END LOOP;
  -- CREATE on schema public (a PUBLIC default up to PostgreSQL 14): same treatment.
  IF EXISTS (SELECT FROM pg_namespace WHERE nspname = 'public') THEN
    had := ${holders("has_schema_privilege(oid, 'public', 'CREATE')")};
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    FOREACH o IN ARRAY had LOOP
      EXECUTE format('GRANT CREATE ON SCHEMA public TO %s', o);
    END LOOP;
  END IF;
  -- Large objects need no table privilege to create: move the creators off PUBLIC.
  FOR x IN SELECT p.oid, p.oid::regprocedure AS f FROM pg_proc p
           WHERE p.oid IN ('lo_create(oid)'::regprocedure, 'lo_creat(integer)'::regprocedure,
                           'lo_from_bytea(oid,bytea)'::regprocedure, 'lo_import(text)'::regprocedure,
                           'lo_import(text,oid)'::regprocedure)
             AND has_function_privilege('public', p.oid, 'EXECUTE') LOOP
    had := ${holders("has_function_privilege(oid, x.oid, 'EXECUTE')")};
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', x.f);
    FOREACH o IN ARRAY had LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s', x.f, o);
    END LOOP;
  END LOOP;
  -- SECURITY DEFINER routines run with their owner's rights: same treatment.
  FOR x IN SELECT p.oid, p.oid::regprocedure AS f, p.prokind FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.prosecdef AND n.nspname <> 'pg_catalog'
             AND has_function_privilege('public', p.oid, 'EXECUTE') LOOP
    had := ${holders("has_function_privilege(oid, x.oid, 'EXECUTE')")};
    EXECUTE format('REVOKE EXECUTE ON %s %s FROM PUBLIC',
                   CASE x.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, x.f);
    FOREACH o IN ARRAY had LOOP
      EXECUTE format('GRANT EXECUTE ON %s %s TO %s',
                     CASE x.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, x.f, o);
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
${HBA_CHECK_SQL}COMMIT;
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
  IF current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE $q$SELECT c.oid::regclass::text FROM pg_class c
               WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND has_table_privilege($1, c.oid, 'MAINTAIN')
               LIMIT 1$q$ INTO bad USING r;
    IF bad IS NOT NULL THEN
      RAISE EXCEPTION '${role} can maintain % (VACUUM, REFRESH, LOCK); revoke MAINTAIN or use database.features "copy"', bad;
    END IF;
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
  IF has_any_column_privilege(r, 'pg_catalog.pg_authid', 'SELECT') THEN
    RAISE EXCEPTION '${role} can read pg_authid; refusing shared access';
  END IF;
END $$;`;
/** An enabled reader's checks: the privilege contract and the on-disk hba rules; read-only. */
export const READER_CHECK_SQL = `${validateSql}
${HBA_CHECK_SQL}`;
/** `t` while the reader may log in with its read-only default. */
export const READER_ENABLED_SQL = `SELECT rolcanlogin AND 'default_transaction_read_only=on' = ANY(coalesce(rolconfig, '{}'))
  FROM pg_roles WHERE rolname = '${role}';
`;
/** Checks on an enabled reader; none of them changes anything. */
export interface ReaderChecks {
  /** READER_ENABLED_SQL (and the password file exists). */
  enabled(): Promise<boolean>;
  /** The hba marker: a replaced file still awaits its restart and validation. */
  pending(): Promise<boolean>;
  configErrors(): Promise<string[]>;
  /** READER_CHECK_SQL. */
  validate(): Promise<void>;
  /** Probe connections as the reader (as in assertProbes, login enabled). */
  probe(): Promise<Probes>;
}
/**
 * Re-validate the reader while other shared features keep connecting: an
 * enabled reader that passes every check is left exactly as it is. Only a
 * disabled reader or a failed check leads to `repair`, which disables the
 * login first and enables it again only after the full setup and probes.
 */
export async function ensureReader(
  checks: ReaderChecks,
  repair: () => Promise<void>,
) {
  try {
    if (
      (await checks.enabled()) &&
      !(await checks.pending()) &&
      !(await checks.configErrors()).length
    ) {
      await checks.validate();
      assertProbes(await checks.probe(), true);
      return "valid";
    }
  } catch {
    // The repair repeats every check and reports what fails.
  }
  await repair();
  return "repaired";
}
/** The last step, after probes: validate again and enable LOGIN in one transaction. */
export const ENABLE_SQL = `BEGIN;
${validateSql}
${HBA_CHECK_SQL}ALTER ROLE ${role} LOGIN;
COMMIT;
`;
