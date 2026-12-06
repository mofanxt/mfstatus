package panel

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"errors"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/mofanxt/mfstatus/deploy"
)

var nodeIDFormat = regexp.MustCompile(`^[0-9a-f]{24}$`)
var secretFormat = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

type enrollmentGrant struct {
	ID        string `json:"id"`
	Grant     string `json:"grant"`
	ExpiresMS int64  `json:"expires_ms"`
}

func (s *store) issueGrant(ctx context.Context, id string, now time.Time) (enrollmentGrant, error) {
	g := enrollmentGrant{ID: id, Grant: secret(), ExpiresMS: now.Add(15 * time.Minute).UnixMilli()}
	err := changed(s.db.ExecContext(ctx, `INSERT INTO enrollments(node_id,grant_hash,expires_ms)
    SELECT id,?,? FROM nodes WHERE id=? AND json_extract(settings,'$.enabled')=1
    ON CONFLICT(node_id) DO UPDATE SET grant_hash=excluded.grant_hash,expires_ms=excluded.expires_ms,claimed_hash=NULL`, hashSecret(g.Grant), g.ExpiresMS, id))
	return g, err
}

func (s *store) claimGrant(ctx context.Context, id, grant, token string, now time.Time) error {
	if !nodeIDFormat.MatchString(id) || !secretFormat.MatchString(grant) || !secretFormat.MatchString(token) {
		return errDenied
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var claimed, current []byte
	err = tx.QueryRowContext(ctx, `SELECT e.claimed_hash,n.key_hash FROM enrollments e JOIN nodes n ON n.id=e.node_id
      WHERE e.node_id=? AND e.grant_hash=? AND e.expires_ms>? AND json_extract(n.settings,'$.enabled')=1`, id, hashSecret(grant), now.UnixMilli()).Scan(&claimed, &current)
	if errors.Is(err, sql.ErrNoRows) {
		return errDenied
	}
	if err != nil {
		return err
	}
	key := hashSecret(token)
	// 网络中断后只能用同一台设备已经持久化的密钥重试。
	if claimed != nil {
		if subtle.ConstantTimeCompare(claimed, key) != 1 || subtle.ConstantTimeCompare(current, key) != 1 {
			return errDenied
		}
		return tx.Commit()
	}
	if _, err = tx.ExecContext(ctx, "UPDATE enrollments SET claimed_hash=? WHERE node_id=?", key, id); err != nil {
		return err
	}
	if subtle.ConstantTimeCompare(current, key) != 1 {
		if _, err = tx.ExecContext(ctx, "UPDATE nodes SET key_hash=?,applied_version=0,last_seen_ms=0 WHERE id=?", key, id); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Server) installRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /api/nodes/{id}/enrollment", s.admin(func(w http.ResponseWriter, r *http.Request) {
		g, err := s.store.issueGrant(r.Context(), r.PathValue("id"), time.Now())
		send(w, g, err)
	}))
	m.HandleFunc("POST /api/agent/enroll", func(w http.ResponseWriter, r *http.Request) {
		id, grant := agentIdentity(r)
		if !nodeIDFormat.MatchString(id) || !secretFormat.MatchString(grant) {
			send(w, nil, errDenied)
			return
		}
		var body struct {
			Token string `json:"token"`
		}
		if read(w, r, &body, 2048) {
			send(w, nil, s.store.claimGrant(r.Context(), id, grant, body.Token, time.Now()))
		}
	})
	m.HandleFunc("GET /install.sh", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		http.ServeFileFS(w, r, deploy.InstallFiles, "install.sh")
	})
	m.HandleFunc("GET /downloads/{name}", func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("name")
		switch name {
		case "mfstatus-agent.service", "mfstatus-agent.openrc", "mfstatus-agent.procd":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			http.ServeFileFS(w, r, deploy.InstallFiles, name)
		case "mfstatus-agent-amd64", "mfstatus-agent-arm64", "mfstatus-agent-amd64.sha256", "mfstatus-agent-arm64.sha256":
			if s.agentDir == "" {
				http.NotFound(w, r)
				return
			}
			if strings.HasSuffix(name, ".sha256") {
				w.Header().Set("Content-Type", "text/plain")
			} else {
				w.Header().Set("Content-Type", "application/octet-stream")
			}
			http.ServeFile(w, r, filepath.Join(s.agentDir, name))
		default:
			http.NotFound(w, r)
		}
	})
}
