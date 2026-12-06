package panel

import (
	"bytes"
	"encoding/json"
	"io"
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
	settings := model.NodeSettings{Name: "测试节点", GroupID: &group.ID, Enabled: true,
		QuotaBytes: 10000, CostMinor: ptr(int64(500)), Currency: "USD", DueDate: now.AddDate(0, 0, 5).Format(dateLayout)}
	call("POST", "/api/nodes", settings, &node, 200, false, "")
	if len(node.ID) != 24 || len(node.Token) != 43 {
		t.Fatal("节点凭据未签发")
	}

	endpoint := "/api/nodes/" + node.ID
	var result map[string]string
	target := model.Target{Name: "受控测试目标", Host: "127.0.0.1", Port: 443, Enabled: true, NodeIDs: []string{node.ID}}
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
	if !saved.Online || saved.AppliedVersion != policy.Version || saved.Traffic.UsedBytes != 750 ||
		saved.Latest.CPUAvg != nil || *saved.Latest.CPUPeak != 76 {
		t.Fatal("峰值上报、版本确认或流量去重不正确")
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
		saved.Traffic.UsedBytes != 1000 || saved.AppliedVersion != saved.ConfigVersion {
		t.Fatal("平均值回读、旧批次防回退或累计错误")
	}
	var history metricHistory
	call("GET", endpoint+"/history", nil, &history, 200, false, "")
	if len(history.Points) != 2 || *history.Points[0].CPUPeak != 76 || *history.Points[1].CPUAvg != 10 {
		t.Fatal("切换方式后的历史缺失")
	}

	calibration := map[string]any{"used_bytes": 1200, "period_start": saved.Traffic.Start}
	call("POST", endpoint+"/calibration", calibration, nil, 200, false, "")
	payment := model.Payment{PaidDate: now.Format(dateLayout), DueDate: now.AddDate(0, 1, 5).Format(dateLayout), Amount: 500, Currency: "USD"}
	call("POST", endpoint+"/payments", payment, nil, 200, false, "")
	call("POST", endpoint+"/payments", payment, nil, 409, false, "")
	call("GET", endpoint, nil, &saved, 200, false, "")
	if saved.Traffic.UsedBytes != 1200 || saved.DueDate != payment.DueDate {
		t.Fatal("流量校准或续费到期日未生效")
	}

	var rotated addNode
	call("POST", endpoint+"/token", nil, &rotated, 200, false, "")
	call("GET", "/api/agent/policy", nil, nil, 401, true, "")
	node = rotated
	call("GET", "/api/agent/policy", nil, &policy, 200, true, "")
	call("DELETE", "/api/session", nil, nil, 200, false, server.URL)
	call("GET", "/api/nodes", nil, nil, 401, false, "")
}

func TestCycleClampsResetDay(t *testing.T) {
	zone := time.FixedZone("UTC+8", 8*3600)
	first := time.Date(2026, time.February, 27, 23, 55, 0, 0, zone)
	a, b := cycle(first, 31)
	if a != "2026-01-31" || b != "2026-02-28" {
		t.Fatalf("意外的短月账期 %s - %s", a, b)
	}
	a, b = cycle(first.Add(10*time.Minute), 31)
	if a != "2026-02-28" || b != "2026-03-31" {
		t.Fatalf("意外的新账期 %s - %s", a, b)
	}
}

func ptr[T any](value T) *T { return &value }
