package panel

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

// 每日流量按面板时区的日期累计。表名与 0.2 前已删除的旧计费表不同，避免误读旧数据。
// traffic_state 记录每个节点最近一次参与计算的所选网卡计数器，用于跨窗口、跨 Agent 重启求差。
const migrationV7 = `
CREATE TABLE IF NOT EXISTS traffic_daily(
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  rx INTEGER NOT NULL DEFAULT 0,
  tx INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(node_id, day)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS traffic_daily_day ON traffic_daily(day);
CREATE TABLE IF NOT EXISTS traffic_state(
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  at_ms INTEGER NOT NULL,
  counters TEXT NOT NULL
);
PRAGMA user_version=7;
`

// 每日流量保留约两年，足够查看同比和最近 12 个周期。
const trafficKeepDays = 730

// 单个窗口最多计入 32 TiB，用于拦截异常计数器。
const maxTrafficDelta = 1 << 45

const dayLayout = "2006-01-02"

type ifaceCounter struct {
	Rx int64 `json:"rx"`
	Tx int64 `json:"tx"`
}

type trafficState struct {
	AtMS     int64
	Counters map[string]ifaceCounter
}

func selectedCounters(list []model.Interface) map[string]ifaceCounter {
	out := map[string]ifaceCounter{}
	for _, i := range list {
		if i.Selected && i.Name != "" {
			out[i.Name] = ifaceCounter{Rx: i.RxCounter, Tx: i.TxCounter}
		}
	}
	return out
}

func sameInterfaces(a, b map[string]ifaceCounter) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if _, ok := b[k]; !ok {
			return false
		}
	}
	return true
}

// 计数器回退表示主机重启或网卡重建，新读数即为回退后的累计量。
func counterDelta(before, after int64) int64 {
	if after >= before {
		return after - before
	}
	return after
}

func loadTrafficState(ctx context.Context, tx *sql.Tx, node string) (*trafficState, error) {
	var at int64
	var body string
	err := tx.QueryRowContext(ctx, "SELECT at_ms,counters FROM traffic_state WHERE node_id=?", node).Scan(&at, &body)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	st := &trafficState{AtMS: at, Counters: map[string]ifaceCounter{}}
	if json.Unmarshal([]byte(body), &st.Counters) != nil {
		st.Counters = map[string]ifaceCounter{}
	}
	return st, nil
}

func saveTrafficState(ctx context.Context, tx *sql.Tx, node string, st *trafficState) error {
	body, err := json.Marshal(st.Counters)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO traffic_state(node_id,at_ms,counters) VALUES(?,?,?)
	  ON CONFLICT(node_id) DO UPDATE SET at_ms=excluded.at_ms,counters=excluded.counters`, node, st.AtMS, string(body))
	return err
}

// 把一段时间内的流量按各日所占时长拆分，余数计入最后一天，保证总量不变。
func splitByDay(zone *time.Location, fromMS, toMS, rx, tx int64) map[string][2]int64 {
	end := time.UnixMilli(toMS).In(zone)
	out := map[string][2]int64{}
	if fromMS <= 0 || fromMS >= toMS || toMS-fromMS > 400*24*3600*1000 {
		out[end.Format(dayLayout)] = [2]int64{rx, tx}
		return out
	}
	start := time.UnixMilli(fromMS).In(zone)
	if start.Format(dayLayout) == end.Format(dayLayout) {
		out[end.Format(dayLayout)] = [2]int64{rx, tx}
		return out
	}
	total := float64(toMS - fromMS)
	var usedRx, usedTx int64
	cursor := start
	for {
		y, m, d := cursor.Date()
		next := time.Date(y, m, d+1, 0, 0, 0, 0, zone)
		key := cursor.Format(dayLayout)
		if !next.Before(end) {
			v := out[key]
			out[key] = [2]int64{v[0] + rx - usedRx, v[1] + tx - usedTx}
			return out
		}
		share := float64(next.UnixMilli()-cursor.UnixMilli()) / total
		r, t := int64(float64(rx)*share), int64(float64(tx)*share)
		usedRx, usedTx = usedRx+r, usedTx+t
		v := out[key]
		out[key] = [2]int64{v[0] + r, v[1] + t}
		cursor = next
	}
}

func addTraffic(ctx context.Context, tx *sql.Tx, zone *time.Location, node string, fromMS, toMS, rx, txBytes int64) error {
	if rx <= 0 && txBytes <= 0 {
		return nil
	}
	for day, v := range splitByDay(zone, fromMS, toMS, max(rx, 0), max(txBytes, 0)) {
		if v[0] == 0 && v[1] == 0 {
			continue
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO traffic_daily(node_id,day,rx,tx) VALUES(?,?,?,?)
		  ON CONFLICT(node_id,day) DO UPDATE SET rx=rx+excluded.rx,tx=tx+excluded.tx`, node, day, v[0], v[1]); err != nil {
			return err
		}
	}
	return nil
}

