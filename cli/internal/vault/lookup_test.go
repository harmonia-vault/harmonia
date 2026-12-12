package vault

import (
	"testing"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	"github.com/harmonia-vault/harmonia/cli/internal/state"
)

func TestFindVaultByIDAndName(t *testing.T) {
	c := &state.Cache{Vaults: []api.Vault{
		{ID: "other", Name: "VaultID"},
		{ID: "VaultID", Name: "Production"},
	}}
	for input, wantID := range map[string]string{
		"VaultID": "VaultID", "production": "VaultID", " PRODUCTION ": "VaultID", "vaultid": "other",
	} {
		v, err := Find(c, input)
		if err != nil || v.ID != wantID {
			t.Fatalf("%q 应选择 %s：%+v %v", input, wantID, v, err)
		}
	}
	c.Vaults = c.Vaults[1:]
	c.Vaults[0].Name = "已改名"
	if v, err := Find(c, "VaultID"); err != nil || v.Name != "已改名" {
		t.Fatalf("改名后 ID 仍应有效：%+v %v", v, err)
	}
	for _, missing := range []string{"vaultid", "Production", "Vault"} {
		if _, err := Find(c, missing); err == nil {
			t.Errorf("不应匹配 ID 大小写变体、旧名称或不完整 ID：%s", missing)
		}
	}
}

func TestQuoteArg(t *testing.T) {
	cases := [][2]string{
		{"OpenAI", "OpenAI"},
		{"AGENT:OPENAI_API_KEY", "AGENT:OPENAI_API_KEY"},
		{"FlClash 构建", `"FlClash 构建"`},
		{"公司 JumpServer:TOKEN", `"公司 JumpServer:TOKEN"`},
		{`a"b`, `"a\"b"`},
		{"", `""`},
	}
	for _, tc := range cases {
		if got := QuoteArg(tc[0]); got != tc[1] {
			t.Errorf("QuoteArg(%q) = %q，期望 %q", tc[0], got, tc[1])
		}
	}
}
