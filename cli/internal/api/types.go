package api

import (
	"context"
	"fmt"
	"net/url"
)

type Instance struct {
	Product      string `json:"product"`
	Version      string `json:"version"`
	Protocol     int    `json:"protocol"`
	Registration struct {
		Open              bool `json:"open"`
		EmailVerification bool `json:"emailVerification"`
	} `json:"registration"`
}

// Account 是匿名查询账号的结果（docs/protocol.md 3.2）。
type Account struct {
	AccountID   string `json:"accountId"`
	Initialized bool   `json:"initialized"`
	RootPub     string `json:"rootPub"`
}

type PairingRequest struct {
	ID        string `json:"id"`
	Secret    string `json:"secret"`
	ExpiresAt int64  `json:"expiresAt"`
	// Authorized 表示请求由配对码创建，会推送到管理设备上。
	Authorized bool `json:"authorized"`
}

// Vault 是这台设备被授权的一个变量库（管理设备为全部变量库，docs/protocol.md 3.4）。
type Vault struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	KeyVersion string `json:"keyVersion"`
	Role       string `json:"role"`
	ExpiresAt  int64  `json:"expiresAt"`
	// LocalDecrypt 表示这个变量库允许在本机解密：设备持有它的库钥。
	LocalDecrypt bool `json:"localDecrypt"`
	// Active 与 Position 是授权上的激活状态和顺序（越小越靠前，同名变量由靠前的变量库提供）。
	Active   bool     `json:"active"`
	Position int      `json:"position"`
	// Names 是该变量库当前存在的全部变量名（未开启本机解密时也能据此列表和发起批准请求）。
	Names []string `json:"names"`
}

// ActivationItem 是提交激活状态时的一项，整个列表按顺序排列。
type ActivationItem struct {
	VaultID string `json:"vaultId"`
	Active  bool   `json:"active"`
}

type Envelope struct {
	VaultID    string `json:"vaultId"`
	KeyVersion string `json:"keyVersion"`
	Sealed     string `json:"sealed"`
	Sig        string `json:"sig"`
}

type Variable struct {
	VaultID    string `json:"vaultId"`
	Name       string `json:"name"`
	Value      string `json:"value"`
	KeyVersion string `json:"keyVersion"`
	Deleted    bool   `json:"deleted"`
	Seq        int64  `json:"seq"`
}

type ShellState struct {
	Enabled bool    `json:"enabled"`
	Error   *string `json:"error"`
}

type Sync struct {
	Seq int64 `json:"seq"`
	// Full 表示 Variables 是范围内的完整列表，客户端用它整体替换缓存。
	Full bool `json:"full"`
	Self struct {
		ID               string `json:"id"`
		Kind             string `json:"kind"`
		Name             string `json:"name"`
		RotationRequired bool   `json:"rotationRequired"`
		// SystemVars 是这台设备的“写入系统变量”开关，只有 Windows 上使用。
		SystemVars bool `json:"systemVars"`
		// AutoUpdate 是这台设备的“自动更新”开关，由后台服务执行。
		AutoUpdate   bool        `json:"autoUpdate"`
		ShellEnabled bool        `json:"shellEnabled"`
		ShellState   *ShellState `json:"shellState"`
	} `json:"self"`
	Vaults    []Vault    `json:"vaults"`
	Envelopes []Envelope `json:"envelopes"`
	Variables []Variable `json:"variables"`
	// Managers 是账号的管理设备，写入请求要为每一台各加密一份。
	Managers []ManagerKey `json:"managers"`
	// Manager 只返回给管理设备。
	Manager *ManagerInfo `json:"manager"`
}

// ManagerInfo 是同步结果中只有管理设备能拿到的部分（docs/protocol.md 3.4）。
type ManagerInfo struct {
	RootSealed string `json:"rootSealed"`
	Recovery   struct {
		BoxPub string `json:"boxPub"`
	} `json:"recovery"`
	Devices []Device `json:"devices"`
}

type Device struct {
	ID      string        `json:"id"`
	Name    string        `json:"name"`
	Kind    string        `json:"kind"`
	SignPub string        `json:"signPub"`
	BoxPub  string        `json:"boxPub"`
	Cert    string        `json:"cert"`
	Grants  []DeviceGrant `json:"grants"`
}

// DeviceGrant 是一台设备对一个变量库的授权；ExpiresAt 为 0 表示一直有效。
type DeviceGrant struct {
	VaultID      string `json:"vaultId"`
	Role         string `json:"role"`
	ExpiresAt    int64  `json:"expiresAt"`
	LocalDecrypt bool   `json:"localDecrypt"`
}

// NewEnvelope 是提交的一份库钥封装；Recipient 是设备 ID 或 recovery。
type NewEnvelope struct {
	VaultID    string `json:"vaultId,omitempty"`
	Recipient  string `json:"recipient"`
	KeyVersion string `json:"keyVersion"`
	Sealed     string `json:"sealed"`
	Sig        string `json:"sig"`
}

