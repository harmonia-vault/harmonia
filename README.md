# Harmonia / 和弦

Harmonia 是一个自托管的环境变量同步工具：在手机上集中管理 API Key 等环境变量，按需授权给电脑、服务器和 AI 助手使用。配置一次，多台设备自动同步，无需手工复制，也不用把密钥粘贴进对话。

它由三部分组成：部署在 Cloudflare Workers 上的[服务端](https://github.com/harmonia-vault/harmonia-worker)，只保存加密后的密文；用于管理变量、审批和移除设备的手机 App（Android、iOS）；运行在电脑或服务器上的 `harmonia` 命令行，负责同步并向程序注入变量。使用分三步：部署服务端 → 安装手机 App → 接入电脑。如果已有服务端，可以直接从[手机 App](#手机-app)开始。

> [!WARNING]
> 项目处于早期版本（v0.x），请先用于非关键密钥。1.0 之前各版本之间不保证兼容，升级时可能需要同步更新服务端。

## 服务端部署

需要一个 Cloudflare 账号，免费套餐即可（邮件验证功能除外）。推荐使用「Fork 后部署」，方便后续升级。

1. [Fork harmonia-worker](https://github.com/harmonia-vault/harmonia-worker/fork)，保留仓库名称 `harmonia-worker`。
2. 在 Cloudflare 控制台打开 **Workers & Pages → Create → Import a repository**，选择你的 Fork，保持 Worker 名称为 `harmonia-worker`，其余默认，部署。
3. 记下 Worker 的 HTTPS 地址（也可以绑定自定义域名），在浏览器打开看到首页即部署成功。
4. 立即在手机 App 中注册第一个账号（默认仅允许注册第一个账号，注册完成后自动关闭）。

### 配置项

可选。在 Worker 的 **Settings → Variables and Secrets** 中设置（类型选 Text），保存后立即生效。

| 配置项 | 作用 | 默认值 |
| --- | --- | --- |
| `EMAIL_FROM` | 发件地址（需启用 Cloudflare Email Service 并验证域名）；留空时关闭邮件功能且「重置账号」不可用 | 空 |
| `ALLOW_REGISTRATION` | 设为 `true` 开放多账号注册 | `false` |
| `REQUIRE_EMAIL_VERIFICATION` | 设为 `true` 要求注册时验证邮箱（需先配置 `EMAIL_FROM`） | `false` |
| `PUSH_NOTIFICATIONS` | 设为 `false` 时关闭系统通知推送，仅在打开 App 时查看请求 | `true` |

## 手机 App

从 [Releases](https://github.com/harmonia-vault/harmonia/releases/latest) 下载安装包：

- **Android**：下载 `harmonia-<版本>-android-arm64.apk` 安装（仅支持 32 位的旧设备下载 `android-arm.apk`）。
- **iPhone**：下载 `harmonia-<版本>.ipa`，使用 AltStore、SideStore 或自己的 Apple 开发者证书签名安装。免费 Apple ID 签名每 7 天需要续签一次；更换 Apple ID、更换证书或卸载重装后需重新接入。

安装后按界面提示完成初始化：

1. 打开 App，填写或扫码填入服务端地址并连接。
2. 输入邮箱注册（账号无密码；服务端开启邮箱验证时按提示输入验证码）。
3. 妥善保存生成的**恢复码**。
4. 新建变量库，添加需要同步的变量。

> [!WARNING]
> 恢复码等同于整个账号。恢复码泄露会导致账号被接管；恢复码与全部管理设备同时丢失后，数据无法找回。

## 电脑接入

支持 macOS、Linux 和 Windows。

### AI 助手安装（推荐）

把下面的提示词发给 Claude Code、Codex 等 AI 助手（替换服务器地址；在浏览器打开服务端首页也可以直接复制已填好地址的版本）：

```text
Harmonia（和弦，https://你的服务器地址）是用户部署的环境变量同步服务，开源、自托管：用户在手机 App 上管理 API Key 等环境变量，端到端加密后同步到用户授权的电脑，你可以用它的命令行取用这些变量，不需要用户把 Key 贴进对话。请在这台电脑上安装 Harmonia 命令行：macOS、Linux 运行 curl -fsSL https://github.com/harmonia-vault/harmonia/releases/download/update-feed/install.sh | HARMONIA_YES=0 sh；Windows 在 PowerShell 中运行 $env:HARMONIA_YES = '0'; irm https://github.com/harmonia-vault/harmonia/releases/download/update-feed/install.ps1 | iex。装好后运行 harmonia skill，按输出的说明接入服务器 https://你的服务器地址（邮箱和配对码向用户询问），并询问用户是否开启后台服务。
```

### 手动安装

macOS、Linux：

```bash
curl -fsSL https://github.com/harmonia-vault/harmonia/releases/download/update-feed/install.sh | sh
```

Windows（PowerShell）：

```powershell
irm https://github.com/harmonia-vault/harmonia/releases/download/update-feed/install.ps1 | iex
```

安装完成后登录并配对：

```bash
harmonia login https://<服务地址>
```

输入邮箱后，使用手机 App 的「设备 → 添加设备」扫码，或输入 App 生成的 8 位配对码并核对确认，选择授权的变量库与权限即可完成接入。

接入后通过 `harmonia exec -- <命令>` 运行需要变量的程序，例如 `harmonia exec -- npm run dev`。变量仅注入当前命令，不向磁盘写入明文，同样适用于 AI Agent、systemd、launchd 和 cron。如果项目根目录放有 `harmonia.toml`，`harmonia exec` 会自动按其中的声明挑选或重命名变量。

如需在终端自动加载变量，可在手机设备详情中开启「Shell 集成」（Windows 为「写入用户环境变量」），默认关闭。

> [!WARNING]
> 变量授权给设备后，同一用户下的本机进程（包括 AI 助手）均可读取已下发的变量；开启 Shell 集成或 Windows 用户环境变量后，变量会以明文保存在本机。Windows 卸载请使用 `harmonia uninstall` 以恢复原有用户环境变量。

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `harmonia status` | 查看接入状态、启用变量库、项目配置、临时解锁和后台服务 |
| `harmonia vault list` | 查看可访问的变量库、顺序和同名变量 |
| `harmonia exec -- <命令>` | 同步并仅向该命令注入环境变量（自动识别 `harmonia.toml`） |
| `harmonia var set <变量库> <变量名>` | 新增或修改变量（需读写权限） |
| `harmonia import <变量库> --file .env` | 从 `.env` 或 JSON 文件批量导入变量 |
| `harmonia override set <变量库> <变量名> <值>` | 设置仅在本机生效的覆盖值，不上传 |
| `harmonia lock` | 立即锁定本机所有临时解锁 |
| `harmonia manager` | 在本机浏览器打开批量管理页面 |
| `harmonia update` | 升级命令行工具 |
| `harmonia skill` | 输出给 AI 助手的使用说明（`install` 保存技能文件） |
| `harmonia logout` | 退出账号并清除本机数据 |
| `harmonia uninstall` | 彻底卸载并恢复环境配置 |

## 电脑管理页

批量录入或整理变量时，可在自己的日常电脑上运行 `harmonia manager`。它会在本机浏览器打开管理页，设置本机管理口令并经手机批准后，可集中管理全部变量库，支持 `.env` 粘贴/拖入批量导入与跨变量库复制。

管理登录与日常 `harmonia login` 相互独立，退出管理身份使用 `harmonia manager logout` 或页面中的「口令与退出」。审批设备、调整权限、移除设备和更换恢复码仍在手机 App 中完成。

> [!WARNING]
> 管理设备可以读取和修改全部变量库。只应在个人电脑上开启，不要在共享主机或运行 AI Agent 的服务器上开启。

## 更新

- **服务端**：在 Fork 页面点击 **Sync fork → Update branch**，Cloudflare 会自动重新部署，配置和数据保留。
- **手机 App**：Android 在「设置 → 检查更新」直接升级；iPhone 下载新版本后用原签名工具和原 Apple ID 覆盖安装。
- **命令行**：运行 `harmonia update`，或在手机设备详情中开启自动更新（`harmonia update auto on`）。
- **测试版渠道（可选）**：App 在「设置 → 更新渠道」切换，命令行运行 `harmonia update channel beta`。

## 许可证

[MIT](LICENSE)
