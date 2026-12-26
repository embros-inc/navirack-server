package main

// DNS of the sites. Docker sends the names a container looks up to the DNS servers of the machine, in their order and
// without remembering anything: when the first one is down, every lookup of every site waits 8 s (measured), and a page
// that calls two services waits 16 s.
//
// The agent answers in front of them, on the address the containers reach the machine by. It asks the server that
// answers, asks the next one too when an answer takes more than 300 ms, remembers the answers for their own lifetime,
// and gives the last known answer when no server replies at all. The machine's own servers stay behind it in each
// container: an agent being updated refuses the question at once, and Docker asks the next one.
//
// Only private addresses are served, and only the machine's own DNS servers are asked. AGENT_DNS=off turns it off.

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	dnsHedge     = 300 * time.Millisecond // a second server is asked when the first has not answered by then
	dnsDeadline  = 4 * time.Second
	dnsProbe     = time.Minute
	dnsMaxTTL    = 5 * time.Minute  // a changed record is seen within this time
	dnsMaxNegTTL = 30 * time.Second // a name that did not exist may appear soon
	dnsStale     = time.Hour        // an expired answer is still given when every server is silent
	dnsCacheMax  = 20_000
	dnsInFlight  = 2048
	dnsTCPMax    = 256 // connections, apart from the questions: idle ones must not take their place
	dnsPerClient = 128 // questions at once from one container
	dnsTCPClient = 16
	dnsCacheMem  = 32 << 20
	dnsKeepMax   = 4096 // larger answers are not remembered
	dnsMsgMax    = 65535
)

var (
	resolvConf       = "/etc/resolv.conf"
	resolvConfUplink = "/run/systemd/resolve/resolv.conf" // the real servers behind systemd-resolved
)

// dnsServerState is what the panel shows of each DNS server of the machine.
type dnsServerState struct {
	Address string `json:"address"`
	OK      bool   `json:"ok"`
	Ms      int    `json:"ms"`
	Sites   bool   `json:"sites"` // the agent's own, in front of the others for the sites
}

type dnsUpstream struct {
	addr string
	down atomic.Bool
	ms   atomic.Int64
}

type dnsAnswer struct {
	msg     []byte
	at      time.Time
	expires time.Time
}

type dnsResolver struct {
	mu    sync.Mutex
	ups   []*dnsUpstream
	cache map[string]dnsAnswer
	mem   int // bytes held by cache
	sem   chan struct{}
	tcp   chan struct{}
	busy  map[string]int // by client: one site must not take the DNS of the others
	port  string         // of the servers asked; 53, overridden in tests

	listen  atomic.Value // string: address served, "" when not running
	reached atomic.Bool  // a container really gets answers from it: a firewall of the machine may be in the way
}

func newDNSResolver() *dnsResolver {
	r := &dnsResolver{cache: map[string]dnsAnswer{}, sem: make(chan struct{}, dnsInFlight), tcp: make(chan struct{}, dnsTCPMax), busy: map[string]int{}, port: "53"}
	r.listen.Store("")
	return r
}

// parseResolvConf returns the DNS servers of a resolv.conf, without duplicates.
func parseResolvConf(b []byte) []string {
	var out []string
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Fields(l)
		if len(f) < 2 || f[0] != "nameserver" {
			continue
		}
		if a, err := netip.ParseAddr(f[1]); err == nil && !slices.Contains(out, a.String()) {
			out = append(out, a.String())
		}
	}
	return out
}

// machineDNS: the servers the machine itself uses. systemd-resolved (127.0.0.53) stands for several: the real ones are
// asked when its file names them.
func machineDNS() []string {
	b, _ := os.ReadFile(resolvConf)
	list := parseResolvConf(b)
	if len(list) == 1 && list[0] == "127.0.0.53" {
		if b, err := os.ReadFile(resolvConfUplink); err == nil {
			if real := parseResolvConf(b); len(real) > 0 {
				return real
			}
		}
	}
	return list
}

func (r *dnsResolver) setUpstreams(list []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	next := make([]*dnsUpstream, 0, len(list))
	for _, a := range list {
		i := slices.IndexFunc(r.ups, func(u *dnsUpstream) bool { return u.addr == a })
		if i >= 0 {
			next = append(next, r.ups[i])
		} else {
			next = append(next, &dnsUpstream{addr: a})
		}
	}
	r.ups = next
}

