use std::ffi::OsString;
use std::io::Write;
use std::sync::Arc;

use sqlx::PgConnection;

use crate::s3::{
    BucketMark, LeftMark, S3Error, Storage, UPLOAD_BODY_SECONDS, UPLOAD_POLICY_SECONDS,
    UPLOAD_SETTLE_MARGIN_SECONDS,
};
use crate::store;

pub const MARK_EVERY_SECONDS: u32 = 60;
const LATE_MS: i64 = (UPLOAD_POLICY_SECONDS
    + UPLOAD_BODY_SECONDS
    + UPLOAD_SETTLE_MARGIN_SECONDS
    + MARK_EVERY_SECONDS) as i64
    * 1000;
const REQUESTS: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Passwords {
    Keep,
    Reset,
}

#[derive(Debug, Default, PartialEq)]
pub struct Answers {
    pub passwords: Option<Passwords>,
    pub accept_missing_files: bool,
    pub accept_late_uploads: bool,
    pub take_over_bucket: bool,
}

impl Answers {
    pub fn parse(arguments: &[OsString]) -> Option<Self> {
        let mut answers = Self::default();
        let mut arguments = arguments.iter();
        while let Some(argument) = arguments.next() {
            let repeated = match argument.to_str()? {
                "--passwords" => {
                    let passwords = match arguments.next()?.to_str()? {
                        "keep" => Passwords::Keep,
                        "reset" => Passwords::Reset,
                        _ => return None,
                    };
                    answers.passwords.replace(passwords).is_some()
                }
                "--accept-missing-files" => {
                    std::mem::replace(&mut answers.accept_missing_files, true)
                }
                "--accept-late-uploads" => {
                    std::mem::replace(&mut answers.accept_late_uploads, true)
                }
                "--take-over-bucket" => std::mem::replace(&mut answers.take_over_bucket, true),
                _ => return None,
            };
            if repeated {
                return None;
            }
        }
        Some(answers)
    }
}

pub enum Stop {
    Declined(String),
    Database(sqlx::Error),
    Bucket(S3Error),
}

impl From<sqlx::Error> for Stop {
    fn from(error: sqlx::Error) -> Self {
        Self::Database(error)
    }
}

impl From<S3Error> for Stop {
    fn from(error: S3Error) -> Self {
        Self::Bucket(error)
    }
}

fn ask(question: &str, flag: &str) -> Result<bool, Stop> {
    eprint!("{question} [y/N] ");
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    match std::io::stdin().read_line(&mut line) {
        Ok(0) | Err(_) => Err(Stop::Declined(format!(
            "\nNobody answered. {flag} answers in advance."
        ))),
        Ok(_) => Ok(matches!(
            line.trim().to_ascii_lowercase().as_str(),
            "y" | "yes"
        )),
    }
}

