# mfstatus

自托管的 Linux 节点和 TCP 网络质量监控。Go 管控端运行在 Docker 中，SQLite 保存资源采样和探测历史。Rust Agent 只发起出站请求，可与其他探针同时运行。

## 控制台

- `/` 是只读前台。可按国家、分组和在线状态筛选，在卡片或列表中按名称、运行时间、延迟、丢包率和资源用量排序。卡片提供综合及三网视图，最近 24 个小时按小时展示延迟和丢包，空白时段表示没有观测。
- 前台右上角的「登录」打开标准账号和密码表单，管理员账号为 `admin`。Chrome 可提示保存和自动填充。登录成功回到原前台或后台页面，是否保存由浏览器和用户决定。
- 节点详情顶部展示处理器、内存、硬盘和带宽四张实时卡片。点击节点选择器可按名称、分组或地区搜索，键盘 `[` 和 `]` 切换上一台和下一台。资源页默认展示最近 10 分钟，同时显示 CPU、内存与 Swap、硬盘使用率、网络带宽、硬盘读写、负载、TCP 连接和传感器温度八组曲线。它们共用一次历史请求和时间范围。没有传感器的主机保留空态。登录后可展开硬盘挂载点和网络设备。
- 在资源或网络曲线上移动鼠标，提示框会列出采样时间、各指标的值和单位。手机可轻点图表查看，再点图外收起。键盘聚焦图表后，左右方向键切换采样点，Home 和 End 跳到首尾，Escape 收起。缺测值显示为「—」，长时间没有采样的区段单独提示。
- 网络质量总览用表格、卡片和 24 格走势展示每台节点的线路，支持按时段回看、运营商展开、晚高峰筛选和多来源比较。晚高峰按面板时区每天 20:00 至次日 00:00 计算。节点的网络质量页可叠加多条线路、单看延迟与抖动、拖动缩放或导出图表。分位值取所选时间粒度的平均延迟样本。也可查看各条线路，或选择同一目标横向比较各来源的延迟和连接失败率。综合延迟按成功连接数加权，失败率按尝试次数计算。三网分类可由目标名识别，也可在后台指定。
- `/admin` 是管理后台，可添加节点、签发安装授权、修改采集策略和配置 TCPing。新节点默认私有，管理员登录后能在前台看到全部节点。未登录访客只能看到明确公开且启用的节点及其监控历史。
- 资源包括 CPU、内存、Swap、平均负载、文件系统使用率、磁盘读写、实时收发速率、TCP 连接和传感器温度。服务不处理流量账单或续费。

登录页使用标准用户名和密码表单。点击密码框可使用浏览器已保存的登录信息，保存提示和账号列表均由浏览器管理。「30 天内保持登录」默认关闭。勾选后，即使关闭浏览器或重启管控，仍可沿用该会话，最长 30 天。普通登录使用会话 Cookie，服务端最长允许 24 小时。点退出会立即撤销当前会话。

## 部署

在项目根目录构建面板和供安装脚本下载的 Agent。

```sh
docker build -t mfstatus:local .
./scripts/build-agents.sh
sudo install -d -m 0700 -o 10001 -g 10001 deploy/data
sudo install -d -m 0700 deploy/secrets
sudo sh -c 'umask 077; test ! -e deploy/secrets/admin-password && openssl rand -hex 24 >deploy/secrets/admin-password'
sudo chown 10001:10001 deploy/secrets/admin-password
MFSTATUS_PROXY_NETWORK=my-proxy docker compose -f deploy/compose.https.yaml up -d
```

在现有 HTTPS 反向代理上将域名转到 `http://mfstatus:8080`，保留 Host 和 Agent 的 Authorization、X-MF-Node 请求头。`deploy/compose.yaml` 提供 SSH 隧道下的回环 HTTP 测试。对外的一键安装需要有效 HTTPS 证书。

默认保留资源曲线 31 天、TCPing 历史 14 天，可通过 `-metric-days` 和 `-probe-days` 调整。升级前使用 SQLite 在线备份或停应用后备份整个数据目录。0.2 迁移会删除旧版本的配额、流量校准和付款表，保留节点、密钥及监控历史。数据库版本 3 从升级后的真实卷采样记录全部硬盘及主分区使用率，版本 2 中没有保存的历史容量点保持空值。

## 一键接入

在后台选择「服务器列表 → 添加节点」，创建后复制安装命令，在目标 Linux 机器上以 root 执行。也可在已有节点的「安装」按钮重新签发。安装授权有效 15 分钟，仅关联一个节点。重新签发会使之前的授权失效。Agent 在本机生成并保存独立密钥，同一设备可在授权有效期内重试。

