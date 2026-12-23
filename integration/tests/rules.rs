use std::collections::BTreeSet;

use crate::{changes, commands, tickets, traces};

pub enum Side {
    Server(&'static [fn()]),
    Client,
}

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
    ("baseIsSeen", Side::Client),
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
        "purgeNeedsNoChild",
        Side::Server(&[
            commands::a_purge_and_a_child_refuse_each_other,
            traces::child_then_purge_created,
            traces::child_then_purge_moved,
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
        Side::Server(&[commands::commands_on_one_library_take_their_numbers_in_turn]),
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
    ("pageFits", Side::Client),
    ("keepAfterReply", Side::Client),
    ("keepUntilDelivered", Side::Client),
    ("purgeEndsWrites", Side::Client),
    ("purgeHidesWaiting", Side::Client),
    (
        "epochCheck",
        Side::Server(&[
            commands::a_request_of_another_epoch_is_refused_and_decides_nothing,
            traces::late_request_after_restore,
        ]),
    ),
    ("pageEpoch", Side::Client),
    ("answerEpoch", Side::Client),
    (
        "epochIsNew",
        Side::Server(&[commands::two_databases_never_share_an_epoch]),
    ),
    ("secondCopy", Side::Client),
    ("goalMoves", Side::Client),
    ("replaceOwnBase", Side::Client),
    ("replaceUnsent", Side::Client),
    ("replaceOwnNeeds", Side::Client),
    ("fromOldest", Side::Client),
    ("asideIsOpen", Side::Client),
    ("asideTakesChain", Side::Client),
    ("asideWholeChain", Side::Client),
    ("asideInOrder", Side::Client),
    ("asideAfterOutbox", Side::Client),
    ("recordChain", Side::Client),
    ("baseIsKnown", Side::Client),
    ("keepsRefused", Side::Client),
    ("earlyStays", Side::Client),
    ("feedProves", Side::Client),
    ("baseProves", Side::Client),
    ("equalProvesNothing", Side::Client),
    ("lateAnswerCounts", Side::Client),
    ("textFitsVersion", Side::Client),
    ("textFitsEpoch", Side::Client),
    ("editNeedsText", Side::Client),
    ("keepsOwnText", Side::Client),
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
];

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

#[test]
fn every_rule_of_the_model_has_a_side_and_every_rule_of_the_server_a_test() {
    let listed: BTreeSet<&str> = RULES.iter().map(|(rule, _)| *rule).collect();
    assert_eq!(listed.len(), RULES.len(), "a rule is listed twice");
    assert_eq!(listed, rules_of_the_model());
    let untested: Vec<&str> = RULES
        .iter()
        .filter(|(_, side)| matches!(side, Side::Server(tests) if tests.is_empty()))
        .map(|(rule, _)| *rule)
        .collect();
    assert_eq!(untested, Vec::<&str>::new());
    let server = RULES
        .iter()
        .filter(|(_, side)| matches!(side, Side::Server(_)));
    let client = RULES
        .iter()
        .filter(|(_, side)| matches!(side, Side::Client));
    assert_eq!((server.count(), client.count()), (21, 31));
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
    assert_eq!(left.count(), 1);
}
