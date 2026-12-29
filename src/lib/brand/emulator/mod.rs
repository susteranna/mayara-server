use std::f64::consts::PI;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::{Arc, Mutex};

use std::sync::atomic::{AtomicBool, Ordering};
use tokio_graceful_shutdown::{SubsystemBuilder, SubsystemHandle};

use antenna::AntennaKind;
use channel::{Channel, OwnShip};

use crate::config::GuardZone;
use crate::locator::LocatorAddress;
use crate::radar::settings::ControlId;
use crate::radar::{
    FRAC_NM_2, FRAC_NM_4, FRAC_NM_8, FRAC_NM_16, FRAC_NM_32, GeoPosition, NM, RadarInfo,
    SharedRadars,
};
use crate::{Brand, Cli};

mod antenna;
mod channel;
mod coast_echo;
mod command;
mod land;
mod marks;
#[cfg(feature = "navico")]
#[cfg(feature = "navico")]
mod memory;
#[cfg(feature = "navico")]
pub(crate) use memory::{factory_settings, merge};
mod model;
#[cfg(feature = "navico")]
pub mod pick;
#[cfg(feature = "navico")]
pub(crate) use model::MODEL_NAMES;
mod processing;
mod receiver;
mod report;
pub(crate) mod scene;
mod settings;
mod spin_up;
mod spoke_source;
mod stay_on;
pub mod tracked;
pub mod truth;

#[cfg(test)]
pub(crate) use settings::controls_for_every_model;
mod world;

// The generic radar's serial number
const EMULATOR_SERIAL_NO: &str = "EMU00001";

// Like HALO radar; a 4G sends spokes of the same number and length
const EMULATOR_SPOKES: usize = 2048;
const EMULATOR_SPOKE_LEN: usize = 1024;

/// The grid the emulator's picture is on, from `--emulator-spokes` and
/// `--emulator-spoke-len`.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Geometry {
    spokes: usize,
    spoke_len: usize,
}

impl Geometry {
    fn new(args: &Cli) -> Self {
        Geometry {
            spokes: args.emulator_spokes as usize,
            spoke_len: args.emulator_spoke_len as usize,
        }
    }
}
/// With `--emulator-sparse-spokes`, only every this many spokes is sent.
const EMULATOR_SPARSE_STEP: u16 = 4;

/// How far apart, in spokes, the emulator sends its spokes.
fn spoke_step(args: &Cli) -> u16 {
    if args.emulator_sparse_spokes {
        EMULATOR_SPARSE_STEP
    } else {
        1
    }
}

// Initial position: Sneek, Netherlands
const EMULATOR_INITIAL_LAT: f64 = 53.18433606795611;
const EMULATOR_INITIAL_LON: f64 = 5.273436414539474;
const EMULATOR_HEADING: f64 = 270.0; // West

// Speed in knots (nautical miles per hour)
const EMULATOR_SPEED_KNOTS: f64 = 2.0;

// Supported ranges in meters. The list interleaves metric (50, 75, 100, …)
// and NM-derived (FRAC_NM_8, FRAC_NM_4, …) values so the emulator covers
// both range modes.
pub(crate) const EMULATOR_RANGES: &[i32] = &[
    50,
    FRAC_NM_32,
    75,
    100,
    FRAC_NM_16,
    FRAC_NM_8,
    250,
    FRAC_NM_4,
    500,
    750,
    FRAC_NM_2,
    1000,
    NM * 3 / 4,
    1500,
    NM,
    2000,
    NM * 3 / 2,
    3000,
    NM * 2,
    4000,
    NM * 3,
    6000,
    NM * 4,
    8000,
    NM * 6,
    12000,
    NM * 8,
    16000,
    NM * 12,
    24000,
    NM * 16,
    36000,
    NM * 24,
    48000,
    NM * 32,
    64000,
    NM * 36,
    72000,
    NM * 40,
    NM * 48,
];

