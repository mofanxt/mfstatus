use crate::cpu::{CpuSummary, CpuWindow};
use crate::model::{CpuMode, Policy, Probe, Report, Target};
use crate::{Config, Result, system};
use reqwest::{Client, RequestBuilder, StatusCode};
use std::collections::{BTreeMap, HashSet};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::{TcpStream, lookup_host};
use tokio::signal;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::{Instant, MissedTickBehavior, interval_at, sleep, timeout};

struct Connection {
    cfg: Config,
    client: Client,
}

impl Connection {
    fn authenticate(&self, req: RequestBuilder) -> RequestBuilder {
        req.bearer_auth(&self.cfg.token)
            .header("X-MF-Node", &self.cfg.node_id)
    }

    async fn policy(&self) -> Result<Policy> {
        let policy: Policy = self
            .authenticate(
                self.client
                    .get(format!("{}/api/agent/policy", self.cfg.server)),
            )
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        if policy.version < 1
            || !(10..=3600).contains(&policy.poll_seconds)
            || !(10..=3600).contains(&policy.report_seconds)
            || policy.targets.len() > 32
            || policy.interfaces.as_ref().is_some_and(|v| v.len() > 16)
        {
            return Err("面板下发的策略无效".into());
        }
        Ok(policy)
    }

    async fn upload(&self, report: &Report<'_>) -> reqwest::Result<StatusCode> {
        let response = self
            .authenticate(
                self.client
                    .post(format!("{}/api/agent/report", self.cfg.server)),
            )
            .json(report)
            .send()
            .await?;
        let status = response.status();
        // 响应体是很小的确认回执，完整读取后复用 HTTPS 连接。
        let _ = response.bytes().await;
        Ok(status)
    }
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

struct Window {
    captured: Instant,
    at_ms: u64,
    cpu: CpuSummary,
    policy: Policy,
}

fn retain<T>(items: &mut Vec<T>, item: T, limit: usize) {
    if items.len() >= limit {
        items.remove(0);
    }
    items.push(item);
}

pub async fn run(cfg: Config, client: Client) -> Result<()> {
    let conn = std::sync::Arc::new(Connection { cfg, client });
    let (policy_tx, mut policies) = watch::channel(Policy::default());
    let (window_tx, window_rx) = mpsc::channel(2);
    let (probe_tx, probe_rx) = mpsc::channel(128);
    tokio::spawn(poll(conn.clone(), policy_tx));
    tokio::spawn(schedule_probes(policies.clone(), probe_tx));
    let reporter = tokio::spawn(report(conn, window_rx, probe_rx));

    let mut settings = Policy::default();
    let now = Instant::now();
    let mut cpu = CpuWindow::default();
    cpu.reset(now.into_std());
    let mut tick = interval_at(now + Duration::from_secs(1), Duration::from_secs(1));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut due = now + Duration::from_secs(settings.report_seconds);
    let mut term = signal::unix::signal(signal::unix::SignalKind::terminate())?;
    let interrupt = signal::ctrl_c();
    tokio::pin!(interrupt);
    loop {
        tokio::select! {
            msg = policies.changed() => {
                msg?;
                let next = policies.borrow_and_update().clone();
                if next.report_seconds != settings.report_seconds || next.cpu_mode != settings.cpu_mode {
                    let now = Instant::now();
                    due = now + Duration::from_secs(next.report_seconds);
                    cpu.reset(now.into_std());
                }
                settings = next;
            }
            _ = tick.tick() => {
                let now = Instant::now();
                if settings.cpu_mode == CpuMode::Peak {
                    cpu.tick_peak(now.into_std());
                }
                if now >= due {
                    let summary = cpu.take(now.into_std(), settings.cpu_mode);
                    let window = Window { captured: now, at_ms: unix_ms(), cpu: summary, policy: settings.clone() };
                    if window_tx.try_send(window).is_err() {
                        eprintln!("上报队列忙，跳过一个采集周期");
                    }
                    due += Duration::from_secs(settings.report_seconds);
                    if due <= now {
                        due = now + Duration::from_secs(settings.report_seconds);
                    }
                }
            }
            _ = term.recv() => break,
            _ = &mut interrupt => break,
        }
    }
    drop(window_tx);
    let _ = timeout(Duration::from_secs(9), reporter).await;
    Ok(())
}

async fn poll(conn: std::sync::Arc<Connection>, sender: watch::Sender<Policy>) {
    let mut seconds = 60;
    loop {
        match conn.policy().await {
            Ok(policy) => {
                seconds = policy.poll_seconds;
                sender.send_if_modified(|current| {
                    if current.version == policy.version {
                        return false;
                    }
                    *current = policy;
                    true
                });
            }
            Err(error) => eprintln!("轮询策略失败：{error}"),
        }
        sleep(Duration::from_secs(seconds)).await;
    }
}

async fn report(
    conn: std::sync::Arc<Connection>,
    mut windows: mpsc::Receiver<Window>,
    mut results: mpsc::Receiver<Probe>,
) {
    let host = system::host();
    let mut system = system::Collector::default();
    let mut samples = Vec::new();
    let mut probes = Vec::new();
    while let Some(w) = windows.recv().await {
        let Window {
            captured,
            at_ms,
            cpu,
            policy,
        } = w;
        let section = tokio::task::spawn_blocking(move || {
            let mut sample =
                system.collect(at_ms, captured.into_std(), policy.interfaces.as_deref());
            match cpu.mode {
                CpuMode::Peak => sample.cpu_peak = cpu.value,
                CpuMode::Average => sample.cpu_avg = cpu.value,
            }
            sample.cpu_covered_ms = cpu.covered_ms;
            (system, sample, policy.version)
        })
        .await;
        let Ok((previous, sample, version)) = section else {
            eprintln!("读取系统指标失败，重新建立计数器基线");
            system = system::Collector::default();
            continue;
        };
        system = previous;
        retain(&mut samples, sample, 24);
        while let Ok(probe) = results.try_recv() {
            retain(&mut probes, probe, 128);
        }
        let payload = Report {
            host: &host,
            applied_version: version,
            samples: &samples,
            probes: &probes,
        };
        match conn.upload(&payload).await {
            Ok(status) if status.is_success() => {
                samples.clear();
                probes.clear();
            }
            Ok(status) => {
                eprintln!("状态上报失败：HTTP {status}");
                if [StatusCode::BAD_REQUEST, StatusCode::PAYLOAD_TOO_LARGE].contains(&status) {
                    samples.clear();
                    probes.clear();
                }
            }
            Err(error) => eprintln!("状态上报失败：{error}"),
        }
    }
}

fn valid_target(task: &Target) -> bool {
    task.enabled
        && (10..=3600).contains(&task.interval_seconds)
        && (1..=5).contains(&task.attempts)
        && (100..=5000).contains(&task.timeout_ms)
        && task.port != 0
        && !task.host.is_empty()
        && matches!(task.family.as_str(), "auto" | "ipv4" | "ipv6")
}

async fn connect(task: Target) -> Probe {
    let mut probe = Probe {
        target_id: task.id,
        revision: task.revision,
        at_ms: 0,
        sent: task.attempts,
        ok: 0,
        mean_ms: None,
        min_ms: None,
        max_ms: None,
        jitter_ms: None,
    };
    let deadline = Duration::from_millis(task.timeout_ms);
    let addresses = timeout(deadline, lookup_host((task.host.as_str(), task.port))).await;
    if let Ok(Ok(addresses)) = addresses {
        let addresses: Vec<_> = addresses
            .filter(|addr| match task.family.as_str() {
                "ipv4" => addr.is_ipv4(),
                "ipv6" => addr.is_ipv6(),
                _ => true,
            })
            .take(16)
            .collect();
        if !addresses.is_empty() {
            let (mut sum, mut jitter, mut previous) = (0.0, 0.0, None::<f64>);
            for _ in 0..task.attempts {
                let start = Instant::now();
                if let Ok(Ok(socket)) =
                    timeout(deadline, TcpStream::connect(addresses.as_slice())).await
                {
                    drop(socket);
                    let ms = start.elapsed().as_secs_f64() * 1000.0;
                    probe.min_ms = Some(probe.min_ms.map_or(ms, |p| p.min(ms)));
                    probe.max_ms = Some(probe.max_ms.map_or(ms, |p| p.max(ms)));
                    sum += ms;
                    if let Some(last) = previous {
                        jitter += (last - ms).abs()
                    }
                    previous = Some(ms);
                    probe.ok += 1;
                }
            }
            if probe.ok > 0 {
                probe.mean_ms = Some(sum / f64::from(probe.ok))
            }
            if probe.ok > 1 {
                probe.jitter_ms = Some(jitter / f64::from(probe.ok - 1))
            }
        }
    }
    probe.at_ms = unix_ms();
    probe
}

async fn schedule_probes(mut policies: watch::Receiver<Policy>, results: mpsc::Sender<Probe>) {
    struct Entry {
        target: Target,
        due: Instant,
    }
    let mut plan: BTreeMap<String, Entry> = BTreeMap::new();
    let mut active = HashSet::new();
    let mut running = JoinSet::new();
    let mut tick = interval_at(
        Instant::now() + Duration::from_secs(1),
        Duration::from_secs(1),
    );
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            changed = policies.changed() => {
                if changed.is_err() { return }
                let mut next = BTreeMap::new();
                for target in policies.borrow_and_update().targets.iter().filter(|t| valid_target(t)) {
                    let due = plan.get(&target.id)
                        .filter(|old| old.target.revision == target.revision)
                        .map_or_else(|| {
                            let offset = target.id.bytes().map(u64::from).sum::<u64>() % 8;
                            Instant::now() + Duration::from_secs(offset)
                        }, |old| old.due);
                    next.insert(target.id.clone(), Entry { target: target.clone(), due });
                }
                plan = next;
            }
            due = tick.tick() => {
                while running.len() < 4 {
                    let Some((id, entry)) = plan.iter_mut()
                        .filter(|(id, entry)| entry.due <= due && !active.contains(*id))
                        .min_by_key(|(_, entry)| entry.due)
                    else { break };
                    active.insert(id.clone());
                    entry.due = due + Duration::from_secs(entry.target.interval_seconds);
                    running.spawn(connect(entry.target.clone()));
                }
            }
            outcome = running.join_next(), if !running.is_empty() => {
                if let Some(Ok(probe)) = outcome {
                    active.remove(&probe.target_id);
                    if plan.get(&probe.target_id).is_some_and(|p| p.target.revision == probe.revision) {
                        let _ = results.try_send(probe);
                    }
                }
            }
        }
    }
}
