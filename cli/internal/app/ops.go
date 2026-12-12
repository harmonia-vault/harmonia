package app

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	"github.com/harmonia-vault/harmonia/cli/internal/approval"
	hc "github.com/harmonia-vault/harmonia/cli/internal/crypto"
	"github.com/harmonia-vault/harmonia/cli/internal/vault"
)

var varName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

// ValidateName 校验变量名。
func ValidateName(name string) error {
	if !varName.MatchString(name) {
		return fmt.Errorf("变量名“%s”不合法：只能包含字母、数字和下划线，且不能以数字开头", name)
	}
	if strings.HasPrefix(strings.ToUpper(name), "__HARMONIA_") {
		return errors.New("以 __HARMONIA_ 开头的变量名为保留名称")
	}
	return nil
}

// Vault 按完整 ID 或名称查找可访问的变量库。
func (a *App) Vault(name string) (*api.Vault, error) {
	cache, err := a.Dir.Cache()
	if err != nil {
		return nil, err
	}
	return vault.Find(cache, name)
}

// MaxNoteLen 是备注的最大字符数（docs/protocol.md 第 1 节）。
const MaxNoteLen = 200

// NormalizeNote 去除备注首尾的空白并检查长度。
func NormalizeNote(note string) (string, error) {
	note = strings.TrimSpace(note)
	if utf8.RuneCountInString(note) > MaxNoteLen {
		return "", fmt.Errorf("备注最长 %d 个字，请缩短后重试", MaxNoteLen)
	}
	return note, nil
}

// VarChange 是对一个变量的修改：Value 或 Note 为 nil 时沿用原来的。
type VarChange struct {
	Value *string `json:"value"`
	Note  *string `json:"note"`
}

// 写入一个变量的结果。
const (
	Written   = "written"   // 已写入，并且回读校验一致
	Approved  = "approved"  // 已在手机上批准，由手机写入（没有开启本机解密的变量库，电脑上无法回读）
	Unchanged = "unchanged" // 和现有的值、备注相同，跳过
	Failed    = "failed"    // 失败，原因见 Err
)

// VarResult 是写入一个变量的结果。
type VarResult struct {
	Name   string
	Status string
	Err    error
}

// UnverifiedError 表示变量已经写入云端，但写入后的同步没有完成，没能回读校验。
type UnverifiedError struct{ Err error }

func (e *UnverifiedError) Error() string {
	return "已写入云端，但回读校验没有完成（" + e.Err.Error() + "）。稍后运行 harmonia sync 确认"
}

func (e *UnverifiedError) Unwrap() error { return e.Err }

// digest 是变量内容的 SHA-256，只用于在内存里比较写入的和回读的是否一致。
func digest(e hc.Entry) [2][32]byte {
	return [2][32]byte{sha256.Sum256([]byte(e.Value)), sha256.Sum256([]byte(e.Note))}
}

