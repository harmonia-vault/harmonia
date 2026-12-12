#!/usr/bin/env bash
# 端到端流程测试：本地 workerd 服务端 + 真实 harmonia CLI + 无界面管理设备（app/lib/core）。
# 覆盖：注册验证、首次初始化、匿名查询、电脑配对、单层变量库 exec、harmonia.toml、实时推送、写入、
# 本地覆盖、手机批准与整库临时解锁、按库/全部锁定、权限变更、撤销、恢复与轮换、多管理设备、电脑管理登录、后台通知。
set -euo pipefail

# shellcheck source=e2e/setup.sh
source "$(dirname "$0")/setup.sh"

# CLI 启动会自动准备 Shell 集成，所有启动文件也放在合成目录。
mkdir -p "$TMP/home"
export HOME="$TMP/home" ZDOTDIR="$TMP/home" SHELL="$(command -v bash)"

step "J1 注册、验证邮箱、首次初始化（没有密码）"
expect_eq "$(manager phone lookup --server "$SERVER" --email "$EMAIL")" "not-registered" "注册前查询"
REG=$(manager phone register --server "$SERVER" --email "$EMAIL")
expect_eq "$(printf %s "$REG" | cut -f1)" "verification-required" "注册"
sleep 1
manager phone verify --server "$SERVER" --email "$EMAIL" --flow "$(printf %s "$REG" | cut -f2)" --code "$(mail_code verification)" >/dev/null
expect_eq "$(manager phone lookup --server "$SERVER" --email "$EMAIL")" "uninitialized" "验证后、初始化前查询"
REG=$(manager phone register --server "$SERVER" --email "$EMAIL")
expect_eq "$(printf %s "$REG" | cut -f1)" "verification-required" "重新注册未初始化的账号"
sleep 1
manager phone verify --server "$SERVER" --email "$EMAIL" --flow "$(printf %s "$REG" | cut -f2)" --code "$(mail_code verification)" >/dev/null
RECOVERY=$(manager phone setup --name "主手机")
[[ "$RECOVERY" =~ ^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{1,4}){6}$ ]] || fail "恢复码格式：$RECOVERY"
expect_eq "$(manager other lookup --server "$SERVER" --email "$EMAIL")" "initialized" "初始化后查询"
DUP=$(manager other register --server "$SERVER" --email "$EMAIL" 2>&1 || true)
[[ "$DUP" == *"这个邮箱已经注册并完成了设置"* ]] || fail "已初始化的邮箱重新注册应当被拒绝，实际：$DUP"
expect_eq "$(manager phone push-register --relay "$RELAY" --token e2e-push-token)" "ok" "手机登记后台通知"

OPENAI_VAULT_ID=$(manager phone vault-create OpenAI)
OTHER_VAULT_ID=$(manager phone vault-create Other)
[ -n "$OPENAI_VAULT_ID" ] && [ -n "$OTHER_VAULT_ID" ] || fail "新建变量库没有返回 ID"
if manager phone vault-create openai >/dev/null 2>&1; then fail "重名变量库（不区分大小写）不应创建成功"; fi
manager phone var-set OpenAI OPENAI_API_KEY "sk-first 'quoted' \$(no)" >/dev/null

step "J3 终端取消等待后，请求立即作废"
HARMONIA_HOME="$TMP/cli-cancel" "$TMP/harmonia" login "$SERVER" --email "$EMAIL" --name "e2e-cancel" \
  </dev/null >/dev/null 2>"$TMP/cancel.err" &
CANCEL_PID=$!
CODE=""
for _ in $(seq 1 60); do
  CODE=$(grep -ao '核对码：[0-9A-HJKMNP-TV-Z-]*' "$TMP/cancel.err" | sed 's/核对码：//' || true)
  [ -n "$CODE" ] && break
  sleep 1
done
[ -n "$CODE" ] || { cat "$TMP/cancel.err"; fail "没有看到配对核对码"; }
kill -INT $CANCEL_PID
wait $CANCEL_PID 2>/dev/null || true
sleep 1
if manager phone approve "$CODE" OpenAI:rw >/dev/null 2>&1; then fail "取消后的配对请求仍然可以批准"; fi

step "J3 配对码输错：终端给出可操作的提示，不发起请求"
if HARMONIA_HOME="$TMP/cli-wrong" "$TMP/harmonia" login "$SERVER" --email "$EMAIL" --code "ZZZZ-ZZZZ" --name "e2e-wrong" \
  </dev/null >/dev/null 2>"$TMP/wrong.err"; then fail "错误的配对码不应能发起配对"; fi
grep -q "配对码不对或已过期" "$TMP/wrong.err" || fail "配对码错误的提示不对：$(cat "$TMP/wrong.err")"
UNKNOWN=$(HARMONIA_HOME="$TMP/cli-wrong" "$TMP/harmonia" login "$SERVER" --email "nobody-$RANDOM@example.com" --code "" </dev/null 2>&1 || true)
[[ "$UNKNOWN" == *"这个邮箱还没有注册"* ]] || fail "未注册的邮箱提示不对：$UNKNOWN"

