package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"time"
)

// Args are the named parameters of every method (the panel's Agent interface).
type Args struct {
	EnvSlug     string                       `json:"envSlug"`
	EnvSlugs    []string                     `json:"envSlugs"`
	Name        string                       `json:"name"`
	User        string                       `json:"user"`
	Password    string                       `json:"password"`
	DBName      string                       `json:"dbName"`
	DBUser      string                       `json:"dbUser"`
	DBPassword  string                       `json:"dbPassword"`
	SnapshotRef string                       `json:"snapshotRef"`
	Refs        []string                     `json:"refs"`
	Target      *Target                      `json:"target"`
	Type        string                       `json:"type"`
	Slug        string                       `json:"slug"`
	Version     string                       `json:"version"`
	Path        string                       `json:"path"`
	From        string                       `json:"from"`
	To          string                       `json:"to"`
	Data        []byte                       `json:"data"`
	StorageRef  string                       `json:"storageRef"`
	Command     string                       `json:"command"`
	TimeoutS    int                          `json:"timeoutS"`
	Kind        string                       `json:"kind"`
	Lines       int                          `json:"lines"`
	On          *bool                        `json:"on"`
	Active      bool                         `json:"active"`
	Login       string                       `json:"login"`
	Spec        appSpec                      `json:"spec"`
	Import      importSpec                   `json:"import"`
	Since       string                       `json:"since"`
	Day         string                       `json:"day"`
	Names       []struct{ Day, Name string } `json:"names"`
	DecisionID  string                       `json:"decisionId"`
	SyncFrom    envRef                       `json:"syncFrom"`
	SyncTo      envRef                       `json:"syncTo"`
	Files       bool                         `json:"files"`
	Database    bool                         `json:"database"`
	Engine      engineSpec                   `json:"engine"`
	UploadID    string                       `json:"uploadId"`
	Offset      int64                        `json:"offset"`
	Size        int64                        `json:"size"`
	JobID       string                       `json:"jobId"`
	Image       string                       `json:"image"`
	Action      string                       `json:"action"`
	Tool        string                       `json:"tool"`
	MemoryMb    int                          `json:"memoryMb"`
	Domains     []string                     `json:"domains"`
	Taken       []string                     `json:"taken"`
	Middlewares middlewares                  `json:"middlewares"`
	Certs       []certInput                  `json:"certs"`
	Instance    string                       `json:"instance"`
	Key         string                       `json:"key"`
	Firewall    fwConfig                     `json:"firewall"`
	Capacity    capacitySettings             `json:"capacity"`
	CallerIP    string                       `json:"callerIp"`
	Token       string                       `json:"token"`
	TakeOver    bool                         `json:"takeOver"`
	SvcSlug     string                       `json:"svcSlug"`
	Svc         svcSpec                      `json:"svc"`
	Container   string                       `json:"container"`
	Connection  svcConnection                `json:"connection"`
	Connect     bool                         `json:"connect"`
	Changes     []wpConfigChange             `json:"changes"`
	// restore: what to put back (all, files, database) and, for the database, which tables.
	Scope  string   `json:"scope"`
	Tables []string `json:"tables"`
	// checkRepository: percent of the stored data read back.
	Subset     int `json:"subset"`
	MinDiskPct int `json:"minDiskPct"`
	// applyBans: the addresses to block, with their remaining seconds.
	Bans []banEntry `json:"bans"`
	// hostServiceAction: the systemd unit acted on (with Action).
	Unit string `json:"unit"`
	// BuildCacheHours: build cache younger than this is kept by dockerCleanup.
	BuildCacheHours int `json:"buildCacheHours"`
	// diskClean: the kinds of things to delete.
	Items []string `json:"items"`
	// gitHostKeys: the SSH server of a Git host, read before a deploy key is used with it.
	GitHost string `json:"gitHost"`
	GitPort int    `json:"gitPort"`
	// restore: also makes the volume of a site the server does not have yet.
	Create bool `json:"create"`
	// mailBackup, mailRestore: the mailbox (its number and address in the panel), the messages wanted.
	Mailbox int      `json:"mailbox"`
	Address string   `json:"address"`
	Hashes  []string `json:"hashes"`
	// Transfer of a site between two Navirack servers (movesource.go, movedest.go).
	Move moveSpec `json:"move"`
	// checkDatabase, loadDatabase: an export sent from a browser, for a site already here.
	Load dbLoad `json:"load"`
}

const maxFile = 64 << 20

// contentMethods change what a site shows without going through its WordPress, which then cannot empty its page cache.
var contentMethods = map[string]bool{"restore": true, "restorePath": true, "wpUpdate": true, "wpRepairCore": true, "wpSetPluginActive": true, "wpConfigApply": true,
	"wpSearchReplace": true, "wpMaintenance": true, "syncEnvironment": true, "importSite": true, "installApp": true, "importDatabase": true, "loadDatabase": true,
	"movePull": true, "moveDatabase": true, "moveSettle": true,
	"fsWrite": true, "fsDelete": true, "fsRename": true, "restoreQuarantined": true, "quarantine": true}

