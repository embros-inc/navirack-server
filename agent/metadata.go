package main

// Cloud metadata endpoints out of reach of the sites and their builds. On a cloud server (AWS, GCP, Azure,
// DigitalOcean, Hetzner, OVH, Scaleway, Alibaba…) http://169.254.169.254/ answers anyone on the machine with its
// metadata, often with the server's credentials (an IAM role, a cloud-init user-data holding secrets). A site, or a
// RUN step of a build, would reach it through the host: one more SSRF target than the panel's own guard sees.
//
// The agent keeps its own nftables table (inet navirack_egress), apart from the host firewall (inet navirack, which
// the administrator may turn off) and the bans: forwarded traffic to those addresses is dropped, so containers
// (sites, databases, builds, the panel) cannot reach them while the host itself still can (cloud-init, the provider's
// agent). It is loaded at every agent start. AGENT_METADATA_ALLOW=1 turns it off (a site that really needs it).

import (
	"log"
	"os"
	"strings"
	"time"
)

const metadataTable = "navirack_egress"

// metadataV4 / metadataV6: the metadata services of the main clouds. Not the whole 169.254.0.0/16: some resolvers
// and time servers of the providers live there (AWS 169.254.169.253 and 169.254.169.123), and containers use them.
var metadataV4 = []string{
	"169.254.169.254", // AWS, GCP, Azure, DigitalOcean, Hetzner, OVH, Oracle, OpenStack, Linode, Vultr…
	"169.254.170.2",   // AWS ECS task credentials
	"169.254.170.23",  // AWS EKS pod identity
	"169.254.42.42",   // Scaleway
	"100.100.100.200", // Alibaba Cloud
}
var metadataV6 = []string{
	"fd00:ec2::254", // AWS (IPv6)
	"fd00:ec2::23",  // AWS EKS pod identity (IPv6)
}

func metadataScript() string {
	var b strings.Builder
	b.WriteString("add table inet " + metadataTable + "\ndelete table inet " + metadataTable + "\n")
	b.WriteString("table inet " + metadataTable + " {\n")
	b.WriteString("\tchain forward {\n\t\ttype filter hook forward priority filter - 2; policy accept;\n")
	b.WriteString("\t\tip daddr { " + strings.Join(metadataV4, ", ") + " } counter drop\n")
	b.WriteString("\t\tip6 daddr { " + strings.Join(metadataV6, ", ") + " } counter drop\n")
	b.WriteString("\t}\n}\n")
	return b.String()
}

// guardMetadata loads (or, with AGENT_METADATA_ALLOW=1, removes) the table. Errors are logged, never fatal.
func (a *Agent) guardMetadata() error {
	if _, err := lookPath("nft"); err != nil {
		return nil // no nftables: nothing to do (Kubernetes mode, a test machine)
	}
	if os.Getenv("AGENT_METADATA_ALLOW") == "1" {
		_ = a.nftApply("add table inet "+metadataTable+"\ndelete table inet "+metadataTable+"\n", false)
		return nil
	}
	return a.nftApply(metadataScript(), false)
}

func (a *Agent) startMetadataGuard() {
	// Retried for a while: at boot nftables may not be ready when the agent starts.
	for i := 0; i < 5; i++ {
		if err := a.guardMetadata(); err == nil {
			return
		} else if i == 4 {
			log.Printf("cloud metadata guard: %v", err)
		}
		time.Sleep(time.Duration(i+1) * 3 * time.Second)
	}
}

// nftApply loads an nftables script (with check, only checks it).
func (a *Agent) nftApply(script string, check bool) error {
	args := []string{"-f", "-"}
	if check {
		args = []string{"-c", "-f", "-"}
	}
	_, err := a.must(Cmd{Name: "nft", Args: args, Stdin: strings.NewReader(script), Timeout: 30 * time.Second})
	return err
}