// ordered: the servers that answer first, each group in the order of the machine.
func (r *dnsResolver) ordered() []*dnsUpstream {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := slices.Clone(r.ups)
	slices.SortStableFunc(out, func(a, b *dnsUpstream) int {
		switch x, y := a.down.Load(), b.down.Load(); {
		case x == y:
			return 0
		case x:
			return 1
		}
		return -1
	})
	return out
}

func (r *dnsResolver) state() []dnsServerState {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := []dnsServerState{}
	if self := r.listen.Load().(string); self != "" {
		out = append(out, dnsServerState{Address: self, OK: r.reached.Load(), Sites: true})
	}
	for _, u := range r.ups {
		out = append(out, dnsServerState{Address: u.addr, OK: !u.down.Load(), Ms: int(u.ms.Load())})
	}
	return out
}

// dnsQuestionEnd: end of the only question of a standard query; an error for anything else.
func dnsQuestionEnd(m []byte) (int, error) {
	if len(m) < 12 || binary.BigEndian.Uint16(m[4:]) != 1 {
		return 0, errors.New("not a DNS message with one question")
	}
	i, err := dnsSkipName(m, 12)
	if err != nil || i+4 > len(m) {
		return 0, errors.New("malformed question")
	}
	return i + 4, nil
}

func dnsSkipName(m []byte, i int) (int, error) {
	for i < len(m) {
		switch n := int(m[i]); {
		case n == 0:
			return i + 1, nil
		case n&0xc0 == 0xc0:
			if i+2 > len(m) {
				return 0, errors.New("malformed name")
			}
			return i + 2, nil
		case n > 63:
			return 0, errors.New("malformed name")
		default:
			i += n + 1
		}
	}
	return 0, errors.New("malformed name")
}

// eachTTL walks the records of an answer. f gets the type, the section (0 answer, 1 authority, 2 additional), the
// place of the TTL and the data.
func eachTTL(m []byte, f func(typ uint16, section, ttlAt int, data []byte)) error {
	i, err := dnsQuestionEnd(m)
	if err != nil {
		return err
	}
	for s := 0; s < 3; s++ {
		for n := int(binary.BigEndian.Uint16(m[6+2*s:])); n > 0; n-- {
			if i, err = dnsSkipName(m, i); err != nil {
				return err
			}
			if i+10 > len(m) {
				return errors.New("malformed record")
			}
			l := int(binary.BigEndian.Uint16(m[i+8:]))
			if i+10+l > len(m) {
				return errors.New("malformed record")
			}
			f(binary.BigEndian.Uint16(m[i:]), s, i+4, m[i+10:i+10+l])
			i += 10 + l
		}
	}
	return nil
}

const (
	dnsTypeSOA = 6
	dnsTypeOPT = 41 // its TTL field holds flags
)

// dnsTTL: how long an answer may be remembered; 0 when it may not.
func dnsTTL(m []byte) time.Duration {
	if len(m) < 12 || m[2]&0x02 != 0 { // truncated
		return 0
	}
	rcode := m[3] & 0x0f
	if rcode != 0 && rcode != 3 {
		return 0
	}
	ttl, answers, soa := uint32(1<<31), 0, uint32(0)
	err := eachTTL(m, func(typ uint16, section, at int, data []byte) {
		v := binary.BigEndian.Uint32(m[at:])
		switch {
		case typ == dnsTypeOPT || section == 2:
		case section == 0:
			answers++
			ttl = min(ttl, v)
		case typ == dnsTypeSOA && len(data) >= 4:
			soa = min(v, binary.BigEndian.Uint32(data[len(data)-4:]))
		}
	})
	if err != nil {
		return 0
	}
	if rcode == 0 && answers > 0 {
		return min(time.Duration(ttl)*time.Second, dnsMaxTTL)
	}
	return min(time.Duration(soa)*time.Second, dnsMaxNegTTL)
}

// dnsAged: the remembered answer with the id of the new query and what is left of its lifetime.
func dnsAged(a dnsAnswer, id []byte, now time.Time) []byte {
	m := slices.Clone(a.msg)
	copy(m, id[:2])
	left, spent := a.expires.Sub(now), uint32(now.Sub(a.at)/time.Second)
	_ = eachTTL(m, func(typ uint16, _, at int, _ []byte) {
		if typ == dnsTypeOPT {
			return
		}
		v := binary.BigEndian.Uint32(m[at:])
		if left <= 0 {
			v = 30 // the last known answer, while no server replies
		} else {
			v = max(v, spent+1) - spent
		}
		binary.BigEndian.PutUint32(m[at:], v)
	})
	return m
}