func (a *Agent) dispatch(method string, raw json.RawMessage) (interface{}, error) {
	return a.dispatchWith(method, raw, nil)
}

// dispatchWith runs a call whose data may come apart from its arguments (upload.go).
func (a *Agent) dispatchWith(method string, raw json.RawMessage, body io.Reader) (interface{}, error) {
	res, err := a.dispatchCall(method, raw, body)
	if contentMethods[method] {
		var x struct {
			EnvSlug string `json:"envSlug"`
			SyncTo  envRef `json:"syncTo"`
		}
		if json.Unmarshal(raw, &x) == nil {
			a.forgetPages(x.EnvSlug)
			a.forgetPages(x.SyncTo.Slug)
		}
	}
	return res, err
}

func (a *Agent) dispatchCall(method string, raw json.RawMessage, body io.Reader) (interface{}, error) {
	switch method {
	case "termAllowed", "termOpen", "termOpenSite", "termIO", "termClose":
		return a.hostTerm(method, raw)
	case "panelUpdateInfo", "panelUpdateCheck", "panelUpdateStart", "panelUpdateRun":
		return a.panelUpdate(method, raw)
	case "siteProgress":
		var x struct {
			EnvSlug string `json:"envSlug"`
		}
		if err := json.Unmarshal(raw, &x); err != nil {
			return nil, fmt.Errorf("invalid arguments: %v", err)
		}
		return a.progress.get(x.EnvSlug), nil
	}
	var x Args
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &x); err != nil {
			return nil, fmt.Errorf("invalid arguments: %v", err)
		}
	}
	for _, s := range []string{x.EnvSlug, x.SyncFrom.Slug, x.SyncTo.Slug} {
		if err := a.ensureMigrated(s); err != nil {
			return nil, err
		}
	}
	if siteWrites[method] {
		defer a.sites.lock(x.EnvSlug, x.SyncFrom.Slug, x.SyncTo.Slug)()
		defer a.progress.end(x.EnvSlug)
	}
	vol := func() (string, error) { return a.volumePath(x.EnvSlug) }
	if body == nil {
		body = bytes.NewReader(x.Data)
	}
	switch method {
	case "createDatabase":
		return nil, a.createDatabase(x.Name, x.User, x.Password)
	case "moveDump":
		return a.moveDumpCall(x.EnvSlug, x.DBName, x.Kind, x.Action, x.Move.Dump)
	case "moveCerts":
		return a.moveCerts(x.EnvSlug, x.Domains, x.Taken)
	case "moveVolume":
		if err := checkSlug(x.EnvSlug); err != nil {
			return nil, err
		}
		return nil, a.ensureVolume(a.volumeName(x.EnvSlug), x.EnvSlug)
	case "movePull":
		if x.Move.Volume != "" {
			defer a.sites.lock(x.SvcSlug)()
			defer a.progress.end(x.SvcSlug)
		}
		return a.movePull(&x)
	case "moveDatabase":
		return a.moveDatabase(x.EnvSlug, x.Kind, x.DBName, x.DBUser, x.DBPassword, x.Move)
	case "moveSettle":
		return a.moveSettle(x.EnvSlug, x.Move)
	case "dropDatabase":
		return nil, a.dropDatabase(x.Name, x.User)
	case "backup":
		return a.backup(x.EnvSlug, x.DBName, x.Target)
	case "restore":
		return nil, a.restoreScoped(x.EnvSlug, x.SnapshotRef, x.DBName, x.DBUser, x.DBPassword, x.Target, restoreOpts{Scope: x.Scope, Tables: x.Tables, Create: x.Create})
	case "verifyBackup":
		return a.verifyBackup(x.EnvSlug, x.SnapshotRef, x.Database, x.Target)
	case "checkRepository":
		return a.checkRepository(x.Target, x.Subset)
	case "snapshotTables":
		return a.snapshotTables(x.SnapshotRef, x.Target)
	case "forget":
		return nil, a.forget(x.Refs, x.Target)
	case "checkTarget":
		if x.Target == nil {
			return nil, fmt.Errorf("target required")
		}
		return a.checkTarget(*x.Target), nil
	case "mailBackup":
		return a.mailBackup(x.Mailbox, x.Address, x.Target)
	case "mailRestore":
		return a.mailRestore(x.SnapshotRef, x.Hashes, x.Target)
	case "backupPanel":
		return a.backupPanel(x.Target)
	case "wpInventory":
		return a.wpInventory(x.EnvSlug)
	case "wpUpdate":
		return nil, a.wpUpdate(x.EnvSlug, x.Type, x.Slug, x.Version)
	case "wpRepairCore":
		return nil, a.wpRepairCore(x.EnvSlug)
	case "scanMalware":
		return a.scanMalware(x.EnvSlug)
	case "scanMalwareMany":
		return a.scanMalwareMany(x.EnvSlugs)
	case "securityTools":
		return a.securityTools()
	case "securityToolAction":
		return a.securityToolAction(x.Tool, x.Action)
	case "quarantine":
		return a.quarantine(x.EnvSlug, x.Path)
	case "restoreQuarantined":
		return nil, a.restoreQuarantined(x.EnvSlug, x.StorageRef, x.Path)
	case "healthCheck":
		return a.healthCheck(x.EnvSlug)
	case "fsList":
		v, err := vol()
		if err != nil {
			return nil, err
		}
		return fsList(v, x.Path)
	case "fsRead":
		v, err := vol()
		if err != nil {
			return nil, err
		}
		return fsRead(v, x.Path, maxFile)
	case "fsWrite":
		v, err := vol()
		if err != nil {
			return nil, err
		}
		return nil, fsWriteFrom(v, x.Path, body, a.cfg.SiteUID)
	case "fsMkdir":
		v, err := vol()
		if err != nil {
			return nil, err
		}
		return nil, fsMkdir(v, x.Path, a.cfg.SiteUID)
	case "fsRename":
		v, err := vol()
		if err != nil {
			return nil, err
		}
		return nil, fsRename(v, x.From, x.To)
	case "fsDelete":
		v, err := vol()
		if err != nil {
			return nil, err
		}
		return nil, fsDelete(v, x.Path)
	case "fsStat":
		v, err := vol()
		if err != nil {
			return nil, err
		}
		return fsStat(v, x.Path)
	case "exec":
		return a.execIn(x.EnvSlug, x.Command, x.TimeoutS)
	case "syncEnvironment":
		return nil, a.syncEnvironment(x.SyncFrom, x.SyncTo, x.Files, x.Database)
	case "wpSearchReplace":
		return a.wpSearchReplace(x.EnvSlug, x.From, x.To)
	case "usage":
		return a.usage(x.EnvSlug)
	case "dockerCleanup":
		return a.dockerCleanup(x.MinDiskPct, x.BuildCacheHours)
	case "diskUsage":
		return a.diskUsage(x.Kind)
	case "diskClean":
		return a.diskClean(x.Items)
	case "hostServices":
		return a.hostServices()
	case "hostServiceAction":
		return a.hostServiceAction(x.Unit, x.Action)
	case "validateHost":
		return a.validateHost()
	case "applyBans":
		return a.applyBans(x.Bans)
	case "webAuthFailures":
		t, err := time.Parse(time.RFC3339, x.Since)
		if err != nil {
			return nil, fmt.Errorf("invalid since")
		}
		return a.webAuthFailures(t)
	case "dockerVolumes":
		return a.dockerVolumes()
	case "dockerVolumeRemove":
		return nil, a.dockerVolumeRemove(x.Name)
	case "dumpDatabase":
		return a.dumpDatabase(x.DBName)
	case "claimDatabase":
		return a.claimDatabase(x.DBName, x.DBUser, x.DBPassword)
	case "importDatabase":
		return nil, a.importAs(x.DBName, x.DBUser, x.DBPassword, body)
	case "logs":
		return a.logs(x.EnvSlug, x.Kind, x.Lines)
	case "wpAvailableUpdates":
		return a.wpAvailableUpdates(x.EnvSlug)
	case "wpMaintenance":
		return a.wpMaintenance(x.EnvSlug, x.On)
	case "wpSetPluginActive":
		return nil, a.wpSetPluginActive(x.EnvSlug, x.Slug, x.Active)
	case "wpAdmins":
		return a.wpAdmins(x.EnvSlug)
	case "wpSetPassword":
		return nil, a.wpSetPassword(x.EnvSlug, x.Login, x.Password)
	case "wpConfigList":
		return a.wpConfigList(x.EnvSlug)
	case "wpConfigApply":
		return a.wpConfigApply(x.EnvSlug, x.Changes)
	case "wpConfigShuffleSalts":
		return nil, a.wpConfigShuffleSalts(x.EnvSlug)
	case "snapshotList":
		return a.snapshotList(x.SnapshotRef, x.Path, x.Target)
	case "restorePath":
		return nil, a.restorePath(x.EnvSlug, x.SnapshotRef, x.Path, x.Target)
	case "uploadStart":
		return nil, a.uploadStart(x.EnvSlug, x.UploadID, x.Size)
	case "uploadPiece":
		return a.uploadPiece(x.EnvSlug, x.UploadID, x.Offset, x.Data)
	case "uploadDrop":
		return nil, a.uploadDrop(x.EnvSlug, x.UploadID)
	case "checkDatabase":
		defer a.progress.end(x.EnvSlug)
		return a.checkDatabase(x.EnvSlug, x.Load)
	case "loadDatabase":
		return a.loadDatabase(x.EnvSlug, x.Load)
	case "importCheck":
		defer a.progress.end(x.EnvSlug)
		return nil, a.importCheck(x.EnvSlug, x.Import)
	case "importForget":
		if err := checkSlug(x.EnvSlug); err != nil {
			return nil, err
		}
		a.importForget(x.EnvSlug)
		return nil, nil
	case "importSite":
		return a.importSite(x.EnvSlug, x.Import)
	case "installApp":
		v, err := a.installApp(x.EnvSlug, x.Spec)
		return map[string]string{"version": v}, err
	case "systemStatus":
		return a.systemStatus()
	case "capacityStatus":
		return a.capacityStatus()
	case "capacityApply":
		return a.capacityApply(x.Capacity)
	case "hostInfo":
		return a.hostInfo()
	case "intrusions":
		return a.intrusions()
	case "hostAuthEvents":
		t, err := time.Parse(time.RFC3339, x.Since)
		if err != nil {
			return nil, fmt.Errorf("invalid since")
		}
		return a.hostAuthEvents(t)
	case "archiveLogs":
		return a.archiveLogs(x.Day)
	case "deleteArchives":
		return nil, a.deleteArchives(x.Names)
	case "unblock":
		return nil, a.unblock(x.DecisionID)
	// Native engine (NativeOrchestrator).
	case "gitHostKeys":
		return a.gitHostKeys(x.GitHost, x.GitPort)
	case "engineDeploy":
		return a.engineDeploy(x.EnvSlug, x.Engine)
	case "engineRollback":
		return a.engineRollback(x.EnvSlug, x.Image)
	case "engineJob":
		return a.engineJob(x.EnvSlug, x.JobID)
	case "engineCancel":
		return nil, a.engineCancel(x.EnvSlug, x.JobID)
	case "engineAction":
		return nil, a.engineAction(x.EnvSlug, x.Action)
	case "engineCert":
		return a.engineCert(x.EnvSlug, x.Certs)
	case "engineCertInfo":
		if err := checkSlug(x.EnvSlug); err != nil {
			return nil, err
		}
		return a.ownCerts(x.EnvSlug), nil
	case "engineRoutes":
		return a.engineRoutes(x.EnvSlug, x.Domains, x.Middlewares)
	case "engineStatus":
		return a.engineStatus(x.EnvSlug)
	case "engineDbCreate":
		return a.engineDbCreate(x.EnvSlug, x.Kind, x.Password, x.MemoryMb)
	case "engineDbRemove":
		return nil, a.engineDbRemove(x.EnvSlug, x.Kind)
	case "engineInfo":
		return a.engineInfo()
	// Services (services.go).
	case "engineSvcApply":
		return a.engineSvcApply(x.SvcSlug, x.Svc)
	case "engineSvcJob":
		if err := checkSvcSlug(x.SvcSlug); err != nil {
			return nil, err
		}
		return a.engineJob(x.SvcSlug, x.JobID)
	case "engineSvcAction":
		return nil, a.engineSvcAction(x.SvcSlug, x.Action)
	case "engineSvcStatus":
		return a.engineSvcStatus(x.SvcSlug)
	case "engineSvcDisk":
		return a.engineSvcDisk(x.SvcSlug)
	case "engineSvcVolumes":
		return a.engineSvcVolumes(x.SvcSlug)
	case "engineSvcRoutes":
		return a.engineSvcRoutes(x.SvcSlug, x.Domains, x.Middlewares)
	case "engineSvcLogs":
		return a.engineSvcLogs(x.SvcSlug, x.Container, x.Lines)
	case "engineSvcConnect":
		return nil, a.engineSvcConnect(x.SvcSlug, x.Connection, x.Connect)
	case "dbToolStart":
		return a.dbToolStart(x.Tool, x.Instance, x.Key)
	case "dbToolStop":
		return nil, a.dbToolStop(x.Tool, x.Instance)
	case "dbToolPull":
		return nil, a.dbToolPull(x.Tool)
	case "dbToolRemove":
		return nil, a.dbToolRemove(x.Tool)
	// Host firewall (firewall.go).
	case "firewallStatus":
		return a.firewallStatus()
	case "firewallApply":
		return a.firewallApply(x.Firewall, x.CallerIP, x.TimeoutS, x.TakeOver)
	case "firewallConfirm":
		return nil, a.firewallConfirm(x.Token)
	case "firewallRollback":
		return nil, a.firewallRollback()
	}
	return nil, fmt.Errorf("unknown method %q", method)
}
