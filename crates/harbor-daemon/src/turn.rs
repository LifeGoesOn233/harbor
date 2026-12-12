//! Facts belong to one process, never to the reusable session ID.
use harbor_protocol::{
    ProcessState, SessionActivity, SessionFacts, SessionState, TurnOutcome, TurnResult, TurnSource,
    TurnState,
};
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub struct TurnTransition {
    pub session_id: Uuid,
    pub project_id: String,
    pub generation: String,
    pub prev_process: ProcessState,
    pub next_process: ProcessState,
    pub exit_code: Option<i32>,
    pub prev_turn: TurnState,
    pub next_turn: TurnState,
    pub source: TurnSource,
    pub turn_id: Option<String>,
    pub request_id: Option<String>,
    pub outcome: Option<TurnOutcome>,
    pub at_ms: i64,
}

pub struct ObserveOutcome {
    pub notify: bool,
    pub transition: Option<TurnTransition>,
}

pub struct TurnTracker {
    pub facts: SessionFacts,
    // Unlike a bare Stop, a paired start or provider turn ID identifies a boundary.
    bounded: bool,
    completed: bool,
    provider_turn: bool,
    completed_ids: HashSet<String>,
    retired_requests: HashSet<String>,
    completion_source: TurnSource,
    merged_echo: bool,
}

impl TurnTracker {
    pub fn new(generation: String) -> Self {
        Self {
            facts: SessionFacts {
                generation,
                seq: 0,
                process: ProcessState::Running,
                exit_code: None,
                turn: TurnState::Unknown,
                turn_id: None,
                request_id: None,
                source: TurnSource::None,
                last_turn_outcome: None,
                activity: None,
            },
            bounded: false,
            completed: false,
            provider_turn: false,
            completed_ids: HashSet::new(),
            retired_requests: HashSet::new(),
            completion_source: TurnSource::None,
            merged_echo: false,
        }
    }

    pub fn activity(&mut self, input: bool, now: i64) {
        if self.facts.process != ProcessState::Running {
            return;
        }
        let activity = self.facts.activity.get_or_insert(SessionActivity {
            last_input_ms: None,
            last_output_ms: None,
        });
        if input {
            activity.last_input_ms = Some(now);
        } else {
            activity.last_output_ms = Some(now);
        }
    }

    pub fn terminate(&mut self, process: ProcessState, code: Option<i32>) {
        self.facts.process = process;
        self.facts.exit_code = code;
        self.facts.turn = TurnState::Unknown;
        self.facts.turn_id = None;
        self.facts.request_id = None;
        self.facts.seq += 1;
    }

    pub fn terminate_with_transition(
        &mut self,
        session_id: Uuid,
        project_id: &str,
        process: ProcessState,
        code: Option<i32>,
        now: i64,
    ) -> Option<TurnTransition> {
        if self.facts.process != ProcessState::Running {
            return None;
        }
        let prev_process = self.facts.process;
        let prev_turn = self.facts.turn;
        self.terminate(process, code);
        Some(TurnTransition {
            session_id,
            project_id: project_id.to_owned(),
            generation: self.facts.generation.clone(),
            prev_process,
            next_process: self.facts.process,
            exit_code: self.facts.exit_code,
            prev_turn,
            next_turn: self.facts.turn,
            source: TurnSource::None,
            turn_id: None,
            request_id: None,
            outcome: None,
            at_ms: now,
        })
    }

    pub fn accepts(&self, turn: TurnState, id: Option<&str>, request: Option<&str>) -> bool {
        let different = id.is_some() && id != self.facts.turn_id.as_deref();
        self.facts.process == ProcessState::Running
            && !id.is_some_and(|id| self.completed_ids.contains(id))
            && !(different && turn != TurnState::Working && self.provider_turn && !self.completed)
            && (different || !request.is_some_and(|id| self.retired_requests.contains(id)))
    }

