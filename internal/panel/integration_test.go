package panel

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

func TestControlAndAgentLifecycle(t *testing.T) {
	now := time.Now().UTC()
	app, err := New(Options{Database: ":memory:", Password: "synthetic test password", Zone: time.UTC,
		MetricDays: 31, ProbeDays: 14, AllowInsecureCookie: true})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	server := httptest.NewServer(app)
	defer server.Close()
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, Timeout: 5 * time.Second}

	// 不登录也能加载地区图标，只接受小写的两位地区代码。
	for name, want := range map[string]int{"cn.svg": 200, "hk.svg": 200, "tw.svg": 200, "jp.svg": 200, "zz.svg": 404, "LICENSE": 404, "cn.js": 404} {
		resp, err := client.Get(server.URL + "/assets/flags/" + name)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want || (want == 200 && !strings.HasPrefix(resp.Header.Get("Content-Type"), "image/svg+xml")) {
			t.Fatalf("地区图标 %s 状态 %d 类型 %s", name, resp.StatusCode, resp.Header.Get("Content-Type"))
		}
	}
	var node addNode
	call := func(method, path string, body, output any, status int, agent bool, origin string) {
		t.Helper()
		var data []byte
		if body != nil {
			data, err = json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
		}
		req, err := http.NewRequest(method, server.URL+path, bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		if len(data) != 0 {
			req.Header.Set("Content-Type", "application/json")
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if agent {
			req.Header.Set("X-MF-Node", node.ID)
			req.Header.Set("Authorization", "Bearer "+node.Token)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != status {
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
			t.Fatalf("%s %s: HTTP %d, expected %d: %s", method, path, resp.StatusCode, status, b)
		}
		if output != nil {
			if err := json.NewDecoder(resp.Body).Decode(output); err != nil {
				t.Fatal(err)
			}
		}
	}

	call("GET", "/api/nodes", nil, nil, 401, false, "")
	call("POST", "/api/session", map[string]string{"password": "synthetic test password"}, nil, 401, false, "https://unrelated.example")
	call("POST", "/api/session", map[string]string{"password": "synthetic test password"}, nil, 200, false, server.URL)
	call("GET", "/api/agent/policy", nil, nil, 401, true, "")

	var group model.Group
	call("POST", "/api/groups", map[string]string{"name": "测试分组"}, &group, 200, false, "")
	settings := model.NodeSettings{Name: "测试节点", GroupID: &group.ID, Enabled: true}
	call("POST", "/api/nodes", settings, &node, 200, false, "")
	if len(node.ID) != 24 || len(node.Token) != 43 {
		t.Fatal("节点凭据未签发")
	}

	endpoint := "/api/nodes/" + node.ID
	var result map[string]string
	target := model.Target{Name: "受控测试目标", Host: "127.0.0.1", Port: 443, Attempts: 3, Enabled: true, NodeIDs: []string{node.ID}}
	call("POST", "/api/targets", target, &result, 200, false, "")
	targetID := result["id"]
	var policy model.Policy
	call("GET", "/api/agent/policy", nil, &policy, 200, true, "")
	if policy.CPUMode != "peak" || policy.ReportSeconds != 30 || policy.PollSeconds != 60 || len(policy.Targets) != 1 {
		t.Fatal("默认峰值与上报策略不正确")
	}
	cpu := 76.0
	peak := model.Sample{AtMS: now.Add(-30 * time.Second).UnixMilli(), CPUPeak: &cpu, CPUCoveredMS: 30000, RxBytes: 500, TxBytes: 250}
	timing := 18.5
	probe := model.Probe{TargetID: targetID, Revision: policy.Targets[0].Revision, AtMS: peak.AtMS,
		Sent: 3, OK: 2, MeanMS: &timing, MinMS: &timing, MaxMS: &timing}
	report := model.Report{Host: model.HostInfo{Hostname: "fixture", Version: "test", System: "Linux", Cores: 2},
		AppliedVersion: policy.Version, Samples: []model.Sample{peak}, Probes: []model.Probe{probe}}
	call("POST", "/api/agent/report", report, nil, 200, true, "")
	call("POST", "/api/agent/report", report, nil, 200, true, "")
	var saved model.Node
	call("GET", endpoint, nil, &saved, 200, false, "")
	if !saved.Online || saved.AppliedVersion != policy.Version ||
		saved.Latest.CPUAvg != nil || *saved.Latest.CPUPeak != 76 {
		t.Fatal("峰值上报、版本确认不正确")
	}
	var probes []model.Probe
	call("GET", "/api/probes/latest", nil, &probes, 200, false, "")
	if len(probes) != 1 || probes[0].NodeID != node.ID || probes[0].OK != 2 {
		t.Fatal("TCPing 结果未保存")
	}

	update := settingsUpdate{IDs: []string{node.ID, strings.Repeat("0", 24)}, CPUMode: ptr("average"), Poll: ptr(30)}
	call("PATCH", "/api/nodes/settings", update, nil, 404, false, "")
	call("GET", "/api/agent/policy", nil, &policy, 200, true, "")
	if policy.CPUMode != "peak" {
		t.Fatal("批量设置失败后未回滚")
	}
	update.IDs = []string{node.ID}
	call("PATCH", "/api/nodes/settings", update, nil, 200, false, "")
	call("GET", "/api/agent/policy", nil, &policy, 200, true, "")
	if policy.CPUMode != "average" || policy.PollSeconds != 30 || policy.ReportSeconds != 30 {
		t.Fatal("批量方式与间隔未下发")
	}
	avg := model.Sample{AtMS: now.UnixMilli(), CPUAvg: ptr(10.0), CPUCoveredMS: 30000, RxBytes: 250}
	report.Samples, report.Probes, report.AppliedVersion = []model.Sample{avg}, nil, policy.Version
	call("POST", "/api/agent/report", report, nil, 200, true, "")
	report.Samples = []model.Sample{peak}
	call("POST", "/api/agent/report", report, nil, 200, true, "")
	saved = model.Node{}
	call("GET", endpoint, nil, &saved, 200, false, "")
	if saved.Latest == nil || saved.Latest.CPUPeak != nil || *saved.Latest.CPUAvg != 10 ||
		saved.AppliedVersion != saved.ConfigVersion {
		t.Fatal("平均值回读、旧批次防回退错误")
	}
	var history metricHistory
	call("GET", endpoint+"/history", nil, &history, 200, false, "")
	if len(history.Points) != 2 || *history.Points[0].CPUPeak != 76 || *history.Points[1].CPUAvg != 10 {
		t.Fatal("切换方式后的历史缺失")
	}

	call("GET", endpoint+"/payments", nil, nil, 404, false, "")
	call("POST", endpoint+"/calibration", nil, nil, 404, false, "")
	var rotated addNode
	call("POST", endpoint+"/token", nil, &rotated, 200, false, "")
	call("GET", "/api/agent/policy", nil, nil, 401, true, "")
	node = rotated
	call("GET", "/api/agent/policy", nil, &policy, 200, true, "")
	call("DELETE", "/api/session", nil, nil, 200, false, server.URL)
	call("GET", "/api/nodes", nil, nil, 401, false, "")
}

func ptr[T any](value T) *T { return &value }

func TestEnrollmentScopeRetryAndExpiry(t *testing.T) {
	app, e := New(Options{Database: ":memory:", Password: "synthetic test password", Zone: time.UTC, MetricDays: 1, ProbeDays: 1})
	if e != nil {
		t.Fatal(e)
	}
	defer app.Close()
	s := app.store
	ctx := t.Context()
	now := time.Now()
	n, _ := s.saveNode(ctx, "", model.NodeSettings{Name: "测试", Enabled: true})
	policy, err := s.policy(ctx, n.ID, n.Token)
	if err != nil || policy.ProbeConcurrency != 15 {
		t.Fatalf("新节点默认探测并发 %d，读取错误 %v", policy.ProbeConcurrency, err)
	}
	other, _ := s.saveNode(ctx, "", model.NodeSettings{Name: "另一个", Enabled: true})
	first, _ := s.issueGrant(ctx, n.ID, now)
	second, _ := s.issueGrant(ctx, n.ID, now)
	key := secret()
	for _, tc := range []struct {
		id, g, k string
		at       time.Time
		ok       bool
	}{{n.ID, first.Grant, key, now, false}, {other.ID, second.Grant, key, now, false}, {n.ID, second.Grant, key, now, true}, {n.ID, second.Grant, key, now, true}, {n.ID, second.Grant, secret(), now, false}, {n.ID, second.Grant, key, now.Add(16 * time.Minute), false}} {
		if err := s.claimGrant(ctx, tc.id, tc.g, tc.k, tc.at); (err == nil) != tc.ok {
			t.Fatal("授权范围、重试或过期校验失败", err)
		}
	}
	if _, e = s.policy(ctx, n.ID, n.Token); e == nil {
		t.Fatal("旧节点密钥仍可使用")
	}
	if _, e = s.policy(ctx, n.ID, key); e != nil {
		t.Fatal(e)
	}
	g, _ := s.issueGrant(ctx, n.ID, now)
	if _, e = s.rotateToken(ctx, n.ID); e != nil {
		t.Fatal(e)
	}
	if e = s.claimGrant(ctx, n.ID, g.Grant, key, now); e == nil {
		t.Fatal("手动轮换未撤销待用授权")
	}
}

func TestReadOnlyVisibility(t *testing.T) {
	app, e := New(Options{Database: ":memory:", Password: "synthetic test password", Zone: time.UTC, MetricDays: 1, ProbeDays: 1})
	if e != nil {
		t.Fatal(e)
	}
	defer app.Close()
	s := app.store
	ctx := t.Context()
	priv, _ := s.saveNode(ctx, "", model.NodeSettings{Name: "私有", Enabled: true})
	pub, _ := s.saveNode(ctx, "", model.NodeSettings{Name: "公开", Enabled: true, Public: true, CountryOverride: "JP", Note: "仅运维可见"})
	id, _ := s.saveTarget(ctx, "", model.Target{Name: "混合任务", Host: "internal.example", Port: 443, Enabled: true, NodeIDs: []string{priv.ID, pub.ID}})
	fetch := func(path string) (int, string) {
		w := httptest.NewRecorder()
		app.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w.Code, w.Body.String()
	}
	c, b := fetch("/api/status")
	if c != 200 || !strings.Contains(b, "公开") || !strings.Contains(b, "JP") || !strings.Contains(b, id) {
		t.Fatal("缺少公开数据")
	}
	for _, v := range []string{"私有", "仅运维可见", priv.ID, "internal.example", "key_hash", "quota_bytes", "due_date"} {
		if strings.Contains(b, v) {
			t.Fatal("公开视图返回了受限字段")
		}
	}
	for _, path := range []string{"/api/status/nodes/" + priv.ID + "/history", "/api/status/targets/" + id + "/history?node=" + priv.ID} {
		if c, _ := fetch(path); c != 404 {
			t.Fatal("私有历史可见")
		}
	}
	if c, _ := fetch("/api/status/nodes/" + pub.ID + "/history"); c != 200 {
		t.Fatal("公开历史无法访问")
	}
}
func TestProxyCountrySource(t *testing.T) {
	c, e := openCountries("", "127.0.0.1/32,192.0.2.0/24")
	if e != nil {
		t.Fatal(e)
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "127.0.0.1:80"
	r.Header.Set("X-Forwarded-For", "10.0.0.9, 198.51.100.7, 192.0.2.5")
	if ip := c.peer(r).String(); ip != "198.51.100.7" {
		t.Fatal(ip)
	}
	r.RemoteAddr = "203.0.113.9:45"
	if ip := c.peer(r).String(); ip != "203.0.113.9" {
		t.Fatal(ip)
	}
}

func TestDiskSummaryReservedBlocksAndMountAliases(t *testing.T) {
	vols := []model.Volume{
		{Device: "root", FS: "ext4", Mount: "/overlay", Total: 100, Used: 30, Available: 60},
		{Device: "overlay", FS: "overlay", Mount: "/", Total: 100, Used: 30, Available: 60},
		{Device: "data", FS: "ext4", Mount: "/mnt/data", Total: 200, Used: 60, Available: 120},
		{Device: "data", FS: "ext4", Mount: "/srv/data", Total: 200, Used: 60, Available: 120},
		{Device: "efi", FS: "vfat", Mount: "/boot/efi", Total: 20, Used: 10, Available: 10},
	}
	if v := volumeUsage(vols); v == nil || math.Abs(*v-100.0/3) > 1e-8 {
		t.Fatal("磁盘汇总错误", v)
	}
}
