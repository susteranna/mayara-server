//! With `--emulator-one-model` only the radar picked exists: the others take no
//! processor time and no memory. The radar page picks, one radar or another one
//! for its second picture; a program that needs a model to stay (the radar
//! simulator's core) holds it beside the picked ones.

use std::sync::OnceLock;

use serde::Serialize;
use tokio::sync::watch;

use super::model::EmulatedModel;

/// What is offered, picked and held
#[derive(Clone)]
pub(super) struct Choice {
    pub offered: Vec<EmulatedModel>,
    pub selected: EmulatedModel,
    /// The radar of a second picture, where it is not the same
    pub beside: Option<EmulatedModel>,
    pub held: Option<EmulatedModel>,
    /// How often a factory reset was asked, and of which radar the last time
    pub resets: u32,
    pub reset: Option<EmulatedModel>,
    /// How often radars were made new, and which the last time
    pub renewals: u32,
    pub renewed: Vec<EmulatedModel>,
    /// When that was, in milliseconds since 1970; 0 for not since the start
    pub made_new: u64,
}

impl Choice {
    /// The models that exist, the one that moves the boat first: the held one,
    /// which stays through every pick
    pub(super) fn active(&self) -> Vec<EmulatedModel> {
        let mut active: Vec<_> = self.held.into_iter().collect();
        for model in std::iter::once(self.selected).chain(self.beside) {
            if !active.contains(&model) {
                active.push(model);
            }
        }
        active
    }

    fn offered(&self, name: &str) -> Option<EmulatedModel> {
        self.offered.iter().copied().find(|m| m.name() == name)
    }

    /// One model, or two for two pictures; nothing changes when one of them is
    /// not offered
    fn pick(&mut self, name: &str, beside: Option<&str>) -> bool {
        let Some(selected) = self.offered(name) else {
            return false;
        };
        let second = beside.map(|name| self.offered(name));
        if second == Some(None) {
            return false;
        }
        self.selected = selected;
        self.beside = second.flatten().filter(|model| *model != selected);
        true
    }

    /// Radars there or not, offered or not: what an earlier start kept counts
    /// too. Nothing changes when one of them does not exist
    fn renew(&mut self, names: &[&str]) -> bool {
        let models: Option<Vec<_>> = names.iter().map(|n| EmulatedModel::named(n)).collect();
        let Some(models) = models.filter(|models| !models.is_empty()) else {
            return false;
        };
        self.renewals += 1;
        // later than the last one, also within a millisecond or after a clock set back
        self.made_new = now_ms().max(self.made_new + 1);
        self.renewed = models;
        true
    }

    fn hold(&mut self, name: Option<&str>) -> bool {
        match name {
            None => self.held = None,
            Some(name) => match self.offered(name) {
                Some(model) => self.held = Some(model),
                None => return false,
            },
        }
        true
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

static CHOICE: OnceLock<watch::Sender<Choice>> = OnceLock::new();

/// Start with the first of the models offered
pub(super) fn start(offered: Vec<EmulatedModel>) -> Option<watch::Receiver<Choice>> {
    let selected = *offered.first()?;
    let sender = CHOICE.get_or_init(|| {
        watch::Sender::new(Choice {
            offered,
            selected,
            beside: None,
            held: None,
            resets: 0,
            reset: None,
            renewals: 0,
            renewed: Vec::new(),
            made_new: 0,
        })
    });
    Some(sender.subscribe())
}

#[derive(Serialize)]
pub struct Offer {
    pub model: String,
    /// The last figures of the serial number, as the radar's name has them
    pub serial: &'static str,
    /// "A" and "B", or none for a radar with one range
    pub ranges: &'static [&'static str],
}

#[derive(Serialize)]
pub struct State {
    pub selected: String,
    pub beside: Option<String>,
    pub held: Option<String>,
    pub resets: u32,
    /// When the radars were last made new: a page that kept settings from before
    /// that starts again without them
    #[serde(rename = "madeNew")]
    pub made_new: u64,
    pub models: Vec<Offer>,
}

/// The last figures of a radar's serial number, which its key has too
pub(super) fn serial_end(model: EmulatedModel) -> &'static str {
    let serial = model.serial_no();
    &serial[serial.len() - 4..]
}

/// None unless the emulator runs one model at a time
pub fn state() -> Option<State> {
    let choice = CHOICE.get()?.borrow().clone();
    Some(State {
        selected: choice.selected.name(),
        beside: choice.beside.map(EmulatedModel::name),
        held: choice.held.map(EmulatedModel::name),
        resets: choice.resets,
        made_new: choice.made_new,
        models: choice
            .offered
            .iter()
            .map(|m| Offer {
                model: m.name(),
                serial: serial_end(*m),
                ranges: m.dual_ranges(),
            })
            .collect(),
    })
}

