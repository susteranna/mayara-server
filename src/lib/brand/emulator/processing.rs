//! What a radar's picture settings make of a spoke: the rejections, target
//! separation, expansion and boost, side lobe suppression and rain control.
//!
//! The artefacts are approximations, made so that each setting has a visible
//! effect; they are not measured on a radar. At the starting settings of
//! [`Processing::default`] the picture shows none of them. Interference shows
//! only while a scene says there is some, whatever the rejection is set to.

use super::coast_echo::lattice;
use crate::radar::settings::{ControlId, SharedControls};

/// Rain control at its highest takes this many steps off every echo. A 4G at
/// 100 was seen to lose every echo, a HALO20+ only its weak ones.
const RAIN_CUT: f64 = 9.0;
const RAIN_CUT_4G: f64 = 15.0;
const RAIN_CUT_HALO: f64 = 6.0;
/// A 4G's sea clutter Offshore clears more than Harbour: it drops echoes
/// weaker than the first figure close in, and than the second further out
const OFFSHORE_CUT: [u8; 2] = [9, 4];
/// Close in: this many pixels from the boat
const OFFSHORE_NEAR: usize = 340;
/// Interference in a scene, rejection off and low: one spoke in so many carries
/// dashes
const INTERFERENCE_EVERY: [u16; 2] = [64, 256];
const INTERFERENCE_STRENGTH: u8 = 9;
/// Local interference, from the boat's own electronics: dots close in
const LOCAL_PIXELS: usize = 340;
const LOCAL_SHARE: f64 = 0.012;
const LOCAL_STRENGTH: u8 = 6;
/// The receiver's faint noise that noise rejection takes away
const NOISE_SHARE: f64 = 0.02;
const NOISE_STRENGTH: u8 = 3;
/// Noise rejection high also drops echoes weaker than this
const WEAK: u8 = 5;
/// Target separation off and low smear an echo this many pixels outward;
/// high trims this many from its start
const SMEAR: [usize; 2] = [10, 5];
const TRIM: usize = 2;
/// Target boost low and high: steps of strength, and pixels of smear
const BOOST: [(u8, usize); 2] = [(3, 2), (6, 4)];
const MAX_STRENGTH: u8 = 15;

/// Side lobes reach this many beam widths to either side
pub(super) const SIDE_LOBE_BEAMS: f64 = 14.0;
/// Target expansion widens the beam by this factor for each of its steps
pub(super) fn expansion_beams(level: u8) -> f64 {
    1.0 + 0.75 * f64::from(level.min(3))
}

const LOCAL_SEED: u64 = 0xc1a7_0010;
const NOISE_SEED: u64 = 0xc1a7_0011;

/// What a HALO's mode sets: noise rejection, target expansion, target
/// separation and scan speed, as a HALO20+ reports them. Custom (0) sets
/// nothing. No mode sets or locks interference rejection.
pub(super) fn halo_preset(mode: i32) -> Option<ModeSettings> {
    let [noise, expansion, separation, scan] = match mode {
        1 => [2, 1, 2, 3], // Harbor
        2 => [3, 2, 1, 1], // Offshore
        4 => [2, 0, 0, 0], // Weather
        5 => [3, 0, 0, 0], // Bird
        _ => return None,
    };
    Some([
        (ControlId::NoiseRejection, noise),
        (ControlId::TargetExpansion, expansion),
        (ControlId::TargetSeparation, separation),
        (ControlId::ScanSpeed, scan),
    ])
}

/// The settings a HALO's mode decides, each with its value
pub(super) type ModeSettings = [(ControlId, u8); 4];

/// What Custom had for the settings a mode decides, kept while another mode
/// is on: a real HALO20+ has its own values back on return to Custom (read
/// 2026-12-12 and 2026-12-15).
#[derive(Debug, Default)]
pub(super) struct CustomSettings(Option<ModeSettings>);

impl CustomSettings {
    /// Go to `mode`: what its settings become, `None` where they stay.
    /// `now` reads a setting as it is.
    pub(super) fn enter(
        &mut self,
        mode: i32,
        now: impl Fn(ControlId) -> u8,
    ) -> Option<ModeSettings> {
        let Some(preset) = halo_preset(mode) else {
            return self.0.take();
        };
        self.0
            .get_or_insert_with(|| preset.map(|(id, _)| (id, now(id))));
        Some(preset)
    }

    /// Whether the mode that is on decides this setting
    pub(super) fn decided_by_mode(&self, id: ControlId) -> bool {
        self.0
            .is_some_and(|kept| kept.iter().any(|(k, _)| *k == id))
    }
}

/// The settings of one range, in the steps its controls offer
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Processing {
    pub interference: u8,
    pub local_interference: u8,
    pub noise: u8,
    pub separation: u8,
    pub expansion: u8,
    pub boost: u8,
    /// How much of the side lobes shows, 0 to 1
    pub side_lobes: f64,
    /// Side lobe suppression is on auto
    pub side_lobes_auto: bool,
    /// Rain control, 0 to 100
    pub rain: f64,
    /// Steps rain control takes off at 100
    pub rain_cut: f64,
    /// A 4G's sea clutter on Offshore
    pub offshore: bool,
}

