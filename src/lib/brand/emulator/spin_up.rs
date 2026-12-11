use std::time::Duration;

use tokio::time::Instant;

/// How long a radar reports Preparing after Transmit is asked: 1 to 2 s on
/// a 4G.
const PREPARING: Duration = Duration::from_millis(1200);

/// How long after it reports Transmit the first spokes arrive: 0.2 to 1.5 s
/// on a 4G.
const FIRST_PICTURE: Duration = Duration::from_millis(500);

/// A HALO20+ prepares for about 1.5 s and shows its picture at once
const HALO_PREPARING: Duration = Duration::from_millis(1500);

/// How long after Transmit a second range shows its first spokes while the
/// antenna already turns for the first: about 1 s on a 4G.
const JOINING_PICTURE: Duration = Duration::from_millis(1000);

/// The emulated radar's way from Standby to a picture.
#[derive(Default, Clone, Copy, PartialEq, Debug)]
pub(super) enum SpinUp {
    #[default]
    Standby,
    Preparing {
        ready_at: Instant,
        picture_after: Duration,
    },
    Transmit {
        picture_at: Instant,
    },
}

impl SpinUp {
    /// Transmit is asked. Asking again changes nothing, whether the radar is
    /// still preparing or transmitting already.
    pub(super) fn start(&mut self, now: Instant) {
        self.prepare(now, PREPARING, FIRST_PICTURE);
    }

    /// [`SpinUp::start`] with a HALO's times
    pub(super) fn start_halo(&mut self, now: Instant) {
        self.prepare(now, HALO_PREPARING, Duration::ZERO);
    }

    fn prepare(&mut self, now: Instant, preparing: Duration, picture_after: Duration) {
        if *self == SpinUp::Standby {
            *self = SpinUp::Preparing {
                ready_at: now + preparing,
                picture_after,
            };
        }
    }

    /// Transmit is asked while the antenna already turns for another range:
    /// there is nothing to prepare.
    pub(super) fn join(&mut self, now: Instant) {
        if *self == SpinUp::Standby {
            *self = SpinUp::Transmit {
                picture_at: now + JOINING_PICTURE,
            };
        }
    }

    pub(super) fn stop(&mut self) {
        *self = SpinUp::Standby;
    }

    /// Whether the radar has just now become ready to report Transmit.
    pub(super) fn became_ready(&mut self, now: Instant) -> bool {
        match *self {
            SpinUp::Preparing {
                ready_at,
                picture_after,
            } if now >= ready_at => {
                *self = SpinUp::Transmit {
                    picture_at: now + picture_after,
                };
                true
            }
            _ => false,
        }
    }

    pub(super) fn is_preparing(&self) -> bool {
        matches!(self, SpinUp::Preparing { .. })
    }

    pub(super) fn is_transmitting(&self) -> bool {
        matches!(self, SpinUp::Transmit { .. })
    }

    /// Whether spokes are sent.
    pub(super) fn has_picture(&self, now: Instant) -> bool {
        matches!(*self, SpinUp::Transmit { picture_at } if now >= picture_at)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn after(start: Instant, millis: u64) -> Instant {
        start + Duration::from_millis(millis)
    }

    #[test]
    fn a_radar_prepares_before_it_transmits() {
        let start = Instant::now();
        let mut radar = SpinUp::default();

        radar.start(start);

        assert!(radar.is_preparing());
        assert!(!radar.became_ready(after(start, 1199)));
        assert!(radar.became_ready(after(start, 1200)));
        assert!(radar.is_transmitting());
        assert!(!radar.became_ready(after(start, 1300)), "only once");
    }

    #[test]
    fn the_picture_follows_the_transmit_state() {
        let start = Instant::now();
        let mut radar = SpinUp::default();
        radar.start(start);
        assert!(!radar.has_picture(after(start, 1199)));

        radar.became_ready(after(start, 1200));

        assert!(!radar.has_picture(after(start, 1699)));
        assert!(radar.has_picture(after(start, 1700)));
    }

    #[test]
    fn asking_again_neither_restarts_nor_delays() {
        let start = Instant::now();
        let mut radar = SpinUp::default();
        radar.start(start);
        radar.start(after(start, 1000));
        assert!(radar.became_ready(after(start, 1200)));

        radar.start(after(start, 5000));

        assert!(radar.is_transmitting());
        assert!(radar.has_picture(after(start, 5000)));
    }

    #[test]
    fn standby_while_preparing_gives_up_the_start() {
        let start = Instant::now();
        let mut radar = SpinUp::default();
        radar.start(start);

        radar.stop();

        assert!(!radar.became_ready(after(start, 5000)));
        assert_eq!(radar, SpinUp::Standby);
    }
}
