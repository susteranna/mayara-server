use std::f64::consts::{PI, TAU};
use std::time::Duration;

use num_traits::FromPrimitive;
use tokio::time::{Instant, interval};
use tokio_graceful_shutdown::SubsystemHandle;

use super::antenna::Turning;
use super::channel::{Channel, OwnShip};
use super::coast_echo::{COAST_FRAY, CoastEcho, widen_by_beam};
use super::command::{Command, shared_by_both};
use super::land::{Coast, LAND_DEPTH};
use super::marks;
use super::memory;
use super::pick;
use super::processing::{CustomSettings, Processing, SIDE_LOBE_BEAMS, expansion_beams};
use super::receiver::{PERCENT_TO_WIRE, RangeTable, Receiver};
use super::scene;
use super::spin_up::SpinUp;
use super::spoke_source::{Batch, Drawn, SpokeSource};
use super::stay_on::StayOn;
use super::tracked;
use super::world::{Echo, EmulatorWorld, TURN_RADIUS, TurnProgress};
use super::{EMULATOR_RANGES, EMULATOR_SPOKES, Geometry, get_initial_position, spoke_step};
use crate::Cli;
use crate::radar::settings::{ControlDestination, ControlId, ControlUpdate, ControlValue};
use crate::radar::spoke::GenericSpoke;
use crate::radar::{
    CommonRadar, DopplerMode, FRAC_NM_2, GeoPosition, KN_TO_MS, Power, RadarError, RadarInfo,
    SharedRadars,
};

// Rotation speed: ~24 RPM = 2.5 seconds per rotation
/// How often the spokes the antenna has passed are drawn
const SPOKE_TICK: Duration = Duration::from_millis(20);
const SPOKES_PER_BATCH: usize = 32; // Like Navico

/// Doppler speed threshold until a client sets one, in m/s (about 2 kn).
const DEFAULT_DOPPLER_THRESHOLD: f64 = 1.0;
/// Echo strength occupies the low nibble of a pixel; the legend's
/// Doppler colours sit above it.
const INTENSITY_MASK: u8 = 0x0f;
/// The speed threshold control's wire unit is cm/s.
const CM_PER_M: f64 = 100.0;

// Conversion constants
const DEG_TO_RAD: f64 = PI / 180.0;

/// The mode that leaves every setting to the user
const HALO_CUSTOM: i32 = 0;
/// The mode a HALO20+ starts in
const HALO_HARBOR: i32 = 1;

/// Half the antenna's horizontal beam width, in radians. An echo spreads
/// over that much of the picture to either side, as on a real radar, so a
/// small boat far out shows as an arc rather than a speck or not at all.
const HALF_BEAM_WIDTH: f64 = 1.0 * DEG_TO_RAD;
/// Land's strongest patches return strongly, but less than a ship's steel
const LAND_INTENSITY: u8 = 14;
/// An echo is never shorter than this many pixels along a spoke, as a
/// radar pulse has a length of its own.
const MIN_ECHO_PIXELS: f64 = 2.0;

pub(crate) struct EmulatorReportReceiver {
    common: CommonRadar,
    command_sender: Option<Command>,

    // Emulator state
    world: EmulatorWorld,
    /// Where the test scenario in `world` was built around
    world_origin: GeoPosition,
    coast: CoastView,
    boat_position: GeoPosition,
    boat_heading: f64,  // degrees
    boat_speed: f64,    // knots
    current_range: u32, // meters
    spin_up: SpinUp,
    stay_on: StayOn,
    /// `--transmit`: do not wait for a client to ask
    transmit_at_start: bool,

    /// Another navigation source places the boat, so the emulator does not
    /// move it or publish its navigation.
    following: bool,

    // Turn state for course reversal loop
    boat_turn: Option<TurnProgress>,
    initial_lon: f64,

    // Spoke generation state
    geometry: Geometry,
    current_spoke: u16,
    channel: Channel,
    /// How far the picture is drawn, in the antenna's spokes; `None` while
    /// there is no picture
    drawn_to: Option<f64>,
    /// How often the boat has turned round
    turns: u32,
    spoke_step: u16,
    doppler_mode: DopplerMode,
    doppler_threshold: f64, // m/s
    receiver: Receiver,
    /// What the receiver's pixels need of their range, kept from batch to
    /// batch for as long as the settings and the range scale stay.
    range_table: Option<RangeTable>,
    /// The no-transmit sector as it was before a scene brought its own:
    /// start, end (radians) and whether it was on
    sector_before: Option<(f64, f64, bool)>,
    rain_has_auto: bool,
    /// Whether the picture settings beyond gain, sea and rain act
    processes: bool,
    /// A HALO, with its modes and no-transmit sectors
    halo: bool,
    custom: CustomSettings,
    last_update: Instant,
    rotation_count: u32,
    /// Timed transmit runs or is paused
    saving: bool,
    /// Whether settings are kept for the next time, see `memory`
    remembers: bool,
    radars: SharedRadars,
    /// Another program that draws the spokes
    spoke_source: Option<SpokeSource>,
}

impl EmulatorReportReceiver {
    pub(super) fn new(args: &Cli, info: RadarInfo, radars: SharedRadars, channel: Channel) -> Self {
        let key = info.key();

        log::debug!("{}: Creating EmulatorReportReceiver", key);

        let (initial_pos, heading, speed) = get_initial_position(args);

        // A model without an automatic rain control starts with none
        let rain_has_auto = info
            .controls
            .get(&ControlId::Rain)
            .is_some_and(|c| c.has_auto());
        let mut receiver = Receiver::default();
        if !rain_has_auto {
            receiver.set_rain(Some(0.), Some(false));
        }

        let name = info.controls.model_name().unwrap_or_default();
        let halo = name.starts_with("HALO");
        let model = halo || ["4G", "3G", "BR24"].contains(&name.as_str());
        // A 4G and a HALO show no speckle with their sea control on auto
        if model {
            receiver.set_clean_auto();
        }
        // And they act on the other picture settings too
        let processes = model;

        // Create command sender
        let command_sender = Some(Command::new(info.clone(), channel.twin.clone()));

        // Guard zone is set in create_emulator_radar() before this point,
        // either from persistence or as a default for ARPA testing

        let control_update_rx = info.control_update_subscribe();
        let arpa_tx = radars.get_arpa_tx();
        let kept_in = radars.clone();
        let spoke_source = args
            .emulator_spoke_source
            .map(|addr| SpokeSource::new(addr, key.clone(), name.clone()));
        let common = CommonRadar::new(args, key, info, radars, control_update_rx, false, arpa_tx);

        // Create the world simulation
        let mut world = EmulatorWorld::new(initial_pos);
        if let Some(path) = args.emulator_marks.as_deref() {
            match marks::load(path) {
                Ok(found) => {
                    if let Some(left_out) = found.left_out() {
                        log::warn!("Emulator: {} left out {left_out}", path.display());
                    }
                    world.set_marks(found.marks);
                }
                Err(e) => log::error!("Emulator: no marks: {e}"),
            }
        }
        let coast = args
            .emulator_land
            .as_deref()
            .and_then(|path| match Coast::load(path) {
                Ok(coast) => Some(coast),
                Err(e) => {
                    log::error!("Emulator: no land: {e}");
                    None
                }
            });

        EmulatorReportReceiver {
            common,
            command_sender,
            world,
            world_origin: initial_pos,
            coast: CoastView::new(coast),
            boat_position: initial_pos,
            boat_heading: heading,
            boat_speed: speed,
            current_range: FRAC_NM_2 as u32, // Default 1/2 nm
            spin_up: SpinUp::default(),
            stay_on: StayOn::default(),
            transmit_at_start: args.transmit,
            following: false,
            boat_turn: None,
            initial_lon: initial_pos.lon(),
            geometry: Geometry::new(args),
            current_spoke: 0,
            channel,
            drawn_to: None,
            turns: 0,
            spoke_step: spoke_step(args),
            doppler_mode: DopplerMode::None,
            doppler_threshold: DEFAULT_DOPPLER_THRESHOLD,
            receiver,
            range_table: None,
            sector_before: None,
            rain_has_auto,
            processes,
            halo,
            custom: CustomSettings::default(),
            last_update: Instant::now(),
            rotation_count: 0,
            saving: false,
            remembers: args.emulator_one_model,
            radars: kept_in,
            spoke_source,
        }
    }

