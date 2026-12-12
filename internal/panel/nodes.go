package panel

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/netip"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/mofanxt/mfstatus/internal/model"
)

var ifaceName = regexp.MustCompile(`^[[:alnum:]_.:@-]{1,32}$`)

func cleanName(value string) bool {
	return value != "" && utf8.RuneCountInString(value) <= 80 && strings.IndexFunc(value, unicode.IsControl) < 0
}

func normalizeNode(p *model.NodeSettings) error {
	p.LocationIP = strings.TrimSpace(p.LocationIP)
	if p.LocationIP != "" {
		ip, e := netip.ParseAddr(p.LocationIP)
		if e != nil || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" {
			return invalid("定位 IP 须为公网地址")
		}
		p.LocationIP = ip.Unmap().String()
	}
	p.CountryOverride = strings.ToUpper(strings.TrimSpace(p.CountryOverride))
	if p.CountryOverride != "" && !validCountry(p.CountryOverride) {
		return invalid("国家或地区请填写两位代码")
	}
	p.Name, p.Note = strings.TrimSpace(p.Name), strings.TrimSpace(p.Note)
	if !cleanName(p.Name) || utf8.RuneCountInString(p.Note) > 500 {
		return invalid("节点名称或备注长度不合法")
	}
	if p.ReportSeconds == 0 {
		p.ReportSeconds = model.DefaultReportSeconds
	}
	if p.PollSeconds == 0 {
		p.PollSeconds = model.DefaultPollSeconds
	}
	if p.ReportSeconds < 10 || p.ReportSeconds > 3600 || p.PollSeconds < 10 || p.PollSeconds > 3600 {
		return invalid("上报与轮询间隔须在 10 至 3600 秒之间")
	}
	choices := model.DefaultAggregations()
	for key, mode := range p.Aggregations {
		if _, exists := choices[key]; !exists {
			return invalid("未知资源指标组")
		}
		choices[key] = mode
	}
	p.Aggregations = choices
	if p.CPUMode == "" {
		p.CPUMode = model.CPUModePeak
	}
	if p.CPUMode != model.CPUModePeak && p.CPUMode != model.CPUModeAverage {
		return invalid("CPU 上报方式无效")
	}
	if m := choices["cpu"]; m.Average && !m.Peak {
		p.CPUMode = model.CPUModeAverage
	} else {
		p.CPUMode = model.CPUModePeak
	}
	if len(p.Interfaces) > 16 {
		return invalid("最多选择 16 个接口")
	}
	seen := make(map[string]bool)
	for i, name := range p.Interfaces {
		name = strings.TrimSpace(name)
		if name == "lo" || !ifaceName.MatchString(name) || seen[name] {
			return invalid("接口名无效或重复")
		}
		seen[name], p.Interfaces[i] = true, name
	}
	if p.CPUSampleSeconds == 0 {
		p.CPUSampleSeconds = model.DefaultSampleSeconds
	}
	if p.SystemSampleSeconds == 0 {
		p.SystemSampleSeconds = model.DefaultSampleSeconds
	}
	if p.ProcessSampleSeconds == nil {
		seconds := model.DefaultSampleSeconds
		p.ProcessSampleSeconds = &seconds
	}
	if *p.ProcessSampleSeconds < 0 || *p.ProcessSampleSeconds > p.ReportSeconds {
		return invalid("进程采集间隔应为 0（关闭）或 1 秒至当前上报周期")
	}
	if p.TaskBatch == 0 {
		p.TaskBatch = 20
	}
	if p.ProbeConcurrency == 0 {
		p.ProbeConcurrency = 15
	}
	if p.CPUSampleSeconds < 1 || p.CPUSampleSeconds > p.ReportSeconds || p.SystemSampleSeconds < 1 || p.SystemSampleSeconds > p.ReportSeconds {
		return invalid("CPU 与常规指标的采集间隔应为 1 秒至当前上报周期")
	}
	if p.TrafficResetDay == 0 {
		p.TrafficResetDay = 1
	}
	if p.TrafficResetDay < 1 || p.TrafficResetDay > 31 {
		return invalid("流量重置日须为 1 至 31")
	}
	if p.TaskBatch < 1 || p.TaskBatch > 64 || p.ProbeConcurrency < 1 || p.ProbeConcurrency > 32 || p.SortOrder < 0 {
		return invalid("每批任务、并发或排序超出范围")
	}
	return nil
}

