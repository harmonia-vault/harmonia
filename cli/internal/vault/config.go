package vault

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/harmonia-vault/harmonia/cli/internal/state"
)

// ConfigFileName 是项目级声明文件的默认文件名（设计文档 20.2）。
const ConfigFileName = "harmonia.toml"

// VarMapping 是 harmonia.toml [vars] 中的一项：把某个变量库里的变量映射为目标环境变量名。
type VarMapping struct {
	Target string // 输出的环境变量名
	Ref    string // "变量库名称或ID:原变量名"
}

// ProjectConfig 是解析后的 harmonia.toml。不含明文值，可直接提交到版本库。
type ProjectConfig struct {
	Path   string
	Vaults []string
	Vars   []VarMapping
}

var validVarNameRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

func isValidVarName(name string) bool {
	return validVarNameRe.MatchString(name) && !strings.HasPrefix(strings.ToUpper(name), "__HARMONIA_")
}

// DiscoverConfig 从 startDir 向上查找最近的 harmonia.toml，不超过 homeDir（若 startDir 在 homeDir 之内）。
// 未找到时返回空字符串和 nil。
func DiscoverConfig(startDir, homeDir string) (string, error) {
	dir, err := filepath.Abs(startDir)
	if err != nil {
		return "", err
	}
	var stopAt string
	if homeDir != "" {
		if h, err := filepath.Abs(homeDir); err == nil {
			if rel, err := filepath.Rel(h, dir); err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				stopAt = h
			}
		}
	}
	for {
		p := filepath.Join(dir, ConfigFileName)
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p, nil
		}
		if stopAt != "" && dir == stopAt {
			return "", nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", nil
		}
		dir = parent
	}
}

// LoadConfig 读取并解析一份 harmonia.toml。
func LoadConfig(path string) (*ProjectConfig, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("无法读取 %s：%v", path, err)
	}
	cfg, err := ParseConfig(string(data))
	if err != nil {
		return nil, fmt.Errorf("%s：%v", path, err)
	}
	cfg.Path = path
	return cfg, nil
}

// ParseConfig 解析 harmonia.toml 内容。只支持 vaults = [...] 和 [vars] 表，禁止包含明文值。
func ParseConfig(content string) (*ProjectConfig, error) {
	cfg := &ProjectConfig{}
	section := ""
	seenVaults := false
	seenVars := map[string]bool{}
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	for i := 0; i < len(lines); i++ {
		lineNo := i + 1
		line := strings.TrimSpace(stripTOMLComment(lines[i]))
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			name := strings.TrimSpace(line[1 : len(line)-1])
			if name != "vars" {
				return nil, fmt.Errorf("第 %d 行：不支持的分节 [%s]，harmonia.toml 只支持顶层 vaults 和 [vars]", lineNo, name)
			}
			section = "vars"
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			return nil, fmt.Errorf("第 %d 行：格式不对，应为 键 = 值", lineNo)
		}
		key = strings.TrimSpace(key)
		val = strings.TrimSpace(val)
		if section == "" {
			if key != "vaults" {
				return nil, fmt.Errorf("第 %d 行：不支持的配置项 %q，顶层只支持 vaults", lineNo, key)
			}
			if seenVaults {
				return nil, fmt.Errorf("第 %d 行：vaults 重复定义", lineNo)
			}
			seenVaults = true
			raw := val
			for !arrayClosed(raw) {
				i++
				if i >= len(lines) {
					return nil, fmt.Errorf("第 %d 行：vaults 列表缺少结束的 ]", lineNo)
				}
				raw += " " + strings.TrimSpace(stripTOMLComment(lines[i]))
			}
			items, err := parseTOMLStringArray(raw)
			if err != nil {
				return nil, fmt.Errorf("第 %d 行：vaults %v", lineNo, err)
			}
			cfg.Vaults = items
			continue
		}
		// [vars] 节
		if !isValidVarName(key) {
			return nil, fmt.Errorf("第 %d 行：变量名 %q 不合法（只能由字母、数字、下划线组成，不能以数字或 __HARMONIA_ 开头）", lineNo, key)
		}
		if seenVars[key] {
			return nil, fmt.Errorf("第 %d 行：变量 %s 重复定义", lineNo, key)
		}
		ref, err := parseTOMLString(val)
		if err != nil {
			return nil, fmt.Errorf("第 %d 行：%s 的值%v", lineNo, key, err)
		}
		idx := strings.LastIndex(ref, ":")
		if idx <= 0 || idx == len(ref)-1 {
			return nil, fmt.Errorf("第 %d 行：%s 不能写明文值，请写成 \"变量库:变量名\" 的引用格式", lineNo, key)
		}
		srcName := strings.TrimSpace(ref[idx+1:])
		if !isValidVarName(srcName) {
			return nil, fmt.Errorf("第 %d 行：%s 引用的源变量名 %q 不合法", lineNo, key, srcName)
		}
		seenVars[key] = true
		cfg.Vars = append(cfg.Vars, VarMapping{Target: key, Ref: ref})
	}
	if len(cfg.Vaults) == 0 && len(cfg.Vars) == 0 {
		return nil, errors.New("配置为空，请至少指定 vaults 或 [vars]")
	}
	return cfg, nil
}

