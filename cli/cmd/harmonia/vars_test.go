package main

import "testing"

func TestParseVarWrite(t *testing.T) {
	for _, tt := range []struct {
		args         []string
		target, name string
		hasVal       bool
		value        string
	}{
		{args: []string{"set", "vault-id", "KEY"}, target: "vault-id", name: "KEY"},
		{args: []string{"set", "-AAAAAAAAAAAAAAAAAAAAA", "KEY"}, target: "-AAAAAAAAAAAAAAAAAAAAA", name: "KEY"},
		{args: []string{"rm", "--AAAAAAAAAAAAAAAAAAAA", "KEY"}, target: "--AAAAAAAAAAAAAAAAAAAA", name: "KEY"},
		{args: []string{"set", "变量库", "KEY", "value"}, target: "变量库", name: "KEY", hasVal: true, value: "value"},
		{args: []string{"set", "vault-id", "KEY", ""}, target: "vault-id", name: "KEY", hasVal: true, value: ""},
		{args: []string{"set", "变量库", "KEY", "--note", "备注"}, target: "变量库", name: "KEY"},
		{args: []string{"rm", "vault-id", "KEY"}, target: "vault-id", name: "KEY"},
		{args: []string{"rm", "vault-id", "KEY"}, target: "vault-id", name: "KEY"},
	} {
		t.Run(tt.args[0]+"/"+tt.target+"/"+tt.value, func(t *testing.T) {
			f, err := parseFlags(tt.args, "vault=", "note=", "show", "yes")
			if err != nil {
				t.Fatal(err)
			}
			w, err := parseVarWrite(f)
			if err != nil || w.target != tt.target || w.name != tt.name || (w.value != nil) != tt.hasVal {
				t.Fatalf("目标或变量解析错误：%+v %v", w, err)
			}
			if tt.hasVal && *w.value != tt.value {
				t.Fatalf("变量值错误：%q", *w.value)
			}
		})
	}
}

func TestParseVarWriteRejectsInvalidArguments(t *testing.T) {
	for _, args := range [][]string{
		{"set"}, {"set", "vault-id"}, {"set", "--vault", "vault-id", "A"},
		{"set", "vault-id", "A", "v1", "v2"}, {"set", "vault-id", "A", "--show"},
		{"rm", "vault-id", "A", "value"}, {"rm", "--vault", "vault-id", "A"},
		{"rm", "vault-id", "A", "--note="},
	} {
		f, err := parseFlags(args, "vault=", "note=", "show", "yes")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := parseVarWrite(f); err == nil {
			t.Errorf("参数无效时应拒绝：%v", args)
		}
	}
}
