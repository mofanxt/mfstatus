package panel

import (
	"context"
	"encoding/json"
	"math"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

func (s *store) seedDemo(ctx context.Context, now time.Time) error {
	var existing int
	if err := s.db.QueryRowContext(ctx, "SELECT count(*) FROM nodes").Scan(&existing); err != nil || existing != 0 {
		return err
	}
	type example struct {
		name  string
		group int
		stale bool
	}
	examples := []example{{"东京 · 核心节点", 0, false}, {"香港 · 边缘节点", 1, false}, {"新加坡 · 中继", 1, false}, {"台北 · 出口", 1, false}, {"上海 · 入口", 0, false}, {"广州 · 入口", 0, false}, {"家庭 · 主路由", 2, false}, {"家庭 · 分支路由", 2, true}}
	var groups []int64
	for _, name := range []string{"云服务器", "海外中继", "家庭节点"} {
		group, err := s.saveGroup(ctx, 0, name)
		if err != nil {
			return err
		}
		groups = append(groups, group.ID)
	}
	ids := make([]string, 0, len(examples))
	for _, item := range examples {
		node := model.NodeSettings{Name: item.name, GroupID: &groups[item.group], Enabled: true, CountryOverride: []string{"JP", "HK", "SG", "TW", "CN", "CN", "TW", "TW"}[len(ids)]}
		if len(ids)%4 == 1 {
			node.Aggregations = map[string]model.Aggregation{"cpu": {Average: true}}
		}
		created, err := s.saveNode(ctx, "", node)
		if err != nil {
			return err
		}
		ids = append(ids, created.ID)
	}
	var targets []string
	for i, name := range []string{"东京 HTTPS", "香港 HTTPS", "新加坡 HTTPS", "台北 HTTPS"} {
		target, err := s.saveTarget(ctx, "", model.Target{Name: name, Region: []string{"东北亚", "东亚", "东南亚", "东亚"}[i],
			Host: "example.net", Port: 443, Enabled: true, Attempts: 3, Operator: []string{"电信", "联通", "移动", "其他"}[i], NodeIDs: ids[:6]})
		if err != nil {
			return err
		}
		targets = append(targets, target)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for j, node := range ids {
		last := now.Add(-time.Duration(8+j*2) * time.Second)
		if examples[j].stale {
			last = last.Add(-13 * time.Minute)
		}
		var latest model.Sample
		for i := 840; i >= 0; i-- {
			at := last.Add(-time.Duration(i) * 30 * time.Second)
			u := float64(i)
			cpu := 10 + float64(j)*2.2 + 5*math.Sin(u*0.21) + 2*math.Cos(u*0.65)
			wave := math.Exp(-math.Pow((u-64)/10, 2))*18 + math.Exp(-math.Pow((u-16)/4, 2))*14
			cpu += wave
			peak := min(100, cpu+5+1.3*math.Abs(math.Sin(u))+math.Exp(-math.Pow((u-63)/4, 2))*26)
			mem := 27 + float64(j)*4 + math.Sin(u*0.07)*3
			rx := 520000 + 420000*math.Pow(math.Sin(u*0.31), 4) + wave*75000 + float64(j)*90000
			txRate := rx * (0.22 + 0.09*math.Cos(u*0.4))
			load, temp := cpu/23, 38+float64(j)*1.5+cpu/15
			readRate, writeRate := rx*0.48, rx*0.25
			connected := 49 + int(cpu)*3 + j*9
			est := connected / 3
			latest = model.Sample{AtMS: at.UnixMilli(), CPUAvg: &cpu, CPUPeak: &peak, CPUCoveredMS: 30000,
				Mem: &mem, RxBPS: &rx, TxBPS: &txRate, RxBytes: int64(30 * rx), TxBytes: int64(30 * txRate),
				Load1: &load, TCP: &connected, TCPEstablished: &est, DiskReadBPS: &readRate, DiskWriteBPS: &writeRate, TempC: &temp}
			latest.Volumes = []model.Volume{{Mount: "/", Device: "/dev/vda1", FS: "ext4", Total: 64 << 30, Used: int64(17+j*2) << 30, Available: int64(43-j*2) << 30}}
			if j == 0 {
				latest.TempC = nil
			}
			if j%4 == 1 {
				latest.CPUPeak = nil
			} else if i > 40 {
				latest.CPUAvg = nil
			}
			// 演示数据保留新旧两种格式，便于在相同时间范围内验收图例和缺测。
			if i <= 40 {
				latest.StatsVersion = 1
				latest.Stats = map[string]model.WindowStat{}
				disk := summarizeVolumes(latest.Volumes)
				zero, allTCP, estTCP := 0., float64(connected), float64(est)
				for key, mean := range map[string]*float64{"mem": &mem, "swap": &zero, "rx_bps": &rx, "tx_bps": &txRate, "disk_read_bps": &readRate, "disk_write_bps": &writeRate, "disk_percent": disk.Percent, "root_percent": disk.RootPercent, "load1": &load, "tcp": &allTCP, "tcp_established": &estTCP, "temp_c": latest.TempC} {
					if mean != nil {
						high := *mean * 1.05
						latest.Stats[key] = model.WindowStat{Peak: &high, Average: mean, CoveredMS: 30000}
					}
				}
			}
			if _, err := saveSample(ctx, tx, node, latest); err != nil {
				return err
			}
		}
		memTotal, uptime := int64(4<<30), int64(9*86400+j*5139)
		latest.MemTotal, latest.Uptime = &memTotal, &uptime
		latest.Volumes = []model.Volume{{Mount: "/", Device: "/dev/vda1", FS: "ext4",
			Total: 64 << 30, Used: int64(17+j*2) << 30, Available: int64(43-j*2) << 30}}
		latest.Interfaces = []model.Interface{{Name: "eth0", RxCounter: 13 << 30, TxCounter: 5 << 30, Selected: true}}
		host := model.HostInfo{Hostname: "demo-linux", System: "Linux", Kernel: "6.12", Arch: "amd64", Cores: 4, Version: "demo", ReportFamily: "IPv4"}
		hostJSON, err := json.Marshal(host)
		if err != nil {
			return err
		}
		sampleJSON, err := json.Marshal(latest)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE nodes SET last_seen_ms=?,newest_ms=?,host=?,latest=?,applied_version=config_version WHERE id=?`,
			last.UnixMilli(), last.UnixMilli(), string(hostJSON), string(sampleJSON), node); err != nil {
			return err
		}

	}
	// 演示最近 400 天的每日流量，周末偏高并带一次突发。
	today := now.In(s.zone)
	for j, node := range ids {
		for d := 0; d < 400; d++ {
			day := time.Date(today.Year(), today.Month(), today.Day()-d, 0, 0, 0, 0, s.zone)
			scale := 1.0
			if d == 0 {
				scale = float64(today.Hour()*60+today.Minute()+1) / 1440
			}
			if wd := day.Weekday(); wd == time.Saturday || wd == time.Sunday {
				scale *= 1.45
			}
			burst := 1 + 2.5*math.Exp(-math.Pow(float64(d-9-j)/1.6, 2))
			gib := (3.2 + float64(j)*1.7 + 1.4*math.Sin(float64(d)*0.37+float64(j))) * scale * burst
			if examples[j].stale && d == 0 {
				continue
			}
			rx := int64(gib * float64(1<<30))
			up := int64(float64(rx) * (0.18 + 0.05*float64(j%3)))
			if _, err := tx.ExecContext(ctx, "INSERT INTO traffic_daily(node_id,day,rx,tx) VALUES(?,?,?,?)", node, day.Format(dayLayout), rx, up); err != nil {
				return err
			}
		}
	}
	for i, target := range targets {
		for j, node := range ids[:6] {
			for step := 105; step >= 0; step-- {
				at := now.Add(-time.Duration(step+1) * time.Minute)
				rtt := 12 + float64(i*8+j*6) + 4*math.Sin(float64(step)/3) + 15*math.Exp(-math.Pow((float64(step)-40)/8, 2))
				ok := 3
				if (step+i*9+j)%53 == 1 {
					ok = 2
				}
				if _, err := tx.ExecContext(ctx, `INSERT INTO probes(target_id,node_id,revision,at_ms,sent,ok,mean_ms,min_ms,max_ms,jitter_ms)
				  VALUES(?,?,1,?,3,?,?,?,?,?)`, target, node, at.UnixMilli(), ok, rtt, rtt-2.1, rtt+2.4, 2.2); err != nil {
					return err
				}
			}
		}
	}
	return tx.Commit()
}
