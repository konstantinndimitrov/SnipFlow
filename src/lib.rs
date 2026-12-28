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
    Overlay,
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

#[derive(Clone, PartialEq, Debug, Serialize, Deserialize)]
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
    /// Seconds shared with the previous main clip while a transition runs; set by `pack`.
    overlap: f64,
    speed: f64,
    /// When each word starts, relative to `start`; empty when unknown.
    words: Vec<f64>,
    #[serde(flatten)]
    style: Style,
}

/// Everything the inspector can change without moving anything on the timeline.
#[derive(Clone, PartialEq, Debug, Serialize, Deserialize)]
#[serde(default)]
struct Style {
    volume: f64,
    fade_in: f64,
    fade_out: f64,
    /// Lower this item while other clips have sound.
    duck: bool,
    text: String,
    font: String,
    color: String,
    size: f64,
    animation: String,
    highlight: bool,
    x: f64,
    y: f64,
    scale: f64,
    /// Cover the whole frame instead of fitting inside it.
    fill: bool,
    crop_x: f64,
    crop_y: f64,
    brightness: f64,
    contrast: f64,
    saturation: f64,
    warmth: f64,
    /// How this clip replaces the previous one.
    transition: String,
    transition_dur: f64,
}

impl Default for Style {
    fn default() -> Style {
        Style {
            volume: 1.0,
            fade_in: 0.0,
            fade_out: 0.0,
            duck: false,
            text: String::new(),
            font: "Rubik".into(),
            color: "#ffffff".into(),
            size: 0.1,
            animation: "none".into(),
            highlight: false,
            x: 0.5,
            y: 0.5,
            scale: 1.0,
            fill: false,
            crop_x: 0.0,
            crop_y: 0.0,
            brightness: 1.0,
            contrast: 1.0,
            saturation: 1.0,
            warmth: 0.0,
            transition: "none".into(),
            transition_dur: 0.5,
        }
    }
}

impl Style {
    fn clamp(&mut self) {
        for (value, min, max) in [
            (&mut self.volume, 0.0, 1.0),
            (&mut self.fade_in, 0.0, 10.0),
            (&mut self.fade_out, 0.0, 10.0),
            (&mut self.size, 0.02, 0.4),
            (&mut self.x, 0.0, 1.0),
            (&mut self.y, 0.0, 1.0),
            (&mut self.scale, 0.1, 5.0),
            (&mut self.crop_x, 0.0, 0.45),
            (&mut self.crop_y, 0.0, 0.45),
            (&mut self.brightness, 0.0, 2.0),
            (&mut self.contrast, 0.0, 2.0),
            (&mut self.saturation, 0.0, 2.0),
            (&mut self.warmth, -1.0, 1.0),
            (&mut self.transition_dur, 0.1, 3.0),
        ] {
            *value = value.clamp(min, max);
        }
    }
}

#[derive(Deserialize)]
struct Word {
    text: String,
    start: f64,
    end: f64,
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

