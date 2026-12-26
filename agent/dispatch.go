package main

import (
	"encoding/json"
	"fmt"
	"time"
)

// Args are the named parameters of every method (the panel's Agent interface).
type Args struct {
	EnvSlug     string                       `json:"envSlug"`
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
	MemoryMb    int                          `json:"memoryMb"`
	Domains     []string                     `json:"domains"`
	Middlewares middlewares                  `json:"middlewares"`
	Certs       []certInput                  `json:"certs"`
	Capacity    capacitySettings             `json:"capacity"`
	Subset      int                          `json:"subset"`
	Create      bool                         `json:"create"`
	Tool        string                       `json:"tool"`
	Instance    string                       `json:"instance"`
	Key         string                       `json:"key"`
	SvcSlug     string                       `json:"svcSlug"`
	Svc         svcSpec                      `json:"svc"`
	Container   string                       `json:"container"`
	Connection  svcConnection                `json:"connection"`
	Connect     bool                         `json:"connect"`
}

const maxFile = 64 << 20

// contentMethods change what a site shows without going through its WordPress, which then cannot empty its page cache.
var contentMethods = map[string]bool{"restore": true, "restorePath": true, "wpUpdate": true, "wpRepairCore": true, "wpSetPluginActive": true, "wpConfigApply": true,
	"wpSearchReplace": true, "wpMaintenance": true, "syncEnvironment": true, "importSite": true, "installApp": true, "importDatabase": true,
	"fsWrite": true, "fsDelete": true, "fsRename": true, "restoreQuarantined": true, "quarantine": true}

func (a *Agent) dispatch(method string, raw json.RawMessage) (interface{}, error) {
	res, err := a.dispatchCall(method, raw)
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

func (a *Agent) dispatchCall(method string, raw json.RawMessage) (interface{}, error) {
	switch method {
	case "termAllowed", "termOpen", "termIO", "termClose":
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
	switch method {
	case "createDatabase":
		return nil, a.createDatabase(x.Name, x.User, x.Password)
	case "dropDatabase":
		return nil, a.dropDatabase(x.Name, x.User)
	case "backup":
		return a.backup(x.EnvSlug, x.DBName, x.Target)
	case "restore":
		return nil, a.restore(x.EnvSlug, x.SnapshotRef, x.DBName, x.DBUser, x.DBPassword, x.Create, x.Target)
	case "verifyBackup":
		return a.verifyBackup(x.EnvSlug, x.SnapshotRef, x.Database, x.Target)
	case "checkRepository":
		return a.checkRepository(x.Target, x.Subset)
	case "forget":
		return nil, a.forget(x.Refs, x.Target)
	case "checkTarget":
		if x.Target == nil {
			return nil, fmt.Errorf("target required")
		}
		return a.checkTarget(*x.Target), nil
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
		return nil, fsWrite(v, x.Path, x.Data, a.cfg.SiteUID)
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
	case "dumpDatabase":
		return a.dumpDatabase(x.DBName)
	case "claimDatabase":
		return a.claimDatabase(x.DBName, x.DBUser, x.DBPassword)
	case "importDatabase":
		return nil, a.importAs(x.DBName, x.DBUser, x.DBPassword, bytesReader(x.Data))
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
	}
	return nil, fmt.Errorf("unknown method %q", method)
}
