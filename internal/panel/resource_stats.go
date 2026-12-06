package panel

import (
	"strings"

	"github.com/mofanxt/mfstatus/internal/model"
)

// 固定数值列便于 SQLite 聚合较长时间范围，所有列名来自内置字段表。
var migrationV5 = func() string {
	var b strings.Builder
	b.WriteString("ALTER TABLE samples ADD COLUMN stats_version INTEGER NOT NULL DEFAULT 0;\n")
	for _, f := range model.ResourceFields {
		for _, col := range []string{"_win_peak REAL", "_win_avg REAL", "_win_ms INTEGER"} {
			b.WriteString("ALTER TABLE samples ADD COLUMN " + f.Name + col + ";\n")
		}
	}
	b.WriteString("UPDATE nodes SET config_version=config_version+1; PRAGMA user_version=5;")
	return b.String()
}()

var sampleStatsColumns, sampleStatsSelect = func() (string, string) {
	names := []string{"stats_version"}
	selects := []string{"max(stats_version)"}
	for _, f := range model.ResourceFields {
		peak, avg, ms := f.Name+"_win_peak", f.Name+"_win_avg", f.Name+"_win_ms"
		names = append(names, peak, avg, ms)
		selects = append(selects, "max("+peak+")", "sum("+avg+"*"+ms+")/nullif(sum(CASE WHEN "+avg+" IS NOT NULL THEN "+ms+" END),0)", "coalesce(sum("+ms+"),0)")
	}
	return strings.Join(names, ","), strings.Join(selects, ",")
}()

func validWindowStats(s model.Sample) bool {
	if s.StatsVersion < 0 || s.StatsVersion > 1 || s.StatsVersion == 0 && len(s.Stats) > 0 || len(s.Stats) > len(model.ResourceFields) {
		return false
	}
	count := 0
	for _, f := range model.ResourceFields {
		v, ok := s.Stats[f.Name]
		if !ok {
			continue
		}
		count++
		if v.CoveredMS <= 0 || v.CoveredMS > 3700000 || v.Peak == nil && v.Average == nil || !between(v.Peak, f.Min, f.Max) || !between(v.Average, f.Min, f.Max) {
			return false
		}
		if v.Peak != nil && v.Average != nil && *v.Average > *v.Peak+1e-8*max(1, *v.Peak) {
			return false
		}
	}
	return count == len(s.Stats)
}