    /// Opens a saved project; its undo history starts empty.
    pub fn load(items: &str) -> Result<Timeline, JsError> {
        let mut items: Vec<Item> = serde_json::from_str(items)?;
        items.iter_mut().for_each(|i| i.style.clamp());
        let next_id = items.iter().map(|i| i.id).max().unwrap_or(0);
        Ok(Timeline { items, next_id, ..Timeline::default() })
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
                max = i.offset / i.speed + i.dur;
            }
            if !i.kind.is_main() {
                max = max.min(i.start + i.dur);
            }
            let dur = dur.min(max).max(MIN_DUR);
            let delta = i.dur - dur;
            if i.limit > 0.0 {
                i.offset = (i.offset + delta * i.speed).max(0.0);
            }
            i.words.iter_mut().for_each(|w| *w -= delta);
            i.start += delta;
            i.dur = dur;
            self.pack();
        }
    }

    /// Drags the right edge: the in-point stays put.
    pub fn trim_right(&mut self, id: u32, dur: f64) {
        if let Some(i) = self.get(id) {
            let max = if i.limit > 0.0 { (i.limit - i.offset) / i.speed } else { f64::MAX };
            i.dur = dur.min(max).max(MIN_DUR);
            self.pack();
        }
    }

    /// Plays the same stretch of the source faster or slower.
    pub fn set_speed(&mut self, id: u32, speed: f64) {
        if let Some(i) = self.get(id).filter(|i| i.limit > 0.0) {
            let speed = speed.clamp(0.25, 4.0);
            i.dur = (i.dur * i.speed / speed).max(MIN_DUR);
            i.speed = speed;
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
            right.offset += cut * right.speed;
        }
        right.words.iter_mut().for_each(|w| *w -= cut);
        right.style.fade_in = 0.0;
        right.style.transition = "none".into();
        left.style.fade_out = 0.0;
        self.next_id += 1;
        right.id = self.next_id;
        self.items.insert(pos + 1, right);
        self.pack();
        true
    }

    pub fn remove(&mut self, id: u32) {
        self.items.retain(|i| i.id != id);
        self.pack();
    }

    /// Merges a JSON object of `Style` fields into one item.
    pub fn update(&mut self, id: u32, patch: &str) -> Result<(), JsError> {
        if let Some(i) = self.get(id) {
            i.style = merged(&i.style, patch)?;
            self.pack();
        }
        Ok(())
    }

    /// Gives every caption the look of this one.
    pub fn restyle_captions(&mut self, id: u32) {
        let Some(from) = self.get(id).map(|i| i.style.clone()) else { return };
        for i in self.items.iter_mut().filter(|i| i.kind == Kind::Caption) {
            i.style = Style { text: std::mem::take(&mut i.style.text), ..from.clone() };
        }
    }

    /// Replaces all captions with ones grouped from timed words: `[{text, start, end}]`.
    pub fn caption_words(&mut self, words: &str) -> Result<usize, JsError> {
        let groups = group_words(serde_json::from_str(words)?);
        self.items.retain(|i| i.kind != Kind::Caption);
        for g in &groups {
            let start = g[0].start;
            let text = g.iter().map(|w| w.text.trim()).collect::<Vec<_>>().join(" ");
            let id = self.insert(Kind::Caption, 0, start, g[g.len() - 1].end - start, 0.0, &text);
            if let Some(i) = self.get(id) {
                i.words = g.iter().map(|w| w.start - start).collect();
                i.style.highlight = true;
            }
        }
        Ok(groups.len())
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
        self.items.push(Item {
            id: self.next_id,
            kind,
            media,
            start: start.max(0.0),
            offset: 0.0,
            dur: dur.max(MIN_DUR),
            limit,
            overlap: 0.0,
            speed: 1.0,
            words: Vec::new(),
            style: match kind {
                Kind::Caption => Style { text: text.into(), y: 0.88, size: 0.05, ..Style::default() },
                Kind::Overlay => Style { x: 0.76, y: 0.26, scale: 0.4, ..Style::default() },
                _ => Style { text: text.into(), ..Style::default() },
            },
        });
        self.pack();
        self.next_id
    }

    fn pack(&mut self) {
        let mut at = 0.0;
        let mut prev_dur: Option<f64> = None;
        for i in self.items.iter_mut().filter(|i| i.kind.is_main()) {
            i.overlap = match prev_dur {
                // Half of each clip at most, so the transitions on its two ends never meet.
                Some(prev) if i.style.transition != "none" => i.style.transition_dur.min(prev / 2.0).min(i.dur / 2.0),
                _ => 0.0,
            };
            i.start = at - i.overlap;
            at = i.start + i.dur;
            prev_dur = Some(i.dur);
        }
    }
}

fn merged(style: &Style, patch: &str) -> serde_json::Result<Style> {
    let mut all = serde_json::to_value(style)?;
    let patch: serde_json::Map<String, serde_json::Value> = serde_json::from_str(patch)?;
    all.as_object_mut().expect("a struct is an object").extend(patch);
    let mut style: Style = serde_json::from_value(all)?;
    style.clamp();
    Ok(style)
}

/// Breaks after a sentence, at a pause, or when a line would get too long to read.
fn group_words(words: Vec<Word>) -> Vec<Vec<Word>> {
    let mut groups: Vec<Vec<Word>> = Vec::new();
    for mut w in words.into_iter().filter(|w| !w.text.trim().is_empty()) {
        w.end = w.end.max(w.start + 0.05);
        let fits = groups.last().and_then(|g| g.last().map(|last| (g, last))).is_some_and(|(g, last)| {
            let chars: usize = g.iter().chain([&w]).map(|w| w.text.trim().chars().count() + 1).sum();
            chars <= 36 && w.start - last.end < 0.7 && !last.text.trim().ends_with(['.', '?', '!'])
        });
        match groups.last_mut() {
            Some(g) if fits => g.push(w),
            _ => groups.push(vec![w]),
        }
    }
    groups
}