// ResolveConfig 将 harmonia.toml 解析成有序的 Pick 列表：[vars] 排在前面（优先级高于 vaults）。
func ResolveConfig(c *state.Cache, cfg *ProjectConfig) ([]Pick, error) {
	var picks []Pick
	for _, m := range cfg.Vars {
		idx := strings.LastIndex(m.Ref, ":")
		vaultTarget := strings.TrimSpace(m.Ref[:idx])
		srcName := strings.TrimSpace(m.Ref[idx+1:])
		v, err := Find(c, vaultTarget)
		if err != nil {
			return nil, fmt.Errorf("%s（%s）：%v", m.Target, m.Ref, err)
		}
		picks = append(picks, Pick{VaultID: v.ID, Var: srcName, As: m.Target})
	}
	for _, vt := range cfg.Vaults {
		v, err := Find(c, vt)
		if err != nil {
			return nil, err
		}
		picks = append(picks, Pick{VaultID: v.ID})
	}
	return picks, nil
}

// stripTOMLComment 去掉引号之外的 # 注释。
func stripTOMLComment(s string) string {
	var quote byte
	escaped := false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if quote != 0 {
			if quote == '"' && escaped {
				escaped = false
				continue
			}
			if quote == '"' && ch == '\\' {
				escaped = true
				continue
			}
			if ch == quote {
				quote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			quote = ch
			continue
		}
		if ch == '#' {
			return s[:i]
		}
	}
	return s
}

func arrayClosed(s string) bool {
	s = strings.TrimSpace(s)
	if !strings.HasPrefix(s, "[") {
		return true
	}
	var quote byte
	escaped := false
	depth := 0
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if quote != 0 {
			if quote == '"' && escaped {
				escaped = false
				continue
			}
			if quote == '"' && ch == '\\' {
				escaped = true
				continue
			}
			if ch == quote {
				quote = 0
			}
			continue
		}
		switch ch {
		case '"', '\'':
			quote = ch
		case '[':
			depth++
		case ']':
			depth--
			if depth == 0 {
				return true
			}
		}
	}
	return false
}

func parseTOMLString(s string) (string, error) {
	s = strings.TrimSpace(s)
	if len(s) < 2 {
		return "", errors.New("必须是用引号括起来的字符串")
	}
	if s[0] == '\'' && s[len(s)-1] == '\'' {
		inner := s[1 : len(s)-1]
		if strings.ContainsRune(inner, '\'') {
			return "", errors.New("包含多余的单引号")
		}
		return inner, nil
	}
	if s[0] == '"' && s[len(s)-1] == '"' {
		u, err := strconv.Unquote(s)
		if err != nil {
			return "", errors.New("字符串转义格式不对")
		}
		return u, nil
	}
	return "", errors.New("必须是用引号括起来的字符串")
}

func parseTOMLStringArray(s string) ([]string, error) {
	s = strings.TrimSpace(s)
	if !strings.HasPrefix(s, "[") || !strings.HasSuffix(s, "]") {
		return nil, errors.New("必须是字符串数组，例如 [\"ai\", \"proj-a\"]")
	}
	inner := strings.TrimSpace(s[1 : len(s)-1])
	if inner == "" {
		return nil, nil
	}
	var parts []string
	var cur strings.Builder
	var quote byte
	escaped := false
	for i := 0; i < len(inner); i++ {
		ch := inner[i]
		if quote != 0 {
			cur.WriteByte(ch)
			if quote == '"' && escaped {
				escaped = false
				continue
			}
			if quote == '"' && ch == '\\' {
				escaped = true
				continue
			}
			if ch == quote {
				quote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			quote = ch
			cur.WriteByte(ch)
			continue
		}
		if ch == ',' {
			parts = append(parts, strings.TrimSpace(cur.String()))
			cur.Reset()
			continue
		}
		cur.WriteByte(ch)
	}
	if quote != 0 {
		return nil, errors.New("字符串缺少结束引号")
	}
	if tail := strings.TrimSpace(cur.String()); tail != "" {
		parts = append(parts, tail)
	}
	var out []string
	for _, p := range parts {
		if p == "" {
			continue
		}
		v, err := parseTOMLString(p)
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(v) == "" {
			return nil, errors.New("变量库名称不能为空")
		}
		out = append(out, v)
	}
	return out, nil
}