step "J3 用配对码发起后终端失去响应（心跳中断），请求自动作废"
grep -aq "type=pairing" "$TMP/relay.log" && fail "匿名配对请求不应发后台通知"
PCODE=$(manager phone pairing-code)
HARMONIA_HOME="$TMP/cli-stall" "$TMP/harmonia" login "$SERVER" --email "$EMAIL" --code "$PCODE" --name "e2e-stall" \
  </dev/null >/dev/null 2>"$TMP/stall.err" &
STALL_PID=$!
CODE=""
for _ in $(seq 1 60); do
  CODE=$(grep -ao '核对码：[0-9A-HJKMNP-TV-Z-]*' "$TMP/stall.err" | sed 's/核对码：//' || true)
  [ -n "$CODE" ] && break
  sleep 1
done
[ -n "$CODE" ] || { cat "$TMP/stall.err"; fail "没有看到配对核对码"; }
grep -q "已用配对码发起请求" "$TMP/stall.err" || fail "用配对码发起时终端应当提示管理设备会弹出批准页"
expect_eq "$(manager phone pending | grep e2e-stall | cut -f2)" "authorized" "用配对码发起的请求进入待批准列表"
expect_push pairing "用配对码发起的配对请求"
if HARMONIA_HOME="$TMP/cli-reuse" "$TMP/harmonia" login "$SERVER" --email "$EMAIL" --code "$PCODE" --name "e2e-reuse" \
  </dev/null >/dev/null 2>&1; then fail "配对码只能用一次"; fi
kill -STOP $STALL_PID
sleep 42
if manager phone approve "$CODE" OpenAI:rw >/dev/null 2>&1; then fail "心跳中断后的配对请求仍然可以批准"; fi
kill -KILL $STALL_PID 2>/dev/null || true

step "J3 电脑不带配对码发起（扫码方式），手输核对码批准"
HARMONIA_HOME="$TMP/cli" "$TMP/harmonia" login "$SERVER" --email "$EMAIL" --name "e2e-laptop" \
  </dev/null >"$TMP/login.out" 2>"$TMP/login.err" &
LOGIN_PID=$!
CODE=""
for _ in $(seq 1 60); do
  CODE=$(grep -ao '核对码：[0-9A-HJKMNP-TV-Z-]*' "$TMP/login.err" | sed 's/核对码：//' || true)
  [ -n "$CODE" ] && break
  sleep 1
done
[ -n "$CODE" ] || { cat "$TMP/login.err"; fail "没有看到配对核对码"; }
grep -q "5 分钟内" "$TMP/login.err" || fail "终端应当提示请求 5 分钟内有效"
expect_eq "$(manager phone pending | grep e2e-laptop | cut -f2)" "anonymous" "不带配对码的请求是匿名请求"
manager phone approve "$CODE" OpenAI:rw >/dev/null
wait $LOGIN_PID || { cat "$TMP/login.err"; fail "CLI 登录失败"; }
grep -q "可以访问 1 个变量库" "$TMP/login.out" || fail "配对后变量库数量不对"

step "J4 授权的变量库默认启用，通过 exec 使用"
expect_eq "$(cli exec -- printenv OPENAI_API_KEY 2>/dev/null)" "sk-first 'quoted' \$(no)" "exec 注入"
VAULT_LIST=$(cli vault list)
expect_has "$VAULT_LIST" "变量库 ID" "vault list 没有显示变量库 ID 列"
expect_has "$VAULT_LIST" "OpenAI[[:space:]]+$OPENAI_VAULT_ID[[:space:]]" "vault list 没有显示完整变量库 ID"
expect_eq "$(cli exec --vault "$OPENAI_VAULT_ID" -- printenv OPENAI_API_KEY 2>/dev/null)" "sk-first 'quoted' \$(no)" "--vault 使用完整变量库 ID"
[ -e "$TMP/cli/env.sh" ] && fail "没有开启 Shell 集成时不应生成 env.sh"
if cli export >/dev/null 2>&1; then fail "export 不指明范围时不应输出"; fi
expect_eq "$(cli export --all --format json 2>/dev/null | grep -c OPENAI_API_KEY)" "1" "export --all 输出全部启用的变量"

step "开启 Shell 集成后才写出 env.sh"
mkdir -p "$TMP/home"
HOME="$TMP/home" cli shell install --shell bash >/dev/null
[ -e "$TMP/cli/env.sh" ] && fail "预装 Shell 集成不应开启"
expect_eq "$(manager phone shell e2e-laptop on)" $'on\tpending' "手机开启后等待电脑执行"
cli sync >/dev/null
expect_eq "$(manager phone shell e2e-laptop)" $'on\tapplied' "电脑回报开启结果"
expect_eq "$(bash -c ". '$TMP/cli/env.sh'; printf %s \"\$OPENAI_API_KEY\"")" "sk-first 'quoted' \$(no)" "env.sh 内容"

