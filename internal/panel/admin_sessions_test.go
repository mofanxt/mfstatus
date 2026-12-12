package panel

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 从上一版真实结构迁移，再验证浏览器和管控重启时各自的会话语义。
func TestRememberedAdminSession(t *testing.T) {
	opts := Options{Database: filepath.Join(t.TempDir(), "panel.sqlite"), Password: "synthetic login fixture", Zone: time.UTC, MetricDays: 31, ProbeDays: 14}
	before, err := openStore(opts.Database, time.UTC, 31, 14)
	if err != nil {
		t.Fatal(err)
	}
	dropWindowColumnsForTest(t, before)
	if _, err = before.db.Exec("DROP TABLE admin_sessions; INSERT INTO node_groups(id,name) VALUES(85,'旧分组'); PRAGMA user_version=3;"); err != nil {
		t.Fatal(err)
	}
	if err = before.close(); err != nil {
		t.Fatal(err)
	}
	app, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { app.Close() }()
	var version, id int
	if err = app.store.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 7 {
		t.Fatal("会话迁移失败", err)
	}
	if err = app.store.db.QueryRow("SELECT id FROM node_groups WHERE name='旧分组'").Scan(&id); err != nil || id != 85 {
		t.Fatal("迁移时原有分组丢失")
	}
	submit := func(v url.Values, old *http.Cookie) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "https://monitor.example/login", strings.NewReader(v.Encode()))
		req.Header.Set("Origin", "https://monitor.example")
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if old != nil {
			req.AddCookie(old)
		}
		w := httptest.NewRecorder()
		app.ServeHTTP(w, req)
		return w
	}
	v := url.Values{"username": {"admin"}, "password": {opts.Password}, "next": {"/#network"}}
	normal := submit(v, nil)
	if normal.Code != 303 || len(normal.Result().Cookies()) != 1 {
		t.Fatal("普通登录失败")
	}
	c1 := normal.Result().Cookies()[0]
	if c1.MaxAge != 0 || !c1.Expires.IsZero() || !app.sessionValid(t.Context(), c1.Value, time.Now()) || app.sessionValid(t.Context(), c1.Value, time.Now().Add(25*time.Hour)) {
		t.Fatal("普通会话的期限或 Cookie 类型错误")
	}
	v.Set("remember", "1")
	v.Set("password", "wrong fixture password")
	failed := submit(v, nil)
	if failed.Code != 401 || len(failed.Result().Cookies()) != 0 || !strings.Contains(failed.Body.String(), `value="1" checked`) {
		t.Fatal("登录失败不应签发会话，须保留勾选状态")
	}
	v.Set("password", opts.Password)
	res := submit(v, c1)
	if res.Code != 303 || res.Header().Get("Location") != "/#network" {
		t.Fatal("保持登录时跳转有误")
	}
	c := res.Result().Cookies()[0]
	if c.Value == c1.Value || app.sessionValid(t.Context(), c1.Value, time.Now()) || c.MaxAge != 2592000 || time.Until(c.Expires) < rememberedSessionTTL-time.Minute || time.Until(c.Expires) > rememberedSessionTTL || !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Domain != "" {
		t.Fatal("长期 Cookie 的签发、期限或属性错误")
	}
	var stored []byte
	var end int64
	if err = app.store.db.QueryRow("SELECT token_hash,expires_ms FROM admin_sessions").Scan(&stored, &end); err != nil || len(stored) != 32 || bytes.Equal(stored, []byte(c.Value)) || bytes.Equal(stored, hashSecret(opts.Password)) {
		t.Fatal("会话记录错误")
	}
	expiry := time.UnixMilli(end)
	if !app.sessionValid(t.Context(), c.Value, expiry.Add(-time.Millisecond)) || app.sessionValid(t.Context(), c.Value, expiry) {
		t.Fatal("30 天的服务端到期边界错误")
	}
	if err = app.Close(); err != nil {
		t.Fatal(err)
	}
	app, err = New(opts)
	if err != nil {
		t.Fatal(err)
	}
	if !app.sessionValid(t.Context(), c.Value, time.Now().Add(29*24*time.Hour)) {
		t.Fatal("已记住的会话须跨管控重启")
	}
	logout := httptest.NewRequest(http.MethodDelete, "https://monitor.example/api/session", nil)
	logout.AddCookie(c)
	logout.Header.Set("Origin", "https://monitor.example")
	w := httptest.NewRecorder()
	app.ServeHTTP(w, logout)
	if w.Code != 200 || len(w.Result().Cookies()) != 1 || w.Result().Cookies()[0].MaxAge >= 0 || app.sessionValid(t.Context(), c.Value, time.Now()) {
		t.Fatal("退出后仍接受旧会话")
	}
	other := submit(v, nil).Result().Cookies()[0]
	if err = app.Close(); err != nil {
		t.Fatal(err)
	}
	opts.Password += " changed"
	app, err = New(opts)
	if err != nil {
		t.Fatal(err)
	}
	if app.sessionValid(t.Context(), other.Value, time.Now()) {
		t.Fatal("更换管理员密码后仍接受旧会话")
	}
}

func TestAdminSessionCapacityAndPrune(t *testing.T) {
	app, err := New(Options{Database: ":memory:", Password: "synthetic test password", Zone: time.UTC, MetricDays: 31, ProbeDays: 14})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	ctx, now := t.Context(), time.Now()
	first, last := "", ""
	for i := 0; i <= maxAdminSessions; i++ {
		last = secret()
		if i == 0 {
			first = last
		}
		if err = app.issueSession(ctx, app.sessionDigest(last), nil, now, now.Add(time.Duration(i+1)*time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	var n int
	if err = app.store.db.QueryRow("SELECT count(*) FROM admin_sessions").Scan(&n); err != nil || n != maxAdminSessions || app.sessionValid(ctx, first, now) || !app.sessionValid(ctx, last, now) {
		t.Fatal("会话数量上限错误", err)
	}
	if err = app.store.prune(ctx, now.Add(66*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err = app.store.db.QueryRow("SELECT count(*) FROM admin_sessions").Scan(&n); err != nil || n != 0 {
		t.Fatal("过期记录未清理", err)
	}
}
