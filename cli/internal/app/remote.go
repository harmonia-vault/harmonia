package app

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	"github.com/harmonia-vault/harmonia/cli/internal/approval"
	hc "github.com/harmonia-vault/harmonia/cli/internal/crypto"
	"github.com/harmonia-vault/harmonia/cli/internal/keeper"
	"github.com/harmonia-vault/harmonia/cli/internal/state"
	"github.com/harmonia-vault/harmonia/cli/internal/vault"
)

// requester 以这台设备的身份发起批准请求；command 是要运行的命令，和当前目录一起显示在手机上。
func (a *App) requester(command []string) (*approval.Requester, error) {
	root, err := hc.UnB64(a.Config.RootPub)
	if err != nil {
		return nil, fmt.Errorf("本机记录的账号公钥已损坏")
	}
	cwd, _ := os.Getwd()
	return &approval.Requester{
		Server:  a.Client,
		Keys:    a.Keys,
		RootPub: root,
		Command: command,
		Cwd:     cwd,
		Out:     os.Stderr,
		Now:     time.Now,
	}, nil
}

// ResolveOptions 控制 exec / export 选择哪些变量（设计文档 20.2）。
type ResolveOptions struct {
	Items      []string // --vault 指定的项
	ConfigPath string   // --config 指定的声明文件
	All        bool     // --all 强制忽略 harmonia.toml，使用已启用的全部变量库
	Command    []string // 要运行的命令（用于手机批准页显示）
}

// ResolveResult 包含合并后的变量、被跳过的提示、是否处于隔离模式（--vault 或 harmonia.toml），
// 以及实际命中的 harmonia.toml 路径（为空表示未用声明文件）。
type ResolveResult struct {
	Vars       map[string]string
	Skipped    []string
	Isolated   bool
	ConfigPath string
}

// Resolve 计算要交给命令或导出的变量：
// 优先级：--vault > --all > --config > 当前目录向上查找的 harmonia.toml > 已启用的全部变量库。
// 没有开启本机解密的变量库，先向保管进程要这次用到的变量，缺的合成一个请求发给手机批准。
func (a *App) Resolve(ctx context.Context, opts ResolveOptions) (*ResolveResult, error) {
	cache, err := a.Dir.Cache()
	if err != nil {
		return nil, err
	}
	ov, err := a.Dir.Overrides()
	if err != nil {
		return nil, err
	}
	var picks []vault.Pick
	strict := false
	usedConfig := ""
	switch {
	case len(opts.Items) > 0:
		strict = true
		for _, item := range opts.Items {
			p, err := vault.ParsePick(cache, item)
			if err != nil {
				return nil, err
			}
			picks = append(picks, p)
		}
	case opts.All:
		picks = vault.VaultPicks(vault.ActiveIDs(cache))
	case opts.ConfigPath != "":
		strict = true
		cfg, err := vault.LoadConfig(opts.ConfigPath)
		if err != nil {
			return nil, err
		}
		if picks, err = vault.ResolveConfig(cache, cfg); err != nil {
			return nil, err
		}
		usedConfig = cfg.Path
	default:
		if path := DiscoverProjectConfig(); path != "" {
			strict = true
			cfg, err := vault.LoadConfig(path)
			if err != nil {
				return nil, err
			}
			if picks, err = vault.ResolveConfig(cache, cfg); err != nil {
				return nil, err
			}
			usedConfig = cfg.Path
		} else {
			picks = vault.VaultPicks(vault.ActiveIDs(cache))
		}
	}
	if strict {
		if err := vault.CheckPicks(cache, picks, nowMs()); err != nil {
			return nil, err
		}
	}
	remote, err := a.remote(ctx, cache, picks, ov, opts.Command)
	if err != nil {
		return nil, err
	}
	if strict {
		vars, skipped, err := vault.Select(cache, a.Keys, picks, ov, remote, nowMs())
		if err != nil {
			return nil, err
		}
		return &ResolveResult{Vars: vars, Skipped: skipped, Isolated: true, ConfigPath: usedConfig}, nil
	}
	vars, skipped := vault.Merge(cache, a.Keys, vault.ActiveIDs(cache), ov, remote, nowMs())
	return &ResolveResult{Vars: vars, Skipped: skipped}, nil
}

// DiscoverProjectConfig 从当前工作目录向上查找最近的 harmonia.toml（不超过用户主目录）。
func DiscoverProjectConfig() string {
	cwd, err := os.Getwd()
	if err != nil {
		return ""
	}
	home, _ := os.UserHomeDir()
	p, _ := vault.DiscoverConfig(cwd, home)
	return p
}

