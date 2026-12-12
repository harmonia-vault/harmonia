package vault

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	hc "github.com/harmonia-vault/harmonia/cli/internal/crypto"
	"github.com/harmonia-vault/harmonia/cli/internal/state"
)

func TestParseAndResolveConfig(t *testing.T) {
	cfg, err := ParseConfig(`
# 注释
vaults = [
  "ai",
  "proj-a", # 行尾注释
]

[vars]
LLM_KEY = "ai:OPENAI_API_KEY"
SHARED = 'proj-a:OVERRIDE_SHARED'
`)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Vaults) != 2 || cfg.Vaults[0] != "ai" || cfg.Vaults[1] != "proj-a" {
		t.Fatalf("vaults 解析不对：%v", cfg.Vaults)
	}
	if len(cfg.Vars) != 2 || cfg.Vars[0].Target != "LLM_KEY" || cfg.Vars[0].Ref != "ai:OPENAI_API_KEY" {
		t.Fatalf("vars 解析不对：%v", cfg.Vars)
	}

	f := newFixture(t)
	s := f.sync(t, 0, map[string]map[string]string{
		"ai":     {"OPENAI_API_KEY": "sk-1", "SHARED": "from-ai"},
		"proj-a": {"DB_URL": "pg://", "SHARED": "from-proj", "OVERRIDE_SHARED": "explicit"},
	})
	if err := Apply(f.cache, s, 0, hc.B64(f.root.Pub), f.dev.ID); err != nil {
		t.Fatal(err)
	}
	picks, err := ResolveConfig(f.cache, cfg)
	if err != nil {
		t.Fatal(err)
	}
	// [vars] 优先级高于 vaults；本机覆盖先替换原值再按 [vars] 改名输出。
	ov := state.Overrides{"ai": {"OPENAI_API_KEY": "sk-local"}}
	got, _, err := Select(f.cache, f.dev, picks, ov, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	if got["LLM_KEY"] != "sk-local" || got["SHARED"] != "explicit" || got["OPENAI_API_KEY"] != "sk-local" || got["DB_URL"] != "pg://" {
		t.Fatalf("合并结果不对：%v", got)
	}
}

func TestParseConfigRejectsPlaintextAndInvalid(t *testing.T) {
	cases := map[string]string{
		"空配置":   "# 只有注释\n",
		"明文值":   "[vars]\nAPI_KEY = \"sk-secret-plain\"\n",
		"未知分节":  "[other]\nA = \"v:A\"\n",
		"未知顶层项": "env = \"a\"\n",
		"重复变量":  "[vars]\nA = \"v:A\"\nA = \"v:B\"\n",
		"保留前缀":  "[vars]\n__HARMONIA_X = \"v:A\"\n",
		"缺少右括号": "vaults = [\"a\"\n",
	}
	for name, raw := range cases {
		if _, err := ParseConfig(raw); err == nil {
			t.Errorf("%s 应当报错", name)
		}
	}
	if _, err := ParseConfig("[vars]\nA = \"plain\"\n"); err == nil || !strings.Contains(err.Error(), "明文") {
		t.Fatalf("写入明文应明确提示：%v", err)
	}
}

func TestDiscoverConfigStopsAtHome(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	proj := filepath.Join(home, "work", "app")
	sub := filepath.Join(proj, "cmd", "srv")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	// root 下的 harmonia.toml 不应越过 home 被找到。
	if err := os.WriteFile(filepath.Join(root, ConfigFileName), []byte("vaults = [\"a\"]\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if p, err := DiscoverConfig(sub, home); err != nil || p != "" {
		t.Fatalf("不应越过 home 找到上级配置：%q %v", p, err)
	}
	want := filepath.Join(proj, ConfigFileName)
	if err := os.WriteFile(want, []byte("vaults = [\"a\"]\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if p, err := DiscoverConfig(sub, home); err != nil || p != want {
		t.Fatalf("应找到最近的项目配置：%q %v", p, err)
	}
}