脚本从面板下载 amd64 或 arm64 程序，以 SHA-256 校验，然后建立 mfstatus 服务账户并启用 systemd、OpenRC 或 OpenWrt procd 服务。程序位于 `/usr/local/bin/mfstatus-agent`，配置位于 `/etc/mfstatus/agent.json`，权限为 0600。重复安装同一节点保留密钥和历史。安装命令含短期授权，不要发到公开渠道。

## 采集与任务

| 设置 | 行为 |
| --- | --- |
| 上报间隔 | 独立设置，默认 30 秒，可设为 10 至 3600 秒。资源和已完成的 TCPing 结果在同一请求里上传。 |
| CPU 模式与采集间隔 | 默认每秒采集，同时上报窗口内的最高使用率和有效 CPU 计数增量算出的平均使用率。单选平均值也按设置的 CPU 采集间隔读取。 |
| 常规指标采集间隔 | 带宽、内存等默认在本机每 1 秒采集一次。CPU 和其他资源可以分别设置，取值为 1 秒至当前上报周期。只改上报间隔会保留两项采集设置。带宽和磁盘读写分别用两次有效计数器的差值除以实际耗时。 |
| 策略轮询 | 默认 60 秒，独立于上报。后台显示配置版本和实际应用版本。 |
| 任务批量与并发 | 每次本地派发最多启动指定数量的到期探测，并受单节点并发上限约束。积压任务按到期时间继续派发。 |
| TCPing | 按目标选来源、域名或 IP、端口、地址族、轮次周期、尝试次数、尝试间隔及超时。自动地址族优先 IPv4。失败率按 TCP 连接尝试统计。 |
| 网速接口 | 可指定接口列表。留空或指定接口均不存在时，根据活动默认路由选择网卡。 |

数据库版本 6 将旧的自动采集（0 或未设置）迁移为 1 秒，保留手动间隔和历史。

后台「节点 → 编辑 → 每个上报窗口的指标」可分别勾选 CPU、带宽、内存、Swap、磁盘使用率、磁盘读写、系统负载、TCP 连接数及温度的峰值、平均值。默认九组均双选。两项均取消会停止上报该组的窗口统计，容量与设备清单仍按快照提供。

列表、节点详情和历史曲线的悬浮提示按策略及已有采样展示两种读数。峰值是窗口内实际采到的最高值，常规指标平均值按有效采样时长加权。首页合计按在线节点分别求和，各节点的峰值可能发生在不同时刻。升级前已有的单值读数保留为「旧采样」，已有的 CPU 峰值或平均曲线按原口径保留。峰值和平均值分开存储。长时间范围对峰值取最大值，对平均值按有效覆盖时长加权。磁盘使用率按去重后的数据文件系统汇总，排除启动分区及保留块。磁盘读写速率按设备列表合计，分区与父设备可能反映同一次 I/O。温度优先取 CPU 封装，其次取核心，没有 CPU 传感器时显示可用设备的最高实测温度。调度延迟或计数器回退会降低有效采样覆盖。Agent 短时断连可补传最近 24 次资源采样和 128 次 TCPing。

## 线路状态与缺测

首页、节点网络详情、网络质量和后台按最近一轮 TCPing 显示当前状态。连接全部成功但平均延迟达到 200 ms 时标记「高延迟」，达到 400 ms 时用红色突出。部分连接失败时保留成功连接的平均延迟。整轮没有成功连接时，显示「不可用」、100% 失败率和空延迟。该判定只描述指定来源到目标端口的 TCP 连接。

新来源未接入、尚无探测、探测过期和来源离线分别提示。最近结果的有效期考虑探测周期、超时和资源上报间隔。历史按原时间保留。在线判定取实际收到上报的时间，资源快照另按实际采样时间判断；旧批次补传不会让旧读数重新参与实时合计。网页刷新读取失败时会提示数据已停止更新。

首页资源小卡片只展示峰值。CPU、内存概览取各在线节点中最高的窗口峰值，下载和上传合计取有读数节点的窗口峰值之和。关闭峰值时卡片显示「峰值未启用」，尚未采到时显示「—」。列表、节点详情和历史仍按勾选的统计展示，TCP 延迟与失败率仍按原探测轮次计算。

## Top 5 进程

登录后打开节点的「概况」，在资源曲线下方可查看「Top 5 进程」。后台单个节点的详情也有同一份榜单。可按 CPU 或内存的峰值、平均值分别查看前五名。表格包含 PID、内核进程名、线程数、状态和两类资源的峰值与平均值。CPU 的 100% 代表一个逻辑核，多线程进程可以超过 100%。内存按 RSS 换算。指标定义见 [Linux 进程 stat 文档](https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html)。

后台「服务器列表 → 编辑」单独设置进程采集间隔，默认每 1 秒一次，0 表示关闭。每个上报周期只发送四个前五榜去重后的候选，最多 20 个进程，沿用现有上报请求。进程 CPU 由同一 PID 和启动时刻的有效计数差计算，平均值按有效采样耗时加权。已经退出或不再可读的进程，如果在本窗口排进前五，会标记「未再观测」。短于采集间隔且没有被采到的活动无法还原。

