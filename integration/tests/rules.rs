use std::collections::BTreeSet;

use crate::{changes, commands, retag, tickets, traces};

pub enum Side {
    Server(&'static [fn()]),
    Client(&'static [TestOfTheClient]),
}

type TestOfTheClient = (&'static str, &'static str, &'static str);

const COPY: &str = include_str!("../../client/src/core/copy.test.ts");
const HELD: &str = include_str!("../../client/src/core/held.test.ts");
const LOG: &str = include_str!("../../client/src/core/log.test.ts");
const READ: &str = include_str!("../../client/src/core/read.test.ts");
const SYNC: &str = include_str!("../../client/src/core/sync.test.ts");
const VIEW: &str = include_str!("../../client/src/core/view.test.ts");
const MODEL_SERVER: &str = include_str!("../../client/test/server.test.ts");

pub const RULES: &[(&str, Side)] = &[
    (
        "remember",
        Side::Server(&[
            commands::a_repeated_command_gets_its_first_answer_and_changes_nothing,
            traces::repeated_command,
        ]),
    ),
    (
        "baseCheck",
        Side::Server(&[
            commands::a_stale_base_with_another_value_is_a_conflict,
            traces::conflict,
            traces::stale_editor,
        ]),
    ),
    (
        "baseIsSeen",
        Side::Client(&[(
            LOG,
            "an edit that is added",
            "keeps the base of an editor that stayed open while a page came",
        )]),
    ),
    (
        "baseIsId",
        Side::Server(&[traces::same_number_after_restore]),
    ),
    (
        "keepEqual",
        Side::Server(&[
            commands::an_equal_value_is_applied_with_the_version_of_the_cell,
            traces::edit_on_equal,
        ]),
    ),
    (
        "outcomeVersion",
        Side::Server(&[
            commands::an_equal_value_is_applied_with_the_version_of_the_cell,
            traces::edit_on_equal,
        ]),
    ),
    (
        "renameIsWhole",
        Side::Server(&[
            retag::a_rename_is_a_conflict_and_writes_neither_cell_when_one_cell_fits_no_base,
            traces::rename_refused_whole,
        ]),
    ),
    (
        "renameWritesEqual",
        Side::Server(&[
            retag::a_rename_on_stale_bases_writes_both_cells_when_they_hold_its_values,
            retag::another_account_takes_the_new_name_off_before_the_rename_and_after_it,
            traces::late_removal,
        ]),
    ),
    (
        "wholeDigest",
        Side::Server(&[
            commands::a_purge_needs_the_digest_of_all_cells_and_leaves_a_tombstone,
            traces::purge_behind_own_edit,
        ]),
    ),
    (
        "tombstone",
        Side::Server(&[
            commands::a_purge_needs_the_digest_of_all_cells_and_leaves_a_tombstone,
            traces::purge_hides_waiting,
        ]),
    ),
    (
        "purgeTakesFamily",
        Side::Server(&[
            commands::a_purge_takes_the_records_below_under_one_number,
            commands::a_purge_of_a_record_below_leaves_the_records_above_and_beside_it,
            traces::family_purge,
        ]),
    ),
    (
        "digestNamesFamily",
        Side::Server(&[
            commands::the_digest_of_a_purge_names_the_cells_of_the_records_below,
            commands::a_purge_and_a_child_refuse_each_other,
            traces::child_then_purge_created,
            traces::child_then_purge_moved,
        ]),
    ),
    (
        "familyOneFate",
        Side::Server(&[
            commands::a_purge_that_is_refused_deletes_no_record_below,
            traces::change_then_family_purge,
        ]),
    ),
    (
        "parentMustLive",
        Side::Server(&[
            commands::a_purge_and_a_child_refuse_each_other,
            traces::purge_then_child_created,
            traces::purge_then_child_moved,
        ]),
    ),
    (
        "numberUnderLock",
        Side::Server(&[
            commands::commands_on_one_library_take_their_numbers_in_turn,
            commands::a_command_waits_for_the_row_of_its_library_and_decides_on_what_it_reads_then,
        ]),
    ),
    (
        "expires",
        Side::Server(&[
            tickets::a_command_just_under_90_days_old_is_decided_and_one_of_90_days_is_expired,
            traces::last_day,
        ]),
    ),
    (
        "keepsLonger",
        Side::Server(&[tickets::a_command_dated_a_day_ahead_is_not_decided_again_on_its_last_day]),
    ),
    (
        "early",
        Side::Server(&[
            tickets::a_command_more_than_a_day_ahead_is_early_with_those_that_build_on_it,
            traces::ahead,
        ]),
    ),
    (
        "fullWindow",
        Side::Server(&[
            tickets::a_command_just_under_90_days_old_is_decided_and_one_of_90_days_is_expired,
            tickets::a_command_more_than_a_day_ahead_is_early_with_those_that_build_on_it,
            traces::last_day,
            traces::ahead,
        ]),
    ),
    (
        "memoryFirst",
        Side::Server(&[tickets::an_outcome_is_kept_for_91_days_and_looked_up_before_the_expiry]),
    ),
    (
        "floor",
        Side::Server(&[
            tickets::the_time_of_the_server_never_goes_back_across_a_restart,
            traces::clock_back,
        ]),
    ),
    (
        "earlyTakesChain",
        Side::Server(&[
            tickets::a_command_more_than_a_day_ahead_is_early_with_those_that_build_on_it,
            traces::early_chain,
        ]),
    ),
    (
        "pageEndsAtLast",
        Side::Server(&[changes::a_full_page_ends_at_a_whole_number_and_the_next_begins_after_it]),
    ),
    (
        "oneSnapshot",
        Side::Server(&[changes::a_page_is_read_from_one_snapshot]),
    ),
    (
        "pageFits",
        Side::Client(&[(
            COPY,
            "a page",
            "changes nothing when it is of another epoch, or does not begin at the cursor",
        )]),
    ),
    (
        "keepAfterReply",
        Side::Client(&[
            (
                COPY,
                "a page",
                "leaves the other first values of a creation on the screen until they come",
            ),
            (
                COPY,
                "a copy is shown",
                "with the applied values that a later page holds back",
            ),
        ]),
    ),
    (
        "keepUntilDelivered",
        Side::Client(&[(
            COPY,
            "a page",
            "that leaves out a cell which changed again keeps the applied value on the screen",
        )]),
    ),
    (
        "purgeEndsWrites",
        Side::Client(&[
            (
                LOG,
                "the text of an applied edit",
                "goes with a purge of its record",
            ),
            (
                VIEW,
                "a cell shows",
                "nothing beside the purge of its record",
            ),
        ]),
    ),
    (
        "purgeHidesWaiting",
        Side::Client(&[(
            VIEW,
            "a cell shows",
            "nothing beside the purge of its record",
        )]),
    ),
    (
        "epochCheck",
        Side::Server(&[
            commands::a_request_of_another_epoch_is_refused_and_decides_nothing,
            traces::late_request_after_restore,
        ]),
    ),
    (
        "pageEpoch",
        Side::Client(&[(
            COPY,
            "a page",
            "changes nothing when it is of another epoch, or does not begin at the cursor",
        )]),
    ),
    (
        "answerEpoch",
        Side::Client(&[
            (
                LOG,
                "an outcome",
                "of an unknown edit or of another epoch changes nothing",
            ),
            (
                SYNC,
                "the lane of the commands",
                "an answer of another epoch changes nothing",
            ),
        ]),
    ),
    (
        "epochIsNew",
        Side::Server(&[commands::two_databases_never_share_an_epoch]),
    ),
    (
        "secondCopy",
        Side::Client(&[(
            COPY,
            "a copy is shown",
            "after a restore, while the older one takes the edits of the user",
        )]),
    ),
    (
        "goalMoves",
        Side::Client(&[(
            COPY,
            "a copy is shown",
            "beside an older one only when it lacks nothing that the older one shows",
        )]),
    ),
    (
        "replaceOwnBase",
        Side::Client(&[(
            LOG,
            "a conflict that the device knows",
            "is an edit from another base than the last waiting one, and both texts stay",
        )]),
    ),
    (
        "replaceUnsent",
        Side::Client(&[(
            LOG,
            "a second edit of a cell",
            "waits behind one that was sent, and both are sent in their order",
        )]),
    ),
    (
        "replaceOwnNeeds",
        Side::Client(&[(
            LOG,
            "a second edit of a cell",
            "inherits the base of the replaced one and not what that one waited for",
        )]),
    ),
    (
        "fromOldest",
        Side::Client(&[(
            LOG,
            "a batch",
            "begins with the oldest edit, names the epoch, and is the same until an answer",
        )]),
    ),
    (
        "asideIsOpen",
        Side::Client(&[(LOG, "an outcome", "counts for an edit that was put aside")]),
    ),
    (
        "asideTakesChain",
        Side::Client(&[(
            LOG,
            "an edit that builds on another",
            "goes aside with all that build on it, sent or not, and the others go on",
        )]),
    ),
    (
        "asideWholeChain",
        Side::Client(&[(
            LOG,
            "an edit that was put aside",
            "goes out alone, and what builds on it only after its outcome",
        )]),
    ),
    (
        "asideInOrder",
        Side::Client(&[(
            LOG,
            "an edit that was put aside",
            "goes out alone, and what builds on it only after its outcome",
        )]),
    ),
    (
        "asideAfterOutbox",
        Side::Client(&[(
            LOG,
            "an edit that was put aside",
            "waits for an edit that it builds on and that waits for its time",
        )]),
    ),
    (
        "recordChain",
        Side::Client(&[
            (
                LOG,
                "a second edit of a cell",
                "inherits the base of the replaced one and not what that one waited for",
            ),
            (
                LOG,
                "an edit that builds on another",
                "is saved and waits aside when the other one is aside already",
            ),
        ]),
    ),
    (
        "baseIsKnown",
        Side::Client(&[
            (
                LOG,
                "a conflict that the device knows",
                "is an edit from a text that was replaced",
            ),
            (
                LOG,
                "a conflict that the device knows",
                "is an edit from a text that was put aside",
            ),
            (
                HELD,
                "the screen while the second copy of a restore loads",
                "refuses on the device an edit of a note text that the server refused, and keeps that text on the screen",
            ),
        ]),
    ),
    (
        "keepsRefused",
        Side::Client(&[(
            LOG,
            "the text of an applied edit",
            "stays while an edit waits, is refused, expired or aside",
        )]),
    ),
    (
        "earlyStays",
        Side::Client(&[(LOG, "an outcome", "early keeps the edit until its time")]),
    ),
    (
        "feedProves",
        Side::Client(&[(COPY, "a page", "proves the edits whose cells it holds")]),
    ),
    (
        "baseProves",
        Side::Client(&[(
            LOG,
            "a proof",
            "comes from a later edit that wrote, for all that it builds on, without a number",
        )]),
    ),
    (
        "equalProvesNothing",
        Side::Client(&[(
            LOG,
            "a proof",
            "does not come from an edit whose value was equal",
        )]),
    ),
    (
        "lateAnswerCounts",
        Side::Client(&[(LOG, "an outcome", "counts when it comes after expired")]),
    ),
    (
        "textFitsVersion",
        Side::Client(&[(
            COPY,
            "the text of a large note",
            "is asked for, and stored for the version that the copy holds",
        )]),
    ),
    (
        "textFitsEpoch",
        Side::Client(&[(
            COPY,
            "the text of a large note",
            "is asked for, and stored for the version that the copy holds",
        )]),
    ),
    (
        "editNeedsText",
        Side::Client(&[(
            READ,
            "a record",
            "has no base for a text that is on its way",
        )]),
    ),
    (
        "keepsOwnText",
        Side::Client(&[(
            COPY,
            "the text of a large note",
            "comes from the own edit that wrote it",
        )]),
    ),
    (
        "resend",
        Side::Client(&[(
            HELD,
            "an edit that the server applied, after a restore",
            "goes again under its id before the edits made after it, and no new edit takes its place",
        )]),
    ),
    (
        "resendInPlace",
        Side::Client(&[(
            HELD,
            "an edit that the server applied, after a restore",
            "goes again under its id before the edits made after it, and no new edit takes its place",
        )]),
    ),
    (
        "resendSent",
        Side::Client(&[(
            HELD,
            "an edit that the server applied, after a restore",
            "goes again under its id before the edits made after it, and no new edit takes its place",
        )]),
    ),
    (
        "resendNeeds",
        Side::Client(&[
            (
                HELD,
                "an edit that names one that goes again",
                "waits behind it, a purge by the versions that it stored, and goes aside with it",
            ),
            (
                HELD,
                "an edit that names one that goes again",
                "waits for it also when it was put aside before the restore",
            ),
        ]),
    ),
    (
        "resendShown",
        Side::Client(&[(
            HELD,
            "the screen after a restore",
            "shows the value of an edit that went again while it is put aside",
        )]),
    ),
    (
        "coverOnlyResent",
        Side::Client(&[
            (
                HELD,
                "an edit that the server applied, after a restore",
                "gives way to a later edit of its cell that names it and wrote, which goes on its base",
            ),
            (
                HELD,
                "an edit that the server applied, after a restore",
                "goes again beside a later edit that the server applied with another version",
            ),
        ]),
    ),
    (
        "lostKeepsHeld",
        Side::Client(&[(
            HELD,
            "an edit of a library that the device lost before the restore",
            "goes again when the list of the new epoch names the library",
        )]),
    ),
    (
        "compareInEpoch",
        Side::Client(&[
            (
                HELD,
                "a change to decide after a restore",
                "has no known present value while the second copy loads",
            ),
            (
                HELD,
                "a change to decide after a restore",
                "has no known present value while the copy holds a large note without its text",
            ),
        ]),
    ),
    (
        "storesBelow",
        Side::Client(&[(
            HELD,
            "an edit that names one that goes again",
            "waits behind an edit of a record below whose version it stored, and goes aside with it",
        )]),
    ),
    (
        "laterHidesWaiting",
        Side::Client(&[(
            HELD,
            "the screen after a restore",
            "shows no waiting edit over a later one of its cell that is applied, whatever version it names",
        )]),
    ),
    (
        "firstCopyStands",
        Side::Client(&[
            (
                HELD,
                "the screen after a restore",
                "shows the last text of the user until the second copy is shown, and then the final text that only that copy holds",
            ),
            (
                HELD,
                "the screen after a restore",
                "copies a note as the copy on the screen holds it, and not its text from the second copy and its trash from the first",
            ),
            (
                HELD,
                "the screen while the second copy of a restore loads",
                "shows an edit of the user on such a text at once, and the last text again when the server refuses it",
            ),
            (
                HELD,
                "the screen while the second copy of a restore loads",
                "shows the text of another user again when the server refuses the two edits made on it, also beside a file that the device attached, whose edit does not go again",
            ),
        ]),
    ),
];

pub enum Replay {
    Server(&'static [fn()]),
    Client,
}

pub const TRACES: &[(&str, Replay)] = &[
    (
        "repeatedCommandTest",
        Replay::Server(&[traces::repeated_command]),
    ),
    ("conflictTest", Replay::Server(&[traces::conflict])),
    ("staleEditorTest", Replay::Server(&[traces::stale_editor])),
    (
        "editOnOwnPendingEditTest",
        Replay::Server(&[traces::edit_on_own_pending_edit]),
    ),
    (
        "ownWriteStaysTest",
        Replay::Server(&[traces::own_write_stays]),
    ),
    (
        "feedBeforeAnswerTest",
        Replay::Server(&[traces::feed_before_answer]),
    ),
    (
        "lateRequestAfterRestoreTest",
        Replay::Server(&[traces::late_request_after_restore]),
    ),
    (
        "lateAnswerAfterRestoreTest",
        Replay::Server(&[traces::late_answer_after_restore]),
    ),
    (
        "sameNumberAfterRestoreTest",
        Replay::Server(&[traces::same_number_after_restore]),
    ),
    (
        "firstCopyStaysWhileRebuildingTest",
        Replay::Server(&[traces::first_copy_stays_while_rebuilding]),
    ),
    (
        "secondCopyLosesNothingTest",
        Replay::Server(&[traces::second_copy_loses_nothing]),
    ),
    (
        "editBetweenRestoresTest",
        Replay::Server(&[traces::edit_between_restores]),
    ),
    ("editOnEqualTest", Replay::Server(&[traces::edit_on_equal])),
    (
        "purgeBehindOwnEditTest",
        Replay::Server(&[traces::purge_behind_own_edit]),
    ),
    (
        "lateAnswerAfterPurgeTest",
        Replay::Server(&[traces::late_answer_after_purge]),
    ),
    (
        "purgeHidesWaitingTest",
        Replay::Server(&[traces::purge_hides_waiting]),
    ),
    ("replaceTest", Replay::Server(&[traces::replace])),
    ("secondTabTest", Replay::Client),
    (
        "asideYetAppliedTest",
        Replay::Server(&[traces::aside_yet_applied]),
    ),
    (
        "asideChainGoesOnTest",
        Replay::Server(&[traces::aside_chain_goes_on]),
    ),
    (
        "creationPutAsideTest",
        Replay::Server(&[traces::creation_put_aside]),
    ),
    (
        "replacedMoveWaitsTest",
        Replay::Server(&[traces::replaced_move_waits]),
    ),
    (
        "replacedMoveGoesOnTest",
        Replay::Server(&[traces::replaced_move_goes_on]),
    ),
    (
        "heldWaitsForOutboxTest",
        Replay::Server(&[traces::held_waits_for_outbox]),
    ),
    (
        "purgeThenChildTest",
        Replay::Server(&[
            traces::purge_then_child_created,
            traces::purge_then_child_moved,
        ]),
    ),
    (
        "childThenPurgeTest",
        Replay::Server(&[
            traces::child_then_purge_created,
            traces::child_then_purge_moved,
        ]),
    ),
    (
        "lateAnswerAfterFamilyPurgeTest",
        Replay::Server(&[
            traces::late_answer_after_family_purge_created,
            traces::late_answer_after_family_purge_moved,
        ]),
    ),
    ("familyPurgeTest", Replay::Server(&[traces::family_purge])),
    (
        "changeThenFamilyPurgeTest",
        Replay::Server(&[traces::change_then_family_purge]),
    ),
    (
        "familyPurgeThenChangeTest",
        Replay::Server(&[traces::family_purge_then_change]),
    ),
    (
        "childLeftThenFamilyPurgeTest",
        Replay::Server(&[traces::child_left_then_family_purge]),
    ),
    ("lastDayTest", Replay::Server(&[traces::last_day])),
    ("aheadTest", Replay::Server(&[traces::ahead])),
    ("earlyChainTest", Replay::Server(&[traces::early_chain])),
    (
        "expiredThenFeedTest",
        Replay::Server(&[traces::expired_then_feed]),
    ),
    (
        "feedThenExpiredTest",
        Replay::Server(&[traces::feed_then_expired]),
    ),
    (
        "expiredThenBaseTest",
        Replay::Server(&[traces::expired_then_base]),
    ),
    (
        "baseThenExpiredTest",
        Replay::Server(&[traces::base_then_expired]),
    ),
    (
        "equalProvesNothingTest",
        Replay::Server(&[traces::equal_proves_nothing]),
    ),
    (
        "equalAfterExpiredTest",
        Replay::Server(&[traces::equal_after_expired]),
    ),
    ("clockBackTest", Replay::Server(&[traces::clock_back])),
    (
        "restoreLosesDecisionTest",
        Replay::Server(&[traces::restore_loses_decision]),
    ),
    ("lateAnswerTest", Replay::Server(&[traces::late_answer])),
    (
        "textAfterEditTest",
        Replay::Server(&[traces::text_after_edit]),
    ),
    (
        "textAfterPurgeTest",
        Replay::Server(&[traces::text_after_purge]),
    ),
    (
        "textAfterRestoreTest",
        Replay::Server(&[traces::text_after_restore]),
    ),
    (
        "ownTextStaysTest",
        Replay::Server(&[traces::own_text_stays]),
    ),
    ("renameTest", Replay::Server(&[traces::rename])),
    (
        "renameRefusedWholeTest",
        Replay::Server(&[traces::rename_refused_whole]),
    ),
    (
        "renameRefusalLostTest",
        Replay::Server(&[traces::rename_refused_whole]),
    ),
    (
        "renameFromOldDialogTest",
        Replay::Server(&[traces::rename_refused_whole]),
    ),
    (
        "renameFromOldDialogOldNameTest",
        Replay::Server(&[traces::rename_refused_whole]),
    ),
    ("lateRemovalTest", Replay::Server(&[traces::late_removal])),
    ("renameTwiceTest", Replay::Server(&[traces::rename_twice])),
    (
        "nameTakenOffTest",
        Replay::Server(&[traces::name_taken_off]),
    ),
    (
        "nameTakenOffAfterRewriteTest",
        Replay::Server(&[traces::name_taken_off_after_rewrite]),
    ),
    (
        "renameProvedByNewNameTest",
        Replay::Server(&[traces::rename_proved_by_new_name]),
    ),
    (
        "renameProvedByRemovalTest",
        Replay::Server(&[traces::rename_proved_by_removal]),
    ),
    (
        "renameProvedThroughRemovalTest",
        Replay::Server(&[traces::rename_proved_through_removal]),
    ),
    (
        "renameProvedAfterBothCellsChangedTest",
        Replay::Server(&[traces::rename_proved_after_both_cells_changed]),
    ),
    (
        "renameUnprovedWhenNewNameChangedTest",
        Replay::Server(&[traces::rename_unproved_when_new_name_changed]),
    ),
    (
        "equalEditOnTheCopyTest",
        Replay::Server(&[traces::equal_edit_on_the_copy]),
    ),
    (
        "answerAfterWholePageTest",
        Replay::Server(&[traces::answer_after_whole_page]),
    ),
    (
        "laterEditInTheAnswerTest",
        Replay::Server(&[traces::later_edit_in_the_answer]),
    ),
    (
        "renameEarlyThenLateTest",
        Replay::Server(&[traces::rename_early_then_late]),
    ),
    (
        "equalEditAfterRenameTest",
        Replay::Server(&[traces::equal_edit_after_rename]),
    ),
    (
        "renameProvesNoBaseTest",
        Replay::Server(&[traces::rename_proves_no_base]),
    ),
    (
        "renameBackHidesAppliedTest",
        Replay::Server(&[traces::rename_back_hides_applied]),
    ),
    (
        "halfRenameUnderLaterEditTest",
        Replay::Server(&[traces::half_rename_under_later_edit]),
    ),
    (
        "renameThatWritesNothingTest",
        Replay::Server(&[traces::rename_twice]),
    ),
    (
        "renameIsNotReplacedTest",
        Replay::Server(&[traces::rename_is_not_replaced]),
    ),
    (
        "renameHeldBehindNewNameTest",
        Replay::Server(&[traces::rename_held_behind_new_name]),
    ),
    ("renameOnBaseAsideTest", Replay::Client),
    ("renameFromSecondTabTest", Replay::Client),
];

const WITHOUT_A_TWIN: &[(&str, &str)] = &[(
    "replace",
    "the client takes the first edit back before it sends one, so the server gets a single edit",
)];

fn rules_of_the_model() -> BTreeSet<&'static str> {
    let spec = include_str!("../../spec/sync.qnt");
    let (_, after) = spec.split_once("type Rules = {").expect("the type Rules");
    let (fields, _) = after.split_once('}').expect("the end of the type Rules");
    fields
        .lines()
        .filter_map(|line| line.trim().strip_suffix(": bool,"))
        .collect()
}

fn traces_of_the_model() -> BTreeSet<&'static str> {
    include_str!("../../spec/sync_test.qnt")
        .lines()
        .filter_map(|line| line.trim().strip_prefix("run "))
        .filter_map(|run| run.split_whitespace().next())
        .collect()
}

fn traces_on_the_server() -> BTreeSet<&'static str> {
    include_str!("traces.rs")
        .split("#[tokio::test")
        .skip(1)
        .filter_map(|test| test.split_once("async fn ")?.1.split_once('('))
        .map(|(name, _)| name)
        .collect()
}

fn traces_on_the_model_server() -> BTreeSet<&'static str> {
    tests_of(MODEL_SERVER, "the traces that run on the real server")
        .expect("the group of the traces")
        .lines()
        .filter_map(|line| line.strip_prefix("  test(\"")?.split_once("\", "))
        .flat_map(|(title, _)| title.split([' ', ',']))
        .filter(|word| !matches!(*word, "" | "and"))
        .collect()
}

