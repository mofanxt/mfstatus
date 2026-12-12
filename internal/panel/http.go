package panel

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

//go:embed web
var web embed.FS

type Options struct {
	CountryFile, TrustedProxies string
	AgentDir                    string
	Database                    string
	Password                    string
	Zone                        *time.Location
	MetricDays                  int
	ProbeDays                   int
	AllowInsecureCookie         bool
	Demo                        bool
}

type Server struct {
	countries *countryDB
	agentDir  string
	store     *store
	handler   http.Handler
	password  []byte
	secure    bool

	mu       sync.Mutex
	attempts map[string]loginAttempts
}

type loginAttempts struct {
	count int
	until time.Time
}

const sessionCookie = "mfstatus_session"

func New(options Options) (*Server, error) {
	if len(options.Password) < 12 || len(options.Password) > 256 {
		return nil, errors.New("管理员密码长度须为 12 至 256 字节")
	}
	if options.Zone == nil || options.MetricDays < 1 || options.MetricDays > 365 ||
		options.ProbeDays < 1 || options.ProbeDays > 365 {
		return nil, errors.New("时区或保留天数无效")
	}
	store, err := openStore(options.Database, options.Zone, options.MetricDays, options.ProbeDays)
	if err != nil {
		return nil, err
	}
	if options.Demo {
		if err := store.seedDemo(context.Background(), time.Now()); err != nil {
			store.close()
			return nil, err
		}
	}
	countries, err := openCountries(options.CountryFile, options.TrustedProxies)
	if err != nil {
		store.close()
		return nil, err
	}
	store.countries = countries
	s := &Server{countries: countries,
		agentDir: options.AgentDir, store: store, password: hashSecret(options.Password), secure: !options.AllowInsecureCookie,
		attempts: make(map[string]loginAttempts),
	}
	s.handler = s.routes()
	return s, nil
}

func (s *Server) Close() error {
	if s.countries.db != nil {
		s.countries.db.Close()
	}
	return s.store.close()
}

func (s *Server) Maintenance(ctx context.Context) {
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	for {
		if err := s.store.prune(ctx, time.Now()); err != nil && ctx.Err() == nil {
			log.Printf("清理历史数据失败：%v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
	h.Set("Cache-Control", "no-store")
	if s.secure {
		h.Set("Strict-Transport-Security", "max-age=31536000")
	}
	s.handler.ServeHTTP(w, r)
}

func (s *Server) routes() http.Handler {
	m := http.NewServeMux()
	static, _ := fs.Sub(web, "web")
	m.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) { http.ServeFileFS(w, r, static, "front.html") })
	m.HandleFunc("GET /admin", func(w http.ResponseWriter, r *http.Request) { http.ServeFileFS(w, r, static, "index.html") })
	m.HandleFunc("GET /login", s.loginPage)
	m.HandleFunc("POST /login", s.submitLogin)
	s.frontRoutes(m)
	m.HandleFunc("GET /region", regionPage)
	m.HandleFunc("GET /api/region", s.regionRequest)
	m.HandleFunc("GET /assets/{file}", func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("file")
		switch name {
		case "region.css", "region.js", "app.js", "front.js", "monitor.js", "processes.js", "probe-state.js", "front.css", "login.js", "quality.js", "resource-cards.js", "resource-stats.js", "node-network.js", "theme.js", "land.json", "country.js", "charts.js", "chart-readout.js", "forms.js", "traffic.js", "style.css", "favicon.png":
			http.ServeFileFS(w, r, static, name)
		default:
			http.NotFound(w, r)
		}
	})
	m.HandleFunc("GET /assets/flags/{flag}", func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("flag")
		if len(name) != 6 || name[2:] != ".svg" || name[0] < 'a' || name[0] > 'z' || name[1] < 'a' || name[1] > 'z' {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=86400")
		http.ServeFileFS(w, r, static, "flags/"+name)
	})
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	m.HandleFunc("GET /api/session", s.session)
	m.HandleFunc("POST /api/session", s.login)
	s.installRoutes(m)
	m.HandleFunc("GET /api/agent/policy", s.agentPolicy)
	m.HandleFunc("POST /api/agent/report", s.agentReport)
	for path, handler := range map[string]http.HandlerFunc{
		"DELETE /api/session":         s.logout,
		"GET /api/overview":           s.overview,
		"GET /api/groups":             s.listGroups,
		"POST /api/groups":            s.saveGroup,
		"PUT /api/groups/{id}":        s.saveGroup,
		"DELETE /api/groups/{id}":     s.removeGroup,
		"GET /api/nodes":              s.listNodes,
		"POST /api/nodes":             s.saveNode,
		"GET /api/nodes/{id}":         s.nodeDetail,
		"PUT /api/nodes/{id}":         s.saveNode,
		"DELETE /api/nodes/{id}":      s.removeNode,
		"PATCH /api/nodes/settings":   s.batchSettings,
		"POST /api/nodes/{id}/token":  s.rotateToken,
		"GET /api/nodes/{id}/history": s.nodeHistory,
		"GET /api/nodes/{id}/traffic": s.nodeTraffic,

		"GET /api/targets":              s.listTargets,
		"POST /api/targets":             s.saveTarget,
		"PUT /api/targets/{id}":         s.saveTarget,
		"DELETE /api/targets/{id}":      s.removeTarget,
		"GET /api/probes/latest":        s.latestProbes,
		"GET /api/targets/{id}/history": s.targetHistory,
	} {
		m.HandleFunc(path, s.admin(handler))
	}
	return m
}

