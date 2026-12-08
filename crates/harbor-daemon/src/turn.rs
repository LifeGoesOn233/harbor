//! Facts belong to one process, never to the reusable session ID.
use harbor_protocol::{
    ProcessState, SessionActivity, SessionFacts, SessionState, TurnOutcome, TurnResult, TurnSource,
    TurnState,
};
use std::collections::HashSet;
use uuid::Uuid;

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
    pub fn observe(
        &mut self,
        turn: TurnState,
        source: TurnSource,
        turn_id: Option<&str>,
        request_id: Option<&str>,
        result: Option<TurnResult>,
        now: i64,
    ) -> bool {
        if !self.accepts(turn, turn_id, request_id) {
            return false;
        }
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
                    if let (Some(outcome), Some(result)) = (&mut f.last_turn_outcome, result)
                        && outcome.result == TurnResult::Finished
                        && result != outcome.result
                    {
                        outcome.result = result;
                        f.source = source;
                        f.seq += 1;
                    }
                    return false;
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
        notify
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
}
