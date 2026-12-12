package panel

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"strings"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

func authorizeAgent(ctx context.Context, tx *sql.Tx, id, token string) (model.NodeSettings, int64, int64, error) {
	var p model.NodeSettings
	var hash, body []byte
	var version, newest int64
	if len(id) != 24 || len(token) != 43 {
		return p, 0, 0, errDenied
	}
	err := tx.QueryRowContext(ctx, "SELECT key_hash,settings,config_version,newest_ms FROM nodes WHERE id=?", id).
		Scan(&hash, &body, &version, &newest)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && subtle.ConstantTimeCompare(hash, hashSecret(token)) != 1) {
		return p, 0, 0, errDenied
	}
	if err != nil {
		return p, 0, 0, err
	}
	if err := json.Unmarshal(body, &p); err != nil {
		return p, 0, 0, err
	}
	if err := normalizeNode(&p); err != nil {
		return p, 0, 0, err
	}
	if !p.Enabled {
		return p, 0, 0, errDisabled
	}
	return p, version, newest, nil
}

func (s *store) policy(ctx context.Context, id, token string) (model.Policy, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return model.Policy{}, err
	}
	defer tx.Rollback()
	p, version, _, err := authorizeAgent(ctx, tx, id, token)
	if err != nil {
		return model.Policy{}, err
	}
	targets, err := readTargets(ctx, tx, id)
	if err != nil {
		return model.Policy{}, err
	}
	return model.Policy{Aggregations: p.Aggregations, Version: version, ReportSeconds: p.ReportSeconds, PollSeconds: p.PollSeconds,
		ProcessSampleSeconds: *p.ProcessSampleSeconds, CPUSampleSeconds: p.CPUSampleSeconds, SystemSampleSeconds: p.SystemSampleSeconds, TaskBatch: p.TaskBatch, ProbeConcurrency: p.ProbeConcurrency, Interfaces: p.Interfaces, CPUMode: p.CPUMode, Targets: targets}, tx.Commit()
}

func between(value *float64, lo, hi float64) bool {
	return value == nil || (!math.IsNaN(*value) && *value >= lo && *value <= hi)
}

func validSample(s model.Sample) bool {
	if !validProcesses(s.Processes) || !validWindowStats(s) || s.AtMS <= 0 || s.SystemAtMS < 0 || s.SystemAtMS > s.AtMS+1000 || s.CPUCoveredMS < 0 || s.CPUCoveredMS > 3700_000 ||
		s.RxBytes < 0 || s.TxBytes < 0 || s.RxBytes > 1<<45 || s.TxBytes > 1<<45 ||
		len(s.Volumes) > 32 || len(s.Interfaces) > 64 ||
		(s.CPUAvg == nil && s.CPUPeak == nil) != (s.CPUCoveredMS == 0) {
		return false
	}
	for _, v := range []*float64{s.CPUAvg, s.CPUPeak, s.Mem, s.Swap} {
		if !between(v, 0, 100) {
			return false
		}
	}
	if s.CPUAvg != nil && s.CPUPeak != nil && *s.CPUAvg > *s.CPUPeak+1e-8 {
		return false
	}
	for _, v := range []*float64{s.Load1, s.Load5, s.Load15, s.RxBPS, s.TxBPS, s.DiskReadBPS, s.DiskWriteBPS} {
		if !between(v, 0, 1<<45) {
			return false
		}
	}
	if !between(s.TempC, -40, 150) || s.MemTotal != nil && *s.MemTotal < 0 || s.Uptime != nil && *s.Uptime < 0 ||
		s.TCP != nil && *s.TCP < 0 || s.TCPEstablished != nil && *s.TCPEstablished < 0 {
		return false
	}
	for _, v := range s.Volumes {
		if len(v.Mount) > 4096 || len(v.Device) > 4096 || len(v.FS) > 64 ||
			v.Total < 0 || v.Used < 0 || v.Used > v.Total || v.Available < 0 || v.Available > v.Total {
			return false
		}
	}
	for _, i := range s.Interfaces {
		if len(i.Name) > 64 || i.RxCounter < 0 || i.TxCounter < 0 {
			return false
		}
	}
	return true
}

func validProbe(p model.Probe) bool {
	if len(p.TargetID) != 24 || p.Revision < 1 || p.AtMS <= 0 || p.Sent < 1 || p.Sent > 20 || p.OK < 0 || p.OK > p.Sent {
		return false
	}
	if p.OK == 0 {
		return p.MeanMS == nil && p.MinMS == nil && p.MaxMS == nil && p.JitterMS == nil
	}
	return p.MeanMS != nil && p.MinMS != nil && p.MaxMS != nil && *p.MinMS <= *p.MeanMS+1e-8 && *p.MeanMS <= *p.MaxMS+1e-8 &&
		between(p.MeanMS, 0, 60000) && between(p.MinMS, 0, 60000) && between(p.MaxMS, 0, 60000) && between(p.JitterMS, 0, 60000)
}

var insertSample = `INSERT INTO samples(
  node_id,at_ms,cpu_avg,cpu_peak,cpu_covered_ms,mem,swap,load1,load5,load15,rx_bps,tx_bps,disk_read_bps,disk_write_bps,tcp,tcp_established,temp_c,disk_percent,root_percent,` + sampleStatsColumns + `)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?` + strings.Repeat(",?", 1+3*len(model.ResourceFields)) + `) ON CONFLICT(node_id,at_ms) DO NOTHING`

