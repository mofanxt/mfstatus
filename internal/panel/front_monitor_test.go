package panel

import (
	"encoding/json"
	"math"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

func TestMigrateHistoricalDiskFromV2(t *testing.T) {
	// 用旧库验证已有样本保持空值，新的主分区和全部硬盘读数来自同一次上报。
	path := filepath.Join(t.TempDir(), "mfstatus.sqlite")
	s, err := openStore(path, time.UTC, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	ctx, now := t.Context(), time.Now()
	node, err := s.saveNode(ctx, "", model.NodeSettings{Name: "测试", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	old := now.Add(-time.Minute).UnixMilli()
	dropWindowColumnsForTest(t, s)
	_, err = s.db.Exec("DROP TABLE admin_sessions; ALTER TABLE samples DROP COLUMN disk_percent; ALTER TABLE samples DROP COLUMN root_percent; PRAGMA user_version=2;")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.db.Exec("INSERT INTO samples(node_id,at_ms,cpu_covered_ms,mem) VALUES(?,?,0,50)", node.ID, old); err != nil {
		t.Fatal(err)
	}
	if err = s.close(); err != nil {
		t.Fatal(err)
	}
	s, err = openStore(path, time.UTC, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	vols := []model.Volume{{Mount: "/", Device: "root", FS: "ext4", Total: 100, Used: 40, Available: 50}, {Mount: "/mnt/data", Device: "data", FS: "ext4", Total: 200, Used: 80, Available: 120}, {Mount: "/boot", Device: "efi", FS: "vfat", Total: 400, Used: 399, Available: 1}}
	if err = s.report(ctx, node.ID, node.Token, model.Report{Samples: []model.Sample{{AtMS: now.UnixMilli(), Volumes: vols, DiskPercent: ptr(99.), RootPercent: ptr(99.)}}}, now); err != nil {
		t.Fatal(err)
	}
	h, err := s.history(ctx, node.ID, 1, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(h.Points) != 2 || h.Points[0].DiskPercent != nil || h.Points[0].RootPercent != nil || h.Points[0].Mem == nil || *h.Points[0].Mem != 50 {
		t.Fatal("迁移后旧容量或旧内存记录错误")
	}
	v := h.Points[1]
	if v.DiskPercent == nil || math.Abs(*v.DiskPercent-100.*120/290) > 1e-8 || v.RootPercent == nil || math.Abs(*v.RootPercent-100.*40/90) > 1e-8 {
		t.Fatal("历史容量计算错误")
	}
	n, err := s.nodes(ctx, node.ID, now)
	if err != nil || len(n) != 1 || n[0].Latest == nil || n[0].Latest.DiskPercent == nil || *n[0].Latest.DiskPercent != *v.DiskPercent {
		t.Fatal("最新值与历史不一致", err)
	}
}

func TestFrontProbeTrendsWeightVisibilityAndFailures(t *testing.T) {
	app, err := New(Options{Database: ":memory:", Password: "synthetic test password", Zone: time.UTC, MetricDays: 31, ProbeDays: 14})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	s, ctx := app.store, t.Context()
	pub, _ := s.saveNode(ctx, "", model.NodeSettings{Name: "公开节点", Public: true, Enabled: true})
	priv, _ := s.saveNode(ctx, "", model.NodeSettings{Name: "私有节点", Enabled: true})
	cfg := model.Target{Name: "电信测试", Host: "internal.example", Port: 443, Enabled: true, Attempts: 3, NodeIDs: []string{priv.ID, pub.ID}}
	id, err := s.saveTarget(ctx, "", cfg)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now().Truncate(time.Hour).Add(-time.Hour)
	for i, p := range []struct {
		id string
		ok int
		ms *float64
	}{{pub.ID, 3, ptr(20.)}, {pub.ID, 1, ptr(100.)}, {pub.ID, 0, nil}, {priv.ID, 3, ptr(999.)}} {
		_, err = s.db.Exec("INSERT INTO probes(target_id,node_id,revision,at_ms,sent,ok,mean_ms) VALUES(?,?,1,?,3,?,?)", id, p.id, base.Add(time.Duration(i)*time.Minute).UnixMilli(), p.ok, p.ms)
		if err != nil {
			t.Fatal(err)
		}
	}
	fetch := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		app.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	var v struct {
		Targets []struct {
			Operator string
			Trends   map[string][]hourPoint
		}
		Probes []model.Probe
	}
	w := fetch("/api/status")
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &v) != nil || len(v.Targets) != 1 || v.Targets[0].Operator != "电信" {
		t.Fatal("缺少可见目标和运营商")
	}
	h := v.Targets[0].Trends[pub.ID]
	if len(v.Targets[0].Trends) != 1 || len(h) != 1 || h[0] != (hourPoint{float64(base.UnixMilli()), 9, 4, 160}) || len(v.Probes) != 1 || v.Probes[0].OK != 0 || v.Probes[0].MeanMS != nil {
		t.Fatal("失败轮次、加权统计或私有来源被混淆")
	}
	cfg.Operator = "联通"
	_, err = s.saveTarget(ctx, id, cfg)
	if err != nil {
		t.Fatal(err)
	}
	r, err := s.targets(ctx)
	if err != nil || r[0].Revision != 1 {
		t.Fatal("仅修改运营商不应丢失历史")
	}
	cfg.Enabled = false
	_, err = s.saveTarget(ctx, id, cfg)
	if err != nil {
		t.Fatal(err)
	}
	v.Targets, v.Probes = nil, nil
	w = fetch("/api/status")
	if json.Unmarshal(w.Body.Bytes(), &v) != nil || len(v.Targets) != 0 || len(v.Probes) != 0 {
		t.Fatal("停用目标仍然公开")
	}
	if w = fetch("/api/status/targets/" + id + "/history?node=" + pub.ID); w.Code != 404 {
		t.Fatal("停用目标的历史仍然公开")
	}
}