func (r *dnsResolver) remember(key string, msg []byte, now time.Time) {
	ttl := dnsTTL(msg)
	if ttl <= 0 || len(msg) > dnsKeepMax {
		return
	}
	size := len(key) + len(msg) + 128 // and the entry itself
	r.mu.Lock()
	defer r.mu.Unlock()
	drop := func(k string) {
		if a, ok := r.cache[k]; ok {
			r.mem -= len(k) + len(a.msg) + 128
			delete(r.cache, k)
		}
	}
	drop(key)
	if len(r.cache) >= dnsCacheMax || r.mem+size > dnsCacheMem {
		// The expired ones first, then any: one site asking for many names must not take the memory of the machine.
		for k, a := range r.cache {
			if now.After(a.expires) {
				drop(k)
			}
		}
		for k := range r.cache {
			if len(r.cache) < dnsCacheMax*9/10 && r.mem < dnsCacheMem*9/10 {
				break
			}
			drop(k)
		}
	}
	r.mem += size
	r.cache[key] = dnsAnswer{msg: slices.Clone(msg), at: now, expires: now.Add(ttl)}
}

// ask sends the query to one server and returns its answer. The id and the port are new for each question, and the
// question must come back unchanged: an answer forged from elsewhere is ignored.
func (r *dnsResolver) ask(ctx context.Context, u *dnsUpstream, query []byte, network string) ([]byte, error) {
	d := net.Dialer{}
	c, err := d.DialContext(ctx, network, net.JoinHostPort(u.addr, r.port))
	if err != nil {
		return nil, err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Unix(1, 0)) })
	defer stop()
	end, err := dnsQuestionEnd(query)
	if err != nil {
		return nil, err
	}
	q := slices.Clone(query)
	binary.BigEndian.PutUint16(q, uint16(rand.Uint32()))
	valid := func(m []byte) bool {
		return len(m) >= end && m[0] == q[0] && m[1] == q[1] && m[2]&0x80 != 0 && string(m[12:end]) == string(q[12:end])
	}
	if network == "tcp" {
		if err := writeDNSFrame(c, q); err != nil {
			return nil, err
		}
		m, err := readDNSFrame(c)
		if err == nil && !valid(m) {
			err = errors.New("unexpected answer")
		}
		return m, err
	}
	if _, err := c.Write(q); err != nil {
		return nil, err
	}
	buf := make([]byte, dnsMsgMax)
	for {
		n, err := c.Read(buf)
		if err != nil {
			return nil, err
		}
		if valid(buf[:n]) {
			return slices.Clone(buf[:n]), nil
		}
	}
}

func readDNSFrame(c io.Reader) ([]byte, error) {
	var l [2]byte
	if _, err := io.ReadFull(c, l[:]); err != nil {
		return nil, err
	}
	m := make([]byte, binary.BigEndian.Uint16(l[:]))
	_, err := io.ReadFull(c, m)
	return m, err
}

func writeDNSFrame(c io.Writer, m []byte) error {
	_, err := c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(m))), m...))
	return err
}

// forward asks the servers in turn, the next one joining after dnsHedge or at once after a refusal; the first good
// answer wins. An answer that says "I could not" (SERVFAIL, REFUSED) is kept only when nobody has better.
func (r *dnsResolver) forward(query []byte, network string) ([]byte, error) {
	ups := r.ordered()
	if len(ups) == 0 {
		return nil, errors.New("the machine has no DNS server")
	}
	ctx, cancel := context.WithTimeout(context.Background(), dnsDeadline)
	defer cancel()
	type result struct {
		msg []byte
		err error
	}
	results := make(chan result, len(ups))
	next, waiting := 0, 0
	start := func() {
		if next < len(ups) {
			u := ups[next]
			next++
			waiting++
			go func() {
				m, err := r.ask(ctx, u, query, network)
				results <- result{m, err}
			}()
		}
	}
	start()
	hedge := time.NewTicker(dnsHedge)
	defer hedge.Stop()
	var weak []byte
	var last error
	for waiting > 0 {
		select {
		case <-hedge.C:
			start()
		case x := <-results:
			waiting--
			if x.err == nil {
				if rc := x.msg[3] & 0x0f; rc == 0 || rc == 3 {
					return x.msg, nil
				}
				weak = x.msg
			} else {
				last = x.err
			}
			start()
		}
	}
	if weak != nil {
		return weak, nil
	}
	return nil, last
}

