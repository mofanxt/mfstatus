package panel

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 走势数组分别记录桶号、尝试数、成功数、延迟加权和、有效权重、相邻延迟差总和与差值数。
type qualityBin [7]float64
type qualitySlice struct {
	From    int64                     `json:"from_ms"`
	To      int64                     `json:"to_ms"`
	Step    int64                     `json:"step_ms"`
	Lines   map[trendKey][]qualityBin `json:"-"`
	Evening map[trendKey][]qualityBin `json:"-"`
}
type qualityCache struct {
	mu     sync.Mutex
	ranges map[int]*qualitySlice
}
type publicQualityLine struct {
	Target  string       `json:"target_id"`
	Node    string       `json:"node_id"`
	Bins    []qualityBin `json:"bins"`
	Evening []qualityBin `json:"evening_bins"`
}

// 使用面板时区计算每天 20:00 到次日 00:00，SQL 扫描期间不依赖宿主机本地时区。
func eveningOffset(start, end int64, zone *time.Location) (string, []any) {
	t := time.UnixMilli(start).In(zone)
	var parts []string
	var params []any
	for {
		_, offset := t.Zone()
		_, next := t.ZoneBounds()
		if next.IsZero() || next.UnixMilli() >= end || !next.After(t) {
			if len(parts) == 0 {
				return "?", []any{offset}
			}
			return "CASE " + strings.Join(parts, " ") + " ELSE ? END", append(params, offset)
		}
		parts = append(parts, "WHEN at_ms < ? THEN ?")
		params = append(params, next.UnixMilli(), offset)
		t = next.In(zone)
	}
}
func appendQuality(bins []qualityBin, b qualityBin) []qualityBin {
	if len(bins) > 0 && bins[len(bins)-1][0] == b[0] {
		for i := 1; i < len(b); i++ {
			bins[len(bins)-1][i] += b[i]
		}
		return bins
	}
	return append(bins, b)
}
func (s *store) qualityWindow(ctx context.Context, hours int, now time.Time) (*qualitySlice, error) {
	c := &s.quality
	c.mu.Lock()
	defer c.mu.Unlock()
	end := now.Truncate(time.Minute).UnixMilli()
	if x := c.ranges[hours]; x != nil && x.To == end {
		return x, nil
	}
	span := int64(hours) * 3600000
	step := span / 24
	start := end - span
	x := &qualitySlice{From: start, To: end, Step: step, Lines: map[trendKey][]qualityBin{}, Evening: map[trendKey][]qualityBin{}}
	// 同一目标的相邻轮次分别计算抖动，失败轮次或超过两个轮次的断档不拼接。
	offset, zoneArgs := eveningOffset(start, end, s.zone)
	args := []any{max(start, end-int64(s.probeDays)*86400000), end, start, step}
	args = append(args, zoneArgs...)
	rows, err := s.qualityReader.QueryContext(ctx, `WITH rounds AS (
 SELECT p.target_id,p.node_id,p.revision,p.at_ms,p.sent,p.ok,p.mean_ms,
 lag(p.mean_ms) OVER w AS prev_ms,lag(p.at_ms) OVER w AS prev_at,json_extract(t.settings,'$.interval_seconds') AS interval_s
 FROM assignments a JOIN targets t ON t.id=a.target_id
 JOIN probes p ON p.target_id=a.target_id AND p.revision=t.revision AND p.node_id=a.node_id
 WHERE p.at_ms>=? AND p.at_ms<? AND json_extract(t.settings,'$.enabled')=1
 WINDOW w AS(PARTITION BY p.target_id,p.node_id,p.revision ORDER BY p.at_ms)
 ) SELECT target_id,node_id,revision,((at_ms-?)/?) AS bucket,((at_ms/1000+(`+offset+`))%86400 >=72000) AS evening,sum(sent),sum(ok),
 coalesce(sum(mean_ms*ok),0),sum(CASE WHEN mean_ms IS NOT NULL THEN ok ELSE 0 END),
 coalesce(sum(CASE WHEN at_ms-prev_at<=2*interval_s*1000 THEN abs(mean_ms-prev_ms) END),0),
 count(CASE WHEN at_ms-prev_at<=2*interval_s*1000 THEN mean_ms-prev_ms END)
 FROM rounds GROUP BY target_id,node_id,revision,bucket,evening ORDER BY bucket,evening`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k trendKey
		var b qualityBin
		var evening bool
		if err := rows.Scan(&k.target, &k.node, &k.revision, &b[0], &evening, &b[1], &b[2], &b[3], &b[4], &b[5], &b[6]); err != nil {
			return nil, err
		}
		x.Lines[k] = appendQuality(x.Lines[k], b)
		if evening {
			x.Evening[k] = appendQuality(x.Evening[k], b)
		}
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if c.ranges == nil {
		c.ranges = map[int]*qualitySlice{}
	}
	c.ranges[hours] = x
	return x, nil
}

func (s *Server) frontQuality(w http.ResponseWriter, r *http.Request) {
	hours, e := strconv.Atoi(r.URL.Query().Get("hours"))
	if e != nil || !(hours == 1 || hours == 6 || hours == 24 || hours == 168 || hours == 720) {
		send(w, nil, errInvalid)
		return
	}
	ctx := r.Context()
	// 每次返回前重新核对可见范围，撤销公开、清空分配或更换目标后不能复用旧授权。
	visible := func() ([]trendKey, error) {
		rs, err := s.store.db.QueryContext(ctx, `SELECT a.target_id,a.node_id,t.revision FROM assignments a JOIN targets t ON t.id=a.target_id JOIN nodes n ON n.id=a.node_id WHERE json_extract(t.settings,'$.enabled')=1 AND (? OR (json_extract(n.settings,'$.enabled')=1 AND json_extract(n.settings,'$.public')=1)) ORDER BY a.target_id,a.node_id`, s.loggedIn(r))
		if err != nil {
			return nil, err
		}
		defer rs.Close()
		var keys []trendKey
		for rs.Next() {
			var k trendKey
			if err := rs.Scan(&k.target, &k.node, &k.revision); err != nil {
				return nil, err
			}
			keys = append(keys, k)
		}
		return keys, rs.Err()
	}
	keys, err := visible()
	if err != nil {
		send(w, nil, err)
		return
	}
	now := time.Now()
	span := int64(hours) * 3600000
	end := now.Truncate(time.Minute).UnixMilli()
	snapshot := &qualitySlice{From: end - span, To: end, Step: span / 24}
	lines := []publicQualityLine{}
	if len(keys) > 0 {
		snapshot, err = s.store.qualityWindow(ctx, hours, now)
		if err != nil {
			send(w, nil, err)
			return
		}
		keys, err = visible()
		if err != nil {
			send(w, nil, err)
			return
		}
		for _, k := range keys {
			b := snapshot.Lines[k]
			if b == nil {
				b = []qualityBin{}
			}
			evening := snapshot.Evening[k]
			if evening == nil {
				evening = []qualityBin{}
			}
			lines = append(lines, publicQualityLine{k.target, k.node, b, evening})
		}
	}
	send(w, map[string]any{"from_ms": snapshot.From, "to_ms": snapshot.To, "step_ms": snapshot.Step, "retention_days": s.store.probeDays, "lines": lines}, nil)
}