    /// Return a notification only for a newly observed request or result. A producer
    /// without a reliable start/ID keeps its native Stop notifications, not global
    /// same-state deduplication. Different sources closing the same turn are merged.
    #[cfg(test)]
    pub fn observe(
        &mut self,
        turn: TurnState,
        source: TurnSource,
        turn_id: Option<&str>,
        request_id: Option<&str>,
        result: Option<TurnResult>,
        now: i64,
    ) -> bool {
        self.observe_with_transition(
            Uuid::nil(),
            "",
            turn,
            source,
            turn_id,
            request_id,
            result,
            now,
        )
        .notify
    }

    /// Return notification flag and atomic `TurnTransition` when semantic state/seq changes.
    #[allow(clippy::too_many_arguments)]
    pub fn observe_with_transition(
        &mut self,
        session_id: Uuid,
        project_id: &str,
        turn: TurnState,
        source: TurnSource,
        turn_id: Option<&str>,
        request_id: Option<&str>,
        result: Option<TurnResult>,
        now: i64,
    ) -> ObserveOutcome {
        if !self.accepts(turn, turn_id, request_id) {
            return ObserveOutcome {
                notify: false,
                transition: None,
            };
        }
        let prev_process = self.facts.process;
        let prev_turn = self.facts.turn;
        let prev_seq = self.facts.seq;
        let f = &mut self.facts;
        let different = turn_id.is_some() && turn_id != f.turn_id.as_deref();
        let new_turn =
            different || (turn == TurnState::Working && (self.completed || !self.bounded));
        if new_turn {
            self.retired_requests.clear();
        }
        if self.completed && turn != TurnState::Ended {
            self.merged_echo = true;
        }
        if turn == TurnState::Working && new_turn {
            self.bounded = true;
            self.completed = false;
            if different
                && self.provider_turn
                && let Some(id) = &f.turn_id
            {
                self.completed_ids.insert(id.clone()); // superseded even without an observed end
            }
            self.provider_turn = turn_id.is_some();
            f.turn_id = Some(
                turn_id
                    .map(String::from)
                    .unwrap_or_else(|| Uuid::new_v4().to_string()),
            );
        } else if different {
            self.provider_turn = true;
            f.turn_id = turn_id.map(String::from);
            self.bounded = true;
            self.completed = false;
        }
        let notify = match turn {
            TurnState::Ended => {
                let echo = self.completed && !self.merged_echo && self.completion_source != source;
                if self.completed && (self.bounded || echo) {
                    self.merged_echo |= echo;
                    let refined = if let (Some(outcome), Some(result)) =
                        (&mut f.last_turn_outcome, result)
                        && outcome.result == TurnResult::Finished
                        && result != outcome.result
                    {
                        outcome.result = result;
                        f.source = source;
                        f.seq += 1;
                        Some(outcome.clone())
                    } else {
                        None
                    };
                    let transition = refined.map(|outcome| TurnTransition {
                        session_id,
                        project_id: project_id.to_owned(),
                        generation: f.generation.clone(),
                        prev_process,
                        next_process: f.process,
                        exit_code: f.exit_code,
                        prev_turn,
                        next_turn: f.turn,
                        source: f.source,
                        turn_id: f.turn_id.clone(),
                        request_id: f.request_id.clone(),
                        outcome: Some(outcome),
                        at_ms: now,
                    });
                    return ObserveOutcome {
                        notify: false,
                        transition,
                    };
                }
                self.completed = true;
                self.completion_source = source;
                self.merged_echo = false;
                if self.provider_turn
                    && let Some(id) = &f.turn_id
                {
                    self.completed_ids.insert(id.clone());
                }
                f.last_turn_outcome = Some(TurnOutcome {
                    id: Uuid::new_v4().to_string(),
                    result: result.unwrap_or(TurnResult::Finished),
                    at_ms: now,
                });
                true
            }
            TurnState::Approval | TurnState::Blocked | TurnState::NeedsInput => {
                f.turn != turn
                    || different
                    || request_id.is_some_and(|id| Some(id) != f.request_id.as_deref())
            }
            _ => false,
        };
        let req = if matches!(
            turn,
            TurnState::Approval | TurnState::Blocked | TurnState::NeedsInput
        ) {
            request_id.map(String::from).or_else(|| {
                if notify {
                    Some(Uuid::new_v4().to_string())
                } else {
                    f.request_id.clone()
                }
            })
        } else {
            None
        };
        if f.turn != turn
            || different
            || f.request_id != req
            || notify
            || f.source == TurnSource::None
        {
            if !new_turn
                && f.request_id != req
                && let Some(old) = &f.request_id
            {
                self.retired_requests.insert(old.clone());
            }
            f.turn = turn;
            f.request_id = req;
            f.source = source;
            f.seq += 1;
        }
        let transition = (f.seq != prev_seq).then(|| TurnTransition {
            session_id,
            project_id: project_id.to_owned(),
            generation: f.generation.clone(),
            prev_process,
            next_process: f.process,
            exit_code: f.exit_code,
            prev_turn,
            next_turn: f.turn,
            source: f.source,
            turn_id: f.turn_id.clone(),
            request_id: f.request_id.clone(),
            outcome: (f.turn == TurnState::Ended)
                .then(|| f.last_turn_outcome.clone())
                .flatten(),
            at_ms: now,
        });
        ObserveOutcome { notify, transition }
    }
}

