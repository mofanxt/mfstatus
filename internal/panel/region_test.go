package panel

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPublicRegion(t *testing.T) {
	app := &Server{countries: &countryDB{}}
	app.handler = app.routes()
	for _, path := range []string{"/region", "/api/region", "/assets/region.js", "/assets/region.css"} {
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("Accept-Language", "zh-TW,<script>alert(1)</script>")
		r.Header.Set("Cookie", "a=PRIVATE")
		r.Header.Set("Authorization", "Bearer PRIVATE")
		r.Header.Set("Sec-CH-UA-Platform", `"macOS"`)
		r.Header.Set("X-Forwarded-For", "PRIVATE")
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		body := w.Body.String()
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(body, "PRIVATE") || strings.Contains(body, "<script>alert(1)") {
			t.Fatalf("%s 响应状态、缓存或隔离错误", path)
		}
		switch path {
		case "/region":
			if !strings.Contains(body, "zh-TW,&lt;script&gt;") || w.Header().Get("Accept-CH") == "" {
				t.Fatal("首次语言未转义或缺少客户端提示")
			}
		case "/api/region":
			var res map[string]string
			if json.Unmarshal(w.Body.Bytes(), &res) != nil || len(res) != 5 || res["country"] != "" || res["language"] != r.Header.Get("Accept-Language") || res["platform"] != `"macOS"` {
				t.Fatal("请求提示或无地区库降级错误")
			}
		}
	}
	w := httptest.NewRecorder()
	app.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/region", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatal("地区接口只支持只读请求")
	}
}
