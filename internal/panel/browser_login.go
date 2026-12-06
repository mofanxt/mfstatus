package panel

import (
	"html/template"
	"mime"
	"net/http"
	"net/url"
	"strings"
)

var signInTemplate = template.Must(template.ParseFS(web, "web/login.html"))

// 登录可返回本站的前台或后台深链接。其余目的地统一回到首页。
func loginReturn(raw string) string {
	if len(raw) > 1024 || strings.ContainsAny(raw, "\\\r\n\t") {
		return "/"
	}
	u, err := url.Parse(raw)
	if err != nil || u.IsAbs() || u.Host != "" || u.User != nil || u.Opaque != "" || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || (u.Path != "/" && u.Path != "/admin") {
		return "/"
	}
	return (&url.URL{Path: u.Path, Fragment: u.Fragment}).String()
}

func renderLogin(w http.ResponseWriter, status int, next, message string, remember bool) {
	// 原生表单导航需要保留同源 Origin。跨站导航仍然不发送来源。
	w.Header().Set("Referrer-Policy", "same-origin")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_ = signInTemplate.Execute(w, struct {
		Next, Error string
		Remember    bool
	}{next, message, remember})
}

func (s *Server) loginPage(w http.ResponseWriter, r *http.Request) {
	next := loginReturn(r.URL.Query().Get("next"))
	if s.loggedIn(r) {
		http.Redirect(w, r, next, http.StatusSeeOther)
		return
	}
	renderLogin(w, http.StatusOK, next, "", false)
}

func (s *Server) submitLogin(w http.ResponseWriter, r *http.Request) {
	jsonReply := r.Header.Get("Accept") == "application/json"
	remember := false
	fail := func(status int, next, message string) {
		if jsonReply {
			sendStatus(w, status, map[string]string{"error": message})
			return
		}
		renderLogin(w, status, next, message, remember)
	}
	if !s.sameOrigin(r) {
		fail(http.StatusForbidden, "/", "请从本站登录页面提交。")
		return
	}
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mt != "application/x-www-form-urlencoded" {
		fail(http.StatusUnsupportedMediaType, "/", "登录表单格式不正确。")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	if err := r.ParseForm(); err != nil {
		fail(http.StatusBadRequest, "/", "无法读取登录表单。")
		return
	}
	next := loginReturn(r.PostForm.Get("next"))
	remember = r.PostForm.Get("remember") == "1"
	password := r.PostForm.Get("password")
	if r.PostForm.Get("username") != "admin" {
		password = ""
	}
	switch status := s.startSession(w, r, password, remember); status {
	case http.StatusOK:
		if jsonReply {
			sendStatus(w, status, map[string]string{"next": next})
			return
		}
		http.Redirect(w, r, next, http.StatusSeeOther)
	case http.StatusTooManyRequests:
		fail(status, next, "登录尝试过多，请稍后再试。")
	case http.StatusUnauthorized:
		fail(status, next, "账号或密码不正确，请重新输入。")
	default:
		fail(status, next, "暂时无法建立登录会话，请稍后再试。")
	}
}
