//! One of the ranges of an emulated radar, and what it shares with the other:
//! the antenna and the boat it stands on.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use tokio::time::Instant;

use super::antenna::{Antenna, AntennaKind};
use crate::radar::GeoPosition;
use crate::radar::settings::SharedControls;

/// The boat as the first range moves it
#[derive(Clone, Copy)]
pub(super) struct OwnShip {
    pub position: GeoPosition,
    pub heading: f64,
    /// Where the test scenario is built around
    pub world_origin: GeoPosition,
    /// How often the boat has turned round
    pub turns: u32,
    /// Whether another navigation source places the boat
    pub following: bool,
}

pub(super) struct Channel {
    /// 0 for the only or the A range, 1 for the B range
    pub index: usize,
    pub antenna: Arc<Mutex<Antenna>>,
    pub own_ship: Arc<Mutex<Option<OwnShip>>>,
    /// Whether this range moves the boat, while its radar is the one that does
    mover: Option<Arc<AtomicBool>>,
    /// The other range's controls, on a dual-range radar
    pub twin: Option<SharedControls>,
}

impl Channel {
    /// The channels of one radar, one for every set of controls.
    /// While `first` is set, this is the radar whose first range moves the boat.
    pub(super) fn all(
        kind: AntennaKind,
        controls: &[SharedControls],
        own_ship: &Arc<Mutex<Option<OwnShip>>>,
        first: &Arc<AtomicBool>,
    ) -> Vec<Channel> {
        let antenna = Arc::new(Mutex::new(Antenna::new(kind, Instant::now())));
        (0..controls.len())
            .map(|index| Channel {
                index,
                antenna: antenna.clone(),
                own_ship: own_ship.clone(),
                mover: (index == 0).then(|| first.clone()),
                twin: (controls.len() == 2).then(|| controls[1 - index].clone()),
            })
            .collect()
    }

    /// One range moves the boat; every other takes it from there.
    pub(super) fn moves_the_boat(&self) -> bool {
        self.mover
            .as_ref()
            .is_some_and(|first| first.load(Ordering::Relaxed))
    }
}