fn utc(ms: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp(ms.div_euclid(1000))
        .ok()
        .and_then(|time| {
            time.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_else(|| "an unknown time".to_owned())
}

fn names(names: &[String]) -> String {
    if names.is_empty() {
        return "none".to_owned();
    }
    let quoted: Vec<String> = names.iter().map(|name| format!("{name:?}")).collect();
    quoted.join(", ")
}

pub async fn run(
    answers: &Answers,
    conn: &mut PgConnection,
    storage: Arc<Storage>,
) -> Result<(), Stop> {
    let left = storage.read_mark().await?;
    let position = store::position(conn).await?;
    own_bucket(answers, &left, &position.database)?;
    let left = left.readable();
    let served_ms = left.as_ref().and_then(|mark| mark.served_ms);
    late_uploads(answers, served_ms, position.now_ms)?;
    let passwords = match answers.passwords {
        Some(passwords) => passwords,
        None if ask(
            "Does everyone have to set a new password? Answer yes if a password was changed \
             after the backup because somebody else knew it.",
            "--passwords keep or --passwords reset",
        )? =>
        {
            Passwords::Reset
        }
        None => Passwords::Keep,
    };

    let number = position.number.max(left.map_or(0, |mark| mark.number)) + 1;
    let database = position.database;
    let mark = BucketMark {
        database,
        number,
        served_ms,
    };
    storage.write_mark(mark).await?;
    store::forget_uploads(conn).await?;
    compare_files(answers, conn, &storage).await?;
    queue_objects(conn, &storage).await?;
    store::end_access(conn, passwords == Passwords::Reset).await?;
    println!("Every session, API key, invitation, authorization code and device cookie has ended.");
    if passwords == Passwords::Reset {
        println!(
            "No account has a password. Set one for each account with \
             xotero user set-password --username USERNAME --password-file PATH."
        );
    }
    print_roles(&store::roles(conn).await?);
    store::begin_epoch(conn, number).await?;
    println!("The database has a new epoch. Start the server.");
    Ok(())
}

fn own_bucket(answers: &Answers, left: &LeftMark, database: &str) -> Result<(), Stop> {
    let found = match left {
        LeftMark::Mark(mark) if mark.database != database => {
            format!("names the database {:?}", mark.database)
        }
        LeftMark::Unreadable => "cannot be read, so it may be of another database".to_owned(),
        LeftMark::Mark(_) | LeftMark::Nothing => return Ok(()),
    };
    println!("The mark in this bucket {found}. This database is {database:?}.");
    if answers.take_over_bucket {
        return Ok(());
    }
    Err(Stop::Declined(
        "Stopped. Nothing was changed. If another installation uses this bucket, set the name of \
         your own bucket and run this command again. If the bucket belongs to this database \
         alone from now on, add --take-over-bucket. The collector then deletes every file in the \
         bucket that this database does not name."
            .to_owned(),
    ))
}

fn late_uploads(answers: &Answers, served_ms: Option<i64>, now_ms: i64) -> Result<(), Stop> {
    let Some(until) = served_ms
        .map(|served| served + LATE_MS)
        .filter(|until| now_ms < *until)
    else {
        return Ok(());
    };
    let warning = format!(
        "A server worked with this bucket until {}. Wait until {}, unless this bucket is a copy. \
         Until then a delete of its collector can still remove an object that this command has \
         seen, and an upload that it allowed can still arrive.",
        utc(until - LATE_MS),
        utc(until)
    );
    println!("{warning}");
    if answers.accept_late_uploads || ask("Go on now?", "--accept-late-uploads")? {
        return Ok(());
    }
    Err(Stop::Declined("Stopped. Nothing was changed.".to_owned()))
}

async fn compare_files(
    answers: &Answers,
    conn: &mut PgConnection,
    storage: &Arc<Storage>,
) -> Result<(), Stop> {
    let mut after = None;
    let (mut compared, mut missing) = (0u64, 0u64);
    loop {
        let page = store::stored_files(conn, after.as_ref()).await?;
        let Some(last) = page.last() else { break };
        after = Some(last.clone());
        compared += page.len() as u64;
        let mut checked = Vec::with_capacity(page.len());
        for files in page.chunks(REQUESTS) {
            let mut heads = tokio::task::JoinSet::new();
            for file in files {
                let (file, storage) = (file.clone(), Arc::clone(storage));
                heads.spawn(async move {
                    let held = storage
                        .holds_after_a_restore(&file.digest, file.size as u64)
                        .await;
                    held.map(|held| (file, held))
                });
            }
            while let Some(head) = heads.join_next().await {
                checked.push(head.expect("a comparison ends")?);
            }
        }
        for file in store::mark_files(conn, &checked).await? {
            missing += 1;
            let name = file
                .cell
                .and_then(|cell| serde_json::from_str::<serde_json::Value>(&cell).ok())
                .and_then(|cell| cell["filename"].as_str().map(str::to_owned))
                .unwrap_or_default();
            println!(
                "missing: {name:?}, attachment {} in library {}, SHA-256 {}",
                file.attachment, file.library, file.digest
            );
        }
    }
    println!("Objects that the database names, compared with the bucket: {compared}.");
    if missing == 0 {
        return Ok(());
    }
    let count = match missing {
        1 => "1 file is missing".to_owned(),
        count => format!("{count} files are missing"),
    };
    println!(
        "{count} from the bucket. A client that still has a file can upload it again. If you \
         have the objects, copy them into the bucket and run this command again."
    );
    if answers.accept_missing_files || ask("Go on without them?", "--accept-missing-files")? {
        return Ok(());
    }
    Err(Stop::Declined(
        "Stopped. The server does not start until xotero restored has ended.".to_owned(),
    ))
}

async fn queue_objects(conn: &mut PgConnection, storage: &Storage) -> Result<(), Stop> {
    let mut token = None;
    let mut queued = 0;
    loop {
        let listed = storage.list(token).await?;
        queued += store::queue_unnamed(conn, &listed.keys).await?;
        for key in &listed.foreign {
            println!("not an object of xotero, left alone: {key:?}");
        }
        token = listed.next;
        if token.is_none() {
            break;
        }
    }
    println!("Objects that no file names, queued for the collector: {queued}.");
    Ok(())
}

fn print_roles(roles: &store::Roles) {
    println!("The backup has these accounts and roles.");
    println!("accounts: {}", names(&roles.accounts));
    println!("administrators: {}", names(&roles.administrators));
    println!("disabled accounts: {}", names(&roles.disabled));
    for group in &roles.groups {
        let members: Vec<String> = group
            .members
            .iter()
            .map(|(username, role)| format!("{username:?} {role}"))
            .collect();
        println!(
            "group {:?}: {} (library {})",
            group.name,
            members.join(", "),
            group.library
        );
    }
    println!(
        "Last change in this database: {}. The database does not know when its backup was made. \
         Later changes are lost. Repeat those to accounts, roles, memberships and passwords, and \
         the orders to delete the copy on a device.",
        roles.last_change.as_deref().unwrap_or("none")
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(arguments: &[&str]) -> Option<Answers> {
        let arguments: Vec<OsString> = arguments.iter().map(OsString::from).collect();
        Answers::parse(&arguments)
    }

    #[test]
    fn each_question_can_be_answered_once_in_advance() {
        assert_eq!(parse(&[]), Some(Answers::default()));
        assert_eq!(
            parse(&[
                "--accept-late-uploads",
                "--passwords",
                "reset",
                "--accept-missing-files",
                "--take-over-bucket"
            ]),
            Some(Answers {
                passwords: Some(Passwords::Reset),
                accept_missing_files: true,
                accept_late_uploads: true,
                take_over_bucket: true,
            })
        );
        for arguments in [
            &["--passwords"][..],
            &["--passwords", "new"],
            &["--passwords", "keep", "--passwords", "keep"],
            &["--accept-late-uploads", "--accept-late-uploads"],
            &["--take-over-bucket", "--take-over-bucket"],
            &["now"],
        ] {
            assert_eq!(parse(arguments), None, "{arguments:?}");
        }
    }
}
