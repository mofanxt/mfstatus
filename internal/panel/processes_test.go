package panel

import (
	"bytes"
	"encoding/json"
	"github.com/mofanxt/mfstatus/internal/model"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestProcessPolicyScopeReplayAndMissing(t *testing.T) {
	svr, e := New(Options{Database: ":memory:", Password: "testing process dashboard", Zone: time.UTC, MetricDays: 31, ProbeDays: 14, AllowInsecureCookie: true})
	if e != nil {
		t.Fatal(e)
	}
	defer svr.Close()
	s, ctx, now := svr.store, t.Context(), time.Now()
	n, e := s.saveNode(ctx, "", model.NodeSettings{Name: "公开测试节点", Enabled: true, Public: true})
	if e != nil {
		t.Fatal(e)
	}
	checkPolicy := func(want int) {
		t.Helper()
		p, e := s.policy(ctx, n.ID, n.Token)
		if e != nil || p.ProcessSampleSeconds != want {
			t.Fatal(p.ProcessSampleSeconds, e)
		}
	}
	checkPolicy(1)
	proc := model.Process{PID: 2, StartTicks: 100, Threads: 2, Name: "private-test", State: "R", CPUPeak: ptr(150.), CPUAvg: ptr(77.), RSSPeak: 5000, RSSAvg: ptr(int64(4800))}
	upload := func(at time.Time, ps *model.Processes) {
		t.Helper()
		e := s.report(ctx, n.ID, n.Token, model.Report{Samples: []model.Sample{{AtMS: at.UnixMilli(), Processes: ps}}}, now)
		if e != nil {
			t.Fatal(e)
		}
	}
	snap := &model.Processes{Visible: 1, Rows: []model.Process{proc}}
	upload(now, snap)
	upload(now.Add(-time.Second), nil)
	detail, e := s.nodes(ctx, n.ID, now)
	if e != nil || detail[0].Latest.Processes.Rows[0].Name != proc.Name {
		t.Fatal("补传覆盖了最新进程快照", e)
	}
	nodes, e := s.nodes(ctx, "", now)
	if e != nil || nodes[0].Latest.Processes != nil {
		t.Fatal("节点列表不应带入进程快照", e)
	}
	guest := func(path string, want int) {
		t.Helper()
		w := httptest.NewRecorder()
		svr.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != want || strings.Contains(w.Body.String(), proc.Name) || strings.Contains(w.Body.String(), "\"processes\"") {
			t.Fatal("访客边界错误", path, w.Code)
		}
	}
	guest("/api/status", 200)
	guest("/api/status/nodes/"+n.ID+"/history", 200)
	guest("/api/nodes/"+n.ID, 401)
	login := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/session", bytes.NewBufferString(`{"password":"testing process dashboard"}`))
	req.Header.Set("Content-Type", "application/json")
	svr.ServeHTTP(login, req)
	if login.Code != 200 {
		t.Fatal(login.Code)
	}
	req = httptest.NewRequest("GET", "/api/nodes/"+n.ID, nil)
	req.AddCookie(login.Result().Cookies()[0])
	detailHTTP := httptest.NewRecorder()
	svr.ServeHTTP(detailHTTP, req)
	var node model.Node
	if e = json.Unmarshal(detailHTTP.Body.Bytes(), &node); e != nil || node.Latest.Processes.Rows[0].CPUAvg == nil {
		t.Fatal("登录详情丢失进程统计", e)
	}
	up := func(i int) error {
		_, e := s.updateSettings(ctx, settingsUpdate{IDs: []string{n.ID}, Process: &i})
		return e
	}
	if e = up(31); e == nil {
		t.Fatal("超过上报窗口的采样间隔应拒绝")
	}
	if e = up(0); e != nil {
		t.Fatal(e)
	}
	checkPolicy(0)
	upload(now.Add(time.Second), snap)
	detail, e = s.nodes(ctx, n.ID, now)
	if e != nil || detail[0].Latest.Processes != nil {
		t.Fatal("已关闭仍提供进程信息", e)
	}
	if e = up(3); e != nil {
		t.Fatal(e)
	}
	checkPolicy(3)
	upload(now.Add(2*time.Second), nil)
	detail, e = s.nodes(ctx, n.ID, now)
	if e != nil || detail[0].Latest.Processes != nil {
		t.Fatal("旧 Agent 没有上报时应保持缺测", e)
	}
}
func TestRejectIncorrectProcessStats(t *testing.T) {
	p := model.Process{PID: 22, Name: "known", State: "S", Threads: 1, RSSPeak: 3000, CPUPeak: ptr(250.), CPUAvg: ptr(80.)}
	valid := func(rows ...model.Process) bool { return validProcesses(&model.Processes{Rows: rows, Visible: 2}) }
	if !valid(p) || valid(p, p) {
		t.Fatal("重复身份或多核数值校验错误")
	}
	for _, edit := range []func(*model.Process){func(v *model.Process) { v.CPUAvg = ptr(251.) }, func(v *model.Process) { v.Name = "bad\nname" }, func(v *model.Process) { v.RSSAvg = ptr(int64(3001)) }, func(v *model.Process) { v.PID = -1 }} {
		v := p
		edit(&v)
		if valid(v) {
			t.Fatal("不应接受无效数据")
		}
	}
	rows := make([]model.Process, 21)
	for i := range rows {
		rows[i] = p
		rows[i].PID = int64(i + 1)
	}
	if valid(rows...) {
		t.Fatal("超过四榜前五的并集上限")
	}
}
