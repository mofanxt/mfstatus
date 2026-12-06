package model

// 每个指标组可独立选择上报口径。组名用于策略，字段名对应原始资源读数。
type Aggregation struct {
	Peak    bool `json:"peak"`
	Average bool `json:"average"`
}
type WindowStat struct {
	Peak      *float64 `json:"peak,omitempty"`
	Average   *float64 `json:"average,omitempty"`
	CoveredMS int64    `json:"covered_ms"`
}
type ResourceField struct {
	Name, Group string
	Min, Max    float64
}

var ResourceFields = []ResourceField{
	{"mem", "memory", 0, 100}, {"swap", "swap", 0, 100},
	{"rx_bps", "bandwidth", 0, 1 << 45}, {"tx_bps", "bandwidth", 0, 1 << 45},
	{"disk_read_bps", "disk_io", 0, 1 << 45}, {"disk_write_bps", "disk_io", 0, 1 << 45},
	{"disk_percent", "storage", 0, 100}, {"root_percent", "storage", 0, 100},
	{"load1", "load", 0, 1 << 32}, {"load5", "load", 0, 1 << 32}, {"load15", "load", 0, 1 << 32},
	{"tcp", "tcp", 0, 1 << 32}, {"tcp_established", "tcp", 0, 1 << 32}, {"temp_c", "temperature", -40, 150},
}

func DefaultAggregations() map[string]Aggregation {
	both := Aggregation{true, true}
	m := map[string]Aggregation{"cpu": both}
	for _, f := range ResourceFields {
		m[f.Group] = both
	}
	return m
}