func (s *Server) sameOrigin(r *http.Request) bool {
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	scheme := "https"
	if !s.secure {
		scheme = "http"
	}
	return err == nil && u.Scheme == scheme && strings.EqualFold(u.Host, r.Host) &&
		u.User == nil && u.Path == "" && u.RawQuery == "" && u.Fragment == ""
}

func (s *Server) admin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.loggedIn(r) {
			send(w, nil, errDenied)
			return
		}
		if r.Method != http.MethodGet && !s.sameOrigin(r) {
			send(w, nil, errDisabled)
			return
		}
		next(w, r)
	}
}

func (s *Server) loggedIn(r *http.Request) bool {
	c, err := r.Cookie(sessionCookie)
	if err != nil || len(c.Value) != 43 {
		return false
	}
	return s.sessionValid(r.Context(), c.Value, time.Now())
}

func (s *Server) session(w http.ResponseWriter, r *http.Request) {
	send(w, map[string]bool{"logged_in": s.loggedIn(r)}, nil)
}

func (s *Server) allowLogin(r *http.Request, now time.Time) bool {
	addr, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		addr = r.RemoteAddr
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	expiry := now.Add(5 * time.Minute)
	for key, value := range s.attempts {
		if !value.until.After(now) {
			delete(s.attempts, key)
		}
	}
	item, found := s.attempts[addr]
	if !found {
		if len(s.attempts) >= 512 {
			return false
		}
		item.until = expiry
	}
	if item.count >= 12 {
		return false
	}
	item.count++
	s.attempts[addr] = item
	return true
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		send(w, nil, errDenied)
		return
	}
	var body struct {
		Password string `json:"password"`
		Remember bool   `json:"remember"`
	}
	if !read(w, r, &body, 2048) {
		return
	}
	switch s.startSession(w, r, body.Password, body.Remember) {
	case http.StatusOK:
		send(w, map[string]bool{"logged_in": true}, nil)
	case http.StatusTooManyRequests:
		sendStatus(w, http.StatusTooManyRequests, map[string]string{"error": "登录尝试过多，请稍后再试"})
	case http.StatusUnauthorized:
		send(w, nil, errDenied)
	default:
		sendStatus(w, http.StatusServiceUnavailable, map[string]string{"error": "暂时无法建立登录会话"})
	}
}

// HTML 表单和 JSON 接口共用限速、口令校验及会话签发。
func (s *Server) startSession(w http.ResponseWriter, r *http.Request, password string, remember bool) int {
	now := time.Now()
	if !s.allowLogin(r, now) {
		w.Header().Set("Retry-After", "300")
		return http.StatusTooManyRequests
	}
	if subtle.ConstantTimeCompare(s.password, hashSecret(password)) != 1 {
		return http.StatusUnauthorized
	}
	token := secret()
	ttl := ordinarySessionTTL
	if remember {
		ttl = rememberedSessionTTL
	}
	expiry := now.Add(ttl)
	var previous []byte
	if old, err := r.Cookie(sessionCookie); err == nil && len(old.Value) == 43 {
		previous = s.sessionDigest(old.Value)
	}
	if err := s.issueSession(r.Context(), s.sessionDigest(token), previous, now, expiry); err != nil {
		return http.StatusServiceUnavailable
	}
	if remember {
		s.setCookie(w, token, expiry, int(ttl/time.Second))
	} else {
		s.setCookie(w, token, time.Time{}, 0)
	}
	return http.StatusOK
}