// answer resolves one query, from memory when possible. nil: nothing to send back.
func (r *dnsResolver) answer(query []byte, network string) []byte {
	if len(query) < 12 || query[2]&0x80 != 0 {
		return nil
	}
	id := query[:2]
	fail := func(rcode byte) []byte {
		m := slices.Clone(query[:12])
		if end, err := dnsQuestionEnd(query); err == nil {
			m = slices.Clone(query[:end])
		} else {
			copy(m[4:6], []byte{0, 0})
		}
		m[2], m[3] = m[2]&0x79|0x80, 0x80|rcode
		copy(m[6:12], make([]byte, 6))
		return m
	}
	if query[2]&0x78 != 0 {
		return fail(4) // only standard queries
	}
	if _, err := dnsQuestionEnd(query); err != nil {
		return fail(1)
	}
	key := network + string(query[2:])
	now := time.Now()
	r.mu.Lock()
	known, ok := r.cache[key]
	r.mu.Unlock()
	if ok && now.Before(known.expires) {
		return dnsAged(known, id, now)
	}
	msg, err := r.forward(query, network)
	if err != nil {
		if ok && now.Sub(known.expires) < dnsStale {
			return dnsAged(known, id, now)
		}
		return fail(2)
	}
	r.remember(key, msg, now)
	copy(msg, id)
	return msg
}

// dnsClientAllowed: the containers of this machine, never the outside: an open DNS server is used to attack others.
var dnsClients = func() []netip.Prefix {
	v4, v6, _ := parseNets(defaultInternal)
	return append(append(v4, v6...), netip.MustParsePrefix("127.0.0.0/8"))
}()

func dnsClientAllowed(a net.Addr) bool {
	ap, err := netip.ParseAddrPort(a.String())
	return err == nil && netsContain(dnsClients, ap.Addr().Unmap())
}

// enter counts what a client has in progress, "tcp " before the address for its connections; false: too much already.
func (r *dnsResolver) enter(slots chan struct{}, client string, limit int) (leave func(), ok bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.busy[client] >= limit {
		return nil, false
	}
	select {
	case slots <- struct{}{}:
	default:
		return nil, false
	}
	r.busy[client]++
	return func() {
		<-slots
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.busy[client]--; r.busy[client] <= 0 {
			delete(r.busy, client)
		}
	}, true
}

func dnsClient(a net.Addr) string {
	host, _, _ := net.SplitHostPort(a.String())
	return host
}

// serve answers on one address until stop, UDP and TCP.
func (r *dnsResolver) serve(addr string, stop <-chan struct{}) error {
	pc, err := net.ListenPacket("udp", addr)
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		pc.Close()
		return err
	}
	host, _, _ := net.SplitHostPort(addr)
	r.listen.Store(host)
	go func() { <-stop; r.listen.CompareAndSwap(host, ""); pc.Close(); ln.Close() }()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			leave, ok := (func())(nil), false
			if dnsClientAllowed(c.RemoteAddr()) {
				leave, ok = r.enter(r.tcp, "tcp "+dnsClient(c.RemoteAddr()), dnsTCPClient)
			}
			if !ok {
				c.Close()
				continue
			}
			go func() {
				defer func() { c.Close(); leave() }()
				for {
					_ = c.SetDeadline(time.Now().Add(10 * time.Second))
					q, err := readDNSFrame(c)
					if err != nil {
						return
					}
					m := r.answer(q, "tcp")
					if m == nil || writeDNSFrame(c, m) != nil {
						return
					}
				}
			}()
		}
	}()
	go func() {
		buf := make([]byte, dnsMsgMax)
		for {
			n, from, err := pc.ReadFrom(buf)
			if errors.Is(err, net.ErrClosed) {
				return
			}
			if err != nil || !dnsClientAllowed(from) {
				continue
			}
			leave, ok := r.enter(r.sem, dnsClient(from), dnsPerClient)
			if !ok {
				continue // flooded: the client asks again
			}
			q := slices.Clone(buf[:n])
			go func() {
				defer leave()
				if m := r.answer(q, "udp"); m != nil {
					_, _ = pc.WriteTo(m, from)
				}
			}()
		}
	}()
	return nil
}

// probe asks every server for the root's name servers, so that a dead one is set aside before a site waits for it.
func (r *dnsResolver) probe() {
	r.mu.Lock()
	ups := slices.Clone(r.ups)
	r.mu.Unlock()
	var wg sync.WaitGroup
	for _, u := range ups {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var err error
			for try := 0; try < 2; try++ { // one lost packet is not a dead server
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				t := time.Now()
				_, err = r.ask(ctx, u, []byte{0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 1}, "udp")
				cancel()
				if err == nil {
					u.ms.Store(time.Since(t).Milliseconds())
					break
				}
			}
			if was := u.down.Swap(err != nil); was != (err != nil) {
				if err != nil {
					log.Printf("dns: %s does not answer: the sites use the other servers", u.addr)
				} else {
					log.Printf("dns: %s answers again", u.addr)
				}
			}
		}()
	}
	wg.Wait()
}

