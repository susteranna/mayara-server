//! The antenna, which the two ranges of a dual-range radar share: it turns at
//! one speed, and both pictures are drawn where it points.

use std::time::Duration;
use tokio::time::Instant;

use super::EMULATOR_SPOKES;

/// Turns a minute of the generic radar, whatever it is set to
const GENERIC_RPM: f64 = 24.0;

// Turns a minute measured on a 4G
/// Any range longer than `LONGEST_FAST_RANGE`
const GEN4_LONG_RANGE_RPM: f64 = 20.8;
/// Both ranges transmitting, whatever their scan speed
const GEN4_DUAL_RPM: f64 = 23.8;
/// One range, by scan speed: Normal, Medium, Medium-High
const GEN4_SINGLE_RPM: [f64; 3] = [23.8, 35.7, 47.7];
/// Meters: a 4G turns fast at 1500 m and slowly at 1852 m
const LONGEST_FAST_RANGE: u32 = 1500;

// Turns a minute measured on a HALO20+
/// By scan speed: Off, Medium, Medium Plus (not measured, taken between its
/// neighbours), High
const HALO_RPM: [f64; 4] = [22.5, 30.5, 39.0, 47.5];
/// The HALO slows in steps as its range grows: the most it turns up to each
/// range in meters, whatever the scan speed
const HALO_RANGE_RPM: [(u32, f64); 9] = [
    (2_800, 47.5),
    (3_800, 38.5),
    (5_600, 39.2),
    (7_500, 33.4),
    (11_200, 32.0),
    (14_900, 27.8),
    (22_300, 26.5),
    (44_500, 22.6),
    (u32::MAX, 20.9),
];
/// Two ranges at a different scan speed: this much of the faster one, never
/// less than the slower one
const HALO_TWO_SCAN_SPEEDS: f64 = 0.9;

#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) enum AntennaKind {
    Generic,
    Gen4,
    Halo,
}

/// What a transmitting range asks of the antenna
#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) struct Turning {
    pub range: u32,
    pub scan_speed: usize,
}

pub(super) struct Antenna {
    kind: AntennaKind,
    ranges: [Option<Turning>; 2],
    /// Where it points, in spokes since it started, never wrapped
    position: f64,
    at: Instant,
    /// Timed transmit is the antenna's: both ranges go together
    timed: Option<Timed>,
}

/// Where a timed transmit cycle is, as a HALO20+ was recorded doing it
#[derive(Clone, Copy, PartialEq, Debug)]
enum Timed {
    /// Transmitting its number of scans, counted from where the antenna first turned
    Scanning {
        from: Option<f64>,
    },
    Resting {
        until: Instant,
    },
    /// Held by an open radar menu: transmitting, the count stands still
    Paused {
        count: u32,
    },
}

impl Antenna {
    pub(super) fn new(kind: AntennaKind, now: Instant) -> Self {
        Antenna {
            kind,
            ranges: [None; 2],
            position: 0.0,
            at: now,
            timed: None,
        }
    }

    pub(super) fn rpm(&self) -> f64 {
        if self.kind == AntennaKind::Generic {
            return GENERIC_RPM;
        }
        if self.kind == AntennaKind::Halo {
            return self.halo_rpm();
        }
        let mut transmitting = self.ranges.iter().flatten();
        match (transmitting.next(), transmitting.next()) {
            (None, _) => 0.0,
            (Some(a), b)
                if a.range > LONGEST_FAST_RANGE
                    || b.is_some_and(|b| b.range > LONGEST_FAST_RANGE) =>
            {
                GEN4_LONG_RANGE_RPM
            }
            (Some(_), Some(_)) => GEN4_DUAL_RPM,
            (Some(a), None) => GEN4_SINGLE_RPM[a.scan_speed.min(GEN4_SINGLE_RPM.len() - 1)],
        }
    }

    /// Two ranges never turn it faster than the longer one allows, whichever of
    /// the two that is. A slower scan speed on one of them takes off about a tenth.
    fn halo_rpm(&self) -> f64 {
        let asked = || self.ranges.iter().flatten();
        let most = asked()
            .map(|t| {
                HALO_RANGE_RPM
                    .iter()
                    .find(|(up_to, _)| t.range <= *up_to)
                    .map_or(HALO_RPM[0], |(_, rpm)| *rpm)
            })
            .fold(f64::INFINITY, f64::min);
        let speeds = || asked().map(|t| HALO_RPM[t.scan_speed.min(HALO_RPM.len() - 1)].min(most));
        let fast = speeds().fold(0.0, f64::max);
        let slow = speeds().fold(fast, f64::min);
        if fast - slow < 1.0 {
            fast
        } else {
            slow.max(fast * HALO_TWO_SCAN_SPEEDS)
        }
    }

