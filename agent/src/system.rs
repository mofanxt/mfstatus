use crate::VERSION;
use crate::model::{Host, Interface, Policy, Sample, Volume};
use std::collections::{BTreeMap, HashSet};
use std::ffi::CString;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::mem::MaybeUninit;
use std::path::{Path, PathBuf};
use std::time::Instant;

pub fn host() -> Host {
    let read = |path| {
        fs::read_to_string(path)
            .unwrap_or_default()
            .trim()
            .to_owned()
    };
    let release = read("/etc/os-release");
    let system = release
        .lines()
        .find_map(|line| line.strip_prefix("PRETTY_NAME="))
        .map_or("Linux", |line| line.trim_matches(['"', '\'']));
    Host {
        hostname: read("/proc/sys/kernel/hostname"),
        system: system.to_owned(),
        kernel: read("/proc/sys/kernel/osrelease"),
        arch: std::env::consts::ARCH.to_owned(),
        cores: std::thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(1),
        version: VERSION,
        country_code: None,
    }
}

#[derive(Clone, Copy)]
struct Counters {
    read: u64,
    write: u64,
}

#[derive(Default)]
pub struct Collector {
    previous: Option<(
        Instant,
        BTreeMap<String, Counters>,
        BTreeMap<String, Counters>,
    )>,
    selected: Vec<String>,
}

// 策略只携带布尔开关进入采集线程，避免复制线路任务。
#[derive(Clone, Copy)]
pub struct ResourceReads {
    memory: bool,
    swap: bool,
    bandwidth: bool,
    storage: bool,
    disk_io: bool,
    load: bool,
    tcp: bool,
    temperature: bool,
}
impl ResourceReads {
    pub fn from_policy(p: &Policy) -> Self {
        let enabled = |k| p.aggregations.is_none() || p.choice(k).enabled();
        Self {
            memory: enabled("memory"),
            swap: enabled("swap"),
            bandwidth: enabled("bandwidth"),
            storage: enabled("storage"),
            disk_io: enabled("disk_io"),
            load: enabled("load"),
            tcp: enabled("tcp"),
            temperature: enabled("temperature"),
        }
    }
}

impl Collector {
    pub fn collect(
        &mut self,
        stamp: u64,
        now: Instant,
        configured: Option<&[String]>,
        reads: ResourceReads,
        reporting: bool,
    ) -> Sample {
        let net = if reads.bandwidth || reporting {
            network()
        } else {
            BTreeMap::new()
        };
        let disks = if reads.disk_io {
            disks()
        } else {
            BTreeMap::new()
        };
        let mut selected = configured
            .filter(|items| !items.is_empty())
            .map_or_else(|| default_network(&net), |v| v.to_vec());
        selected.retain(|name| net.contains_key(name));
        if selected.is_empty() {
            selected = default_network(&net);
        }
        selected.sort_unstable();
        let (memory, swap, total) = memory();
        let (load1, load5, load15, uptime) = uptime_and_load();
        let (tcp, established) = if reads.tcp { tcp() } else { (None, None) };
        let mut s = Sample {
            at_ms: stamp,
            system_at_ms: stamp,
            mem: memory.filter(|_| reads.memory),
            mem_total: total,
            swap: swap.filter(|_| reads.swap),
            load1: load1.filter(|_| reads.load),
            load5: load5.filter(|_| reads.load),
            load15: load15.filter(|_| reads.load),
            uptime,
            tcp,
            tcp_established: established,
            volumes: if reads.storage || reporting {
                volumes()
            } else {
                Vec::new()
            },
            temp_c: if reads.temperature {
                temperature()
            } else {
                None
            },
            interfaces: net
                .iter()
                .take(if reporting { 64 } else { 0 })
                .map(|(name, c)| Interface {
                    name: name.clone(),
                    rx_counter: c.read,
                    tx_counter: c.write,
                    selected: selected.contains(name),
                })
                .collect(),
            ..Sample::default()
        };
        if let Some((prior, old_net, old_disk)) = self.previous.take() {
            let elapsed = now.saturating_duration_since(prior).as_secs_f64();
            if elapsed > 0.0 {
                if reads.bandwidth && selected == self.selected {
                    if let Some(delta) = difference(&old_net, &net, selected.iter()) {
                        s.rx_bytes = delta.read;
                        s.tx_bytes = delta.write;
                        s.rx_bps = Some(delta.read as f64 / elapsed);
                        s.tx_bps = Some(delta.write as f64 / elapsed);
                    }
                }
                if old_disk.keys().eq(disks.keys())
                    && let Some(delta) = difference(&old_disk, &disks, disks.keys())
                {
                    s.disk_read_bps = Some(delta.read as f64 / elapsed);
                    s.disk_write_bps = Some(delta.write as f64 / elapsed);
                }
            }
        }
        self.selected = selected;
        self.previous = Some((now, net, disks));
        s
    }
}

