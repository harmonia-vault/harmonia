package vault

import (
	"errors"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	"github.com/harmonia-vault/harmonia/cli/internal/state"
)

// Merge 按顺序合并变量库：同名变量由排在前面的变量库提供；本地覆盖值先替换所在变量库中的值。
// 未授权、已到期或密钥解不开的变量库，以及解不开的变量被跳过，并在 skipped 中逐条说明原因和处理办法。
func Merge(c *state.Cache, k *state.DeviceKeys, ids []string, ov state.Overrides, remote Remote, nowMs int64) (map[string]string, []string) {
	out, skipped, _ := merge(c, k, VaultPicks(ids), ov, remote, nowMs, false)
	return out, skipped
}

// VaultPicks 把变量库 ID 转成取整个变量库的 Pick。
func VaultPicks(ids []string) []Pick {
	picks := make([]Pick, len(ids))
	for i, id := range ids {
		picks[i] = Pick{VaultID: id}
	}
	return picks
}

// Pick 是一项变量选择：整个变量库（Var 为空），或者变量库中的一个变量（Var 非空；As 非空时输出为 As）。
type Pick struct {
	VaultID string
	Var     string
	As      string
}

// ParsePick 解析 --vault 的一项：整串是变量库名称或完整 ID 时取整个变量库；否则按最后一个“:”
// 拆成变量库和变量名（变量名不含“:”），只取这个变量。
func ParsePick(c *state.Cache, item string) (Pick, error) {
	v, err := Find(c, item)
	if err == nil {
		return Pick{VaultID: v.ID}, nil
	}
	i := strings.LastIndex(item, ":")
	if i < 0 {
		return Pick{}, err
	}
	name := strings.TrimSpace(item[i+1:])
	if name == "" {
		return Pick{}, fmt.Errorf("“%s”缺少变量名，只取一个变量时写成 变量库:变量名", item)
	}
	v, err = Find(c, strings.TrimSpace(item[:i]))
	if err != nil {
		return Pick{}, err
	}
	return Pick{VaultID: v.ID, Var: name}, nil
}

// CheckPicks 在发起手机批准前做严格模式静态校验：检查所有指定的变量库是否有效、未到期，
// 以及明确点名的变量是否真实存在，避免配置有误时白跑一次手机批准。
func CheckPicks(c *state.Cache, picks []Pick, nowMs int64) error {
	for _, p := range picks {
		v := ByID(c, p.VaultID)
		if v == nil {
			return fmt.Errorf("找不到变量库 %s，请先同步", p.VaultID)
		}
		if Expired(*v, nowMs) {
			return fmt.Errorf("变量库“%s”的授权已到期，请在手机上续期", v.Name)
		}
		if p.Var != "" && !HasVar(v, p.Var) {
			return missingVar(c, v, p.Var)
		}
	}
	return nil
}

// Select 按 picks 的顺序合并：同名变量由排在前面的一项提供，规则同 Merge。picks 是用户或 harmonia.toml 明确指定的，
// 指定的变量库拿不到（授权到期、密钥解不开）、其中有变量解不开，或指定的变量不存在时返回错误，说明原因和处理办法。
// remote 是经手机批准取得的、没有开启本机解密的变量库的变量（见 Needed）。
func Select(c *state.Cache, k *state.DeviceKeys, picks []Pick, ov state.Overrides, remote Remote, nowMs int64) (map[string]string, []string, error) {
	return merge(c, k, picks, ov, remote, nowMs, true)
}

// Remote 是经手机批准取得的变量：变量库 ID → 变量名 → 值。
type Remote map[string]map[string]string

// Needed 列出按 picks 合并时，要经手机批准取得的变量：没有开启本机解密、没有到期的变量库里用到的变量，
// 有本机覆盖值的除外。
func Needed(c *state.Cache, picks []Pick, ov state.Overrides, nowMs int64) []api.ApprovalItem {
	var out []api.ApprovalItem
	seen := map[[2]string]bool{}
	add := func(v *api.Vault, name string) {
		key := [2]string{v.ID, name}
		if _, overridden := ov[v.ID][name]; overridden || seen[key] {
			return
		}
		seen[key] = true
		out = append(out, api.ApprovalItem{VaultID: v.ID, Name: name})
	}
	for _, p := range picks {
		v := ByID(c, p.VaultID)
		if v == nil || v.LocalDecrypt || Expired(*v, nowMs) {
			continue
		}
		for _, name := range v.Names {
			if p.Var == "" || p.Var == name {
				add(v, name)
			}
		}
	}
	return out
}

