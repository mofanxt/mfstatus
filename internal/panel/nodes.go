package panel

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/mofanxt/mfstatus/internal/model"
)

const dateLayout = "2006-01-02"

var (
	ifaceName = regexp.MustCompile(`^[[:alnum:]_.:@-]{1,32}$`)
	currency  = regexp.MustCompile(`^[A-Z]{3}$`)
)

func cleanName(value string) bool {
	return value != "" && utf8.RuneCountInString(value) <= 80 && strings.IndexFunc(value, unicode.IsControl) < 0
}

func validDate(value string) bool {
	t, err := time.Parse(dateLayout, value)
	return err == nil && t.Year() >= 1970 && t.Year() <= 9999
}

func normalizeNode(p *model.NodeSettings) error {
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
	if p.CPUMode == "" {
		p.CPUMode = model.CPUModePeak
	}
	if p.CPUMode != model.CPUModePeak && p.CPUMode != model.CPUModeAverage {
		return invalid("CPU 上报方式无效")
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
	if p.DueDate != "" && !validDate(p.DueDate) {
		return invalid("到期日期格式无效")
	}
	p.Currency = strings.ToUpper(strings.TrimSpace(p.Currency))
	if p.CostMinor != nil && (*p.CostMinor < 0 || *p.CostMinor > 1e12 || !currency.MatchString(p.Currency)) {
		return invalid("请填写有效的费用与三位币种代码")
	}
	if p.Currency != "" && !currency.MatchString(p.Currency) {
		return invalid("币种须为三位字母代码")
	}
	switch p.BillingPeriod {
	case "", "monthly", "yearly", "other":
	default:
		return invalid("续费周期无效")
	}
	if p.ResetDay == 0 {
		p.ResetDay = 1
	}
	if p.TrafficWarn == 0 {
		p.TrafficWarn = 80
	}
	if p.Direction == "" {
		p.Direction = "sum"
	}
	if p.QuotaBytes < 0 || p.ResetDay < 1 || p.ResetDay > 31 || p.TrafficWarn < 1 || p.TrafficWarn > 100 {
		return invalid("配额、重置日期或告警百分比无效")
	}
	switch p.Direction {
	case "sum", "rx", "tx", "max":
	default:
		return invalid("流量计量方向无效")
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
	err := changed(s.db.ExecContext(ctx, "UPDATE nodes SET key_hash=?,applied_version=0,last_seen_ms=0 WHERE id=?", hashSecret(node.Token), id))
	return node, err
}

func (s *store) nodes(ctx context.Context, id string, now time.Time) ([]model.Node, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	query := "SELECT id,group_id,settings,config_version,applied_version,last_seen_ms,host,latest FROM nodes"
	var args []any
	if id != "" {
		query += " WHERE id=?"
		args = append(args, id)
	}
	rows, err := tx.QueryContext(ctx, query+" ORDER BY name", args...)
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
		if n.CPUMode == "" {
			n.CPUMode = model.CPUModePeak
		}
		n.Online = n.Enabled && n.LastSeenMS > 0 && now.UnixMilli()-n.LastSeenMS <= int64(max(90, n.ReportSeconds*3))*1000
		if n.DueDate != "" {
			due, er := time.Parse(dateLayout, n.DueDate)
			today, _ := time.Parse(dateLayout, now.In(s.zone).Format(dateLayout))
			if er == nil {
				days := int((due.Unix() - today.Unix()) / 86400)
				n.DaysDue = &days
			}
		}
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
	for i := range result {
		node := &result[i]
		t, err := traffic(ctx, tx, node.ID, node.NodeSettings, now.In(s.zone))
		if err != nil {
			return nil, err
		}
		node.Traffic = t
	}
	return result, tx.Commit()
}

func cycle(now time.Time, reset int) (start, next string) {
	year, month, day := now.Date()
	zone := now.Location()
	at := func(y int, m time.Month) time.Time {
		last := time.Date(y, m+1, 0, 0, 0, 0, 0, zone).Day()
		return time.Date(y, m, min(last, reset), 0, 0, 0, 0, zone)
	}
	if day < at(year, month).Day() {
		prev := now.AddDate(0, 0, -(day + 1))
		return at(prev.Year(), prev.Month()).Format(dateLayout), at(year, month).Format(dateLayout)
	}
	return at(year, month).Format(dateLayout), at(year, month+1).Format(dateLayout)
}

func useTraffic(rx, tx int64, direction string) int64 {
	switch direction {
	case "rx":
		return rx
	case "tx":
		return tx
	case "max":
		return max(rx, tx)
	default:
		return rx + tx
	}
}

func traffic(ctx context.Context, tx *sql.Tx, id string, p model.NodeSettings, local time.Time) (model.Traffic, error) {
	start, end := cycle(local, p.ResetDay)
	t := model.Traffic{Start: start, End: end, QuotaBytes: p.QuotaBytes}
	err := tx.QueryRowContext(ctx, `SELECT COALESCE(sum(rx_bytes),0),COALESCE(sum(tx_bytes),0),
	  COALESCE((SELECT bytes FROM traffic_offsets WHERE node_id=? AND period_start=?),0)
	  FROM daily_traffic WHERE node_id=? AND day>=? AND day<?`, id, start, id, start, end).Scan(&t.RxBytes, &t.TxBytes, &t.Offset)
	t.UsedBytes = max(0, useTraffic(t.RxBytes, t.TxBytes, p.Direction)+t.Offset)
	return t, err
}

func (s *store) calibrate(ctx context.Context, id string, used int64, period string, now time.Time) error {
	if used < 0 || used > 1<<55 {
		return invalid("校准后的用量超出范围")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var body []byte
	if err := tx.QueryRowContext(ctx, "SELECT settings FROM nodes WHERE id=?", id).Scan(&body); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return errMissing
		}
		return err
	}
	var p model.NodeSettings
	if err := json.Unmarshal(body, &p); err != nil {
		return err
	}
	t, err := traffic(ctx, tx, id, p, now.In(s.zone))
	if err != nil {
		return err
	}
	if period != t.Start {
		return fmt.Errorf("%w：流量周期已变更，请刷新重试", errConflict)
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO traffic_offsets(node_id,period_start,bytes) VALUES(?,?,?)
	  ON CONFLICT(node_id,period_start) DO UPDATE SET bytes=excluded.bytes`, id, t.Start, used-useTraffic(t.RxBytes, t.TxBytes, p.Direction))
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *store) payments(ctx context.Context, id string) ([]model.Payment, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id,node_id,paid_date,due_date,amount,currency,note
	  FROM payments WHERE node_id=? ORDER BY paid_date DESC,id DESC LIMIT 200`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []model.Payment{}
	for rows.Next() {
		var item model.Payment
		if err := rows.Scan(&item.ID, &item.NodeID, &item.PaidDate, &item.DueDate, &item.Amount, &item.Currency, &item.Note); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func (s *store) recordPayment(ctx context.Context, id string, p model.Payment, now time.Time) error {
	p.Currency, p.Note = strings.ToUpper(strings.TrimSpace(p.Currency)), strings.TrimSpace(p.Note)
	if !validDate(p.PaidDate) || !validDate(p.DueDate) || p.PaidDate > now.In(s.zone).Format(dateLayout) ||
		p.DueDate <= p.PaidDate || p.Amount < 0 || p.Amount > 1e12 || !currency.MatchString(p.Currency) || utf8.RuneCountInString(p.Note) > 500 {
		return invalid("续费记录日期或金额无效")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var current string
	if err := tx.QueryRowContext(ctx, "SELECT COALESCE(json_extract(settings,'$.due_date'),'') FROM nodes WHERE id=?", id).Scan(&current); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return errMissing
		}
		return err
	}
	if current >= p.DueDate {
		return fmt.Errorf("%w：续费后的到期日须延后", errConflict)
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO payments(node_id,paid_date,due_date,amount,currency,note) VALUES(?,?,?,?,?,?)",
		id, p.PaidDate, p.DueDate, p.Amount, p.Currency, p.Note); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE nodes SET settings=json_set(settings,'$.due_date',?) WHERE id=?", p.DueDate, id); err != nil {
		return err
	}
	return tx.Commit()
}
