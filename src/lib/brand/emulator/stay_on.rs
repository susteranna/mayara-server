use std::time::Duration;

use tokio::time::Instant;

/// How long a Navico radar keeps transmitting after the last stay-alive:
/// about 31 s measured on a 4G, about 25 s on a HALO24.
const HOLD_AFTER_LAST_STAY_ON: Duration = Duration::from_secs(30);

/// The emulated radar's watchdog on its client. A real radar is held up by a
/// periodic stay-alive that mayara leaves out while the radar should stand
/// down; here the verdict itself stands in for that stay-alive.
#[derive(Default)]
pub(super) struct StayOn {
    missing_since: Option<Instant>,
}

impl StayOn {
    /// Whether a transmitting radar has now gone long enough without the
    /// stay-alive to drop to standby.
    pub(super) fn lapsed(&mut self, transmitting: bool, stand_down: bool, now: Instant) -> bool {
        if !(transmitting && stand_down) {
            self.missing_since = None;
            return false;
        }
        let since = *self.missing_since.get_or_insert(now);
        now.duration_since(since) >= HOLD_AFTER_LAST_STAY_ON
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn after(start: Instant, seconds: u64) -> Instant {
        start + Duration::from_secs(seconds)
    }

    #[test]
    fn a_radar_that_is_held_up_keeps_transmitting() {
        let start = Instant::now();
        let mut stay_on = StayOn::default();

        assert!(!stay_on.lapsed(true, false, start));
        assert!(!stay_on.lapsed(true, false, after(start, 3600)));
    }

    #[test]
    fn a_radar_left_alone_drops_to_standby_after_the_hold_time() {
        let start = Instant::now();
        let mut stay_on = StayOn::default();

        assert!(!stay_on.lapsed(true, true, start));
        assert!(!stay_on.lapsed(true, true, after(start, 29)));
        assert!(stay_on.lapsed(true, true, after(start, 30)));
    }

    #[test]
    fn a_stay_alive_in_time_starts_the_hold_time_over() {
        let start = Instant::now();
        let mut stay_on = StayOn::default();

        assert!(!stay_on.lapsed(true, true, start));
        assert!(!stay_on.lapsed(true, false, after(start, 20)));
        assert!(!stay_on.lapsed(true, true, after(start, 40)));
        assert!(!stay_on.lapsed(true, true, after(start, 69)));
        assert!(stay_on.lapsed(true, true, after(start, 70)));
    }

    #[test]
    fn a_radar_in_standby_has_nothing_to_lapse() {
        let start = Instant::now();
        let mut stay_on = StayOn::default();

        assert!(!stay_on.lapsed(false, true, start));
        assert!(!stay_on.lapsed(false, true, after(start, 3600)));
        assert!(!stay_on.lapsed(true, true, after(start, 3601)));
    }
}
