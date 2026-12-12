package panel

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

// 公开页面使用单独的数据结构，不返回主机名、网卡、地址、配置、备注或未分享节点。
func (s *Server) frontRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/status", s.frontOverview)
	m.HandleFunc("GET /api/status/network/summary", s.frontQuality)
	m.HandleFunc("GET /api/status/nodes/{id}/history", func(w http.ResponseWriter, r *http.Request) {
		if !s.canView(r, r.PathValue("id")) {
			send(w, nil, errMissing)
			return
		}
		s.nodeHistory(w, r)
	})
	m.HandleFunc("GET /api/status/nodes/{id}/traffic", func(w http.ResponseWriter, r *http.Request) {
		if !s.canView(r, r.PathValue("id")) {
			send(w, nil, errMissing)
			return
		}
		s.nodeTraffic(w, r)
	})
	m.HandleFunc("GET /api/status/targets/{id}/history", func(w http.ResponseWriter, r *http.Request) {
		node := r.URL.Query().Get("node")
		if !s.canView(r, node) {
			send(w, nil, errMissing)
			return
		}
		var v int
		err := s.store.db.QueryRowContext(r.Context(), `SELECT 1 FROM assignments a JOIN targets t ON t.id=a.target_id
		  WHERE a.target_id=? AND a.node_id=? AND (json_extract(t.settings,'$.enabled')=1 OR ?)`, r.PathValue("id"), node, s.loggedIn(r)).Scan(&v)
		if errors.Is(err, sql.ErrNoRows) {
			err = errMissing
		}
		if err != nil {
			send(w, nil, err)
			return
		}
		s.targetHistory(w, r)
	})
}
func (s *Server) canView(r *http.Request, id string) bool {
	if s.loggedIn(r) {
		return true
	}
	var count int
	err := s.store.db.QueryRowContext(r.Context(), "SELECT count(*) FROM nodes WHERE id=? AND json_extract(settings,'$.public')=1 AND json_extract(settings,'$.enabled')=1", id).Scan(&count)
	return err == nil && count > 0
}
func (s *Server) frontOverview(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	now := time.Now()
	admin := s.loggedIn(r)
	rows, err := s.store.nodes(ctx, "", now)
	if err != nil {
		send(w, nil, err)
		return
	}
	groups, err := s.store.groups(ctx)
	if err != nil {
		send(w, nil, err)
		return
	}
	names := map[int64]string{}
	for _, g := range groups {
		names[g.ID] = g.Name
	}
	traffic, err := s.store.trafficSummaries(ctx, rows, now)
	if err != nil {
		send(w, nil, err)
		return
	}
	set := map[string]bool{}
	nodes := []any{}
	for _, n := range rows {
		if !admin && (!n.Enabled || !n.Public) {
			continue
		}
		set[n.ID] = true
		group := ""
		if n.GroupID != nil {
			group = names[*n.GroupID]
		}
		country := n.CountryOverride
		if country == "" {
			country = n.Host.CountryCode
		}
		var disk diskSummary
		var latest *model.Sample
		if n.Latest != nil {
			v := *n.Latest
			disk = summarizeVolumes(v.Volumes)
			v.DiskPercent, v.RootPercent = disk.Percent, disk.RootPercent
			v.Processes = nil
			v.Interfaces = nil
			v.Volumes = nil
			v.RxBytes = 0
			v.TxBytes = 0
			latest = &v
		}
		nodes = append(nodes, map[string]any{"id": n.ID, "name": n.Name, "group": group, "online": n.Online, "enabled": n.Enabled, "sample_fresh": n.SampleFresh, "country": country, "latest": latest, "disk": disk.Percent, "storage": disk, "platform": platformLabel(n.Host.System), "arch": n.Host.Arch, "cores": n.Host.Cores, "report_family": n.Host.ReportFamily, "last_seen_ms": n.LastSeenMS, "cpu_mode": n.CPUMode, "aggregations": n.Aggregations, "traffic": traffic[n.ID]})
	}
	targets, probes, err := s.frontNetwork(ctx, set)
	if err != nil {
		send(w, nil, err)
		return
	}
	send(w, map[string]any{"nodes": nodes, "targets": targets, "probes": probes, "now_ms": now.UnixMilli(), "timezone": s.store.zone.String(), "logged_in": admin, "metric_days": s.store.metricDays, "probe_days": s.store.probeDays}, nil)
}
func (s *Server) frontNetwork(ctx context.Context, visible map[string]bool) ([]any, []latestProbe, error) {
	if len(visible) == 0 {
		return []any{}, []latestProbe{}, nil
	}
	targets, err := s.store.targets(ctx)
	if err != nil {
		return nil, nil, err
	}
	latest, err := s.store.latestProbes(ctx)
	if err != nil {
		return nil, nil, err
	}
	history, err := s.store.probeTrends(ctx, time.Now())
	if err != nil {
		return nil, nil, err
	}
	out := []any{}
	points := []latestProbe{}
	active := map[string]bool{}
	for _, t := range targets {
		ids := []string{}
		strips := map[string][]hourPoint{}
		for _, id := range t.NodeIDs {
			if visible[id] {
				ids = append(ids, id)
				if v := history[trendKey{t.ID, id, t.Revision}]; len(v) > 0 {
					strips[id] = v
				}
			}
		}
		if len(ids) > 0 && t.Enabled {
			out = append(out, map[string]any{"id": t.ID, "name": t.Name, "region": t.Region, "revision": t.Revision, "node_ids": ids, "interval_seconds": t.IntervalSeconds, "operator": operatorLabel(t.Operator, t.Name), "trends": strips})
			active[t.ID] = true
		}
	}
	for _, p := range latest {
		if visible[p.NodeID] && active[p.TargetID] {
			points = append(points, p)
		}
	}
	return out, points, nil
}