/// Get the initial position for the emulator, considering static-position/stationary override
pub(crate) fn get_initial_position(args: &Cli) -> (GeoPosition, f64, f64) {
    if let Some(static_pos) = args.get_static_position() {
        // Use static position with speed = 0
        (
            GeoPosition::new(static_pos.lat, static_pos.lon),
            static_pos.heading,
            0.0, // Speed is 0 when using static position
        )
    } else if args.stationary {
        // Stationary mode: use default position but speed = 0
        (
            GeoPosition::new(EMULATOR_INITIAL_LAT, EMULATOR_INITIAL_LON),
            EMULATOR_HEADING,
            0.0, // Speed is 0 in stationary mode
        )
    } else {
        (
            GeoPosition::new(EMULATOR_INITIAL_LAT, EMULATOR_INITIAL_LON),
            EMULATOR_HEADING,
            EMULATOR_SPEED_KNOTS,
        )
    }
}

/// Register emulator brand listener (not used for actual discovery)
pub(super) fn new(_args: &Cli, _addresses: &mut Vec<LocatorAddress>) {
    // The emulator doesn't use the normal locator discovery mechanism.
    // Instead, create_emulator_radar() is called directly from the locator.
    log::info!("Emulator mode enabled");
}

/// Create the emulator radar directly (called from locator when --emulator is set)
pub(crate) fn create_emulator_radar(args: &Cli, radars: &SharedRadars, subsys: &SubsystemHandle) {
    log::info!("create_emulator_radar called");

    // Check if we already have an emulator radar
    if radars.is_radar_active_on_nic(&Brand::Emulator, &Ipv4Addr::LOCALHOST) {
        log::debug!("Emulator radar already exists");
        return;
    }

    #[cfg(feature = "navico")]
    let models: Vec<Option<model::EmulatedModel>> = match model::EmulatedModel::from_args(args) {
        asked if asked.is_empty() => vec![None],
        asked => asked.into_iter().map(Some).collect(),
    };
    #[cfg(not(feature = "navico"))]
    if !args.emulator_model.is_empty() {
        log::error!("Emulator: no models in a build without Navico support");
    }
    // One boat carries every emulated radar: the first range of all moves it
    let own_ship = Arc::new(Mutex::new(None));

    #[cfg(feature = "navico")]
    for (index, model) in models.into_iter().enumerate() {
        let first = Arc::new(AtomicBool::new(index == 0));
        create_one(args, radars, subsys, model, &own_ship, &first);
    }
    #[cfg(not(feature = "navico"))]
    create_one(
        args,
        radars,
        subsys,
        None,
        &own_ship,
        &Arc::new(AtomicBool::new(true)),
    );
}

/// `--emulator-one-model`: only the radar picked exists, and the one held for a
/// program that needs it. Runs until shutdown.
#[cfg(feature = "navico")]
pub(crate) async fn run_one_model(args: &Cli, radars: &SharedRadars, subsys: &SubsystemHandle) {
    let Some(mut choice) = pick::start(model::EmulatedModel::from_args(args)) else {
        log::error!("Emulator: --emulator-one-model needs --emulator-model");
        return;
    };
    let own_ship = Arc::new(Mutex::new(None));
    let mut there: Vec<(Model, Vec<String>, Arc<AtomicBool>)> = Vec::new();
    let (mut resets, mut renewals) = (0, 0);
    loop {
        let (wanted, reset, renewed) = {
            let choice = choice.borrow_and_update();
            let reset = choice.reset.filter(|_| choice.resets != resets);
            resets = choice.resets;
            let renewed = if choice.renewals == renewals {
                Vec::new()
            } else {
                choice.renewed.clone()
            };
            renewals = choice.renewals;
            (choice.active(), reset, renewed)
        };
        // back to factory settings: taken away, forgotten, and made anew below
        if let Some(model) = reset
            && let Some(at) = there.iter().position(|(m, ..)| *m == model)
        {
            let (_, keys, first) = there.remove(at);
            first.store(false, Ordering::Relaxed);
            for key in &keys {
                radars.remove(key);
            }
            // its tasks end before what they may still store is thrown away
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            for key in &keys {
                radars.restore_emulated_defaults(key);
            }
            log::info!("Emulator: {} reset to factory settings", model.name());
        }
        // as new: also what is kept of a radar that is not there now
        if !renewed.is_empty() {
            there.retain(|(model, keys, first)| {
                let stays = !renewed.contains(model);
                if !stays {
                    first.store(false, Ordering::Relaxed);
                    for key in keys {
                        radars.remove(key);
                    }
                }
                stays
            });
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            for model in &renewed {
                radars.forget_emulated(&format!("emu{}", pick::serial_end(*model)));
                log::info!("Emulator: {} made new", model.name());
            }
        }
        there.retain(|(model, keys, first)| {
            let stays = wanted.contains(model);
            if !stays {
                first.store(false, Ordering::Relaxed);
                for key in keys {
                    radars.remove(key);
                }
                log::info!("Emulator: {} taken away", model.name());
            }
            stays
        });
        for &model in &wanted {
            if !there.iter().any(|(m, ..)| *m == model) {
                let first = Arc::new(AtomicBool::new(false));
                let keys = create_one(args, radars, subsys, Some(model), &own_ship, &first);
                there.push((model, keys, first));
            }
        }
        for (model, _, first) in &there {
            first.store(wanted.first() == Some(model), Ordering::Relaxed);
        }
        if choice.changed().await.is_err() {
            return;
        }
    }
}

