package vault

import (
	"fmt"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
)

// CheckWritable 检查这台设备能否向这个变量库新增、修改或删除变量。
func CheckWritable(v *api.Vault, nowMs int64) error {
	if Expired(*v, nowMs) {
		return fmt.Errorf("这台设备对变量库“%s”的授权已到期，请在管理设备上重新授权", v.Name)
	}
	if v.Role != "rw" {
		return fmt.Errorf("这台设备对变量库“%s”只有只读权限，不能修改。可以在管理设备上调整权限", v.Name)
	}
	return nil
}
