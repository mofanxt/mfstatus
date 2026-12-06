package panel

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

func TestMigrateCadenceAndChangeItIndependently(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db.sqlite")
	open := func() *store {
		s, err := openStore(path, time.UTC, 31, 14)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	ctx := t.Context()
	create := func(name string) *addNode {
		n, e := s.saveNode(ctx, "", model.NodeSettings{Name: name, Enabled: true})
		if e != nil {
			t.Fatal(e)
		}
		return &n
	}
	auto, absent, manual := create("旧自动"), create("未配置"), create("自定义")
	must := func(q string, a ...any) {
		if _, e := s.db.Exec(q, a...); e != nil {
			t.Fatal(e)
		}
	}
	must("UPDATE nodes SET config_version=9")
	must("UPDATE nodes SET settings=json_set(settings,'$.system_sample_seconds',0) WHERE id=?", auto.ID)
	must("UPDATE nodes SET settings=json_remove(settings,'$.system_sample_seconds') WHERE id=?", absent.ID)
	must("UPDATE nodes SET settings=json_set(settings,'$.cpu_sample_seconds',2,'$.system_sample_seconds',7,'$.report_seconds',41,'$.poll_seconds',75) WHERE id=?", manual.ID)
	must("PRAGMA user_version=5")
	s.close()
	s = open()
	defer s.close()
	check := func(n *addNode, v int64, cpu, system, report, poll int) {
		t.Helper()
		p, e := s.policy(ctx, n.ID, n.Token)
		if e != nil || p.Version != v || p.CPUSampleSeconds != cpu || p.SystemSampleSeconds != system || p.ReportSeconds != report || p.PollSeconds != poll {
			t.Fatalf("独立策略不一致 %+v %v", p, e)
		}
	}
	for _, n := range []*addNode{auto, absent} {
		check(n, 10, 1, 1, 30, 60)
	}
	check(manual, 9, 2, 7, 41, 75)
	if _, e := s.updateSettings(ctx, settingsUpdate{IDs: []string{auto.ID, manual.ID}, Report: ptr(52)}); e != nil {
		t.Fatal(e)
	}
	check(auto, 11, 1, 1, 52, 60)
	check(manual, 10, 2, 7, 52, 75)
	if _, e := s.updateSettings(ctx, settingsUpdate{IDs: []string{auto.ID}, System: ptr(3)}); e != nil {
		t.Fatal(e)
	}
	check(auto, 12, 1, 3, 52, 60)
	if _, e := s.updateSettings(ctx, settingsUpdate{IDs: []string{manual.ID, auto.ID}, CPU: ptr(55)}); e == nil {
		t.Fatal("采集间隔超过上报窗口时应拒绝整批修改")
	}
	check(manual, 10, 2, 7, 52, 75)
}

func TestFreshnessAndReplay(t *testing.T) {
	ctx, now := t.Context(), time.Now()
	s, e := openStore(":memory:", time.UTC, 31, 14)
	if e != nil {
		t.Fatal(e)
	}
	defer s.close()
	n, e := s.saveNode(ctx, "", model.NodeSettings{Enabled: true, Name: "可用性"})
	if e != nil {
		t.Fatal(e)
	}
	state := func(at time.Time, online, fresh bool) {
		t.Helper()
		ns, e := s.nodes(ctx, n.ID, at)
		if e != nil || ns[0].Online != online || ns[0].SampleFresh != fresh {
			t.Fatalf("在线与资源采样状态错误 %v %+v", e, ns)
		}
	}
	report := func(sample, arrival time.Time) {
		if e := s.report(ctx, n.ID, n.Token, model.Report{Samples: []model.Sample{{AtMS: sample.UnixMilli()}}}, arrival); e != nil {
			t.Fatal(e)
		}
	}
	state(now, false, false)
	report(now, now)
	state(now, true, true)
	state(now.Add(90*time.Second), true, true)
	state(now.Add(91*time.Second), false, false)
	late := now.Add(4 * time.Minute)
	report(now, late)
	state(late, true, false)
	report(late, late)
	state(late, true, true)
}
