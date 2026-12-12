package app

import (
	"fmt"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	"github.com/harmonia-vault/harmonia/cli/internal/state"
	"github.com/harmonia-vault/harmonia/cli/internal/vault"
)

// Shadowing 检查不带 --vault 的 harmonia exec 能不能拿到刚写入的变量：变量库没有启用、有本机覆盖值、
// 被排在前面的变量库的同名变量遮住时，各返回一句提示和处理办法。
func (a *App) Shadowing(target, name string) ([]string, error) {
	cache, err := a.Dir.Cache()
	if err != nil {
		return nil, err
	}
	v, err := vault.Find(cache, target)
	if err != nil {
		return nil, err
	}
	ov, err := a.Dir.Overrides()
	if err != nil {
		return nil, err
	}
	return shadowNotes(cache, ov, *v, name), nil
}

func shadowNotes(cache *state.Cache, ov state.Overrides, v api.Vault, name string) []string {
	if !v.Active {
		return []string{fmt.Sprintf("变量库“%s”没有启用，不带 --vault 的 harmonia exec 拿不到 %s。运行 harmonia vault activate %s 启用，或用 harmonia exec --vault %s 指定它", v.Name, name, v.ID, v.ID)}
	}
	var notes []string
	if _, ok := ov[v.ID][name]; ok {
		notes = append(notes, fmt.Sprintf("这台设备为变量库“%s”的 %s 设置了本机覆盖值，harmonia exec 拿到的是覆盖值。运行 harmonia override rm %s %s 移除", v.Name, name, v.ID, name))
	}
	now := nowMs()
	for _, other := range vault.Ordered(cache) {
		if other.ID == v.ID {
			break
		}
		if !other.Active || vault.Expired(other, now) {
			continue
		}
		if vault.HasVar(&other, name) {
			notes = append(notes, fmt.Sprintf("排在前面的变量库“%s”也有 %s，不带 --vault 的 harmonia exec 拿到的是“%s”中的值。运行 harmonia vault order %s 把“%s”移到最前面", other.Name, name, other.Name, v.ID, v.Name))
			break
		}
	}
	return notes
}
