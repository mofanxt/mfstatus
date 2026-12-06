mod cpu;
mod model;
mod processes;
mod runner;
mod system;
mod windows;

use reqwest::{Url, redirect::Policy};
use serde::{Deserialize, Serialize};
use std::env;
use std::error::Error;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;
const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    server: String,
    node_id: String,
    token: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    allow_http: bool,
}

impl Config {
    fn validate(&mut self) -> Result<()> {
        let addr = Url::parse(&self.server).map_err(|_| "面板 URL 无效")?;
        if addr.host().is_none()
            || !addr.username().is_empty()
            || addr.password().is_some()
            || addr.query().is_some()
            || addr.fragment().is_some()
            || !(addr.scheme() == "https" || addr.scheme() == "http" && self.allow_http)
        {
            return Err("面板地址须为 HTTPS，可信的本地测试可显式设置 -allow-http".into());
        }
        if self.node_id.len() != 24 || !self.node_id.bytes().all(|ch| ch.is_ascii_hexdigit()) {
            return Err("节点 ID 不合法".into());
        }
        if self.token.len() != 43
            || !self
                .token
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-' || ch == b'_')
        {
            return Err("节点密钥格式不合法".into());
        }
        self.server = addr.as_str().trim_end_matches('/').to_owned();
        Ok(())
    }
}

struct Options {
    init: bool,
    enroll: bool,
    config: PathBuf,
    server: String,
    node: String,
    allow_http: bool,
}

fn options(args: impl IntoIterator<Item = String>) -> Result<Options> {
    let mut args = args.into_iter().peekable();
    let is_init = args.peek().is_some_and(|s| s == "init" || s == "enroll");
    let enroll = is_init && args.next().as_deref() == Some("enroll");
    let mut config = Options {
        init: is_init,
        enroll,
        config: PathBuf::from("/etc/mfstatus/agent.json"),
        server: String::new(),
        node: String::new(),
        allow_http: false,
    };
    while let Some(arg) = args.next() {
        let (flag, inline) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(key, value)| (key, Some(value)));
        let mut next = || -> Result<String> {
            inline
                .map(str::to_owned)
                .or_else(|| args.next())
                .ok_or_else(|| "参数缺少值".into())
        };
        match flag.trim_start_matches('-') {
            "config" => config.config = PathBuf::from(next()?),
            "server" if is_init => config.server = next()?,
            "node" if is_init => config.node = next()?,
            "allow-http" if is_init => config.allow_http = true,
            _ => return Err("参数无效，运行 mfstatus-agent -help 查看用法".into()),
        }
    }
    Ok(config)
}

fn load(path: &Path) -> Result<Config> {
    let file = File::open(path)?;
    let info = file.metadata()?;
    if !info.is_file() || info.permissions().mode() & 0o077 != 0 || info.len() > 8192 {
        return Err("Agent 配置须为权限 0600 的普通文件".into());
    }
    let mut cfg: Config = serde_json::from_reader(file.take(8192)).map_err(|_| "Agent 配置无效")?;
    cfg.validate()?;
    Ok(cfg)
}

fn initialize(options: Options) -> Result<()> {
    eprintln!("请粘贴节点密钥并回车。");
    let mut token = String::new();
    io::BufReader::new(io::stdin().lock().take(256)).read_line(&mut token)?;
    let mut cfg = Config {
        server: options.server,
        node_id: options.node,
        token: token.trim().to_owned(),
        allow_http: options.allow_http,
    };
    cfg.validate()?;
    if let Some(dir) = options
        .config
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
    {
        fs::DirBuilder::new()
            .mode(0o700)
            .recursive(true)
            .create(dir)?;
    }
    let mut handle = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&options.config)?;
    let write = (|| -> Result<()> {
        serde_json::to_writer_pretty(&mut handle, &cfg)?;
        handle.write_all(b"\n")?;
        handle.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write {
        drop(handle);
        let _ = fs::remove_file(&options.config);
        return Err(error);
    }
    println!("Agent 配置已保存。");
    Ok(())
}

async fn enroll(o: Options, client: reqwest::Client) -> Result<()> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let mut input = String::new();
    io::BufReader::new(io::stdin().lock().take(256)).read_line(&mut input)?;
    let grant = input.trim();
    if grant.len() != 43
        || !grant
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err("安装授权格式无效".into());
    }
    let pending = o.config.with_extension("pending.json");
    let existing = o.config.try_exists()?;
    let cfg = if existing {
        load(&o.config)?
    } else if pending.try_exists()? {
        load(&pending)?
    } else {
        let mut bytes = [0u8; 32];
        File::open("/dev/urandom")?.read_exact(&mut bytes)?;
        let mut cfg = Config {
            server: o.server.clone(),
            node_id: o.node.clone(),
            allow_http: o.allow_http,
            token: URL_SAFE_NO_PAD.encode(bytes),
        };
        cfg.validate()?;
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&pending)?;
        if let Err(err) = serde_json::to_writer(&mut f, &cfg)
            .map_err(io::Error::other)
            .and_then(|_| f.sync_all())
        {
            drop(f);
            let _ = fs::remove_file(&pending);
            return Err(err.into());
        }
        cfg
    };
    if cfg.node_id != o.node
        || cfg.server != o.server.trim_end_matches('/')
        || cfg.allow_http != o.allow_http
    {
        return Err("现有配置属于另一节点或面板，已保留".into());
    }
    let response = client
        .post(format!("{}/api/agent/enroll", cfg.server))
        .bearer_auth(grant)
        .header("X-MF-Node", &cfg.node_id)
        .json(&serde_json::json!({"token":cfg.token}))
        .send()
        .await?;
    if !response.status().is_success() {
        return Err(format!("面板未接受本次授权（HTTP {}）", response.status()).into());
    }
    if !existing {
        fs::rename(pending, &o.config)?;
        if let Some(dir) = o.config.parent() {
            File::open(dir)?.sync_all()?;
        }
    }
    println!("节点授权已确认。");
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args
        .iter()
        .any(|arg| arg == "-version" || arg == "--version")
    {
        println!("{VERSION}");
        return Ok(());
    }
    if args
        .iter()
        .any(|arg| arg == "-help" || arg == "--help" || arg == "-h")
    {
        println!(
            "mfstatus-agent [-config 路径]\nmfstatus-agent enroll -server URL -node ID [-config 路径]（授权从标准输入读取）\nmfstatus-agent init -server URL -node ID [-config 路径] [-allow-http]"
        );
        return Ok(());
    }
    let options = options(args)?;
    if options.init && !options.enroll {
        return initialize(options);
    }
    if !cfg!(target_os = "linux") {
        return Err("Agent 采集需要 Linux /proc 和 /sys".into());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .pool_idle_timeout(Duration::from_secs(180))
        .redirect(Policy::none())
        .build()?;
    if options.enroll {
        return enroll(options, client).await;
    }
    runner::run(load(&options.config)?, client).await
}
