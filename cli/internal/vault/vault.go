// Package vault 把同步结果写入本机缓存，并计算最终生效的环境变量。
package vault

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	hc "github.com/harmonia-vault/harmonia/cli/internal/crypto"
	"github.com/harmonia-vault/harmonia/cli/internal/state"
)

// Apply 合并一次同步响应。since=0 表示全量。
func Apply(c *state.Cache, s *api.Sync, since int64, rootPub string, deviceID string) error {
	root, err := hc.UnB64(rootPub)
	if err != nil {
		return errors.New("本机记录的账号公钥已损坏")
	}
	for _, e := range s.Envelopes {
		sealed, err1 := hc.UnB64(e.Sealed)
		sig, err2 := hc.UnB64(e.Sig)
		kv, err3 := strconv.Atoi(e.KeyVersion)
		if err1 != nil || err2 != nil || err3 != nil || !hc.Verify(root, hc.EnvelopeMsg(e.VaultID, kv, deviceID, sealed), sig) {
			return errors.New("服务器下发的变量库密钥签名无效，已停止同步。请确认服务器地址是否正确")
		}
	}
	var managers []api.ManagerKey
	for _, m := range s.Managers {
		cert, err := hc.UnB64(m.Cert)
		if err != nil || !hc.Verify(root, hc.DeviceCertMsg(m.ID, "manager", m.SignPub, m.BoxPub), cert) {
			return errors.New("服务器下发的管理设备证书无效，已停止同步。请确认服务器地址是否正确")
		}
		managers = append(managers, m)
	}
	// Variables 按变量库保存；只保存能在本机解密的变量库。
	localVisible := map[string]bool{}
	for _, v := range s.Vaults {
		if v.LocalDecrypt {
			localVisible[v.ID] = true
		}
	}
	if since == 0 || s.Full {
		c.Variables = map[string]map[string]state.CachedVar{}
	}
	for id := range c.Variables {
		if !localVisible[id] {
			delete(c.Variables, id)
		}
	}
	for _, v := range s.Variables {
		if !localVisible[v.VaultID] {
			continue
		}
		m := c.Variables[v.VaultID]
		if m == nil {
			m = map[string]state.CachedVar{}
			c.Variables[v.VaultID] = m
		}
		if v.Deleted {
			delete(m, v.Name)
			continue
		}
		kv, _ := strconv.Atoi(v.KeyVersion)
		m[v.Name] = state.CachedVar{Value: v.Value, KeyVersion: kv}
	}
	c.Vaults = s.Vaults
	c.Envelopes = s.Envelopes
	c.Managers = managers
	c.Seq = s.Seq
	return nil
}

// Find 先按完整 ID 精确匹配，再按名称（不区分大小写）查找可访问的变量库。
func Find(c *state.Cache, name string) (*api.Vault, error) {
	name = strings.TrimSpace(name)
	if v := ByID(c, name); v != nil {
		return v, nil
	}
	var match []api.Vault
	for _, v := range c.Vaults {
		if strings.EqualFold(v.Name, name) {
			match = append(match, v)
		}
	}
	switch len(match) {
	case 1:
		return &match[0], nil
	case 0:
		return nil, notFound(c, name)
	default:
		return nil, fmt.Errorf("有多个名为“%s”的变量库，请在管理设备上给其中一个改名，或改用变量库 ID", name)
	}
}

// notFound 说明变量库为什么找不到：列出这台设备能访问的变量库，并说明没被授权时怎么办。
func notFound(c *state.Cache, name string) error {
	if len(c.Vaults) == 0 {
		return fmt.Errorf("找不到变量库“%s”：这台设备还没有任何变量库的访问权限。请在管理设备上为这台设备授权", name)
	}
	var names []string
	for _, v := range Ordered(c) {
		names = append(names, "“"+v.Name+"”")
	}
	return fmt.Errorf("找不到变量库“%s”。这台设备能访问的变量库：%s。名字没写错的话，需要在管理设备上为这台设备授权这个变量库", name, strings.Join(names, "、"))
}