// 只处理本次新写入的样本，重传的样本不会重复计数。
// 以所选网卡累计计数器的差值为准，覆盖 Agent 停机、补传丢弃和采样断档；
// 首个样本、网卡集合变化或没有计数器时，改用 Agent 在窗口内累加的字节。
func (s *store) accountTraffic(ctx context.Context, tx *sql.Tx, node string, report int, added []model.Sample) error {
	if len(added) == 0 {
		return nil
	}
	sort.Slice(added, func(i, j int) bool { return added[i].AtMS < added[j].AtMS })
	st, err := loadTrafficState(ctx, tx, node)
	if err != nil {
		return err
	}
	changed := false
	window := int64(max(report, 1)) * 1000
	for _, sample := range added {
		if st != nil && sample.AtMS <= st.AtMS {
			// 早于基线的补传样本，其流量已含在之后的计数器差值中。
			continue
		}
		current := selectedCounters(sample.Interfaces)
		rx, txBytes, from := sample.RxBytes, sample.TxBytes, sample.AtMS-window
		if st != nil && len(current) > 0 && sameInterfaces(st.Counters, current) {
			rx, txBytes, from = 0, 0, st.AtMS
			for name, c := range current {
				prev := st.Counters[name]
				rx += counterDelta(prev.Rx, c.Rx)
				txBytes += counterDelta(prev.Tx, c.Tx)
			}
		}
		if rx > maxTrafficDelta || txBytes > maxTrafficDelta {
			rx, txBytes = 0, 0
		}
		if err := addTraffic(ctx, tx, s.zone, node, from, sample.AtMS, rx, txBytes); err != nil {
			return err
		}
		st = &trafficState{AtMS: sample.AtMS, Counters: current}
		changed = true
	}
	if !changed {
		return nil
	}
	return saveTrafficState(ctx, tx, node, st)
}

// 重置日 1–31，超过当月天数时取当月最后一天。
func cycleStart(day time.Time, reset int, zone *time.Location) time.Time {
	y, m, d := day.Date()
	clamp := func(y int, m time.Month) int {
		last := time.Date(y, m+1, 0, 0, 0, 0, 0, zone).Day()
		return min(reset, last)
	}
	if d >= clamp(y, m) {
		return time.Date(y, m, clamp(y, m), 0, 0, 0, 0, zone)
	}
	py, pm, _ := time.Date(y, m, 0, 0, 0, 0, 0, zone).Date()
	return time.Date(py, pm, clamp(py, pm), 0, 0, 0, 0, zone)
}

func nextCycle(start time.Time, reset int, zone *time.Location) time.Time {
	y, m, _ := start.Date()
	last := time.Date(y, m+2, 0, 0, 0, 0, 0, zone).Day()
	return time.Date(y, m+1, min(reset, last), 0, 0, 0, 0, zone)
}

func resetDay(p model.NodeSettings) int {
	if p.TrafficResetDay < 1 || p.TrafficResetDay > 31 {
		return 1
	}
	return p.TrafficResetDay
}

type trafficAmount struct {
	Rx int64 `json:"rx"`
	Tx int64 `json:"tx"`
}

type trafficPeriod struct {
	trafficAmount
	Start string `json:"start"`
	End   string `json:"end"`
}

type trafficSummary struct {
	Today      trafficPeriod `json:"today"`
	Yesterday  trafficPeriod `json:"yesterday"`
	Month      trafficPeriod `json:"month"`
	ResetDay   int           `json:"reset_day"`
	CycleDays  int           `json:"cycle_days"`
	ElapsedDay int           `json:"elapsed_days"`
}

