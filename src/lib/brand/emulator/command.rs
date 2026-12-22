use async_trait::async_trait;

use crate::brand::CommandSender;
use crate::radar::settings::{ControlDestination, ControlId, ControlValue, SharedControls};
use crate::radar::{RadarError, RadarInfo};

/// Command sender for the emulator radar.
///
/// The report loop handles what changes the picture or the power state; every
/// other setting ends up here and is only kept.
pub(crate) struct Command {
    key: String,
    /// The other range's controls, on a dual-range radar
    twin: Option<SharedControls>,
}

impl Command {
    pub(crate) fn new(info: RadarInfo, twin: Option<SharedControls>) -> Self {
        Command {
            key: info.key(),
            twin,
        }
    }
}

/// Settings of the antenna itself, which both ranges of a radar share
const OF_THE_ANTENNA: [ControlId; 12] = [
    ControlId::TimedIdle,
    ControlId::TimedIdleScans,
    ControlId::TimedIdleStandby,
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

/// Whether both ranges share this setting. A HALO keeps a scan speed for each
/// range; a 4G has one.
pub(super) fn shared_by_both(id: ControlId, controls: &SharedControls) -> bool {
    OF_THE_ANTENNA.contains(&id)
        || (id == ControlId::ScanSpeed && !controls.contains_key(&ControlId::Mode))
}

#[async_trait]
impl CommandSender for Command {
    async fn set_control(
        &mut self,
        cv: &ControlValue,
        controls: &SharedControls,
    ) -> Result<(), RadarError> {
        log::debug!(
            "{}: Emulator set_control {:?} = {:?}",
            self.key,
            cv.id,
            cv.value
        );
        // Guard zones also come by here, for a radar that keeps a copy of
        // them. They are stored already and hold more than one number.
        if cv.id.get_destination() != ControlDestination::Command {
            return Ok(());
        }
        // Keep the setting, as a radar that reports it back does
        let value = match cv.value {
            Some(_) => Some(cv.as_f64()?),
            None => None,
        };
        // A sector has two angles
        let sector_end = cv.end_value;
        let shared = shared_by_both(cv.id, controls);
        let twin = self.twin.iter().filter(|_| shared);
        for controls in std::iter::once(controls).chain(twin) {
            match (value, sector_end) {
                (Some(start), Some(end)) => {
                    // The angles come in degrees; the control is kept as the
                    // radar's wire has it
                    let scale = controls
                        .get(&cv.id)
                        .and_then(|c| c.item().wire_scale_factor)
                        .unwrap_or(1.);
                    controls
                        .set_sector(&cv.id, start * scale, end * scale, cv.enabled)
                        .map(|_| ())
                }
                _ => controls.set_requested(
                    &cv.id,
                    value,
                    cv.auto_as_f64().ok(),
                    cv.auto,
                    cv.enabled,
                ),
            }
            .map_err(RadarError::ControlError)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use clap::Parser;

    use super::*;
    use crate::Cli;

    /// Scan speed belongs to the antenna, so both ranges report it; gain and
    /// the like stay with their own range.
    #[tokio::test]
    async fn an_antenna_setting_shows_on_both_ranges() {
        let args = Cli::parse_from(["mayara-server", "--emulator"]);
        let own = super::super::settings::controls_for_every_model(&args).remove(0);
        let twin = super::super::settings::controls_for_every_model(&args).remove(0);
        let mut command = Command {
            key: "emu1234".to_string(),
            twin: Some(twin.clone()),
        };

        for id in [ControlId::ScanSpeed, ControlId::NoiseRejection] {
            command
                .set_control(&ControlValue::new(id, 2.into()), &own)
                .await
                .unwrap();
        }

        let value = |id| twin.get(&id).and_then(|c| c.value);
        assert_eq!(value(ControlId::ScanSpeed), Some(2.));
        assert_ne!(value(ControlId::NoiseRejection), Some(2.));
    }

    /// A sector a client sets reads back as asked.
    #[tokio::test]
    async fn a_sector_reads_back_as_asked() {
        let args = Cli::parse_from(["mayara-server", "--emulator"]);
        let mut controls = crate::brand::navico::new_controls(
            "emu1234".to_string(),
            tokio::sync::broadcast::Sender::new(1),
            &args,
            Some("HALO20+"),
        );
        let id = ControlId::NoTransmitSector1;
        controls.add(
            crate::radar::settings::new_sector(id, -180., 180.)
                .wire_scale_factor(10., true)
                .wire_offset(-1.)
                .wire_units(crate::radar::units::Units::Degrees)
                .has_enabled(),
        );
        let mut updates = controls.control_update_subscribe();
        let mut command = Command {
            key: "emu1234".to_string(),
            twin: None,
        };
        let mut asked = ControlValue::new(id, (-2.0).into());
        asked.end_value = Some(-0.8);
        asked.enabled = Some(true);

        let (reply_tx, _reply_rx) = tokio::sync::mpsc::channel(1);
        controls.process_client_request(asked, reply_tx).unwrap();
        let update = updates.try_recv().unwrap();
        command
            .set_control(&update.control_value, &controls)
            .await
            .unwrap();

        let kept = controls.get(&id).unwrap();
        assert!((kept.value.unwrap() + 2.0).abs() < 0.01, "{kept:?}");
        assert!((kept.end_value.unwrap() + 0.8).abs() < 0.01, "{kept:?}");
        assert_eq!(kept.enabled, Some(true));
    }

    /// A HALO's sectors belong to the antenna, its scan speed to a range.
    #[tokio::test]
    async fn a_halo_shares_sectors_and_not_the_scan_speed() {
        let args = Cli::parse_from(["mayara-server", "--emulator"]);
        let tx = tokio::sync::broadcast::Sender::new(1);
        let halo = || {
            let mut controls = crate::brand::navico::new_controls(
                "emu1234".to_string(),
                tx.clone(),
                &args,
                Some("HALO20+"),
            );
            controls.add(crate::radar::settings::new_list(
                ControlId::Mode,
                &["Custom"],
            ));
            controls.add(crate::radar::settings::new_list(
                ControlId::ScanSpeed,
                &["Normal", "Medium", "Medium Plus", "Fast"],
            ));
            controls
        };
        let (own, twin) = (halo(), halo());

        assert!(shared_by_both(ControlId::NoTransmitSector1, &own));
        assert!(!shared_by_both(ControlId::ScanSpeed, &own));
        let mut command = Command {
            key: "emu1234".to_string(),
            twin: Some(twin.clone()),
        };
        command
            .set_control(&ControlValue::new(ControlId::ScanSpeed, 3.into()), &own)
            .await
            .unwrap();
        assert_ne!(
            twin.get(&ControlId::ScanSpeed).and_then(|c| c.value),
            Some(3.)
        );
    }

    /// A guard zone that comes by keeps its angles and distances.
    #[tokio::test]
    async fn a_guard_zone_is_left_as_stored() {
        let args = Cli::parse_from(["mayara-server", "--emulator"]);
        let controls = super::super::settings::controls_for_every_model(&args).remove(0);
        let id = ControlId::GuardZone1;
        controls
            .set_zone(
                &id,
                Some(0.5),
                Some(2.5),
                Some(100.),
                Some(400.),
                Some(true),
            )
            .unwrap();
        let before = controls.guard_zone(&id).unwrap();
        let mut command = Command {
            key: "emu1234".to_string(),
            twin: None,
        };

        command
            .set_control(&ControlValue::new(id, 0.5.into()), &controls)
            .await
            .unwrap();

        let after = controls.guard_zone(&id).unwrap();
        assert_eq!(after.start_angle, before.start_angle);
        assert_eq!(after.end_angle, before.end_angle);
        assert_eq!(after.end_distance, before.end_distance);
    }

    /// Auto switched on before there is a number does not make one up.
    #[tokio::test]
    async fn auto_alone_leaves_an_unset_value_unset() {
        let args = Cli::parse_from(["mayara-server", "--emulator"]);
        let controls = super::super::settings::controls_for_every_model(&args).remove(0);
        let id = ControlId::SideLobeSuppression;
        assert_eq!(controls.get(&id).unwrap().value, None);
        let mut request = ControlValue::new(id, 0.into());
        request.value = None;
        request.auto = Some(true);
        let mut command = Command {
            key: "emu1234".to_string(),
            twin: None,
        };

        command.set_control(&request, &controls).await.unwrap();

        let control = controls.get(&id).unwrap();
        assert_eq!(control.auto, Some(true));
        assert_eq!(control.value, None);
    }

    /// What a client sets comes back when it reads the control, across the
    /// conversion to the radar's own units and back.
    #[tokio::test]
    async fn a_setting_reads_back_as_asked() {
        let args = Cli::parse_from(["mayara-server", "--emulator"]);
        let controls = super::super::settings::controls_for_every_model(&args).remove(0);
        let mut updates = controls.control_update_subscribe();
        let mut command = Command {
            key: "emu1234".to_string(),
            twin: None,
        };

        // In the units a client uses: angles in radians, lengths in metres
        for (id, asked) in [
            (ControlId::InterferenceRejection, 2.),
            (ControlId::NoiseRejection, 1.),
            (ControlId::TargetBoost, 2.),
            (ControlId::TargetExpansion, 1.),
            (ControlId::TargetSeparation, 3.),
            (ControlId::ScanSpeed, 1.),
            (ControlId::SideLobeSuppression, 40.),
            (ControlId::AntennaHeight, 4.),
            (ControlId::BearingAlignment, -0.1745),
            (ControlId::RangeUnits, 1.),
        ] {
            let (reply_tx, _reply_rx) = tokio::sync::mpsc::channel(1);
            controls
                .process_client_request(ControlValue::new(id, asked.into()), reply_tx)
                .unwrap();
            let update = updates.try_recv().unwrap();

            command
                .set_control(&update.control_value, &controls)
                .await
                .unwrap();

            let kept = controls.get(&id).and_then(|c| c.value).unwrap();
            assert!(
                (kept - asked).abs() < 0.01,
                "{id:?}: asked {asked}, kept {kept}"
            );
        }

        // Auto alone carries no number: the one there stays
        let id = ControlId::SideLobeSuppression;
        let mut request = ControlValue::new(id, 0.into());
        request.value = None;
        request.auto = Some(true);

        command.set_control(&request, &controls).await.unwrap();

        let control = controls.get(&id).unwrap();
        assert_eq!(control.auto, Some(true));
        assert!((control.value.unwrap() - 40.).abs() < 0.01);
    }
}
