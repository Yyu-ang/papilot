## Papilot Connect 远程主机上限

每个账号默认可以绑定一台电脑供远程访问。主机离线时仍占用名额。你可以用多部手机、平板或多个浏览器访问同一台主机。只同步设置的设备不占名额。

如果此前已绑定多台主机，它们都可以继续重连。移除后再绑定时，按当前上限计算。使用默认配额的账号如需更换主机，请先到 **设置 → Papilot Connect → 已绑定的电脑** 移除所有已绑定的主机。移除主机会结束对它的远程访问，主机上的本地文件会保留。

移除在线电脑前无需先将它关机。如果 Papilot 提示重试，请查看**已绑定的电脑**，仅在这台电脑仍列在其中时重试。

## 局域网访问

在同一网络的手机或另一台电脑上打开 Papilot，无需 Papilot Connect 账号：

1. 在运行 Papilot 的电脑上打开**设置 → Papilot Connect**（Connect 不可用时为**设置 → 局域网访问**），开启**局域网访问**。
2. 在手机或另一台电脑上打开列出的地址之一（例如 `http://192.168.1.20:7275`）。列表中只显示私有网络地址。
3. 输入设置中显示的配对码。配对码只能使用一次，10 分钟后过期；每增加一台设备，生成一个新的配对码。

已配对设备可访问 90 天，或直到你撤销它：配对不是永久的，会话到期会自动失效。关闭局域网访问会断开连接，但会保留配对；重新开启时，未撤销且未过期的设备会恢复访问。要彻底移除一台设备，请在**设置 → Papilot Connect → 局域网访问**中撤销它。端口默认为 7275，可在该处更改；更改后已配对设备会断开，直到打开新地址。局域网访问默认关闭，与 Papilot Connect 并存，其设置只能在这台电脑上修改。

### 暴露面与网络规则

- **监听所有 IPv4 接口**（`0.0.0.0`），不只是设置页列出的私有地址；地址列表只是方便查看，从不构成访问控制。
- **流量是明文 HTTP，配对不等于加密。** 链路上的任何人都能读取、篡改这些流量或窃取会话 cookie，而该 cookie 的有效期是 90 天。只在可信网络中开启，不再需要时请关闭。
- **切勿在路由器上转发此端口，也不要把它暴露到公网**：不做端口转发、不加反向代理、不用隧道对外发布。从网络外部访问请用 Papilot Connect、Tailscale 或 SSH 隧道。
- **防火墙只放行可信网段。** 只允许你手机或笔记本实际使用的地址访问该端口，其余一律拒绝；咖啡馆、酒店、校园等共享 Wi-Fi 不属于可信网络。
- **已配对设备拥有全部工作区的完整权限**，与这台电脑相同。不再使用的设备请及时撤销。

多次输入错误配对码会使所有设备的配对锁定几分钟，生成新配对码不会解除锁定。

## 在无头（Headless）Linux 服务器上运行 Papilot Connect

如果你希望在没有桌面环境和本地浏览器的 Linux 工作站、GPU 节点或云服务器上运行 Papilot，并通过笔记本或手机远程操作：

1. 在服务器上安装 Papilot（需 Node.js 22.22+、Git 与 TeX Live，执行 `npm install -g papilot`）。
2. 在 SSH 终端中通过设备授权码（Device Flow）登录并绑定这台服务器：

```sh
papilot connect login --label lab-gpu-1
```

在你的笔记本或手机浏览器中打开终端输出的链接完成授权。Papilot 会将启用配置持久化到 `~/.papilot/connect/config.json`，自动下载并校验固定版本的 `cloudflared`，并将服务器绑定到你的 Papilot Connect 账号。

3. 前台以 headless 模式运行，或安装为后台常驻服务（Linux 支持 `systemd --user`，macOS 支持 `launchd`）：

```sh
# 前台运行
papilot --headless

# 后台常驻服务
papilot service install
sudo loginctl enable-linger "$USER"   # Linux：允许退出 SSH 后保持运行并开机自启
```

常用运维命令：

- `papilot connect status`（支持 `--json`）、`papilot connect link`、`papilot connect unlink`、`papilot connect logout`
- `papilot service status`、`papilot service restart`、`papilot service logs`、`papilot service stop`
- `papilot doctor` 可同时检查已安装的 `systemd --user` / `launchd` 服务环境变量与数据目录。

服务启动后，在笔记本、台式机或手机的 Papilot 左侧设备切换器中即可直接切换到这台无头服务器（或直接访问其远程隧道 URL）。在 headless 模式（`--headless` / `PAPILOT_HEADLESS=1`，无 `DISPLAY` / `WAYLAND_DISPLAY` 的 Linux 主机自动启用）下，目录选择会自动使用内置网页目录浏览器，不会调用系统桌面弹窗。