    pub(super) async fn run(mut self, subsys: &mut SubsystemHandle) -> Result<(), RadarError> {
        // A radar is found in Standby; `--transmit` asks for more
        self.common
            .set_value(&ControlId::Power, Power::Standby as i32 as f64);
        if self.transmit_at_start {
            self.start_transmission();
        }

        tracked::clear(&self.common.key);
        if self
            .common
            .info
            .controls
            .contains_key(&ControlId::AutoTrack)
        {
            self.common.set_value(&ControlId::AutoTrack, 0.);
        }

        // Set initial range value in controls
        self.common
            .set_value(&ControlId::Range, self.current_range as f64);
        if self.common.info.controls.contains_key(&ControlId::Doppler) {
            self.common
                .set_value(&ControlId::Doppler, self.doppler_mode as i32 as f64);
            self.common.set_value(
                &ControlId::DopplerSpeedThreshold,
                self.doppler_threshold * CM_PER_M,
            );
        }
        if self
            .common
            .info
            .controls
            .contains_key(&ControlId::TimedIdle)
        {
            self.common.set_value(&ControlId::TimedIdle, 0.);
            self.common.set_value(&ControlId::TimedIdleScans, 20.);
            self.common.set_value(&ControlId::TimedIdleStandby, 180.);
            self.common.set_value(&ControlId::TimedIdleCountdown, 0.);
        }
        self.report_receiver();
        // The antenna is mounted straight ahead until a client says otherwise
        if self
            .common
            .info
            .controls
            .contains_key(&ControlId::BearingAlignment)
        {
            self.common.set_value(&ControlId::BearingAlignment, 0.0);
        }
        if self.processes {
            self.report_processing();
            if self.common.info.controls.contains_key(&ControlId::SeaState) {
                self.report_sea_state(0);
            }
        }
        if self.halo {
            self.set_mode(HALO_HARBOR);
        }

        self.restore_settings().await;

        let mut spoke_interval = interval(SPOKE_TICK);

        // A source that already reports the boat places it before the
        // emulator publishes a position of its own
        if self.channel.moves_the_boat() {
            self.follow_own_ship();
        }
        self.refresh_coast();
        self.update_navdata();

        loop {
            tokio::select! {
                _ = subsys.on_shutdown_requested() => {
                    log::debug!("{}: shutdown", self.common.key);
                    return Ok(());
                }

                _ = spoke_interval.tick() => {
                    // The emulator is its own radar, so it is never silent.
                    self.common.info.mark_input();
                    let now = Instant::now();
                    if self.spin_up.became_ready(now) {
                        // The boat moved on while no rotation refreshed it
                        self.refresh_coast();
                        self.common
                            .set_value(&ControlId::Power, Power::Transmit as i32 as f64);
                    }
                    self.follow_scene_sector();
                    self.run_timed_transmit(now);
                    // in timed transmit the radar holds itself
                    if !self.saving && self.stay_on.lapsed(
                        self.spin_up.is_transmitting(),
                        self.common.info.stand_down(),
                        now,
                    ) {
                        log::info!("{}: no stay-alive, going to standby", self.common.key);
                        self.stop_transmission(Power::Standby);
                    }
                    let rotation_ended = self.draw_what_the_antenna_passed(now).await;
                    self.update_boat_position();
                    // From where the boat is now, as the next rotation sees it
                    if rotation_ended {
                        self.refresh_coast();
                        super::truth::publish(|| super::truth::Truth {
                            time_ms: crate::radar::spoke_clock_ms(),
                            own: (self.boat_position.lat(), self.boat_position.lon()),
                            boats: self.world.truth(),
                        });
                    }
                    self.update_navdata();
                }

                r = self.common.control_update_rx.recv() => {
                    if let Ok(cu) = r {
                        self.handle_control_update(cu).await;
                    }
                }
            }
        }
    }

    /// Tell the antenna what this range asks of it, and draw the spokes it
    /// has passed since last time. Returns whether a rotation ended.
    async fn draw_what_the_antenna_passed(&mut self, now: Instant) -> bool {
        let turning = self.spin_up.is_transmitting().then(|| Turning {
            range: self.current_range,
            scan_speed: self
                .common
                .info
                .controls
                .get(&ControlId::ScanSpeed)
                .and_then(|c| c.value)
                .unwrap_or_default() as usize,
        });
        let position = {
            let mut antenna = self.channel.antenna.lock().unwrap();
            antenna.set(self.channel.index, turning, now);
            // The antenna counts a HALO's spokes, the picture its own
            antenna.position(now) * self.geometry.spokes as f64 / EMULATOR_SPOKES as f64
        };
        if !self.spin_up.has_picture(now) {
            self.drawn_to = None;
            return false;
        }

        let batch = (SPOKES_PER_BATCH * self.spoke_step as usize) as f64;
        let mut drawn_to = match self.drawn_to {
            // After a long stall, carry on from where the antenna is now
            Some(drawn_to) if position - drawn_to < self.geometry.spokes as f64 => drawn_to,
            _ => {
                let from = (position / batch).floor() * batch;
                self.current_spoke = (from as u64 % self.geometry.spokes as u64) as u16;
                from
            }
        };
        let mut rotation_ended = false;
        while drawn_to + batch <= position {
            rotation_ended |= self.generate_spoke_batch().await;
            drawn_to += batch;
        }
        self.drawn_to = Some(drawn_to);
        rotation_ended
    }

    fn timed_value(&self, id: ControlId) -> f64 {
        self.common
            .info
            .controls
            .get(&id)
            .and_then(|c| c.value)
            .unwrap_or_default()
    }

    /// Timed transmit, as the radar runs it by itself
    fn run_timed_transmit(&mut self, now: Instant) {
        let asked = self.timed_value(ControlId::TimedIdle) as u8;
        if asked == 0 && !self.saving {
            return;
        }
        let scans = self.timed_value(ControlId::TimedIdleScans);
        let standby = Duration::from_secs_f64(self.timed_value(ControlId::TimedIdleStandby));
        let cycle = self
            .channel
            .antenna
            .lock()
            .unwrap()
            .timed_transmit(asked, scans, standby, now);
        self.saving = cycle.is_some();
        let (transmit, count) = cycle.unwrap_or((false, 0));
        self.common
            .set_value(&ControlId::TimedIdleCountdown, count as f64);
        if transmit && self.spin_up == SpinUp::Standby {
            self.start_transmission();
        } else if !transmit && self.spin_up != SpinUp::Standby {
            self.stop_transmission(Power::Standby);
        }
    }

    /// A power request from a client ends timed transmit, as on the radar
    fn end_timed_transmit(&mut self) {
        if self.timed_value(ControlId::TimedIdle) == 0. {
            return;
        }
        self.common.set_value(&ControlId::TimedIdle, 0.);
        if let Some(twin) = &self.channel.twin {
            let _ = twin.set_value(&ControlId::TimedIdle, 0.0.into());
        }
        self.channel
            .antenna
            .lock()
            .unwrap()
            .timed_transmit(0, 0., Duration::ZERO, Instant::now());
        self.saving = false;
    }

