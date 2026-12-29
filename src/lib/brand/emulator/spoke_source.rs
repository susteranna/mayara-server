//! Spokes drawn by another program on this computer (`--emulator-spoke-source`).
//!
//! The emulator keeps the antenna, the controls and the boat, and asks that
//! program what the antenna sees: one line of JSON, answered by one line of
//! JSON and the samples, spoke after spoke.
//!
//! ```json
//! {"model": "HALO20+", "range": 926, "first": 0, "count": 32, "step": 1, "turn": 7, "controls": {}}
//! {"reach": 1592, "heading": 512, "count": 32, "samples": 1024, "approaching": 17, "receding": 18}
//! ```
//!
//! A radar with AutoTrack gets the ships it follows as `targets` in the first
//! answer of every turn; its question carries what was asked of them:
//! `"stop": [3]` (running numbers) and `"watch": [450.0, 1.57]` (meters, and
//! radians from the bow).
//!
//! `controls` is what the REST API answers for this radar. A program that does
//! not draw this model answers `{"error": "..."}`. Whenever there is no
//! answer the emulator draws the spokes itself.

use std::net::SocketAddr;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::time::{Instant, timeout};

use super::EMULATOR_SPOKE_LEN;
use super::tracked::{self, Request};
use crate::radar::settings::{BareControlValue, SharedControls};
use crate::radar::spoke::GenericSpoke;

/// An answer that takes longer would hold up the antenna
const PATIENCE: Duration = Duration::from_millis(250);
/// Between two attempts to reach a program that is not there
const RETRY: Duration = Duration::from_secs(2);
const STRONGEST: u8 = 15;

/// Which spokes, on the antenna's own count
#[derive(Clone, Copy)]
pub(super) struct Batch {
    pub(super) range: u32,
    pub(super) first: u16,
    pub(super) count: usize,
    pub(super) step: u16,
    pub(super) turn: u32,
}

/// Spokes as the other program drew them
pub(super) struct Drawn {
    /// How far a spoke reaches, in meters
    pub(super) reach: u32,
    /// The heading they were drawn with, if it knows one
    pub(super) heading: Option<u16>,
    pub(super) spokes: std::vec::IntoIter<GenericSpoke>,
    /// The ships the radar follows, once a turn
    pub(super) targets: Option<Vec<Value>>,
}

#[derive(Deserialize)]
struct Answer {
    reach: u32,
    heading: Option<u16>,
    count: usize,
    samples: usize,
    approaching: u8,
    receding: u8,
    targets: Option<Vec<Value>>,
}

enum Failure {
    /// It does not draw this radar, and will not later either
    Refused(String),
    Lost(String),
}

impl<E: std::error::Error> From<E> for Failure {
    fn from(e: E) -> Self {
        Failure::Lost(e.to_string())
    }
}

pub(super) struct SpokeSource {
    addr: SocketAddr,
    /// The radar the spokes are for: its name in the log, and its model
    key: String,
    model: String,
    connection: Option<BufReader<TcpStream>>,
    not_before: Option<Instant>,
    refused: bool,
    /// Whether the last batch came from there, for the log
    draws: Option<bool>,
}

impl SpokeSource {
    pub(super) fn new(addr: SocketAddr, key: String, model: String) -> Self {
        SpokeSource {
            addr,
            key,
            model,
            connection: None,
            not_before: None,
            refused: false,
            draws: None,
        }
    }

    /// The spokes of `batch`, or `None` when the emulator has to draw them.
    /// `colors` are the legend's approaching and receding values.
    pub(super) async fn ask(
        &mut self,
        batch: Batch,
        controls: &SharedControls,
        colors: (Option<u8>, Option<u8>),
    ) -> Option<Drawn> {
        if self.refused || self.not_before.is_some_and(|t| Instant::now() < t) {
            return None;
        }
        let question = self.question(batch, controls);
        // A program that was started again closed the connection: try a fresh one
        let had_connection = self.connection.is_some();
        let mut result = self.try_once(&question, batch, colors).await;
        if had_connection && matches!(result, Err(Failure::Lost(_))) {
            result = self.try_once(&question, batch, colors).await;
        }
        let (drawn, why) = match result {
            Ok(drawn) => (Some(drawn), String::new()),
            Err(Failure::Refused(why)) => {
                self.refused = true;
                (None, why)
            }
            Err(Failure::Lost(why)) => {
                self.not_before = Some(Instant::now() + RETRY);
                (None, why)
            }
        };
        if self.draws != Some(drawn.is_some()) {
            self.draws = Some(drawn.is_some());
            if drawn.is_some() {
                log::info!("{}: spokes come from {}", self.key, self.addr);
            } else {
                log::warn!(
                    "{}: no spokes from {} ({why}), the emulator draws its own",
                    self.key,
                    self.addr
                );
            }
        }
        drawn
    }

