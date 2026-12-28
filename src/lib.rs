//! SnipFlow's timeline engine: every edit rule lives here; the browser only draws and decodes.
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const MIN_DUR: f64 = 0.1;
const UNDO_LIMIT: usize = 200;

#[derive(Clone, Copy, PartialEq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Video,
    Image,
    Text,
    Caption,
    Audio,
}

impl Kind {
    /// Videos and images share the main track, which is always packed end to end.
    fn is_main(self) -> bool {
        matches!(self, Kind::Video | Kind::Image)
    }
}

#[derive(Clone, PartialEq, Debug, Serialize)]
struct Item {
    id: u32,
    kind: Kind,
    media: u32,
    start: f64,
    /// In-point inside the source file, in seconds.
    offset: f64,
    dur: f64,
    /// Source length in seconds; 0 means it can be stretched freely (images, text).
    limit: f64,
    volume: f64,
    text: String,
    x: f64,
    y: f64,
    size: f64,
    color: String,
}

#[derive(Deserialize)]
struct Patch {
    volume: Option<f64>,
    text: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    size: Option<f64>,
    color: Option<String>,
}

#[wasm_bindgen]
#[derive(Default)]
pub struct Timeline {
    items: Vec<Item>,
    next_id: u32,
    undo: Vec<Vec<Item>>,
    redo: Vec<Vec<Item>>,
}

#[wasm_bindgen]
impl Timeline {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Timeline {
        Timeline::default()
    }

    pub fn items(&self) -> String {
        serde_json::to_string(&self.items).expect("items are plain data")
    }

    /// The main track sets the length; without one, the last item does.
    pub fn duration(&self) -> f64 {
        let end = |main: bool| {
            self.items
                .iter()
                .filter(|i| !main || i.kind.is_main())
                .map(|i| i.start + i.dur)
                .fold(0.0, f64::max)
        };
        match end(true) {
            d if d > 0.0 => d,
            _ => end(false),
        }
    }

    /// Call once before each user action so it can be undone.
    pub fn checkpoint(&mut self) {
        self.undo.push(self.items.clone());
        if self.undo.len() > UNDO_LIMIT {
            self.undo.remove(0);
        }
        self.redo.clear();
    }

    pub fn undo(&mut self) {
        while let Some(prev) = self.undo.pop() {
            if prev != self.items {
                self.redo.push(std::mem::replace(&mut self.items, prev));
                return;
            }
        }
    }

    pub fn redo(&mut self) {
        if let Some(next) = self.redo.pop() {
            self.undo.push(std::mem::replace(&mut self.items, next));
        }
    }

    pub fn add(&mut self, kind: &str, media: u32, start: f64, dur: f64, limit: f64, text: &str) -> Result<u32, JsError> {
        let kind = serde_json::from_value(kind.into())?;
        Ok(self.insert(kind, media, start, dur, limit, text))
    }

    /// Drags the left edge: the out-point stays put.
    pub fn trim_left(&mut self, id: u32, dur: f64) {
        if let Some(i) = self.get(id) {
            let mut max = f64::MAX;
            if i.limit > 0.0 {
                max = i.offset + i.dur;
            }
            if !i.kind.is_main() {
                max = max.min(i.start + i.dur);
            }
            let dur = dur.min(max).max(MIN_DUR);
            let delta = i.dur - dur;
            if i.limit > 0.0 {
                i.offset = (i.offset + delta).max(0.0);
            }
            i.start += delta;
            i.dur = dur;
            self.pack();
        }
    }

    /// Drags the right edge: the in-point stays put.
    pub fn trim_right(&mut self, id: u32, dur: f64) {
        if let Some(i) = self.get(id) {
            let max = if i.limit > 0.0 { i.limit - i.offset } else { f64::MAX };
            i.dur = dur.min(max).max(MIN_DUR);
            self.pack();
        }
    }

