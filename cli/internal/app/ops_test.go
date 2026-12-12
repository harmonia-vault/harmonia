package app

import (
	"testing"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	"github.com/harmonia-vault/harmonia/cli/internal/state"
)

// 授权被撤销或变量库被删除后，同步时删除它留下的覆盖值；仍能访问的变量库（包括授权到期的）保留。
func TestPruneOverridesOfInaccessibleVaults(t *testing.T) {
	t.Setenv("HARMONIA_HOME", t.TempDir())
	d, err := state.Open()
	if err != nil {
		t.Fatal(err)
	}
	if err := d.SaveOverrides(state.Overrides{"v-gone": {"A": "1"}, "v-kept": {"B": "2"}}); err != nil {
		t.Fatal(err)
	}
	a := &App{Dir: d}
	cache := &state.Cache{Vaults: []api.Vault{{ID: "v-kept", Name: "开发", ExpiresAt: 1}}}
	if err := a.pruneOverridesLocked(cache); err != nil {
		t.Fatal(err)
	}
	ov, err := d.Overrides()
	if err != nil {
		t.Fatal(err)
	}
	if len(ov) != 1 || ov["v-kept"]["B"] != "2" {
		t.Fatalf("覆盖值不对：%v", ov)
	}
	if err := d.SaveCache(cache); err != nil {
		t.Fatal(err)
	}
	if _, err := a.SetOverride("v-gone", "A", nil); err == nil {
		t.Fatal("已撤销授权的变量库不应再能设置本机覆盖")
	}
}
