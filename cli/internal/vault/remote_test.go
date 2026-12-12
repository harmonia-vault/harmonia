package vault

import (
	"testing"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	hc "github.com/harmonia-vault/harmonia/cli/internal/crypto"
	"github.com/harmonia-vault/harmonia/cli/internal/state"
)

// approvalFixture：local 可以在本机解密；remote 没有开启本机解密。
func approvalFixture(t *testing.T) *fixture {
	f := newFixture(t)
	s := f.sync(t, 0, map[string]map[string]string{"local": {"A": "local-a", "K": "local-k"}})
	s.Vaults[0].Position = 1
	s.Vaults[0].Active = true
	s.Vaults = append(s.Vaults, api.Vault{
		ID: "remote", Name: "远程", KeyVersion: "1", Role: "rw", Active: true, Position: 0,
		Names: []string{"TOKEN", "K", "RO"},
	})
	if err := Apply(f.cache, s, 0, hc.B64(f.root.Pub), f.dev.ID); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestNeededAndRemoteMerge(t *testing.T) {
	f := approvalFixture(t)
	ov := state.Overrides{"remote": {"RO": "local-ro"}}
	ids := ActiveIDs(f.cache)
	items := Needed(f.cache, VaultPicks(ids), ov, 0)
	if len(items) != 2 || items[0].Name != "TOKEN" || items[1].Name != "K" {
		t.Fatalf("有本机覆盖值的变量不请求：%+v", items)
	}
	if got := Needed(f.cache, []Pick{{VaultID: "remote", Var: "K"}, {VaultID: "local"}}, nil, 0); len(got) != 1 || got[0].Name != "K" {
		t.Fatalf("只取一个变量时只请求它：%+v", got)
	}
	// 没有批准结果时跳过这个变量库并说明原因；有结果时远程变量库排在前面，提供同名变量。
	vars, skipped := Merge(f.cache, f.dev, ids, ov, nil, 0)
	if len(skipped) != 1 || vars["K"] != "local-k" {
		t.Fatalf("%v %v", vars, skipped)
	}
	remote := Remote{"remote": {"TOKEN": "tok", "K": "remote-k"}}
	vars, skipped = Merge(f.cache, f.dev, ids, ov, remote, 0)
	if len(skipped) != 0 || vars["K"] != "remote-k" || vars["TOKEN"] != "tok" || vars["RO"] != "local-ro" || vars["A"] != "local-a" {
		t.Fatalf("%v %v", vars, skipped)
	}
	got, _, err := Select(f.cache, f.dev, []Pick{{VaultID: "remote", Var: "TOKEN", As: "LLM_TOKEN"}}, nil, remote, 0)
	if err != nil || len(got) != 1 || got["LLM_TOKEN"] != "tok" {
		t.Fatalf("Select 支持改名映射：%v %v", got, err)
	}
	// 到期的变量库不请求。
	f.cache.Vaults[1].ExpiresAt = 5
	if got := Needed(f.cache, VaultPicks(ids), nil, 10); len(got) != 0 {
		t.Fatalf("%+v", got)
	}
	// 冲突只看变量名，远程变量库也算。
	f.cache.Vaults[1].ExpiresAt = 0
	if cs := Conflicts(f.cache, ids, 0); len(cs) != 1 || cs[0].Name != "K" || cs[0].Vaults[0] != "远程" {
		t.Fatalf("%+v", cs)
	}
}
