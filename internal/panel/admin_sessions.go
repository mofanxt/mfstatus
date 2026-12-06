package panel

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"time"
)

const (
	ordinarySessionTTL   = 24 * time.Hour
	rememberedSessionTTL = 30 * ordinarySessionTTL
	maxAdminSessions     = 64
)

// 数据库只存随机会话令牌的摘要。管理员更换密码后，旧 Cookie 无法匹配。
func (s *Server) sessionDigest(token string) []byte {
	mac := hmac.New(sha256.New, s.password)
	mac.Write([]byte("mfstatus/admin-session\x00"))
	mac.Write([]byte(token))
	return mac.Sum(nil)
}

func (s *Server) sessionValid(ctx context.Context, token string, now time.Time) bool {
	var ok bool
	err := s.store.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM admin_sessions WHERE token_hash=? AND expires_ms>?)", s.sessionDigest(token), now.UnixMilli()).Scan(&ok)
	return err == nil && ok
}

func (s *Server) issueSession(ctx context.Context, digest, previous []byte, now, expiry time.Time) error {
	tx, err := s.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "DELETE FROM admin_sessions WHERE expires_ms<=? OR token_hash=?", now.UnixMilli(), previous); err != nil {
		return err
	}
	// 给本次登录留出位置，其他设备中优先保留离到期时间较远的会话。
	if _, err = tx.ExecContext(ctx, "DELETE FROM admin_sessions WHERE token_hash IN (SELECT token_hash FROM admin_sessions ORDER BY expires_ms DESC, rowid DESC LIMIT -1 OFFSET ?)", maxAdminSessions-1); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO admin_sessions(token_hash,expires_ms) VALUES(?,?)", digest, expiry.UnixMilli()); err != nil {
		return err
	}
	return tx.Commit()
}
