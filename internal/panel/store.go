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
	db         *sql.DB
	zone       *time.Location
	metricDays int
	probeDays  int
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
	switch version {
	case 0:
		tx, err := db.Begin()
		if err == nil {
			defer tx.Rollback()
			if _, err = tx.Exec(schema); err == nil {
				err = tx.Commit()
			}
		}
		if err != nil {
			db.Close()
			return nil, err
		}
	case 1:
	default:
		db.Close()
		return nil, fmt.Errorf("不能读取数据库版本 %d", version)
	}
	return &store{db: db, zone: zone, metricDays: metricDays, probeDays: probeDays}, nil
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
  tcp INTEGER, tcp_established INTEGER, temp_c REAL,
  PRIMARY KEY (node_id, at_ms)
);
CREATE INDEX samples_time ON samples(at_ms);
CREATE TABLE daily_traffic (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  rx_bytes INTEGER NOT NULL,
  tx_bytes INTEGER NOT NULL,
  PRIMARY KEY (node_id, day)
);
CREATE TABLE traffic_offsets (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  period_start TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (node_id, period_start)
);
CREATE TABLE payments (
  id INTEGER PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  paid_date TEXT NOT NULL, due_date TEXT NOT NULL,
  amount INTEGER NOT NULL, currency TEXT NOT NULL, note TEXT NOT NULL
);
CREATE INDEX payments_node_date ON payments(node_id, paid_date DESC, id DESC);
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
PRAGMA user_version=1;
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
	if _, err := s.db.ExecContext(ctx, "DELETE FROM samples WHERE at_ms < ?", now.AddDate(0, 0, -s.metricDays).UnixMilli()); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, "DELETE FROM probes WHERE at_ms < ?", now.AddDate(0, 0, -s.probeDays).UnixMilli())
	return err
}
