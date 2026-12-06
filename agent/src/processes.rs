// 只读取各进程的 stat，不读取命令行、环境变量或可执行文件路径。
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::time::Instant;

#[derive(Clone, Serialize)]
pub struct Row {
    pid: u32,
    start_ticks: u64,
    name: String,
    state: char,
    threads: u32,
    gone: bool,
    cpu_peak: Option<f64>,
    cpu_avg: Option<f64>,
    rss_peak: u64,
    rss_avg: Option<u64>,
}

#[derive(Clone, Default, Serialize)]
pub struct Snapshot {
    pub visible: usize,
    pub rows: Vec<Row>,
}

struct Reading<'a> {
    pid: u32,
    name: &'a [u8],
    state: char,
    threads: u32,
    start: u64,
    ticks: u64,
    rss: u64,
}
fn number<T: std::str::FromStr>(x: &[u8]) -> Option<T> {
    std::str::from_utf8(x).ok()?.parse().ok()
}

fn parse(buf: &[u8], pid: u32, page: u64) -> Option<Reading<'_>> {
    let head = buf.iter().position(|c| *c == b'(')?;
    let tail = buf.iter().rposition(|c| *c == b')')?;
    if head == 0 || tail <= head || number::<u32>(buf.get(..head - 1)?)? != pid {
        return None;
    }
    let mut fields = buf[tail + 1..]
        .split(u8::is_ascii_whitespace)
        .filter(|f| !f.is_empty());
    let state = char::from(*fields.next()?.first()?);
    let user = number::<u64>(fields.nth(10)?)?;
    let ticks = user.checked_add(number(fields.next()?)?)?;
    let threads = number(fields.nth(4)?)?;
    let start = number(fields.nth(1)?)?;
    let rss = number::<u64>(fields.nth(1)?)?.checked_mul(page)?;
    Some(Reading {
        pid,
        name: &buf[head + 1..tail],
        state,
        threads,
        start,
        ticks,
        rss,
    })
}
fn short_name(raw: &[u8]) -> String {
    let name: String = String::from_utf8_lossy(raw)
        .chars()
        .take(64)
        .map(|c| if c.is_control() { '�' } else { c })
        .collect();
    if name.trim().is_empty() {
        "?".into()
    } else {
        name
    }
}
#[derive(Default)]
struct Stats {
    observed: bool,
    cpu_max: Option<f64>,
    cpu_ticks: u64,
    cpu_time: f64,
    rss_max: u64,
    rss_sum: f64,
    rss_time: f64,
}
struct Entry {
    start: u64,
    name: String,
    state: char,
    threads: u32,
    last_ticks: u64,
    seen: u64,
    stat: Stats,
}
impl Entry {
    fn new(r: &Reading<'_>) -> Self {
        Self {
            start: r.start,
            name: short_name(r.name),
            state: r.state,
            threads: r.threads,
            last_ticks: r.ticks,
            seen: 0,
            stat: Stats::default(),
        }
    }
    fn row(&self, pid: u32, hz: f64, gone: bool) -> Row {
        let s = &self.stat;
        Row {
            pid,
            start_ticks: self.start,
            name: self.name.clone(),
            state: self.state,
            threads: self.threads,
            gone,
            cpu_peak: s.cpu_max,
            cpu_avg: (s.cpu_time > 0.).then(|| 100. * s.cpu_ticks as f64 / (hz * s.cpu_time)),
            rss_peak: s.rss_max,
            rss_avg: (s.rss_time > 0.).then(|| (s.rss_sum / s.rss_time).round() as u64),
        }
    }
}
impl Row {
    fn metric(&self, k: usize) -> Option<f64> {
        match k {
            0 => self.cpu_peak,
            1 => self.cpu_avg,
            2 => Some(self.rss_peak as f64),
            _ => self.rss_avg.map(|x| x as f64),
        }
    }
}
#[derive(Default)]
struct Ranks([Vec<Row>; 4]);
const TOP: usize = 5;
impl Ranks {
    fn offer(&mut self, row: Row) {
        for (k, top) in self.0.iter_mut().enumerate() {
            let Some(value) = row.metric(k) else { continue };
            let i = top.partition_point(|r| {
                let v = r.metric(k).unwrap();
                v > value || (v == value && (r.pid, r.start_ticks) < (row.pid, row.start_ticks))
            });
            if i < TOP {
                top.insert(i, row.clone());
                top.truncate(TOP)
            }
        }
    }
    fn rows(self) -> Vec<Row> {
        let mut unique = BTreeMap::new();
        for r in self.0.into_iter().flatten() {
            unique.entry((r.pid, r.start_ticks)).or_insert(r);
        }
        unique.into_values().collect()
    }
}

