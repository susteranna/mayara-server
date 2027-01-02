//! A picture given from outside. A training tool sends it as the value of the
//! Signal K path `simulator.radarScene` on our own vessel: what is really on
//! the water, which is not what AIS tells. While one is there the emulator
//! shows it and nothing else; a null value, or ten seconds without one, ends
//! it.
//!
//! ```json
//! {"boats": [[lat, lon, course_deg, speed_ms, radius_m, strength, blocks, flickers]],
//!  "land": [{"outline": [[lat, lon]], "strength": 14}],
//!  "rain": [[lat, lon, course_deg, speed_ms, radius_m]],
//!  "birds": [[lat, lon, radius_m]],
//!  "sea": 0.6, "interference": false, "lobes": false, "marks": false}
//! ```
//!
//! With `"sector": [from_deg, to_deg]` the radar has its first no-transmit
//! sector on between these angles from the bow, for as long as the scene says
//! so; it can be switched off meanwhile, and what it was comes back at the end.
//!
//! With `"marks": true` the emulator's own navigation marks stay beside the
//! scene's boats, for a sender that knows the boats but not the chart.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Instant;

use serde_json::Value;

use super::coast_echo::lattice;

/// A scene older than this has ended
const STALE_S: f64 = 10.0;
/// How deep into land the radar sees before the shore hides the rest, meters
const LAND_SEEN: f64 = 220.0;

const RAIN_SEED: u64 = 0x5ce7_0001;
const BIRD_SEED: u64 = 0x5ce7_0002;
const OTHER_RADAR_SEED: u64 = 0x5ce7_0003;

static SCENE: Mutex<Option<(Arc<Scene>, Instant)>> = Mutex::new(None);

#[derive(Debug, Default, PartialEq)]
pub(super) struct Boat {
    pub(super) lat: f64,
    pub(super) lon: f64,
    /// Over ground, radians, and m/s
    pub(super) course: f64,
    pub(super) speed: f64,
    pub(super) radius: f64,
    pub(super) strength: u8,
    /// Hides what lies behind it
    pub(super) blocks: bool,
    pub(super) flickers: bool,
}

#[derive(Debug, Default, PartialEq)]
pub(super) struct Scene {
    pub(super) boats: Vec<Boat>,
    /// Outlines as (lat, lon), and the strength they echo with
    pub(super) land: Vec<(Vec<(f64, f64)>, u8)>,
    /// (lat, lon, course, speed, radius)
    rain: Vec<[f64; 5]>,
    /// (lat, lon, radius)
    birds: Vec<[f64; 3]>,
    /// How rough the sea is, in place of the emulator's own
    pub(super) sea: Option<f64>,
    /// Another radar is about
    pub(super) interference: bool,
    /// Big targets throw side lobes even with suppression on auto
    pub(super) lobes: bool,
    /// The no-transmit sector it brings, degrees from the bow, clockwise
    pub(super) sector: Option<[f64; 2]>,
    /// Keep the emulator's own navigation marks
    pub(super) marks: bool,
}

fn numbers<const N: usize>(value: &Value) -> Option<[f64; N]> {
    let list = value.as_array()?;
    let mut out = [0.0; N];
    for (slot, v) in out.iter_mut().zip(list) {
        *slot = v.as_f64()?;
    }
    (list.len() == N).then_some(out)
}

fn list<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}

