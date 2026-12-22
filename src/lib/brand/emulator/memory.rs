//! Each radar picked with `--emulator-one-model` keeps the settings it was
//! given, in mayara's settings file, and gets them again the next time it is
//! there. Kept as the requests that made them, oldest first, and replayed: a
//! HALO's mode sets other controls, so the order counts.

use crate::radar::settings::{ControlId, ControlValue};

/// What a radar does at this moment, not how it is set: a radar picked starts
/// in standby with Power Save off
const NEVER: [ControlId; 4] = [
    ControlId::Power,
    ControlId::RestoreDefaults,
    ControlId::TimedIdle,
    ControlId::TimedIdleCountdown,
];

/// How the radar is mounted: a factory reset leaves these, as measured on a
/// real HALO20+
const INSTALLATION: [ControlId; 9] = [
    ControlId::AntennaForward,
    ControlId::AntennaStarboard,
    ControlId::AntennaHeight,
    ControlId::BearingAlignment,
    ControlId::AccentLight,
    ControlId::NoTransmitSector1,
    ControlId::NoTransmitSector2,
    ControlId::NoTransmitSector3,
    ControlId::NoTransmitSector4,
];

/// What is kept of a radar after "Restore defaults": how it is mounted, and
/// the settings a real HALO20+ had afterwards (read 2026-12-15). Every Navico
/// radar resets alike; each takes of these the settings it has.
pub(crate) fn factory_settings(kept: &mut Vec<ControlValue>) {
    kept.retain(|cv| INSTALLATION.contains(&cv.id));
    let set = |id, value: i32| ControlValue::new(id, value.into());
    let automatic = |id| {
        let mut cv = ControlValue::new(id, 0.into());
        cv.value = None;
        cv.auto = Some(true);
        cv
    };
    let mut sea = automatic(ControlId::Sea);
    sea.auto_value = Some(0.);
    // the mode first: choosing one moves other controls
    kept.extend([
        set(ControlId::Mode, 0),
        set(ControlId::Range, 463),
        automatic(ControlId::Gain),
        sea,
        set(ControlId::Rain, 0),
        set(ControlId::SeaState, 1),
        set(ControlId::InterferenceRejection, 2),
        set(ControlId::NoiseRejection, 2),
        set(ControlId::TargetExpansion, 1),
        set(ControlId::TargetSeparation, 1),
        set(ControlId::ScanSpeed, 1),
        set(ControlId::Doppler, 0),
        set(ControlId::DopplerSpeedThreshold, 2),
        automatic(ControlId::SideLobeSuppression),
        set(ControlId::TimedIdleScans, 30),
        set(ControlId::TimedIdleStandby, 300),
    ]);
}

pub(super) fn is_kept(id: ControlId) -> bool {
    !NEVER.contains(&id)
}

/// Add a request to what is kept. `preset` names the controls it overrides, a
/// HALO mode's, whose earlier requests no longer count.
pub(crate) fn merge(kept: &mut Vec<ControlValue>, mut asked: ControlValue, preset: &[ControlId]) {
    kept.retain(|old| !preset.contains(&old.id));
    if let Some(at) = kept.iter().position(|old| old.id == asked.id) {
        let old = kept.remove(at);
        // a request for auto alone keeps the value set by hand, and the like
        asked.value = asked.value.or(old.value);
        asked.auto = asked.auto.or(old.auto);
        // an offset from automatic means nothing once it is set by hand
        if asked.auto != Some(false) {
            asked.auto_value = asked.auto_value.or(old.auto_value);
        }
        asked.end_value = asked.end_value.or(old.end_value);
        asked.enabled = asked.enabled.or(old.enabled);
    }
    kept.push(asked);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(kept: &[ControlValue]) -> Vec<ControlId> {
        kept.iter().map(|cv| cv.id).collect()
    }

    #[test]
    fn the_last_change_comes_last_and_keeps_what_it_did_not_say() {
        let mut kept = Vec::new();
        merge(
            &mut kept,
            ControlValue::new(ControlId::Gain, 40.into()),
            &[],
        );
        merge(
            &mut kept,
            ControlValue::new(ControlId::Range, 926.into()),
            &[],
        );
        let mut auto = ControlValue::new(ControlId::Gain, 40.into());
        auto.value = None;
        auto.auto = Some(true);
        merge(&mut kept, auto, &[]);
        assert_eq!(ids(&kept), [ControlId::Range, ControlId::Gain]);
        assert_eq!(kept[1].value, Some(40.into()));
        assert_eq!(kept[1].auto, Some(true));
    }

    #[test]
    fn a_preset_forgets_what_it_overrides() {
        let mut kept = Vec::new();
        merge(
            &mut kept,
            ControlValue::new(ControlId::NoiseRejection, 2.into()),
            &[],
        );
        merge(
            &mut kept,
            ControlValue::new(ControlId::Mode, 1.into()),
            &[ControlId::NoiseRejection],
        );
        assert_eq!(ids(&kept), [ControlId::Mode]);
    }

    #[test]
    fn a_factory_reset_keeps_how_the_radar_is_mounted() {
        let mut kept = vec![
            ControlValue::new(ControlId::Gain, 40.into()),
            ControlValue::new(ControlId::AntennaHeight, 4.into()),
        ];
        factory_settings(&mut kept);
        assert_eq!(kept[0].id, ControlId::AntennaHeight);
        assert_eq!(kept[1].id, ControlId::Mode);
        assert_eq!(kept.iter().filter(|cv| cv.id == ControlId::Gain).count(), 1);
    }

    #[test]
    fn setting_by_hand_forgets_the_offset_from_automatic() {
        let mut automatic = ControlValue::new(ControlId::Sea, 0.into());
        automatic.auto = Some(true);
        automatic.auto_value = Some(20.);
        let mut by_hand = ControlValue::new(ControlId::Sea, 30.into());
        by_hand.auto = Some(false);
        let mut kept = vec![automatic];
        merge(&mut kept, by_hand, &[]);
        assert_eq!(kept[0].auto_value, None);
        assert_eq!(kept[0].value, Some(30.into()));
    }

    #[test]
    fn power_is_not_kept() {
        assert!(!is_kept(ControlId::Power));
        assert!(!is_kept(ControlId::TimedIdle));
        assert!(is_kept(ControlId::TimedIdleStandby));
    }
}