func merge(c *state.Cache, k *state.DeviceKeys, picks []Pick, ov state.Overrides, remote Remote, nowMs int64, strict bool) (map[string]string, []string, error) {
	var ids []string
	seen := map[string]bool{}
	for _, p := range picks {
		if !seen[p.VaultID] {
			seen[p.VaultID] = true
			ids = append(ids, p.VaultID)
		}
	}
	srcs, problems := sources(c, k, ids, ov, remote, nowMs)
	byID := map[string]source{}
	for _, src := range srcs {
		byID[src.vault.ID] = src
	}
	var skipped []string
	for _, id := range ids {
		if p, ok := problems[id]; ok {
			if strict {
				return nil, nil, errors.New(p)
			}
			skipped = append(skipped, p+"，已跳过")
		}
	}
	out := map[string]string{}
	add := func(name, val string) {
		if _, ok := out[name]; !ok {
			out[name] = val
		}
	}
	for _, p := range picks {
		src, ok := byID[p.VaultID]
		if !ok {
			continue
		}
		if p.Var == "" {
			for _, name := range src.broken {
				msg := brokenNote(src.vault, name)
				if strict {
					return nil, nil, errors.New(msg)
				}
				skipped = append(skipped, msg)
			}
			for name, val := range src.vals {
				add(name, val)
			}
			continue
		}
		val, ok := src.vals[p.Var]
		if !ok && slices.Contains(src.broken, p.Var) {
			return nil, nil, errors.New(brokenNote(src.vault, p.Var))
		}
		if !ok {
			return nil, nil, missingVar(c, src.vault, p.Var)
		}
		outName := p.Var
		if p.As != "" {
			outName = p.As
		}
		add(outName, val)
	}
	return out, skipped, nil
}

// QuoteArg 在面向用户的命令提示中安全格式化参数：含空白或引号时加上双引号，其余原样返回。
func QuoteArg(s string) string {
	if s == "" || strings.ContainsAny(s, " \t\n\r\"'") {
		return strconv.Quote(s)
	}
	return s
}

func brokenNote(v *api.Vault, name string) string {
	return fmt.Sprintf("变量库“%s”的变量 %s 无法解密，可以用 harmonia var rm %s %s 删除，或在管理设备上重新写入", v.Name, name, QuoteArg(v.Name), name)
}

// missingVar 说明指定的变量不在这个变量库里；能访问的其他变量库里有同名变量时一并指出。
func missingVar(c *state.Cache, v *api.Vault, name string) error {
	var others []string
	for _, other := range Ordered(c) {
		if other.ID != v.ID && HasVar(&other, name) {
			others = append(others, other.Name)
		}
	}
	if len(others) > 0 {
		return fmt.Errorf("变量库“%s”里没有变量 %s，“%s”里有，可以写成 --vault %s", v.Name, name, strings.Join(others, "”“"), QuoteArg(others[0]+":"+name))
	}
	return fmt.Errorf("变量库“%s”里没有变量 %s。运行 harmonia var list --vault %s 查看这个变量库的变量", v.Name, name, QuoteArg(v.Name))
}

// Conflict 表示一个变量同时出现在多个变量库中；Vaults 按顺序排列，第一个生效。
type Conflict struct {
	Name   string
	Vaults []string
}

// Conflicts 列出按 ids 顺序合并时，同名变量分别来自哪些变量库（名称）。只看变量名，已到期的变量库不算。
func Conflicts(c *state.Cache, ids []string, nowMs int64) []Conflict {
	by := map[string][]string{}
	for _, id := range ids {
		v := ByID(c, id)
		if v == nil || Expired(*v, nowMs) {
			continue
		}
		for _, name := range v.Names {
			by[name] = append(by[name], v.Name)
		}
	}
	var out []Conflict
	for name, vaults := range by {
		if len(vaults) > 1 {
			out = append(out, Conflict{Name: name, Vaults: vaults})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}