/// Changes speed without changing pitch (WSOLA). Returns the new left channel, then the right one.
#[wasm_bindgen]
pub fn stretch(left: &[f32], right: &[f32], speed: f64) -> Vec<f32> {
    const WINDOW: i64 = 2048;
    const HOP: i64 = WINDOW / 2;
    const SEARCH: i64 = 600;
    let at = |ch: &[f32], i: i64| usize::try_from(i).ok().and_then(|i| ch.get(i)).copied().unwrap_or(0.0);
    let len = (left.len() as f64 / speed).round() as usize;
    let mut out = vec![0.0f32; len * 2];
    let mut natural: Option<i64> = None;
    let mut pos = -HOP;
    while pos < len as i64 {
        let ideal = (pos as f64 * speed).round() as i64;
        // Among nearby segments, take the one that best continues what was just written.
        let from = natural.map_or(ideal, |n| {
            let score = |c: i64| -> f32 {
                (0..WINDOW)
                    .step_by(4)
                    .map(|k| (at(left, c + k) + at(right, c + k)) * (at(left, n + k) + at(right, n + k)))
                    .sum()
            };
            let mut best = (score(ideal), ideal);
            for c in (ideal - SEARCH..=ideal + SEARCH).step_by(4) {
                let s = score(c);
                if s > best.0 {
                    best = (s, c);
                }
            }
            best.1
        });
        for k in 0..WINDOW {
            let o = pos + k;
            if o >= 0 && o < len as i64 {
                let fade = 0.5 - 0.5 * (std::f32::consts::TAU * k as f32 / WINDOW as f32).cos();
                out[o as usize] += at(left, from + k) * fade;
                out[len + o as usize] += at(right, from + k) * fade;
            }
        }
        natural = Some(from + HOP);
        pos += HOP;
    }
    out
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

    #[test]
    fn speed_keeps_the_same_source_range() {
        let (mut t, a, b) = two_clips();
        t.trim_left(a, 8.0);
        t.set_speed(a, 2.0);
        assert_eq!((t.items[0].offset, t.items[0].dur, t.get(b).unwrap().start), (2.0, 4.0, 4.0));
        t.trim_left(a, 99.0);
        assert_eq!((t.items[0].offset, t.items[0].dur), (0.0, 5.0));
        assert!(t.split(a, 1.0));
        assert_eq!((t.items[1].offset, t.items[1].dur), (2.0, 4.0));
        t.trim_right(a, 99.0);
        assert_eq!(t.items[0].dur, 5.0);
    }

    #[test]
    fn transitions_overlap_but_never_meet() {
        let (mut t, a, b) = two_clips();
        assert!(t.update(b, r#"{"transition":"crossfade","transition_dur":1}"#).is_ok());
        assert_eq!((t.items[1].start, t.items[1].overlap, t.duration()), (9.0, 1.0, 13.0));
        t.trim_right(b, 0.5);
        assert_eq!(t.items[1].overlap, 0.25);
        t.move_to(b, 0.0); // the first clip has nothing to transition from
        assert_eq!((t.items[0].id, t.items[0].overlap, t.get(a).unwrap().start), (b, 0.0, 0.5));
    }

    #[test]
    fn saved_projects_survive_and_patches_are_clamped() {
        let (mut t, a, _) = two_clips();
        assert!(t.update(a, r#"{"volume":9,"warmth":-4,"fill":true}"#).is_ok());
        let style = &t.items[0].style;
        assert_eq!((style.volume, style.warmth, style.fill), (1.0, -1.0, true));
        let loaded = Timeline::load(&t.items()).ok().unwrap();
        assert_eq!(loaded.items, t.items);
        assert_eq!(loaded.next_id, t.next_id);
    }

    #[test]
    fn words_become_readable_captions() {
        let mut t = Timeline::new();
        t.insert(Kind::Caption, 0, 0.0, 1.0, 0.0, "old");
        let words = r#"[{"text":" Hi","start":1,"end":1.2},{"text":" there.","start":1.25,"end":1.5},
            {"text":" Next","start":1.6,"end":1.9},{"text":" later","start":4,"end":4.5}]"#;
        assert_eq!(t.caption_words(words).ok(), Some(3));
        assert_eq!((t.items[0].style.text.as_str(), &t.items[0].words), ("Hi there.", &vec![0.0, 0.25]));
        assert_eq!((t.items[2].start, t.items[2].dur), (4.0, 0.5));
    }

    #[test]
    fn stretch_changes_length_but_not_pitch() {
        let tone: Vec<f32> = (0..48000).map(|n| (n as f32 * 440.0 * std::f32::consts::TAU / 48000.0).sin()).collect();
        for speed in [0.5, 2.0] {
            let out = stretch(&tone, &tone, speed);
            let left = &out[..out.len() / 2];
            assert_eq!(left.len(), (48000.0 / speed) as usize);
            let middle = &left[4800..left.len() - 4800];
            let crossings = middle.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count() as f64;
            let hz = crossings * 48000.0 / middle.len() as f64;
            assert!((hz - 440.0).abs() < 8.0, "{hz} Hz at {speed}x");
            assert!(middle.iter().any(|v| *v > 0.9) && middle.iter().all(|v| *v < 1.05));
        }
    }
}
