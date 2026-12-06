package panel

import (
	"github.com/mofanxt/mfstatus/internal/model"
	"strings"
	"unicode"
	"unicode/utf8"
)

// 四种排行各五条，经 (PID, 启动时刻) 去重后最多二十条。
func validProcesses(s *model.Processes) bool {
	if s == nil {
		return true
	}
	if s.Visible < 0 || s.Visible > 1<<23 || len(s.Rows) > 20 {
		return false
	}
	ids := map[[2]int64]bool{}
	for _, p := range s.Rows {
		id := [2]int64{p.PID, p.StartTicks}
		if ids[id] || p.PID <= 0 || p.PID > 1<<31-1 || p.StartTicks < 0 || p.StartTicks > 1<<53-1 ||
			strings.TrimSpace(p.Name) == "" || !utf8.ValidString(p.Name) || utf8.RuneCountInString(p.Name) > 64 ||
			strings.IndexFunc(p.Name, unicode.IsControl) >= 0 || len(p.State) != 1 || p.State[0] < 33 || p.State[0] > 126 ||
			p.Threads < 0 || p.Threads > 1<<23 || !between(p.CPUAvg, 0, 6553600) || !between(p.CPUPeak, 0, 6553600) ||
			(p.CPUAvg == nil) != (p.CPUPeak == nil) || (p.CPUAvg != nil && *p.CPUAvg > *p.CPUPeak+1e-7) ||
			p.RSSPeak < 0 || p.RSSPeak > 1<<53-1 || (p.RSSAvg != nil && (*p.RSSAvg < 0 || *p.RSSAvg > p.RSSPeak)) {
			return false
		}
		ids[id] = true
	}
	return true
}