    fn question(&self, batch: Batch, controls: &SharedControls) -> String {
        let controls: serde_json::Map<String, Value> = controls
            .get_radar_control_values()
            .into_iter()
            .filter_map(|rcv| {
                let id = rcv.control_id?.to_string();
                Some((id, serde_json::to_value(BareControlValue::from(rcv)).ok()?))
            })
            .collect();
        let mut question = json!({
            "model": self.model,
            "range": batch.range,
            "first": batch.first,
            "count": batch.count,
            "step": batch.step,
            "turn": batch.turn,
            "controls": controls,
        });
        let mut stop = Vec::new();
        for asked in tracked::take_asked(&self.key) {
            match asked {
                Request::Stop(place) => stop.push(place),
                Request::Watch(distance, angle) => question["watch"] = json!([distance, angle]),
            }
        }
        if !stop.is_empty() {
            question["stop"] = json!(stop);
        }
        let mut line = question.to_string();
        line.push('\n');
        line
    }

    async fn try_once(
        &mut self,
        question: &str,
        batch: Batch,
        colors: (Option<u8>, Option<u8>),
    ) -> Result<Drawn, Failure> {
        // Taken out while in use: half an answer must never be read as the next
        let kept = self.connection.take();
        let (connection, drawn) = timeout(PATIENCE, async {
            let mut connection = match kept {
                Some(connection) => connection,
                None => {
                    let stream = TcpStream::connect(self.addr).await?;
                    stream.set_nodelay(true)?;
                    BufReader::new(stream)
                }
            };
            connection.write_all(question.as_bytes()).await?;
            let drawn = read_answer(&mut connection, batch.count, colors).await?;
            Ok::<_, Failure>((connection, drawn))
        })
        .await??;
        self.connection = Some(connection);
        Ok(drawn)
    }
}