step "在手机上让电脑更新：后台服务不在线时给出下一步"
OFFLINE=$(manager phone cli-update e2e-laptop 2>&1 || true)
[[ "$OFFLINE" == *"后台服务现在没有连上服务器"* ]] || fail "后台服务没运行时应当提示不在线，实际：$OFFLINE"

step "J4 实时推送：后台服务 3 秒内收到手机上的修改"
HARMONIA_HOME="$TMP/cli" "$TMP/harmonia" daemon &
DAEMON_PID=$!
sleep 3
manager phone var-set OpenAI OPENAI_API_KEY "sk-second" >/dev/null
START=$(date +%s)
until grep -q "sk-second" "$TMP/cli/env.sh"; do
  [ $(( $(date +%s) - START )) -le 5 ] || fail "推送后 5 秒内 env.sh 没有更新"
  sleep 0.2
done
echo "推送生效用时 $(( $(date +%s) - START )) 秒"

step "J5 电脑写入，手机可读"
cli var set OpenAI FROM_CLI "first-write" >/dev/null
expect_eq "$(manager phone var-get OpenAI FROM_CLI)" "first-write" "新增变量"
cli var set openai FROM_CLI "written-by-cli" >/dev/null
expect_eq "$(manager phone var-get OpenAI FROM_CLI)" "written-by-cli" "手机读取电脑写入的值（变量库名不区分大小写）"

step "J5 变量备注：手机写入多行备注，电脑可见；电脑只改备注不动值"
manager phone var-set OpenAI NOTED "v1" $'第一行备注\n第二行' >/dev/null
expect_has "$(cli var list --vault "$OPENAI_VAULT_ID")" "NOTED .*第一行备注 …" "按变量库 ID 列出变量时没有显示备注"
cli var set "$OPENAI_VAULT_ID" NOTED "v2" >/dev/null
expect_eq "$(manager phone var-get OpenAI NOTED)" "v2" "通过变量库 ID 修改已有变量的值"
cli var set "$OPENAI_VAULT_ID" NOTED --note "电脑改的备注" >/dev/null
expect_eq "$(manager phone var-get OpenAI NOTED)" "v2" "只改备注时值不变"
expect_eq "$(manager phone var-note OpenAI NOTED)" "电脑改的备注" "手机读取电脑改的备注"
cli var rm "$OPENAI_VAULT_ID" NOTED >/dev/null
expect_eq "$(manager phone var-get OpenAI NOTED)" "" "通过变量库 ID 删除变量"

step "批量导入：一次请求写入，重跑跳过已写入的，逐条输出结果"
printf 'IMPORT_A=1\nIMPORT_B="two words"\n' >"$TMP/import.env"
cli import OpenAI --file "$TMP/import.env" >"$TMP/import.out" || { cat "$TMP/import.out"; fail "导入失败"; }
grep -q "已写入 2 个" "$TMP/import.out" || fail "第一次导入应写入 2 个：$(cat "$TMP/import.out")"
expect_eq "$(manager phone var-get OpenAI IMPORT_B)" "two words" "手机读取导入的值"
expect_eq "$(cli import OpenAI --file "$TMP/import.env" --json | grep -c '"unchanged"')" "2" "重跑时全部未变化"
printf '{"IMPORT_A":"1","IMPORT_C":"3"}' | cli import OpenAI --file - >/dev/null || fail "从标准输入导入 JSON 失败"
expect_eq "$(manager phone var-get OpenAI IMPORT_C)" "3" "JSON 导入"
printf 'IMPORT_D=4\n没有等号\n' >"$TMP/bad.env"
if cli import OpenAI --file "$TMP/bad.env" >/dev/null 2>&1; then fail "有无法识别的行时不应导入"; fi
expect_eq "$(manager phone var-get OpenAI IMPORT_D)" "" "解析失败时整份都不应写入"
RC=0; cli exec --vault OpenAI:MISSING -- true 2>/dev/null || RC=$?
expect_eq "$RC" "125" "exec 自身出错时退出码为 125"

step "J6 本地覆盖：只在本机生效，云端删除后失效"
cli override set "$OPENAI_VAULT_ID" FROM_CLI "local-only" >/dev/null
expect_eq "$(cli exec -- printenv FROM_CLI 2>/dev/null)" "local-only" "本地覆盖生效"
expect_eq "$(manager phone var-get OpenAI FROM_CLI)" "written-by-cli" "云端值不受本地覆盖影响"
cli var rm OpenAI FROM_CLI >/dev/null
expect_eq "$(cli exec -- sh -c 'printf %s "${FROM_CLI-unset}"' 2>/dev/null)" "unset" "云端删除后覆盖失效"

