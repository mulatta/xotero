use crate::support::server::Uninitialized;
use crate::support::services::Services;

const CONTENT: &str = "\
    select (select string_agg(tablename, ',' order by tablename) from pg_tables \
            where schemaname = 'public') \
        || '|' || (select string_agg(to_jsonb(m)::text, ',' order by version) \
                   from _sqlx_migrations m) \
        || '|' || (select string_agg(to_jsonb(l)::text, ',' order by id) from library l) \
        || '|' || (select string_agg(to_jsonb(o)::text, ',' order by key) from object o)";

#[tokio::test]
async fn a_database_of_the_first_generation_is_refused_and_left_unchanged() {
    let first = Uninitialized::new(Services::shared().await).await;
    first.sql(
        "create table _sqlx_migrations (version bigint primary key, description text not null, \
             installed_on timestamptz not null default now(), success boolean not null, \
             checksum bytea not null, execution_time bigint not null); \
         insert into _sqlx_migrations (version, description, success, checksum, execution_time) \
             values (1, 'baseline', true, decode('00', 'hex'), 0); \
         create table library (id bigint primary key, version bigint not null); \
         insert into library values (1, 7); \
         create table object (library_id bigint not null, key text primary key, \
             data jsonb not null); \
         insert into object values (1, 'AAAA2222', '{\"title\": \"kept\"}')",
    );
    let before = first.sql(CONTENT);
    assert!(before.contains("kept"), "{before}");
    let password = first.dir().join("password");
    std::fs::write(&password, "a password of the first generation").unwrap();
    let password = password.display().to_string();
    let init = [
        "init",
        "--username",
        "owner",
        "--display-name",
        "Owner",
        "--password-file",
        &password,
    ];
    let commands: [&[&str]; 4] = [
        &["migrate"],
        &init,
        &["serve"],
        &["maintenance", "gc", "--once"],
    ];
    for command in commands {
        let finished = first.run(command).await;
        assert_eq!(
            finished.status.code(),
            Some(1),
            "{command:?}: {}",
            finished.log
        );
        assert!(
            finished.log.contains("first generation"),
            "{command:?}: {}",
            finished.log
        );
        assert!(!finished.log.contains("listening"), "{command:?}");
        assert_eq!(first.sql(CONTENT), before, "{command:?}");
    }
}

#[tokio::test]
async fn a_database_that_lacks_a_later_migration_gets_it_from_migrate_and_not_from_gc() {
    let behind = Uninitialized::new(Services::shared().await).await;
    let migrate = behind.run(["migrate"]).await;
    assert!(migrate.status.success(), "{}", migrate.log);
    let key = "a".repeat(64);
    behind.sql(&format!(
        "delete from _sqlx_migrations where version = 1001; \
         insert into uploads (expires_at, size, account_id, library_id, sha256) \
         values (clock_timestamp(), 1, gen_random_uuid(), gen_random_uuid(), '{key}')"
    ));
    let versions = "select string_agg(version::text, ',' order by version) from _sqlx_migrations";

    let gc = behind.run(["maintenance", "gc", "--once"]).await;
    assert_eq!(gc.status.code(), Some(1), "{}", gc.log);
    assert!(gc.log.contains("lacks a migration"), "{}", gc.log);
    assert_eq!(behind.sql(versions), "1000");

    let migrate = behind.run(["migrate"]).await;
    assert!(migrate.status.success(), "{}", migrate.log);
    assert_eq!(behind.sql(versions), "1000,1001");
    assert_eq!(behind.sql("select count(*) from uploads"), "0");
    assert_eq!(
        behind.sql("select blob_key from blob_retirements where mark is null"),
        key
    );
}
