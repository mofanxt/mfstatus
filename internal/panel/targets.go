package panel

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/netip"
	"regexp"
	"strings"

	"github.com/mofanxt/mfstatus/internal/model"
)

var dnsLabel = regexp.MustCompile(`^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)

func normalizeTarget(t *model.Target) error {
	switch t.Operator {
	case "", "电信", "联通", "移动", "其他":
	default:
		return invalid("运营商不在可选范围内")
	}

	t.Name, t.Region, t.Host = strings.TrimSpace(t.Name), strings.TrimSpace(t.Region), strings.TrimSpace(t.Host)
	if !cleanName(t.Name) || (t.Region != "" && !cleanName(t.Region)) {
		return invalid("目标名称或分组无效")
	}
	switch t.Family {
	case "", "auto":
		t.Family = "auto"
	case "ipv4", "ipv6":
	default:
		return invalid("地址族无效")
	}
	if addr, err := netip.ParseAddr(t.Host); err == nil {
		if addr.Zone() != "" || (t.Family == "ipv4" && !addr.Unmap().Is4()) || (t.Family == "ipv6" && addr.Unmap().Is4()) {
			return invalid("目标 IP 与地址族不匹配")
		}
	} else {
		bare := strings.TrimSuffix(t.Host, ".")
		if len(bare) == 0 || len(bare) > 253 {
			return invalid("请输入域名或 IP 地址")
		}
		for part := range strings.SplitSeq(bare, ".") {
			if !dnsLabel.MatchString(part) {
				return invalid("请输入域名或 IP 地址")
			}
		}
	}
	if t.IntervalSeconds == 0 {
		t.IntervalSeconds = 60
	}
	if t.Attempts == 0 && t.TimeoutMS == 0 && t.AttemptGapMS == 0 {
		t.AttemptGapMS = 200
	}
	if t.Attempts == 0 {
		t.Attempts = 8
	}
	if t.TimeoutMS == 0 {
		t.TimeoutMS = 5000
	}
	if t.SortOrder < 0 || t.Port < 1 || t.Port > 65535 || t.IntervalSeconds < 10 || t.IntervalSeconds > 3600 ||
		t.Attempts < 1 || t.Attempts > 20 || t.TimeoutMS < 100 || t.TimeoutMS > 10000 || t.AttemptGapMS < 0 || t.AttemptGapMS > 10000 ||
		t.Attempts*t.TimeoutMS+(t.Attempts-1)*t.AttemptGapMS > t.IntervalSeconds*1000 {
		return invalid("TCPing 端口、间隔、次数或超时无效")
	}
	if len(t.NodeIDs) > 256 {
		return invalid("单个目标最多分配 256 个节点")
	}
	seen := make(map[string]bool)
	for _, id := range t.NodeIDs {
		if id == "" || seen[id] {
			return invalid("探测节点无效或重复")
		}
		seen[id] = true
	}
	return nil
}

func readTargets(ctx context.Context, tx *sql.Tx, byNode string) ([]model.Target, error) {
	q := "SELECT id,revision,settings FROM targets ORDER BY coalesce(json_extract(settings,'$.sort_order'),0),name"
	var args []any
	if byNode != "" {
		q = `SELECT t.id,t.revision,t.settings FROM targets t JOIN assignments a ON a.target_id=t.id
		  WHERE a.node_id=? AND json_extract(t.settings,'$.enabled')=1 ORDER BY t.name`
		args = append(args, byNode)
	}
	rows, err := tx.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []model.Target{}
	for rows.Next() {
		var id, payload string
		var version int64
		if err := rows.Scan(&id, &version, &payload); err != nil {
			return nil, err
		}
		var t model.Target
		if err := json.Unmarshal([]byte(payload), &t); err != nil {
			return nil, err
		}
		t.ID, t.Revision = id, version
		result = append(result, t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if byNode != "" {
		return result, nil
	}
	assignments, err := tx.QueryContext(ctx, "SELECT target_id,node_id FROM assignments ORDER BY node_id")
	if err != nil {
		return nil, err
	}
	defer assignments.Close()
	ids := make(map[string][]string)
	for assignments.Next() {
		var target, node string
		if err := assignments.Scan(&target, &node); err != nil {
			return nil, err
		}
		ids[target] = append(ids[target], node)
	}
	for i := range result {
		result[i].NodeIDs = ids[result[i].ID]
	}
	return result, assignments.Err()
}

func (s *store) targets(ctx context.Context) ([]model.Target, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	result, err := readTargets(ctx, tx, "")
	if err != nil {
		return nil, err
	}
	return result, tx.Commit()
}

func (s *store) saveTarget(ctx context.Context, id string, target model.Target) (string, error) {
	if err := normalizeTarget(&target); err != nil {
		return "", err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var sameName int
	if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM targets WHERE name=? AND id<>?", target.Name, id).Scan(&sameName); err != nil {
		return "", err
	}
	if sameName != 0 {
		return "", errConflict
	}
	nodes := target.NodeIDs
	target.NodeIDs, target.ID, target.Revision = nil, "", 0
	settings, err := json.Marshal(target)
	if err != nil {
		return "", err
	}
	affected := make(map[string]bool)
	if id == "" {
		id = identifier()
		_, err = tx.ExecContext(ctx, "INSERT INTO targets(id,name,settings) VALUES(?,?,?)", id, target.Name, string(settings))
	} else {
		var previous []byte
		if err := tx.QueryRowContext(ctx, "SELECT settings FROM targets WHERE id=?", id).Scan(&previous); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return "", errMissing
			}
			return "", err
		}
		var prior model.Target
		if err := json.Unmarshal(previous, &prior); err != nil {
			return "", err
		}
		resetRevision := target.Enabled != prior.Enabled || target.Host != prior.Host || target.Port != prior.Port || target.Family != prior.Family ||
			target.AttemptGapMS != prior.AttemptGapMS || target.Attempts != prior.Attempts || target.TimeoutMS != prior.TimeoutMS || target.IntervalSeconds != prior.IntervalSeconds
		_, err = tx.ExecContext(ctx, "UPDATE targets SET name=?,settings=?,revision=revision+? WHERE id=?", target.Name, string(settings), resetRevision, id)
		if err == nil {
			rows, err := tx.QueryContext(ctx, "SELECT node_id FROM assignments WHERE target_id=?", id)
			if err != nil {
				return "", err
			}
			for rows.Next() {
				var node string
				if err := rows.Scan(&node); err != nil {
					rows.Close()
					return "", err
				}
				affected[node] = true
			}
			rowErr := rows.Err()
			rows.Close()
			if rowErr != nil {
				return "", rowErr
			}
			_, err = tx.ExecContext(ctx, "DELETE FROM assignments WHERE target_id=?", id)
			if err != nil {
				return "", err
			}
		}
	}
	if err != nil {
		return "", err
	}
	for _, node := range nodes {
		var count int
		err := tx.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM assignments WHERE node_id=n.id)
		  FROM nodes n WHERE n.id=?`, node).Scan(&count)
		if errors.Is(err, sql.ErrNoRows) {
			return "", invalid("来源节点不存在")
		}
		if err != nil {
			return "", err
		}
		if count >= model.MaxTargetsPerNode {
			return "", invalid("单节点探测目标超过上限")
		}
		if _, err := tx.ExecContext(ctx, "INSERT INTO assignments(target_id,node_id) VALUES(?,?)", id, node); err != nil {
			return "", err
		}
		affected[node] = true
	}
	for node := range affected {
		if _, err := tx.ExecContext(ctx, "UPDATE nodes SET config_version=config_version+1 WHERE id=?", node); err != nil {
			return "", err
		}
	}
	return id, tx.Commit()
}