进程榜仅保留最近上报窗口。离线时标明最后上报时间。公开节点的访客、首页总览和历史接口均不返回进程名。Agent 沿用普通服务账户，只读取其可见的 `/proc/<pid>/stat`，不读取命令行参数、环境变量或可执行文件路径。

## 国家与地区

可选用 [DB-IP Country Lite](https://db-ip.com/db/download/ip-to-country-lite) MMDB，在管控机离线解析 Agent 上报来源。将解压后的文件放入 `deploy/geo/country.mmdb` 并设 `MFSTATUS_COUNTRY_DB=/geo/country.mmdb`。如果面板在代理后，仅把实际可信代理的地址段加入 `MFSTATUS_TRUSTED_PROXIES`，多个 CIDR 用逗号分隔，面板从 X-Forwarded-For 的右侧逐层核验。启用数据库后优先按后台指定的定位 IP 或 Agent 本机全球 IPv6 的 /64 前缀定位，其次查询上报来源。前缀仅用于当次查询，不写入采样或公开视图。经 NAT 或固定中转的云主机可填自己的公网定位 IP。未配置数据库或无法定位时，Agent 可通过 Cloudflare HTTPS trace 获取出口国家，仅上传两位国家代码。地理库和 trace 都基于网络出口，经代理或跨地区转发时可在后台手动指定国家。地图使用 [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/) 公共领域地理数据，IP 定位数据遵循 [DB-IP 的许可](https://db-ip.com/db/download/ip-to-country-lite)。

## 本地测试

```sh
go test -race ./...
go vet ./...
(cd agent && cargo test --locked)
MFSTATUS_ADMIN_PASSWORD='local-demo-only-password' go run ./cmd/mfstatus -dev-http -demo -db data/demo.sqlite
```

浏览器验收脚本位于 `tests/ui`。运行下面的命令可以核对首页每张卡片的读数、默认展开的八组图、网络质量、管理各页、会话和手机布局。可用 `CHROME_PATH` 指定已安装的浏览器。若同时设置 `MFSTATUS_SCREENSHOTS`，截图写入指定的本地私有目录。

```sh
(cd tests/ui && npm ci && npx playwright install chromium)
node tests/ui/chart-fixture.mjs
MFSTATUS_URL=https://panel.example.org MFSTATUS_PASSWORD_FILE=/path/to/admin-password node tests/ui/smoke.mjs
MFSTATUS_URL=https://panel.example.org MFSTATUS_PASSWORD_FILE=/path/to/admin-password node tests/ui/page-comparison.mjs
MFSTATUS_URL=https://panel.example.org MFSTATUS_PASSWORD_FILE=/path/to/admin-password node tests/ui/chart-interactions.mjs
```

曲线验收用浏览器鼠标、触屏和键盘读取提示框，逐项核对历史接口。设置 `MFSTATUS_ALL_CHARTS=1` 可遍历所有可见节点、已分配线路和跨节点对比。在持续上报的环境可设置 `MFSTATUS_VERIFY_REFRESH=1`，检查指针静止期间收到新数据后提示框仍可见。固定样本测试无需密码，覆盖零值、缺测、整轮失败和窄屏多线路排版。

`tests/ui/demo-actions.mjs` 只对独立的本机 HTTPS 演示库执行管理写操作。它会创建并删除临时分组、节点和探测目标，核对一键授权、批量策略、公开范围和密钥轮换。正式面板使用上面的只读验收。

`tests/ui/abnormal-pages.mjs` 在空的本机测试库经实际 HTTP 上报验证高延迟、部分失败、整轮失败、过期及离线后恢复。`tests/agent/cadence-failures.py` 使用一次性 Linux 容器、回环 TCP 服务、netem 和 strace 检查真实采集间隔、握手延迟、不可用、部分成功及上报重试。测试容器使用 `--network none`，挂载 Linux 版管控和 Agent 至 `/qa/panel` 和 `/qa/agent`，安装 Python、iproute2、strace 并授予 NET_ADMIN 和 SYS_PTRACE。无需生产凭据。

前台与后台内置 [flag-icons 7.3.2](https://github.com/lipis/flag-icons/tree/v7.3.2) 的地区旗帜，适用 [MIT 许可证](internal/panel/web/flags/LICENSE)。浏览器使用同源资源。

`tests/agent/processes.py` 可在同样的隔离 Linux 环境运行，核对真实进程 CPU、RSS、短命进程和配置变更。`tests/ui/processes.mjs` 核对四种排序、权限与手机布局。设置 `MFSTATUS_PROCESS_FIXTURES=1` 时仅接受本机临时面板。