    /// Main-track clips reorder around `start`; everything else moves freely.
    pub fn move_to(&mut self, id: u32, start: f64) {
        let Some(pos) = self.items.iter().position(|i| i.id == id) else { return };
        if !self.items[pos].kind.is_main() {
            self.items[pos].start = start.max(0.0);
            return;
        }
        let clip = self.items.remove(pos);
        self.pack();
        let center = start + clip.dur / 2.0;
        let to = self
            .items
            .iter()
            .position(|o| o.kind.is_main() && center < o.start + o.dur / 2.0)
            .unwrap_or(self.items.len());
        self.items.insert(to, clip);
        self.pack();
    }

    pub fn split(&mut self, id: u32, t: f64) -> bool {
        let Some(pos) = self.items.iter().position(|i| i.id == id) else { return false };
        let left = &mut self.items[pos];
        let cut = t - left.start;
        if cut < MIN_DUR || left.dur - cut < MIN_DUR {
            return false;
        }
        let mut right = left.clone();
        left.dur = cut;
        right.start += cut;
        right.dur -= cut;
        if right.limit > 0.0 {
            right.offset += cut;
        }
        self.next_id += 1;
        right.id = self.next_id;
        self.items.insert(pos + 1, right);
        true
    }

    pub fn remove(&mut self, id: u32) {
        self.items.retain(|i| i.id != id);
        self.pack();
    }

    pub fn update(&mut self, id: u32, patch: &str) -> Result<(), JsError> {
        let p: Patch = serde_json::from_str(patch)?;
        if let Some(i) = self.get(id) {
            i.volume = p.volume.unwrap_or(i.volume).clamp(0.0, 1.0);
            i.x = p.x.unwrap_or(i.x).clamp(0.0, 1.0);
            i.y = p.y.unwrap_or(i.y).clamp(0.0, 1.0);
            i.size = p.size.unwrap_or(i.size).clamp(0.02, 0.4);
            i.text = p.text.unwrap_or_else(|| i.text.clone());
            i.color = p.color.unwrap_or_else(|| i.color.clone());
        }
        Ok(())
    }

    /// Adds every cue of an SRT or WebVTT file as a caption; returns how many were added.
    pub fn import_captions(&mut self, file: &str) -> usize {
        let cues = parse_cues(file);
        for (start, end, text) in &cues {
            self.insert(Kind::Caption, 0, *start, end - start, 0.0, text);
        }
        cues.len()
    }
}

impl Timeline {
    fn get(&mut self, id: u32) -> Option<&mut Item> {
        self.items.iter_mut().find(|i| i.id == id)
    }

    fn insert(&mut self, kind: Kind, media: u32, start: f64, dur: f64, limit: f64, text: &str) -> u32 {
        self.next_id += 1;
        let caption = kind == Kind::Caption;
        self.items.push(Item {
            id: self.next_id,
            kind,
            media,
            start: start.max(0.0),
            offset: 0.0,
            dur: dur.max(MIN_DUR),
            limit,
            volume: 1.0,
            text: text.into(),
            x: 0.5,
            y: if caption { 0.88 } else { 0.5 },
            size: if caption { 0.05 } else { 0.1 },
            color: "#ffffff".into(),
        });
        self.pack();
        self.next_id
    }

    fn pack(&mut self) {
        let mut at = 0.0;
        for i in self.items.iter_mut().filter(|i| i.kind.is_main()) {
            i.start = at;
            at += i.dur;
        }
    }
}

fn parse_cues(file: &str) -> Vec<(f64, f64, String)> {
    let file = file.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    let mut cues = Vec::new();
    let mut lines = file.lines();
    while let Some(line) = lines.next() {
        let Some((from, to)) = line.split_once("-->") else { continue };
        let text = lines
            .by_ref()
            .take_while(|l| !l.trim().is_empty())
            .map(strip_tags)
            .collect::<Vec<_>>()
            .join("\n");
        // WebVTT may put cue settings after the end time.
        let end = to.split_whitespace().next().and_then(parse_time);
        if let (Some(start), Some(end)) = (parse_time(from.trim()), end) {
            if end > start && !text.trim().is_empty() {
                cues.push((start, end, text));
            }
        }
    }
    cues
}