## 手机与平板远程访问的工作原理

Papilot 服务端在你的主机电脑（Mac、Windows 或 Linux）上**仅绑定本地回环地址 `127.0.0.1`**。你的 `.tex` 源文件、Git 工作树、TeX 发行版与智能体登录状态全部留在主机上；手机或平板只需通过私有的 **Tailscale** 连接（或 SSH 隧道），用 Safari 或 Chrome 打开同一个工作区。

所有任务、对话草稿、PDF 批注与待审阅改动都保存在主机端，因此你可以在书桌前发起修改，走到路上拿出手机阅读排版对比、补一条批注或直接点 **Accept** 拍板。

## 配置私有 Tailscale 访问

1. 在运行 Papilot 的电脑与手机/平板上都安装 [Tailscale](https://tailscale.com/)，并登录同一个 tailnet 账号网络。
2. 查看主机的 MagicDNS 域名（如 `macbook.tailnet-name.ts.net`）以及你的 Tailscale 登录账号邮箱（可通过 `tailscale status` 或客户端查看）。
3. 为 Papilot 配置**完全一致的浏览器访问源（Origin）**与**允许访问的 Tailscale 账号**，再用 `tailscale serve` 将本地 `127.0.0.1:7274` 暴露给私有 tailnet：

```sh
export PAPILOT_PUBLIC_ORIGIN=https://your-host.your-tailnet.ts.net:8443
export PAPILOT_TAILSCALE_LOGIN=you@example.com
papilot service install   # macOS / Linux 注册后台常驻服务（其他系统可带着这两个变量启动 papilot）
tailscale serve --bg --https=8443 http://127.0.0.1:7274
```

4. 在手机或平板浏览器中打开 `https://your-host.your-tailnet.ts.net:8443` 即可使用。

### 安全与网络注意事项

- **切勿开启 Tailscale Funnel**：到达该端点的请求等同于你本人的本地操作权限。Papilot 会逐一核验本地 Tailscale 代理注入的 `Host`、`Origin` 与 Tailscale 身份标头，并**主动拒绝一切公网 Funnel 流量**。
- **加密 tailnet 内的 HTTP 备选方案**：若当前网络无法向 Let's Encrypt 申请证书，也可在加密 tailnet 内部改用 HTTP（设置 `PAPILOT_PUBLIC_ORIGIN=http://your-host.your-tailnet.ts.net:8081` 并执行 `tailscale serve --bg --http=8081 http://127.0.0.1:7274`）。阅读、批注与审阅功能均可正常使用，但依赖浏览器安全上下文（HTTPS）的特性（如推送通知和一键复制按钮）仅在 HTTPS 下可用。
- **macOS 防休眠与服务日志**：`papilot service install` 登录后自动启动并通过 `caffeinate -i` 防止系统空闲休眠中断任务（`papilot service stop` 可停止服务；日志位于 `~/.papilot/service.log` 与 `service.error.log`）。
- **不使用 Tailscale 时的 SSH 端口转发**：在客户端电脑执行 `ssh -N -L 7274:127.0.0.1:7274 user@your-host` 并保持终端开启，随后在浏览器访问 `http://localhost:7274`。

## 在手机或平板上阅读与审阅

![在手机端阅读论文、添加批注并拍板改动](../../assets/readme-showcase/why-phone.zh-CN.png)

- **紧凑标签切换**：窄屏下，**Manuscript** 顶部可在 **PDF**、**Notes** 与 **Git** 之间一键切换；打开具体任务后则在顶部切换 **Review** 与 **Chat**。
- **单手友好的审阅控制**：当前改动的 **Accept**、**Reject** 与 **Comment** 操作栏固定在屏幕底部，菜单以底部抽屉展开；使用 **Crop margins**（或审阅菜单中的 **Fit**）裁掉页边距后，正文字号会自动铺满手机屏幕宽度。
- **触屏输入与完成通知**：在触屏软键盘上按 **Enter** 默认换行，避免写到一半误点发送——写完后轻点右侧发送按钮即可。通过 HTTPS 访问时开启 **Settings → Notifications**，智能体提问或审阅就绪时即可收到推送提醒。
- **平台验证说明**：移动端布局、底部面板、触控选词与 Tailscale 权限校验均已通过 320 px 与 390 px 视口的 Chromium/WebKit 自动化测试；部分 iOS/Android 真机软键盘与手势边界场景仍在持续扩充实机验证。
