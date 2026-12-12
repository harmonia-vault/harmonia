package main

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/harmonia-vault/harmonia/cli/internal/api"
	"github.com/harmonia-vault/harmonia/cli/internal/keeper"
)

func TestStopKeeperAfterUpgrade(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HARMONIA_HOME", dir)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- keeper.Serve(ctx, dir, keeper.Hooks{
			Listen: func(ctx context.Context, _ func(api.Event)) error {
				<-ctx.Done()
				return ctx.Err()
			},
			End:            func(context.Context, string) error { return nil },
			Authorizations: func(context.Context) ([]api.Authorization, error) { return nil, nil },
		})
	}()
	for i := 0; i < 50 && !keeper.Running(dir); i++ {
		time.Sleep(20 * time.Millisecond)
	}
	if !keeper.Running(dir) {
		t.Fatal("保管进程没有启动")
	}
	if err := keeper.Put(dir, "", keeper.Auth{
		ID:     "a1",
		Scope:  "all",
		Items:  []api.ApprovalItem{{VaultID: "v1", Name: "KEY"}},
		Values: []keeper.Value{{VaultID: "v1", Name: "KEY", Value: "val"}},
	}); err != nil {
		t.Fatal(err)
	}
	var logs []string
	stopKeeperAfterUpgrade(func(format string, args ...any) {
		logs = append(logs, fmt.Sprintf(format, args...))
	})
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("保管进程退出报错：%v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("升级后保管进程没有退出")
	}
	if keeper.Running(dir) {
		t.Fatal("升级后保管进程不应继续运行")
	}
	if len(logs) == 0 || !strings.Contains(logs[0], "1 项临时解锁") {
		t.Fatalf("未提示已锁定旧临时解锁：%v", logs)
	}
}
