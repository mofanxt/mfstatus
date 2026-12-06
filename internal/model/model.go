package model

const (
	DefaultSampleSeconds = 1
	DefaultReportSeconds = 30
	DefaultPollSeconds   = 60
	MaxBatch             = 24
	MaxTargetsPerNode    = 32
	CPUModePeak          = "peak"
	CPUModeAverage       = "average"
)

type Group struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type NodeSettings struct {
	Aggregations        map[string]Aggregation `json:"aggregations,omitempty"`
	LocationIP          string                 `json:"location_ip"`
	Public              bool                   `json:"public"`
	CountryOverride     string                 `json:"country_override"`
	Name                string                 `json:"name"`
	GroupID             *int64                 `json:"group_id"`
	Note                string                 `json:"note"`
	Enabled             bool                   `json:"enabled"`
	ReportSeconds       int                    `json:"report_seconds"`
	PollSeconds         int                    `json:"poll_seconds"`
	Interfaces          []string               `json:"interfaces"`
	CPUMode             string                 `json:"cpu_mode"`
	CPUSampleSeconds    int                    `json:"cpu_sample_seconds"`
	SystemSampleSeconds int                    `json:"system_sample_seconds"`
	TaskBatch           int                    `json:"task_batch"`
	ProbeConcurrency    int                    `json:"probe_concurrency"`
	SortOrder           int                    `json:"sort_order"`
}

type Node struct {
	ID string `json:"id"`
	NodeSettings
	ConfigVersion  int64    `json:"config_version"`
	AppliedVersion int64    `json:"applied_version"`
	LastSeenMS     int64    `json:"last_seen_ms"`
	Online         bool     `json:"online"`
	SampleFresh    bool     `json:"sample_fresh"`
	Latest         *Sample  `json:"latest"`
	Host           HostInfo `json:"host"`
}

type HostInfo struct {
	ReportFamily  string `json:"report_family,omitempty"`
	CountryCode   string `json:"country_code,omitempty"`
	CountrySource string `json:"country_source,omitempty"`
	Hostname      string `json:"hostname"`
	System        string `json:"system"`
	Kernel        string `json:"kernel"`
	Arch          string `json:"arch"`
	Cores         int    `json:"cores"`
	Version       string `json:"version"`
}

type Volume struct {
	Mount     string `json:"mount"`
	Device    string `json:"device"`
	FS        string `json:"fs"`
	Total     int64  `json:"total"`
	Used      int64  `json:"used"`
	Available int64  `json:"available"`
}

type Interface struct {
	Name      string `json:"name"`
	RxCounter int64  `json:"rx_counter"`
	TxCounter int64  `json:"tx_counter"`
	Selected  bool   `json:"selected"`
}

type Sample struct {
	StatsVersion   int                   `json:"stats_version,omitempty"`
	Stats          map[string]WindowStat `json:"stats,omitempty"`
	DiskPercent    *float64              `json:"disk_percent,omitempty"`
	RootPercent    *float64              `json:"root_percent,omitempty"`
	SystemAtMS     int64                 `json:"system_at_ms,omitempty"`
	AtMS           int64                 `json:"at_ms"`
	CPUAvg         *float64              `json:"cpu_avg,omitempty"`
	CPUPeak        *float64              `json:"cpu_peak,omitempty"`
	CPUCoveredMS   int64                 `json:"cpu_covered_ms"`
	Mem            *float64              `json:"mem"`
	Swap           *float64              `json:"swap"`
	MemTotal       *int64                `json:"mem_total"`
	Load1          *float64              `json:"load1"`
	Load5          *float64              `json:"load5"`
	Load15         *float64              `json:"load15"`
	RxBPS          *float64              `json:"rx_bps"`
	TxBPS          *float64              `json:"tx_bps"`
	RxBytes        int64                 `json:"rx_bytes"`
	TxBytes        int64                 `json:"tx_bytes"`
	DiskReadBPS    *float64              `json:"disk_read_bps"`
	DiskWriteBPS   *float64              `json:"disk_write_bps"`
	TCP            *int                  `json:"tcp"`
	TCPEstablished *int                  `json:"tcp_established"`
	TempC          *float64              `json:"temp_c"`
	Uptime         *int64                `json:"uptime"`
	Volumes        []Volume              `json:"volumes,omitempty"`
	Interfaces     []Interface           `json:"interfaces,omitempty"`
}

type Report struct {
	LocationNetwork string   `json:"location_network,omitempty"`
	Host            HostInfo `json:"host"`
	AppliedVersion  int64    `json:"applied_version"`
	Samples         []Sample `json:"samples"`
	Probes          []Probe  `json:"probes"`
}

type Target struct {
	Operator        string   `json:"operator,omitempty"`
	SortOrder       int      `json:"sort_order"`
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	Region          string   `json:"region"`
	Host            string   `json:"host"`
	Port            int      `json:"port"`
	Family          string   `json:"family"`
	Enabled         bool     `json:"enabled"`
	IntervalSeconds int      `json:"interval_seconds"`
	Attempts        int      `json:"attempts"`
	AttemptGapMS    int      `json:"attempt_gap_ms"`
	TimeoutMS       int      `json:"timeout_ms"`
	NodeIDs         []string `json:"node_ids,omitempty"`
	Revision        int64    `json:"revision"`
}

type Probe struct {
	TargetID string   `json:"target_id"`
	NodeID   string   `json:"node_id,omitempty"`
	Revision int64    `json:"revision"`
	AtMS     int64    `json:"at_ms"`
	Sent     int      `json:"sent"`
	OK       int      `json:"ok"`
	MeanMS   *float64 `json:"mean_ms"`
	MinMS    *float64 `json:"min_ms"`
	MaxMS    *float64 `json:"max_ms"`
	JitterMS *float64 `json:"jitter_ms"`
}

type Policy struct {
	Aggregations        map[string]Aggregation `json:"aggregations,omitempty"`
	CPUSampleSeconds    int                    `json:"cpu_sample_seconds"`
	SystemSampleSeconds int                    `json:"system_sample_seconds"`
	TaskBatch           int                    `json:"task_batch"`
	ProbeConcurrency    int                    `json:"probe_concurrency"`

	Version       int64    `json:"version"`
	ReportSeconds int      `json:"report_seconds"`
	PollSeconds   int      `json:"poll_seconds"`
	Interfaces    []string `json:"interfaces"`
	CPUMode       string   `json:"cpu_mode"`
	Targets       []Target `json:"targets"`
}
