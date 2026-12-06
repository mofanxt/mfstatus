package panel

import (
	"net"
	"net/http"
	"net/netip"
	"strings"

	mmdb "github.com/oschwald/maxminddb-golang"
)

type countryDB struct {
	db      *mmdb.Reader
	trusted []netip.Prefix
}

func openCountries(path, proxies string) (*countryDB, error) {
	c := new(countryDB)
	for _, v := range strings.Split(proxies, ",") {
		if v = strings.TrimSpace(v); v != "" {
			p, e := netip.ParsePrefix(v)
			if e != nil {
				return nil, e
			}
			c.trusted = append(c.trusted, p)
		}
	}
	if path != "" {
		db, e := mmdb.Open(path)
		if e != nil {
			return nil, e
		}
		c.db = db
	}
	return c, nil
}
func (c *countryDB) peer(r *http.Request) netip.Addr {
	raw, _, _ := net.SplitHostPort(r.RemoteAddr)
	ip, _ := netip.ParseAddr(raw)
	hops := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
	if len(hops) > 32 {
		return netip.Addr{}
	}
	for i := len(hops) - 1; i >= 0; i-- {
		trusted := false
		for _, p := range c.trusted {
			if p.Contains(ip.Unmap()) {
				trusted = true
				break
			}
		}
		if !trusted {
			break
		}
		next, e := netip.ParseAddr(strings.TrimSpace(hops[i]))
		if e != nil {
			return netip.Addr{}
		}
		ip = next
	}
	return ip.Unmap()
}
func (c *countryDB) lookup(ip netip.Addr) string {
	if c.db == nil || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return ""
	}
	var row struct {
		Country struct {
			Code string `maxminddb:"iso_code"`
		} `maxminddb:"country"`
	}
	if e := c.db.Lookup(net.IP(ip.AsSlice()), &row); e == nil && validCountry(row.Country.Code) {
		return row.Country.Code
	}
	return ""
}
func validCountry(v string) bool {
	return len(v) == 2 && v != "XX" && v != "ZZ" && v[0] >= 'A' && v[0] <= 'Z' && v[1] >= 'A' && v[1] <= 'Z'
}