fn tests_of<'a>(source: &'a str, group: &str) -> Option<&'a str> {
    let (_, after) = source.split_once(&format!("\ndescribe(\"{group}\", "))?;
    Some(after.split_once("\n});")?.0)
}

fn is_there((source, group, test): &TestOfTheClient) -> bool {
    tests_of(source, group).is_some_and(|tests| tests.contains(&format!("\n  test(\"{test}\", ")))
}

#[test]
fn every_rule_of_the_model_has_a_side_and_a_test() {
    let listed: BTreeSet<&str> = RULES.iter().map(|(rule, _)| *rule).collect();
    assert_eq!(listed.len(), RULES.len(), "a rule is listed twice");
    assert_eq!(listed, rules_of_the_model());
    let untested: Vec<&str> = RULES
        .iter()
        .filter(|(_, side)| match side {
            Side::Server(tests) => tests.is_empty(),
            Side::Client(tests) => tests.is_empty(),
        })
        .map(|(rule, _)| *rule)
        .collect();
    assert_eq!(untested, Vec::<&str>::new());
    let server = RULES
        .iter()
        .filter(|(_, side)| matches!(side, Side::Server(_)));
    let client = RULES
        .iter()
        .filter(|(_, side)| matches!(side, Side::Client(_)));
    assert_eq!((server.count(), client.count()), (25, 42));
}