fn difference<'a>(
    before: &BTreeMap<String, Counters>,
    after: &BTreeMap<String, Counters>,
    keys: impl Iterator<Item = &'a String>,
) -> Option<Counters> {
    let mut change = Counters { read: 0, write: 0 };
    let mut seen = false;
    for key in keys {
        let a = before.get(key)?;
        let b = after.get(key)?;
        change.read = change.read.checked_add(b.read.checked_sub(a.read)?)?;
        change.write = change.write.checked_add(b.write.checked_sub(a.write)?)?;
        seen = true;
    }
    seen.then_some(change)
}

fn lines(path: &str, mut each: impl FnMut(&str)) -> bool {
    let Ok(file) = File::open(path) else {
        return false;
    };
    for line in BufReader::with_capacity(8192, file.take(64 << 20)).lines() {
        match line {
            Ok(s) => each(&s),
            Err(_) => return false,
        }
    }
    true
}

fn memory() -> (Option<f64>, Option<f64>, Option<u64>) {
    let mut counters = BTreeMap::new();
    lines("/proc/meminfo", |line| {
        if let Some((key, value)) = line.split_once(':')
            && let Some(number) = value
                .split_ascii_whitespace()
                .next()
                .and_then(|x| x.parse::<u64>().ok())
        {
            counters.insert(key.to_owned(), number.saturating_mul(1024));
        }
    });
    let total = counters.get("MemTotal").copied().filter(|n| *n > 0);
    let available = counters.get("MemAvailable").copied().unwrap_or_else(|| {
        ["MemFree", "Buffers", "Cached"]
            .iter()
            .map(|k| counters.get(*k).copied().unwrap_or(0))
            .sum()
    });
    let mem_pct = total.map(|n| 100.0 * n.saturating_sub(available) as f64 / n as f64);
    let swap = counters.get("SwapTotal").copied().map(|n| {
        if n == 0 {
            return 0.0;
        }
        let free = counters.get("SwapFree").copied().unwrap_or(0);
        100.0 * n.saturating_sub(free) as f64 / n as f64
    });
    (mem_pct, swap, total)
}

fn uptime_and_load() -> (Option<f64>, Option<f64>, Option<f64>, Option<u64>) {
    let values = fs::read_to_string("/proc/loadavg").unwrap_or_default();
    let mut it = values
        .split_ascii_whitespace()
        .take(3)
        .map(|n| n.parse::<f64>().ok().filter(|v| v.is_finite() && *v >= 0.0));
    let uptime = fs::read_to_string("/proc/uptime").ok().and_then(|s| {
        s.split_ascii_whitespace()
            .next()?
            .split('.')
            .next()?
            .parse()
            .ok()
    });
    (
        it.next().flatten(),
        it.next().flatten(),
        it.next().flatten(),
        uptime,
    )
}

fn tcp() -> (Option<u64>, Option<u64>) {
    let (mut total, mut established) = (0, 0);
    let mut read = false;
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        read |= lines(path, |line| {
            let mut fields = line.split_ascii_whitespace();
            if fields.next().is_some_and(|name| name.ends_with(':'))
                && let Some(state) = fields.nth(2)
            {
                total += 1;
                established += u64::from(state == "01");
            }
        });
    }
    (read.then_some(total), read.then_some(established))
}

fn network() -> BTreeMap<String, Counters> {
    let mut out = BTreeMap::new();
    lines("/proc/net/dev", |line| {
        let Some((name, payload)) = line.split_once(':') else {
            return;
        };
        let name = name.trim();
        if name == "lo" || name.is_empty() {
            return;
        }
        let mut fields = payload.split_ascii_whitespace();
        if let (Some(rx), Some(tx)) = (fields.next(), fields.nth(7))
            && let (Ok(read), Ok(write)) = (rx.parse(), tx.parse())
        {
            out.insert(name.to_owned(), Counters { read, write });
        }
    });
    out
}