func (s *store) deleteTarget(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE nodes SET config_version=config_version+1
	  WHERE id IN(SELECT node_id FROM assignments WHERE target_id=?)`, id); err != nil {
		return err
	}
	if err := changed(tx.ExecContext(ctx, "DELETE FROM targets WHERE id=?", id)); err != nil {
		return err
	}
	return tx.Commit()
}

// 最新结果的有效期包含来源上报间隔及单轮探测可能耗费的时间。
type latestProbe struct {
	model.Probe
	FreshForMS int64 `json:"fresh_for_ms"`
}

// 每条分配线路取最新一轮。CROSS JOIN 固定连接顺序：先遍历分配线路，再按主键查探测表。
// 没有 ANALYZE 统计时，SQLite 3.54 会把普通 JOIN 规划成全表扫描探测记录并逐行执行子查询，
// 14 天约百万行时单次请求需数秒。
const latestProbesSQL = `SELECT p.target_id,p.node_id,p.revision,p.at_ms,p.sent,p.ok,p.mean_ms,p.min_ms,p.max_ms,p.jitter_ms,
      coalesce(json_extract(n.settings,'$.report_seconds'),30), coalesce(json_extract(t.settings,'$.interval_seconds'),60),
      coalesce(json_extract(t.settings,'$.attempts'),8), coalesce(json_extract(t.settings,'$.attempt_gap_ms'),200), coalesce(json_extract(t.settings,'$.timeout_ms'),5000)
      FROM assignments a JOIN targets t ON a.target_id=t.id JOIN nodes n ON n.id=a.node_id
	  CROSS JOIN probes p ON p.target_id=a.target_id AND p.node_id=a.node_id AND p.revision=t.revision
	    AND p.at_ms=(SELECT max(b.at_ms) FROM probes b WHERE b.target_id=a.target_id AND b.node_id=a.node_id AND b.revision=t.revision)`

func (s *store) latestProbes(ctx context.Context) ([]latestProbe, error) {
	rows, err := s.db.QueryContext(ctx, latestProbesSQL)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []latestProbe{}
	for rows.Next() {
		var p latestProbe
		var report, cycle, attempts, gap, timeout int64
		if err := rows.Scan(&p.TargetID, &p.NodeID, &p.Revision, &p.AtMS, &p.Sent, &p.OK, &p.MeanMS, &p.MinMS, &p.MaxMS, &p.JitterMS, &report, &cycle, &attempts, &gap, &timeout); err != nil {
			return nil, err
		}
		roundMS := (attempts+1)*timeout + (attempts-1)*gap
		p.FreshForMS = max(180000, 3*max(cycle*1000, roundMS)+report*1000)
		result = append(result, p)
	}
	return result, rows.Err()
}