/// "01:02:03,456" or "02:03.456" to seconds.
fn parse_time(s: &str) -> Option<f64> {
    s.replace(',', ".").split(':').try_fold(0.0, |acc, part| {
        let n: f64 = part.parse().ok()?;
        (n.is_finite() && n >= 0.0).then_some(acc * 60.0 + n)
    })
}

/// Removes `<i>`-style markup but keeps a lone "<", as in "I <3 you".
fn strip_tags(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(open) = rest.find('<') {
        out.push_str(&rest[..open]);
        let tail = &rest[open..];
        let is_tag = tail[1..].starts_with(|c: char| c.is_ascii_alphabetic() || c == '/');
        match tail.find('>') {
            Some(close) if is_tag => rest = &tail[close + 1..],
            _ => {
                out.push('<');
                rest = &tail[1..];
            }
        }
    }
    out + rest
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two_clips() -> (Timeline, u32, u32) {
        let mut t = Timeline::new();
        let a = t.insert(Kind::Video, 1, 0.0, 10.0, 10.0, "");
        let b = t.insert(Kind::Video, 2, 0.0, 4.0, 4.0, "");
        (t, a, b)
    }

    #[test]
    fn trimming_ripples_and_stays_inside_the_source() {
        let (mut t, a, b) = two_clips();
        t.trim_left(a, 7.0);
        assert_eq!((t.items[0].start, t.items[0].offset, t.items[0].dur), (0.0, 3.0, 7.0));
        assert_eq!(t.get(b).unwrap().start, 7.0);
        t.trim_left(a, 99.0);
        assert_eq!((t.items[0].offset, t.items[0].dur), (0.0, 10.0));
        t.trim_right(a, 99.0);
        assert_eq!(t.items[0].dur, 10.0);
        t.trim_right(a, -5.0);
        assert_eq!(t.items[0].dur, MIN_DUR);
    }

    #[test]
    fn split_keeps_the_source_continuous() {
        let (mut t, a, _) = two_clips();
        t.trim_left(a, 8.0);
        assert!(t.split(a, 3.0));
        let (l, r) = (&t.items[0], &t.items[1]);
        assert_eq!((l.offset, l.dur, r.start, r.offset, r.dur), (2.0, 3.0, 3.0, 5.0, 5.0));
        assert_eq!(t.duration(), 12.0);
        assert!(!t.split(a, 0.0));
    }

    #[test]
    fn main_clips_reorder_and_music_does_not_extend_the_video() {
        let (mut t, a, b) = two_clips();
        let music = t.insert(Kind::Audio, 3, 1.0, 60.0, 60.0, "");
        t.move_to(b, 0.0);
        assert_eq!((t.get(b).unwrap().start, t.get(a).unwrap().start), (0.0, 4.0));
        t.move_to(b, 9.0);
        assert_eq!((t.get(a).unwrap().start, t.get(b).unwrap().start), (0.0, 10.0));
        t.move_to(music, -3.0);
        assert_eq!(t.get(music).unwrap().start, 0.0);
        assert_eq!(t.duration(), 14.0);
    }

    #[test]
    fn undo_and_redo() {
        let (mut t, a, _) = two_clips();
        t.checkpoint();
        t.remove(a);
        t.checkpoint(); // an action that changed nothing must not eat an undo
        t.undo();
        assert_eq!(t.items.len(), 2);
        t.redo();
        assert_eq!(t.items.len(), 1);
    }

    #[test]
    fn reads_srt_and_vtt() {
        let srt = "\u{feff}1\r\n00:00:01,500 --> 00:00:03,000\r\n<i>Hi</i> there\r\nI <3 you\r\n\r\n2\r\nbad --> 00:00:09,000\r\nskipped\r\n";
        assert_eq!(parse_cues(srt), [(1.5, 3.0, "Hi there\nI <3 you".into())]);
        let vtt = "WEBVTT\n\n01:02.250 --> 01:04.000 align:start\nHello";
        assert_eq!(parse_cues(vtt), [(62.25, 64.0, "Hello".into())]);
    }
}