// remote 取得 picks 中要经手机批准的变量。
func (a *App) remote(ctx context.Context, cache *state.Cache, picks []vault.Pick, ov state.Overrides, command []string) (vault.Remote, error) {
	out := vault.Remote{}
	for _, p := range picks {
		if v := vault.ByID(cache, p.VaultID); v != nil && !v.LocalDecrypt && !vault.Expired(*v, nowMs()) {
			out[v.ID] = map[string]string{}
		}
	}
	items := vault.Needed(cache, picks, ov, nowMs())
	if len(items) == 0 {
		return out, nil
	}
	// 保管进程出了问题时照常向手机请求。
	held, _ := keeper.Get(a.Dir.Path, items)
	have := map[[2]string]bool{}
	for _, v := range held {
		out[v.VaultID][v.Name] = v.Value
		have[[2]string{v.VaultID, v.Name}] = true
	}
	var missing []api.ApprovalItem
	for _, it := range items {
		if !have[[2]string{it.VaultID, it.Name}] {
			missing = append(missing, it)
		}
	}
	if len(missing) == 0 {
		return out, nil
	}
	r, err := a.requester(command)
	if err != nil {
		return nil, err
	}
	g, err := r.Read(ctx, missing)
	if err != nil {
		return nil, a.HandleRevoked(err)
	}
	vals := make([]keeper.Value, len(g.Values))
	for i, v := range g.Values {
		if out[v.VaultID] == nil {
			out[v.VaultID] = map[string]string{}
		}
		out[v.VaultID][v.Name] = v.Plain.Value
		vals[i] = keeper.Value{VaultID: v.VaultID, Name: v.Name, Value: v.Plain.Value}
	}
	if g.Scope != approval.ScopeOnce {
		bin, err := os.Executable()
		if err == nil {
			err = keeper.Put(a.Dir.Path, bin, keeper.Auth{ID: g.RequestID, Scope: g.Scope, ExpiresAt: g.ExpiresAt, Values: vals})
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "harmonia：没能在后台保存批准的变量（%v），下次使用时需要重新批准。\n", err)
		}
	}
	return out, nil
}

// Authorizations 是这台电脑上正在生效的临时解锁：保管进程持有的，以及服务端还记着、但保管进程没有持有的
// （例如断网时关机，没能通知到服务器）。后一种在服务端结束。离线时只列出保管进程持有的。
func (a *App) Authorizations(ctx context.Context) ([]keeper.Auth, error) {
	held, err := keeper.List(a.Dir.Path)
	if err != nil {
		return nil, err
	}
	if len(held) == 0 {
		_ = a.Client.EndAllAuthorizations(ctx, "")
		return nil, nil
	}
	list, err := a.Client.Authorizations(ctx)
	if err != nil {
		return held, nil
	}
	kept := map[string]bool{}
	for _, h := range held {
		kept[h.ID] = true
	}
	for _, s := range list {
		if !kept[s.ID] {
			_ = a.Client.EndAuthorization(ctx, s.ID)
		}
	}
	return held, nil
}

// Lock 结束这台电脑上的全部临时解锁，返回结束的数量。
func (a *App) Lock(ctx context.Context) (int, error) {
	ended, err := keeper.Lock(a.Dir.Path)
	if err != nil {
		return 0, err
	}
	n := len(ended)
	// 保管进程没有在运行、但服务端还记着的临时解锁也一并结束。
	if list, err := a.Client.Authorizations(ctx); err == nil {
		if len(list) > 0 {
			if a.Client.EndAllAuthorizations(ctx, "") == nil {
				for _, s := range list {
					seen := false
					for _, id := range ended {
						if id == s.ID {
							seen = true
							break
						}
					}
					if !seen {
						n++
					}
				}
			}
		}
	}
	return n, nil
}

// ServeKeeper 运行保管进程（harmonia keeper，由 CLI 在需要时启动）。
func (a *App) ServeKeeper(ctx context.Context, logf func(string, ...any)) error {
	return keeper.Serve(ctx, a.Dir.Path, keeper.Hooks{
		Listen:         a.Client.Listen,
		End:            a.Client.EndAuthorization,
		Authorizations: a.Client.Authorizations,
		Logf:           logf,
	})
}

// remoteChange 把对一个变量的修改转成写入请求的一项：电脑上没有库钥，读不到原来的值，
// 所以只修改备注时值沿用原值，由手机合并；新增变量必须给出值。
func remoteChange(v *api.Vault, name string, ch VarChange) (approval.SetItem, error) {
	plain := map[string]string{}
	if ch.Value != nil {
		if len(*ch.Value) > hc.MaxValueLen {
			return approval.SetItem{}, fmt.Errorf("变量 %s 的值超过 64 KB", name)
		}
		plain["value"] = *ch.Value
	} else if !vault.HasVar(v, name) {
		return approval.SetItem{}, fmt.Errorf("变量 %s 不存在，请同时给出它的值", name)
	}
	if ch.Note != nil {
		note, err := NormalizeNote(*ch.Note)
		if err != nil {
			return approval.SetItem{}, err
		}
		plain["note"] = note
	}
	return approval.SetItem{ApprovalItem: api.ApprovalItem{VaultID: v.ID, Name: name}, Plain: plain}, nil
}

// maxApprovalItems 是一个批准请求最多包含的变量数（docs/protocol.md 3.9）。
const maxApprovalItems = 200

// writeRemote 经手机批准写入或删除没有开启本机解密的变量库里的变量；超过 200 个时分成几个请求。
func (a *App) writeRemote(ctx context.Context, cache *state.Cache, set []approval.SetItem, del []api.ApprovalItem) error {
	// 手机上显示的命令只到子命令为止：后面的参数里可能有变量的值。
	command := os.Args[:min(len(os.Args), 2)]
	if len(os.Args) > 2 && os.Args[1] == "var" {
		command = os.Args[:3]
	}
	r, err := a.requester(command)
	if err != nil {
		return err
	}
	for len(set) > 0 || len(del) > 0 {
		n := min(len(set), maxApprovalItems)
		m := min(len(del), maxApprovalItems-n)
		if err := r.Write(ctx, cache.Managers, set[:n], del[:m]); err != nil {
			return a.HandleRevoked(err)
		}
		set, del = set[n:], del[m:]
	}
	return nil
}