pub struct Collector {
    active: HashMap<u32, Entry>,
    ended: Ranks,
    last: Option<Instant>,
    generation: u64,
    hz: f64,
    page: u64,
    buf: Vec<u8>,
}
impl Default for Collector {
    fn default() -> Self {
        // sysconf 只读取当前内核计时和页大小，ARM 与 x86 使用同一套换算。
        let (hz, page) = unsafe {
            (
                libc::sysconf(libc::_SC_CLK_TCK),
                libc::sysconf(libc::_SC_PAGESIZE),
            )
        };
        Self {
            active: HashMap::new(),
            ended: Ranks::default(),
            last: None,
            generation: 0,
            hz: hz.max(0) as f64,
            page: page.max(0) as u64,
            buf: Vec::with_capacity(512),
        }
    }
}
impl Collector {
    fn observe(&mut self, r: Reading<'_>, dt: Option<f64>) {
        if self
            .active
            .get(&r.pid)
            .is_some_and(|old| old.start != r.start)
        {
            let old = self.active.remove(&r.pid).unwrap();
            if old.stat.observed {
                self.ended.offer(old.row(r.pid, self.hz, true))
            }
        }
        let entry = self.active.entry(r.pid).or_insert_with(|| Entry::new(&r));
        if entry.seen != 0
            && entry.seen + 1 == self.generation
            && let Some(t) = dt
        {
            if let Some(ticks) = r.ticks.checked_sub(entry.last_ticks) {
                let v = 100. * ticks as f64 / (t * self.hz);
                entry.stat.cpu_max = Some(entry.stat.cpu_max.map_or(v, |m| m.max(v)));
                entry.stat.cpu_ticks = entry.stat.cpu_ticks.saturating_add(ticks);
                entry.stat.cpu_time += t;
            }
            entry.stat.rss_sum += r.rss as f64 * t;
            entry.stat.rss_time += t;
        }
        entry.stat.observed = true;
        entry.stat.rss_max = entry.stat.rss_max.max(r.rss);
        entry.last_ticks = r.ticks;
        if entry.name.as_bytes() != r.name {
            entry.name = short_name(r.name)
        }
        entry.state = r.state;
        entry.threads = r.threads;
        entry.seen = self.generation;
    }
    pub fn scan(&mut self, path: &Path, now: Instant, seconds: u64) {
        self.generation += 1;
        let dt = self
            .last
            .replace(now)
            .map(|last| now.saturating_duration_since(last).as_secs_f64())
            .filter(|t| *t >= 0.1 && *t <= seconds as f64 * 2.5);
        let Ok(entries) = fs::read_dir(path) else {
            self.active.clear();
            self.ended = Ranks::default();
            self.last = None;
            return;
        };
        if self.hz <= 0. || self.page == 0 {
            return;
        }
        let mut buf = std::mem::take(&mut self.buf);
        for e in entries.flatten() {
            let Some(pid) = e.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            let Ok(f) = File::open(e.path().join("stat")) else {
                continue;
            };
            buf.clear();
            if f.take(4096).read_to_end(&mut buf).is_ok()
                && let Some(r) = parse(&buf, pid, self.page)
            {
                self.observe(r, dt)
            }
        }
        self.buf = buf;
        // 单独保留窗口内已退出的高占用进程，短命进程再多也只保留四个前五榜。
        self.active.retain(|pid, e| {
            if e.seen != self.generation {
                if e.stat.observed {
                    self.ended.offer(e.row(*pid, self.hz, true))
                }
                false
            } else {
                true
            }
        });
    }
    pub fn finish(&mut self) -> Snapshot {
        let mut ranks = std::mem::take(&mut self.ended);
        for (&pid, e) in &mut self.active {
            ranks.offer(e.row(pid, self.hz, false));
            e.stat = Stats::default()
        }
        Snapshot {
            visible: self.active.len(),
            rows: ranks.rows(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn reading(pid: u32, start: u64, ticks: u64, rss: u64) -> Reading<'static> {
        Reading {
            pid,
            start,
            ticks,
            rss,
            name: b"a)b task",
            state: 'R',
            threads: 2,
        }
    }
    #[test]
    fn kernel_fields_and_short_name() {
        let data =
            b"41 (a)b \xff\nname) S 1 2 3 4 5 6 7 8 9 10 123 17 14 15 16 17 4 0 9876 11111 500 0\n";
        let r = parse(data, 41, 16384).unwrap();
        assert_eq!(
            (r.ticks, r.start, r.threads, r.rss, r.state),
            (140, 9876, 4, 8192000, 'S')
        );
        assert_eq!(short_name(r.name), "a)b ��name");
        assert!(parse(data, 42, 4096).is_none());
        assert!(parse(b"41 () R", 41, 4096).is_none());
    }
    #[test]
    fn cpu_rss_weights_and_pid_reuse() {
        let mut c = Collector::default();
        c.hz = 100.;
        c.generation = 1;
        c.observe(reading(1, 100, 80, 1000), None);
        c.generation += 1;
        c.observe(reading(1, 100, 280, 3000), Some(1.));
        c.generation += 1;
        c.observe(reading(1, 100, 380, 1000), Some(2.));
        let r = c.finish().rows.pop().unwrap();
        assert_eq!(
            (r.cpu_peak, r.cpu_avg, r.rss_peak, r.rss_avg),
            (Some(200.), Some(100.), 3000, Some(1667))
        );
        c.generation += 1;
        c.observe(reading(1, 100, 390, 900), Some(1.));
        c.generation += 1;
        c.observe(reading(1, 333, 1000, 4000), Some(1.));
        let both = c.finish().rows;
        assert_eq!(both.len(), 2);
        assert!(both[0].gone);
        assert_eq!(both[0].cpu_avg, Some(10.));
        assert!(!both[1].gone);
        assert_eq!(both[1].cpu_avg, None);
        assert_eq!(both[1].rss_avg, None);
        c.generation += 1;
        c.observe(reading(1, 333, 2000, 7000), None);
        c.generation += 1;
        c.observe(reading(1, 333, 10, 5000), Some(1.));
        let gap = c.finish().rows.pop().unwrap();
        assert_eq!(
            (gap.cpu_avg, gap.rss_peak, gap.rss_avg),
            (None, 7000, Some(5000))
        );
    }
    #[test]
    fn four_rankings_keep_separate_top_five() {
        let mut ranks = Ranks::default();
        for id in 1..=100 {
            ranks.offer(Row {
                pid: id,
                start_ticks: 1,
                name: "test".into(),
                state: 'S',
                threads: 1,
                gone: false,
                cpu_peak: Some(if id <= 5 { 200. } else { 100. }),
                cpu_avg: Some(if (6..=10).contains(&id) { 100. } else { 0. }),
                rss_peak: if (11..=15).contains(&id) { 2000 } else { 1000 },
                rss_avg: Some(if (16..=20).contains(&id) { 1000 } else { 500 }),
            });
        }
        for (i, v) in ranks.0.iter().enumerate() {
            assert_eq!(
                v.iter().map(|r| r.pid).collect::<Vec<_>>(),
                ((TOP * i + 1) as u32..=(i * TOP + TOP) as u32).collect::<Vec<_>>()
            );
        }
        assert_eq!(ranks.rows().len(), 20);
    }
    #[test]
    fn vanished_process_is_kept_only_in_its_window() {
        let base = std::env::temp_dir().join(format!("mfstatus-proc-{}", std::process::id()));
        let dir = base.join("14");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("stat"),
            b"14 (hot) R 1 2 3 4 5 6 7 8 9 10 20 0 0 0 0 0 1 0 10 5000 4\n",
        )
        .unwrap();
        let mut c = Collector::default();
        let start = Instant::now();
        c.scan(&base, start, 1);
        fs::remove_dir_all(dir).unwrap();
        c.scan(&base, start + std::time::Duration::from_secs(1), 1);
        let s = c.finish();
        assert_eq!(s.visible, 0);
        assert!(s.rows[0].gone);
        assert!(c.finish().rows.is_empty());
        fs::remove_dir_all(base).unwrap();
    }
}