#[cfg(feature = "navico")]
type Model = model::EmulatedModel;
/// Without Navico support there is no model to stand in for
#[cfg(not(feature = "navico"))]
#[derive(Clone, Copy)]
enum Model {}

/// One emulated radar, with every range it has.
fn create_one(
    args: &Cli,
    radars: &SharedRadars,
    subsys: &SubsystemHandle,
    model: Option<Model>,
    own_ship: &Arc<Mutex<Option<OwnShip>>>,
    first: &Arc<AtomicBool>,
) -> Vec<String> {
    let fake_addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0);

    #[cfg(feature = "navico")]
    let serial_no = model.map_or(EMULATOR_SERIAL_NO, Model::serial_no);
    #[cfg(not(feature = "navico"))]
    let serial_no = EMULATOR_SERIAL_NO;
    // The generic radar is like a HALO, which sees Doppler; a 4G does not
    #[cfg(feature = "navico")]
    let doppler = model.is_none_or(Model::has_doppler);
    #[cfg(not(feature = "navico"))]
    let doppler = true;
    #[cfg(feature = "navico")]
    let (names, kind) = match model {
        Some(model) => {
            let mut names: Vec<_> = model.dual_ranges().iter().map(|n| Some(*n)).collect();
            if names.is_empty() {
                names.push(None);
            }
            (names, model.antenna())
        }
        None => (vec![None], AntennaKind::Generic),
    };
    #[cfg(not(feature = "navico"))]
    let (names, kind) = (vec![None::<&str>], AntennaKind::Generic);

    let geometry = Geometry::new(args);
    let mut infos = Vec::with_capacity(names.len());
    for name in &names {
        let mut info = RadarInfo::new(
            radars,
            args,
            Brand::Emulator,
            Some(serial_no),
            None,
            *name,
            16, // 16 pixel values (4 bits like HALO)
            geometry.spokes,
            geometry.spoke_len,
            fake_addr,
            Ipv4Addr::LOCALHOST,
            fake_addr, // spoke_data_addr (unused)
            fake_addr, // report_addr (unused)
            fake_addr, // send_command_addr (unused)
            |id, tx| {
                #[cfg(feature = "navico")]
                if let Some(model) = model {
                    return model.controls(id, tx, args);
                }
                settings::new(id, tx, args)
            },
            doppler,
            args.emulator_sparse_spokes,
        );
        info.dual_range = names.len() > 1;

        let Some(mut info) = radars.add(info) else {
            continue;
        };
        log::info!("Emulator radar '{}' created", info.key());

        // Set the ranges
        let generic = || crate::radar::range::Ranges::new_by_distance(EMULATOR_RANGES);
        #[cfg(feature = "navico")]
        let ranges = match model {
            Some(model) => {
                model.complete(&mut info);
                model.ranges()
            }
            None => generic(),
        };
        #[cfg(not(feature = "navico"))]
        let ranges = generic();
        info.set_ranges(ranges);
        set_default_guard_zones(&mut info);
        radars.update(&mut info);
        infos.push(info);
    }

    let keys: Vec<String> = infos.iter().map(|info| info.key()).collect();
    // Start the report receivers (spoke generators), which share an antenna
    let controls: Vec<_> = infos.iter().map(|info| info.controls.clone()).collect();
    for (info, channel) in infos
        .into_iter()
        .zip(Channel::all(kind, &controls, own_ship, first))
    {
        info.start_outputs(radars, subsys);

        let key = info.key();
        let report_name = info.key() + " reports";
        let report_receiver =
            report::EmulatorReportReceiver::new(args, info, radars.clone(), channel);

        // tied to the radar, so that taking the radar away stops it
        radars.track_task(
            &key,
            subsys.start(SubsystemBuilder::new(
                report_name,
                async move |s: &mut SubsystemHandle| report_receiver.run(s).await,
            )),
        );
    }
    keys
}

