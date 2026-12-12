package panel

import (
	"html/template"
	"net/http"
)

var regionTemplate = template.Must(template.ParseFS(web, "web/region.html"))

func regionPage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Accept-CH", "Sec-CH-UA-Model, Sec-CH-UA-Platform-Version")
	_ = regionTemplate.Execute(w, r.Header.Get("Accept-Language"))
}

// 只回显本次请求的语言和平台提示。复用可信代理及本地地区库，不接受指定 IP。
func (s *Server) regionRequest(w http.ResponseWriter, r *http.Request) {
	send(w, map[string]string{
		"country":          s.countries.lookup(s.countries.peer(r)),
		"language":         r.Header.Get("Accept-Language"),
		"platform":         r.Header.Get("Sec-CH-UA-Platform"),
		"platform_version": r.Header.Get("Sec-CH-UA-Platform-Version"),
		"model":            r.Header.Get("Sec-CH-UA-Model"),
	}, nil)
}
