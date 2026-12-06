package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata"

	"github.com/mofanxt/mfstatus/internal/panel"
)

var version = "dev"

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	listen := flag.String("listen", "127.0.0.1:8080", "控制台监听地址")
	database := flag.String("db", "data/mfstatus.sqlite", "SQLite 文件")
	passwordFile := flag.String("password-file", "", "管理员密码文件，须为普通文件且权限 0600")
	country := flag.String("country-db", os.Getenv("MFSTATUS_COUNTRY_DB"), "可选的 DB-IP 或 GeoIP Country MMDB")
	trusted := flag.String("trusted-proxies", os.Getenv("MFSTATUS_TRUSTED_PROXIES"), "允许传递来源地址的代理 CIDR，逗号分隔")
	agentDir := flag.String("agent-dir", "/agents", "可下载的 Rust Agent 文件目录")
	timezone := flag.String("timezone", "Asia/Taipei", "面板显示时区")
	metricDays := flag.Int("metric-days", 31, "指标保留天数")
	probeDays := flag.Int("probe-days", 14, "TCPing 记录保留天数")
	insecure := flag.Bool("dev-http", false, "为回环测试开启 HTTP 登录")
	demo := flag.Bool("demo", false, "向测试数据库载入演示数据，须启用 -dev-http")
	showVersion := flag.Bool("version", false, "显示版本")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}
	host, _, err := net.SplitHostPort(*listen)
	if err != nil {
		log.Fatal("监听地址格式错误")
	}
	if *insecure {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			log.Fatal("-dev-http 只能用于回环地址")
		}
	}
	if *demo && !*insecure {
		log.Fatal("-demo 须配合 -dev-http")
	}
	zone, err := time.LoadLocation(*timezone)
	if err != nil {
		log.Fatal(err)
	}
	password := os.Getenv("MFSTATUS_ADMIN_PASSWORD")
	if *passwordFile != "" {
		info, err := os.Stat(*passwordFile)
		if err != nil {
			log.Fatal(err)
		}
		if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 1024 {
			log.Fatal("管理员密码文件须为权限 0600 的普通文件")
		}
		body, err := os.ReadFile(*passwordFile)
		if err != nil {
			log.Fatal(err)
		}
		password = strings.TrimRight(string(body), "\r\n")
	}
	app, err := panel.New(panel.Options{
		CountryFile: *country, TrustedProxies: *trusted, AgentDir: *agentDir, Database: *database, Password: password, Zone: zone, MetricDays: *metricDays, ProbeDays: *probeDays,
		AllowInsecureCookie: *insecure, Demo: *demo,
	})
	if err != nil {
		log.Fatal(err)
	}
	defer app.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	httpServer := &http.Server{
		Addr: *listen, Handler: app, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second,
		WriteTimeout: 30 * time.Second, IdleTimeout: 45 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	go app.Maintenance(ctx)
	shutdown := make(chan struct{})
	go func() {
		<-ctx.Done()
		grace, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := httpServer.Shutdown(grace); err != nil {
			_ = httpServer.Close()
		}
		close(shutdown)
	}()
	log.Printf("mfstatus %s，监听 %s", version, *listen)
	if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	<-shutdown
}