#[test]
fn every_test_of_the_client_that_a_rule_names_exists() {
    let mut missing = Vec::new();
    for (rule, side) in RULES {
        if let Side::Client(tests) = side {
            let gone = tests.iter().filter(|test| !is_there(test));
            missing.extend(gone.map(|(_, group, test)| (*rule, *group, *test)));
        }
    }
    assert_eq!(missing, []);
}

#[test]
fn every_trace_of_the_model_is_replayed_or_left_to_the_client() {
    let listed: BTreeSet<&str> = TRACES.iter().map(|(trace, _)| *trace).collect();
    assert_eq!(listed.len(), TRACES.len(), "a trace is listed twice");
    assert_eq!(listed, traces_of_the_model());
    let unplayed: Vec<&str> = TRACES
        .iter()
        .filter(|(_, replay)| matches!(replay, Replay::Server(tests) if tests.is_empty()))
        .map(|(trace, _)| *trace)
        .collect();
    assert_eq!(unplayed, Vec::<&str>::new());
    let left = TRACES
        .iter()
        .filter(|(_, replay)| matches!(replay, Replay::Client));
    assert_eq!(left.count(), 3);
}

#[test]
fn every_trace_has_a_twin_on_the_model_server_or_a_reason() {
    let played = traces_on_the_model_server();
    let left: BTreeSet<&str> = WITHOUT_A_TWIN.iter().map(|(trace, _)| *trace).collect();
    let both: Vec<&&str> = played.intersection(&left).collect();
    assert_eq!(
        both,
        Vec::<&&str>::new(),
        "a twin and a reason to have none"
    );
    let listed: BTreeSet<&str> = played.union(&left).copied().collect();
    let traces = traces_on_the_server();
    let missing: Vec<&&str> = traces.difference(&listed).collect();
    assert_eq!(missing, Vec::<&&str>::new(), "no twin in server.test.ts");
    let unknown: Vec<&&str> = listed.difference(&traces).collect();
    assert_eq!(unknown, Vec::<&&str>::new(), "no trace in traces.rs");
}