    fn start_transmission(&mut self) {
        let now = Instant::now();
        let joins = self
            .channel
            .antenna
            .lock()
            .unwrap()
            .turns_for_another(self.channel.index);
        if joins && self.spin_up == SpinUp::Standby {
            self.spin_up.join(now);
            self.common
                .set_value(&ControlId::Power, Power::Transmit as i32 as f64);
            return;
        }
        if self.halo {
            self.spin_up.start_halo(now);
        } else {
            self.spin_up.start(now);
        }
        if self.spin_up.is_preparing() {
            self.common
                .set_value(&ControlId::Power, Power::Preparing as i32 as f64);
        }
    }

    fn stop_transmission(&mut self, power: Power) {
        self.spin_up.stop();
        tracked::clear(&self.common.key);
        self.common
            .set_value(&ControlId::Power, power as i32 as f64);
    }

    /// Give the radar what it was last asked, over the settings it starts with
    async fn restore_settings(&mut self) {
        if !self.remembers {
            return;
        }
        let kept = self.radars.remembered_settings(&self.common.key);
        // what a mode decides was asked in Custom, and is given there again
        if self.halo && kept.iter().any(|cv| cv.id == ControlId::Mode) {
            self.set_mode(HALO_CUSTOM);
        }
        // nobody waits for an answer: with the receiver gone at once, a refused
        // setting does not wait for room to say so
        let (reply_tx, _) = tokio::sync::mpsc::channel(1);
        for control_value in kept {
            if memory::is_kept(control_value.id)
                && self.common.info.controls.contains_key(&control_value.id)
            {
                self.apply_control_update(ControlUpdate {
                    reply_tx: reply_tx.clone(),
                    control_value,
                })
                .await;
            }
        }
    }

    /// Keep a request for the next time this radar is there
    fn remember(&self, asked: &ControlValue) {
        if !self.remembers
            || !memory::is_kept(asked.id)
            || asked.id.get_destination() != ControlDestination::Command
            || self.custom.decided_by_mode(asked.id)
        {
            return;
        }
        let key = &self.common.key;
        self.radars.remember_setting(key, asked.clone());
        // what both ranges share is kept for both, or the other one's older
        // setting would win
        if self.channel.twin.is_some() && shared_by_both(asked.id, &self.common.info.controls) {
            let other = match key.strip_suffix('A') {
                Some(antenna) => format!("{antenna}B"),
                None => format!("{}A", &key[..key.len() - 1]),
            };
            self.radars.remember_setting(&other, asked.clone());
        }
    }

    async fn handle_control_update(&mut self, control_update: ControlUpdate) {
        self.remember(&control_update.control_value);
        self.apply_control_update(control_update).await;
    }

    async fn apply_control_update(&mut self, control_update: ControlUpdate) {
        let cv = &control_update.control_value;

        match cv.id {
            // the radar is made anew, see `run_one_model`
            ControlId::RestoreDefaults => {
                if let Some(model) = self.common.info.controls.model_name() {
                    pick::reset(&model);
                }
            }
            ControlId::Power => {
                self.end_timed_transmit();
                if let Some(ref value) = cv.value {
                    match Power::from_value(value) {
                        Ok(Power::Transmit) => {
                            log::info!("{}: Starting transmission", self.common.key);
                            self.start_transmission();
                        }
                        Ok(Power::Standby) => {
                            log::info!("{}: Stopping transmission (standby)", self.common.key);
                            self.stop_transmission(Power::Standby);
                        }
                        Ok(Power::Off) => {
                            log::info!("{}: Power off", self.common.key);
                            self.stop_transmission(Power::Off);
                        }
                        Ok(Power::Preparing | Power::Fault) | Err(_) => {}
                    }
                }
            }
            ControlId::Range => {
                if let Some(ref value) = cv.value
                    && let Some(range_val) = value.as_f64()
                {
                    // A model offers less far than the generic radar
                    let longest = self
                        .common
                        .info
                        .ranges
                        .all
                        .last()
                        .map_or(u32::MAX, |r| r.distance() as u32);
                    let range = clamp_range(range_val).min(longest);
                    log::debug!("{}: Range changed to {} m", self.common.key, range);
                    self.current_range = range;
                    self.common.set_value(&ControlId::Range, range as f64);
                    self.refresh_coast();
                }
            }
            ControlId::Doppler => {
                if let Some(mode) = cv.value.as_ref().and_then(|v| v.as_f64()) {
                    self.doppler_mode =
                        DopplerMode::from_i32(mode as i32).unwrap_or(DopplerMode::None);
                    self.common
                        .set_value(&ControlId::Doppler, self.doppler_mode as i32 as f64);
                }
            }
            ControlId::DopplerSpeedThreshold => {
                if let Some(threshold) = cv.value.as_ref().and_then(|v| v.as_f64()) {
                    self.doppler_threshold = threshold;
                    self.common
                        .set_value(&ControlId::DopplerSpeedThreshold, threshold * CM_PER_M);
                }
            }
            ControlId::Gain | ControlId::Sea | ControlId::Rain => {
                match Receiver::requested(cv.id, cv.as_f64().ok()) {
                    Ok(value) => {
                        match cv.id {
                            ControlId::Gain => self.receiver.set_gain(value, cv.auto),
                            ControlId::Sea => self.receiver.set_sea(value, cv.auto),
                            _ => self
                                .receiver
                                .set_rain(value, cv.auto.filter(|_| self.rain_has_auto)),
                        }
                        self.report_receiver();
                        if cv.id == ControlId::Sea
                            && let Ok(offset) = cv.auto_as_f64()
                        {
                            self.set_sea_offset(offset);
                        }
                    }
                    Err(e) => {
                        let e = RadarError::ControlError(e);
                        if let Err(e) = self
                            .common
                            .info
                            .controls
                            .send_error_to_client(control_update.reply_tx.clone(), cv, &e)
                            .await
                        {
                            log::warn!("{}: {}", self.common.key, e);
                        }
                    }
                }
            }
            _ => {
                let (id, value) = (cv.id, cv.as_f64().ok());
                // Forward other control updates to command sender
                let _ = self
                    .common
                    .process_control_update(control_update, &mut self.command_sender)
                    .await;
                match (id, value) {
                    (ControlId::Mode, Some(mode)) if self.halo => self.set_mode(mode as i32),
                    (ControlId::SeaState, Some(state)) => {
                        self.receiver.set_sea_state(state as usize)
                    }
                    (ControlId::AutoTrack, Some(0.)) => tracked::switched_off(&self.common.key),
                    _ => {}
                }
            }
        }
    }

    fn update_boat_position(&mut self) {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_update);
        self.last_update = now;
        let elapsed_secs = elapsed.as_secs_f64();

        if !self.channel.moves_the_boat() {
            self.take_the_boat();
        } else {
            if !self.follow_own_ship() {
                self.move_boat(elapsed_secs);
            }
            *self.channel.own_ship.lock().unwrap() = Some(OwnShip {
                position: self.boat_position,
                heading: self.boat_heading,
                world_origin: self.world_origin,
                turns: self.turns,
                following: self.following,
            });
        }

