use crate::model::{Policy, Sample, Volume, WindowStat};
use std::collections::HashSet;
use std::time::Instant;

const FIELDS: [(&str, &str); 14] = [
    ("mem", "memory"),
    ("swap", "swap"),
    ("rx_bps", "bandwidth"),
    ("tx_bps", "bandwidth"),
    ("disk_read_bps", "disk_io"),
    ("disk_write_bps", "disk_io"),
    ("disk_percent", "storage"),
    ("root_percent", "storage"),
    ("load1", "load"),
    ("load5", "load"),
    ("load15", "load"),
    ("tcp", "tcp"),
    ("tcp_established", "tcp"),
    ("temp_c", "temperature"),
];

fn disk(vols: &[Volume]) -> (Option<f64>, Option<f64>) {
    let skip =
        |m: &str| m == "/boot" || m.starts_with("/boot/") || m.starts_with("/var/lib/docker/");
    let ratio = |u: f64, a: f64| (u + a > 0.).then(|| 100. * u / (u + a));
    let mut sizes = HashSet::new();
    let mut devices = HashSet::new();
    let mut root = None;
    for v in vols {
        if v.fs != "overlay" && !skip(&v.mount) {
            sizes.insert(v.total);
        }
        if v.mount == "/" && v.total != 0 {
            root = ratio(v.used as f64, v.available as f64)
        }
    }
    let (mut used, mut avail) = (0., 0.);
    for v in vols {
        if v.total == 0
            || skip(&v.mount)
            || (v.fs == "overlay" && (v.mount != "/" || sizes.contains(&v.total)))
            || !devices.insert(&v.device)
        {
            continue;
        }
        used += v.used as f64;
        avail += v.available as f64;
    }
    (ratio(used, avail), root)
}
#[derive(Clone, Copy, Default)]
struct Acc {
    peak: Option<f64>,
    sum: f64,
    ms: u64,
}
#[derive(Default)]
pub struct SystemWindow {
    previous: Option<Instant>,
    acc: [Acc; 14],
    rx: u64,
    tx: u64,
}
impl SystemWindow {
    pub fn observe(&mut self, now: Instant, s: &Sample, p: &Policy) {
        let Some(t) = self.previous.replace(now) else {
            return;
        };
        let ms = now.saturating_duration_since(t).as_millis() as u64;
        if ms < 100 || ms > p.system_interval() * 2000 + 500 {
            return;
        }
        self.rx = self.rx.saturating_add(s.rx_bytes);
        self.tx = self.tx.saturating_add(s.tx_bytes);
        if p.aggregations.is_none() {
            return;
        }
        let (all, root) = disk(&s.volumes);
        let values = [
            s.mem,
            s.swap,
            s.rx_bps,
            s.tx_bps,
            s.disk_read_bps,
            s.disk_write_bps,
            all,
            root,
            s.load1,
            s.load5,
            s.load15,
            s.tcp.map(|v| v as f64),
            s.tcp_established.map(|v| v as f64),
            s.temp_c,
        ];
        for (i, v) in values.into_iter().enumerate() {
            let mode = p.choice(FIELDS[i].1);
            if !mode.enabled() {
                continue;
            }
            if let Some(x) = v.filter(|v| v.is_finite()) {
                let a = &mut self.acc[i];
                a.ms += ms;
                if mode.peak {
                    a.peak = Some(a.peak.map_or(x, |n| n.max(x)))
                }
                if mode.average {
                    a.sum += x * ms as f64
                }
            }
        }
    }
    pub fn finish(&mut self, s: &mut Sample, p: &Policy) {
        if p.aggregations.is_some() {
            s.stats_version = Some(1);
            s.stats.clear();
            for (i, a) in self.acc.iter().enumerate() {
                if a.ms == 0 {
                    continue;
                }
                let (field, group) = FIELDS[i];
                s.stats.insert(
                    field.to_owned(),
                    WindowStat {
                        peak: a.peak,
                        average: p.choice(group).average.then(|| a.sum / a.ms as f64),
                        covered_ms: a.ms,
                    },
                );
            }
        }
        s.rx_bytes = std::mem::take(&mut self.rx);
        s.tx_bytes = std::mem::take(&mut self.tx);
        self.acc = [Acc::default(); 14];
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Choice;
    use std::{collections::BTreeMap, time::Duration};
    #[test]
    fn unequal_intervals_and_real_zero() {
        let mut p = Policy {
            aggregations: Some(BTreeMap::new()),
            system_sample_seconds: 10,
            ..Policy::default()
        };
        p.aggregations.as_mut().unwrap().insert(
            "swap".into(),
            Choice {
                peak: false,
                average: false,
            },
        );
        let t = Instant::now();
        let mut w = SystemWindow::default();
        w.observe(t, &Sample::default(), &p);
        for (sec, mem, rx) in [(2, 100., 1.), (10, 0., 11.)] {
            w.observe(
                t + Duration::from_secs(sec),
                &Sample {
                    mem: Some(mem),
                    swap: Some(0.),
                    rx_bps: Some(rx),
                    tx_bps: Some(0.),
                    ..Sample::default()
                },
                &p,
            )
        }
        let mut s = Sample::default();
        w.finish(&mut s, &p);
        assert_eq!(s.stats["mem"].average, Some(20.));
        assert_eq!(s.stats["mem"].peak, Some(100.));
        assert_eq!(s.stats["rx_bps"].average, Some(9.));
        assert_eq!(s.stats["tx_bps"].peak, Some(0.));
        assert!(!s.stats.contains_key("swap"));
        assert!(!s.stats.contains_key("temp_c"));
        w.observe(
            t + Duration::from_secs(50),
            &Sample {
                mem: Some(100.),
                ..Sample::default()
            },
            &p,
        );
        w.finish(&mut s, &p);
        assert!(s.stats.is_empty());
    }
}