step "J4 激活与顺序：手机和电脑两边修改，env.sh 随之变化"
wait_env() {
  START=$(date +%s)
  until [ "$(bash -c ". '$TMP/cli/env.sh'; printf %s \"\$OPENAI_API_KEY\"")" == "$1" ]; do
    [ $(( $(date +%s) - START )) -le 5 ] || fail "$2：5 秒内 env.sh 没有变为 [$1]"
    sleep 0.2
  done
}
manager phone var-set Other OPENAI_API_KEY "from-other" >/dev/null
manager phone grants e2e-laptop OpenAI:rw Other:ro >/dev/null
cli sync >/dev/null
wait_env "sk-second" "新授权的变量库默认启用并排在最后"
manager phone activation e2e-laptop Other OpenAI >/dev/null
wait_env "from-other" "手机把 Other 移到最前"
manager phone activation e2e-laptop Other:off OpenAI >/dev/null
wait_env "sk-second" "手机停用 Other"
cli vault activate "$OTHER_VAULT_ID" >/dev/null
wait_env "from-other" "电脑重新启用 Other"
cli vault order "$OPENAI_VAULT_ID" >/dev/null
wait_env "sk-second" "电脑把 OpenAI 移到最前"
expect_has "$(cli vault list)" "OPENAI_API_KEY  使用“OpenAI”中的值，同时出现在“Other”" "vault list 没有显示同名变量来源"
expect_eq "$(manager phone devices | grep e2e-laptop | cut -f3)" "OpenAI:rw,Other:ro" "手机看到电脑上的顺序"
cli vault deactivate "$OTHER_VAULT_ID" >/dev/null
expect_eq "$(manager phone devices | grep e2e-laptop | cut -f3)" "OpenAI:rw,Other:ro:off" "手机看到电脑停用的变量库"

step "exec --vault 与项目声明文件 harmonia.toml"
manager phone var-set OpenAI ONLY_OPENAI "only-openai" >/dev/null
START=$(date +%s)
until grep -q "only-openai" "$TMP/cli/env.sh"; do
  [ $(( $(date +%s) - START )) -le 5 ] || fail "env.sh 没有收到 ONLY_OPENAI"
  sleep 0.2
done
expect_eq "$(cli exec --vault Other --vault OpenAI -- printenv OPENAI_API_KEY 2>/dev/null)" "from-other" "--vault 可以使用已停用的变量库，先列出的优先"
expect_eq "$(bash -c ". '$TMP/cli/env.sh'; export MINE=kept; HARMONIA_HOME='$TMP/cli' '$TMP/harmonia' exec --vault Other -- sh -c 'printf \"%s %s\" \"\${ONLY_OPENAI-unset}\" \"\$MINE\"'" 2>/dev/null)" "unset kept" "--vault 时不带上终端里其他变量库的变量，保留用户自己的变量"
expect_eq "$(cli exec --vault "$OTHER_VAULT_ID,$OPENAI_VAULT_ID:ONLY_OPENAI" -- sh -c 'printf "%s %s" "$OPENAI_API_KEY" "$ONLY_OPENAI"' 2>/dev/null)" "from-other only-openai" "--vault 完整 ID 和 ID:变量名可以组合选择"
expect_eq "$(bash -c ". '$TMP/cli/env.sh'; HARMONIA_HOME='$TMP/cli' '$TMP/harmonia' exec --vault '$OPENAI_VAULT_ID:ONLY_OPENAI' -- sh -c 'printf \"%s %s\" \"\${OPENAI_API_KEY-unset}\" \"\$ONLY_OPENAI\"'" 2>/dev/null)" "unset only-openai" "按 ID:变量名筛选时，终端里同一变量库的其他变量也不传给命令"
cli exec --vault OpenAI:NOT_THERE -- true 2>/dev/null && fail "指定的变量不存在时不应运行命令"
expect_eq "$(cli exec --vault other:OPENAI_API_KEY -- printenv OPENAI_API_KEY 2>/dev/null)" "from-other" "--vault 的变量库名不区分大小写"
expect_eq "$(bash -c "export OPENAI_API_KEY=stale; HARMONIA_HOME='$TMP/cli' '$TMP/harmonia' exec -- sh -c 'env | grep -c ^OPENAI_API_KEY=; printenv OPENAI_API_KEY'" 2>/dev/null | tr '\n' ' ')" "1 sk-second " "同名变量只传最新值"

# harmonia.toml 自动向上发现、挑选、重命名与 --all 绕过
mkdir -p "$TMP/home/proj/sub"
cat >"$TMP/home/proj/harmonia.toml" <<EOF
vaults = ["Other"]

[vars]
LLM_KEY = "OpenAI:OPENAI_API_KEY"
EOF
expect_eq "$(cd "$TMP/home/proj/sub" && cli exec -- sh -c 'printf "%s %s %s" "$OPENAI_API_KEY" "$LLM_KEY" "${ONLY_OPENAI-unset}"' 2>/dev/null)" "from-other sk-second unset" "harmonia.toml 子目录自动发现、重命名与隔离"
expect_eq "$(cd "$TMP/home/proj/sub" && cli exec --all -- printenv ONLY_OPENAI 2>/dev/null)" "only-openai" "--all 忽略 harmonia.toml"
expect_has "$(cd "$TMP/home/proj/sub" && cli status)" "项目配置" "status 显示命中的 harmonia.toml"
expect_eq "$(cli export --config "$TMP/home/proj/harmonia.toml" --format json 2>/dev/null | grep -c LLM_KEY)" "1" "export --config 导出重命名后的变量"