        // Always update world (moving targets) even when boat is stationary
        self.world.update(elapsed_secs);
    }

    /// Stand on the boat as the first range moves it, with the same test
    /// scenario around it.
    fn take_the_boat(&mut self) {
        let Some(own_ship) = *self.channel.own_ship.lock().unwrap() else {
            return;
        };
        self.boat_position = own_ship.position;
        self.boat_heading = own_ship.heading;
        if own_ship.following != self.following {
            self.following = own_ship.following;
            self.world.show_test_scenario(!self.following);
        }
        if own_ship.world_origin.lat() != self.world_origin.lat()
            || own_ship.world_origin.lon() != self.world_origin.lon()
        {
            self.world.rebuild_around(own_ship.world_origin);
            self.world_origin = own_ship.world_origin;
        }
        if own_ship.turns != self.turns {
            self.turns = own_ship.turns;
            self.world.reverse_all_targets(TURN_RADIUS);
        }
    }

    /// Move the emulator's own boat along its course, turning it round at
    /// the ends of its run.
    fn move_boat(&mut self, elapsed_secs: f64) {
        if let Some(mut turn) = self.boat_turn.take() {
            let speed_ms = self.boat_speed * KN_TO_MS;
            let angular_velocity = speed_ms / turn.radius;
            turn.turned += angular_velocity * elapsed_secs;

            if turn.turned >= PI {
                // Turn complete: snap to final position
                let final_bearing = if turn.clockwise {
                    turn.start_bearing + PI
                } else {
                    turn.start_bearing - PI
                };
                self.boat_position = turn
                    .center
                    .position_from_bearing(final_bearing, turn.radius);
                self.boat_heading = (turn.start_heading + 180.0) % 360.0;
                log::info!(
                    "Emulator: turn complete, now heading {:.0}°",
                    self.boat_heading
                );
            } else {
                let current_bearing = if turn.clockwise {
                    turn.start_bearing + turn.turned
                } else {
                    turn.start_bearing - turn.turned
                };
                self.boat_position = turn
                    .center
                    .position_from_bearing(current_bearing, turn.radius);
                let heading_delta_deg = turn.turned.to_degrees();
                self.boat_heading = if turn.clockwise {
                    (turn.start_heading + heading_delta_deg) % 360.0
                } else {
                    (turn.start_heading - heading_delta_deg + 360.0) % 360.0
                };
                self.boat_turn = Some(turn);
            }
        } else if self.boat_speed != 0.0 {
            // Straight-line movement
            let distance = self.boat_speed * KN_TO_MS * elapsed_secs;
            let heading_rad = self.boat_heading * DEG_TO_RAD;
            self.boat_position = self
                .boat_position
                .position_from_bearing(heading_rad, distance);

            self.check_turn_trigger();
        }
    }

    /// Take the boat's position and heading from another navigation source
    /// while one reports them, such as the Signal K server mayara reads its
    /// navigation from. Returns whether it does.
    fn follow_own_ship(&mut self) -> bool {
        let own_ship = crate::navdata::external_own_ship();
        if own_ship.is_some() != self.following {
            self.following = own_ship.is_some();
            self.world.show_test_scenario(!self.following);
            if self.following {
                log::info!("Emulator: following own ship from the navigation source");
                crate::navdata::withdraw_emulator_nav();
            } else {
                log::info!("Emulator: navigation source went quiet, moving the boat itself");
            }
        }
        let Some(own_ship) = own_ship else {
            return false;
        };
        (self.boat_position, self.boat_heading) = place_boat(own_ship, self.boat_heading);
        self.boat_turn = None;
        if out_of_sight(&self.world_origin, &self.boat_position, self.current_range) {
            log::info!("Emulator: moving the test scenario to where the boat now is");
            self.world.rebuild_around(self.boat_position);
            self.world_origin = self.boat_position;
            self.initial_lon = self.boat_position.lon();
        }
        true
    }

    /// Check whether the boat should initiate a half-circle turn to reverse course.
    /// Going west: turn when only 2 targets remain visible within radar range.
    /// Going east: turn when back at the original starting longitude.
    fn check_turn_trigger(&mut self) {
        let heading_west = self.boat_heading > 180.0 && self.boat_heading < 360.0;
        let heading_east = self.boat_heading > 0.0 && self.boat_heading < 180.0;

        if heading_west {
            let visible = self
                .world
                .count_visible_targets(&self.boat_position, self.current_range as f64);
            if visible <= 2 {
                log::info!(
                    "Emulator: only {} targets visible at range {}m, initiating turn",
                    visible,
                    self.current_range
                );
                self.start_boat_turn();
            }
        } else if heading_east && self.boat_position.lon() >= self.initial_lon {
            log::info!("Emulator: back at starting longitude, initiating turn");
            self.start_boat_turn();
        }
    }

    /// Start a starboard (clockwise) half-circle turn for the boat and
    /// port (counterclockwise) turns for all linear targets.
    fn start_boat_turn(&mut self) {
        let heading_rad = self.boat_heading * DEG_TO_RAD;
        // Starboard (right) = heading + π/2
        let center_bearing = heading_rad + PI / 2.0;
        let center = self
            .boat_position
            .position_from_bearing(center_bearing, TURN_RADIUS);
        let start_bearing = center_bearing + PI;

        log::info!(
            "Emulator: starboard turn at ({:.6}, {:.6}), heading {:.0}°",
            self.boat_position.lat(),
            self.boat_position.lon(),
            self.boat_heading
        );

        self.boat_turn = Some(TurnProgress {
            center,
            radius: TURN_RADIUS,
            start_bearing,
            start_heading: self.boat_heading,
            turned: 0.0,
            clockwise: true,
        });

        // All linear targets turn port (counterclockwise)
        self.world.reverse_all_targets(TURN_RADIUS);
        self.turns += 1;
    }

    fn update_navdata(&self) {
        if self.following || !self.channel.moves_the_boat() {
            return;
        }
        crate::navdata::set_position(
            Some(self.boat_position.lat()),
            Some(self.boat_position.lon()),
            crate::navdata::EMULATOR_SOURCE,
        );
        crate::navdata::set_heading_true(
            Some(self.boat_heading * DEG_TO_RAD),
            crate::navdata::EMULATOR_SOURCE,
        );
        crate::navdata::set_emulator_course(
            self.boat_heading * DEG_TO_RAD,
            self.boat_speed * KN_TO_MS,
        );
    }

    /// Returns whether the batch finished a rotation.
    async fn generate_spoke_batch(&mut self) -> bool {
        self.common.new_spoke_message();
        let drawn = self.ask_for_spokes().await;
        let rotation_ended = match drawn {
            Some(drawn) => self.pass_on(drawn),
            None => {
                // whoever followed the ships is gone
                tracked::clear(&self.common.key);
                self.draw_spokes()
            }
        };
        self.common.send_spoke_message();
        rotation_ended
    }

    /// The next batch from the program that draws the spokes, if it is there
    async fn ask_for_spokes(&mut self) -> Option<Drawn> {
        let source = self.spoke_source.as_mut()?;
        let batch = Batch {
            range: self.current_range,
            first: self.current_spoke,
            count: SPOKES_PER_BATCH,
            step: self.spoke_step,
            turn: self.rotation_count,
        };
        let legend = self.common.info.get_legend();
        let first = |range: Option<(u8, u8)>| range.map(|(index, _)| index);
        let colors = (
            first(legend.doppler_approaching),
            first(legend.doppler_receding),
        );
        source.ask(batch, &self.common.info.controls, colors).await
    }

    /// Returns whether the spokes finished a rotation.
    fn pass_on(&mut self, drawn: Drawn) -> bool {
        if let Some(targets) = drawn.targets {
            tracked::set(&self.common.key, targets);
        }
        let mut rotation_ended = false;
        let heading = drawn.heading.unwrap_or(self.heading_spoke());
        for spoke in drawn.spokes {
            self.common
                .add_spoke(drawn.reach, self.current_spoke, Some(heading), spoke);
            rotation_ended |= self.turn_to_next_spoke();
        }
        rotation_ended
    }

    /// Heading counted in spokes, matching the convention every brand's
    /// normalized `add_spoke` heading uses now.
    fn heading_spoke(&self) -> u16 {
        ((self.boat_heading / 360.0) * self.geometry.spokes as f64) as u16
    }

    /// Returns whether the antenna finished a rotation.
    fn turn_to_next_spoke(&mut self) -> bool {
        let new_spoke = next_spoke(self.current_spoke, self.spoke_step, self.geometry.spokes);
        let rotation_ended = new_spoke < self.current_spoke;
        self.current_spoke = new_spoke;
        if rotation_ended {
            // Rotation wrapped - broadcast heading to ensure GUI receives it
            self.rotation_count += 1;
            self.refresh_ais();
            if !self.following {
                crate::navdata::broadcast_heading(crate::navdata::EMULATOR_SOURCE);
            }
        }
        rotation_ended
    }

    /// Returns whether the spokes finished a rotation.
    fn draw_spokes(&mut self) -> bool {
        // Update the world's local coordinate cache once per batch
        self.world.update_cache(
            &self.boat_position,
            self.meters_per_pixel() * MIN_ECHO_PIXELS,
            spoke_range(self.current_range) as f64,
        );
        let legend = self.common.info.get_legend();
        let doppler = DopplerColors::new(
            legend.doppler_approaching,
            legend.doppler_receding,
            self.doppler_mode,
            self.doppler_threshold,
        );

        let coast_echo = CoastEcho::new(
            &self.boat_position,
            self.meters_per_pixel(),
            LAND_DEPTH,
            LAND_INTENSITY,
            HALF_BEAM_WIDTH,
            self.rotation_count,
        );

        // the sea of a scene, in place of the emulator's own
        self.receiver.world_sea = scene::current().and_then(|(s, _)| s.sea);
        let range_table = self
            .range_table
            .take()
            .filter(|table| {
                table.is_for(
                    &self.receiver,
                    self.meters_per_pixel(),
                    self.geometry.spoke_len,
                )
            })
            .unwrap_or_else(|| {
                RangeTable::new(
                    &self.receiver,
                    self.meters_per_pixel(),
                    self.geometry.spoke_len,
                )
            });

        let mut rotation_ended = false;
        for _ in 0..SPOKES_PER_BATCH {
            let spoke_data =
                self.generate_spoke(self.current_spoke, &doppler, &coast_echo, &range_table);

            self.common.add_spoke(
                spoke_range(self.current_range),
                self.current_spoke,
                Some(self.heading_spoke()),
                spoke_data,
            );

            rotation_ended |= self.turn_to_next_spoke();
        }

        self.range_table = Some(range_table);
        rotation_ended
    }

    fn generate_spoke(
        &mut self,
        spoke_angle: u16,
        doppler: &DopplerColors,
        coast_echo: &CoastEcho,
        range_table: &RangeTable,
    ) -> GenericSpoke {
        // Convert spoke angle to world bearing
        // Spoke 0 = boat heading, increases clockwise
        let spoke_angle_deg = (spoke_angle as f64 / self.geometry.spokes as f64) * 360.0;
        let world_bearing_rad = (self.boat_heading + spoke_angle_deg) * DEG_TO_RAD;

        let processing = self
            .processes
            .then(|| Processing::read(&self.common.info.controls));

        if self.blanked(spoke_angle) {
            return vec![0; self.geometry.spoke_len];
        }

        Sweep {
            processing,
            world: &self.world,
            coast: &self.coast,
            coast_echo,
            receiver: range_table,
            doppler,
            meters_per_pixel: self.meters_per_pixel(),
            spoke_len: self.geometry.spoke_len,
            rotation: self.rotation_count,
        }
        .spoke(spoke_angle, world_bearing_rad)
    }

    /// Report the settings the picture starts with, those that leave it clean
    fn report_processing(&mut self) {
        let start = Processing::default();
        for (id, value) in [
            (ControlId::InterferenceRejection, start.interference),
            (
                ControlId::LocalInterferenceRejection,
                start.local_interference,
            ),
            (ControlId::NoiseRejection, start.noise),
            (ControlId::TargetSeparation, start.separation),
            (ControlId::TargetExpansion, start.expansion),
            (ControlId::TargetBoost, start.boost),
        ] {
            self.common.set_value(&id, f64::from(value));
        }
        self.common
            .set_value_auto(&ControlId::SideLobeSuppression, 255.0, 1);
    }

    fn report_sea_state(&mut self, state: u8) {
        self.receiver.set_sea_state(usize::from(state));
        self.common
            .set_value(&ControlId::SeaState, f64::from(state));
    }

    /// Put a HALO in `mode`: what the mode presets is set and locked, and
    /// Custom has its own values back
    fn set_mode(&mut self, mode: i32) {
        self.common.set_value(&ControlId::Mode, f64::from(mode));
        let controls = &self.common.info.controls;
        let settings = self.custom.enter(mode, |id| {
            controls
                .get(&id)
                .and_then(|control| control.as_f64())
                .unwrap_or_default() as u8
        });
        for (id, value) in settings.into_iter().flatten() {
            self.common.set_value(&id, f64::from(value));
        }
        for id in [
            ControlId::NoiseRejection,
            ControlId::TargetExpansion,
            ControlId::TargetSeparation,
            ControlId::ScanSpeed,
        ] {
            self.common
                .info
                .controls
                .set_allowed(&id, !self.custom.decided_by_mode(id));
        }
    }

    /// Switch the first no-transmit sector on when a scene brings one, and
    /// back to what it was when the scene no longer does. In between it is
    /// left alone, so that a user can switch it off to compare.
    fn follow_scene_sector(&mut self) {
        let brought = scene::current()
            .and_then(|(s, _)| s.sector)
            .filter(|_| self.halo);
        let id = ControlId::NoTransmitSector1;
        let controls = &self.common.info.controls;
        let (start, end, on) = match (brought, self.sector_before) {
            (Some([from, to]), None) => {
                let Some(now) = controls.get(&id) else {
                    return;
                };
                self.sector_before = Some((
                    now.value.unwrap_or(0.),
                    now.end_value.unwrap_or(0.),
                    now.enabled == Some(true),
                ));
                (from.to_radians(), to.to_radians(), true)
            }
            (None, Some(before)) => {
                self.sector_before = None;
                before
            }
            _ => return,
        };
        if let Err(e) = controls.set_sector(&id, on_wire(start), on_wire(end), Some(on)) {
            log::warn!("{}: no-transmit sector of the scene: {e}", self.common.key);
        }
    }

    /// Whether spoke `spoke`, counted clockwise from the bow, lies in a
    /// no-transmit sector that is on
    fn blanked(&self, spoke: u16) -> bool {
        if !self.halo {
            return false;
        }
        let angle = f64::from(spoke) / self.geometry.spokes as f64 * TAU;
        [
            ControlId::NoTransmitSector1,
            ControlId::NoTransmitSector2,
            ControlId::NoTransmitSector3,
            ControlId::NoTransmitSector4,
        ]
        .iter()
        .filter_map(|id| self.common.info.controls.get(id))
        .filter(|c| c.enabled == Some(true))
        .any(|c| match (c.value, c.end_value) {
            (Some(start), Some(end)) => in_sector(angle, start, end),
            _ => false,
        })
    }

    /// The offset on automatic sea clutter, for a model that has one. The
    /// picture does not use it: it is kept as the radar reports it.
    fn set_sea_offset(&self, offset: f64) {
        let controls = &self.common.info.controls;
        let Some((min, max)) = controls
            .get(&ControlId::Sea)
            .and_then(|c| c.item().auto_adjust_bounds())
        else {
            return;
        };
        // both numbers go in as the wire has them
        let (sea, _) = self.receiver.sea_on_wire();
        let offset = offset.clamp(min, max) * PERCENT_TO_WIRE;
        if let Err(e) = controls.set_value_with_many_auto(&ControlId::Sea, sea, offset) {
            log::warn!("{}: {}", self.common.key, e);
        }
    }

    /// Report the gain, sea and rain settings the picture is drawn with
    fn report_receiver(&mut self) {
        let (gain, gain_auto) = self.receiver.gain_on_wire();
        self.common
            .set_value_auto(&ControlId::Gain, gain, gain_auto);
        let (sea, sea_auto) = self.receiver.sea_on_wire();
        self.common.set_value_auto(&ControlId::Sea, sea, sea_auto);
        let (rain, rain_auto) = self.receiver.rain_on_wire();
        if self.rain_has_auto {
            self.common
                .set_value_auto(&ControlId::Rain, rain, rain_auto);
        } else {
            self.common.set_value(&ControlId::Rain, rain);
        }
    }

    /// Take the AIS vessels the navigation source reported since the last
    /// rotation, so they echo where they now are.
    fn refresh_ais(&mut self) {
        if let Some(store) = crate::navdata::get_ais_store() {
            self.world.set_ais_vessels(&store.get_all_active());
        }
    }

    /// Work out where the spokes cross land from where the boat now is.
    fn refresh_coast(&mut self) {
        self.coast.refresh(
            &self.boat_position,
            self.geometry.spokes,
            spoke_range(self.current_range) as f64,
        );
    }

    fn meters_per_pixel(&self) -> f64 {
        meters_per_pixel(self.current_range, self.geometry.spoke_len)
    }
}

