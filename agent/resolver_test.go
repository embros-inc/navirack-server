package main

import (
	"encoding/binary"
	"fmt"
	"net"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func dnsQuery(id uint16, name string) []byte {
	m := binary.BigEndian.AppendUint16(nil, id)
	m = append(m, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0)
	for _, l := range strings.Split(name, ".") {
		m = append(append(m, byte(len(l))), l...)
	}
	return append(m, 0, 0, 1, 0, 1)
}

// dnsReply: an A record 192.0.2.7 with this lifetime, or a refusal.
func dnsReply(q []byte, rcode byte, ttl uint32) []byte {
	m := slices.Clone(q)
	m[2], m[3] = 0x81, 0x80|rcode
	if rcode != 0 {
		return m
	}
	m[7] = 1
	m = append(m, 0xc0, 12, 0, 1, 0, 1)
	m = binary.BigEndian.AppendUint32(m, ttl)
	return append(m, 0, 4, 192, 0, 2, 7)
}

type fakeDNS struct {
	asked  atomic.Int32
	silent atomic.Bool
	rcode  atomic.Int32
}

func startFakeDNS(t *testing.T, addr string, ttl uint32, forge bool) *fakeDNS {
	t.Helper()
	c, err := net.ListenPacket("udp", addr)
	if err != nil {
		t.Skip(err)
	}
	t.Cleanup(func() { c.Close() })
	f := &fakeDNS{}
	go func() {
		b := make([]byte, 1500)
		for {
			n, from, err := c.ReadFrom(b)
			if err != nil {
				return
			}
			f.asked.Add(1)
			if f.silent.Load() {
				continue
			}
			if forge { // wrong id, then another name, before the real answer
				x := dnsReply(b[:n], 0, ttl)
				x[0]++
				_, _ = c.WriteTo(x, from)
				_, _ = c.WriteTo(dnsReply(dnsQuery(binary.BigEndian.Uint16(b), "evil.test"), 0, ttl), from)
			}
			_, _ = c.WriteTo(dnsReply(b[:n], byte(f.rcode.Load()), ttl), from)
		}
	}()
	return f
}

func testResolver(addrs ...string) *dnsResolver {
	r := newDNSResolver()
	r.port = "15353"
	r.setUpstreams(addrs)
	return r
}

func goodDNS(m []byte, id uint16) bool {
	return len(m) > 16 && binary.BigEndian.Uint16(m) == id && m[3]&0x0f == 0 && string(m[len(m)-4:]) == "\xc0\x00\x02\x07"
}

func TestResolverWithADeadServer(t *testing.T) {
	dead := startFakeDNS(t, "127.0.0.2:15353", 60, false)
	good := startFakeDNS(t, "127.0.0.3:15353", 60, true)
	dead.silent.Store(true)
	r := testResolver("127.0.0.2", "127.0.0.3")
	s := time.Now()
	if m := r.answer(dnsQuery(7, "a.test"), "udp"); !goodDNS(m, 7) {
		t.Fatalf("no answer: %x", m)
	}
	if d := time.Since(s); d < dnsHedge/2 || d > 2*time.Second {
		t.Errorf("answered after %s", d)
	}
	// Remembered: the servers are not asked again, and the id is the one of the new query.
	n := good.asked.Load()
	if m := r.answer(dnsQuery(8, "a.test"), "udp"); !goodDNS(m, 8) || good.asked.Load() != n {
		t.Error("the answer was not remembered")
	}
	// Once found dead it is asked last: no more wait.
	r.probe()
	if st := r.state(); st[0].OK || !st[1].OK {
		t.Fatalf("state: %+v", st)
	}
	s = time.Now()
	if m := r.answer(dnsQuery(9, "b.test"), "udp"); !goodDNS(m, 9) || time.Since(s) > dnsHedge/2 {
		t.Errorf("a server known to be dead still costs %s", time.Since(s))
	}
	dead.silent.Store(false)
	r.probe()
	if !r.state()[0].OK {
		t.Error("the server that came back is still set aside")
	}
}

func TestResolverRefusalsAndSilence(t *testing.T) {
	first := startFakeDNS(t, "127.0.0.2:15353", 1, false)
	second := startFakeDNS(t, "127.0.0.3:15353", 1, false)
	r := testResolver("127.0.0.2", "127.0.0.3")
	first.rcode.Store(2)
	if m := r.answer(dnsQuery(1, "a.test"), "udp"); !goodDNS(m, 1) {
		t.Errorf("the second server was not asked after a refusal: %x", m)
	}
	first.rcode.Store(3)
	if m := r.answer(dnsQuery(2, "missing.test"), "udp"); m[3]&0x0f != 3 {
		t.Errorf("a name that does not exist: %x", m)
	}
	// Every server silent: the last known answer, even expired.
	first.silent.Store(true)
	second.silent.Store(true)
	time.Sleep(1100 * time.Millisecond)
	if m := r.answer(dnsQuery(3, "a.test"), "udp"); !goodDNS(m, 3) {
		t.Errorf("the last known answer was not given: %x", m)
	}
	if m := testResolver().answer(dnsQuery(4, "a.test"), "udp"); m[3]&0x0f != 2 {
		t.Errorf("without any server: %x", m)
	}
}

func TestResolverTTL(t *testing.T) {
	q := dnsQuery(1, "a.test")
	for ttl, want := range map[uint32]time.Duration{0: 0, 60: time.Minute, 86400: dnsMaxTTL} {
		if got := dnsTTL(dnsReply(q, 0, ttl)); got != want {
			t.Errorf("ttl %d: %s", ttl, got)
		}
	}
	trunc := dnsReply(q, 0, 60)
	trunc[2] |= 2
	if dnsTTL(trunc) != 0 || dnsTTL(dnsReply(q, 2, 0)) != 0 || dnsTTL(dnsReply(q, 3, 0)) != 0 {
		t.Error("an answer that must not be remembered was")
	}
	now := time.Now()
	m := dnsAged(dnsAnswer{dnsReply(q, 0, 60), now.Add(-20 * time.Second), now.Add(40 * time.Second)}, []byte{9, 9}, now)
	if got := binary.BigEndian.Uint32(m[len(m)-10:]); got != 40 {
		t.Errorf("time left: %d", got)
	}
}

func TestResolverSurvivesGarbage(t *testing.T) {
	r := testResolver()
	full := dnsReply(dnsQuery(1, "a.test"), 0, 60)
	for i := 0; i <= len(full); i++ {
		m := slices.Clone(full[:i])
		_ = dnsTTL(m)
		if i > 2 {
			m[2] &^= 0x80
		}
		_ = r.answer(m, "udp")
		for j := range m {
			x := slices.Clone(m)
			x[j] = 0xff
			_ = dnsTTL(x)
		}
	}
	for i := 0; i < dnsCacheMax+10; i++ {
		r.remember(fmt.Sprint(i), full, time.Now())
	}
	if len(r.cache) > dnsCacheMax {
		t.Errorf("%d answers remembered", len(r.cache))
	}
}

func TestResolverServesContainersOnly(t *testing.T) {
	for a, want := range map[string]bool{"172.19.0.4:5000": true, "10.0.3.2:53": true, "203.0.113.9:53": false, "[2001:db8::1]:53": false} {
		u, _ := net.ResolveUDPAddr("udp", a)
		if dnsClientAllowed(u) != want {
			t.Errorf("%s: %v", a, !want)
		}
	}
	startFakeDNS(t, "127.0.0.2:15353", 60, false)
	r := testResolver("127.0.0.2", "192.0.2.53", "192.0.2.54")
	if r.siteDNS() != nil {
		t.Error("a container was sent to a resolver that does not run")
	}
	stop := make(chan struct{})
	if err := r.serve("127.0.0.4:15353", stop); err != nil {
		t.Skip(err)
	}
	if r.siteDNS() != nil {
		t.Error("announced before a container was seen to reach it")
	}
	r.reached.Store(true)
	if got := r.siteDNS(); !slices.Equal(got, []string{"127.0.0.4", "192.0.2.53", "192.0.2.54"}) {
		t.Errorf("servers of a container: %v", got)
	}
	c, _ := net.Dial("udp", "127.0.0.4:15353")
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(2 * time.Second))
	_, _ = c.Write(dnsQuery(5, "a.test"))
	b := make([]byte, 512)
	n, err := c.Read(b)
	if err != nil || !goodDNS(b[:n], 5) {
		t.Errorf("over the network: %v %x", err, b[:n])
	}
	close(stop)
	time.Sleep(50 * time.Millisecond)
	if r.siteDNS() != nil {
		t.Error("still announced after its end")
	}
}