pub fn legacy(turn: TurnState) -> SessionState {
    match turn {
        TurnState::Working => SessionState::Working,
        TurnState::Approval => SessionState::WaitingApproval,
        TurnState::Ended => SessionState::Done,
        _ => SessionState::Idle,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use TurnSource::{Hook, Osc7501};
    use TurnState::{Approval, Ended, Idle, Working};

    #[test]
    fn request_and_outcome_ids_survive_io_and_duplicate_signals() {
        let mut t = TurnTracker::new("generation".into());
        t.observe(Working, Hook, Some("one"), None, None, 1);
        assert!(t.observe(Approval, Osc7501, None, None, None, 2));
        let request = t.facts.request_id.clone();
        t.activity(true, 3);
        t.activity(false, 4);
        assert!(!t.observe(Approval, Hook, None, None, None, 5));
        assert_eq!(t.facts.request_id, request);
        assert!(t.observe(Ended, Hook, Some("one"), None, None, 6));
        let outcome = t.facts.last_turn_outcome.clone().unwrap();
        assert!(!t.observe(Ended, Osc7501, None, None, None, 7));
        t.observe(Idle, Osc7501, None, None, None, 8);
        assert_eq!(t.facts.last_turn_outcome.as_ref(), Some(&outcome));
        t.observe(Working, Hook, Some("two"), None, None, 9);
        assert!(!t.observe(Ended, Hook, Some("one"), None, None, 10));
        assert_eq!(t.facts.turn, Working);
        assert!(t.observe(
            Ended,
            Hook,
            Some("two"),
            None,
            Some(TurnResult::Interrupted),
            11
        ));
        assert_ne!(t.facts.last_turn_outcome.as_ref().unwrap().id, outcome.id);
        t.terminate(ProcessState::Exited, Some(7));
        let snapshot = t.facts.clone();
        t.activity(false, 12);
        assert!(!t.observe(Working, Hook, None, None, None, 13));
        assert_eq!(t.facts, snapshot);
    }

    #[test]
    fn stale_requests_and_intervening_idle_do_not_hide_new_outcomes() {
        let mut t = TurnTracker::new("g".into());
        assert!(t.observe(Ended, Osc7501, None, None, None, 1));
        t.observe(Idle, Osc7501, None, None, None, 2);
        assert!(t.observe(Ended, Hook, None, None, Some(TurnResult::Failed), 3));
        assert_eq!(
            t.facts.last_turn_outcome.as_ref().unwrap().result,
            TurnResult::Failed
        );
        t.observe(Working, Hook, Some("turn"), None, None, 4);
        assert!(t.observe(Approval, Hook, Some("turn"), Some("a"), None, 5));
        assert!(t.observe(Approval, Hook, Some("turn"), Some("b"), None, 6));
        let current = t.facts.clone();
        assert!(!t.observe(Approval, Hook, Some("turn"), Some("a"), None, 7));
        assert_eq!(current, t.facts);
    }

    #[test]
    fn activity_updates_timestamps_without_bumping_seq() {
        let mut t = TurnTracker::new("gen-act".into());
        let initial_seq = t.facts.seq;
        t.activity(true, 100);
        t.activity(false, 200);
        assert_eq!(t.facts.seq, initial_seq);
        let act = t.facts.activity.as_ref().unwrap();
        assert_eq!(act.last_input_ms, Some(100));
        assert_eq!(act.last_output_ms, Some(200));
    }

    #[test]
    fn standalone_stops_are_not_permanently_deduplicated() {
        let mut t = TurnTracker::new("generation".into());
        assert!(t.observe(Ended, Hook, None, None, None, 1));
        assert!(!t.observe(Ended, Osc7501, None, None, None, 2));
        assert!(t.observe(Ended, Hook, None, None, None, 3));
    }

    #[test]
    fn transition_does_not_leak_previous_failed_outcome_into_next_working_turn() {
        let sid = Uuid::new_v4();
        let mut t = TurnTracker::new("gen-1".into());
        let start = t.observe_with_transition(sid, "p1", Working, Hook, Some("t1"), None, None, 10);
        let t1 = start.transition.unwrap();
        assert_eq!(t1.next_turn, Working);
        assert_eq!(t1.outcome, None);

        let end = t.observe_with_transition(
            sid,
            "p1",
            Ended,
            Hook,
            Some("t1"),
            None,
            Some(TurnResult::Failed),
            20,
        );
        let t2 = end.transition.unwrap();
        assert_eq!(t2.next_turn, Ended);
        assert_eq!(t2.outcome.as_ref().unwrap().result, TurnResult::Failed);

        let next = t.observe_with_transition(sid, "p1", Working, Hook, Some("t2"), None, None, 30);
        let t3 = next.transition.unwrap();
        assert_eq!(t3.prev_turn, Ended);
        assert_eq!(t3.next_turn, Working);
        assert_eq!(t3.outcome, None);
    }

    #[test]
    fn terminate_with_transition_emits_exited_and_stopped_transitions_once() {
        let sid = Uuid::new_v4();
        let mut t1 = TurnTracker::new("gen-a".into());
        t1.observe_with_transition(sid, "p1", Working, Hook, Some("t1"), None, None, 10);
        let exited = t1
            .terminate_with_transition(sid, "p1", ProcessState::Exited, Some(7), 20)
            .unwrap();
        assert_eq!(exited.prev_process, ProcessState::Running);
        assert_eq!(exited.next_process, ProcessState::Exited);
        assert_eq!(exited.exit_code, Some(7));
        assert_eq!(exited.prev_turn, Working);
        assert_eq!(exited.next_turn, TurnState::Unknown);
        assert_eq!(exited.outcome, None);
        assert!(
            t1.terminate_with_transition(sid, "p1", ProcessState::Stopped, None, 30)
                .is_none()
        );

        let mut t2 = TurnTracker::new("gen-b".into());
        t2.observe_with_transition(sid, "p1", Working, Hook, Some("t2"), None, None, 10);
        let stopped = t2
            .terminate_with_transition(sid, "p1", ProcessState::Stopped, None, 25)
            .unwrap();
        assert_eq!(stopped.prev_process, ProcessState::Running);
        assert_eq!(stopped.next_process, ProcessState::Stopped);
        assert_eq!(stopped.exit_code, None);
        assert_eq!(stopped.prev_turn, Working);
        assert_eq!(stopped.next_turn, TurnState::Unknown);
    }
}