/// Everything one sweep of the beam draws with
struct Sweep<'a> {
    /// The picture settings of a model that acts on them
    processing: Option<Processing>,
    world: &'a EmulatorWorld,
    coast: &'a CoastView,
    coast_echo: &'a CoastEcho,
    receiver: &'a RangeTable,
    doppler: &'a DopplerColors,
    meters_per_pixel: f64,
    spoke_len: usize,
    rotation: u32,
}

impl Sweep<'_> {
    /// The pixels of spoke `spoke`, at true bearing `bearing` in radians:
    /// boats, marks, land and the sea as the radar sees them, one byte each.
    fn spoke(&self, spoke: u16, bearing: f64) -> GenericSpoke {
        let (sin_b, cos_b) = bearing.sin_cos();
        let mut processing = self.processing.unwrap_or_default();
        let given = scene::current().map(|(s, _)| s);
        if given.as_ref().is_some_and(|s| s.lobes) && processing.side_lobes_auto {
            processing.side_lobes = 0.6;
        }
        let beam = if processing.expansion > 0 {
            HALF_BEAM_WIDTH * expansion_beams(processing.expansion)
        } else {
            HALF_BEAM_WIDTH
        };
        let boats = self.world.boats_on_spoke(sin_b, cos_b, beam);
        let side_lobe = processing.side_lobe_strength();
        let beside = (side_lobe > 0).then(|| {
            self.world
                .boats_on_spoke(sin_b, cos_b, HALF_BEAM_WIDTH * SIDE_LOBE_BEAMS)
        });
        let land = self.coast.on(bearing);
        let mut pixels: GenericSpoke = (0..self.spoke_len)
            .map(|pixel| {
                let distance = pixel as f64 * self.meters_per_pixel;
                let echo = self.world.echo_fast(sin_b, cos_b, distance, &boats);
                let land_return = self.coast_echo.at(sin_b, cos_b, distance, land);
                let echo = with_land(echo, land_return);
                let wet =
                    self.world
                        .weather_at(sin_b, cos_b, distance, spoke, pixel, self.rotation);
                let echo = with_land(echo, wet);
                let shown = self.receiver.pixel(echo, spoke, pixel, self.rotation);
                let shown = self.doppler.pixel(shown);
                match &beside {
                    Some(boats)
                        if shown == 0
                            && self
                                .world
                                .echo_fast(sin_b, cos_b, distance, boats)
                                .intensity
                                > 0 =>
                    {
                        side_lobe
                    }
                    _ => shown,
                }
            })
            .collect();
        if self.processing.is_some() {
            let interfered = given.as_ref().is_some_and(|s| s.interference);
            processing.apply(&mut pixels, spoke, self.rotation, interfered);
        }
        if given.is_some_and(|s| s.interference) {
            for (pixel, p) in pixels.iter_mut().enumerate() {
                let other =
                    scene::other_radar(spoke, pixel, self.rotation, processing.interference);
                *p = (*p).max(other);
            }
        }
        pixels
    }
}

