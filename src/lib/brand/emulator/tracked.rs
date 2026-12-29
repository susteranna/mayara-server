//! The ships an emulated radar follows by itself, a HALO's AutoTrack. They come
//! from the program that draws the spokes (see `spoke_source`), once a turn;
//! the emulator holds the last list for whoever asks and passes on what is
//! asked of it. mayara's own target tracking has no part in this.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use serde::Serialize;
use serde_json::Value;

/// Requests that wait for the next question, at most
const MOST_ASKED: usize = 100;

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Tracked {
    /// Counts the lists; none while the radar follows nothing by itself
    pub turn: Option<u64>,
    pub targets: Vec<Value>,
}

/// What a client asked of the radar's tracking
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Request {
    /// Stop watching the target with this running number
    Stop(u32),
    /// Watch what is at this distance in meters and angle from the bow in radians
    Watch(f64, f64),
}

#[derive(Default)]
struct Held {
    tracked: Tracked,
    lists: u64,
    asked: Vec<Request>,
}

static HELD: LazyLock<Mutex<HashMap<String, Held>>> = LazyLock::new(Mutex::default);

fn held() -> MutexGuard<'static, HashMap<String, Held>> {
    HELD.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The last list of a radar, `None` when there is no such radar here
pub fn read(radar: &str) -> Option<Tracked> {
    held().get(radar).map(|h| h.tracked.clone())
}

/// Returns whether the radar follows ships and will hear of it
pub fn ask(radar: &str, request: Request) -> bool {
    let mut all = held();
    let Some(held) = all.get_mut(radar).filter(|h| h.tracked.turn.is_some()) else {
        return false;
    };
    if held.asked.len() >= MOST_ASKED {
        return false;
    }
    // A stopped target goes at once, not at the end of the turn
    if let Request::Stop(place) = request {
        let is_it = |t: &Value| t["place"].as_u64() == Some(place.into());
        held.tracked.targets.retain(|t| !is_it(t));
    }
    held.asked.push(request);
    true
}

/// A radar that can follow ships exists
pub(super) fn offer(radar: &str) {
    held().entry(radar.to_string()).or_default();
}

pub(super) fn set(radar: &str, targets: Vec<Value>) {
    if let Some(held) = held().get_mut(radar) {
        held.lists += 1;
        held.tracked = Tracked {
            turn: Some(held.lists),
            targets,
        };
    }
}

/// Standby, or nobody follows the ships any more
pub(super) fn clear(radar: &str) {
    if let Some(held) = held().get_mut(radar) {
        held.tracked = Tracked::default();
        held.asked.clear();
    }
}

/// AutoTrack was switched off: what the radar found by itself goes at once
pub(super) fn switched_off(radar: &str) {
    if let Some(held) = held().get_mut(radar) {
        held.tracked
            .targets
            .retain(|t| t["byHand"].as_bool() == Some(true));
    }
}

/// What was asked since the last question
pub(super) fn take_asked(radar: &str) -> Vec<Request> {
    held()
        .get_mut(radar)
        .map(|h| std::mem::take(&mut h.asked))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_last_list_is_kept_until_standby() {
        let radar = "emu-tracked-1";
        assert_eq!(read(radar), None);
        offer(radar);
        assert_eq!(read(radar), Some(Tracked::default()));
        assert!(!ask(radar, Request::Stop(1)), "nothing is followed yet");
        set(radar, vec![json!({"place": 1}), json!({"place": 2})]);
        assert!(ask(radar, Request::Stop(1)));
        let now = read(radar).unwrap();
        assert_eq!(
            (now.turn, now.targets),
            (Some(1), vec![json!({"place": 2})])
        );
        assert_eq!(take_asked(radar), [Request::Stop(1)]);
        assert!(take_asked(radar).is_empty());
        clear(radar);
        assert_eq!(read(radar), Some(Tracked::default()));
        // a list of a later run is never taken for an earlier one
        set(radar, Vec::new());
        assert_eq!(read(radar).unwrap().turn, Some(2));
    }

    #[test]
    fn switched_off_only_those_chosen_by_hand_stay() {
        let radar = "emu-tracked-2";
        offer(radar);
        let chosen = json!({"place": 2, "byHand": true});
        set(
            radar,
            vec![json!({"place": 1, "byHand": false}), chosen.clone()],
        );
        switched_off(radar);
        assert_eq!(read(radar).unwrap().targets, [chosen]);
    }
}