// SetVariables 把变量写入云端指定的变量库。先同步取得最新状态；skipSame 时跳过值和备注都没变的变量
// （导入时，重跑等于从断点继续）；写入后再同步一次，开启本机解密时从本机缓存解密回读核对 SHA-256。
// 返回每个变量的结果，按名称排序；回读前的同步失败时同时返回 *UnverifiedError。必须在线。
func (a *App) SetVariables(ctx context.Context, target string, changes map[string]VarChange, skipSame bool) ([]VarResult, error) {
	if err := a.Sync(ctx); err != nil {
		return nil, err
	}
	cache, err := a.Dir.Cache()
	if err != nil {
		return nil, err
	}
	v, err := vault.Find(cache, target)
	if err != nil {
		return nil, err
	}
	if err := vault.CheckWritable(v, nowMs()); err != nil {
		return nil, err
	}
	names := make([]string, 0, len(changes))
	for n := range changes {
		names = append(names, n)
	}
	sort.Strings(names)
	results := make([]VarResult, len(names))
	var key []byte
	var kv int
	var cur map[string]hc.Entry
	var bad []string
	if v.LocalDecrypt {
		if key, kv, err = vault.VaultKey(cache, a.Keys, v.ID); err == nil {
			cur, bad, err = vault.VaultEntries(cache, a.Keys, v.ID)
		}
		if err != nil {
			return nil, err
		}
	}
	var batchItems []BatchItem
	var batchIdx []int
	var remoteSet []approval.SetItem
	var remoteIdx []int
	for i, n := range names {
		results[i].Name = n
		fail := func(err error) { results[i].Status, results[i].Err = Failed, err }
		if err := ValidateName(n); err != nil {
			fail(err)
			continue
		}
		ch := changes[n]
		if !v.LocalDecrypt {
			item, err := remoteChange(v, n, ch)
			if err != nil {
				fail(err)
				continue
			}
			remoteSet = append(remoteSet, item)
			remoteIdx = append(remoteIdx, i)
			continue
		}
		e, exists := cur[n]
		if ch.Value == nil && !exists {
			if slices.Contains(bad, n) {
				fail(fmt.Errorf("变量 %s 无法解密，请同时给出它的值，重新写入", n))
			} else {
				fail(fmt.Errorf("变量 %s 不存在，请同时给出它的值", n))
			}
			continue
		}
		old := e
		if ch.Value != nil {
			e.Value = *ch.Value
		}
		if ch.Note != nil {
			if e.Note, err = NormalizeNote(*ch.Note); err != nil {
				fail(err)
				continue
			}
		}
		if len(e.Value) > hc.MaxValueLen {
			fail(fmt.Errorf("变量 %s 的值超过 64 KB", n))
			continue
		}
		if skipSame && exists && digest(old) == digest(e) {
			results[i].Status = Unchanged
			continue
		}
		batchItems = append(batchItems, BatchItem{Name: n, Entry: e})
		batchIdx = append(batchIdx, i)
	}
	want := map[int]hc.Entry{}
	if len(batchItems) > 0 {
		errs, err := WriteBatch(ctx, a.Client, v.ID, key, kv, batchItems)
		if err != nil {
			return nil, a.HandleRevoked(err)
		}
		for j, i := range batchIdx {
			if errs[j] != nil {
				results[i].Status, results[i].Err = Failed, fmt.Errorf("写入 %s 失败：%w", names[i], errs[j])
				continue
			}
			results[i].Status = Written
			want[i] = batchItems[j].Entry
		}
	}
	if len(remoteSet) > 0 {
		err := a.writeRemote(ctx, cache, remoteSet, nil)
		if errors.Is(err, ErrRevokedLocal) {
			return nil, err
		}
		for _, i := range remoteIdx {
			if err != nil {
				results[i].Status, results[i].Err = Failed, err
			} else {
				results[i].Status = Approved
			}
		}
	}
	if len(want) == 0 && len(remoteSet) == 0 {
		return results, nil
	}
	if err := a.Sync(ctx); err != nil {
		if errors.Is(err, ErrRevokedLocal) {
			return nil, err
		}
		return results, &UnverifiedError{err}
	}
	if len(want) == 0 {
		return results, nil
	}
	if cache, err = a.Dir.Cache(); err != nil {
		return results, &UnverifiedError{err}
	}
	got, _, err := vault.VaultEntries(cache, a.Keys, v.ID)
	if err != nil {
		return results, &UnverifiedError{err}
	}
	for i, w := range want {
		if g, ok := got[results[i].Name]; !ok || digest(g) != digest(w) {
			results[i].Status = Failed
			results[i].Err = fmt.Errorf("%s 已写入，但回读的内容和写入的不一致，可能另一台设备同时修改了它。运行 harmonia var list 查看", results[i].Name)
		}
	}
	return results, nil
}

// DeleteVariable 从变量库删除指定变量。
func (a *App) DeleteVariable(ctx context.Context, target, name string) error {
	if err := a.Sync(ctx); err != nil {
		return err
	}
	cache, err := a.Dir.Cache()
	if err != nil {
		return err
	}
	v, err := vault.Find(cache, target)
	if err != nil {
		return err
	}
	if err := vault.CheckWritable(v, nowMs()); err != nil {
		return err
	}
	if !vault.HasVar(v, name) {
		return fmt.Errorf("变量库“%s”里没有 %s，运行 harmonia var list --vault %s 查看", v.Name, name, vault.QuoteArg(v.Name))
	}
	if !v.LocalDecrypt {
		if err := a.writeRemote(ctx, cache, nil, []api.ApprovalItem{{VaultID: v.ID, Name: name}}); err != nil {
			return err
		}
	} else if err := a.Client.DeleteVariable(ctx, v.ID, name, hc.NewID()); err != nil {
		return a.HandleRevoked(err)
	}
	return a.Sync(ctx)
}

// Activate、Deactivate 与 Order 修改本机的激活状态和顺序：先同步取得最新授权，
// 提交到服务端（需要联网），再同步一次让 env.sh 生效。
func (a *App) Activate(ctx context.Context, nameOrID string) (*api.Vault, error) {
	return a.setActive(ctx, nameOrID, true)
}

func (a *App) Deactivate(ctx context.Context, nameOrID string) (*api.Vault, error) {
	return a.setActive(ctx, nameOrID, false)
}

func (a *App) setActive(ctx context.Context, nameOrID string, active bool) (*api.Vault, error) {
	if err := a.Sync(ctx); err != nil {
		return nil, err
	}
	v, err := a.Vault(nameOrID)
	if err != nil {
		return nil, err
	}
	return v, a.submitActivation(ctx, func(vaults []api.Vault) []api.Vault {
		for i := range vaults {
			if vaults[i].ID == v.ID {
				vaults[i].Active = active
			}
		}
		return vaults
	})
}