// 与 df 的使用率口径一致，文件系统保留块不计入普通用户的可用空间。
// 排除启动分区、重复绑定挂载，以及和物理根分区指向同一存储的 overlay。
type diskSummary struct {
	Total       int64    `json:"total"`
	Used        int64    `json:"used"`
	Available   int64    `json:"available"`
	Percent     *float64 `json:"percent"`
	RootPercent *float64 `json:"root_percent"`
}

func diskRatio(used, available int64) *float64 {
	capacity := float64(used) + float64(available)
	if capacity <= 0 {
		return nil
	}
	v := 100 * float64(used) / capacity
	return &v
}
func summarizeVolumes(volumes []model.Volume) diskSummary {
	var s diskSummary
	sizes, seen := map[int64]bool{}, map[string]bool{}
	for _, v := range volumes {
		if v.FS != "overlay" && !skipVolume(v.Mount) {
			sizes[v.Total] = true
		}
		if v.Mount == "/" && v.Total > 0 {
			s.RootPercent = diskRatio(v.Used, v.Available)
		}
	}
	// overlay 根分区可提供主分区读数，即使它和底层设备只计一次总容量。
	for _, v := range volumes {
		if v.Total <= 0 || skipVolume(v.Mount) || seen[v.Device] || (v.FS == "overlay" && (v.Mount != "/" || sizes[v.Total])) {
			continue
		}
		seen[v.Device] = true
		if v.Total > math.MaxInt64-s.Total || v.Used > math.MaxInt64-s.Used || v.Available > math.MaxInt64-s.Available {
			return diskSummary{RootPercent: s.RootPercent}
		}
		s.Total += v.Total
		s.Used += v.Used
		s.Available += v.Available
	}
	s.Percent = diskRatio(s.Used, s.Available)
	return s
}
func volumeUsage(volumes []model.Volume) *float64 { return summarizeVolumes(volumes).Percent }
func platformLabel(system string) string {
	lower := strings.ToLower(system)
	for _, name := range []string{"iStoreOS", "OpenWrt", "Alpine", "Debian", "Ubuntu", "Rocky", "Fedora", "Arch", "CentOS", "AlmaLinux", "NixOS"} {
		if strings.Contains(lower, strings.ToLower(name)) {
			return name
		}
	}
	if system != "" {
		return "Linux"
	}
	return ""
}
func operatorLabel(config, name string) string {
	if config != "" {
		return config
	}
	for _, op := range []string{"电信", "联通", "移动"} {
		if strings.Contains(name, op) {
			return op
		}
	}
	return "其他"
}
func skipVolume(m string) bool {
	return m == "/boot" || strings.HasPrefix(m, "/boot/") || strings.HasPrefix(m, "/var/lib/docker/")
}
