//! The antenna, which the two ranges of a dual-range radar share: it turns at
//! one speed, and both pictures are drawn where it points.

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

// Turns a minute seen on a HALO20+, roughly
/// By scan speed: Off, Medium, Medium Plus (not offered), High
const HALO_RPM: [f64; 4] = [22.0, 33.0, 33.0, 46.0];
/// Meters: from 24 nm up it turns slowly whatever the scan speed
const HALO_SLOW_RANGE: u32 = 44_448;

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
}

impl Antenna {
    pub(super) fn new(kind: AntennaKind, now: Instant) -> Self {
        Antenna {
            kind,
            ranges: [None; 2],
            position: 0.0,
            at: now,
        }
    }

    pub(super) fn rpm(&self) -> f64 {
        if self.kind == AntennaKind::Generic {
            return GENERIC_RPM;
        }
        if self.kind == AntennaKind::Halo {
            // Two ranges at two speeds turned at about the faster one
            return self
                .ranges
                .iter()
                .flatten()
                .map(|t| match t.range {
                    r if r >= HALO_SLOW_RANGE => HALO_RPM[0],
                    _ => HALO_RPM[t.scan_speed.min(HALO_RPM.len() - 1)],
                })
                .fold(0.0, f64::max);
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

    #[test]
    fn a_halo_turns_at_the_faster_of_its_ranges() {
        let now = Instant::now();
        let mut antenna = Antenna::new(AntennaKind::Halo, now);
        antenna.set(0, turning(926, 3), now);
        antenna.set(1, turning(926, 0), now);
        assert_eq!(antenna.rpm(), 46.0);

        antenna.set(0, turning(66_672, 3), now);
        assert_eq!(antenna.rpm(), 22.0);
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
}