func (s *Server) setCookie(w http.ResponseWriter, value string, expires time.Time, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: value, Path: "/", Expires: expires, MaxAge: maxAge,
		HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteStrictMode})
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	c, err := r.Cookie(sessionCookie)
	if err == nil {
		if _, err = s.store.db.ExecContext(r.Context(), "DELETE FROM admin_sessions WHERE token_hash=?", s.sessionDigest(c.Value)); err != nil {
			sendStatus(w, http.StatusServiceUnavailable, map[string]string{"error": "暂时无法退出登录，请重试"})
			return
		}
	}
	s.setCookie(w, "", time.Unix(1, 0), -1)
	send(w, map[string]bool{"logged_in": false}, nil)
}

func read(w http.ResponseWriter, r *http.Request, target any, limit int64) bool {
	kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if kind != "application/json" {
		sendStatus(w, http.StatusUnsupportedMediaType, map[string]string{"error": "请求须使用 JSON"})
		return false
	}
	body := http.MaxBytesReader(w, r.Body, limit)
	defer body.Close()
	d := json.NewDecoder(body)
	d.DisallowUnknownFields()
	err := d.Decode(target)
	if err == nil {
		if err = d.Decode(new(any)); err == io.EOF {
			return true
		}
	}
	var size *http.MaxBytesError
	if errors.As(err, &size) {
		sendStatus(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "请求体过大"})
		return false
	}
	send(w, nil, invalid("JSON 格式不正确"))
	return false
}

func sendStatus(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func send(w http.ResponseWriter, data any, err error) {
	if err == nil {
		if data == nil {
			data = map[string]bool{"ok": true}
		}
		sendStatus(w, http.StatusOK, data)
		return
	}
	status, message := http.StatusInternalServerError, "服务暂时不可用"
	switch {
	case errors.Is(err, errInvalid):
		status, message = http.StatusBadRequest, err.Error()
	case errors.Is(err, errMissing):
		status, message = http.StatusNotFound, errMissing.Error()
	case errors.Is(err, errConflict):
		status, message = http.StatusConflict, err.Error()
	case errors.Is(err, errDenied):
		status, message = http.StatusUnauthorized, errDenied.Error()
	case errors.Is(err, errDisabled):
		status, message = http.StatusForbidden, "操作不允许"
	default:
		log.Printf("接口执行失败：%v", err)
	}
	sendStatus(w, status, map[string]string{"error": message})
}

func (s *Server) overview(w http.ResponseWriter, r *http.Request) {
	now := time.Now()
	nodes, err := s.store.nodes(r.Context(), "", now)
	if err != nil {
		send(w, nil, err)
		return
	}
	traffic, err := s.store.trafficSummaries(r.Context(), nodes, now)
	if err != nil {
		send(w, nil, err)
		return
	}
	groups, err := s.store.groups(r.Context())
	send(w, map[string]any{"nodes": nodes, "groups": groups, "traffic": traffic, "now_ms": now.UnixMilli(), "timezone": s.store.zone.String(),
		"metric_days": s.store.metricDays, "probe_days": s.store.probeDays}, err)
}

func (s *Server) listGroups(w http.ResponseWriter, r *http.Request) {
	result, err := s.store.groups(r.Context())
	send(w, result, err)
}

func groupID(r *http.Request) (int64, error) {
	raw := r.PathValue("id")
	if raw == "" {
		return 0, nil
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id < 1 {
		return 0, invalid("分组 ID 无效")
	}
	return id, nil
}

func (s *Server) saveGroup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
	}
	if !read(w, r, &body, 4096) {
		return
	}
	id, err := groupID(r)
	if err != nil {
		send(w, nil, err)
		return
	}
	result, err := s.store.saveGroup(r.Context(), id, body.Name)
	send(w, result, err)
}