fn default_network(net: &BTreeMap<String, Counters>) -> Vec<String> {
    let mut best: Option<(String, u64)> = None;
    lines("/proc/net/route", |line| {
        let f: Vec<_> = line.split_ascii_whitespace().collect();
        if f.len() >= 8
            && f[1] == "00000000"
            && f[7] == "00000000"
            && net.contains_key(f[0])
            && let (Ok(flags), Ok(metric)) = (u64::from_str_radix(f[3], 16), f[6].parse::<u64>())
            && flags & 1 != 0
            && best.as_ref().is_none_or(|(_, p)| metric < *p)
        {
            best = Some((f[0].to_owned(), metric));
        }
    });
    if best.is_none() {
        lines("/proc/net/ipv6_route", |line| {
            let f: Vec<_> = line.split_ascii_whitespace().collect();
            if f.len() >= 10
                && f[0] == "00000000000000000000000000000000"
                && f[1] == "00"
                && net.contains_key(f[9])
                && let (Ok(flags), Ok(metric)) =
                    (u64::from_str_radix(f[8], 16), u64::from_str_radix(f[5], 16))
                && flags & 1 != 0
                && best.as_ref().is_none_or(|(_, p)| metric < *p)
            {
                best = Some((f[9].to_owned(), metric));
            }
        });
    }
    if let Some((name, _)) = best {
        vec![name]
    } else if net.len() == 1 {
        net.keys().cloned().collect()
    } else {
        Vec::new()
    }
}

fn disks() -> BTreeMap<String, Counters> {
    let mut out = BTreeMap::new();
    lines("/proc/diskstats", |line| {
        let f: Vec<_> = line.split_ascii_whitespace().collect();
        if f.len() < 14
            || ["loop", "ram", "zram"]
                .iter()
                .any(|prefix| f[2].starts_with(prefix))
        {
            return;
        }
        // 对齐设备列表的汇总口径，物理盘和分区分别保留，排除虚拟内存盘。
        if let (Ok(read), Ok(write)) = (f[5].parse::<u64>(), f[9].parse::<u64>()) {
            out.insert(
                f[2].to_owned(),
                Counters {
                    read: read.saturating_mul(512),
                    write: write.saturating_mul(512),
                },
            );
        }
    });
    out
}

fn unescape_mount(path: &str) -> String {
    path.replace(r"\040", " ")
        .replace(r"\011", "\t")
        .replace(r"\012", "\n")
        .replace(r"\134", "\\")
}

fn volumes() -> Vec<Volume> {
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let allowed = [
        "ext2", "ext3", "ext4", "xfs", "btrfs", "overlay", "vfat", "exfat", "ntfs3", "zfs", "f2fs",
        "ubifs",
    ];
    lines("/proc/self/mountinfo", |line| {
        let Some((a, b)) = line.split_once(" - ") else {
            return;
        };
        let Some(root) = a.split_ascii_whitespace().nth(4) else {
            return;
        };
        let mut right = b.split_ascii_whitespace();
        let (Some(fs), Some(device)) = (right.next(), right.next()) else {
            return;
        };
        let mount = unescape_mount(root);
        if found.len() >= 32 || !allowed.contains(&fs) || seen.contains(&mount) {
            return;
        }
        let Ok(path) = CString::new(mount.as_bytes()) else {
            return;
        };
        let mut values = MaybeUninit::<libc::statvfs>::uninit();
        // libc 只在调用成功时写入完整的 statvfs 结构。
        let result = unsafe { libc::statvfs(path.as_ptr(), values.as_mut_ptr()) };
        if result != 0 {
            return;
        }
        let v = unsafe { values.assume_init() };
        if v.f_blocks == 0 || v.f_bfree > v.f_blocks || v.f_bavail > v.f_blocks {
            return;
        }
        let block_size = v.f_frsize.max(1);
        seen.insert(mount.clone());
        found.push(Volume {
            mount,
            device: unescape_mount(device),
            fs: fs.to_owned(),
            total: v.f_blocks.saturating_mul(block_size),
            used: (v.f_blocks - v.f_bfree).saturating_mul(block_size),
            available: v.f_bavail.saturating_mul(block_size),
        });
    });
    found.sort_unstable_by(|a, b| a.mount.cmp(&b.mount));
    found
}

fn temperature() -> Option<f64> {
    temperature_in(
        Path::new("/sys/class/hwmon"),
        Path::new("/sys/class/thermal"),
    )
}

