// Package app 组织本机状态、API 客户端与同步，供各命令和后台服务共用。
package app

import (
	"context"
	"errors"
	"time"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	"github.com/harmonia-vault/harmonia/cli/internal/keeper"
	"github.com/harmonia-vault/harmonia/cli/internal/state"
	"github.com/harmonia-vault/harmonia/cli/internal/vault"
)

var ErrNotPaired = errors.New("本机还没有接入账号，请先运行 harmonia login")

// ErrRevokedLocal 在设备被移除并已清除本机数据后返回。
var ErrRevokedLocal = errors.New("这台设备已被移除，本机数据已清除。如需继续使用，请重新运行 harmonia login")

// ErrDeviceChanged 在本机配置已被其他命令退出或重新接入为另一台设备时返回。
var ErrDeviceChanged = errors.New("本机登录状态已变化")

type App struct {
	Dir    *state.Dir
	Config *state.Config
	Keys   *state.DeviceKeys
	Client *api.Client
}

// Load 读取本机状态。requirePaired=true 时要求已接入账号。
func Load(requirePaired bool) (*App, error) {
	d, err := state.Open()
	if err != nil {
		return nil, err
	}
	cfg, err := d.Config()
	if err != nil {
		return nil, err
	}
	a := &App{Dir: d, Config: cfg}
	if cfg.Server != "" {
		a.Client = api.New(cfg.Server)
		a.Client.AccountID = cfg.AccountID
	}
	if !cfg.Paired() {
		if requirePaired {
			return nil, ErrNotPaired
		}
		return a, nil
	}
	k, err := d.Keys()
	if err != nil {
		return nil, err
	}
	a.Keys, err = k.Device(cfg.DeviceID)
	if err != nil {
		return nil, err
	}
	a.Client.Signer = a.Keys
	return a, nil
}

func nowMs() int64 { return time.Now().UnixMilli() }

// sameDeviceLocked 核对磁盘上的设备 ID 与当前内存对象一致，避免后台服务在登出或重登后误写/误删。
func (a *App) sameDeviceLocked() error {
	cfg, err := a.Dir.Config()
	if err != nil {
		return err
	}
	if !cfg.Paired() || cfg.DeviceID != a.Config.DeviceID {
		return ErrDeviceChanged
	}
	return nil
}

// Sync 拉取增量并更新缓存，再写出生效的变量；设备被移除时清除本机数据。
func (a *App) Sync(ctx context.Context) error {
	unlock, err := a.Dir.Lock()
	if err != nil {
		return err
	}
	defer unlock()
	if err := a.sameDeviceLocked(); err != nil {
		return err
	}
	cache, err := a.Dir.Cache()
	if err != nil {
		return err
	}
	since := cache.Seq
	res, err := a.Client.Sync(ctx, since)
	if errors.Is(err, api.ErrRevoked) {
		return a.wipeLocked()
	}
	if err != nil {
		return err
	}
	if res.Seq < since {
		// 服务器序号倒退（例如账号被重置后重建），做一次全量同步。
		since = 0
		if res, err = a.Client.Sync(ctx, 0); err != nil {
			return err
		}
	}
	if err := vault.Apply(cache, res, since, a.Config.RootPub, a.Config.DeviceID); err != nil {
		return err
	}
	cache.SystemVars = res.Self.SystemVars
	cache.AutoUpdate = res.Self.AutoUpdate
	cache.ShellEnabled = res.Self.ShellEnabled
	if err := a.Dir.SaveCache(cache); err != nil {
		return err
	}
	if err := a.pruneOverridesLocked(cache); err != nil {
		return err
	}
	cfg, err := a.Dir.Config()
	if err != nil {
		return err
	}
	cfg.LastSync = nowMs()
	// 设备名可以在管理设备上修改，以服务器为准。
	if res.Self.Name != "" {
		cfg.DeviceName = res.Self.Name
	}
	a.Config = cfg
	if err := a.Dir.SaveConfig(cfg); err != nil {
		return err
	}
	_, err = a.writeEnvLocked(cache)
	reportErr := a.reportShellState(ctx, cache.ShellEnabled, err, res.Self.ShellState)
	// 本机没有保管进程在运行时（例如重启或异常退出），顺手清理服务端残留的临时解锁记录。
	if hasRemoteVault(cache) && !keeper.Running(a.Dir.Path) {
		_ = a.Client.EndAllAuthorizations(ctx, "")
	}
	return errors.Join(err, reportErr)
}

func hasRemoteVault(cache *state.Cache) bool {
	for _, v := range cache.Vaults {
		if !v.LocalDecrypt {
			return true
		}
	}
	return false
}

// pruneOverridesLocked 删除已无法访问的环境（授权被撤销或环境被删除）留下的本机覆盖（设计文档 19.2）。
// 授权到期的环境仍在缓存里，覆盖值保留。
func (a *App) pruneOverridesLocked(cache *state.Cache) error {
	ov, err := a.Dir.Overrides()
	if err != nil {
		return err
	}
	changed := false
	for id := range ov {
		if vault.ByID(cache, id) == nil {
			delete(ov, id)
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return a.Dir.SaveOverrides(ov)
}

// HandleRevoked 在任意请求返回“设备已移除”时清除本机数据。
func (a *App) HandleRevoked(err error) error {
	if !errors.Is(err, api.ErrRevoked) {
		return err
	}
	unlock, lerr := a.Dir.Lock()
	if lerr != nil {
		return lerr
	}
	defer unlock()
	if err := a.sameDeviceLocked(); err != nil {
		return err
	}
	return a.wipeLocked()
}

func (a *App) wipeLocked() error {
	if err := a.wipe(); err != nil {
		return err
	}
	return ErrRevokedLocal
}

// wipe 撤回已经写出的变量，并清除账号相关的本机数据。撤回失败也要清除密钥。
func (a *App) wipe() error {
	_, _ = keeper.Lock(a.Dir.Path)
	err := unpublish(a.Dir)
	if werr := a.Dir.Wipe(); werr != nil {
		return werr
	}
	return err
}

// Effective 计算写入本机环境变量的变量：只包含可以在本机解密的环境（设计文档 17.6）。
func (a *App) Effective() (map[string]string, []string, error) {
	cache, err := a.Dir.Cache()
	if err != nil {
		return nil, nil, err
	}
	ov, err := a.Dir.Overrides()
	if err != nil {
		return nil, nil, err
	}
	vars, skipped := vault.Merge(cache, a.Keys, vault.ActiveIDs(cache), ov, nil, nowMs())
	return vars, skipped, nil
}

// RefreshEnvFile 重新计算并写出生效的变量（例如激活环境或授权到期后）：macOS、Linux 上是 env.sh，
// Windows 上是用户环境变量。返回是否有变化。
func (a *App) RefreshEnvFile() (bool, error) {
	unlock, err := a.Dir.Lock()
	if err != nil {
		return false, err
	}
	defer unlock()
	if err := a.sameDeviceLocked(); err != nil {
		return false, err
	}
	cache, err := a.Dir.Cache()
	if err != nil {
		return false, err
	}
	return a.writeEnvLocked(cache)
}

func (a *App) writeEnvLocked(cache *state.Cache) (bool, error) {
	if !cache.ShellEnabled {
		return publish(a.Dir, cache, nil)
	}
	ov, err := a.Dir.Overrides()
	if err != nil {
		return false, err
	}
	if a.Keys == nil {
		return false, nil
	}
	vars, _ := vault.ShellVars(cache, a.Keys, ov, nowMs())
	return publish(a.Dir, cache, vars)
}
