package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
)

// Event 是推送连接或等待连接上的一条消息。ID 是 authorization-ended 结束的临时解锁；
// VaultID 是 authorization-ended-vault 结束的变量库；Result 是批准读取请求时的结果。
type Event struct {
	Type    string          `json:"type"`
	Seq     int64           `json:"seq"`
	ID      string          `json:"id"`
	VaultID string          `json:"vaultId"`
	Result  *ApprovalResult `json:"result"`
}

// dialWS 建立带设备令牌的推送连接；握手遇到 401 时清掉缓存令牌并重新登录一次。
func (c *Client) dialWS(ctx context.Context, path string) (*websocket.Conn, error) {
	wsURL := "ws" + strings.TrimPrefix(c.Base, "http") + path
	for attempt := 0; ; attempt++ {
		token, err := c.DeviceToken(ctx)
		if err != nil {
			return nil, err
		}
		h := http.Header{}
		h.Set("authorization", "Bearer "+token)
		conn, resp, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: h, HTTPClient: c.HTTP})
		if err == nil {
			return conn, nil
		}
		if resp != nil {
			data, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
			_ = resp.Body.Close()
			var e struct{ Error string }
			_ = json.Unmarshal(data, &e)
			if e.Error == "device_revoked" {
				return nil, ErrRevoked
			}
			if attempt == 0 && (resp.StatusCode == http.StatusUnauthorized || e.Error == "unauthorized") {
				c.mu.Lock()
				c.token = ""
				c.mu.Unlock()
				continue
			}
		}
		return nil, err
	}
}

// Listen 保持一条推送连接，直到 ctx 结束或连接断开；每收到一条提示调用 onEvent。
func (c *Client) Listen(ctx context.Context, onEvent func(Event)) error {
	conn, err := c.dialWS(ctx, "/api/v1/events")
	if err != nil {
		return err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(64 << 10)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				wctx, wcancel := context.WithTimeout(ctx, 10*time.Second)
				err := conn.Write(wctx, websocket.MessageText, []byte("ping"))
				wcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			if websocket.CloseStatus(err) == 4001 {
				return ErrRevoked
			}
			return err
		}
		if string(data) == "pong" {
			continue
		}
		var ev Event
		if json.Unmarshal(data, &ev) == nil {
			if ev.Type == "revoked" {
				return ErrRevoked
			}
			onEvent(ev)
		}
	}
}

// WaitPairing 作为配对发起方保持等待连接（docs/protocol.md 3.5.1）：连上后调用 onReady，
// 收到结果时返回 approved、rejected 或 expired。连接意外断开时返回错误，由调用方再查一次状态。
func (c *Client) WaitPairing(ctx context.Context, id, secret string, onReady func()) (string, error) {
	wsURL := "ws" + strings.TrimPrefix(c.Base, "http") + "/api/v1/pairings/" + id + "/events"
	h := http.Header{}
	h.Set("x-harmonia-account", c.AccountID)
	h.Set("x-pairing-secret", secret)
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: h, HTTPClient: c.HTTP})
	if err != nil {
		return "", err
	}
	// 直接断开即可：服务端发现连接断开后会作废这次请求。
	defer conn.CloseNow()
	conn.SetReadLimit(4 << 10)
	onReady()
	ev, err := waitResult(ctx, conn)
	return ev.Type, err
}

// waitResult 在等待连接上每 10 秒发一次 ping，直到收到 approved、rejected 或 expired。
func waitResult(ctx context.Context, conn *websocket.Conn) (Event, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		t := time.NewTicker(10 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				wctx, wcancel := context.WithTimeout(ctx, 5*time.Second)
				err := conn.Write(wctx, websocket.MessageText, []byte("ping"))
				wcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return Event{}, err
		}
		var ev Event
		if json.Unmarshal(data, &ev) == nil && (ev.Type == "approved" || ev.Type == "rejected" || ev.Type == "expired") {
			return ev, nil
		}
	}
}