fn temperature_in(hwmon: &Path, thermal: &Path) -> Option<f64> {
    fn paths(dir: &Path, prefix: &'static str) -> impl Iterator<Item = PathBuf> + use<> {
        fs::read_dir(dir)
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .filter_map(move |e| {
                e.file_name()
                    .to_str()?
                    .starts_with(prefix)
                    .then(|| e.path())
            })
    }
    let label = |path: PathBuf| {
        fs::read_to_string(path)
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
    };
    let mut best = None;
    let mut consider = |rank: u8, path: &Path| {
        if let Some(v) = fs::read_to_string(path)
            .ok()
            .and_then(|s| s.trim().parse::<i32>().ok())
            .filter(|v| (-40000..=150000).contains(v))
        {
            best = best.max(Some((rank, v)));
        }
    };
    // CPU 封装与硬盘、主板不是同一测量对象。优先选封装，然后选 CPU 核心。
    for dev in paths(hwmon, "hwmon").take(32) {
        let chip = label(dev.join("name"));
        for input in paths(&dev, "temp").take(128) {
            let Some(base) = input
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_suffix("_input"))
            else {
                continue;
            };
            let sensor = label(dev.join(format!("{base}_label")));
            let rank = if sensor.starts_with("package id") || sensor == "tdie" {
                5
            } else if sensor == "tctl" {
                4
            } else if chip == "coretemp"
                || chip == "k10temp"
                || sensor.starts_with("core ")
                || sensor == "cpu"
            {
                3
            } else {
                1
            };
            consider(rank, &input);
        }
    }
    for zone in paths(thermal, "thermal_zone").take(64) {
        let sensor = label(zone.join("type"));
        let rank = if sensor == "x86_pkg_temp" {
            4
        } else if sensor.contains("cpu") {
            3
        } else {
            1
        };
        consider(rank, &zone.join("temp"));
    }
    best.map(|(_, v)| f64::from(v) / 1000.0)
}

#[cfg(test)]
mod temperature_tests {
    use super::*;
    #[test]
    fn prefers_cpu_package_over_disk_and_ignores_thresholds() {
        let root = std::env::temp_dir().join(format!("mfstatus-thermal-{}", std::process::id()));
        let hw = root.join("hwmon");
        let thermal = root.join("thermal");
        let cpu = hw.join("hwmon0");
        let disk = hw.join("hwmon1");
        fs::create_dir_all(&cpu).unwrap();
        fs::create_dir_all(&disk).unwrap();
        fs::write(cpu.join("name"), "coretemp").unwrap();
        fs::write(cpu.join("temp1_input"), "42000").unwrap();
        fs::write(cpu.join("temp1_label"), "Package id 0").unwrap();
        fs::write(cpu.join("temp2_input"), "45000").unwrap();
        fs::write(cpu.join("temp2_label"), "Core 0").unwrap();
        fs::write(cpu.join("temp1_crit"), "105000").unwrap();
        fs::write(disk.join("name"), "nvme").unwrap();
        fs::write(disk.join("temp1_input"), "60000").unwrap();
        assert_eq!(temperature_in(&hw, &thermal), Some(42.0));
        fs::remove_file(cpu.join("temp1_input")).unwrap();
        assert_eq!(temperature_in(&hw, &thermal), Some(45.0));
        fs::remove_dir_all(&cpu).unwrap();
        assert_eq!(temperature_in(&hw, &thermal), Some(60.0));
        fs::remove_dir_all(root).unwrap();
        assert_eq!(temperature_in(&hw, &thermal), None);
    }
}

pub fn location_network() -> Option<String> {
    // 只提供本机已分配的全球单播前缀，不上传设备地址的后 64 位。
    let routes = default_network(&network());
    let mut candidates = Vec::new();
    lines("/proc/net/if_inet6", |line| {
        let v: Vec<_> = line.split_ascii_whitespace().collect();
        if v.len() != 6 || v[3] != "00" || v[0].len() != 32 || !v[0].is_ascii() {
            return;
        }
        let Ok(x) = u128::from_str_radix(v[0], 16) else {
            return;
        };
        let high = (x >> 64) as u64;
        if high >> 61 != 1 || high >> 32 == 0x20010db8 {
            return;
        }
        let name = v[5];
        if name.starts_with("wg") || name.contains("tun") || name.starts_with("veth") {
            return;
        }
        let priority = if routes.iter().any(|n| n == name) {
            0
        } else if name.starts_with("ppp") || name.starts_with("eth") || name.starts_with("en") {
            1
        } else if name == "br-lan" {
            2
        } else {
            return;
        };
        candidates.push((priority, high));
    });
    candidates.sort_unstable();
    candidates
        .first()
        .map(|(_, hi)| format!("{}/64", std::net::Ipv6Addr::from(u128::from(*hi) << 64)))
}

#[cfg(test)]
mod counter_tests {
    use super::*;
    #[test]
    fn a_reset_or_missing_interface_invalidates_the_rate() {
        let a = BTreeMap::from([
            (
                "x".into(),
                Counters {
                    read: 10,
                    write: 20,
                },
            ),
            ("y".into(), Counters { read: 4, write: 8 }),
        ]);
        let mut b = a.clone();
        b.get_mut("x").unwrap().read = 9;
        assert!(difference(&a, &b, a.keys()).is_none());
        b.remove("x");
        assert!(difference(&a, &b, a.keys()).is_none());
        assert_eq!(difference(&a, &a, a.keys()).unwrap().read, 0);
    }
}
