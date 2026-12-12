---
name: harmonia
description: 用 Harmonia 命令行（harmonia）读取、使用和修改从用户手机同步到这台电脑的环境变量，例如 API 密钥、访问令牌。需要用到某个密钥或环境变量、运行依赖这些变量的命令、写入或修改变量，或者用户提到 Harmonia（和弦）时使用。
---

# Harmonia 命令行

本说明对应 harmonia {{version}}。

Harmonia 让用户在手机上管理环境变量，同步到电脑。变量存放在“变量库”中，用户在手机上决定这台电脑能访问哪些变量库，以及只读还是可以修改；默认每次用到变量时要在手机上批准（见“手机批准”）。项目目录可放置 `harmonia.toml` 声明跨变量库拼装与变量改名。

## 读取最新说明

本说明由 harmonia 程序输出，随程序一起升级。要保存成技能文件时运行 `harmonia skill install`（技能目录不是 `~/.claude` 或 `~/.agents` 时，加 `--dir <技能目录>`）：它只写一个入口文件，让你每次使用前运行 `harmonia skill` 读取当时的说明，程序升级后不会过期。不要把本说明的全文复制进技能文件或项目文档。

本说明是在会话开始时读取的。会话中途程序可能被后台升级，如果命令报错说选项或用法不对，运行 `harmonia skill` 或 `harmonia <命令> --help` 重新查看。

找不到 `harmonia` 命令时：macOS、Linux 上试 `~/.local/bin/harmonia`，Windows 上试 `%LOCALAPPDATA%\Programs\Harmonia\harmonia.exe`。都没有的话，按下一节安装。

## 安装

macOS、Linux：

```bash
curl -fsSL https://github.com/harmonia-vault/harmonia/releases/download/update-feed/install.sh | HARMONIA_YES=0 sh
```

Windows（PowerShell）：

```powershell
$env:HARMONIA_YES = '0'; irm https://github.com/harmonia-vault/harmonia/releases/download/update-feed/install.ps1 | iex
```

`HARMONIA_YES=0` 让安装脚本不再询问，安装命令行并预装 Shell 集成但不开启，不装后台服务。后台服务由你在装好后询问用户，见下一节；不要用 `HARMONIA_YES=1` 替用户决定。

## 询问是否开启后台服务

装好后，向用户解释后台服务，问是否开启；用户同意再运行命令。不论开不开，`harmonia exec -- <命令>` 都能用，接入账号前开启也没问题。用 `harmonia status` 查看当前的状态。

**后台服务**

- 作用：开机（macOS、Windows 上是登录）后在后台运行，保持与服务器的连接：用户在手机上修改变量、授权或撤销这台电脑时，几秒内同步到本机；授权到期后及时停用；每天检查一次新版本。
- 不开启时：只在运行 `harmonia exec`、`harmonia export`、`harmonia sync` 这类命令时才同步；手机上撤销这台电脑或授权到期后，本机缓存也要等下一次同步才清除。
- 区别：开启后变量始终是最新的，撤销也最快生效，代价是一个常驻的后台进程。只用 `harmonia exec` 的话，不开启也能用，因为它每次启动时都会先同步。
- 开启：`harmonia service install`。Linux 上如果输出提示运行 `sudo loginctl enable-linger ...`，说明退出登录后服务会停止，把这条命令和原因转告用户，由用户决定是否运行；不要自己运行 sudo。关闭：`harmonia service uninstall`，只在用户要求时运行。

**不要主动提出 Shell 集成**（Windows 上叫“写入用户环境变量”）

Shell 集成让用户打开的每个终端（Windows 上是每个新启动的程序）都自动带上允许本机解密的变量库中的变量。它的代价是变量对这个用户运行的任何程序都可见，本机还会留一份明文变量文件（Windows 上明文存在注册表里）；绝大多数情况用 `harmonia exec` 就够了，所以不要主动提出，也不要在安装流程里询问。

用户要求开启自动加载时，说明上面的代价；已同意后运行 `harmonia shell on --yes`，也可以由用户在手机的设备详情中开启。关闭用 `harmonia shell off`。如果提示尚未配置，运行 `harmonia shell install`，按输出完成配置后重试。

## 接入账号（需要用户在手机上批准）

先运行 `harmonia status`。已经接入账号时不要再运行 `harmonia login`。

接入只能由用户在手机上批准，你不能自己完成：

1. 向用户要服务器地址和注册 Harmonia 用的邮箱，并请用户在手机 App 的“设备 → 添加设备 → 生成配对码”中生成一个 8 位配对码（默认 10 分钟内有效）。
2. 运行：

   ```bash
   harmonia login <服务器地址> --email <邮箱> --code <配对码> --name <设备名>
   ```

   设备名用能让用户认出这台电脑的名字，例如主机名。所有参数都给出时命令不会提问。
3. 命令会打印核对码，然后等待批准，最长 5 分钟。把核对码和设备名告诉用户，请用户在手机上核对一致后批准，并选择这台电脑可以访问的变量库。等待期间不要结束这条命令：放到后台运行，或者把命令超时设为 6 分钟以上。
4. 提示被拒绝或过期时，请用户重新生成配对码，再运行一次。

