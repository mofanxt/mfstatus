package panel

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

var (
	errInvalid  = errors.New("请求数据无效")
	errMissing  = errors.New("记录不存在")
	errConflict = errors.New("记录冲突")
	errDenied   = errors.New("凭据无效")
	errDisabled = errors.New("节点已停用")
)

func invalid(message string) error {
	return fmt.Errorf("%w：%s", errInvalid, message)
}

type store struct {
	trends        probeTrendCache
	quality       qualityCache
	qualityReader *sql.DB
	countries     *countryDB
	db            *sql.DB
	zone          *time.Location
	metricDays    int
	probeDays     int
}

func openStore(path string, zone *time.Location, metricDays, probeDays int) (*store, error) {
	if path != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return nil, err
		}
		f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			return nil, err
		}
		info, statErr := f.Stat()
		closeErr := f.Close()
		if statErr != nil || closeErr != nil {
			return nil, errors.Join(statErr, closeErr)
		}
		if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
			return nil, errors.New("数据库文件须为权限 0600 的普通文件")
		}
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;"); err != nil {
		db.Close()
		return nil, err
	}
	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		db.Close()
		return nil, err
	}
	var upgrade string
	switch version {
	case 0:
		upgrade = schema + migrationV4 + migrationV5
	case 1:
		upgrade = migrationV2 + migrationV3 + migrationV4 + migrationV5
	case 2:
		upgrade = migrationV3 + migrationV4 + migrationV5
	case 3:
		upgrade = migrationV4 + migrationV5
	case 4:
		upgrade = migrationV5
	case 5, 6, 7:
	default:
		db.Close()
		return nil, fmt.Errorf("不能读取数据库版本 %d", version)
	}
	if version < 6 {
		upgrade += migrationV6
	}
	if version < 7 {
		upgrade += migrationV7
	}
	if upgrade != "" {
		tx, err := db.Begin()
		if err == nil {
			defer tx.Rollback()
			if _, err = tx.Exec(upgrade); err == nil {
				err = tx.Commit()
			}
		}
		if err != nil {
			db.Close()
			return nil, err
		}
	}
	reader := db
	if path != ":memory:" {
		abs, e := filepath.Abs(path)
		if e != nil {
			db.Close()
			return nil, e
		}
		// 独立的只读 WAL 连接使长时间范围的质量统计不占用 Agent 上报连接。
		u := url.URL{Scheme: "file", Path: abs}
		reader, e = sql.Open("sqlite", u.String()+"?mode=ro&_pragma=busy_timeout(5000)")
		if e != nil {
			db.Close()
			return nil, e
		}
		reader.SetMaxOpenConns(1)
	}
	return &store{db: db, qualityReader: reader, zone: zone, metricDays: metricDays, probeDays: probeDays}, nil
}

func (s *store) close() error {
	if s.qualityReader != nil && s.qualityReader != s.db {
		return errors.Join(s.qualityReader.Close(), s.db.Close())
	}
	return s.db.Close()
}

const schema = `
CREATE TABLE node_groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE
);
CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  group_id INTEGER REFERENCES node_groups(id) ON DELETE SET NULL,
  settings TEXT NOT NULL,
  key_hash BLOB NOT NULL,
  config_version INTEGER NOT NULL DEFAULT 1,
  applied_version INTEGER NOT NULL DEFAULT 0,
  last_seen_ms INTEGER NOT NULL DEFAULT 0,
  newest_ms INTEGER NOT NULL DEFAULT 0,
  host TEXT NOT NULL DEFAULT '{}',
  latest TEXT
);
CREATE TABLE samples (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  at_ms INTEGER NOT NULL,
  cpu_avg REAL, cpu_peak REAL, cpu_covered_ms INTEGER NOT NULL,
  mem REAL, swap REAL, load1 REAL, load5 REAL, load15 REAL,
  rx_bps REAL, tx_bps REAL, disk_read_bps REAL, disk_write_bps REAL,
  tcp INTEGER, tcp_established INTEGER, temp_c REAL, disk_percent REAL, root_percent REAL,
  PRIMARY KEY (node_id, at_ms)
);
CREATE INDEX samples_time ON samples(at_ms);
CREATE TABLE targets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  revision INTEGER NOT NULL DEFAULT 1,
  settings TEXT NOT NULL
);
CREATE TABLE assignments (
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  PRIMARY KEY (target_id, node_id)
);
CREATE INDEX assignments_node ON assignments(node_id);
CREATE TABLE probes (
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  sent INTEGER NOT NULL, ok INTEGER NOT NULL,
  mean_ms REAL, min_ms REAL, max_ms REAL, jitter_ms REAL,
  PRIMARY KEY (target_id, node_id, revision, at_ms)
);
CREATE INDEX probes_time ON probes(at_ms);
` + enrollmentSchema + `
PRAGMA user_version=3;
`
const enrollmentSchema = `
CREATE TABLE enrollments(node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, grant_hash BLOB NOT NULL UNIQUE, expires_ms INTEGER NOT NULL, claimed_hash BLOB);
`
const migrationV2 = enrollmentSchema + `
DROP TABLE payments;
DROP TABLE traffic_offsets;
DROP TABLE daily_traffic;
UPDATE nodes SET settings=json_remove(settings,'$.due_date','$.cost_minor','$.currency','$.billing_period','$.quota_bytes','$.reset_day','$.direction','$.traffic_warn'),config_version=config_version+1;
PRAGMA user_version=2;
`

// 旧版本没有保存各采样时刻的磁盘容量。历史空值保留，不用当前数值回填。
const migrationV3 = `
ALTER TABLE samples ADD COLUMN disk_percent REAL;
ALTER TABLE samples ADD COLUMN root_percent REAL;
PRAGMA user_version=3;
`

const migrationV4 = `
CREATE TABLE admin_sessions(token_hash BLOB NOT NULL PRIMARY KEY CHECK(length(token_hash)=32), expires_ms INTEGER NOT NULL);
PRAGMA user_version=4;
`

// 将旧的自动间隔换成固定的 1 秒，并通知运行中的 Agent。手动设置与历史不受影响。
const migrationV6 = `
UPDATE nodes SET settings=json_set(settings,'$.system_sample_seconds',1), config_version=config_version+1
WHERE coalesce(json_extract(settings,'$.system_sample_seconds'),0)=0;
PRAGMA user_version=6;
`

func identifier() string {
	var buf [12]byte
	_, _ = rand.Read(buf[:])
	return hex.EncodeToString(buf[:])
}

func secret() string {
	var buf [32]byte
	_, _ = rand.Read(buf[:])
	return base64.RawURLEncoding.EncodeToString(buf[:])
}

func hashSecret(value string) []byte {
	sum := sha256.Sum256([]byte(value))
	return sum[:]
}

func changed(result sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err == nil && n == 0 {
		return errMissing
	}
	return err
}

func (s *store) prune(ctx context.Context, now time.Time) error {
	if _, err := s.db.ExecContext(ctx, "DELETE FROM admin_sessions WHERE expires_ms<=?", now.UnixMilli()); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, "DELETE FROM samples WHERE at_ms < ?", now.AddDate(0, 0, -s.metricDays).UnixMilli()); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, "DELETE FROM probes WHERE at_ms < ?", now.AddDate(0, 0, -s.probeDays).UnixMilli()); err != nil {
		return err
	}
	return s.pruneTraffic(ctx, now)
}
