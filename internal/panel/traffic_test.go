package panel

import (
	"context"
	"testing"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

func trafficSample(at time.Time, rxBytes, txBytes int64, counters map[string][2]int64) model.Sample {
	s := model.Sample{AtMS: at.UnixMilli(), RxBytes: rxBytes, TxBytes: txBytes}
	for name, c := range counters {
		s.Interfaces = append(s.Interfaces, model.Interface{Name: name, RxCounter: c[0], TxCounter: c[1], Selected: true})
	}
	// 未选中的网卡不计入流量。
	s.Interfaces = append(s.Interfaces, model.Interface{Name: "docker0", RxCounter: 1 << 40, TxCounter: 1 << 40})
	return s
}

func dailyTraffic(t *testing.T, st *store, node string) map[string][2]int64 {
	t.Helper()
	rows, err := st.db.Query("SELECT day,rx,tx FROM traffic_daily WHERE node_id=?", node)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string][2]int64{}
	for rows.Next() {
		var day string
		var rx, tx int64
		if err := rows.Scan(&day, &rx, &tx); err != nil {
			t.Fatal(err)
		}
		out[day] = [2]int64{rx, tx}
	}
	return out
}

func TestTrafficAccounting(t *testing.T) {
	ctx := context.Background()
	zone := time.FixedZone("UTC+8", 8*3600)
	st, err := openStore(":memory:", zone, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	node, err := st.saveNode(ctx, "", model.NodeSettings{Name: "流量", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	// 当地 23:59:00 开始，以 30 秒上报。
	base := time.Date(2026, 12, 10, 23, 59, 0, 0, zone)
	now := base.Add(time.Hour)
	send := func(samples ...model.Sample) {
		t.Helper()
		r := model.Report{Host: model.HostInfo{Hostname: "h", Arch: "amd64"}, Samples: samples}
		if err := st.report(ctx, node.ID, node.Token, r, now); err != nil {
			t.Fatal(err)
		}
	}
	// 首个样本没有基线，采用 Agent 窗口字节。
	send(trafficSample(base, 300, 30, map[string][2]int64{"eth0": {10_000, 5_000}}))
	// 计数器差值 600/60，跨过午夜 30 秒中的 0 秒：仍在 12-10。
	send(trafficSample(base.Add(30*time.Second), 1, 1, map[string][2]int64{"eth0": {10_600, 5_060}}))
	// 跨午夜的 30 秒窗口按时长对半拆分。
	send(trafficSample(base.Add(90*time.Second), 1, 1, map[string][2]int64{"eth0": {11_800, 5_180}}))
	got := dailyTraffic(t, st, node.ID)
	if got["2026-12-10"] != [2]int64{300 + 600 + 600, 30 + 60 + 60} || got["2026-12-11"] != [2]int64{600, 60} {
		t.Fatalf("跨日拆分错误：%v", got)
	}
	// 重传同一样本不得重复计数；早于基线的补传也不计数。
	send(trafficSample(base.Add(90*time.Second), 1, 1, map[string][2]int64{"eth0": {11_800, 5_180}}))
	send(trafficSample(base.Add(60*time.Second), 999, 999, map[string][2]int64{"eth0": {11_200, 5_120}}))
	if again := dailyTraffic(t, st, node.ID); again["2026-12-11"] != got["2026-12-11"] || again["2026-12-10"] != got["2026-12-10"] {
		t.Fatalf("重复计数：%v", again)
	}
	// Agent 停机 10 分钟后，计数器差值覆盖停机期间的流量。
	send(trafficSample(base.Add(11*time.Minute+30*time.Second), 5, 5, map[string][2]int64{"eth0": {21_800, 6_180}}))
	// 主机重启，计数器回退，新读数即为重启后的流量。
	send(trafficSample(base.Add(12*time.Minute), 7, 7, map[string][2]int64{"eth0": {400, 40}}))
	// 网卡集合变化时改用 Agent 窗口字节并重建基线。
	send(trafficSample(base.Add(12*time.Minute+30*time.Second), 70, 7, map[string][2]int64{"eth0": {500, 50}, "wg0": {9_999, 9_999}}))
	send(trafficSample(base.Add(13*time.Minute), 1, 1, map[string][2]int64{"eth0": {600, 60}, "wg0": {10_099, 10_009}}))
	// 没有网卡计数器的旧样本使用窗口字节，且不会与后续计数器差值重复。
	send(trafficSample(base.Add(13*time.Minute+30*time.Second), 11, 1, nil))
	send(trafficSample(base.Add(14*time.Minute), 22, 2, map[string][2]int64{"eth0": {700, 70}}))
	send(trafficSample(base.Add(14*time.Minute+30*time.Second), 1, 1, map[string][2]int64{"eth0": {750, 75}}))
	got = dailyTraffic(t, st, node.ID)
	wantRx := int64(600 + 10_000 + 400 + 70 + 200 + 11 + 22 + 50)
	wantTx := int64(60 + 1_000 + 40 + 7 + 20 + 1 + 2 + 5)
	if got["2026-12-11"] != [2]int64{wantRx, wantTx} {
		t.Fatalf("计数器差值错误：%v，期望 %d/%d", got["2026-12-11"], wantRx, wantTx)
	}

	sums, err := st.trafficSummaries(ctx, mustNodes(t, st), now)
	if err != nil {
		t.Fatal(err)
	}
	s := sums[node.ID]
	if s.Today.Rx != wantRx || s.Yesterday.Rx != 1500 || s.Month.Rx != wantRx+1500 || s.Month.Start != "2026-12-01" || s.Month.End != "2026-12-31" || s.CycleDays != 31 || s.ElapsedDay != 11 {
		t.Fatalf("汇总错误：%+v", s)
	}
	h, err := st.trafficHistory(ctx, node.ID, 7, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(h.Days) != 7 || h.Days[6].Day != "2026-12-11" || h.Days[6].Rx != wantRx || len(h.Cycles) != 12 || h.Cycles[11].Rx != wantRx+1500 || h.Cycles[0].Start != "2026-01-01" {
		t.Fatalf("历史错误：%+v", h)
	}
	// 删除节点同时删除流量记录。
	if _, err := st.db.Exec("DELETE FROM nodes WHERE id=?", node.ID); err != nil {
		t.Fatal(err)
	}
	if len(dailyTraffic(t, st, node.ID)) != 0 {
		t.Fatal("节点删除后仍有流量记录")
	}
}

func mustNodes(t *testing.T, st *store) []model.Node {
	t.Helper()
	n, err := st.nodes(context.Background(), "", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestTrafficCycles(t *testing.T) {
	zone := time.UTC
	day := func(s string) time.Time {
		v, _ := time.ParseInLocation(dayLayout, s, zone)
		return v
	}
	for _, c := range []struct {
		today string
		reset int
		start string
		next  string
	}{
		{"2026-12-11", 1, "2026-12-01", "2027-01-01"},
		{"2026-12-11", 15, "2026-11-15", "2026-12-15"},
		{"2026-12-15", 15, "2026-12-15", "2027-01-15"},
		{"2027-02-28", 31, "2027-02-28", "2027-03-31"},
		{"2027-02-27", 31, "2027-01-31", "2027-02-28"},
		{"2027-03-30", 31, "2027-02-28", "2027-03-31"},
		{"2027-01-05", 10, "2026-12-10", "2027-01-10"},
	} {
		start := cycleStart(day(c.today), c.reset, zone)
		next := nextCycle(start, c.reset, zone)
		if start.Format(dayLayout) != c.start || next.Format(dayLayout) != c.next {
			t.Fatalf("%s 重置日 %d：%s–%s", c.today, c.reset, start.Format(dayLayout), next.Format(dayLayout))
		}
	}
	// 跨多日拆分后总量不变。
	from := time.Date(2026, 12, 1, 12, 0, 0, 0, zone)
	parts := splitByDay(zone, from.UnixMilli(), from.Add(48*time.Hour).UnixMilli(), 1000, 7)
	var rx, tx int64
	for _, v := range parts {
		rx, tx = rx+v[0], tx+v[1]
	}
	if len(parts) != 3 || rx != 1000 || tx != 7 || parts["2026-12-02"][0] != 500 {
		t.Fatalf("拆分错误：%v", parts)
	}
	if err := normalizeNode(&model.NodeSettings{Name: "x", TrafficResetDay: 32}); err == nil {
		t.Fatal("接受了无效的重置日")
	}
}

func TestTrafficMigrationFromV6(t *testing.T) {
	path := t.TempDir() + "/v6.sqlite"
	before, err := openStore(path, time.UTC, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	node, err := before.saveNode(context.Background(), "", model.NodeSettings{Name: "旧节点", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := before.db.Exec("DROP TABLE traffic_daily; DROP TABLE traffic_state; PRAGMA user_version=6;"); err != nil {
		t.Fatal(err)
	}
	before.close()
	after, err := openStore(path, time.UTC, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	defer after.close()
	var version, count int
	if err := after.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 7 {
		t.Fatal("未升级到版本 7", version, err)
	}
	if err := after.db.QueryRow("SELECT count(*) FROM traffic_daily").Scan(&count); err != nil {
		t.Fatal(err)
	}
	list, err := after.nodes(context.Background(), node.ID, time.Now())
	if err != nil || list[0].TrafficResetDay != 1 {
		t.Fatal("旧节点的重置日应默认为 1", err)
	}
}

func TestTrafficResetDaySetting(t *testing.T) {
	ctx := context.Background()
	st, err := openStore(":memory:", time.UTC, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	node, err := st.saveNode(ctx, "", model.NodeSettings{Name: "重置日", Enabled: true, TrafficResetDay: 15})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Exec("INSERT INTO traffic_daily(node_id,day,rx,tx) VALUES(?,?,?,?),(?,?,?,?)", node.ID, "2026-12-14", 100, 1, node.ID, "2026-12-15", 200, 2); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	sums, err := st.trafficSummaries(ctx, mustNodes(t, st), now)
	if err != nil {
		t.Fatal(err)
	}
	s := sums[node.ID]
	if s.ResetDay != 15 || s.Month.Start != "2026-12-15" || s.Month.End != "2027-01-14" || s.Month.Rx != 200 || s.CycleDays != 31 || s.ElapsedDay != 6 {
		t.Fatalf("重置日周期错误：%+v", s)
	}
}