没有配对码时可以不给 `--code`，但用户就得用手机扫描终端里的二维码，或者手输核对码，比较麻烦。

## 查看

```bash
harmonia status                       # 接入状态、项目配置、变量库和后台服务
harmonia vault list                   # 能访问的变量库 ID、顺序，以及同名变量由哪个变量库提供
harmonia var list [--vault 变量库]     # 变量名，默认隐藏值
```

除非用户明确要求查看某个值，不要使用 `--show`。

不确定某条命令的参数时，运行 `harmonia <命令> --help`（例如 `harmonia var --help`），它只输出用法，不执行命令。

## 使用变量与项目配置（harmonia.toml）

用 `harmonia exec` 运行需要这些变量的命令，变量只注入给这条命令，值不会出现在输出里：

```bash
harmonia exec -- python agent.py
harmonia exec --vault 库A,库B -- npm test              # 只用这些变量库，排在前面的优先
harmonia exec --vault 库A --vault 库B -- npm test      # 同上，--vault 也可以重复给出
harmonia exec --vault 库A,库C:API_KEY -- npm test      # 库A 的全部变量，加上库C 里的 API_KEY
harmonia exec --config ./harmonia.prod.toml -- cmd     # 使用指定声明文件
harmonia exec --all -- cmd                             # 忽略当前目录的 harmonia.toml，使用全部已启用的变量库
```

- **项目声明文件 `harmonia.toml`**：不含明文值，可直接提交到版本库。未指定 `--vault`、`--config` 或 `--all` 时，`harmonia exec` 会从当前目录向上查找最近的 `harmonia.toml`（不超过用户主目录）：
  ```toml
  vaults = ["ai", "proj-a"]

  [vars]
  LLM_KEY = "ai:OPENAI_API_KEY"
  ```
  `[vars]` 的优先级高于 `vaults`，用于挑选单个变量或改名；禁止在 `harmonia.toml` 中写入明文值。
- 用户要求只用某个或某几个变量库时用 `--vault`：命令只拿到这些变量库的变量，即使当前终端里已有其他变量库的变量。变量库名称和 ID 用 `harmonia vault list` 查。
- 只需要某个变量库里的个别变量时写成 `变量库:变量名`，同一变量库要多个变量就写多项（`库C:A,库C:B`）。用 `--vault` 或 `harmonia.toml` 指定的变量库或变量拿不到（不存在、授权到期、无法解密）时命令不会运行，退出码是 125，stderr 里写明原因和处理办法，照着转告用户。
- 变量库支持名称或完整 ID，先精确匹配 ID；名称不区分大小写，ID 区分大小写。临时操作用名称，生成脚本、CI 或长期配置时优先使用完整 ID，变量库改名后 ID 不变。用户已经指定名称或 ID 时沿用其选择。
- 不要假设当前 shell 里已经有这些变量，一律用 `harmonia exec` 运行需要变量的命令。
- `harmonia exec` 启动时先同步一次；连不上服务器时使用本机缓存，并在 stderr 说明原因和缓存是多久前的。`harmonia status`、`harmonia vault list`、`harmonia var list` 也是这样。
- 这台设备没有任何变量库的访问权限时，`harmonia exec` 照常运行命令，只在 stderr 提示拿不到变量。这时请用户在管理设备上为这台设备授权。
- 不要把变量值打印到对话里：避免 `echo $KEY`、`env`、`harmonia export`、`harmonia var list --show`。
- 变量不对劲时先运行 `harmonia status`：“健康”列和“需要处理”一节会列出解不开的变量、到期的授权、失效的本机覆盖值和处理办法。
- 确实要把变量写进文件（例如 `.env`）时，先征得用户同意，并确认这个文件不会被提交到版本库。`harmonia export` 命中 `harmonia.toml` 时可直接运行，否则必须指明 `--all`、`--vault` 或 `--config`；`--format dotenv|sh|json` 选择格式。

## 手机批准（没有开启本机解密的变量库）

默认情况下，变量库没有开启“本机解密”：这台电脑上不保存能解开变量的东西，`harmonia exec`、`harmonia export` 用到这些变量库的变量时，会向用户的手机发一个批准请求，等用户批准后才运行命令。`harmonia vault list` 的“健康”列显示“需要手机批准”的就是这种变量库，`harmonia var list` 只列出变量名。