// Protocol 是这个 CLI 使用的协议版本（docs/protocol.md），发布清单的 protocol 也由它生成。
const Protocol = 1

// InstanceInfo 读取服务器的实例信息，不检查兼容性（升级前预检用）。
func (c *Client) InstanceInfo(ctx context.Context) (*Instance, error) {
	var out Instance
	if err := c.Public(ctx, "GET", "/api/v1/instance", nil, &out); err != nil {
		return nil, err
	}
	if out.Product != "harmonia" {
		return nil, fmt.Errorf("这个地址不是 Harmonia 服务")
	}
	return &out, nil
}

// Instance 读取实例信息，并确认服务器的协议版本和本机 CLI 一致。
func (c *Client) Instance(ctx context.Context) (*Instance, error) {
	out, err := c.InstanceInfo(ctx)
	if err != nil {
		return nil, err
	}
	if out.Protocol != Protocol {
		return nil, fmt.Errorf("服务器版本（%s）与本机 CLI 不兼容，请升级 CLI 或服务器", out.Version)
	}
	return out, nil
}

// Lookup 按邮箱匿名查询账号；邮箱没有注册时返回 not_found 错误。
func (c *Client) Lookup(ctx context.Context, email string) (*Account, error) {
	var out Account
	return &out, c.Public(ctx, "GET", "/api/v1/accounts/lookup?email="+url.QueryEscape(email), nil, &out)
}

// CreatePairing 发起配对请求，不需要会话：账号由 AccountID 请求头指定。
func (c *Client) CreatePairing(ctx context.Context, body map[string]any) (*PairingRequest, error) {
	var out PairingRequest
	return &out, c.Public(ctx, "POST", "/api/v1/pairings", body, &out)
}

func (c *Client) PairingStatus(ctx context.Context, id, secret string) (string, error) {
	var out struct{ Status string }
	err := c.do(ctx, "GET", "/api/v1/pairings/"+id+"/status", nil, &out, reqOpts{headers: map[string]string{"x-pairing-secret": secret}})
	return out.Status, err
}

// SetActivation 按顺序提交本机全部授权变量库的激活状态。整体替换，重试是安全的。
func (c *Client) SetActivation(ctx context.Context, vaults []ActivationItem) error {
	return c.DeviceWrite(ctx, "PUT", "/api/v1/devices/self/activation", map[string]any{"vaults": vaults}, nil, nil)
}

func (c *Client) Sync(ctx context.Context, since int64) (*Sync, error) {
	var out Sync
	return &out, c.Device(ctx, "GET", fmt.Sprintf("/api/v1/sync?since=%d", since), nil, &out, nil)
}

// VarWrite 是批量写入的一项：名称和密文。
type VarWrite struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// PatchVariables 批量写入和删除一个变量库里的变量（docs/protocol.md 3.2）：整批生效或整批拒绝。
func (c *Client) PatchVariables(ctx context.Context, vaultID, keyVersion string, set []VarWrite, del []string, idemKey string) error {
	if set == nil {
		set = []VarWrite{}
	}
	if del == nil {
		del = []string{}
	}
	body := map[string]any{"keyVersion": keyVersion, "set": set, "delete": del}
	return c.DeviceWrite(ctx, "PATCH", "/api/v1/vaults/"+vaultID+"/variables", body, nil, map[string]string{"idempotency-key": idemKey})
}

func (c *Client) DeleteVariable(ctx context.Context, vaultID, name, idemKey string) error {
	return c.DeviceWrite(ctx, "DELETE", "/api/v1/vaults/"+vaultID+"/variables/"+name, nil, nil, map[string]string{"idempotency-key": idemKey})
}

func (c *Client) RevokeSelf(ctx context.Context) error {
	return c.Device(ctx, "POST", "/api/v1/devices/self/revoke", map[string]any{}, nil, nil)
}

// RevokeSelfManager 让管理设备本机退出；confirmLast 用于确认它是账号里最后一台管理设备。
func (c *Client) RevokeSelfManager(ctx context.Context, confirmLast bool) error {
	return c.Device(ctx, "POST", "/api/v1/devices/self/revoke", map[string]any{"confirmLast": confirmLast}, nil, nil)
}

// CreateVault 新建变量库，envelopes 覆盖全部管理设备和恢复码。
func (c *Client) CreateVault(ctx context.Context, id, name string, envelopes []NewEnvelope) error {
	body := map[string]any{"id": id, "name": name, "envelopes": envelopes}
	return c.Device(ctx, "POST", "/api/v1/vaults", body, nil, nil)
}

func (c *Client) RenameVault(ctx context.Context, id, name string) error {
	return c.Device(ctx, "PATCH", "/api/v1/vaults/"+id, map[string]string{"name": name}, nil, nil)
}

func (c *Client) DeleteVault(ctx context.Context, id string) error {
	return c.Device(ctx, "DELETE", "/api/v1/vaults/"+id, nil, nil, nil)
}
