use crate::model::CpuMode;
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
    covered: Duration,
    cadence: u64,
}

pub struct CpuSummary {
    pub mode: CpuMode,
    pub value: Option<f64>,
    pub covered_ms: u64,
}

impl CpuWindow {
    pub fn set_cadence(&mut self, seconds: u64) {
        self.cadence = seconds;
    }
    // 窗口末尾不足一个采样周期时按实际覆盖计数，过短或延迟过大的片段丢弃。
    pub fn close_peak(&mut self, now: Instant) {
        if let Some((last, _)) = self.previous {
            let dt = now.saturating_duration_since(last);
            if dt >= Duration::from_millis(100)
                && dt <= Duration::from_millis(1750 * self.cadence.max(1))
            {
                if let Some((v, t)) = self.observe(now, read(), CpuMode::Average) {
                    self.peak = Some(self.peak.map_or(v, |old| old.max(v)));
                    self.covered += t;
                    return;
                }
            }
            if dt < Duration::from_millis(100) {
                return;
            }
        }
        self.previous = read().map(|v| (now, v));
    }
    pub fn reset(&mut self, now: Instant) {
        self.previous = read().map(|value| (now, value));
        self.peak = None;
        self.covered = Duration::ZERO;
    }

    fn observe(
        &mut self,
        now: Instant,
        current: Option<Counters>,
        mode: CpuMode,
    ) -> Option<(f64, Duration)> {
        let previous = self.previous.take();
        self.previous = current.map(|value| (now, value));
        let (before, previous) = previous?;
        let current = current?;
        let elapsed = now.checked_duration_since(before)?;
        let window = match mode {
            CpuMode::Peak => {
                Duration::from_millis(500 * self.cadence.max(1))
                    ..=Duration::from_millis(1750 * self.cadence.max(1))
            }
            CpuMode::Average => Duration::from_millis(500)..=Duration::from_secs(3700),
        };
        if !window.contains(&elapsed) {
            return None;
        }
        let total = current.total.checked_sub(previous.total)?;
        let idle = current.idle.checked_sub(previous.idle)?;
        let busy = total.checked_sub(idle)?;
        (total > 0).then_some((100.0 * busy as f64 / total as f64, elapsed))
    }

    fn record_peak(&mut self, now: Instant, current: Option<Counters>) {
        if let Some((usage, elapsed)) = self.observe(now, current, CpuMode::Peak) {
            self.peak = Some(self.peak.map_or(usage, |v| v.max(usage)));
            self.covered += elapsed;
        }
    }

    pub fn tick_peak(&mut self, now: Instant) {
        self.record_peak(now, read());
    }

    pub fn take(&mut self, now: Instant, mode: CpuMode) -> CpuSummary {
        let (value, covered) = match mode {
            CpuMode::Average => self
                .observe(now, read(), mode)
                .map_or((None, Duration::ZERO), |(v, dt)| (Some(v), dt)),
            CpuMode::Peak => (self.peak.take(), std::mem::take(&mut self.covered)),
        };
        CpuSummary {
            mode,
            value,
            covered_ms: covered.as_millis() as u64,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configured_five_second_peak_excludes_long_gaps() {
        let start = Instant::now();
        let mut w = CpuWindow::default();
        w.set_cadence(5);
        w.previous = Some((
            start,
            Counters {
                total: 100,
                idle: 50,
            },
        ));
        w.record_peak(
            start + Duration::from_secs(5),
            Some(Counters {
                total: 600,
                idle: 450,
            }),
        );
        w.record_peak(
            start + Duration::from_secs(16),
            Some(Counters {
                total: 1700,
                idle: 450,
            }),
        );
        let v = w.take(start + Duration::from_secs(16), CpuMode::Peak);
        assert_eq!(v.value, Some(20.));
        assert_eq!(v.covered_ms, 5000);
    }

    #[test]
    fn counts_ticks_without_guest_twice() {
        let v = parse("cpu 45 3 4 80 7 2 1 8 400 200").unwrap();
        assert_eq!(v.total, 150);
        assert_eq!(v.idle, 87);
        assert!(parse("cpu invalid 1 2 3").is_none());
    }

    #[test]
    fn thirty_second_peak_and_average_differ() {
        let now = Instant::now();
        let baseline = Counters {
            total: 100,
            idle: 20,
        };
        let mut peak = CpuWindow::default();
        let mut avg = CpuWindow::default();
        peak.previous = Some((now, baseline));
        avg.previous = Some((now, baseline));
        for i in 1u64..=30 {
            peak.record_peak(
                now + Duration::from_secs(i),
                Some(Counters {
                    total: 100 + i * 100,
                    idle: 20 + i.saturating_sub(3) * 100,
                }),
            );
        }
        let end = now + Duration::from_secs(30);
        let result = peak.take(end, CpuMode::Peak);
        assert_eq!(result.value, Some(100.0));
        assert_eq!(result.covered_ms, 30000);
        assert_eq!(
            avg.observe(
                end,
                Some(Counters {
                    total: 3100,
                    idle: 2720
                }),
                CpuMode::Average
            )
            .unwrap()
            .0,
            10.0
        );
        assert!(peak.take(end, CpuMode::Peak).value.is_none());
    }

    #[test]
    fn excludes_gaps_and_counter_resets_from_peak() {
        let now = Instant::now();
        let mut w = CpuWindow::default();
        w.previous = Some((
            now,
            Counters {
                total: 900,
                idle: 700,
            },
        ));
        w.record_peak(
            now + Duration::from_secs(4),
            Some(Counters {
                total: 1300,
                idle: 700,
            }),
        );
        w.record_peak(
            now + Duration::from_secs(5),
            Some(Counters {
                total: 20,
                idle: 10,
            }),
        );
        assert!(
            w.take(now + Duration::from_secs(5), CpuMode::Peak)
                .value
                .is_none()
        );
        w.record_peak(
            now + Duration::from_secs(6),
            Some(Counters {
                total: 120,
                idle: 100,
            }),
        );
        assert_eq!(
            w.take(now + Duration::from_secs(6), CpuMode::Peak).value,
            Some(10.0)
        );
    }
}