// siteDNS: the DNS servers given to a container. The agent first, then the machine's own (Docker keeps three at most).
func (r *dnsResolver) siteDNS() []string {
	self := r.listen.Load().(string)
	if self == "" || !r.reached.Load() {
		return nil
	}
	out := []string{self}
	for _, u := range r.ordered() {
		if a, err := netip.ParseAddr(u.addr); err == nil && !a.IsLoopback() && len(out) < 3 {
			out = append(out, u.addr)
		}
	}
	if len(out) < 2 { // nothing to answer while the agent restarts, or after going back to a version without this
		return nil
	}
	return out
}

func dnsArgs(servers []string) []string {
	var out []string
	for _, s := range servers {
		out = append(out, "--dns", s)
	}
	return out
}

func (a *Agent) resolver() *dnsResolver {
	a.dnsOnce.Do(func() { a.dns = newDNSResolver() })
	return a.dns
}

// watchDNS keeps the resolver on the gateway of the sites' network and follows the machine's DNS servers.
func (a *Agent) watchDNS(stop <-chan struct{}) {
	r := a.resolver()
	off := strings.EqualFold(os.Getenv("AGENT_DNS"), "off")
	served, last := "", ""
	end := make(chan struct{})
	for {
		r.setUpstreams(machineDNS())
		r.probe()
		if !off {
			if gw := a.edgeGateway(); gw != "" && gw != served {
				if served != "" {
					close(end)
					end = make(chan struct{})
				}
				served = ""
				if err := r.serve(net.JoinHostPort(gw, "53"), end); err != nil {
					if err.Error() != last {
						log.Printf("dns: %v: the sites keep the machine's DNS servers", err)
					}
					last = err.Error()
				} else {
					served, last = gw, ""
				}
			}
			if served != "" {
				ok, known := a.dnsReachable(served)
				if was := r.reached.Load(); known && was != ok {
					r.reached.Store(ok)
					if !ok {
						log.Printf("dns: the containers do not reach %s:53 any more (firewall of the machine?)", served)
					}
				}
			}
		}
		select {
		case <-stop:
			close(end)
			return
		case <-time.After(dnsProbe):
		}
	}
}

func (a *Agent) edgeGateway() string {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"network", "inspect", "-f", "{{range .IPAM.Config}}{{.Gateway}} {{end}}", a.ecfg().EdgeNetwork}, Timeout: 20 * time.Second})
	if err != nil {
		return ""
	}
	for _, f := range strings.Fields(string(out)) {
		if ip, err := netip.ParseAddr(strings.SplitN(f, "/", 2)[0]); err == nil && ip.Is4() {
			return ip.String()
		}
	}
	return ""
}

// dnsReachable asks from inside the network of a running container: a firewall that drops what containers send to the
// machine (ufw, for instance) would otherwise make every lookup wait. known is false when no container can tell.
func (a *Agent) dnsReachable(addr string) (ok, known bool) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-q", "--filter", "network=" + a.ecfg().EdgeNetwork}, Timeout: 20 * time.Second})
	ids := strings.Fields(string(out))
	if err != nil || len(ids) == 0 {
		return false, false
	}
	out, err = a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", "{{.State.Pid}}", ids[0]}, Timeout: 20 * time.Second})
	pid := strings.TrimSpace(string(out))
	bin, e := os.Executable()
	if err != nil || e != nil || pid == "" || pid == "0" {
		return false, false
	}
	if _, err := lookPath("nsenter"); err != nil {
		return false, false
	}
	res, err := a.run.Run(Cmd{Name: "nsenter", Args: []string{"--net=/proc/" + pid + "/ns/net", bin, "-dns-check", addr}, Timeout: 15 * time.Second})
	return err == nil && res.ExitCode == 0, err == nil
}

// dnsCheck is what "navirack-agent -dns-check" runs: any answer will do, only the way is checked.
func dnsCheck(addr string) error {
	r := newDNSResolver()
	var err error
	for try := 0; try < 3; try++ {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		// A question the agent refuses by itself, without asking anyone: an answer comes even with every server down.
		_, err = r.ask(ctx, &dnsUpstream{addr: addr}, []byte{0, 0, 0x11, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 1}, "udp")
		cancel()
		if err == nil {
			return nil
		}
	}
	return err
}
