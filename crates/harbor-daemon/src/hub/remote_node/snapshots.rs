use std::collections::{HashMap, VecDeque};

use harbor_protocol::{SessionFacts, SessionSummary};

pub const MAX_PENDING_GENERATIONS: usize = 256;

pub struct PendingState {
    pub id: String,
    pub facts: SessionFacts,
}

#[derive(Default)]
pub struct NodeSnapshots {
    pub sessions: HashMap<String, SessionSummary>,
    // Most recently updated last. A generation is authoritative only after an owner snapshot.
    pub pending: VecDeque<PendingState>,
}

impl NodeSnapshots {
    pub fn observe(&mut self, id: &str, facts: &SessionFacts) -> bool {
        let session = self.sessions.get_mut(id);
        let unknown_session = session.is_none();
        if let Some(s) = session {
            let different_generation = s.facts.generation != facts.generation;
            if !different_generation {
                if s.facts.seq > facts.seq {
                    return false;
                }
                s.facts = facts.clone();
                return true;
            }
        }
        if let Some(i) = self
            .pending
            .iter()
            .position(|p| p.id == id && p.facts.generation == facts.generation)
        {
            if self.pending[i].facts.seq >= facts.seq {
                return false;
            }
            self.pending.remove(i);
        } else if self.pending.len() == MAX_PENDING_GENERATIONS {
            self.pending.pop_front();
        }
        self.pending.push_back(PendingState {
            id: id.into(),
            facts: facts.clone(),
        });
        unknown_session
    }

    pub fn reconcile(&mut self, s: &mut SessionSummary) {
        let same_generation = self
            .sessions
            .get(&s.id)
            .is_some_and(|prev| prev.facts.generation == s.facts.generation);
        let mut latest: Option<SessionFacts> = None;
        self.pending.retain(|p| {
            if p.id != s.id {
                return true;
            }
            if p.facts.generation != s.facts.generation {
                // An in-flight snapshot can still describe the previously cached generation.
                return same_generation;
            }
            if p.facts.seq > s.facts.seq {
                latest = Some(p.facts.clone());
            }
            false
        });
        if let Some(facts) = latest {
            s.facts = facts;
        }
        if let Some(prev) = self.sessions.get(&s.id)
            && prev.facts.generation == s.facts.generation
            && prev.facts.seq > s.facts.seq
        {
            s.facts = prev.facts.clone();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::turn::TurnTracker;
    use harbor_protocol::{NodeRef, ProcessState, SessionCapabilities};

    #[test]
    fn initial_summary_keeps_early_events_from_its_own_generation() {
        let mut cache = NodeSnapshots::default();
        let mut tracker = TurnTracker::new("current".into());
        let mut summary: SessionSummary = serde_json::from_value(serde_json::json!({
            "id": "s", "project_id": "p", "title": "test", "workload": "shell",
            "capabilities": SessionCapabilities::for_node(&NodeRef::Local),
            "node": {"kind": "local"}, "root_path": "/tmp", "command": "sh", "args": [],
            "cwd": "/tmp", "created_at": "now", "facts": tracker.facts,
            "repos": [], "commands": [], "forwards": [], "archived": false
        }))
        .unwrap();
        tracker.terminate(ProcessState::Exited, Some(7));
        assert!(cache.observe("s", &tracker.facts));
        cache.reconcile(&mut summary);
        assert_eq!(summary.facts, tracker.facts);
        cache.sessions.insert("s".into(), summary);
        let old = TurnTracker::new("previous".into());
        assert!(!cache.observe("s", &old.facts));
        assert_eq!(cache.sessions["s"].facts.exit_code, Some(7));
    }

    #[test]
    fn cached_generation_waits_for_owner_before_applying_early_state() {
        let old = TurnTracker::new("old".into()).facts;
        let mut summary: SessionSummary = serde_json::from_value(serde_json::json!({
            "id": "s", "project_id": "p", "title": "test", "workload": "shell",
            "capabilities": SessionCapabilities::for_node(&NodeRef::Local),
            "node": {"kind": "local"}, "root_path": "/tmp", "command": "sh", "args": [],
            "cwd": "/tmp", "created_at": "now", "facts": old,
            "repos": [], "commands": [], "forwards": [], "archived": false
        }))
        .unwrap();
        let mut cache = NodeSnapshots::default();
        cache.sessions.insert(summary.id.clone(), summary.clone());
        let mut tracker = TurnTracker::new("new".into());
        let snapshot = tracker.facts.clone();
        tracker.terminate(ProcessState::Exited, Some(9));
        let latest = tracker.facts;
        assert!(!cache.observe("s", &latest));
        assert!(!cache.observe("s", &snapshot));
        cache.reconcile(&mut summary);
        assert_eq!(summary.facts, old);
        assert_eq!(cache.sessions["s"].facts.process, ProcessState::Running);
        summary.facts = snapshot;
        cache.reconcile(&mut summary);
        assert_eq!(summary.facts, latest);
        assert_eq!(summary.facts.process, ProcessState::Exited);
        assert_eq!(summary.facts.exit_code, Some(9));
        assert!(cache.pending.is_empty());
    }

    #[test]
    fn early_state_cache_evicts_oldest_generation() {
        let mut cache = NodeSnapshots::default();
        for i in 0..=MAX_PENDING_GENERATIONS {
            let facts = TurnTracker::new(i.to_string()).facts;
            cache.observe("s", &facts);
        }
        assert_eq!(cache.pending.len(), MAX_PENDING_GENERATIONS);
        assert_eq!(cache.pending.front().unwrap().facts.generation, "1");
    }
}