fn parse(value: &Value) -> Option<Scene> {
    if !value.is_object() {
        return None;
    }
    Some(Scene {
        boats: list(value, "boats")
            .filter_map(numbers::<8>)
            .map(
                |[lat, lon, course, speed, radius, strength, blocks, flickers]| Boat {
                    lat,
                    lon,
                    course: course.to_radians(),
                    speed,
                    radius,
                    strength: strength.clamp(0.0, 15.0) as u8,
                    blocks: blocks > 0.0,
                    flickers: flickers > 0.0,
                },
            )
            .collect(),
        land: list(value, "land")
            .map(|area| {
                let outline = list(area, "outline")
                    .filter_map(numbers::<2>)
                    .map(|[lat, lon]| (lat, lon))
                    .collect();
                let strength = area["strength"].as_u64().unwrap_or(14).min(15) as u8;
                (outline, strength)
            })
            .collect(),
        rain: list(value, "rain")
            .filter_map(numbers::<5>)
            .map(|[lat, lon, course, speed, radius]| [lat, lon, course.to_radians(), speed, radius])
            .collect(),
        birds: list(value, "birds").filter_map(numbers::<3>).collect(),
        sea: value["sea"].as_f64(),
        interference: value["interference"].as_bool().unwrap_or(false),
        lobes: value["lobes"].as_bool().unwrap_or(false),
        sector: numbers::<2>(&value["sector"]),
        marks: value["marks"].as_bool().unwrap_or(false),
    })
}

/// Take a new scene; anything that is not an object ends it
pub(crate) fn set(value: &Value) {
    let scene = parse(value).map(|s| (Arc::new(s), Instant::now()));
    *SCENE.lock().unwrap_or_else(PoisonError::into_inner) = scene;
}

/// The scene that holds, and how old it is in seconds
pub(super) fn current() -> Option<(Arc<Scene>, f64)> {
    let held = SCENE.lock().unwrap_or_else(PoisonError::into_inner);
    let (scene, since) = held.as_ref()?;
    let age = since.elapsed().as_secs_f64();
    (age < STALE_S).then(|| (Arc::clone(scene), age))
}

/// Rain and birds in meters east and north of our own boat
#[derive(Debug, Default)]
pub(super) struct Weather {
    rain: Vec<(f64, f64, f64)>,
    birds: Vec<(f64, f64, f64)>,
}

impl Weather {
    /// `local` gives meters east and north of a latitude and longitude
    pub(super) fn new(scene: &Scene, age: f64, local: impl Fn(f64, f64) -> (f64, f64)) -> Self {
        Weather {
            rain: scene
                .rain
                .iter()
                .map(|&[lat, lon, course, speed, radius]| {
                    let (x, y) = local(lat, lon);
                    (
                        x + speed * course.sin() * age,
                        y + speed * course.cos() * age,
                        radius,
                    )
                })
                .collect(),
            birds: scene
                .birds
                .iter()
                .map(|&[lat, lon, radius]| {
                    let (x, y) = local(lat, lon);
                    (x, y, radius)
                })
                .collect(),
        }
    }

    /// The return of rain or birds at (x, y), for this pixel in this rotation
    pub(super) fn at(&self, x: f64, y: f64, spoke: u16, pixel: usize, rotation: u32) -> u8 {
        let inside = |&(cx, cy, r): &(f64, f64, f64)| (x - cx).hypot(y - cy) < r;
        let speckle = |seed: u64, across: u16, deep: usize| {
            lattice(
                i64::from(spoke / across),
                (pixel / deep) as i64,
                seed ^ u64::from(rotation),
            )
        };
        // rain: a cloud of speckles of every strength
        if self.rain.iter().any(inside) {
            let v = speckle(RAIN_SEED, 3, 2);
            if v < 0.55 {
                return 3 + (v * 9.0) as u8;
            }
        }
        // birds: a few weak dots that flicker
        if self.birds.iter().any(inside) {
            let v = speckle(BIRD_SEED, 8, 4);
            if v < 0.14 {
                return 4 + (v * 20.0) as u8;
            }
        }
        0
    }
}

