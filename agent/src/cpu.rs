use crate::model::{Choice, CpuMode};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
struct Counters {
    total: u64,
    idle: u64,
}

fn parse(line: &str) -> Option<Counters> {
    let mut fields = line.split_ascii_whitespace();
    if fields.next()? != "cpu" {
        return None;
    }
    let (mut total, mut idle, mut count) = (0u64, 0u64, 0usize);
    // guest 和 guest_nice 已经计入 user 与 nice。
    for (i, value) in fields.take(8).enumerate() {
        let n = value.parse::<u64>().ok()?;
        total = total.checked_add(n)?;
        if i == 3 || i == 4 {
            idle = idle.checked_add(n)?;
        }
        count += 1;
    }
    (count >= 4).then_some(Counters { total, idle })
}

fn read() -> Option<Counters> {
    let file = File::open("/proc/stat").ok()?;
    let mut line = String::new();
    BufReader::with_capacity(512, file)
        .read_line(&mut line)
        .ok()?;
    parse(&line)
}

#[derive(Default)]
pub struct CpuWindow {
    previous: Option<(Instant, Counters)>,
    peak: Option<f64>,
    busy: u64,
    total: u64,
    covered: Duration,
    cadence: u64,
}

impl CpuWindow {
    pub fn set_cadence(&mut self, seconds: u64) {
        self.cadence = seconds
    }
    pub fn reset(&mut self, now: Instant) {
        self.previous = read().map(|c| (now, c));
        self.clear()
    }
    fn clear(&mut self) {
        self.peak = None;
        self.busy = 0;
        self.total = 0;
        self.covered = Duration::ZERO
    }
    fn record(&mut self, now: Instant, current: Option<Counters>, mode: CpuMode, tail: bool) {
        if self.previous.is_some_and(|(t, _)| {
            tail && now.saturating_duration_since(t) < Duration::from_millis(100)
        }) {
            return;
        }
        let previous = std::mem::replace(&mut self.previous, current.map(|c| (now, c)));
        let (Some((t, prior)), Some(c)) = (previous, current) else {
            return;
        };
        let elapsed = now.saturating_duration_since(t);
        let min_ms = if tail { 100 } else { 500 * self.cadence.max(1) };
        let max_ms = if mode == CpuMode::Average {
            3700000
        } else {
            1750 * self.cadence.max(1)
        };
        if !(Duration::from_millis(min_ms)..=Duration::from_millis(max_ms)).contains(&elapsed) {
            return;
        }
        let Some(total) = c.total.checked_sub(prior.total).filter(|n| *n > 0) else {
            return;
        };
        let Some(busy) = c
            .idle
            .checked_sub(prior.idle)
            .and_then(|idle| total.checked_sub(idle))
        else {
            return;
        };
        self.total += total;
        self.busy += busy;
        self.covered += elapsed;
        let pct = 100. * busy as f64 / total as f64;
        self.peak = Some(self.peak.map_or(pct, |p| p.max(pct)));
    }
    pub fn tick_peak(&mut self, now: Instant) {
        self.record(now, read(), CpuMode::Peak, false)
    }
    pub fn finish(&mut self, now: Instant, choice: Choice) -> (Option<f64>, Option<f64>, u64) {
        if choice.enabled() {
            self.record(
                now,
                read(),
                if choice.peak {
                    CpuMode::Peak
                } else {
                    CpuMode::Average
                },
                true,
            )
        }
        self.summary(choice)
    }
    fn summary(&mut self, c: Choice) -> (Option<f64>, Option<f64>, u64) {
        let p = if c.peak { self.peak } else { None };
        let a = (c.average && self.total > 0).then(|| 100. * self.busy as f64 / self.total as f64);
        let ms = self.covered.as_millis() as u64;
        self.clear();
        (p, a, if p.is_some() || a.is_some() { ms } else { 0 })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cpu_preserves_guest_accounting() {
        let v = parse("cpu 45 3 4 80 7 2 1 8 400 200").unwrap();
        assert_eq!((v.total, v.idle), (150, 87));
        assert!(parse("cpu invalid 1 2 3").is_none());
    }
    #[test]
    fn one_window_peak_and_average() {
        let t = Instant::now();
        let mut w = CpuWindow::default();
        w.previous = Some((
            t,
            Counters {
                total: 100,
                idle: 20,
            },
        ));
        for i in 1u64..=30 {
            w.record(
                t + Duration::from_secs(i),
                Some(Counters {
                    total: 100 + i * 100,
                    idle: 20 + i.saturating_sub(3) * 100,
                }),
                CpuMode::Peak,
                false,
            )
        }
        assert_eq!(w.summary(Choice::BOTH), (Some(100.), Some(10.), 30000));
        assert_eq!(w.summary(Choice::BOTH), (None, None, 0));
    }
    #[test]
    fn missing_reset_and_gap_are_excluded() {
        let t = Instant::now();
        let mut w = CpuWindow::default();
        w.set_cadence(5);
        w.previous = Some((
            t,
            Counters {
                total: 100,
                idle: 50,
            },
        ));
        for (at, total, idle) in [
            (5, 600, 450),
            (16, 1700, 450),
            (21, 300, 100),
            (26, 800, 350),
        ] {
            w.record(
                t + Duration::from_secs(at),
                Some(Counters { total, idle }),
                CpuMode::Peak,
                false,
            )
        }
        assert_eq!(w.summary(Choice::BOTH), (Some(50.), Some(35.), 10000));
    }
}
