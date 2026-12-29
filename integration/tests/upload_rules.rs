use std::collections::BTreeSet;

use crate::upload_traces as traces;

type Tests = &'static [fn()];

pub const RULES: &[(&str, Tests)] = &[
    ("EXISTS_BY_HEAD", &[traces::queued_reupload]),
    ("PENDING_IS_REFERENCE", &[traces::recheck]),
    ("CLEANUP_THROUGH_QUEUE", &[traces::queued_absent]),
    (
        "RETIREMENT_WAIT",
        &[traces::a_queued_key_waits_longer_than_a_form_and_its_body],
    ),
    ("MARK", &[traces::sending]),
    ("RECHECK", &[traces::recheck]),
    ("WAIT_FOR_SENT", &[traces::early_answer]),
    ("REFUSE_DELETING", &[traces::sending, traces::lost_answer]),
    ("QUEUED_EXISTS", &[traces::queued_reupload]),
    ("takesQuiet", &[traces::quiet_mark]),
    (
        "dropsTaken",
        &[traces::quiet_mark, traces::answer_after_reupload],
    ),
    ("TOKEN", &[traces::stale_answer]),
    (
        "finishedCounts",
        &[traces::a_finished_upload_keeps_its_object_from_the_collector],
    ),
    ("looksAtAttach", &[traces::present_reserves_nothing]),
    ("looksInLibrary", &[traces::known_digest_is_not_enough]),
    (
        "provesPost",
        &[traces::known_digest_is_not_enough, traces::overlap],
    ),
    ("waitsForDeletes", &[traces::restore_waits_for_deletes]),
    ("dropsUploads", &[traces::restore_drops_uploads]),
    ("marksMissing", &[traces::restore_marks_missing]),
    ("queuesUnnamed", &[traces::restore_queues_unnamed]),
    (
        "sweeps",
        &[traces::post_after_deletion, traces::post_after_restore],
    ),
];

pub const TRACES: &[(&str, Tests)] = &[
    ("overlapTest", &[traces::overlap]),
    ("existsTest", &[traces::exists]),
    ("queuedReuploadTest", &[traces::queued_reupload]),
    ("queuedAbsentTest", &[traces::queued_absent]),
    (
        "reuploadAfterDeletionTest",
        &[traces::reupload_after_deletion],
    ),
    ("sendingTest", &[traces::sending]),
    ("lostAnswerTest", &[traces::lost_answer]),
    ("quietMarkTest", &[traces::quiet_mark]),
    ("answerAfterReuploadTest", &[traces::answer_after_reupload]),
    ("earlyAnswerTest", &[traces::early_answer]),
    ("staleAnswerTest", &[traces::stale_answer]),
    ("recheckTest", &[traces::recheck]),
    ("latePostTest", &[traces::late_post]),
    ("attachLaterTest", &[traces::attach_later]),
    (
        "presentReservesNothingTest",
        &[traces::present_reserves_nothing],
    ),
    ("copyOwnsItsBytesTest", &[traces::copy_owns_its_bytes]),
    (
        "copyOutlivesAReplacementTest",
        &[traces::copy_outlives_a_replacement],
    ),
    (
        "knownDigestIsNotEnoughTest",
        &[traces::known_digest_is_not_enough],
    ),
    (
        "otherUploadIsNotEnoughTest",
        &[traces::other_upload_is_not_enough],
    ),
    ("secondPostWinsTest", &[traces::overlap]),
    ("firstPostsAgainTest", &[traces::overlap]),
    ("restoreMarksMissingTest", &[traces::restore_marks_missing]),
    ("postAfterDeletionTest", &[traces::post_after_deletion]),
    ("postAfterRestoreTest", &[traces::post_after_restore]),
];

const SPEC: &str = include_str!("../../spec/uploads.qnt");

fn rules_of_the_model() -> BTreeSet<&'static str> {
    let (_, module) = SPEC.split_once("module uploads {").expect("the module");
    let constants = module
        .lines()
        .filter_map(|line| line.trim().strip_prefix("const "))
        .filter_map(|constant| constant.split_once(": "))
        .filter(|(name, kind)| *kind == "bool" || *name == "RETIREMENT_WAIT")
        .map(|(name, _)| name);
    let (_, after) = SPEC.split_once("type Next = {").expect("the type Next");
    let (fields, _) = after.split_once('}').expect("the end of the type Next");
    let steps = fields
        .lines()
        .filter_map(|line| line.trim().strip_suffix(": bool,"))
        .filter(|field| *field != "attach");
    constants.chain(steps).collect()
}

fn traces_of_the_model() -> BTreeSet<&'static str> {
    include_str!("../../spec/uploads_test.qnt")
        .lines()
        .filter_map(|line| line.trim().strip_prefix("run "))
        .filter_map(|run| run.split_whitespace().next())
        .collect()
}

fn untested(table: &'static [(&str, Tests)]) -> Vec<&'static str> {
    table
        .iter()
        .filter(|(_, tests)| tests.is_empty())
        .map(|(name, _)| *name)
        .collect()
}

#[test]
fn every_rule_of_the_upload_model_has_a_test() {
    let listed: BTreeSet<&str> = RULES.iter().map(|(rule, _)| *rule).collect();
    assert_eq!(listed.len(), RULES.len(), "a rule is listed twice");
    assert_eq!(listed, rules_of_the_model());
    assert_eq!(untested(RULES), Vec::<&str>::new());
}

#[test]
fn every_trace_of_the_upload_model_is_replayed() {
    let listed: BTreeSet<&str> = TRACES.iter().map(|(trace, _)| *trace).collect();
    assert_eq!(listed.len(), TRACES.len(), "a trace is listed twice");
    assert_eq!(listed, traces_of_the_model());
    assert_eq!(untested(TRACES), Vec::<&str>::new());
}