func (s *Server) removeGroup(w http.ResponseWriter, r *http.Request) {
	id, err := groupID(r)
	if err == nil {
		err = changed(s.store.db.ExecContext(r.Context(), "DELETE FROM node_groups WHERE id=?", id))
	}
	send(w, nil, err)
}

func (s *Server) listNodes(w http.ResponseWriter, r *http.Request) {
	result, err := s.store.nodes(r.Context(), "", time.Now())
	send(w, result, err)
}

func (s *Server) nodeDetail(w http.ResponseWriter, r *http.Request) {
	items, err := s.store.nodes(r.Context(), r.PathValue("id"), time.Now())
	if err != nil {
		send(w, nil, err)
		return
	}
	send(w, items[0], nil)
}

func (s *Server) saveNode(w http.ResponseWriter, r *http.Request) {
	var settings model.NodeSettings
	if read(w, r, &settings, 16<<10) {
		receipt, err := s.store.saveNode(r.Context(), r.PathValue("id"), settings)
		send(w, receipt, err)
	}
}

func (s *Server) removeNode(w http.ResponseWriter, r *http.Request) {
	send(w, nil, changed(s.store.db.ExecContext(r.Context(), "DELETE FROM nodes WHERE id=?", r.PathValue("id"))))
}

func (s *Server) rotateToken(w http.ResponseWriter, r *http.Request) {
	result, err := s.store.rotateToken(r.Context(), r.PathValue("id"))
	send(w, result, err)
}

type settingsUpdate struct {
	Process      *int                         `json:"process_sample_seconds"`
	Aggregations map[string]model.Aggregation `json:"aggregations"`
	CPU          *int                         `json:"cpu_sample_seconds"`
	System       *int                         `json:"system_sample_seconds"`
	Batch        *int                         `json:"task_batch"`
	Concurrency  *int                         `json:"probe_concurrency"`
	IDs          []string                     `json:"ids"`
	Report       *int                         `json:"report_seconds"`
	Poll         *int                         `json:"poll_seconds"`
	CPUMode      *string                      `json:"cpu_mode"`
}

func (s *Server) batchSettings(w http.ResponseWriter, r *http.Request) {
	var form settingsUpdate
	if !read(w, r, &form, 32<<10) {
		return
	}
	affected, err := s.store.updateSettings(r.Context(), form)
	send(w, map[string]int{"updated": affected}, err)
}

func (s *store) updateSettings(ctx context.Context, form settingsUpdate) (int, error) {
	if len(form.IDs) == 0 || len(form.IDs) > 256 || (len(form.Aggregations) == 0 && form.Report == nil && form.Poll == nil && form.CPUMode == nil && form.CPU == nil && form.System == nil && form.Process == nil && form.Batch == nil && form.Concurrency == nil) {
		return 0, invalid("须选择节点并填写至少一项设置")
	}
	if form.CPUMode != nil && *form.CPUMode != model.CPUModePeak && *form.CPUMode != model.CPUModeAverage {
		return 0, invalid("CPU 上报方式无效")
	}
	for _, interval := range []*int{form.Report, form.Poll} {
		if interval != nil && (*interval < 10 || *interval > 3600) {
			return 0, invalid("间隔须在 10 至 3600 秒之间")
		}
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	affected := 0
	seen := make(map[string]bool)
	for _, id := range form.IDs {
		if seen[id] || len(id) != 24 {
			return 0, invalid("节点 ID 无效或重复")
		}
		seen[id] = true
		var before []byte
		err := tx.QueryRowContext(ctx, "SELECT settings FROM nodes WHERE id=?", id).Scan(&before)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, errMissing
		}
		if err != nil {
			return 0, err
		}
		var p model.NodeSettings
		if err = json.Unmarshal(before, &p); err != nil {
			return 0, err
		}
		if err = normalizeNode(&p); err != nil {
			return 0, err
		}
		old, _ := json.Marshal(p)
		for dst, src := range map[*int]*int{&p.ReportSeconds: form.Report, &p.PollSeconds: form.Poll, &p.CPUSampleSeconds: form.CPU, &p.SystemSampleSeconds: form.System, p.ProcessSampleSeconds: form.Process, &p.TaskBatch: form.Batch, &p.ProbeConcurrency: form.Concurrency} {
			if src != nil {
				*dst = *src
			}
		}
		if form.CPUMode != nil {
			if *form.CPUMode != model.CPUModeAverage && *form.CPUMode != model.CPUModePeak {
				return 0, invalid("CPU 上报方式无效")
			}
			p.CPUMode = *form.CPUMode
			if p.Aggregations == nil {
				p.Aggregations = model.DefaultAggregations()
			}
			p.Aggregations["cpu"] = model.Aggregation{Peak: p.CPUMode == model.CPUModePeak, Average: p.CPUMode == model.CPUModeAverage}
		}
		if len(form.Aggregations) > 0 {
			if p.Aggregations == nil {
				p.Aggregations = model.DefaultAggregations()
			}
			for k, v := range form.Aggregations {
				p.Aggregations[k] = v
			}
		}
		if err = normalizeNode(&p); err != nil {
			return 0, err
		}
		after, _ := json.Marshal(p)
		if string(old) == string(after) {
			continue
		}
		if _, err = tx.ExecContext(ctx, "UPDATE nodes SET settings=?,config_version=config_version+1 WHERE id=?", string(after), id); err != nil {
			return 0, err
		}
		affected++
	}
	return affected, tx.Commit()
}

