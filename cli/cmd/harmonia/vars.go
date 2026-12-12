// 变量命令：列出、写入、删除和批量导入。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"

	"github.com/harmonia-vault/harmonia/cli/internal/app"
)

func cmdVar(ctx context.Context, args []string) error {
	f, err := parseFlags(args, "vault=", "note=", "show")
	if err != nil {
		return err
	}
	a, err := app.Load(true)
	if err != nil {
		return err
	}
	if len(f.args) == 0 || f.args[0] == "list" {
		if _, ok := f.values["note"]; ok {
			return usageError("用法：harmonia var list [--vault <变量库>] [--show]")
		}
		if err := refresh(ctx, a); err != nil {
			return err
		}
		return listVars(a, f.values["vault"], f.bools["show"])
	}
	switch f.args[0] {
	case "set":
		w, err := parseVarWrite(f)
		if err != nil {
			return err
		}
		var ch app.VarChange
		if note, ok := f.values["note"]; ok {
			ch.Note = &note
		}
		if w.value != nil {
			ch.Value = w.value
		} else if ch.Note == nil {
			value, err := promptSecret(fmt.Sprintf("%s 的值：", w.name))
			if err != nil {
				return err
			}
			ch.Value = &value
		}
		res, err := a.SetVariables(ctx, w.target, map[string]app.VarChange{w.name: ch}, false)
		if err != nil && res == nil {
			return err
		}
		if res[0].Status == app.Failed {
			return res[0].Err
		}
		if err != nil {
			return err
		}
		if res[0].Status == app.Approved {
			fmt.Printf("已在手机上批准并写入 %s。\n", w.name)
		} else {
			fmt.Printf("已写入 %s，回读校验一致。\n", w.name)
		}
		notes, err := a.Shadowing(w.target, w.name)
		if err != nil {
			return err
		}
		for _, n := range notes {
			fmt.Println("注意：" + sentence(n))
		}
	case "rm":
		w, err := parseVarWrite(f)
		if err != nil {
			return err
		}
		if err := a.DeleteVariable(ctx, w.target, w.name); err != nil {
			return err
		}
		fmt.Printf("已删除 %s。\n", w.name)
	default:
		return fmt.Errorf("未知操作：%s", f.args[0])
	}
	return nil
}

// varWrite 是写入或删除变量时的参数。
type varWrite struct {
	target string
	name   string
	value  *string
}

func parseVarWrite(f *flags) (varWrite, error) {
	op := f.args[0]
	usage := "用法：harmonia var " + op + " <变量库> <变量名>"
	if op == "set" {
		usage += " [值] [--note 备注]"
	}
	if _, ok := f.values["vault"]; ok {
		return varWrite{}, usageError("修改和删除变量时直接填写变量库名称或 ID，不使用 --vault。" + usage)
	}
	_, hasNote := f.values["note"]
	if f.bools["show"] || (op == "rm" && hasNote) {
		return varWrite{}, usageError(usage)
	}
	pos := f.args[1:]
	if len(pos) < 2 || len(pos) > 3 || (op == "rm" && len(pos) != 2) || strings.TrimSpace(pos[0]) == "" {
		return varWrite{}, usageError(usage)
	}
	w := varWrite{target: pos[0], name: pos[1]}
	if len(pos) == 3 {
		w.value = &pos[2]
	}
	return w, nil
}

func cmdImport(ctx context.Context, args []string) error {
	f, err := parseFlags(args, "file=", "format=", "json")
	if err != nil {
		return err
	}
	if len(f.args) != 1 || strings.TrimSpace(f.args[0]) == "" {
		return errors.New("用法：harmonia import <变量库> [--file 文件|-] [--format dotenv|json] [--json]")
	}
	target := f.args[0]
	a, err := app.Load(true)
	if err != nil {
		return err
	}
	var vars map[string]string
	if file, ok := f.values["file"]; ok {
		if vars, err = readImportFile(file, f.values["format"]); err != nil {
			return err
		}
		if len(vars) == 0 {
			fmt.Println("文件里没有变量。")
			return nil
		}
	} else {
		if f.values["format"] != "" {
			return usageError("--format 只能和 --file 一起使用")
		}
		if vars = pickFromTerminal(); vars == nil {
			return nil
		}
	}
	changes := make(map[string]app.VarChange, len(vars))
	for n, v := range vars {
		changes[n] = app.VarChange{Value: &v}
	}
	res, err := a.SetVariables(ctx, target, changes, true)
	if res == nil {
		return err
	}
	var unverified *app.UnverifiedError
	if err != nil && !errors.As(err, &unverified) {
		return err
	}
	failed := printImportResults(res, f.bools["json"], unverified)
	if unverified != nil {
		return err
	}
	if failed > 0 {
		return fmt.Errorf("有 %d 个变量没有写入。处理后重新运行同一条命令即可，已写入的会显示未变化", failed)
	}
	return nil
}