func TestParseResolvConf(t *testing.T) {
	got := parseResolvConf([]byte("# x\nsearch lan\nnameserver 9.9.9.9\nnameserver 9.9.9.9\nnameserver 2001:db8::53\nnameserver bad\noptions edns0\n"))
	if !slices.Equal(got, []string{"9.9.9.9", "2001:db8::53"}) {
		t.Error(got)
	}
}

func TestSiteContainersUseTheResolver(t *testing.T) {
	c := EngineConfig{DNS: []string{"172.19.0.1", "9.9.9.9"}}.withDefaults()
	for _, a := range [][]string{
		siteCreateArgs(c, "s", "n", "i", "v", "e", "l", runSpec{}, false),
		releaseCreateArgs(c, "s", "n", "i", "v", "e", runSpec{}, false, "x"),
		svcRunArgs(c, "svc-a", svcContainer{Name: "a", Image: "i"}, "e", "l", false),
	} {
		if !strings.Contains(strings.Join(a, " "), "--dns 172.19.0.1 --dns 9.9.9.9 ") {
			t.Error(a)
		}
	}
}

// Many large answers, asked for on purpose, must not fill the memory of the agent.
func TestResolverCacheIsBoundedInBytes(t *testing.T) {
	r := newDNSResolver()
	now := time.Now()
	sized := func(n int) []byte { return append(dnsReply(dnsQuery(1, "a.test"), 0, 60), make([]byte, n)...)[:n] }
	for i := 0; i < 30_000; i++ {
		r.remember(fmt.Sprintf("k%d", i), sized(4000), now)
	}
	sum := 0
	for k, a := range r.cache {
		sum += len(k) + len(a.msg) + 128
	}
	if sum != r.mem || sum > dnsCacheMem || len(r.cache) < 1000 {
		t.Errorf("%d entries, %d bytes, counted %d", len(r.cache), sum, r.mem)
	}
	r.remember("k-large", sized(dnsKeepMax+1), now)
	if _, ok := r.cache["k-large"]; ok {
		t.Error("a very large answer was kept")
	}
	r.remember("same", sized(100), now)
	before := r.mem
	r.remember("same", sized(100), now)
	if r.mem != before {
		t.Error("an answer kept again counts twice")
	}
}

func TestResolverSharesItsPlaces(t *testing.T) {
	r := newDNSResolver()
	leaves := []func(){}
	for {
		leave, ok := r.enter(r.sem, "172.18.0.5", dnsPerClient)
		if !ok {
			break
		}
		leaves = append(leaves, leave)
	}
	if _, ok := r.enter(r.sem, "172.18.0.6", dnsPerClient); len(leaves) != dnsPerClient || !ok {
		t.Errorf("one client took %d places, another one allowed: %v", len(leaves), ok)
	}
	for _, l := range leaves {
		l()
	}
	if r.busy["172.18.0.5"] != 0 || len(r.sem) != 1 {
		t.Error("places not given back")
	}
}