func rangeHours(r *http.Request, days int) (int, error) {
	raw := r.URL.Query().Get("hours")
	if raw == "" {
		return 1, nil
	}
	h, err := strconv.Atoi(raw)
	if err != nil || h < 1 || h > days*24 {
		return 0, invalid("历史范围超出数据保留期")
	}
	return h, nil
}

func (s *Server) nodeHistory(w http.ResponseWriter, r *http.Request) {
	h, err := rangeHours(r, s.store.metricDays)
	if err != nil {
		send(w, nil, err)
		return
	}
	result, err := s.store.history(r.Context(), r.PathValue("id"), h, time.Now())
	send(w, result, err)
}

func (s *Server) listTargets(w http.ResponseWriter, r *http.Request) {
	data, err := s.store.targets(r.Context())
	send(w, data, err)
}

func (s *Server) saveTarget(w http.ResponseWriter, r *http.Request) {
	var source model.Target
	if read(w, r, &source, 32<<10) {
		id, err := s.store.saveTarget(r.Context(), r.PathValue("id"), source)
		send(w, map[string]string{"id": id}, err)
	}
}

func (s *Server) removeTarget(w http.ResponseWriter, r *http.Request) {
	send(w, nil, s.store.deleteTarget(r.Context(), r.PathValue("id")))
}

func (s *Server) latestProbes(w http.ResponseWriter, r *http.Request) {
	data, err := s.store.latestProbes(r.Context())
	send(w, data, err)
}

func (s *Server) targetHistory(w http.ResponseWriter, r *http.Request) {
	h, err := rangeHours(r, s.store.probeDays)
	if err != nil {
		send(w, nil, err)
		return
	}
	node := r.URL.Query().Get("node")
	if len(node) != 24 {
		send(w, nil, invalid("须指定探测来源节点"))
		return
	}
	result, err := s.store.targetHistory(r.Context(), r.PathValue("id"), node, h, time.Now())
	send(w, result, err)
}

func agentIdentity(r *http.Request) (string, string) {
	token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	return r.Header.Get("X-MF-Node"), token
}

func (s *Server) agentPolicy(w http.ResponseWriter, r *http.Request) {
	id, token := agentIdentity(r)
	value, err := s.store.policy(r.Context(), id, token)
	send(w, value, err)
}

func (s *Server) agentReport(w http.ResponseWriter, r *http.Request) {
	id, token := agentIdentity(r)
	if len(id) != 24 || len(token) != 43 {
		send(w, nil, errDenied)
		return
	}
	var body model.Report
	if read(w, r, &body, 2<<20) {
		body.Host.CountrySource = ""
		ip := s.countries.peer(r)
		body.Host.ReportFamily = ""
		if ip.Is4() {
			body.Host.ReportFamily = "IPv4"
		} else if ip.Is6() {
			body.Host.ReportFamily = "IPv6"
		}
		if code := s.countries.lookup(ip); code != "" {
			body.Host.CountryCode = code
			body.Host.CountrySource = "source_ip"
		} else if validCountry(body.Host.CountryCode) {
			body.Host.CountrySource = "agent_trace"
		} else {
			body.Host.CountryCode = ""
		}
		send(w, nil, s.store.report(r.Context(), id, token, body, time.Now()))
	}
}
