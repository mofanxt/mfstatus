package panel

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mofanxt/mfstatus/internal/model"
)

func TestNativeLoginAndReturn(t *testing.T) {
	const password = "synthetic browser fixture"
	app, err := New(Options{Database: ":memory:", Password: password, Zone: time.UTC, MetricDays: 31, ProbeDays: 14})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	for _, path := range []string{"/", "/#network", "/admin#nodes", "/#node/example/network"} {
		if loginReturn(path) != path {
			t.Fatalf("未保留本站返回路径 %s", path)
		}
	}
	for _, path := range []string{"https://external.example", "//external.example", "/another", "/admin?outside=1", "/\\external.example"} {
		if loginReturn(path) != "/" {
			t.Fatal("未知返回位置应回到前台首页")
		}
	}
	dest := "/admin#groups"
	w := httptest.NewRecorder()
	app.ServeHTTP(w, httptest.NewRequest("GET", "https://monitor.example/login?next="+url.QueryEscape(dest), nil))
	if w.Code != 200 || w.Header().Get("Referrer-Policy") != "same-origin" {
		t.Fatal("原生导航必须保留同源来源")
	}
	for _, s := range []string{`action="/login" method="post"`, `autocomplete="username"`, `autocomplete="current-password"`, `value="/admin#groups"`} {
		if !strings.Contains(w.Body.String(), s) {
			t.Fatalf("缺少登录字段 %s", s)
		}
	}
	submit := func(user, pw, origin string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "https://monitor.example/login", strings.NewReader(url.Values{"username": {user}, "password": {pw}, "next": {dest}}.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Origin", origin)
		resp := httptest.NewRecorder()
		app.ServeHTTP(resp, req)
		return resp
	}
	if w = submit("admin", password, "https://unrelated.example"); w.Code != 403 || len(w.Result().Cookies()) != 0 {
		t.Fatal("非同源提交应被拒绝")
	}
	if w = submit("admin", "invalid test password", "https://monitor.example"); w.Code != 401 || !strings.Contains(w.Body.String(), `role="alert"`) || strings.Contains(w.Body.String(), "invalid test password") {
		t.Fatal("登录失败应保留可重试表单且不回显密码")
	}
	if w = submit("unknown", password, "https://monitor.example"); w.Code != 401 {
		t.Fatal("未知管理员账号不可登录")
	}
	w = submit("admin", password, "https://monitor.example")
	if w.Code != 303 || w.Header().Get("Location") != dest {
		t.Fatal("登录成功应导航回原来的页面")
	}
	cs := w.Result().Cookies()
	if len(cs) != 1 || !cs[0].Secure || !cs[0].HttpOnly || cs[0].SameSite != http.SameSiteStrictMode {
		t.Fatal("会话 Cookie 属性不正确")
	}
	req := httptest.NewRequest("GET", "https://monitor.example/login?next="+url.QueryEscape("/#network"), nil)
	req.AddCookie(cs[0])
	w = httptest.NewRecorder()
	app.ServeHTTP(w, req)
	if w.Code != 303 || w.Header().Get("Location") != "/#network" {
		t.Fatal("已有会话重新访问登录入口应直接返回")
	}
}

func TestExplicitBrowserPasswordSave(t *testing.T) {
	const password = "synthetic save fixture"
	app, err := New(Options{Database: ":memory:", Password: password, Zone: time.UTC, MetricDays: 31, ProbeDays: 14})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	for _, c := range []struct {
		user, password, next string
		status               int
		want                 string
	}{
		{"unknown", password, "/", 401, "error"}, {"admin", "wrong password", "/", 401, "error"},
		{"admin", password, "https://wrong.example", 200, `"next":"/"`},
		{"admin", password, "/#network", 200, `"next":"/#network"`},
	} {
		req := httptest.NewRequest("POST", "https://monitor.example/login", strings.NewReader(url.Values{"username": {c.user}, "password": {c.password}, "next": {c.next}}.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Origin", "https://monitor.example")
		req.Header.Set("Accept", "application/json")
		w := httptest.NewRecorder()
		app.ServeHTTP(w, req)
		if w.Code != c.status || !strings.Contains(w.Body.String(), c.want) || strings.Contains(w.Body.String(), password) || (c.status == 200) != (len(w.Result().Cookies()) == 1) {
			t.Fatal("浏览器保存请求的认证、返回地址或会话错误")
		}
	}
}

func TestQualitySummaryWindowsAndVisibility(t *testing.T) {
	app, err := New(Options{Database: filepath.Join(t.TempDir(), "quality.sqlite"), Password: "synthetic monitor password", Zone: time.UTC, MetricDays: 31, ProbeDays: 14})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	ctx, s := t.Context(), app.store
	node := model.NodeSettings{Name: "公开节点", Enabled: true, Public: true}
	pub, err := s.saveNode(ctx, "", node)
	if err != nil {
		t.Fatal(err)
	}
	priv, err := s.saveNode(ctx, "", model.NodeSettings{Name: "私有节点", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	cfg := model.Target{Name: "测试线路", Host: "127.0.0.1", Port: 443, IntervalSeconds: 60, Attempts: 3, Enabled: true, NodeIDs: []string{pub.ID, priv.ID}}
	tid, err := s.saveTarget(ctx, "", cfg)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Truncate(time.Minute)
	base := now.Add(-7 * time.Minute)
	for i, v := range []struct {
		id       string
		sent, ok int
		mean     *float64
	}{{pub.ID, 3, 2, ptr(10.)}, {pub.ID, 3, 1, ptr(40.)}, {pub.ID, 3, 0, nil}, {pub.ID, 3, 3, ptr(70.)}, {priv.ID, 3, 3, ptr(999.)}} {
		if _, err = s.db.Exec("INSERT INTO probes(target_id,node_id,revision,at_ms,sent,ok,mean_ms) VALUES(?,?,1,?,?,?,?)", tid, v.id, base.Add(time.Duration(i)*time.Minute).UnixMilli(), v.sent, v.ok, v.mean); err != nil {
			t.Fatal(err)
		}
	}
	query := func(hours string) ([]publicQualityLine, int64) {
		t.Helper()
		w := httptest.NewRecorder()
		app.ServeHTTP(w, httptest.NewRequest("GET", "/api/status/network/summary?hours="+hours, nil))
		if w.Code != 200 {
			t.Fatalf("质量接口状态 %d", w.Code)
		}
		var res struct {
			Lines []publicQualityLine
			Step  int64 `json:"step_ms"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
			t.Fatal(err)
		}
		return res.Lines, res.Step
	}
	a, step := query("1")
	if len(a) != 1 || step != 150000 || a[0].Node != pub.ID || a[0].Target != tid {
		t.Fatal("公开范围或分桶大小错误")
	}
	var totals qualityBin
	for _, b := range a[0].Bins {
		if b[0] < 0 || b[0] > 23 {
			t.Fatal("桶号越界")
		}
		for i := 1; i < 7; i++ {
			totals[i] += b[i]
		}
	}
	if totals != (qualityBin{0, 12, 6, 270, 6, 30, 1}) {
		t.Fatalf("成功次数加权、失败轮次或断档抖动错误: %v", totals)
	}
	long, step := query("720")
	if len(long) != 1 || step != 108000000 {
		t.Fatal("30 天范围应显示真实保留时段")
	}
	node.Public = false
	if _, err = s.saveNode(ctx, pub.ID, node); err != nil {
		t.Fatal(err)
	}
	a, _ = query("1")
	if len(a) != 0 {
		t.Fatal("缓存泄露已隐藏的来源")
	}
	node.Public = true
	if _, err = s.saveNode(ctx, pub.ID, node); err != nil {
		t.Fatal(err)
	}
	cfg.NodeIDs = []string{priv.ID}
	if _, err = s.saveTarget(ctx, tid, cfg); err != nil {
		t.Fatal(err)
	}
	a, _ = query("1")
	if len(a) != 0 {
		t.Fatal("缓存泄露已取消的分配")
	}
}

func TestEveningSummaryUsesPanelTime(t *testing.T) {
	z, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	s, err := openStore(":memory:", z, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	ctx := t.Context()
	n, err := s.saveNode(ctx, "", model.NodeSettings{Name: "测试节点", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	tID, err := s.saveTarget(ctx, "", model.Target{Name: "测试线路", Host: "127.0.0.1", Port: 443, Enabled: true, NodeIDs: []string{n.ID}})
	if err != nil {
		t.Fatal(err)
	}
	// 横跨夏令时结束的日期，19:59、午夜及白天均不能计入当日晚高峰。
	for _, v := range []struct{ day, hour, minute int }{{31, 19, 59}, {31, 20, 0}, {31, 23, 59}, {32, 0, 0}, {32, 19, 59}, {32, 20, 0}, {32, 23, 59}, {33, 0, 0}} {
		at := time.Date(2026, 10, v.day, v.hour, v.minute, 0, 0, z).UnixMilli()
		if _, err := s.db.Exec("INSERT INTO probes(target_id,node_id,revision,at_ms,sent,ok,mean_ms) VALUES(?,?,1,?,3,3,40)", tID, n.ID, at); err != nil {
			t.Fatal(err)
		}
	}
	q, err := s.qualityWindow(ctx, 168, time.Date(2026, 11, 2, 10, 0, 0, 0, z))
	if err != nil {
		t.Fatal(err)
	}
	total := func(m map[trendKey][]qualityBin) float64 {
		var sum float64
		for _, bins := range m {
			for _, b := range bins {
				sum += b[1]
			}
		}
		return sum
	}
	if total(q.Lines) != 24 || total(q.Evening) != 12 {
		t.Fatalf("全部尝试 %.0f，晚高峰尝试 %.0f", total(q.Lines), total(q.Evening))
	}
}