async fn read_answer(
    from: &mut BufReader<TcpStream>,
    count: usize,
    colors: (Option<u8>, Option<u8>),
) -> Result<Drawn, Failure> {
    let mut line = String::new();
    if from.read_line(&mut line).await? == 0 {
        return Err(Failure::Lost("connection closed".into()));
    }
    let answer: Value = serde_json::from_str(&line)?;
    if let Some(why) = answer["error"].as_str() {
        return Err(Failure::Refused(why.into()));
    }
    let answer: Answer = serde_json::from_value(answer)?;
    if answer.count != count || answer.samples != EMULATOR_SPOKE_LEN {
        return Err(Failure::Refused(format!(
            "{} spokes of {} samples",
            answer.count, answer.samples
        )));
    }
    let mut samples = vec![0; count * EMULATOR_SPOKE_LEN];
    from.read_exact(&mut samples).await?;
    let (approaching, receding) = colors;
    for sample in &mut samples {
        *sample = match *sample {
            s if s <= STRONGEST => s,
            s if s == answer.approaching => approaching.unwrap_or(STRONGEST),
            s if s == answer.receding => receding.unwrap_or(STRONGEST),
            _ => 0,
        };
    }
    let spokes: Vec<GenericSpoke> = samples
        .as_chunks::<EMULATOR_SPOKE_LEN>()
        .0
        .iter()
        .map(|spoke| spoke.to_vec())
        .collect();
    Ok(Drawn {
        reach: answer.reach,
        heading: answer.heading,
        spokes: spokes.into_iter(),
        targets: answer.targets,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    const BATCH: Batch = Batch {
        range: 926,
        first: 64,
        count: 2,
        step: 1,
        turn: 3,
    };

    fn controls() -> SharedControls {
        let args = <crate::Cli as clap::Parser>::parse_from(["mayara-server"]);
        super::super::settings::new("emu1".into(), tokio::sync::broadcast::channel(1).0, &args)
    }

    /// Answers `answers` one after the other, each on a connection of its own,
    /// and hands back the questions
    async fn program(answers: Vec<Vec<u8>>) -> (SocketAddr, tokio::task::JoinHandle<Vec<Value>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let mut questions = Vec::new();
            for answer in answers {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                questions.push(serde_json::from_str(&line).unwrap());
                stream.write_all(&answer).await.unwrap();
            }
            questions
        });
        (addr, task)
    }

    fn answer(first_samples: &[u8]) -> Vec<u8> {
        let mut bytes = json!({
            "reach": 1592, "heading": 512, "count": 2, "samples": EMULATOR_SPOKE_LEN,
            "approaching": 17, "receding": 18,
        })
        .to_string()
        .into_bytes();
        bytes.push(b'\n');
        let mut samples = vec![0; 2 * EMULATOR_SPOKE_LEN];
        samples[..first_samples.len()].copy_from_slice(first_samples);
        bytes.extend(samples);
        bytes
    }

    fn source(addr: SocketAddr) -> SpokeSource {
        SpokeSource::new(addr, "emu1".into(), "HALO20+".into())
    }

    #[tokio::test]
    async fn spokes_come_with_their_reach_and_in_the_colors_of_the_legend() {
        let (addr, task) = program(vec![answer(&[0, 15, 17, 18, 99])]).await;
        let drawn = source(addr)
            .ask(BATCH, &controls(), (Some(20), None))
            .await
            .expect("spokes");
        assert_eq!((drawn.reach, drawn.heading), (1592, Some(512)));
        let spokes: Vec<_> = drawn.spokes.collect();
        assert_eq!(spokes.len(), 2);
        assert_eq!(spokes[0][..5], [0, 15, 20, STRONGEST, 0]);
        let asked = &task.await.unwrap()[0];
        assert_eq!(asked["model"], "HALO20+");
        assert_eq!(
            (&asked["range"], &asked["first"]),
            (&json!(926), &json!(64))
        );
        assert!(asked["controls"]["gain"].is_object());
    }

    #[tokio::test]
    async fn the_ships_it_follows_come_with_the_first_spokes_of_a_turn() {
        let radar = "emu-source-1";
        tracked::offer(radar);
        tracked::set(radar, Vec::new());
        tracked::ask(radar, Request::Stop(3));
        tracked::ask(radar, Request::Watch(450., 1.5));
        let mut with_ships = br#"{"reach": 1592, "heading": 512, "count": 2, "samples": 1024, "approaching": 17, "receding": 18, "targets": [{"place": 4}]}"#.to_vec();
        with_ships.push(b'\n');
        with_ships.extend(vec![0; 2 * EMULATOR_SPOKE_LEN]);
        let (addr, task) = program(vec![with_ships, answer(&[1])]).await;
        let mut source = SpokeSource::new(addr, radar.into(), "HALO20+".into());
        let drawn = source.ask(BATCH, &controls(), (None, None)).await.unwrap();
        assert_eq!(drawn.targets, Some(vec![json!({"place": 4})]));
        let drawn = source.ask(BATCH, &controls(), (None, None)).await.unwrap();
        assert_eq!(drawn.targets, None);
        let asked = task.await.unwrap();
        assert_eq!(asked[0]["stop"], json!([3]));
        assert_eq!(asked[0]["watch"], json!([450., 1.5]));
        assert!(asked[1]["stop"].is_null(), "asked once");
    }

    #[tokio::test]
    async fn a_program_that_was_started_again_is_found_again() {
        let (addr, task) = program(vec![answer(&[1]), answer(&[2])]).await;
        let mut source = source(addr);
        for _ in 0..2 {
            assert!(source.ask(BATCH, &controls(), (None, None)).await.is_some());
        }
        assert_eq!(task.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn without_an_answer_the_emulator_draws() {
        // nobody listens there
        let gone = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = gone.local_addr().unwrap();
        drop(gone);
        let mut away = source(addr);
        assert!(away.ask(BATCH, &controls(), (None, None)).await.is_none());
        assert!(away.not_before.is_some() && !away.refused);

        let (addr, _task) = program(vec![b"{\"error\": \"not this model\"}\n".to_vec()]).await;
        let mut other = source(addr);
        assert!(other.ask(BATCH, &controls(), (None, None)).await.is_none());
        assert!(other.refused);
    }
}
