package panel

import (
	"context"
	"github.com/mofanxt/mfstatus/internal/model"
	"math"
	"testing"
	"time"
)

func dropWindowColumnsForTest(t *testing.T, s *store) {
	t.Helper()
	for _, f := range model.ResourceFields {
		for _, x := range []string{"_win_peak", "_win_avg", "_win_ms"} {
			if _, err := s.db.Exec("ALTER TABLE samples DROP COLUMN " + f.Name + x); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := s.db.Exec("ALTER TABLE samples DROP COLUMN stats_version"); err != nil {
		t.Fatal(err)
	}
}

func TestResourcePolicyAndHistory(t *testing.T) {
	ctx := context.Background()
	st, err := openStore(":memory:", time.UTC, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	node, err := st.saveNode(ctx, "", model.NodeSettings{Name: "窗口测试", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.policy(ctx, node.ID, node.Token)
	if err != nil || len(p.Aggregations) != 9 {
		t.Fatal(err, p.Aggregations)
	}
	for _, choice := range p.Aggregations {
		if !choice.Peak || !choice.Average {
			t.Fatal("新节点默认双选")
		}
	}
	if _, err = st.updateSettings(ctx, settingsUpdate{IDs: []string{node.ID}, Aggregations: map[string]model.Aggregation{"temperature": {}, "bandwidth": {Peak: true}}}); err != nil {
		t.Fatal(err)
	}
	p, err = st.policy(ctx, node.ID, node.Token)
	if err != nil || p.Aggregations["temperature"].Average || p.Aggregations["bandwidth"].Average || !p.Aggregations["memory"].Average || p.PollSeconds != 60 {
		t.Fatal("部分策略没有保留其他组", err)
	}
	at := time.Now().Truncate(120 * time.Second).Add(-2 * time.Minute)
	win := func(peak, avg float64, ms int64) model.WindowStat {
		return model.WindowStat{Peak: &peak, Average: &avg, CoveredMS: ms}
	}
	a := model.Sample{AtMS: at.UnixMilli(), Mem: ptr(88.)}
	b := model.Sample{AtMS: at.Add(30 * time.Second).UnixMilli(), StatsVersion: 1, Stats: map[string]model.WindowStat{"mem": win(75, 60, 10000), "rx_bps": {Peak: ptr(100.), CoveredMS: 10000}}}
	c := model.Sample{AtMS: at.Add(60 * time.Second).UnixMilli(), StatsVersion: 1, Stats: map[string]model.WindowStat{"mem": win(40, 20, 30000), "tx_bps": win(0, 0, 30000)}}
	now := at.Add(3 * time.Minute)
	for i := 0; i < 2; i++ {
		if err = st.report(ctx, node.ID, node.Token, model.Report{AppliedVersion: p.Version, Samples: []model.Sample{a, b, c}}, now); err != nil {
			t.Fatal(err)
		}
	}
	short, err := st.history(ctx, node.ID, 1, now)
	if err != nil || len(short.Points) != 3 || short.Points[0].Stats != nil || short.Points[0].StatsVersion != 0 || *short.Points[0].Mem != 88 {
		t.Fatal("旧点或重复上报错误", err)
	}
	long, err := st.history(ctx, node.ID, 24, now)
	if err != nil || len(long.Points) != 2 {
		t.Fatal("长时间桶应保留独立的新旧统计", err)
	}
	v := long.Points[1].Stats
	m := v["mem"]
	if *m.Peak != 75 || *m.Average != 30 || m.CoveredMS != 40000 || *v["tx_bps"].Average != 0 || v["rx_bps"].Average != nil || v["temp_c"].Peak != nil {
		t.Fatal("加权平均、峰值、零值或缺测错误")
	}
}
func TestInvalidWindowStats(t *testing.T) {
	for _, m := range []map[string]model.WindowStat{
		{"unknown": {Peak: ptr(1.), CoveredMS: 1000}}, {"mem": {Peak: ptr(0.), Average: ptr(3.), CoveredMS: 1000}}, {"mem": {Average: ptr(101.), CoveredMS: 1000}}, {"mem": {Peak: ptr(math.NaN()), CoveredMS: 1000}}, {"mem": {Peak: ptr(0.)}}, {"mem": {CoveredMS: 1000}},
	} {
		if validWindowStats(model.Sample{StatsVersion: 1, Stats: m}) {
			t.Fatal("接受无效窗口")
		}
	}
	if validWindowStats(model.Sample{Stats: map[string]model.WindowStat{"mem": {Average: ptr(0.), CoveredMS: 30000}}}) {
		t.Fatal("接受无版本的窗口")
	}
}
