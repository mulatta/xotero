use std::collections::BTreeSet;

use crate::upload_traces as traces;

pub enum Side {
    Server(&'static [fn()]),
    Restore,
}

pub const RULES: &[(&str, Side)] = &[
    ("EXISTS_BY_HEAD", Side::Server(&[traces::queued_reupload])),
    ("PENDING_IS_REFERENCE", Side::Server(&[traces::recheck])),
    (
        "CLEANUP_THROUGH_QUEUE",
        Side::Server(&[traces::queued_absent]),
    ),
    (
        "RETIREMENT_WAIT",
        Side::Server(&[traces::a_queued_key_waits_longer_than_a_form_and_its_body]),
    ),
    ("MARK", Side::Server(&[traces::sending])),
    ("RECHECK", Side::Server(&[traces::recheck])),
    ("WAIT_FOR_SENT", Side::Server(&[traces::early_answer])),
    (
        "REFUSE_DELETING",
        Side::Server(&[traces::sending, traces::lost_answer]),
    ),
    ("QUEUED_EXISTS", Side::Server(&[traces::queued_reupload])),
    ("TOKEN", Side::Server(&[traces::stale_answer])),
    (
        "finishedCounts",
        Side::Server(&[traces::a_finished_upload_keeps_its_object_from_the_collector]),
    ),
    (
        "looksAtAttach",
        Side::Server(&[traces::present_reserves_nothing]),
    ),
    ("waitsForDeletes", Side::Restore),
    ("waitsForForms", Side::Restore),
    ("dropsUploads", Side::Restore),
    ("marksMissing", Side::Restore),
    ("queuesUnnamed", Side::Restore),
];

pub enum Replay {
    Server(&'static [fn()]),
    Restore,
}

pub const TRACES: &[(&str, Replay)] = &[
    ("overlapTest", Replay::Server(&[traces::overlap])),
    ("existsTest", Replay::Server(&[traces::exists])),
    (
        "queuedReuploadTest",
        Replay::Server(&[traces::queued_reupload]),
    ),
    ("queuedAbsentTest", Replay::Server(&[traces::queued_absent])),
    (
        "reuploadAfterDeletionTest",
        Replay::Server(&[traces::reupload_after_deletion]),
    ),
    ("sendingTest", Replay::Server(&[traces::sending])),
    ("lostAnswerTest", Replay::Server(&[traces::lost_answer])),
    ("earlyAnswerTest", Replay::Server(&[traces::early_answer])),
    ("staleAnswerTest", Replay::Server(&[traces::stale_answer])),
    ("recheckTest", Replay::Server(&[traces::recheck])),
    ("latePostTest", Replay::Server(&[traces::late_post])),
    ("attachLaterTest", Replay::Server(&[traces::attach_later])),
    (
        "presentReservesNothingTest",
        Replay::Server(&[traces::present_reserves_nothing]),
    ),
    ("restoreMarksMissingTest", Replay::Restore),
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

fn restores(trace: &str) -> bool {
    let spec = include_str!("../../spec/uploads_test.qnt");
    let (_, after) = spec
        .split_once(&format!("run {trace} ="))
        .expect("the trace");
    let body = after.split_once("\n\n").map_or(after, |(body, _)| body);
    body.contains(".then(restore)")
}

#[test]
fn every_rule_of_the_upload_model_has_a_side_and_every_rule_of_the_server_a_test() {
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
    assert_eq!(server.count(), 12);
}

#[test]
fn every_trace_of_the_upload_model_is_replayed_unless_it_has_a_restore() {
    let listed: BTreeSet<&str> = TRACES.iter().map(|(trace, _)| *trace).collect();
    assert_eq!(listed.len(), TRACES.len(), "a trace is listed twice");
    assert_eq!(listed, traces_of_the_model());
    for (trace, replay) in TRACES {
        match replay {
            Replay::Server(tests) => {
                assert!(!tests.is_empty(), "{trace} has no test");
                assert!(!restores(trace), "{trace} has a restore");
            }
            Replay::Restore => assert!(restores(trace), "{trace} has no restore"),
        }
    }
}