impl Default for Processing {
    fn default() -> Self {
        Processing {
            interference: 2,
            local_interference: 1,
            noise: 1,
            separation: 2,
            expansion: 0,
            boost: 0,
            side_lobes: 0.0,
            side_lobes_auto: true,
            rain: 0.0,
            rain_cut: RAIN_CUT,
            offshore: false,
        }
    }
}

impl Processing {
    /// The settings as the controls now have them; one without a value keeps
    /// its default
    pub(super) fn read(controls: &SharedControls) -> Self {
        let mut p = Processing::default();
        let step = |id: ControlId, held: &mut u8| {
            if let Some(v) = controls.get(&id).and_then(|c| c.value) {
                *held = v as u8;
            }
        };
        step(ControlId::InterferenceRejection, &mut p.interference);
        step(
            ControlId::LocalInterferenceRejection,
            &mut p.local_interference,
        );
        step(ControlId::NoiseRejection, &mut p.noise);
        step(ControlId::TargetSeparation, &mut p.separation);
        step(ControlId::TargetExpansion, &mut p.expansion);
        step(ControlId::TargetBoost, &mut p.boost);
        if let Some(c) = controls.get(&ControlId::SideLobeSuppression) {
            p.side_lobes_auto = c.auto == Some(true);
        }
        if let Some(c) = controls.get(&ControlId::SideLobeSuppression)
            && c.auto != Some(true)
            && let Some(v) = c.value
        {
            p.side_lobes = (1.0 - v / 100.0).clamp(0.0, 1.0);
        }
        if let Some(c) = controls.get(&ControlId::Rain) {
            p.rain = c.value.unwrap_or(0.0);
        }
        // only a HALO has modes
        let halo = controls.get(&ControlId::Mode).is_some();
        p.rain_cut = if halo { RAIN_CUT_HALO } else { RAIN_CUT_4G };
        // a 4G keeps Harbour (0) or Offshore (1) as its sea control's offset
        if !halo && let Some(c) = controls.get(&ControlId::Sea) {
            p.offshore = c.auto == Some(true) && c.auto_value.is_some_and(|v| v >= 1.0);
        }
        p
    }

    /// The strength a side lobe's return shows at, 0 where it is suppressed
    pub(super) fn side_lobe_strength(&self) -> u8 {
        (self.side_lobes * 5.0).round() as u8
    }

    /// Work on the echoes of spoke `spoke` in rotation `rotation`; `interfered`
    /// while the scene has interference for the rejection to take away
    pub(super) fn apply(&self, pixels: &mut [u8], spoke: u16, rotation: u32, interfered: bool) {
        let rain = (self.rain / 100.0 * self.rain_cut).floor() as u8;
        if rain > 0 {
            for p in pixels.iter_mut() {
                *p = p.saturating_sub(rain);
            }
        }
        if self.offshore {
            for (i, p) in pixels.iter_mut().enumerate() {
                if *p < OFFSHORE_CUT[usize::from(i >= OFFSHORE_NEAR)] {
                    *p = 0;
                }
            }
        }
        match self.separation {
            0 | 1 => smear(pixels, SMEAR[self.separation as usize]),
            3 => trim(pixels, TRIM),
            _ => {}
        }
        if let Some(&(lift, reach)) = (self.boost as usize)
            .checked_sub(1)
            .and_then(|i| BOOST.get(i))
        {
            smear(pixels, reach);
            for p in pixels.iter_mut().filter(|p| **p > 0) {
                *p = (*p + lift).min(MAX_STRENGTH);
            }
        }
        if self.noise >= 2 {
            for p in pixels.iter_mut().filter(|p| **p < WEAK) {
                *p = 0;
            }
        }
        let turned = spoke.wrapping_add((rotation as u16).wrapping_mul(13));
        let dashed = interfered
            && INTERFERENCE_EVERY
                .get(self.interference as usize)
                .is_some_and(|every| turned % every < 2);
        for (i, p) in pixels.iter_mut().enumerate() {
            let chance = |seed: u64| lattice(spoke as i64, i as i64, seed ^ rotation as u64);
            if dashed && (i / 8) % 3 == 0 {
                *p = (*p).max(INTERFERENCE_STRENGTH);
            }
            if self.local_interference == 0 && i < LOCAL_PIXELS && chance(LOCAL_SEED) < LOCAL_SHARE
            {
                *p = (*p).max(LOCAL_STRENGTH);
            }
            if self.noise == 0 && chance(NOISE_SEED) < NOISE_SHARE {
                *p = (*p).max(NOISE_STRENGTH);
            }
        }
    }
}

/// Each echo reaches `reach` pixels further out
fn smear(pixels: &mut [u8], reach: usize) {
    let before = pixels.to_vec();
    for (i, p) in pixels.iter_mut().enumerate() {
        let from = i.saturating_sub(reach);
        *p = before
            .get(from..=i)
            .and_then(|w| w.iter().copied().max())
            .unwrap_or(0);
    }
}