    /// Carry the timed transmit cycle on. `asked` is what was last asked: 0 off, 1 run, 2 pause. Returns whether to
    /// transmit now and the count the radar reports (scans left, plus one; seconds in standby), or `None` when off.
    pub(super) fn timed_transmit(
        &mut self,
        asked: u8,
        scans: f64,
        standby: Duration,
        now: Instant,
    ) -> Option<(bool, u32)> {
        let position = self.position(now);
        let turning = self.rpm() > 0.0;
        let whole = scans as u32 + 1;
        let left = |from: Option<f64>| {
            let turned = from.map_or(0.0, |from| (position - from) / EMULATOR_SPOKES as f64);
            whole.saturating_sub(turned.max(0.0) as u32)
        };
        let next = match (asked, self.timed) {
            (0, _) => None,
            (2, Some(Timed::Paused { count })) => Some(Timed::Paused { count }),
            (2, Some(Timed::Scanning { from })) => Some(Timed::Paused { count: left(from) }),
            (2, Some(Timed::Resting { until })) => Some(Timed::Paused {
                count: until.saturating_duration_since(now).as_secs_f64().ceil() as u32,
            }),
            (2, None) => None,
            // a start, or a resume, which begins the transmit part again
            (_, None | Some(Timed::Paused { .. })) => Some(Timed::Scanning { from: None }),
            (_, Some(Timed::Scanning { from: None })) => Some(Timed::Scanning {
                from: turning.then_some(position),
            }),
            (_, Some(Timed::Scanning { from })) if left(from) <= 1 => Some(Timed::Resting {
                until: now + standby,
            }),
            (_, Some(Timed::Resting { until })) if now >= until => {
                Some(Timed::Scanning { from: None })
            }
            (_, timed) => timed,
        };
        self.timed = next;
        next.map(|timed| match timed {
            Timed::Scanning { from } => (true, left(from)),
            Timed::Resting { until } => (
                false,
                until.saturating_duration_since(now).as_secs_f64().ceil() as u32,
            ),
            Timed::Paused { count } => (true, count),
        })
    }

    /// Where it points now, in spokes since it started.
    pub(super) fn position(&mut self, now: Instant) -> f64 {
        let seconds = now.saturating_duration_since(self.at).as_secs_f64();
        self.position += seconds * self.rpm() / 60.0 * EMULATOR_SPOKES as f64;
        self.at = now;
        self.position
    }

    /// What range `channel` asks for now, `None` when it does not transmit.
    pub(super) fn set(&mut self, channel: usize, turning: Option<Turning>, now: Instant) {
        // The way gone so far was at the old speed
        self.position(now);
        self.ranges[channel] = turning;
    }