/// The dots another radar paints, in arcs that move from turn to turn; less
/// of them the higher interference rejection is set (0 to 3)
pub(super) fn other_radar(spoke: u16, pixel: usize, rotation: u32, rejection: u8) -> u8 {
    let share = [0.8, 0.4, 0.15, 0.0][usize::from(rejection.min(3))];
    let arm = (usize::from(spoke) * 3 + pixel / 4 + rotation as usize * 41) % 211;
    let lit = arm < 3
        && pixel % 6 < 3
        && lattice(
            i64::from(spoke),
            pixel as i64,
            OTHER_RADAR_SEED ^ u64::from(rotation),
        ) < share;
    if lit { 11 } else { 0 }
}

/// Where the ray from our boat along (sin, cos) goes into and out of an
/// outline given in local meters: the two nearest crossings
pub(super) fn land_span(outline: &[(f64, f64)], sin_b: f64, cos_b: f64) -> Option<(f64, f64)> {
    let mut hits = Vec::new();
    let pairs = outline.iter().zip(outline.iter().cycle().skip(1));
    for (&(ax, ay), &(bx, by)) in pairs {
        let (dx, dy) = (bx - ax, by - ay);
        let det = dx * cos_b - dy * sin_b;
        if det.abs() < 1e-9 {
            continue;
        }
        // on the ray at `r`, on the edge at `u`
        let u = (ay * sin_b - ax * cos_b) / det;
        let r = (dx * ay - dy * ax) / det;
        if (0.0..1.0).contains(&u) && r > 0.0 {
            hits.push(r);
        }
    }
    hits.sort_by(f64::total_cmp);
    let enter = *hits.first()?;
    let leave = hits.get(1).copied().unwrap_or(enter + LAND_SEEN);
    Some((enter, leave.min(enter + LAND_SEEN)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_scene_is_read_and_a_null_is_none() {
        let scene = parse(&json!({
            "boats": [[52.0, 5.0, 90.0, 2.0, 6.0, 15, 0, 1], [1.0]],
            "land": [{"outline": [[52.0, 5.0], [52.1, 5.0], [52.1, 5.1]], "strength": 12}],
            "rain": [[52.0, 5.0, 0.0, 1.0, 300.0]],
            "sea": 0.6, "interference": true, "sector": [264.0, 277.0]
        }))
        .unwrap();
        assert_eq!(scene.sector, Some([264.0, 277.0]));
        assert_eq!(scene.boats.len(), 1);
        assert!(scene.boats[0].flickers && !scene.boats[0].blocks);
        // the course comes in degrees
        assert!((scene.boats[0].course - std::f64::consts::FRAC_PI_2).abs() < 1e-9);
        assert_eq!((scene.land[0].1, scene.sea), (12, Some(0.6)));
        // the marks stay only when the scene asks for them
        assert!(!scene.marks);
        assert!(parse(&json!({"marks": true})).unwrap().marks);
        assert!(parse(&Value::Null).is_none());
    }

    #[test]
    fn land_is_seen_from_its_near_edge_and_not_endlessly() {
        // a pier 10 m deep, 100 m north
        let pier = [(-50.0, 100.0), (50.0, 100.0), (50.0, 110.0), (-50.0, 110.0)];
        let (enter, leave) = land_span(&pier, 0.0, 1.0).unwrap();
        assert!((enter - 100.0).abs() < 1e-6 && (leave - 110.0).abs() < 1e-6);
        assert!(land_span(&pier, 0.0, -1.0).is_none());
        let shore = [
            (-500.0, 300.0),
            (500.0, 300.0),
            (500.0, 2000.0),
            (-500.0, 2000.0),
        ];
        let (enter, leave) = land_span(&shore, 0.0, 1.0).unwrap();
        assert!((leave - enter - LAND_SEEN).abs() < 1e-6);
    }

    #[test]
    fn interference_rejection_takes_the_other_radar_away() {
        let lit = |level| {
            (0..2048u16)
                .flat_map(|s| (0..512).map(move |p| (s, p)))
                .filter(|&(s, p)| other_radar(s, p, 1, level) > 0)
                .count()
        };
        assert!(lit(0) > lit(2) && lit(2) > 0 && lit(3) == 0);
    }
}