/// Each echo starts `reach` pixels later
fn trim(pixels: &mut [u8], reach: usize) {
    let before = pixels.to_vec();
    for (i, p) in pixels.iter_mut().enumerate() {
        let from = i.saturating_sub(reach);
        *p = before
            .get(from..=i)
            .and_then(|w| w.iter().copied().min())
            .unwrap_or(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As read from a HALO20+: Custom has its own values again after any
    /// mode, also when one mode follows another
    #[test]
    fn custom_has_its_own_settings_again_after_a_mode() {
        let own = halo_preset(1).unwrap().map(|(id, _)| match id {
            ControlId::ScanSpeed => (id, 3),
            _ => (id, 1),
        });
        let mut custom = CustomSettings::default();
        let mut now = own;
        for mode in [1, 2, 4, 5, 0] {
            let read = now;
            let of = |id| read.iter().find(|(k, _)| *k == id).unwrap().1;
            now = custom.enter(mode, of).unwrap();
            assert_eq!(now, halo_preset(mode).unwrap_or(own), "mode {mode}");
            assert_eq!(custom.decided_by_mode(ControlId::ScanSpeed), mode != 0);
        }
        assert!(!custom.decided_by_mode(ControlId::SeaState));
        assert_eq!(custom.enter(0, |_| 9), None, "Custom to Custom");
    }

    /// An empty spoke with one echo of strength 8 at pixels 400 to 409
    fn spoke() -> Vec<u8> {
        let mut s = vec![0; 1024];
        s[400..410].fill(8);
        s
    }

    fn shown(p: Processing, at: u16) -> Vec<u8> {
        let mut s = spoke();
        p.apply(&mut s, at, 0, true);
        s
    }

    fn lit(s: &[u8]) -> usize {
        s.iter().filter(|p| **p > 0).count()
    }

    fn with(change: impl FnOnce(&mut Processing)) -> Processing {
        let mut p = Processing::default();
        change(&mut p);
        p
    }

    /// Over a whole turn, the pixels lit outside the echo
    fn artefacts(p: Processing) -> usize {
        (0..2048).map(|at| lit(&shown(p, at)) - 10).sum()
    }

    #[test]
    fn the_starting_settings_leave_a_spoke_as_it_is() {
        assert_eq!(artefacts(Processing::default()), 0);
        assert_eq!(shown(Processing::default(), 0), spoke());
    }

    /// A clean picture stays clean with the rejection turned down: there is no
    /// other radar unless a scene says so
    #[test]
    fn without_interference_no_dashes_appear_whatever_the_rejection() {
        for level in 0..=3 {
            let p = with(|p| p.interference = level);
            for at in 0..2048 {
                let mut s = spoke();
                p.apply(&mut s, at, 0, false);
                assert_eq!(s, spoke(), "rejection {level}, spoke {at}");
            }
        }
    }

    #[test]
    fn each_rejection_turned_down_lets_its_artefact_in() {
        let off = artefacts(with(|p| p.interference = 0));
        assert!(off > artefacts(with(|p| p.interference = 1)) && off > 1000);
        assert!(artefacts(with(|p| p.local_interference = 0)) > 1000);
        assert!(artefacts(with(|p| p.noise = 0)) > 1000);
    }

    #[test]
    fn noise_rejection_high_drops_weak_echoes() {
        let mut s = vec![4, 5];
        with(|p| p.noise = 2).apply(&mut s, 0, 0, false);
        assert_eq!(s, [0, 5]);
    }

    #[test]
    fn target_separation_smears_when_low_and_trims_when_high() {
        assert_eq!(lit(&shown(with(|p| p.separation = 0), 0)), 20);
        assert_eq!(lit(&shown(with(|p| p.separation = 1), 0)), 15);
        assert_eq!(lit(&shown(with(|p| p.separation = 3), 0)), 8);
    }

    #[test]
    fn target_boost_makes_echoes_stronger_and_longer() {
        let s = shown(with(|p| p.boost = 2), 0);
        assert_eq!((s[405], lit(&s)), (14, 14));
    }

    #[test]
    fn offshore_clears_weak_echoes_and_most_close_in() {
        let mut s = vec![0; 1024];
        (s[10], s[11], s[800], s[801]) = (8, 12, 3, 8);
        with(|p| p.offshore = true).apply(&mut s, 0, 0, false);
        assert_eq!((s[10], s[11], s[800], s[801]), (0, 12, 0, 8));
    }

    #[test]
    fn each_expansion_step_is_wider() {
        assert!(expansion_beams(1) < expansion_beams(2) && expansion_beams(2) < expansion_beams(3));
    }

    #[test]
    fn rain_control_takes_strength_off_echoes() {
        assert_eq!(shown(with(|p| p.rain = 50.0), 0)[405], 4);
        assert_eq!(lit(&shown(with(|p| p.rain = 100.0), 0)), 0);
    }
}