fn change(act: impl FnOnce(&mut Choice) -> bool) -> bool {
    let Some(sender) = CHOICE.get() else {
        return false;
    };
    let mut known = false;
    sender.send_if_modified(|choice| {
        let before = choice.active();
        let was = (choice.selected, choice.beside);
        let made = (choice.resets, choice.renewals);
        known = act(choice);
        was != (choice.selected, choice.beside)
            || before != choice.active()
            || made != (choice.resets, choice.renewals)
    });
    known
}

/// Pick a model, and one for a second picture; false when one is not offered
pub fn select(name: &str, beside: Option<&str>) -> bool {
    change(|choice| choice.pick(name, beside))
}

/// Put a radar back to its factory settings: its "Restore defaults"
pub(super) fn reset(name: &str) {
    change(|choice| match choice.offered(name) {
        Some(model) => {
            choice.resets += 1;
            choice.reset = Some(model);
            true
        }
        None => false,
    });
}

/// Make radars as new, how they are mounted included, which a factory reset
/// leaves; false when one does not exist
pub fn renew(names: &[&str]) -> bool {
    change(|choice| choice.renew(names))
}

/// Keep a model there whatever is picked, or with `None` no longer
pub fn hold(name: Option<&str>) -> bool {
    change(|choice| choice.hold(name))
}

#[cfg(test)]
mod tests {
    use clap::Parser;

    use super::*;
    use crate::Cli;

    fn choice() -> Choice {
        let args = Cli::parse_from([
            "mayara-server",
            "--emulator",
            "--emulator-model",
            "HALO20+,BR24,3G",
        ]);
        let offered = EmulatedModel::from_args(&args);
        Choice {
            selected: offered[0],
            offered,
            beside: None,
            held: None,
            resets: 0,
            reset: None,
            renewals: 0,
            renewed: Vec::new(),
            made_new: 0,
        }
    }

    fn names(choice: &Choice) -> Vec<String> {
        choice
            .active()
            .into_iter()
            .map(EmulatedModel::name)
            .collect()
    }

    #[test]
    fn only_the_picked_model_is_there() {
        let mut c = choice();
        assert_eq!(names(&c), ["HALO20+"]);
        assert!(c.pick("BR24", None));
        assert_eq!(names(&c), ["BR24"]);
        assert!(!c.pick("4G", None), "not offered");
    }

    #[test]
    fn two_pictures_have_a_radar_each() {
        let mut c = choice();
        assert!(c.pick("BR24", Some("HALO20+")));
        assert_eq!(names(&c), ["BR24", "HALO20+"]);
        assert!(!c.pick("3G", Some("4G")), "the second is not offered");
        assert_eq!(names(&c), ["BR24", "HALO20+"], "nothing changed");
        assert!(c.hold(Some("3G")));
        assert_eq!(names(&c), ["3G", "BR24", "HALO20+"]);
        assert!(c.pick("BR24", Some("BR24")));
        assert_eq!(names(&c), ["3G", "BR24"], "twice the same is one radar");
        assert!(c.pick("BR24", Some("HALO20+")) && c.pick("BR24", None));
        assert_eq!(names(&c), ["3G", "BR24"], "one picked ends the second");
    }

    #[test]
    fn radars_are_made_new_together_or_not_at_all() {
        let mut c = choice();
        assert!(!c.renew(&["HALO20+", "5G"]), "no such radar");
        assert!(!c.renew(&[]));
        assert_eq!((c.renewals, c.renewed.len(), c.made_new), (0, 0, 0));
        assert!(c.renew(&["HALO20+", "4G"]), "4G is not even offered");
        assert_eq!((c.renewals, c.renewed.len()), (1, 2));
        let first = c.made_new;
        assert!(first > 0);
        assert!(
            c.renew(&["4G"]) && c.made_new > first,
            "a page sees each one"
        );
        assert_eq!(names(&c), ["HALO20+"]);
    }

    #[test]
    fn a_held_model_stays_beside_the_picked_one() {
        let mut c = choice();
        assert!(c.hold(Some("HALO20+")));
        c.pick("BR24", None);
        assert_eq!(names(&c), ["HALO20+", "BR24"]);
        c.hold(None);
        assert_eq!(names(&c), ["BR24"]);
    }
}