/// Set default guard zones for testing where none were loaded from persistence
fn set_default_guard_zones(info: &mut RadarInfo) {
    // Set a default guard zone for testing if none was loaded from persistence
    // Covers the rear starboard quadrant: -135° to -45° relative to heading (225° to 315°)
    if info.controls.guard_zone(&ControlId::GuardZone1).is_none() {
        let guard_zone = GuardZone {
            start_angle: 225.0 * PI / 180.0,
            end_angle: 315.0 * PI / 180.0,
            start_distance: 300.0,
            end_distance: 700.0,
            enabled: true,
        };
        info.controls
            .set_guard_zone(&ControlId::GuardZone1, &guard_zone);
        log::info!("Emulator: Set default guard zone 1 for ARPA testing");
    }

    // Set guard zone 2 to catch fast eastbound targets (40 knots, 300m north)
    // Covers northwest quadrant: 270° to 360° (west to north) to catch them as they appear
    if info.controls.guard_zone(&ControlId::GuardZone2).is_none() {
        let guard_zone = GuardZone {
            start_angle: 270.0 * PI / 180.0,
            end_angle: 360.0 * PI / 180.0,
            start_distance: 200.0,
            end_distance: 500.0,
            enabled: true,
        };
        info.controls
            .set_guard_zone(&ControlId::GuardZone2, &guard_zone);
        log::info!("Emulator: Set default guard zone 2 for fast target testing");
    }
}

#[cfg(test)]
mod geometry_tests {
    use super::*;
    use clap::Parser as _;

    /// Without the flags the emulator's picture is a HALO's.
    #[test]
    fn the_picture_is_a_halos_unless_asked_otherwise() {
        let args = Cli::parse_from(["mayara", "--emulator"]);
        assert_eq!(
            Geometry::new(&args),
            Geometry {
                spokes: 2048,
                spoke_len: 1024
            }
        );
    }

    #[test]
    fn the_flags_set_the_spokes_a_turn_and_the_samples_a_spoke() {
        let args = Cli::parse_from([
            "mayara",
            "--emulator",
            "--emulator-spokes",
            "250",
            "--emulator-spoke-len",
            "252",
        ]);
        assert_eq!(
            Geometry::new(&args),
            Geometry {
                spokes: 250,
                spoke_len: 252
            }
        );
    }

    /// A picture with no spokes, or more than an angle can count, is refused,
    /// and so are the flags without `--emulator`.
    #[test]
    fn an_impossible_picture_is_refused() {
        for flags in [
            ["--emulator", "--emulator-spokes", "0"],
            ["--emulator", "--emulator-spokes", "9000"],
            ["--emulator", "--emulator-spoke-len", "0"],
            ["--brand", "navico", "--emulator-spokes"],
        ] {
            let flags = ["mayara"].into_iter().chain(flags);
            assert!(Cli::try_parse_from(flags).is_err());
        }
    }
}
