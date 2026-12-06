use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CpuMode {
    #[default]
    Peak,
    Average,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
pub struct Choice {
    pub peak: bool,
    pub average: bool,
}
impl Choice {
    pub const BOTH: Self = Self {
        peak: true,
        average: true,
    };
    pub fn enabled(self) -> bool {
        self.peak || self.average
    }
}

#[derive(Clone, Default, Serialize)]
pub struct WindowStat {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub average: Option<f64>,
    pub covered_ms: u64,
}

#[derive(Clone, Deserialize)]
#[serde(default)]
pub struct Policy {
    pub aggregations: Option<BTreeMap<String, Choice>>,
    pub version: i64,
    pub report_seconds: u64,
    pub poll_seconds: u64,
    pub cpu_sample_seconds: u64,
    pub system_sample_seconds: u64,
    pub process_sample_seconds: u64,
    pub task_batch: usize,
    pub probe_concurrency: usize,
    #[serde(default)]
    pub interfaces: Option<Vec<String>>,
    #[serde(default)]
    pub cpu_mode: CpuMode,
    #[serde(default)]
    pub targets: Vec<Target>,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            version: 0,
            aggregations: None,
            report_seconds: 30,
            poll_seconds: 60,
            cpu_sample_seconds: 1,
            system_sample_seconds: 1,
            // 旧管控未声明支持时，不发送额外字段。
            process_sample_seconds: 0,
            task_batch: 20,
            probe_concurrency: 4,
            interfaces: None,
            cpu_mode: CpuMode::Peak,
            targets: Vec::new(),
        }
    }
}

impl Policy {
    pub fn choice(&self, group: &str) -> Choice {
        if let Some(choices) = &self.aggregations {
            return choices.get(group).copied().unwrap_or(Choice::BOTH);
        }
        if group == "cpu" {
            Choice {
                peak: self.cpu_mode == CpuMode::Peak,
                average: self.cpu_mode == CpuMode::Average,
            }
        } else {
            Choice {
                peak: false,
                average: false,
            }
        }
    }
    pub fn system_interval(&self) -> u64 {
        // 兼容旧策略的 0。改变上报间隔不改变默认采集频率。
        self.system_sample_seconds.max(1)
    }
}
#[derive(Clone, Deserialize)]
pub struct Target {
    pub id: String,
    pub revision: i64,
    pub host: String,
    pub port: u16,
    pub family: String,
    pub enabled: bool,
    pub interval_seconds: u64,
    pub attempts: u32,
    pub timeout_ms: u64,
    #[serde(default)]
    pub attempt_gap_ms: u64,
}

#[derive(Serialize)]
pub struct Host {
    pub hostname: String,
    pub system: String,
    pub kernel: String,
    pub arch: String,
    pub cores: usize,
    pub version: &'static str,
    pub country_code: Option<String>,
}

#[derive(Clone, Default, Serialize)]
pub struct Sample {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub processes: Option<crate::processes::Snapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stats_version: Option<u8>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub stats: BTreeMap<String, WindowStat>,
    pub system_at_ms: u64,
    pub at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_avg: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_peak: Option<f64>,
    pub cpu_covered_ms: u64,
    pub mem: Option<f64>,
    pub swap: Option<f64>,
    pub mem_total: Option<u64>,
    pub load1: Option<f64>,
    pub load5: Option<f64>,
    pub load15: Option<f64>,
    pub rx_bps: Option<f64>,
    pub tx_bps: Option<f64>,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub disk_read_bps: Option<f64>,
    pub disk_write_bps: Option<f64>,
    pub tcp: Option<u64>,
    pub tcp_established: Option<u64>,
    pub temp_c: Option<f64>,
    pub uptime: Option<u64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub volumes: Vec<Volume>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub interfaces: Vec<Interface>,
}

#[derive(Clone, Serialize)]
pub struct Volume {
    pub mount: String,
    pub device: String,
    pub fs: String,
    pub total: u64,
    pub used: u64,
    pub available: u64,
}

#[derive(Clone, Serialize)]
pub struct Interface {
    pub name: String,
    pub rx_counter: u64,
    pub tx_counter: u64,
    pub selected: bool,
}

#[derive(Serialize)]
pub struct Probe {
    pub target_id: String,
    pub revision: i64,
    pub at_ms: u64,
    pub sent: u32,
    pub ok: u32,
    pub mean_ms: Option<f64>,
    pub min_ms: Option<f64>,
    pub max_ms: Option<f64>,
    pub jitter_ms: Option<f64>,
}

#[derive(Serialize)]
pub struct Report<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location_network: Option<&'a str>,
    pub host: &'a Host,
    pub applied_version: i64,
    pub samples: &'a [Sample],
    pub probes: &'a [Probe],
}

#[cfg(test)]
mod cadence_tests {
    use super::*;
    #[test]
    fn cadence_is_independent_of_report_and_poll() {
        for seconds in [10, 30, 120, 3600] {
            let p: Policy =
                serde_json::from_value(serde_json::json!({"report_seconds": seconds})).unwrap();
            assert_eq!(
                (p.cpu_sample_seconds, p.system_interval(), p.poll_seconds),
                (1, 1, 60)
            );
            let manual = Policy {
                system_sample_seconds: 7,
                cpu_sample_seconds: 3,
                ..p.clone()
            };
            assert_eq!(
                (
                    manual.cpu_sample_seconds,
                    manual.system_interval(),
                    manual.report_seconds
                ),
                (3, 7, seconds)
            );
            assert_eq!(
                Policy {
                    system_sample_seconds: 0,
                    ..p
                }
                .system_interval(),
                1
            );
        }
    }
}
