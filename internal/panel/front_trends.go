package panel

import (
	"context"
	"sync"
	"time"
)

type trendKey struct {
	target, node string
	revision     int64
}

// 紧凑数组依次为小时起点、尝试数、成功数和按成功次数加权的延迟总和。
// 成功数为零时前台显示丢包，但不会把没有延迟读数画成 0 ms。
type hourPoint [4]float64
type probeTrendCache struct {
	mu     sync.Mutex
	minute int64
	value  map[trendKey][]hourPoint
}

func (s *store) probeTrends(ctx context.Context, now time.Time) (map[trendKey][]hourPoint, error) {
	c := &s.trends
	c.mu.Lock()
	defer c.mu.Unlock()
	minute := now.Unix() / 60
	if c.value != nil && c.minute == minute {
		return c.value, nil
	}
	start := now.Truncate(time.Hour).Add(-23 * time.Hour).UnixMilli()
	rows, err := s.db.QueryContext(ctx, `SELECT p.target_id,p.node_id,p.revision,(p.at_ms/3600000)*3600000 AS bucket,
	  sum(p.sent),sum(p.ok),coalesce(sum(p.mean_ms*p.ok),0) FROM probes p
	  JOIN targets t ON t.id=p.target_id AND t.revision=p.revision
	  JOIN assignments a ON a.target_id=p.target_id AND a.node_id=p.node_id
	  WHERE p.at_ms BETWEEN ? AND ? AND json_extract(t.settings,'$.enabled')=1
	  GROUP BY p.target_id,p.node_id,p.revision,bucket ORDER BY bucket`, start, now.UnixMilli())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	next := map[trendKey][]hourPoint{}
	for rows.Next() {
		var k trendKey
		var p hourPoint
		if err := rows.Scan(&k.target, &k.node, &k.revision, &p[0], &p[1], &p[2], &p[3]); err != nil {
			return nil, err
		}
		next[k] = append(next[k], p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	c.minute, c.value = minute, next
	return next, nil
}
