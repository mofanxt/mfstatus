mod cpu;
mod model;
mod runner;
mod system;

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
    config: PathBuf,
    server: String,
    node: String,
    allow_http: bool,
}

fn options(args: impl IntoIterator<Item = String>) -> Result<Options> {
    let mut args = args.into_iter().peekable();
    let is_init = args.peek().is_some_and(|s| s == "init");
    if is_init {
        args.next();
    }
    let mut config = Options {
        init: is_init,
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
            "mfstatus-agent [-config 路径]\nmfstatus-agent init -server URL -node ID [-config 路径] [-allow-http]"
        );
        return Ok(());
    }
    let options = options(args)?;
    if options.init {
        return initialize(options);
    }
    if !cfg!(target_os = "linux") {
        return Err("Agent 采集需要 Linux /proc 和 /sys".into());
    }
    let config = load(&options.config)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .pool_idle_timeout(Duration::from_secs(180))
        .redirect(Policy::none())
        .build()?;
    runner::run(config, client).await
}
