use crate::cpu::CpuWindow;
use crate::model::{Policy, Probe, Report, Sample, Target};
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
            || !(1..=policy.report_seconds).contains(&policy.cpu_sample_seconds)
            || policy.system_sample_seconds > policy.report_seconds
            || policy.process_sample_seconds > policy.report_seconds
            || !(1..=64).contains(&policy.task_batch)
            || !(1..=32).contains(&policy.probe_concurrency)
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
    sample: Sample,
    version: i64,
}

async fn location(server: &str, client: &Client) -> Option<String> {
    // 只保留国家代码，不保存出口 IP。兼容源站直连与 Cloudflare 代理。
    for url in [
        format!("{server}/cdn-cgi/trace"),
        "https://www.cloudflare.com/cdn-cgi/trace".to_string(),
    ] {
        let Ok(resp) = client.get(url).send().await else {
            continue;
        };
        if !resp.status().is_success() || resp.content_length().is_some_and(|l| l > 4096) {
            continue;
        }
        let mut resp = resp;
        let mut body = Vec::new();
        while let Ok(Some(chunk)) = resp.chunk().await {
            if body.len() + chunk.len() > 4096 {
                break;
            }
            body.extend_from_slice(&chunk);
        }
        if let Ok(s) = std::str::from_utf8(&body)
            && let Some(code) = s.lines().find_map(|l| l.strip_prefix("loc="))
            && code.len() == 2
            && code != "XX"
            && code.bytes().all(|c| c.is_ascii_uppercase())
        {
            return Some(code.to_owned());
        }
    }
    None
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
    let (country_tx, country_rx) = watch::channel(None);
    let gc = conn.clone();
    tokio::spawn(async move {
        loop {
            let code = location(&gc.cfg.server, &gc.client).await;
            let wait = if code.is_some() { 86400 } else { 1800 };
            if code.is_some() {
                country_tx.send_replace(code);
            }
            sleep(Duration::from_secs(wait)).await;
        }
    });
    let reporter = tokio::spawn(report(conn, window_rx, probe_rx, country_rx));

    let mut settings = Policy::default();
    let now = Instant::now();
    let mut cpu = CpuWindow::default();
    cpu.reset(now.into_std());
    let mut system = system::Collector::default();
    let mut cached = Sample::default();
    let mut sys_window = crate::windows::SystemWindow::default();
    let mut due = now + Duration::from_secs(settings.report_seconds);
    let mut cpu_due = now + Duration::from_secs(1);
    let mut sys_due = now;
    let mut procs = crate::processes::Collector::default();
    let mut proc_due = now;
    let mut term = signal::unix::signal(signal::unix::SignalKind::terminate())?;
    let interrupt = signal::ctrl_c();
    tokio::pin!(interrupt);
    loop {
        // 合并几乎重合的常规采集与上报边界，避免毫秒级短片段放大速率。
        let sys_wake = if due.saturating_duration_since(sys_due) < Duration::from_millis(100) {
            due
        } else {
            sys_due
        };
        let proc_wake = if settings.process_sample_seconds == 0
            || due.saturating_duration_since(proc_due) < Duration::from_millis(100)
        {
            due
        } else {
            proc_due
        };
        tokio::select! {
            msg = policies.changed() => {
                msg?;
                let next = policies.borrow_and_update().clone();
                if next.report_seconds != settings.report_seconds || next.cpu_mode != settings.cpu_mode || next.cpu_sample_seconds!=settings.cpu_sample_seconds || next.aggregations!=settings.aggregations || next.system_sample_seconds!=settings.system_sample_seconds || next.interfaces!=settings.interfaces {
                    let now=Instant::now();
                    due=now+Duration::from_secs(next.report_seconds);
                    cpu_due=now+Duration::from_secs(next.cpu_sample_seconds);
                    cpu.set_cadence(next.cpu_sample_seconds);cpu.reset(now.into_std());
                }
                if next.system_sample_seconds!=settings.system_sample_seconds || next.report_seconds!=settings.report_seconds || next.interfaces!=settings.interfaces || next.aggregations!=settings.aggregations || next.cpu_mode!=settings.cpu_mode || next.cpu_sample_seconds!=settings.cpu_sample_seconds {
                   sys_due=Instant::now();system=system::Collector::default();sys_window=crate::windows::SystemWindow::default();cached=Sample::default();
                }
                if next.process_sample_seconds!=settings.process_sample_seconds || next.report_seconds!=settings.report_seconds || next.cpu_mode!=settings.cpu_mode || next.cpu_sample_seconds!=settings.cpu_sample_seconds || next.aggregations!=settings.aggregations || next.system_sample_seconds!=settings.system_sample_seconds || next.interfaces!=settings.interfaces {
                    procs=crate::processes::Collector::default();proc_due=Instant::now();
                }
                settings = next;
            }
            _ = tokio::time::sleep_until(if settings.choice("cpu").enabled(){due.min(cpu_due).min(sys_wake).min(proc_wake)}else{due.min(sys_wake).min(proc_wake)}) => {
                let now = Instant::now();
                let stamp=unix_ms();
                if settings.choice("cpu").enabled() && now>=cpu_due {
                    cpu.tick(now.into_std());
                    cpu_due+=Duration::from_secs(settings.cpu_sample_seconds);
                    if cpu_due<=now{cpu_due=now+Duration::from_secs(settings.cpu_sample_seconds);}
                }
                let reporting=now>=due;
                let summary=reporting.then(||cpu.finish(now.into_std(),settings.choice("cpu")));
                let sys_interval=settings.system_interval();
                let regular=now>=sys_wake || reporting;
                let scan=settings.process_sample_seconds!=0 && (now>=proc_wake || reporting);
                let mut snapshot=None;
                if regular || scan {
                    let filters=settings.interfaces.clone();let reads=system::ResourceReads::from_policy(&settings);
                    let mut collector=std::mem::take(&mut system);
                    let mut processes=std::mem::take(&mut procs); let interval=settings.process_sample_seconds;
                    if let Ok((sc,pc,reading,ranks))=tokio::task::spawn_blocking(move||{
                        let sample=regular.then(||collector.collect(stamp,now.into_std(),filters.as_deref(),reads,reporting));
                        if scan{processes.scan(std::path::Path::new("/proc"),now.into_std(),interval)}
                        let ranks=(reporting&&scan).then(||processes.finish());
                        (collector,processes,sample,ranks)
                    }).await{system=sc;procs=pc;snapshot=ranks;if let Some(reading)=reading{sys_window.observe(now.into_std(),&reading,&settings);cached=reading;}}
                    else{cached=Sample::default();sys_window=crate::windows::SystemWindow::default();}
                    if regular{sys_due=now+Duration::from_secs(sys_interval);}
                    if scan{proc_due=now+Duration::from_secs(interval);}
                }
                if let Some((peak,avg,covered))=summary {
                    // 边界已读过 CPU，下个窗口从这里开始计算采集间隔。
                    cpu_due=due+Duration::from_secs(settings.cpu_sample_seconds);
                    let mut sample=cached.clone();
                    sample.processes=snapshot;
                    sample.at_ms=stamp;sample.cpu_peak=peak;sample.cpu_avg=avg;sample.cpu_covered_ms=covered;
                    sys_window.finish(&mut sample,&settings);
                    if window_tx.try_send(Window{sample,version:settings.version}).is_err() {eprintln!("上报队列已满，跳过一个周期");}
                    due+=Duration::from_secs(settings.report_seconds);
                    if due<=now{due=now+Duration::from_secs(settings.report_seconds);}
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
                    // 管控回退到旧版时能力字段会消失，即使策略编号相同也须停止附加排行。
                    if current.version == policy.version
                        && current.process_sample_seconds == policy.process_sample_seconds
                    {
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
    country: watch::Receiver<Option<String>>,
) {
    let mut host = system::host();
    let mut prefix = system::location_network();
    let mut geo_due = Instant::now() + Duration::from_secs(900);
    let mut samples = Vec::new();
    let mut probes = Vec::new();
    while let Some(w) = windows.recv().await {
        let Window { sample, version } = w;
        host.country_code = country.borrow().clone();
        // 排行只保存最新窗口，重传旧指标时无需逐窗重复携带进程名。
        if let Some(last) = samples.last_mut() {
            let previous: &mut Sample = last;
            previous.processes = None
        }
        retain(&mut samples, sample, 24);
        while let Ok(probe) = results.try_recv() {
            retain(&mut probes, probe, 128);
        }
        if Instant::now() >= geo_due {
            prefix = system::location_network();
            geo_due = Instant::now() + Duration::from_secs(900);
        }
        let payload = Report {
            location_network: prefix.as_deref(),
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
        && (1..=20).contains(&task.attempts)
        && (100..=10000).contains(&task.timeout_ms)
        && task.attempt_gap_ms <= 10000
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
        let mut addresses: Vec<_> = addresses
            .filter(|addr| match task.family.as_str() {
                "ipv4" => addr.is_ipv4(),
                "ipv6" => addr.is_ipv6(),
                _ => true,
            })
            .take(16)
            .collect();
        if task.family == "auto" {
            addresses.sort_by_key(|a| a.is_ipv6());
        }
        if !addresses.is_empty() {
            let (mut sum, mut jitter, mut previous) = (0.0, 0.0, None::<f64>);
            for i in 0..task.attempts {
                if i > 0 && task.attempt_gap_ms > 0 {
                    sleep(Duration::from_millis(task.attempt_gap_ms)).await;
                }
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
    let (mut batch, mut concurrent) = (20, 4);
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
                let policy=policies.borrow_and_update();batch=policy.task_batch;concurrent=policy.probe_concurrency;
                for target in policy.targets.iter().filter(|t| valid_target(t)) {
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
                for _ in 0..batch {
                    if running.len()>=concurrent {break}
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