/// An angle in radians as a sector's wire has it: tenths of a degree, from
/// -180 to 180
fn on_wire(angle: f64) -> f64 {
    let degrees = angle.to_degrees().rem_euclid(360.);
    let degrees = if degrees > 180. {
        degrees - 360.
    } else {
        degrees
    };
    (degrees * 10.).round()
}

/// Whether `angle` lies clockwise from `start` to `end`, all in radians
fn in_sector(angle: f64, start: f64, end: f64) -> bool {
    (angle - start).rem_euclid(TAU) <= (end - start).rem_euclid(TAU)
}

/// The land's return where it is stronger than `echo`; a ship alongside a
/// quay shows on it.
fn with_land(echo: Echo, land_return: u8) -> Echo {
    if land_return > echo.intensity {
        Echo {
            intensity: land_return,
            closing_speed: 0.0,
        }
    } else {
        echo
    }
}

/// Land from `--emulator-land`, and where each spoke, by true bearing, lies
/// over it as last seen from the boat
struct CoastView {
    coast: Option<Coast>,
    spokes: Vec<Vec<(f64, f64)>>,
}

impl CoastView {
    fn new(coast: Option<Coast>) -> Self {
        CoastView {
            coast,
            spokes: Vec::new(),
        }
    }

    /// Work out where `spokes` spokes a turn, reaching `reach` meters, cross
    /// land from the boat at `boat`.
    fn refresh(&mut self, boat: &GeoPosition, spokes: usize, reach: f64) {
        if let Some(coast) = &self.coast {
            // Land just past the reach can fray inwards into it
            self.spokes = widen_by_beam(
                &coast.spokes(boat, spokes, reach + COAST_FRAY),
                HALF_BEAM_WIDTH,
            );
        }
    }

    /// The land a spoke at this true bearing, in radians, passes over.
    fn on(&self, bearing: f64) -> &[(f64, f64)] {
        if self.spokes.is_empty() {
            return &[];
        }
        let spokes = self.spokes.len();
        let spoke = (bearing.rem_euclid(TAU) / TAU * spokes as f64).round() as usize % spokes;
        &self.spokes[spoke]
    }
}

/// Whether the radar at `boat`, set to `range`, can no longer see anything of
/// a test scenario built around `origin`.
fn out_of_sight(origin: &GeoPosition, boat: &GeoPosition, range: u32) -> bool {
    const METERS_PER_DEGREE: f64 = 111_320.0;
    let reach = spoke_range(range) as f64;
    let north = (boat.lat() - origin.lat()) * METERS_PER_DEGREE;
    let east = (boat.lon() - origin.lon()) * METERS_PER_DEGREE * origin.lat().to_radians().cos();
    north.hypot(east) > reach
}

/// Where a followed source puts the boat: its position, and its heading in
/// degrees, or `heading` when the source gives neither heading nor course.
fn place_boat(
    (position, source_heading): (GeoPosition, Option<f64>),
    heading: f64,
) -> (GeoPosition, f64) {
    (position, source_heading.map_or(heading, f64::to_degrees))
}

/// Spokes paint past the range setting by this ratio, like a HALO.
const SPOKE_COVERAGE_NUMERATOR: u64 = 3;
const SPOKE_COVERAGE_DENOMINATOR: u64 = 2;

