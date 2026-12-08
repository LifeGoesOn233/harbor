//! Facts belong to one process, never to the reusable session ID.
use std::collections::HashSet;
use harbor_protocol::{ProcessState, SessionActivity, SessionFacts, SessionState, TurnOutcome, TurnResult, TurnSource, TurnState};
use uuid::Uuid;

pub struct TurnTracker {
    pub facts: SessionFacts,
    // Unlike a bare Stop, a paired start or provider turn ID identifies a boundary.
    bounded: bool,
    completed: bool,
    completed_ids: HashSet<String>,
    completion_source: TurnSource,
}

impl TurnTracker {
    pub fn new(generation: String) -> Self {
        Self { facts: SessionFacts { generation, seq: 0, process: ProcessState::Running,
            exit_code: None, turn: TurnState::Unknown, turn_id: None, request_id: None,
            source: TurnSource::None, last_turn_outcome: None, activity: None },
            bounded: false, completed: false, completed_ids: HashSet::new(), completion_source: TurnSource::None }
    }

    pub fn activity(&mut self, input: bool, now: i64) {
        if self.facts.process != ProcessState::Running { return; }
        let activity = self.facts.activity.get_or_insert(SessionActivity { last_input_ms: None, last_output_ms: None });
        if input { activity.last_input_ms = Some(now); } else { activity.last_output_ms = Some(now); }
        self.facts.seq += 1;
    }

    pub fn terminate(&mut self, process: ProcessState, code: Option<i32>) {
        self.facts.process = process;
        self.facts.exit_code = code;
        self.facts.turn = TurnState::Unknown;
        self.facts.turn_id = None;
        self.facts.request_id = None;
        self.facts.seq += 1;
    }

    /// Return a notification only for a newly observed request or result. A producer
    /// without a reliable start/ID keeps its native Stop notifications, not global
    /// same-state deduplication. Different sources closing the same turn are merged.
    pub fn observe(&mut self, turn: TurnState, source: TurnSource, turn_id: Option<&str>, request_id: Option<&str>, result: Option<TurnResult>, now: i64) -> bool {
        let f = &mut self.facts;
        if f.process != ProcessState::Running || turn_id.is_some_and(|id| self.completed_ids.contains(id)) { return false; }
        let different = turn_id.is_some() && turn_id != f.turn_id.as_deref();
        if different && turn != TurnState::Working && self.bounded && !self.completed && f.turn_id.is_some() { return false; }
        if turn == TurnState::Working && (different || self.completed || !self.bounded) {
            self.bounded = true;
            self.completed = false;
            f.turn_id = Some(turn_id.map(String::from).unwrap_or_else(|| Uuid::new_v4().to_string()));
        } else if different {
            f.turn_id = turn_id.map(String::from);
            self.bounded = true;
            self.completed = false;
        }
        let notify = match turn {
            TurnState::Ended => {
                if self.completed && (self.bounded || self.completion_source != source) { return false; }
                self.completed = true;
                self.completion_source = source;
                if let Some(id) = &f.turn_id { self.completed_ids.insert(id.clone()); }
                f.last_turn_outcome = Some(TurnOutcome { id: Uuid::new_v4().to_string(), result: result.unwrap_or(TurnResult::Finished), at_ms: now });
                true
            }
            TurnState::Approval | TurnState::Blocked | TurnState::NeedsInput => f.turn != turn || different || request_id.is_some_and(|id| Some(id) != f.request_id.as_deref()),
            _ => false,
        };
        let req = if matches!(turn, TurnState::Approval | TurnState::Blocked | TurnState::NeedsInput) {
            request_id.map(String::from).or_else(|| if notify { Some(Uuid::new_v4().to_string()) } else { f.request_id.clone() })
        } else { None };
        if f.turn != turn || different || f.request_id != req || notify || f.source == TurnSource::None {
            f.turn = turn; f.request_id = req; f.source = source; f.seq += 1;
        }
        notify
    }
}

pub fn legacy(turn: TurnState) -> SessionState {
    match turn { TurnState::Working => SessionState::Working, TurnState::Approval => SessionState::WaitingApproval, TurnState::Ended => SessionState::Done, _ => SessionState::Idle }
}