func (s *store) groups(ctx context.Context) ([]model.Group, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT id,name FROM node_groups ORDER BY name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []model.Group{}
	for rows.Next() {
		var item model.Group
		if err := rows.Scan(&item.ID, &item.Name); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func (s *store) saveGroup(ctx context.Context, id int64, name string) (model.Group, error) {
	name = strings.TrimSpace(name)
	item := model.Group{ID: id, Name: name}
	if !cleanName(name) {
		return item, invalid("分组名称无效")
	}
	if id == 0 {
		result, err := s.db.ExecContext(ctx, "INSERT INTO node_groups(name) VALUES(?) ON CONFLICT(name) DO NOTHING", name)
		if err := changed(result, err); err != nil {
			if errors.Is(err, errMissing) {
				err = errConflict
			}
			return item, err
		}
		item.ID, err = result.LastInsertId()
		return item, err
	}
	err := changed(s.db.ExecContext(ctx, `UPDATE node_groups SET name=? WHERE id=?
	 AND NOT EXISTS(SELECT 1 FROM node_groups WHERE name=? AND id<>?)`, name, id, name, id))
	if errors.Is(err, errMissing) {
		err = errConflict
	}
	return item, err
}

func checkGroup(ctx context.Context, tx *sql.Tx, id *int64) error {
	if id == nil {
		return nil
	}
	var v int64
	err := tx.QueryRowContext(ctx, "SELECT id FROM node_groups WHERE id=?", *id).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return invalid("分组不存在")
	}
	return err
}

type addNode struct {
	ID    string `json:"id"`
	Token string `json:"token"`
}

func (s *store) saveNode(ctx context.Context, id string, settings model.NodeSettings) (addNode, error) {
	if err := normalizeNode(&settings); err != nil {
		return addNode{}, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return addNode{}, err
	}
	defer tx.Rollback()
	if err := checkGroup(ctx, tx, settings.GroupID); err != nil {
		return addNode{}, err
	}
	var already int
	if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM nodes WHERE name=? AND id<>?", settings.Name, id).Scan(&already); err != nil {
		return addNode{}, err
	}
	if already != 0 {
		return addNode{}, errConflict
	}
	payload, err := json.Marshal(settings)
	if err != nil {
		return addNode{}, err
	}
	if id == "" {
		node := addNode{ID: identifier(), Token: secret()}
		_, err := tx.ExecContext(ctx, `INSERT INTO nodes(id,name,group_id,settings,key_hash) VALUES(?,?,?,?,?)`,
			node.ID, settings.Name, settings.GroupID, string(payload), hashSecret(node.Token))
		if err != nil {
			return addNode{}, err
		}
		return node, tx.Commit()
	}
	if err := changed(tx.ExecContext(ctx, `UPDATE nodes SET name=?,group_id=?,settings=?,config_version=config_version+1 WHERE id=?`,
		settings.Name, settings.GroupID, string(payload), id)); err != nil {
		return addNode{}, err
	}
	return addNode{ID: id}, tx.Commit()
}

func (s *store) rotateToken(ctx context.Context, id string) (addNode, error) {
	node := addNode{ID: id, Token: secret()}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return node, err
	}
	defer tx.Rollback()
	if err = changed(tx.ExecContext(ctx, "UPDATE nodes SET key_hash=?,applied_version=0,last_seen_ms=0 WHERE id=?", hashSecret(node.Token), id)); err != nil {
		return node, err
	}
	if _, err = tx.ExecContext(ctx, "DELETE FROM enrollments WHERE node_id=?", id); err != nil {
		return node, err
	}
	return node, tx.Commit()
}

func (s *store) nodes(ctx context.Context, id string, now time.Time) ([]model.Node, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	latestCol := "latest"
	if id == "" {
		// 首页和后台总览轮询所有节点。只在已认证的单节点详情中读取进程榜。
		latestCol = "json_remove(latest,'$.processes')"
	}
	query := "SELECT id,group_id,settings,config_version,applied_version,last_seen_ms,host," + latestCol + " FROM nodes"
	var args []any
	if id != "" {
		query += " WHERE id=?"
		args = append(args, id)
	}
	rows, err := tx.QueryContext(ctx, query+" ORDER BY coalesce(json_extract(settings,'$.sort_order'),0),name", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []model.Node{}
	for rows.Next() {
		var n model.Node
		var body, host string
		var latest *string
		var group *int64
		if err := rows.Scan(&n.ID, &group, &body, &n.ConfigVersion, &n.AppliedVersion, &n.LastSeenMS, &host, &latest); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(body), &n.NodeSettings); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(host), &n.Host); err != nil {
			return nil, err
		}
		if latest != nil {
			if err := json.Unmarshal([]byte(*latest), &n.Latest); err != nil {
				return nil, err
			}
		}
		n.GroupID = group
		if err := normalizeNode(&n.NodeSettings); err != nil {
			return nil, err
		}
		if n.Latest != nil && *n.ProcessSampleSeconds == 0 {
			n.Latest.Processes = nil
		}
		ttl := int64(max(90, n.ReportSeconds*3)) * 1000
		n.Online = n.Enabled && n.LastSeenMS > 0 && now.UnixMilli()-n.LastSeenMS <= ttl
		n.SampleFresh = n.Online && n.Latest != nil && now.UnixMilli()-n.Latest.AtMS <= ttl
		result = append(result, n)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if id != "" && len(result) == 0 {
		return nil, errMissing
	}
	return result, tx.Commit()
}