/// The distance a spoke covers, in meters. Like a HALO, the emulator paints
/// past the range setting, and it reports the distance its spokes actually
/// reach so that every echo is drawn where it is.
fn spoke_range(range: u32) -> u32 {
    u32::try_from(u64::from(range) * SPOKE_COVERAGE_NUMERATOR / SPOKE_COVERAGE_DENOMINATOR)
        .unwrap_or(u32::MAX)
}

/// The distance one pixel of a spoke covers at this range setting, in meters.
fn meters_per_pixel(range: u32, spoke_len: usize) -> f64 {
    spoke_range(range) as f64 / spoke_len as f64
}

/// A requested range in meters, held to the ranges the emulator offers. A
/// request with explicit units reaches the emulator unsnapped.
fn clamp_range(meters: f64) -> u32 {
    let shortest = *EMULATOR_RANGES.first().unwrap_or(&0) as f64;
    let longest = *EMULATOR_RANGES.last().unwrap_or(&0) as f64;
    meters.clamp(shortest, longest).round() as u32
}

fn next_spoke(spoke: u16, step: u16, spokes: usize) -> u16 {
    (spoke + step) % spokes as u16
}

/// The legend colours a spoke uses for echoes moving faster than the
/// Doppler speed threshold, as the Doppler mode selects them.
struct DopplerColors {
    approaching: Option<u8>,
    receding: Option<u8>,
    threshold: f64,
}

impl DopplerColors {
    /// `approaching` and `receding` are the legend's `(first_index, count)`.
    fn new(
        approaching: Option<(u8, u8)>,
        receding: Option<(u8, u8)>,
        mode: DopplerMode,
        threshold: f64,
    ) -> Self {
        let first = |range: Option<(u8, u8)>| range.map(|(index, _)| index);
        DopplerColors {
            approaching: match mode {
                DopplerMode::None => None,
                DopplerMode::Both | DopplerMode::Approaching => first(approaching),
            },
            receding: match mode {
                DopplerMode::Both => first(receding),
                DopplerMode::None | DopplerMode::Approaching => None,
            },
            threshold,
        }
    }

