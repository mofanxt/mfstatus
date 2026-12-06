package panel

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

type metricHistory struct {
	FromMS int64          `json:"from_ms"`
	ToMS   int64          `json:"to_ms"`
	StepMS int64          `json:"step_ms"`
	Points []model.Sample `json:"points"`
}

type probeHistoryPoint struct {
	model.Probe
	Loss float64 `json:"loss"`
}

type probeHistory struct {
	FromMS int64               `json:"from_ms"`
	ToMS   int64               `json:"to_ms"`
	StepMS int64               `json:"step_ms"`
	Points []probeHistoryPoint `json:"points"`
}

func chartStep(hours int, baseSeconds int) int64 {
	return int64(max(baseSeconds, (hours*3600+719)/720)) * 1000
}

func (s *store) history(ctx context.Context, id string, hours int, now time.Time) (metricHistory, error) {
	var base int
	err := s.db.QueryRowContext(ctx, "SELECT json_extract(settings,'$.report_seconds') FROM nodes WHERE id=?", id).Scan(&base)
	if errors.Is(err, sql.ErrNoRows) {
		err = errMissing
	}
	if err != nil {
		return metricHistory{}, err
	}
	// 用至少 1 毫秒的时间桶保留短窗口中每个原始上报点。
	step := int64(1)
	if hours > 6 || hours*3600/base > 1000 {
		step = chartStep(hours, base)
	}
	data := metricHistory{FromMS: now.Add(-time.Duration(hours) * time.Hour).UnixMilli(),
		ToMS: now.UnixMilli(), StepMS: max(step, int64(base)*1000), Points: []model.Sample{}}
	rows, err := s.db.QueryContext(ctx, `SELECT min(at_ms),
	  sum(cpu_avg*cpu_covered_ms)/nullif(sum(CASE WHEN cpu_avg IS NOT NULL THEN cpu_covered_ms ELSE 0 END),0), max(cpu_peak), sum(cpu_covered_ms),
	  avg(mem),avg(swap),avg(load1),avg(load5),avg(load15),avg(rx_bps),avg(tx_bps),avg(disk_read_bps),avg(disk_write_bps),
	  avg(tcp),avg(tcp_established),max(temp_c),avg(disk_percent),avg(root_percent),`+sampleStatsSelect+`
	  FROM samples WHERE node_id=? AND at_ms>=? AND at_ms<=? GROUP BY (at_ms / ?),stats_version ORDER BY min(at_ms)`, id, data.FromMS, data.ToMS, step)
	if err != nil {
		return data, err
	}
	defer rows.Close()
	for rows.Next() {
		var p model.Sample
		var tcp, ready *float64
		args := []any{&p.AtMS, &p.CPUAvg, &p.CPUPeak, &p.CPUCoveredMS, &p.Mem, &p.Swap, &p.Load1, &p.Load5, &p.Load15,
			&p.RxBPS, &p.TxBPS, &p.DiskReadBPS, &p.DiskWriteBPS, &tcp, &ready, &p.TempC, &p.DiskPercent, &p.RootPercent, &p.StatsVersion}
		stats := make([]model.WindowStat, len(model.ResourceFields))
		for i := range stats {
			v := &stats[i]
			args = append(args, &v.Peak, &v.Average, &v.CoveredMS)
		}
		if err := rows.Scan(args...); err != nil {
			return data, err
		}
		for i, v := range stats {
			if v.Peak != nil || v.Average != nil {
				if p.Stats == nil {
					p.Stats = map[string]model.WindowStat{}
				}
				p.Stats[model.ResourceFields[i].Name] = v
			}
		}
		if tcp != nil {
			n := int(*tcp + 0.5)
			p.TCP = &n
		}
		if ready != nil {
			n := int(*ready + 0.5)
			p.TCPEstablished = &n
		}
		data.Points = append(data.Points, p)
	}
	return data, rows.Err()
}

func (s *store) targetHistory(ctx context.Context, id, node string, hours int, now time.Time) (probeHistory, error) {
	var base int
	var version int64
	err := s.db.QueryRowContext(ctx, "SELECT json_extract(settings,'$.interval_seconds'),revision FROM targets WHERE id=?", id).Scan(&base, &version)
	if errors.Is(err, sql.ErrNoRows) {
		err = errMissing
	}
	if err != nil {
		return probeHistory{}, err
	}
	step := int64(1)
	if hours > 6 || hours*3600/base > 1000 {
		step = chartStep(hours, base)
	}
	data := probeHistory{FromMS: now.Add(-time.Duration(hours) * time.Hour).UnixMilli(),
		ToMS: now.UnixMilli(), StepMS: max(step, int64(base)*1000), Points: []probeHistoryPoint{}}
	rows, err := s.db.QueryContext(ctx, `SELECT (at_ms / ?)*? AS bucket,sum(sent),sum(ok),
	  sum(mean_ms*ok)/nullif(sum(ok),0),min(min_ms),max(max_ms),avg(jitter_ms)
	  FROM probes WHERE target_id=? AND node_id=? AND revision=? AND at_ms>=? AND at_ms<=? GROUP BY bucket ORDER BY bucket`,
		step, step, id, node, version, data.FromMS, data.ToMS)
	if err != nil {
		return data, err
	}
	defer rows.Close()
	for rows.Next() {
		var p probeHistoryPoint
		if err := rows.Scan(&p.AtMS, &p.Sent, &p.OK, &p.MeanMS, &p.MinMS, &p.MaxMS, &p.JitterMS); err != nil {
			return data, err
		}
		p.Loss = 100 * float64(p.Sent-p.OK) / float64(p.Sent)
		data.Points = append(data.Points, p)
	}
	return data, rows.Err()
}
