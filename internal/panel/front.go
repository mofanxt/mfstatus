package panel

import (
	"context"
	"database/sql"
	"errors"
	"github.com/mofanxt/mfstatus/internal/model"
	"net/http"
	"strings"
	"time"
)

// 公开页面使用单独的数据结构，不返回主机名、网卡、地址、配置、备注或未分享节点。
func (s *Server) frontRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/status", s.frontOverview)
	m.HandleFunc("GET /api/status/nodes/{id}/history", func(w http.ResponseWriter, r *http.Request) {
		if !s.canView(r, r.PathValue("id")) {
			send(w, nil, errMissing)
			return
		}
		s.nodeHistory(w, r)
	})
	m.HandleFunc("GET /api/status/targets/{id}/history", func(w http.ResponseWriter, r *http.Request) {
		node := r.URL.Query().Get("node")
		if !s.canView(r, node) {
			send(w, nil, errMissing)
			return
		}
		var v int
		err := s.store.db.QueryRowContext(r.Context(), "SELECT 1 FROM assignments WHERE target_id=? AND node_id=?", r.PathValue("id"), node).Scan(&v)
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
		var disk *float64
		var latest *model.Sample
		if n.Latest != nil {
			v := *n.Latest
			disk = volumeUsage(v.Volumes)
			v.Interfaces = nil
			v.Volumes = nil
			v.RxBytes = 0
			v.TxBytes = 0
			latest = &v
		}
		nodes = append(nodes, map[string]any{"id": n.ID, "name": n.Name, "group": group, "online": n.Online, "country": country, "latest": latest, "disk": disk, "last_seen_ms": n.LastSeenMS, "cpu_mode": n.CPUMode})
	}
	targets, probes, err := s.frontNetwork(ctx, set)
	if err != nil {
		send(w, nil, err)
		return
	}
	send(w, map[string]any{"nodes": nodes, "targets": targets, "probes": probes, "now_ms": now.UnixMilli(), "timezone": s.store.zone.String(), "logged_in": admin, "metric_days": s.store.metricDays, "probe_days": s.store.probeDays}, nil)
}
func (s *Server) frontNetwork(ctx context.Context, visible map[string]bool) ([]any, []model.Probe, error) {
	targets, err := s.store.targets(ctx)
	if err != nil {
		return nil, nil, err
	}
	latest, err := s.store.latestProbes(ctx)
	if err != nil {
		return nil, nil, err
	}
	out := []any{}
	points := []model.Probe{}
	active := map[string]bool{}
	for _, t := range targets {
		ids := []string{}
		for _, id := range t.NodeIDs {
			if visible[id] {
				ids = append(ids, id)
			}
		}
		if len(ids) > 0 && t.Enabled {
			out = append(out, map[string]any{"id": t.ID, "name": t.Name, "region": t.Region, "node_ids": ids, "interval_seconds": t.IntervalSeconds})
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
func volumeUsage(volumes []model.Volume) *float64 {
	sizes := map[int64]bool{}
	seen := map[string]bool{}
	for _, v := range volumes {
		if v.FS != "overlay" && !skipVolume(v.Mount) {
			sizes[v.Total] = true
		}
	}
	var used, available float64
	for _, v := range volumes {
		if v.Total <= 0 || skipVolume(v.Mount) {
			continue
		}
		if v.FS == "overlay" && (v.Mount != "/" || sizes[v.Total]) {
			continue
		}
		if seen[v.Device] {
			continue
		}
		seen[v.Device] = true
		used += float64(v.Used)
		available += float64(v.Available)
	}
	if used+available == 0 {
		return nil
	}
	ratio := 100 * used / (used + available)
	return &ratio
}
func skipVolume(m string) bool {
	return m == "/boot" || strings.HasPrefix(m, "/boot/") || strings.HasPrefix(m, "/var/lib/docker/")
}