step "手机批准与临时解锁：拒绝、仅这一次、整库临时解锁、按库锁定、lock、写入"
SHARED_VAULT_ID=$(manager phone vault-create Shared)
manager phone var-set Shared TOKEN "tok-1" >/dev/null
manager phone var-set Shared MODEL "gpt-5" >/dev/null
manager phone grants e2e-laptop OpenAI:rw Other:ro Shared:rw:nolocal >/dev/null
cli sync >/dev/null
expect_has "$(cli vault list)" "需要手机批准" "vault list 没有显示需要手机批准"
expect_has "$(cli var list --vault Shared)" "TOKEN.*需要手机批准" "var list 应只列出变量名"
expect_eq "$(manager phone devices | grep e2e-laptop | cut -f3)" "OpenAI:rw,Other:ro:off,Shared:rw:nolocal" "手机看到关闭了本机解密的变量库"

approval_code() {
  local code=""
  for _ in $(seq 1 100); do
    code=$(grep -o "核对请求码 [0-9A-Z]*" "$TMP/ap.err" 2>/dev/null | cut -d' ' -f2) && [ -n "$code" ] && { echo "$code"; return; }
    sleep 0.1
  done
  fail "电脑上没有发起批准请求：$(cat "$TMP/ap.err")"
}
ask() { : >"$TMP/ap.err"; "$@" >"$TMP/ap.out" 2>"$TMP/ap.err" & AP=$!; }
no_ask() {
  ask "$@"
  for _ in $(seq 1 50); do kill -0 $AP 2>/dev/null || break; sleep 0.1; done
  if kill -0 $AP 2>/dev/null; then kill $AP; fail "保管进程持有临时解锁时不应再请求批准：$(cat "$TMP/ap.err")"; fi
  wait $AP || fail "命令失败：$(cat "$TMP/ap.err")"
}
PRINT_TOKEN=(sh -c 'printf %s "$TOKEN"')

ask cli exec --vault Shared:TOKEN -- "${PRINT_TOKEN[@]}"
CODE=$(approval_code)
expect_push approval "新的批准请求"
manager phone approval-reject "$CODE" >/dev/null
rc=0; wait $AP || rc=$?
expect_eq "$rc" "125" "被拒绝时 exec 的退出码"
grep -q "手机上拒绝了这次请求" "$TMP/ap.err" || fail "没有说明被拒绝：$(cat "$TMP/ap.err")"

ask cli exec --vault Shared:TOKEN -- "${PRINT_TOKEN[@]}"
manager phone approval-approve "$(approval_code)" once >/dev/null
wait $AP || fail "批准后命令没有运行：$(cat "$TMP/ap.err")"
expect_eq "$(cat "$TMP/ap.out")" "tok-1" "批准后拿到变量"
expect_eq "$(manager phone authorizations | grep -c e2e-laptop || true)" "0" "仅这一次不记录临时解锁"

# 只请求 TOKEN，但手机勾选“同时临时解锁整个所属变量库”：MODEL 也一并解锁，无需二次批准
ask cli exec --vault Shared:TOKEN -- "${PRINT_TOKEN[@]}"
manager phone approval-approve "$(approval_code)" all:30 --unlock-vaults >/dev/null
wait $AP || fail "批准后命令没有运行：$(cat "$TMP/ap.err")"
no_ask cli exec --vault Shared:MODEL -- sh -c 'printf %s "$MODEL"'
expect_eq "$(cat "$TMP/ap.out")" "gpt-5" "整库临时解锁后同库其他变量直接可用"
expect_has "$(cli status)" "临时解锁" "status 没有列出临时解锁"
expect_has "$(manager phone authorizations)" "e2e-laptop	all" "手机上没有看到临时解锁"

# 手机按变量库锁定：立刻失效
manager phone authorization-end-all e2e-laptop Shared >/dev/null
expect_eq "$(manager phone authorizations | grep -c e2e-laptop || true)" "0" "按变量库锁定后手机上不再显示"

# 变量修改也会让临时解锁自动失效
ask cli exec --vault Shared:TOKEN -- "${PRINT_TOKEN[@]}"
manager phone approval-approve "$(approval_code)" terminal:30 >/dev/null
wait $AP || fail "批准后命令没有运行：$(cat "$TMP/ap.err")"
no_ask cli exec --vault Shared:TOKEN -- "${PRINT_TOKEN[@]}"
# 另一个终端会话（setsid）不能用“仅这个终端”的临时解锁；强行结束等待后请求作废。
ask perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' env HARMONIA_HOME="$TMP/cli" "$TMP/harmonia" exec --vault Shared:TOKEN -- "${PRINT_TOKEN[@]}"
CODE=$(approval_code)
kill -9 $AP; wait $AP 2>/dev/null || true
sleep 1
if manager phone approval-reject "$CODE" >/dev/null 2>&1; then fail "电脑上结束等待后，请求仍然可以处理"; fi
expect_has "$(cli lock)" "已锁定" "lock 没有锁定临时解锁"
expect_eq "$(manager phone authorizations | grep -c e2e-laptop || true)" "0" "lock 后手机上不再显示"
for _ in $(seq 1 20); do [ -S "$TMP/cli/keeper.sock" ] || break; sleep 0.1; done
[ -S "$TMP/cli/keeper.sock" ] && fail "lock 后保管进程应退出"