// Expired 判断授权是否已到期（离线时同样生效）。
func Expired(v api.Vault, nowMs int64) bool { return v.ExpiresAt != 0 && v.ExpiresAt <= nowMs }

// VaultKey 解开某个变量库的库钥。
func VaultKey(c *state.Cache, k *state.DeviceKeys, vaultID string) ([]byte, int, error) {
	for _, e := range c.Envelopes {
		if e.VaultID != vaultID {
			continue
		}
		sealed, err := hc.UnB64(e.Sealed)
		if err != nil {
			return nil, 0, err
		}
		key, err := k.Box.Open(sealed)
		if err != nil || len(key) != 32 {
			return nil, 0, errors.New("无法解开变量库的密钥，请在管理设备上重新授权这台设备")
		}
		kv, _ := strconv.Atoi(e.KeyVersion)
		return key, kv, nil
	}
	return nil, 0, errors.New("这台设备没有这个变量库的密钥，请在管理设备上重新授权这台设备")
}

// VaultEntries 解密本机缓存里某个变量库的变量。只包含这台设备能在本机解密的变量。
func VaultEntries(c *state.Cache, k *state.DeviceKeys, vaultID string) (map[string]hc.Entry, []string, error) {
	key, _, err := VaultKey(c, k, vaultID)
	if err != nil {
		return nil, nil, err
	}
	out := map[string]hc.Entry{}
	var broken []string
	for name, v := range c.Variables[vaultID] {
		e, err := hc.DecryptVar(key, vaultID, v.KeyVersion, name, v.Value)
		if err != nil {
			broken = append(broken, name)
			continue
		}
		out[name] = e
	}
	sort.Strings(broken)
	return out, broken, nil
}

// ErrNeedApproval 说明这个变量库没有开启本机解密，变量值要经手机批准才能拿到。
type ErrNeedApproval struct{ Vault string }

func (e *ErrNeedApproval) Error() string {
	return fmt.Sprintf("变量库“%s”的变量要在手机上批准后才能使用，harmonia exec、export 会自动请求", e.Vault)
}

// Entries 解密一个变量库的全部变量（值和备注）。解不开的变量不放进结果，
// 名称按顺序列在 broken 里，它们仍然可以删除或重新写入。
func Entries(c *state.Cache, k *state.DeviceKeys, vaultID string) (map[string]hc.Entry, []string, error) {
	v := ByID(c, vaultID)
	if v == nil {
		return nil, nil, errors.New("这个变量库已不可访问，授权可能已被撤销。运行 harmonia sync 后再试")
	}
	if !v.LocalDecrypt {
		return nil, nil, &ErrNeedApproval{Vault: v.Name}
	}
	return VaultEntries(c, k, vaultID)
}

// Values 解密一个变量库的全部变量的值；解不开的变量不放进结果，名称列在 broken 里，其余照常使用。
func Values(c *state.Cache, k *state.DeviceKeys, vaultID string) (map[string]string, []string, error) {
	entries, broken, err := Entries(c, k, vaultID)
	if err != nil {
		return nil, nil, err
	}
	out := make(map[string]string, len(entries))
	for name, e := range entries {
		out[name] = e.Value
	}
	return out, broken, nil
}

// ByID 按完整 ID 查找变量库，找不到时返回 nil。
func ByID(c *state.Cache, vaultID string) *api.Vault {
	for i := range c.Vaults {
		if c.Vaults[i].ID == vaultID {
			return &c.Vaults[i]
		}
	}
	return nil
}

// HasVar 判断变量库里有没有这个名字的变量。
func HasVar(v *api.Vault, name string) bool { return slices.Contains(v.Names, name) }

// Ordered 返回按顺序排列的变量库副本（靠前的提供同名变量）。
func Ordered(c *state.Cache) []api.Vault {
	vaults := append([]api.Vault(nil), c.Vaults...)
	sort.SliceStable(vaults, func(i, j int) bool { return vaults[i].Position < vaults[j].Position })
	return vaults
}