// 首页与后台总览需要的今日、昨日和本周期流量，一次读出所有节点最近两个周期内的日表。
func (s *store) trafficSummaries(ctx context.Context, nodes []model.Node, now time.Time) (map[string]trafficSummary, error) {
	out := map[string]trafficSummary{}
	if len(nodes) == 0 {
		return out, nil
	}
	today := now.In(s.zone)
	y, m, d := today.Date()
	todayStart := time.Date(y, m, d, 0, 0, 0, 0, s.zone)
	earliest := todayStart.AddDate(0, 0, -1)
	for _, n := range nodes {
		start := cycleStart(todayStart, resetDay(n.NodeSettings), s.zone)
		if start.Before(earliest) {
			earliest = start
		}
	}
	rows, err := s.db.QueryContext(ctx, "SELECT node_id,day,rx,tx FROM traffic_daily WHERE day>=?", earliest.Format(dayLayout))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	days := map[string]map[string]trafficAmount{}
	for rows.Next() {
		var node, day string
		var v trafficAmount
		if err := rows.Scan(&node, &day, &v.Rx, &v.Tx); err != nil {
			return nil, err
		}
		if days[node] == nil {
			days[node] = map[string]trafficAmount{}
		}
		days[node][day] = v
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	todayKey, yesterdayKey := todayStart.Format(dayLayout), todayStart.AddDate(0, 0, -1).Format(dayLayout)
	for _, n := range nodes {
		reset := resetDay(n.NodeSettings)
		start := cycleStart(todayStart, reset, s.zone)
		next := nextCycle(start, reset, s.zone)
		sum := trafficSummary{ResetDay: reset,
			Today:      trafficPeriod{Start: todayKey, End: todayKey},
			Yesterday:  trafficPeriod{Start: yesterdayKey, End: yesterdayKey},
			Month:      trafficPeriod{Start: start.Format(dayLayout), End: next.AddDate(0, 0, -1).Format(dayLayout)},
			CycleDays:  int(next.Sub(start).Hours()/24 + 0.5),
			ElapsedDay: int(todayStart.Sub(start).Hours()/24+0.5) + 1,
		}
		for day, v := range days[n.ID] {
			if day == todayKey {
				sum.Today.trafficAmount = v
			}
			if day == yesterdayKey {
				sum.Yesterday.trafficAmount = v
			}
			if day >= sum.Month.Start && day <= sum.Month.End {
				sum.Month.Rx += v.Rx
				sum.Month.Tx += v.Tx
			}
		}
		out[n.ID] = sum
	}
	return out, nil
}

type trafficDay struct {
	trafficAmount
	Day string `json:"day"`
}

type trafficHistory struct {
	Timezone string          `json:"timezone"`
	ResetDay int             `json:"reset_day"`
	Days     []trafficDay    `json:"days"`
	Cycles   []trafficPeriod `json:"cycles"`
	Summary  trafficSummary  `json:"summary"`
}

// 节点详情：最近若干天的每日流量，以及包含当前周期在内的最近 12 个计费周期。
func (s *store) trafficHistory(ctx context.Context, id string, dayCount int, now time.Time) (trafficHistory, error) {
	list, err := s.nodes(ctx, id, now)
	if err != nil {
		return trafficHistory{}, err
	}
	node := list[0]
	reset := resetDay(node.NodeSettings)
	today := now.In(s.zone)
	y, m, d := today.Date()
	todayStart := time.Date(y, m, d, 0, 0, 0, 0, s.zone)
	cycles := make([]time.Time, 12)
	cycles[11] = cycleStart(todayStart, reset, s.zone)
	for i := 10; i >= 0; i-- {
		cycles[i] = cycleStart(cycles[i+1].AddDate(0, 0, -1), reset, s.zone)
	}
	firstDay := todayStart.AddDate(0, 0, -(dayCount - 1))
	from := firstDay
	if cycles[0].Before(from) {
		from = cycles[0]
	}
	rows, err := s.db.QueryContext(ctx, "SELECT day,rx,tx FROM traffic_daily WHERE node_id=? AND day>=? ORDER BY day", id, from.Format(dayLayout))
	if err != nil {
		return trafficHistory{}, err
	}
	defer rows.Close()
	values := map[string]trafficAmount{}
	for rows.Next() {
		var day string
		var v trafficAmount
		if err := rows.Scan(&day, &v.Rx, &v.Tx); err != nil {
			return trafficHistory{}, err
		}
		values[day] = v
	}
	if err := rows.Err(); err != nil {
		return trafficHistory{}, err
	}
	h := trafficHistory{Timezone: s.zone.String(), ResetDay: reset, Days: []trafficDay{}, Cycles: []trafficPeriod{}}
	for day := firstDay; !day.After(todayStart); day = day.AddDate(0, 0, 1) {
		key := day.Format(dayLayout)
		h.Days = append(h.Days, trafficDay{Day: key, trafficAmount: values[key]})
	}
	for i, start := range cycles {
		end := nextCycle(start, reset, s.zone).AddDate(0, 0, -1)
		if i < 11 {
			end = cycles[i+1].AddDate(0, 0, -1)
		}
		p := trafficPeriod{Start: start.Format(dayLayout), End: end.Format(dayLayout)}
		for day, v := range values {
			if day >= p.Start && day <= p.End {
				p.Rx += v.Rx
				p.Tx += v.Tx
			}
		}
		h.Cycles = append(h.Cycles, p)
	}
	sums, err := s.trafficSummaries(ctx, list, now)
	if err != nil {
		return trafficHistory{}, err
	}
	h.Summary = sums[id]
	return h, nil
}

func (s *Server) nodeTraffic(w http.ResponseWriter, r *http.Request) {
	days := 31
	if raw := r.URL.Query().Get("days"); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > 366 {
			send(w, nil, invalid("天数须为 1 至 366"))
			return
		}
		days = v
	}
	h, err := s.store.trafficHistory(r.Context(), r.PathValue("id"), days, time.Now())
	send(w, h, err)
}

func (s *store) pruneTraffic(ctx context.Context, now time.Time) error {
	cutoff := now.In(s.zone).AddDate(0, 0, -trafficKeepDays).Format(dayLayout)
	_, err := s.db.ExecContext(ctx, "DELETE FROM traffic_daily WHERE day<?", cutoff)
	return err
}