# 写入：经手机批准，由手机写入变量库
ask cli var set "$SHARED_VAULT_ID" TOKEN "tok-w"
CODE=$(approval_code)
expect_has "$(manager phone approvals)" "write	TOKEN" "写入请求的内容不对"
manager phone approval-approve "$CODE" >/dev/null
wait $AP || fail "写入失败：$(cat "$TMP/ap.err")"
grep -q "已在手机上批准并写入" "$TMP/ap.out" || fail "写入后的提示不对：$(cat "$TMP/ap.out")"
expect_eq "$(manager phone var-get Shared TOKEN)" "tok-w" "手机写入变量库"
manager phone grants e2e-laptop OpenAI:rw Other:ro >/dev/null
manager phone vault-delete Shared >/dev/null
# 入口每分钟最多 300 个请求，等计数清零。
sleep 61

step "手机看到各台设备的版本"
cli sync >/dev/null
DEVICES=$(manager phone devices)
expect_eq "$(printf '%s\n' "$DEVICES" | grep e2e-laptop | cut -f5)" "dev" "手机看到电脑的版本"
expect_eq "$(printf '%s\n' "$DEVICES" | grep 主手机 | cut -f5)" "0.1.0" "手机看到自己的版本"

step "“写入系统变量”开关：手机修改后随同步下发到电脑"
manager phone system-vars e2e-laptop on >/dev/null
expect_eq "$(manager phone devices | grep e2e-laptop | cut -f4)" "system-vars" "手机看到开关已打开"
cli sync >/dev/null
grep -q '"systemVars": true' "$TMP/cli/cache.json" || fail "电脑没有收到写入系统变量开关"
manager phone system-vars e2e-laptop off >/dev/null
cli sync >/dev/null
grep -q '"systemVars": false' "$TMP/cli/cache.json" || fail "电脑没有收到关闭后的开关"

step "自动更新开关：电脑和手机两边都能修改；后台服务在线时手机可以让电脑更新"
cli update auto on >/dev/null
expect_eq "$(manager phone devices | grep e2e-laptop | cut -f6)" "auto-update" "手机看到电脑打开的自动更新"
manager phone auto-update e2e-laptop off >/dev/null
[[ "$(cli update auto)" == *"未开启"* ]] || fail "电脑应当看到手机关闭的自动更新"
expect_eq "$(manager phone cli-update e2e-laptop)" "ok" "后台服务在线时手机可以让电脑更新"

step "J7 降为只读后写入被拒绝；未授权变量库不可见"
manager phone grants e2e-laptop OpenAI:ro >/dev/null
cli sync >/dev/null
if cli var set OpenAI NEW "x" 2>"$TMP/ro.err"; then fail "只读设备不应能写入"; fi
grep -q "只读" "$TMP/ro.err" || fail "只读错误提示不清楚：$(cat "$TMP/ro.err")"
expect_eq "$(cli vault list | grep -c Other || true)" "0" "未授权的变量库不应可见"

step "J9 第二台管理设备用配对码加入，并能管理全部变量库"
PCODE2=$(manager phone pairing-code)
[ -n "$PCODE2" ] || fail "没有生成配对码"
manager phone2 pair --server "$SERVER" --email "$EMAIL" --code "$PCODE2" --name "第二台手机" \
  >"$TMP/pair2.out" 2>"$TMP/pair2.err" &
PAIR_PID=$!
CODE2=""
for _ in $(seq 1 60); do
  CODE2=$(grep -ao '核对码：[0-9A-HJKMNP-TV-Z-]*' "$TMP/pair2.err" | sed 's/核对码：//' || true)
  [ -n "$CODE2" ] && break
  sleep 1
done
[ -n "$CODE2" ] || { cat "$TMP/pair2.err"; fail "第二台手机没有拿到核对码"; }
expect_eq "$(manager phone pending | grep 第二台手机 | cut -f2)" "authorized" "用配对码发起的手机进入待批准列表"
manager phone approve "$CODE2" manager >/dev/null
wait $PAIR_PID || { cat "$TMP/pair2.err"; fail "第二台手机配对失败"; }
expect_eq "$(cat "$TMP/pair2.out")" "manager" "第二台手机的身份"
expect_eq "$(manager phone2 var-get OpenAI OPENAI_API_KEY)" "sk-second" "第二台手机读取已有变量库"
manager phone2 vault-create FromPhone2 >/dev/null
manager phone2 var-set FromPhone2 SHARED "from-phone-2" >/dev/null
expect_eq "$(manager phone var-get FromPhone2 SHARED)" "from-phone-2" "第一台手机读取第二台手机创建的变量库"

