package panel

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 最新探测查询必须从分配线路出发按主键查找，不能全表扫描探测记录。
func TestLatestProbesPlan(t *testing.T) {
	s, err := openStore(filepath.Join(t.TempDir(), "plan.sqlite"), time.UTC, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	plan := func(query string) []string {
		rows, err := s.db.Query("EXPLAIN QUERY PLAN " + query)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var steps []string
		for rows.Next() {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				t.Fatal(err)
			}
			steps = append(steps, detail)
		}
		return steps
	}
	scansProbes := func(steps []string) bool {
		for _, step := range steps {
			if strings.HasPrefix(step, "SCAN p ") || step == "SCAN p" || strings.HasPrefix(step, "SCAN b") {
				return true
			}
		}
		return false
	}
	// 旧写法在当前 SQLite 上确实会全表扫描，保证本测试能发现回退。
	old := strings.Replace(latestProbesSQL, "CROSS JOIN probes p", "JOIN probes p", 1)
	if !scansProbes(plan(old)) {
		t.Log("当前 SQLite 已不再为普通 JOIN 选择全表扫描")
	}
	if steps := plan(latestProbesSQL); scansProbes(steps) || steps[0] != "SCAN a" {
		t.Fatalf("最新探测查询计划仍扫描探测表：%q", steps)
	}
}