    fn pixel(&self, echo: Echo) -> u8 {
        let intensity = echo.intensity & INTENSITY_MASK;
        if intensity == 0 {
            return 0;
        }
        match (self.approaching, self.receding) {
            (Some(index), _) if echo.closing_speed > self.threshold => index,
            (_, Some(index)) if echo.closing_speed < -self.threshold => index,
            _ => intensity,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The emulator's default picture
    const SPOKES: usize = 2048;
    const SPOKE_LEN: usize = 1024;

    /// A coast view whose spoke `i` lies over land from `i` meters on, so a
    /// lookup shows which spoke it picked.
    fn numbered_spokes() -> CoastView {
        CoastView {
            coast: None,
            spokes: (0..SPOKES)
                .map(|i| vec![(i as f64, i as f64 + 1.0)])
                .collect(),
        }
    }

    fn spoke_picked(view: &CoastView, bearing: f64) -> usize {
        view.on(bearing)[0].0 as usize
    }

    /// Bearings pick the nearest spoke, and a bearing a whole turn on, or
    /// just short of one, is the same as north.
    #[test]
    fn a_bearing_picks_the_nearest_spoke() {
        let view = numbered_spokes();
        let step = TAU / SPOKES as f64;

        assert_eq!(spoke_picked(&view, 0.0), 0);
        assert_eq!(spoke_picked(&view, PI / 2.0), SPOKES / 4);
        assert_eq!(spoke_picked(&view, TAU - step), SPOKES - 1);
        assert_eq!(spoke_picked(&view, TAU - step / 10.0), 0);
        assert_eq!(spoke_picked(&view, TAU + step), 1);
        assert_eq!(spoke_picked(&view, -step), SPOKES - 1);
    }

    /// Without `--emulator-land`, or before the first refresh, no spoke
    /// passes over land, and a refresh leaves it so.
    #[test]
    fn a_sector_runs_clockwise_over_the_stern_or_the_bow() {
        let deg = |d: f64| d * DEG_TO_RAD;

        assert!(in_sector(deg(180.0), deg(170.0), deg(-170.0)));
        assert!(!in_sector(deg(0.0), deg(170.0), deg(-170.0)));
        assert!(in_sector(deg(0.0), deg(-10.0), deg(10.0)));
        assert!(in_sector(deg(350.0), deg(-30.0), deg(10.0)));
        assert!(!in_sector(deg(90.0), deg(-30.0), deg(10.0)));
    }

    #[test]
    fn a_sector_goes_on_the_wire_in_tenths_of_a_degree() {
        assert_eq!(on_wire(264_f64.to_radians()), -960.);
        assert_eq!(on_wire(-83_f64.to_radians()), -830.);
        assert_eq!(on_wire(0.2_f64.to_radians()), 2.);
    }

    #[test]
    fn without_land_no_spoke_passes_over_any() {
        let mut view = CoastView::new(None);
        assert!(view.on(0.0).is_empty());

        view.refresh(&GeoPosition::new(53.2, 5.3), SPOKES, 3000.0);
        assert!(view.on(1.0).is_empty());
    }

    /// A refresh works the spokes out from where the boat now is: land
    /// north of the boat shows ahead on the north spoke and behind on the
    /// south one once the boat has sailed past it.
    #[test]
    fn a_refresh_follows_the_boat() {
        let land = serde_json::json!({
            "type": "Polygon",
            "coordinates": [[[5.29, 53.21], [5.31, 53.21], [5.31, 53.22], [5.29, 53.22], [5.29, 53.21]]]
        });
        let path =
            std::env::temp_dir().join(format!("mayara-coast-{}.geojson", std::process::id()));
        std::fs::write(&path, land.to_string()).unwrap();
        let mut view = CoastView::new(Some(Coast::load(&path).unwrap()));
        std::fs::remove_file(&path).unwrap();

        view.refresh(&GeoPosition::new(53.2, 5.3), SPOKES, 3000.0);
        assert!(!view.on(0.0).is_empty(), "land ahead to the north");
        assert!(view.on(PI).is_empty());

        view.refresh(&GeoPosition::new(53.23, 5.3), SPOKES, 3000.0);
        assert!(view.on(0.0).is_empty());
        assert!(!view.on(PI).is_empty(), "land behind to the south");
    }

    /// Spokes reach half as far again as the range, rounded down to whole
    /// meters, and the pixels span exactly that reach.
    #[test]
    fn spoke_range_is_half_as_far_again_as_the_range() {
        assert_eq!(spoke_range(0), 0);
        assert_eq!(spoke_range(75), 112);
        let longest = *EMULATOR_RANGES.last().unwrap() as u32;
        assert_eq!(spoke_range(longest), longest * 3 / 2);
        assert_eq!(spoke_range(u32::MAX), u32::MAX);

        for range in [75, longest] {
            let reach = meters_per_pixel(range, SPOKE_LEN) * SPOKE_LEN as f64;
            assert!((reach - spoke_range(range) as f64).abs() < 1e-6, "{range}");
        }
    }

    #[test]
    fn a_range_request_is_held_to_the_emulators_ranges() {
        let shortest = *EMULATOR_RANGES.first().unwrap() as u32;
        let longest = *EMULATOR_RANGES.last().unwrap() as u32;
        assert_eq!(clamp_range(0.0), shortest);
        assert_eq!(clamp_range(1e12), longest);
        assert_eq!(clamp_range(f64::INFINITY), longest);
        assert_eq!(clamp_range(1500.4), 1500);
    }
    use std::collections::BTreeSet;

    fn one_rotation(step: u16) -> BTreeSet<u16> {
        std::iter::successors(Some(0), |&spoke| {
            Some(next_spoke(spoke, step, SPOKES)).filter(|&s| s != 0)
        })
        .collect()
    }

    /// With `--emulator-spokes`, the spoke after the last is the first.
    #[test]
    fn a_turn_ends_at_the_last_spoke_whatever_their_number() {
        for spokes in [250, 720, 2048, 8192] {
            let last = spokes as u16 - 1;
            assert_eq!(next_spoke(last, 1, spokes), 0, "{spokes}");
        }
    }

    /// With `--emulator-spoke-len`, the samples of a spoke still span its reach.
    #[test]
    fn a_spoke_spans_its_reach_whatever_its_length() {
        for spoke_len in [16, 252, 705, 4096] {
            let reach = meters_per_pixel(1852, spoke_len) * spoke_len as f64;
            assert!(
                (reach - spoke_range(1852) as f64).abs() < 1e-6,
                "{spoke_len}"
            );
        }
    }

    /// A sparse emulator reports 2048 spokes but sends a quarter of them,
    /// spread evenly over the rotation, as a Furuno sends its spokes.
    #[test]
    fn a_sparse_emulator_sends_one_spoke_in_four() {
        let sent = one_rotation(4);

        assert_eq!(sent.len(), SPOKES / 4);
        assert!(sent.iter().all(|spoke| spoke % 4 == 0));
        assert_eq!(one_rotation(1).len(), SPOKES);
    }

    /// The boat goes where the followed source puts it and points where
    /// that source heads (or, without a heading, where its course goes).
    #[test]
    fn a_followed_source_places_and_points_the_boat() {
        let fix = GeoPosition::new(53.19, 5.33);

        let (position, heading) = place_boat((fix, Some(PI / 2.0)), 270.0);
        assert_eq!(position, fix);
        assert!((heading - 90.0).abs() < 1e-9);

        let (_, heading) = place_boat((fix, None), 270.0);
        assert_eq!(
            heading, 270.0,
            "keeps its heading without one from the source"
        );
    }

    /// A fix within what the radar shows at its range keeps the test scenario
    /// where it is; one beyond it moves the scenario to the boat, even when
    /// a longer range would still reach it.
    #[test]
    fn a_fix_beyond_the_displayed_range_is_out_of_sight() {
        let origin = GeoPosition::new(53.0, 5.6);
        let range = FRAC_NM_2 as u32;
        let reach = spoke_range(range) as f64;

        let near = origin.position_from_bearing(PI / 4.0, reach * 0.9);
        assert!(!out_of_sight(&origin, &near, range));
        let far = origin.position_from_bearing(PI / 4.0, reach * 1.1);
        assert!(out_of_sight(&origin, &far, range));
        let longest = *super::super::EMULATOR_RANGES.last().unwrap() as u32;
        assert!(!out_of_sight(&origin, &far, longest));
    }

    fn echo(closing_speed: f64) -> Echo {
        Echo {
            intensity: 14,
            closing_speed,
        }
    }

    const NO_ECHO: Echo = Echo {
        intensity: 0,
        closing_speed: 0.0,
    };

    /// Off land, and on a spoke without any, the echo passes unchanged.
    #[test]
    fn an_echo_off_land_passes_unchanged() {
        assert_eq!(with_land(echo(2.0), 0), echo(2.0));
        assert_eq!(with_land(NO_ECHO, 0), NO_ECHO);
    }

    /// A ship stronger than the land shows on it, Doppler colour and all;
    /// a weaker one disappears into the land's return.
    #[test]
    fn a_ship_stronger_than_the_land_shows_on_it() {
        let both = colors(DopplerMode::Both);

        let ship = |closing_speed| Echo {
            intensity: LAND_INTENSITY + 1,
            closing_speed,
        };

        assert_eq!(both.pixel(with_land(ship(2.0), LAND_INTENSITY)), 40);
        assert_eq!(
            both.pixel(with_land(ship(0.0), LAND_INTENSITY)),
            LAND_INTENSITY + 1
        );
        let weak = Echo {
            intensity: LAND_INTENSITY - 1,
            closing_speed: 2.0,
        };
        assert_eq!(both.pixel(with_land(weak, LAND_INTENSITY)), LAND_INTENSITY);
    }

    /// A generated spoke towards land shows the land's return from about
    /// where the chart has the shore, and a spoke away from it shows none.
    #[test]
    fn a_spoke_towards_land_paints_it() {
        let boat = GeoPosition::new(53.2, 5.3);
        let land = serde_json::json!({
            "type": "Polygon",
            "coordinates": [[[5.29, 53.209], [5.31, 53.209], [5.31, 53.22], [5.29, 53.22], [5.29, 53.209]]]
        });
        let path =
            std::env::temp_dir().join(format!("mayara-spoke-{}.geojson", std::process::id()));
        std::fs::write(&path, land.to_string()).unwrap();
        let mut view = CoastView::new(Some(Coast::load(&path).unwrap()));
        std::fs::remove_file(&path).unwrap();
        let range = 2000;
        view.refresh(&boat, SPOKES, spoke_range(range) as f64);
        let mut world = EmulatorWorld::new(boat);
        world.show_test_scenario(false);
        world.update_cache(&boat, 1.0, f64::INFINITY);
        let mpp = meters_per_pixel(range, SPOKE_LEN);
        let echo = CoastEcho::new(&boat, mpp, LAND_DEPTH, LAND_INTENSITY, HALF_BEAM_WIDTH, 0);
        let receiver = Receiver::calm();
        let doppler = colors(DopplerMode::None);
        let sweep = Sweep {
            processing: None,
            world: &world,
            coast: &view,
            coast_echo: &echo,
            receiver: &RangeTable::new(&receiver, mpp, SPOKE_LEN),
            doppler: &doppler,
            meters_per_pixel: mpp,
            spoke_len: SPOKE_LEN,
            rotation: 0,
        };
        let spoke = |bearing: f64| {
            let spoke = (bearing / TAU * SPOKES as f64) as u16;
            sweep.spoke(spoke, bearing)
        };

        let north = spoke(0.0);
        let shore = (1002.0 / mpp) as usize;
        let lit = |pixels: &[u8]| pixels.iter().filter(|&&v| v > 0).count();
        assert_eq!(lit(&north[..shore - (COAST_FRAY / mpp) as usize - 1]), 0);
        assert!(lit(&north[shore..]) > 10, "{north:?}");
        assert!(north.iter().all(|&v| v <= LAND_INTENSITY));
        assert_eq!(lit(&spoke(PI)), 0);
    }

    fn colors(mode: DopplerMode) -> DopplerColors {
        DopplerColors::new(Some((40, 1)), Some((41, 1)), mode, 1.0)
    }

    /// An echo moving faster than the threshold takes the Doppler colour
    /// the mode asks for; slower ones, and every echo with Doppler off,
    /// keep their intensity.
    #[test]
    fn an_echo_faster_than_the_threshold_takes_its_doppler_colour() {
        let both = colors(DopplerMode::Both);
        assert_eq!(both.pixel(echo(2.0)), 40, "approaching");
        assert_eq!(both.pixel(echo(-2.0)), 41, "receding");
        assert_eq!(both.pixel(echo(0.5)), 14, "below the threshold");

        let approaching = colors(DopplerMode::Approaching);
        assert_eq!(approaching.pixel(echo(2.0)), 40);
        assert_eq!(approaching.pixel(echo(-2.0)), 14, "receding not shown");

        let off = colors(DopplerMode::None);
        assert_eq!(off.pixel(echo(2.0)), 14);
        assert_eq!(
            off.pixel(Echo {
                intensity: 0,
                closing_speed: 5.0
            }),
            0,
            "no echo"
        );
    }
}