- 命令会在 stderr 输出“已请求手机批准……核对请求码 XXXX”，然后最多等待 2 分钟。把请求码告诉用户，请用户打开手机上的 Harmonia、核对请求码一致后批准。等待期间不要结束命令：把命令超时设为 3 分钟以上，或者放到后台运行。
- 用户批准时可以选择多久内不再询问（仅这一次、30 分钟、几小时、长期）、范围（仅这个终端，或这台电脑上的所有程序），以及是否顺手临时解锁整个所属变量库。有效期内再用这些变量不会再请求；`harmonia status` 列出正在生效的临时解锁。
- 被拒绝（“手机上拒绝了这次请求”）或超时时，命令不会运行，退出码是 125。不要反复重试：告诉用户发生了什么，等用户说可以了再运行一次。
- 需要无人值守运行时（例如定时任务、CI），只能由用户自己在手机上这台电脑这个变量库的授权里展开“高级”，开启“无人值守使用（本机解密）”。可以向用户说明这个选项和它的风险，但不要替用户决定，也不要催促用户开启。
- `harmonia lock` 锁定这台电脑上的全部临时解锁，只在用户要求时运行。
- 写入这些变量库的变量（`var set`、`var rm`、`import`）同样要在手机上批准，每次都要；成功时输出“已在手机上批准并写入”，`import --json` 里这类变量的状态是 `approved`。
- Shell 集成和 Windows 的用户环境变量不包含这些变量库的变量，一律用 `harmonia exec`。

## 修改变量（需要读写权限，必须联网）

把值从标准输入传进去，不要写在命令参数里（参数会留在 shell 历史和进程列表中）：

```bash
printf '%s' "$VALUE" | harmonia var set <变量库名称或ID> <变量名>
harmonia var set <变量库名称或ID> <变量名> < value.txt
harmonia var rm <变量库名称或ID> <变量名>
```

- 从标准输入只读取第一行，首尾空白会被去掉。
- 写入后会回读校验，输出“已写入 X，回读校验一致”才算成功。之后如果提示“注意：……”（变量库没有启用、被排在前面的变量库遮住、有本机覆盖值），说明 `harmonia exec` 拿到的不会是刚写的值，把提示转告用户。
- 变量可以带一条备注，说明用途或来源，会在 `harmonia var list` 中显示。给了 `--note` 时命令不读取标准输入，只改备注、保留原值，所以分两步：先按上面的方式写入值，再运行 `harmonia var set <变量库名称或ID> <变量名> --note 备注`。`--note ""` 清除备注。不要把密钥写进备注。
- 删除变量、覆盖已有的值之前，先向用户确认。
- 提示只有只读权限时，把提示转告用户：需要在手机上把这台电脑对这个变量库的权限改为读写。

只想在这台电脑上用另一个值、不改动其他设备时，用本机覆盖（不上传）：

```bash
printf '%s' "$VALUE" | harmonia override set <变量库> <变量名>
harmonia override rm <变量库> <变量名>
harmonia override list
```

一次写入多个变量时用批量导入，从文件或标准输入读取 `.env`（或 JSON 对象）：

```bash
harmonia import <变量库> --file .env --json
printf '%s' "$JSON" | harmonia import <变量库> --file - --json
```

- 值和现有的相同的变量会跳过；`--json` 逐条给出 `written`、`approved`（经手机批准写入）、`unchanged`、`failed`（附原因）。有失败时退出码为 1。
- 中断或部分失败后，原样再运行一次即可，已写入的会显示 `unchanged`。
- 文件里有解析不了的行时整份都不写入，stderr 列出行号。
- 不给 `--file` 时需要交互勾选，不适合你使用。

## 变量库的启用和顺序

`harmonia vault activate|deactivate <变量库>`、`harmonia vault order <变量库>...` 会改变这台电脑上默认全局生效的变量，只在用户要求时使用。

## 需要用户明确要求才能运行的命令

下面这些命令会移除数据或改变安装，带 `--yes` 时不会再确认：

- `harmonia logout`：退出账号，清除本机的密钥和变量
- `harmonia uninstall`：完全卸载
- `harmonia shell off`、`harmonia service uninstall`
- `harmonia update channel beta|stable`：切换更新渠道
- `harmonia update auto on|off`：开启或关闭自动更新
- `harmonia shell system-vars on|off`（只在 Windows 上）：是否把 `Path`、`TEMP` 这类系统自身使用的变量也写入用户环境变量，写错会影响这台电脑上的所有程序

不要读取或修改 `~/.harmonia` 里的文件，其中 `env.sh` 保存着明文的变量值。

## 不要使用管理登录

`harmonia manager` 下的命令（管理页面、管理登录、退出管理登录）让这台电脑能管理整个账号，只能由用户本人在终端和浏览器里操作。不要运行它们，不要代用户输入管理口令，也不要访问它在本机打开的页面和端口。用户问起时，告诉用户自己运行 `harmonia manager`。

## 升级

`harmonia update --check` 检查新版本，`harmonia update` 升级并重启后台服务。用户也可能开启了自动更新，或在手机上让这台电脑更新，这时程序会在后台换成新版本。升级后运行 `harmonia skill` 重新读取说明。

## 常见提示

- 本机还没有接入账号：按“接入账号”一节，请用户批准。
- 找不到变量库：用 `harmonia vault list` 查看准确的变量库名称和 ID。
- 这台设备已被移除：用户在手机上移除了这台电脑，需要的话重新接入。
- 暂时无法连接服务器：读取类命令使用本机缓存；写入类命令要等网络恢复。