func saveSample(ctx context.Context, tx *sql.Tx, node string, s model.Sample) (bool, error) {
	disk := summarizeVolumes(s.Volumes)
	args := []any{node, s.AtMS, s.CPUAvg, s.CPUPeak, s.CPUCoveredMS, s.Mem, s.Swap,
		s.Load1, s.Load5, s.Load15, s.RxBPS, s.TxBPS, s.DiskReadBPS, s.DiskWriteBPS, s.TCP, s.TCPEstablished, s.TempC, disk.Percent, disk.RootPercent, s.StatsVersion}
	for _, f := range model.ResourceFields {
		if w, ok := s.Stats[f.Name]; ok {
			args = append(args, w.Peak, w.Average, w.CoveredMS)
		} else {
			args = append(args, nil, nil, nil)
		}
	}
	result, err := tx.ExecContext(ctx, insertSample, args...)
	if err != nil {
		return false, err
	}
	rows, err := result.RowsAffected()
	if err != nil || rows == 0 {
		return false, err
	}
	return true, err
}

func (s *store) report(ctx context.Context, id, token string, r model.Report, now time.Time) error {
	if len(r.Samples) == 0 || len(r.Samples) > model.MaxBatch || len(r.Probes) > 128 || r.AppliedVersion < 0 ||
		len(r.Host.Hostname) > 255 || len(r.Host.System) > 255 || len(r.Host.Kernel) > 255 ||
		len(r.Host.Arch) > 32 || len(r.Host.Version) > 64 || r.Host.Cores < 0 || r.Host.Cores > 65536 {
		return invalid("上报批次大小或主机信息无效")
	}
	future := now.Add(90 * time.Second).UnixMilli()
	for _, sample := range r.Samples {
		if !validSample(sample) || sample.AtMS > future {
			return invalid("指标超出范围或节点时钟超前")
		}
	}
	for _, probe := range r.Probes {
		if !validProbe(probe) || probe.AtMS > future {
			return invalid("TCPing 结果无效或节点时钟超前")
		}
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	cfg, version, newest, err := authorizeAgent(ctx, tx, id, token)
	if err != nil {
		return err
	}
	if r.AppliedVersion > version {
		return invalid("策略版本无效")
	}
	metricCutoff := now.AddDate(0, 0, -s.metricDays).UnixMilli()
	probeCutoff := now.AddDate(0, 0, -s.probeDays).UnixMilli()
	var latest *model.Sample
	var fresh []model.Sample
	for _, sample := range r.Samples {
		if sample.AtMS < metricCutoff {
			continue
		}
		added, err := saveSample(ctx, tx, id, sample)
		if err != nil {
			return err
		}
		if added {
			fresh = append(fresh, sample)
		}
		if added && sample.AtMS > newest {
			disk := summarizeVolumes(sample.Volumes)
			sample.DiskPercent, sample.RootPercent = disk.Percent, disk.RootPercent
			latest, newest = &sample, sample.AtMS
		}
	}
	if err := s.accountTraffic(ctx, tx, id, cfg.ReportSeconds, fresh); err != nil {
		return err
	}
	for _, p := range r.Probes {
		if p.AtMS < probeCutoff {
			continue
		}
		// 过期策略或已经取消分配的结果不能计入新目标。
		_, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO probes(target_id,node_id,revision,at_ms,sent,ok,mean_ms,min_ms,max_ms,jitter_ms)
		  SELECT t.id,a.node_id,t.revision,?,?,?,?,?,?,?
		  FROM targets t JOIN assignments a ON a.target_id=t.id
		  WHERE t.id=? AND a.node_id=? AND t.revision=? AND json_extract(t.settings,'$.enabled')=1 AND json_extract(t.settings,'$.attempts')=?`,
			p.AtMS, p.Sent, p.OK, p.MeanMS, p.MinMS, p.MaxMS, p.JitterMS, p.TargetID, id, p.Revision, p.Sent)
		if err != nil {
			return err
		}
	}
	// 到达时刻决定在线，采样时刻决定最新样本，旧批次不能覆盖新快照。
	if _, err := tx.ExecContext(ctx, "UPDATE nodes SET last_seen_ms=max(last_seen_ms,?),applied_version=max(applied_version,?) WHERE id=?",
		now.UnixMilli(), r.AppliedVersion, id); err != nil {
		return err
	}
	if latest != nil {
		if *cfg.ProcessSampleSeconds == 0 {
			latest.Processes = nil
		}
		if s.countries != nil {
			if ip, e := netip.ParseAddr(cfg.LocationIP); e == nil {
				if code := s.countries.lookup(ip); code != "" {
					r.Host.CountryCode = code
					r.Host.CountrySource = "configured_ip"
				}
			} else if network, e := netip.ParsePrefix(r.LocationNetwork); e == nil && network.Addr().Is6() && network.Bits() == 64 && network.Masked() == network {
				if code := s.countries.lookup(network.Addr()); code != "" {
					r.Host.CountryCode = code
					r.Host.CountrySource = "local_ipv6"
				}
			}
		}
		if r.Host.CountryCode == "" {
			if err := tx.QueryRowContext(ctx, "SELECT coalesce(json_extract(host,'$.country_code'),''),coalesce(json_extract(host,'$.country_source'),'') FROM nodes WHERE id=?", id).Scan(&r.Host.CountryCode, &r.Host.CountrySource); err != nil {
				return err
			}
		}
		host, err := json.Marshal(r.Host)
		if err != nil {
			return err
		}
		value, err := json.Marshal(latest)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE nodes SET newest_ms=?,host=?,latest=? WHERE id=?", newest, string(host), string(value), id); err != nil {
			return err
		}
	}
	return tx.Commit()
}