// Order 把给定的变量库按顺序移到最前面，其余变量库保持原有顺序。
func (a *App) Order(ctx context.Context, namesOrIDs []string) error {
	if err := a.Sync(ctx); err != nil {
		return err
	}
	first := make([]*api.Vault, 0, len(namesOrIDs))
	seen := map[string]bool{}
	for _, n := range namesOrIDs {
		v, err := a.Vault(n)
		if err != nil {
			return err
		}
		if seen[v.ID] {
			return fmt.Errorf("变量库“%s”重复出现", v.Name)
		}
		seen[v.ID] = true
		first = append(first, v)
	}
	return a.submitActivation(ctx, func(vaults []api.Vault) []api.Vault {
		out := make([]api.Vault, 0, len(vaults))
		for _, f := range first {
			for _, v := range vaults {
				if v.ID == f.ID {
					out = append(out, v)
				}
			}
		}
		for _, v := range vaults {
			if !seen[v.ID] {
				out = append(out, v)
			}
		}
		return out
	})
}

func (a *App) submitActivation(ctx context.Context, change func([]api.Vault) []api.Vault) error {
	cache, err := a.Dir.Cache()
	if err != nil {
		return err
	}
	vaults := change(vault.Ordered(cache))
	items := make([]api.ActivationItem, len(vaults))
	for i, v := range vaults {
		items[i] = api.ActivationItem{VaultID: v.ID, Active: v.Active}
	}
	if err := a.Client.SetActivation(ctx, items); err != nil {
		return a.HandleRevoked(err)
	}
	return a.Sync(ctx)
}

// SetOverride 为已存在的云端变量设置仅本机生效的值；value=nil 表示移除。
// 已无法访问的变量库留下的覆盖值在同步时自动删除（pruneOverridesLocked）。
func (a *App) SetOverride(vaultName, name string, value *string) (*api.Vault, error) {
	v, err := a.Vault(vaultName)
	if err != nil {
		return nil, err
	}
	if !vault.HasVar(v, name) && value != nil {
		return nil, fmt.Errorf("变量库“%s”中没有变量 %s。本机覆盖只能用于云端已有的变量", v.Name, name)
	}
	unlock, err := a.Dir.Lock()
	if err != nil {
		return nil, err
	}
	ov, err := a.Dir.Overrides()
	if err == nil {
		if value == nil {
			delete(ov[v.ID], name)
			if len(ov[v.ID]) == 0 {
				delete(ov, v.ID)
			}
		} else {
			if ov[v.ID] == nil {
				ov[v.ID] = map[string]string{}
			}
			ov[v.ID][name] = *value
		}
		err = a.Dir.SaveOverrides(ov)
	}
	unlock()
	if err != nil {
		return nil, err
	}
	_, err = a.RefreshEnvFile()
	return v, err
}

// ImportCandidates 返回当前进程环境中可以导入的变量（排除系统与 shell 自带的变量）。
func ImportCandidates() map[string]string {
	skip := map[string]bool{}
	for _, n := range strings.Fields(`PATH HOME USER LOGNAME SHELL PWD OLDPWD TERM TERM_PROGRAM TERM_PROGRAM_VERSION
		TERM_SESSION_ID LANG LANGUAGE TMPDIR SHLVL _ COLORTERM DISPLAY EDITOR VISUAL PAGER LESS MANPATH INFOPATH
		SSH_AUTH_SOCK SSH_CLIENT SSH_CONNECTION SSH_TTY XPC_FLAGS XPC_SERVICE_NAME __CF_USER_TEXT_ENCODING
		COMMAND_MODE HOSTNAME MAIL OSTYPE TZ HISTFILE HISTSIZE SAVEHIST PS1 PS2 PROMPT RPROMPT ZDOTDIR
		XDG_RUNTIME_DIR XDG_SESSION_ID XDG_SESSION_TYPE XDG_DATA_DIRS XDG_CONFIG_DIRS DBUS_SESSION_BUS_ADDRESS
		MOTD_SHOWN HARMONIA_HOME WT_SESSION WT_PROFILE_ID`) {
		skip[n] = true
	}
	out := map[string]string{}
	for _, kv := range os.Environ() {
		name, value, ok := strings.Cut(kv, "=")
		if !ok || skip[name] || strings.HasPrefix(name, "LC_") || strings.HasPrefix(name, "MISE_") ||
			strings.HasPrefix(name, "__") || ValidateName(name) != nil || systemVariable(name) {
			continue
		}
		out[name] = value
	}
	return out
}