// ActiveIDs 返回激活的变量库，按顺序排列。
func ActiveIDs(c *state.Cache) []string {
	var ids []string
	for _, v := range Ordered(c) {
		if v.Active {
			ids = append(ids, v.ID)
		}
	}
	return ids
}

type source struct {
	vault  *api.Vault
	vals   map[string]string
	broken []string
}

// Unavailable 说明这个变量库为什么拿不到变量（授权到期、密钥解不开），以及怎么处理；能用时返回空。
func Unavailable(c *state.Cache, k *state.DeviceKeys, v api.Vault, nowMs int64) string {
	if Expired(v, nowMs) {
		return fmt.Sprintf("这台设备对变量库“%s”的授权已于 %s 到期，请在管理设备上重新授权", v.Name, time.UnixMilli(v.ExpiresAt).Format("2006-01-02 15:04"))
	}
	if !v.LocalDecrypt {
		return (&ErrNeedApproval{Vault: v.Name}).Error()
	}
	if _, _, err := VaultKey(c, k, v.ID); err != nil {
		return fmt.Sprintf("变量库“%s”：%v", v.Name, err)
	}
	return ""
}

// sources 按 ids 顺序解出各变量库的变量（已套用本地覆盖）；拿不到的变量库不放进结果，原因记在 problems 里。
// 没有开启本机解密的变量库用 remote 里经手机批准取得的值。
func sources(c *state.Cache, k *state.DeviceKeys, ids []string, ov state.Overrides, remote Remote, nowMs int64) ([]source, map[string]string) {
	problems := map[string]string{}
	var out []source
	for _, id := range ids {
		v := ByID(c, id)
		if v == nil {
			problems[id] = fmt.Sprintf("变量库 %s 已不可访问（授权可能已被撤销）", id)
			continue
		}
		var vals map[string]string
		var broken []string
		got, fromRemote := remote[id]
		if fromRemote && !v.LocalDecrypt && !Expired(*v, nowMs) {
			vals = maps.Clone(got)
		} else if p := Unavailable(c, k, *v, nowMs); p != "" {
			problems[id] = p
			continue
		} else {
			var err error
			if vals, broken, err = Values(c, k, id); err != nil {
				problems[id] = fmt.Sprintf("变量库“%s”：%v", v.Name, err)
				continue
			}
		}
		// 有本机覆盖值的变量不会向手机请求，所以经手机批准的变量库按变量名套用。
		for name, val := range ov[id] {
			if _, ok := vals[name]; ok || (fromRemote && HasVar(v, name)) {
				vals[name] = val
			}
		}
		out = append(out, source{vault: v, vals: vals, broken: broken})
	}
	return out, problems
}

// ShellVars 合并所有已激活且允许本机解密的变量库，用于 Shell 集成与 Windows 用户环境变量（设计文档 17.6）。
// 没有开启本机解密的变量库跳过，不报错。
func ShellVars(c *state.Cache, k *state.DeviceKeys, ov state.Overrides, nowMs int64) (map[string]string, []string) {
	var ids []string
	for _, v := range Ordered(c) {
		if v.Active && v.LocalDecrypt && !Expired(v, nowMs) {
			ids = append(ids, v.ID)
		}
	}
	return Merge(c, k, ids, ov, nil, nowMs)
}

// Known 返回这台设备能访问的每个变量库给各变量的值（含本机覆盖），用于在 --vault 或 harmonia.toml 模式下
// 从子进程环境里剔除 Shell 集成写入的其他变量库的变量。
func Known(c *state.Cache, k *state.DeviceKeys, ov state.Overrides) map[string]map[string]bool {
	out := map[string]map[string]bool{}
	add := func(name, val string) {
		if out[name] == nil {
			out[name] = map[string]bool{}
		}
		out[name][val] = true
	}
	for _, v := range c.Vaults {
		if v.LocalDecrypt {
			if vals, _, err := Values(c, k, v.ID); err == nil {
				for name, val := range vals {
					add(name, val)
				}
			}
		}
		for name, val := range ov[v.ID] {
			add(name, val)
		}
	}
	return out
}