    /// Whether the antenna already turns for another range than `channel`.
    pub(super) fn turns_for_another(&self, channel: usize) -> bool {
        self.ranges
            .iter()
            .enumerate()
            .any(|(other, turning)| other != channel && turning.is_some())
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn turning(range: u32, scan_speed: usize) -> Option<Turning> {
        Some(Turning { range, scan_speed })
    }

    fn rpm(a: Option<Turning>, b: Option<Turning>) -> f64 {
        let now = Instant::now();
        let mut antenna = Antenna::new(AntennaKind::Gen4, now);
        antenna.set(0, a, now);
        antenna.set(1, b, now);
        antenna.rpm()
    }

    /// The speeds measured on a 4G.
    #[test]
    fn a_4g_turns_as_measured() {
        assert_eq!(rpm(turning(463, 0), None), 23.8);
        assert_eq!(rpm(turning(463, 1), None), 35.7);
        assert_eq!(rpm(turning(463, 2), None), 47.7);
        assert_eq!(rpm(None, turning(463, 1)), 35.7);
        assert_eq!(rpm(turning(1500, 1), None), 35.7);
        assert_eq!(rpm(turning(1852, 2), None), 20.8);
        assert_eq!(rpm(turning(463, 2), turning(463, 2)), 23.8);
        assert_eq!(rpm(turning(926, 1), turning(1852, 1)), 20.8);
        assert_eq!(rpm(None, None), 0.0);
    }

    /// Both ranges transmitting, as measured on a HALO20+
    #[test]
    fn a_halo_turns_as_the_longer_of_its_ranges_needs() {
        let now = Instant::now();
        let mut antenna = Antenna::new(AntennaKind::Halo, now);
        for (a, b, measured) in [
            ((50, 3), (1_852, 3), 47.3),
            ((50, 3), (7_408, 3), 33.0),
            ((926, 3), (3_704, 3), 39.4),
            ((3_704, 3), (926, 3), 37.3),
            ((5_556, 3), (7_408, 3), 32.7),
            ((7_408, 3), (926, 3), 33.4),
            ((3_704, 3), (1_852, 0), 34.9),
            ((3_704, 3), (1_852, 1), 35.4),
            ((5_556, 3), (29_632, 1), 23.0),
        ] {
            antenna.set(0, turning(a.0, a.1), now);
            antenna.set(1, turning(b.0, b.1), now);
            let ours = antenna.rpm();
            assert!((ours - measured).abs() < 2.0, "{a:?} and {b:?}: {ours}");
        }
        antenna.set(0, None, now);
        antenna.set(1, turning(66_672, 3), now);
        assert_eq!(antenna.rpm(), 20.9);
        antenna.set(1, None, now);
        assert_eq!(antenna.rpm(), 0.0);
    }

    /// The speeds measured on a HALO20+, and a scan speed never turns it
    /// faster than the range allows.
    #[test]
    fn a_halo_turns_as_measured() {
        let now = Instant::now();
        let rpm = |range, scan_speed| {
            let mut antenna = Antenna::new(AntennaKind::Halo, now);
            antenna.set(0, turning(range, scan_speed), now);
            antenna.rpm()
        };
        for (range, off, medium, high) in [
            (50, 22.8, 30.9, 46.9),
            (5556, 22.3, 30.2, 39.2),
            (66_672, 20.0, 21.5, 20.9),
        ] {
            assert!((rpm(range, 0) - off).abs() < 1.0);
            assert!((rpm(range, 1) - medium).abs() < 1.0);
            assert!((rpm(range, 3) - high).abs() < 1.0);
        }
        for range in [231, 7408, 14_816, 29_632, 44_448] {
            assert!([0, 1, 2, 3].map(|scan| rpm(range, scan)).is_sorted());
        }
    }

    #[test]
    fn the_way_gone_counts_at_the_speed_it_was_gone_at() {
        let start = Instant::now();
        let mut antenna = Antenna::new(AntennaKind::Generic, start);

        // 24 turns a minute is one turn in 2.5 s
        let position = antenna.position(start + Duration::from_millis(2500));

        assert!((position - EMULATOR_SPOKES as f64).abs() < 0.5);
    }

    #[test]
    fn a_range_knows_whether_the_antenna_already_turns() {
        let now = Instant::now();
        let mut antenna = Antenna::new(AntennaKind::Gen4, now);
        antenna.set(0, turning(463, 1), now);

        assert!(antenna.turns_for_another(1));
        assert!(!antenna.turns_for_another(0));
    }

    /// The cycle of a HALO20+ as recorded: 20 scans and one more in the count, standby in seconds, a pause that holds
    /// the count and a resume that starts the scans again.
    #[test]
    fn timed_transmit_goes_round_and_a_pause_starts_the_scans_again() {
        let start = Instant::now();
        let at = |seconds: f64| start + Duration::from_secs_f64(seconds);
        let standby = Duration::from_secs(180);
        let mut antenna = Antenna::new(AntennaKind::Halo, start);
        let mut run = |asked, seconds| {
            let turning = Turning {
                range: 926,
                scan_speed: 0,
            };
            antenna.set(0, Some(turning), at(seconds));
            antenna.timed_transmit(asked, 20.0, standby, at(seconds))
        };
        // 22.5 turns a minute: 30 s is 11 turns and a part
        assert_eq!(run(1, 0.0), Some((true, 21)));
        assert_eq!(run(1, 0.0), Some((true, 21)));
        assert_eq!(run(1, 30.0), Some((true, 10)));
        assert_eq!(run(2, 30.0), Some((true, 10)));
        assert_eq!(run(2, 90.0), Some((true, 10)));
        assert_eq!(run(1, 90.0), Some((true, 21)));
        assert_eq!(run(1, 90.0), Some((true, 21)));
        assert_eq!(run(1, 150.0), Some((false, 180)));
        assert_eq!(run(1, 250.0), Some((false, 80)));
        assert_eq!(run(1, 331.0), Some((true, 21)));
        assert_eq!(run(0, 332.0), None);
    }
}
