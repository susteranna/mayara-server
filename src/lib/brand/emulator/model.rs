//! The radar model the emulator stands in for, chosen with
//! `--emulator-model`.
//!
//! Its controls come from the brand's own settings code, so they cannot drift
//! from what a real radar of that model offers.

use super::antenna::AntennaKind;
use crate::Cli;
use crate::brand::navico::{self, Model};
use crate::radar::RadarInfo;
use crate::radar::range::Ranges;
use crate::radar::settings::{AutomaticValue, ControlId, SharedControls, new_auto, new_list};
use crate::stream::SignalKDelta;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum EmulatedModel {
    /// Navico Broadband 4G
    Gen4,
    /// Navico HALO20+
    Halo20Plus,
}

impl EmulatedModel {
    /// The models asked for, each once, in the order given
    pub(super) fn from_args(args: &Cli) -> Vec<Self> {
        let mut models = Vec::new();
        for name in &args.emulator_model {
            let model = match name.as_str() {
                "4G" => Self::Gen4,
                "HALO20+" => Self::Halo20Plus,
                _ => continue,
            };
            if !models.contains(&model) {
                models.push(model);
            }
        }
        models
    }

    /// A serial number of its own, so that settings saved for one model are
    /// not taken up by another
    pub(super) fn serial_no(self) -> &'static str {
        match self {
            Self::Gen4 => "EMU00004",
            Self::Halo20Plus => "EMU00020",
        }
    }

    /// The ranges, from the shortest and the longest a radar of this model
    /// reports
    pub(super) fn ranges(self) -> Ranges {
        match self {
            // The ranges a plotter asks a 4G for: metres up to 100 m,
            // nautical miles from 1/8
            Self::Gen4 | Self::Halo20Plus => {
                let mut ranges = Ranges::new_by_distance(&[
                    50, 75, 100, 231, 463, 926, 1389, 1852, 2778, 3704, 5556, 7408, 11_112, 14_816,
                    22_224, 29_632, 44_448, 66_672,
                ]);
                // all of them whatever the range units
                ranges.nautical = ranges.all.clone();
                ranges
            }
        }
    }

    /// The names of the ranges the radar shows as: two radars, on one antenna
    pub(super) fn dual_ranges(self) -> &'static [&'static str] {
        match self {
            Self::Gen4 | Self::Halo20Plus => &["A", "B"],
        }
    }

    pub(super) fn antenna(self) -> AntennaKind {
        match self {
            Self::Gen4 => AntennaKind::Gen4,
            Self::Halo20Plus => AntennaKind::Halo,
        }
    }

    fn navico(self) -> Model {
        match self {
            Self::Gen4 => Model::Gen4,
            Self::Halo20Plus => Model::Halo20Plus,
        }
    }

    pub(super) fn controls(
        self,
        radar_id: String,
        sk_client_tx: tokio::sync::broadcast::Sender<SignalKDelta>,
        args: &Cli,
    ) -> SharedControls {
        let name = self.navico().to_string();
        let controls = navico::new_controls(radar_id.clone(), sk_client_tx, args, Some(&name));
        // As the Navico driver does: the name is the key until the model gives
        // it a better one
        controls.set_user_name(radar_id);
        controls
    }

    /// Add the controls that depend on the model, as the Navico driver does
    /// once the radar has said what it is.
    pub(super) fn complete(self, info: &mut RadarInfo) {
        let known = info.clone();
        navico::update_when_model_known(&mut info.controls, self.navico(), &known);
        // The emulator can also be switched off: off, standby, transmit
        info.controls
            .set_requestable_values(&ControlId::Power, vec![0, 1, 2]);
        // The emulator has no wire: its range stays in metres
        info.controls
            .set_wire_range(&ControlId::Range, 0., 1.)
            .expect("Range is mandatory");
        match self {
            // The plotter has a sea state for a 4G too
            Self::Gen4 => {
                info.controls.add(new_list(
                    ControlId::SeaState,
                    &["Calm", "Moderate", "Rough"],
                ));
                // Harbour (0) or Offshore (1), while sea clutter is on auto:
                // kept as the offset of the sea control
                info.controls.add(
                    new_auto(
                        ControlId::Sea,
                        0.,
                        100.,
                        AutomaticValue {
                            has_auto: true,
                            has_auto_adjustable: true,
                            auto_adjust_min_value: Some(0.),
                            auto_adjust_max_value: Some(1.),
                        },
                    )
                    .wire_scale_factor(2.55, false),
                );
            }
            // What a plotter offers on a HALO20+, which is less than the
            // radar's protocol knows
            Self::Halo20Plus => {
                // the emulated receiver takes sea control as the 4G's, with
                // the Halo's offset on automatic sea clutter beside it
                info.controls.add(
                    new_auto(
                        ControlId::Sea,
                        0.,
                        100.,
                        AutomaticValue {
                            has_auto: true,
                            has_auto_adjustable: true,
                            auto_adjust_min_value: Some(-50.),
                            auto_adjust_max_value: Some(50.),
                        },
                    )
                    .wire_scale_factor(2.55, false),
                );
                info.controls
                    .set_requestable_values(&ControlId::Mode, vec![0, 1, 2, 4, 5]);
                info.controls
                    .set_requestable_values(&ControlId::ScanSpeed, vec![0, 1, 3]);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use clap::Parser;

    use super::*;

    fn four_g() -> RadarInfo {
        let args = Cli::parse_from(["mayara-server", "--emulator", "--emulator-model", "4G"]);
        let model = EmulatedModel::from_args(&args)[0];
        let mut info =
            crate::radar::ui_strings::radar_info(crate::Brand::Emulator, &args, |id, tx| {
                model.controls(id, tx, &args)
            });
        model.complete(&mut info);
        info
    }

    #[test]
    fn without_the_option_there_is_no_model() {
        let args = Cli::parse_from(["mayara-server", "--emulator"]);

        assert_eq!(EmulatedModel::from_args(&args), vec![]);
    }

    #[test]
    fn a_4g_offers_what_a_4g_has_and_nothing_of_a_halo() {
        let controls = four_g().controls;

        assert_eq!(controls.model_name().as_deref(), Some("4G"));
        for id in [
            ControlId::TargetSeparation,
            ControlId::LocalInterferenceRejection,
            ControlId::ScanSpeed,
            ControlId::AutoStandby,
        ] {
            assert!(controls.contains_key(&id), "{id:?} is missing");
        }
        for id in [ControlId::Doppler, ControlId::Mode, ControlId::AccentLight] {
            assert!(!controls.contains_key(&id), "{id:?} is a HALO's");
        }
    }

    #[test]
    fn a_halo20_plus_offers_what_a_plotter_shows_for_it() {
        let args = Cli::parse_from(["mayara-server", "--emulator", "--emulator-model", "HALO20+"]);
        let model = EmulatedModel::from_args(&args)[0];
        let mut info =
            crate::radar::ui_strings::radar_info(crate::Brand::Emulator, &args, |id, tx| {
                model.controls(id, tx, &args)
            });
        model.complete(&mut info);
        let controls = info.controls;

        assert_eq!(controls.model_name().as_deref(), Some("HALO20+"));
        for id in [
            ControlId::Mode,
            ControlId::SeaState,
            ControlId::AccentLight,
            ControlId::NoTransmitSector1,
            ControlId::NoTransmitSector4,
        ] {
            assert!(controls.contains_key(&id), "{id:?} is missing");
        }
        let offered = |id| {
            let control = controls.get(&id).unwrap();
            serde_json::to_value(control.item()).unwrap()["validValues"].clone()
        };
        assert_eq!(offered(ControlId::Mode), serde_json::json!([0, 1, 2, 4, 5]));
        assert_eq!(offered(ControlId::ScanSpeed), serde_json::json!([0, 1, 3]));
    }

    #[test]
    fn both_models_run_side_by_side() {
        let args = Cli::parse_from([
            "mayara-server",
            "--emulator",
            "--emulator-model",
            "4G,HALO20+",
        ]);

        assert_eq!(
            EmulatedModel::from_args(&args),
            vec![EmulatedModel::Gen4, EmulatedModel::Halo20Plus]
        );
    }

    /// Off is offered, and the radar can still report that it is starting.
    #[test]
    fn it_can_be_switched_off_and_still_report_that_it_starts() {
        let power = four_g().controls.get(&ControlId::Power).unwrap();
        let power = serde_json::to_value(power.item()).unwrap();

        assert_eq!(power["validValues"], serde_json::json!([0, 1, 2]));
        assert_eq!(power["maxValue"], serde_json::json!(4.0));
    }

    /// Registering a radar reads its name, so it has one before anything
    /// saved or learnt gives it another.
    #[test]
    fn it_has_a_name_before_it_is_added() {
        let args = Cli::parse_from(["mayara-server", "--emulator", "--emulator-model", "4G"]);
        let tx = tokio::sync::broadcast::Sender::new(1);

        let controls = EmulatedModel::Gen4.controls("emu0004".to_string(), tx, &args);

        assert_eq!(controls.user_name(), "emu0004");
    }

    #[test]
    fn its_range_is_kept_in_metres() {
        let controls = four_g().controls;

        controls.set(&ControlId::Range, 1852., None).unwrap();

        assert_eq!(
            controls.get(&ControlId::Range).and_then(|c| c.value),
            Some(1852.)
        );
    }
}
