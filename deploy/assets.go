package deploy

import "embed"

//go:embed install.sh mfstatus-agent.service mfstatus-agent.openrc mfstatus-agent.procd
var InstallFiles embed.FS