step "M13 电脑管理登录：通过本机管理页面的接口登录、解锁、新建变量库、批量导入、复制和退出"
MPORT=8798
MURL="http://127.0.0.1:$MPORT"
MPASS="E2e-$RANDOM-Mgr"
HARMONIA_HOME="$TMP/cli" "$TMP/harmonia" manager --no-open --port $MPORT >"$TMP/mgr.out" 2>&1 &
MGR_PID=$!
for _ in $(seq 1 50); do grep -q "管理页面" "$TMP/mgr.out" 2>/dev/null && break; sleep 0.2; done
ACODE=$(grep -ao '#[A-Za-z0-9_-]*' "$TMP/mgr.out" | head -1 | cut -c2-)
[ -n "$ACODE" ] || { cat "$TMP/mgr.out"; fail "管理页面没有启动"; }
EMPTY='{}'
field() { grep -o "\"$1\":\"[^\"]*\"" | head -1 | cut -d'"' -f4; }
expect_eq "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example' "$MURL/")" "403" "Host 不是本机地址时拒绝"
expect_eq "$(curl -s -o /dev/null -w '%{http_code}' "$MURL/api/state")" "401" "没有令牌时拒绝"
B_CODE='{"code":"'$ACODE'"}'
B_LOGIN='{"deviceName":"e2e 管理","passphrase":"'$MPASS'"}'
B_PASS='{"passphrase":"'$MPASS'"}'
MTOKEN=$(curl -s -X POST -H 'Content-Type: application/json' -d "$B_CODE" "$MURL/api/session" | field token)
[ -n "$MTOKEN" ] || fail "访问码没有换到令牌"
expect_eq "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d "$B_CODE" "$MURL/api/session")" "403" "访问码只能用一次"
mapi() { curl -s -X POST -H 'Content-Type: application/json' -H "Authorization: Bearer $MTOKEN" -d "${2:-$EMPTY}" "$MURL$1"; }
mphase() { mapi /api/ping '{"active":true}' | field phase; }
expect_eq "$(mphase)" "login" "还没有管理登录"
mapi /api/login '{"deviceName":"e2e 管理","passphrase":"password1"}' | grep -q "太常见" || fail "常见口令应当被拒绝"
expect_eq "$(mapi /api/login "$B_LOGIN" | field phase)" "pairing" "发起管理登录"
MCODE=$(mapi /api/ping | field code)
[ -n "$MCODE" ] || fail "管理登录没有给出核对码"
manager phone approve "$MCODE" manager >/dev/null
for _ in $(seq 1 30); do [ "$(mphase)" == "unlocked" ] && break; sleep 0.5; done
expect_eq "$(mphase)" "unlocked" "批准后进入管理页面"
[ -f "$TMP/cli/manager.json" ] || fail "没有保存管理身份"
grep -q "signSeed\|boxSeed" "$TMP/cli/manager.json" && fail "管理身份的密钥不应以明文保存"
[ -f "$TMP/cli/keys.json" ] || fail "管理登录不应影响日常登录"
VAULTS=$(mapi /api/vaults/list)
for v in OpenAI Other FromPhone2; do printf %s "$VAULTS" | grep -q "\"name\":\"$v\"" || fail "管理页面看不到变量库 $v：$VAULTS"; done
NEWVAULT=$(mapi /api/vaults/create '{"name":"FromComputer"}' | field id)
[ -n "$NEWVAULT" ] || fail "电脑没能新建变量库"
B_VAULT='{"vault":"'$NEWVAULT'"}'
IMPORT='{"vault":"'$NEWVAULT'","text":"# 注释\nA=1\nB=\"two words\"\nexport C='"'"'x y'"'"'\n1BAD=x\n","names":["A","B","C"]}'
PREVIEW=$(mapi /api/import/preview "$IMPORT")
expect_eq "$(printf %s "$PREVIEW" | grep -o '"status":"new"' | wc -l | tr -d ' ')" "3" "导入对比：三个新增"
printf %s "$PREVIEW" | grep -q '"line":5' || fail "导入对比应当指出第 5 行不合法：$PREVIEW"
mapi /api/import/apply "$IMPORT" | grep -q '"error"' && fail "批量导入有失败项"
expect_eq "$(manager phone var-get FromComputer B)" "two words" "手机读取电脑新建变量库里导入的变量"
expect_eq "$(manager phone2 var-get FromComputer C)" "x y" "第二台手机同样能读取"
expect_eq "$(mapi /api/import/preview "$IMPORT" | grep -o '"status":"same"' | wc -l | tr -d ' ')" "3" "再次对比：三个不变"
OTHER=$(mapi /api/vaults/list | grep -o '"id":"[^"]*","name":"Other"' | cut -d'"' -f4)
mapi /api/copy/apply "{\"from\":\"$NEWVAULT\",\"to\":\"$OTHER\",\"names\":[\"A\"]}" | grep -q '"error"' && fail "跨变量库复制失败"
expect_eq "$(manager phone var-get Other A)" "1" "手机读取复制到其他变量库的变量"
mapi /api/vars/delete "{\"vault\":\"$NEWVAULT\",\"names\":[\"A\",\"B\"]}" | grep -q '"error"' && fail "多选删除失败"
expect_eq "$(mapi /api/vars/list "$B_VAULT" | grep -o '"name":"[^"]*"' | tr -d '\n')" '"name":"C"' "删除后只剩一个变量"
manager phone var-set FromComputer FROM_PHONE "pushed" >/dev/null
START=$(date +%s)
until mapi /api/vars/list "$B_VAULT" | grep -q FROM_PHONE; do
  [ $(( $(date +%s) - START )) -le 5 ] || fail "手机上的修改 5 秒内没有出现在管理页面"
  sleep 0.2
done
expect_eq "$(mapi /api/lock | field phase)" "locked" "手动锁定"
expect_eq "$(mapi /api/vaults/list | field error)" "locked" "锁定后不能读取"
expect_eq "$(mapi /api/unlock '{"passphrase":"Wrong-pass-1"}' | field error)" "wrong_passphrase" "口令不对"
expect_eq "$(mapi /api/unlock "$B_PASS" | field phase)" "unlocked" "用口令解锁"
[[ "$(cli manager status)" == *已登录* ]] || fail "manager status 应当显示已登录"
[[ "$(cli status)" == *管理登录*已登录* ]] || fail "status 应当显示管理登录"
[[ "$(manager phone devices)" == *"e2e 管理"* ]] || fail "手机的设备列表里应当有电脑的管理身份"
mapi /api/vaults/delete "$B_VAULT" >/dev/null
if manager phone var-get FromComputer C >/dev/null 2>&1; then fail "电脑删除变量库后手机不应还能读取"; fi
expect_eq "$(mapi /api/logout "$B_PASS" | field phase)" "login" "退出管理登录"
[ -f "$TMP/cli/manager.json" ] && fail "退出管理登录后应当删除本机的管理密钥"
[[ "$(manager phone devices)" == *"e2e 管理"* ]] && fail "退出管理登录后手机上不应还有这台电脑的管理身份"
cli sync >/dev/null || fail "退出管理登录不应影响日常登录"
kill -INT $MGR_PID; wait $MGR_PID 2>/dev/null || true; MGR_PID=""

step "关闭 Shell 集成时删除变量文件，后台服务不再写出"
manager phone shell e2e-laptop off >/dev/null
cli sync >/dev/null
expect_eq "$(manager phone shell e2e-laptop)" $'off\tapplied' "电脑回报关闭结果"
[ -e "$TMP/cli/env.sh" ] && fail "关闭 Shell 集成后 env.sh 应当删除"
[ -e "$TMP/cli/shell.sh" ] || fail "关闭 Shell 集成后应保留加载脚本"
cli sync >/dev/null
[ -e "$TMP/cli/env.sh" ] && fail "关闭 Shell 集成后同步不应再写出 env.sh"

step "J7 撤销：在线设备立即清除本机数据"
manager phone revoke e2e-laptop >/dev/null
START=$(date +%s)
until [ ! -f "$TMP/cli/keys.json" ]; do
  [ $(( $(date +%s) - START )) -le 5 ] || fail "撤销后 5 秒内本机数据没有清除"
  sleep 0.2
done
[ -e "$TMP/cli/env.sh" ] && fail "撤销后 env.sh 应当不存在"
expect_has "$(cli status)" "还没有接入账号" "撤销后状态不对"

step "J8 恢复：新手机用恢复码恢复，必须轮换；旧恢复码失效"
expect_eq "$(manager phone3 recover --server "$SERVER" --email "$EMAIL" --code "$RECOVERY" --name "恢复手机")" "rotation-required" "恢复后需要轮换"
NEWCODE=$(manager phone3 rotate)
expect_eq "$(manager phone3 var-get OpenAI OPENAI_API_KEY)" "sk-second" "恢复后能读取数据"

step "J8 恢复后移除旧手机：旧手机在移除前仍然有效，移除后失效"
expect_eq "$(manager phone var-get OpenAI OPENAI_API_KEY)" "sk-second" "恢复后旧手机仍可读取"
manager phone3 revoke 主手机 >/dev/null
manager phone3 revoke 第二台手机 >/dev/null
if manager phone sync >/dev/null 2>&1; then fail "移除后主手机应当失效"; fi
if manager phone2 sync >/dev/null 2>&1; then fail "移除后第二台手机应当失效"; fi
if manager phone4 recover --server "$SERVER" --email "$EMAIL" --code "$RECOVERY" >/dev/null 2>&1; then fail "旧恢复码应已失效"; fi
expect_eq "$(manager phone4 recover --server "$SERVER" --email "$EMAIL" --code "$NEWCODE")" "rotation-required" "新恢复码可用"

printf '\n\033[32m全部端到端流程通过。\033[0m\n'
