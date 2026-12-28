# 离线翻译与 Steam 启动排障

## 面板不见了 / 主题插件导致窗口不出现

面板使用独立的 Shadow DOM 样式，主题插件无法再隐藏或改写面板。如果面板仍没出现：先按 **Alt+Shift+T** 重新显示（收起时会展开）。

在 Steam 内置浏览器里打开网页版工坊（`https://steamcommunity.com/workshop/...` 或 `sharedfiles/filedetails/...`）或商店新闻（`https://store.steampowered.com/news/app/...`）时，0.4.1 起无需刷新也会自动挂载面板；若刚升级，请先退出并重启 Steam 再测试。商店购买/收银台页（`checkout.steampowered.com`）不注入。

仍无效时，打开 `Steam\millennium\config\haijing-tools.log` 查看最近的事件并反馈给作者：
- `plugin.load version=0.4.2` / `plugin.frontend_start`：后端与前端是否加载。
- `bridge.attach`：是否成功给网页版 target 注入脚本；`bridge.inject_failed` 会带失败原因。
- `bridge.page_start` / `panel.mount version=0.4.2 url=...`：网页主世界是否启动、面板是否挂载。
- `panel.mount` / `lifecycle.*`：库内更新弹窗等 `steamloopback.host` 页面的挂载情况。

面板可见后，底部「运行日志（排查问题用）」可以复制或导出同样内容。

**公告阅读器打不开或没有内容（0.4.2 起）**：在游戏库「新情报速递」、更新公告弹窗或商店游戏新闻页，先按 **Alt+Shift+T** 显示面板，再点击面板上的「公告阅读器」。阅读器从 Steam 官方公告接口读取内容，需要能访问 `store.steampowered.com`；若页面没有识别出游戏 AppID，可在阅读器顶部手动输入游戏 AppID 后点「读取」。日志里对应 `reader.open`、`reader.list`、`reader.article` 事件，失败时看 `reader.list_failed` / `reader.article_failed` / `reader.translate_unit_failed` 的原因。

日志只记录插件事件和错误摘要，不包含原文、译文、账号、Cookie 或密钥；本机用户名路径与邮箱已脱敏。发送前仍可自行检查一遍。

0.3.9 起先运行包内「体检.cmd」，反馈时附「导出诊断报告.cmd」生成的报告和完整错误截图。Steam 无法启动可使用醒目入口「Steam打不开-先点我-停用海京Tools.cmd」；仍保留原停用/恢复脚本。见 [安装体检与下载恢复](INSTALLER.md)。

**反馈错误请附实际出错窗口截图**：保留工具版本、翻译源、完整报错，补充页面链接、操作步骤和是否使用 302 / 加速器。遮住账号、邮箱、订单和密钥，不要提供密码、Cookie、验证码。Steam 没有窗口时请说明点击后的现象；模板见 [问题反馈说明](BUG_REPORT.md)。

## 本地模型提示失败

- **未连接到服务**：先运行「启动离线翻译.cmd」。这不代表模型文件丢失，也不需要马上重新下载模型。启动失败时保留窗口里的错误文字。
- **繁忙**：前一批推理尚未结束。稍等再试，避免连续点击或清缓存。
- **超时**：本批未在等待时间内完成，服务可能仍在计算。先等待；持续超时可用新版包的「停止离线翻译.cmd」停止服务，再启动。
- **推理失败**：停止并重新启动服务；仍失败时提供 `%LOCALAPPDATA%\HaijingTools\offline\server-error.log`。分享日志前检查是否有个人路径等信息。

0.3.5 升级服务：运行新版包里的停止脚本，再运行启动脚本。启动脚本会复制新版 `server.py` 到私有环境，已有模型和环境保留。

## 安装后 Steam 无法打开

先区分：完全没有窗口/闪退，还是有窗口但无法登录/联网。不要直接把两者都归因于加速器。

1. 完全退出 Steam；若没有窗口却残留进程，可在任务管理器结束 Steam。
2. 从本安装包运行「停用海京Tools.cmd」，再启动 Steam。该脚本将本插件改名备份，不动游戏、模型、Millennium 或其他插件。
3. 若恢复了，保持海京Tools停用，并反馈版本、错误截图以及 Millennium 日志。运行「恢复海京Tools.cmd」可以撤销停用。
4. 若仍打不开，还需隔离框架本身。按 [Millennium 官方 Windows 卸载说明](https://docs.steambrew.app/users/parting-ways/uninstall)，使用其官方安装器卸载 Millennium，再测试原生 Steam。此步骤会影响框架下其他插件，不是停用海京Tools。
5. 如果原生 Steam 仍打不开，再按 [Steam 官方客户端排障](https://help.steampowered.com/en/faqs/view/29A6-F529-F956-6292) 继续检查。

Millennium 官方说明提到首次设置网络、框架/插件兼容以及 Steam 测试版界面变动等可能性，见 [官方排障说明](https://docs.steambrew.app/users/getting-started/troubleshooting)。这些是排查方向，不是对某位玩家故障的确诊。

## 安装包旧版本没有停用脚本

Steam 完全退出后，可先运行旧包里的 `Uninstall.cmd`，只卸载海京Tools。若需可撤销停用，使用 0.3.5 及更新包的停用/恢复脚本；不必先运行安装程序。


## DNS_PROBE_STARTED / DNS_PROBE_FINISHED_NXDOMAIN

这两个错误名不能给出具体失败的域名。请保留包含 Steam 地址栏的完整错误页面截图；B站把错误文字生成的搜索链接不是 Steam 出错地址。

SteamCommunity 302 作者说明其部分模式会修改 hosts 或重定向 DNS，因此它属于需要隔离检查的网络组件；不能仅凭装了两个工具就认定存在兼容冲突。来源：https://www.dogfight360.com/blog/18682/amp/

保持 302 的设置不变，先完全退出 Steam，用本包「停用海京Tools.cmd」只停用海京Tools，再重开同一页面。如果恢复，保留版本和错误信息供继续定位；如果仍失败，继续按上面的官方方法隔离 Millennium 框架。若需要单独测试 302，应在其软件内正常停止服务并使用相同页面比较，不要直接删除其文件或盲目修改系统 DNS/hosts。

0.3.6 本地服务按需启动只访问 127.0.0.1，不依赖社区站点 DNS。它解决离线服务未运行的使用问题，不代表解决了玩家尚未确诊的 DNS 故障。