// readImportFile 读取要导入的文件（“-”表示标准输入）。format 为空时按内容判断：以“{”开头的是 JSON。
// 有解析不了的内容时整份不导入。
func readImportFile(path, format string) (map[string]string, error) {
	var (
		data []byte
		err  error
	)
	if path == "-" {
		data, err = io.ReadAll(os.Stdin)
	} else {
		data, err = os.ReadFile(path)
	}
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败：%w", path, err)
	}
	text := string(data)
	if format == "" {
		format = "dotenv"
		if strings.HasPrefix(strings.TrimSpace(strings.TrimPrefix(text, "\xEF\xBB\xBF")), "{") {
			format = "json"
		}
	}
	switch format {
	case "json":
		var raw map[string]any
		if err := json.Unmarshal([]byte(strings.TrimPrefix(text, "\xEF\xBB\xBF")), &raw); err != nil {
			return nil, fmt.Errorf("JSON 格式不对（%v），没有写入任何变量。需要一个对象，键是变量名，值是字符串", err)
		}
		vars := make(map[string]string, len(raw))
		var bad []string
		for n, v := range raw {
			s, ok := v.(string)
			if !ok {
				bad = append(bad, n)
				continue
			}
			vars[n] = s
		}
		if len(bad) > 0 {
			sort.Strings(bad)
			return nil, fmt.Errorf("%s 的值不是字符串，没有写入任何变量", strings.Join(bad, "、"))
		}
		return vars, nil
	case "dotenv":
		vars, _, errs := app.ParseDotenv(text)
		if len(errs) > 0 {
			for _, e := range errs {
				fmt.Fprintf(os.Stderr, "  第 %d 行：%s\n", e.Line, e.Message)
			}
			return nil, fmt.Errorf("文件中有 %d 处无法识别，没有写入任何变量。修正后重新运行", len(errs))
		}
		return vars, nil
	}
	return nil, usageError("--format 只能是 dotenv 或 json")
}

// pickFromTerminal 列出当前终端里的变量，让用户勾选要导入的；取消时返回 nil。
func pickFromTerminal() map[string]string {
	cands := app.ImportCandidates()
	names := make([]string, 0, len(cands))
	for n := range cands {
		names = append(names, n)
	}
	sort.Strings(names)
	if len(names) == 0 {
		fmt.Println("当前终端没有可以导入的变量。要从文件导入，使用 --file。")
		return nil
	}
	fmt.Println("当前终端中的变量：")
	for i, n := range names {
		fmt.Printf("  %3d  %s=%s\n", i+1, n, mask(cands[n]))
	}
	for {
		ans, err := prompt("输入要导入的编号（用逗号或空格分隔，直接回车取消）：")
		if err != nil || ans == "" {
			fmt.Println("已取消。")
			return nil
		}
		picked := map[string]string{}
		var bad string
		for _, tok := range strings.FieldsFunc(ans, func(r rune) bool { return r == ',' || r == ' ' || r == '，' }) {
			i, err := strconv.Atoi(tok)
			if err != nil || i < 1 || i > len(names) {
				bad = tok
				break
			}
			picked[names[i-1]] = cands[names[i-1]]
		}
		if bad == "" {
			return picked
		}
		fmt.Printf("编号“%s”不对，请重新输入。\n", bad)
	}
}

var statusText = map[string]string{app.Written: "已写入", app.Approved: "已经手机批准写入", app.Unchanged: "未变化", app.Failed: "失败"}

// printImportResults 逐条输出导入结果，返回失败的个数。
func printImportResults(res []app.VarResult, asJSON bool, unverified *app.UnverifiedError) int {
	count := map[string]int{}
	for _, r := range res {
		count[r.Status]++
	}
	if asJSON {
		type item struct {
			Name   string `json:"name"`
			Status string `json:"status"`
			Error  string `json:"error,omitempty"`
		}
		out := struct {
			Results  []item `json:"results"`
			Verified bool   `json:"verified"`
		}{Results: []item{}, Verified: unverified == nil}
		for _, r := range res {
			it := item{Name: r.Name, Status: r.Status}
			if r.Err != nil {
				it.Error = sentence(r.Err.Error())
			}
			out.Results = append(out.Results, it)
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		enc.Encode(out)
		return count[app.Failed]
	}
	rows := make([][]string, 0, len(res))
	for _, r := range res {
		row := []string{statusText[r.Status], r.Name}
		if r.Err != nil {
			row = append(row, sentence(r.Err.Error()))
		}
		rows = append(rows, row)
	}
	printTable(os.Stdout, "  ", rows)
	check := "，已回读校验"
	if unverified != nil {
		check = ""
	}
	if count[app.Approved] > 0 {
		fmt.Printf("已在手机上批准并写入 %d 个；", count[app.Approved])
	}
	fmt.Printf("已写入 %d 个%s；未变化 %d 个；失败 %d 个。\n", count[app.Written], check, count[app.Unchanged], count[app.Failed])
	return count[app.Failed]
}
