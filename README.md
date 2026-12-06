# mfstatus

自托管的节点监控控制台。管控端使用 Go 和 SQLite，运行在 Docker 中。探针使用 Rust，在 Linux 节点主动上报。

## 功能

- 节点接入、分组、状态、资源详情和历史曲线。节点密钥独立，签发时显示一次。
- CPU、内存、Swap、负载、磁盘使用和读写、接口流量、TCP 连接数及温度。
- 主动 TCPing 按目标指定来源节点，查看延迟、抖动、失败率和历史趋势。
- 流量配额、账期重置、用量校准、阈值提示、到期提醒和续费记录。
- 节点可单独或批量调整上报间隔、任务轮询间隔及 CPU 上报方式。详情页显示已应用和待应用的配置版本。

## CPU 上报口径

默认用峰值模式。Agent 每秒读取 Linux 的整机 CPU 计数器，计算相邻读取之间的使用率。每次上报只携带当前上报窗口中最高的一个有效秒级样本。控制台切成平均值后，Agent 在上报窗口起点和终点取计数器差值。默认监控上报为 **30 秒**，策略轮询为 **60 秒**，TCPing 结果与监控共用上报请求。

峰值样本按有效覆盖时长标注。计数器重置、调度跳过和缺少数据以缺测处理。历史曲线对峰值取分桶最大值，对平均值按有效覆盖时长加权。切换方式前后的采样分别保留。

## Docker 管控端

需要 Linux Docker 和 Docker Compose。示例通过宿主机回环地址和 SSH 隧道访问。镜像以 UID 10001 运行，SQLite 和管理员密码文件需对该 UID 可读写或可读。

```sh
docker build -t mfstatus:local .
sudo install -d -m 0700 -o 10001 -g 10001 deploy/data
sudo install -d -m 0700 deploy/secrets
sudo sh -c 'umask 077; test ! -e deploy/secrets/admin-password && openssl rand -hex 24 >deploy/secrets/admin-password'
sudo chown 10001:10001 deploy/secrets/admin-password
docker compose -f deploy/compose.yaml up -d
ssh -N -L 18088:127.0.0.1:18088 管控主机
```

访问 [本地控制台](http://127.0.0.1:18088)。首次登录使用上面生成的管理员密码。该示例适合 SSH 隧道下的管理和验收。跨主机 Agent 接入和浏览器管理可以通过已有的 HTTPS 反向代理。将 `MFSTATUS_PROXY_NETWORK` 设为代理所在的 Docker 网络，再执行 `docker compose -f deploy/compose.https.yaml up -d`（从回环模式切换时沿用同一 Compose 项目、数据目录及密码文件）。将 HTTPS 域名的请求转发到 `http://mfstatus:8080`，保留客户端请求的 `Host`，并让该域名使用有效证书。Agent 使用这个 HTTPS URL。上报和策略分别走 `/api/agent/report` 和 `/api/agent/policy`，反代需要透传 Agent 的认证请求头。

数据保存在挂载的 `data/mfstatus.sqlite`，停机备份数据目录可以同时保存 SQLite 的 WAL 状态。保留天数可用 `-metric-days` 和 `-probe-days` 修改，默认 31 天和 14 天。流量日累计独立保留，删除历史曲线采样不会改变本期用量。账期缺省使用 Asia/Taipei，重置日超出当月天数时使用月末。流量增量按采样结束时刻计入账期。

## Rust Agent

从仓库根目录构建 Linux amd64 或 arm64 二进制。macOS 可以使用支持目标平台的 Docker Buildx。

```sh
docker buildx build --platform linux/amd64 --output type=local,dest=bin/linux-amd64 agent
docker buildx build --platform linux/arm64 --output type=local,dest=bin/linux-arm64 agent
```

在控制台添加节点，使用界面给出的命令初始化。命令通过标准输入接收节点密钥，配置保存为 0600。

```sh
mfstatus-agent init -server https://monitor.example.net -node 节点ID
mfstatus-agent -config /etc/mfstatus/agent.json
```

部署时根据节点架构安装到 `/usr/local/bin/mfstatus-agent`。仓库提供 systemd、OpenRC、OpenWrt/procd 启动模板。systemd 和 OpenRC 模板使用 `mfstatus` 系统用户，需要让该用户拥有配置文件和父目录。procd 模板使用路由器的默认服务账户。普通采集读取 `/proc`、`/sys` 和本地文件系统用量。节点可在面板指定计量接口，自动模式优先选默认路由接口。

Agent 短时断连后会在下一次成功上报时补发，内存队列最多保留 24 次资源采样及 128 次 TCPing 结果。面板以节点和采样时间为键去重。网络质量的失败率按 TCP 连接尝试统计，抖动是相邻成功连接用时差的平均值。

## 本地开发

```sh
go test ./...
MFSTATUS_ADMIN_PASSWORD='仅用于本地演示的足够长密码' go run ./cmd/mfstatus -dev-http -demo -db data/demo.sqlite
cd agent && cargo test --locked
```

演示数据仅用于回环地址的测试进程。实际接入从控制台新建节点开始。
