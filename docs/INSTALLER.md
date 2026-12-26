# 安装体检与下载恢复

## 安装结束看哪里

安装摘要明确区分“文件已安装，还需启用”和“失败阶段”。窗口由 pause 保留，摘要另存于 `%LOCALAPPDATA%\HaijingTools\installer\last-install-summary.txt`。启动 Steam → Millennium → Plugins → 启用海京Tools，然后在支持页面确认 0.4.0 面板并翻译一段。

安装器自动读取 HKCU 或 HKLM 的 Steam 注册信息；识别不到时可在解压目录运行 `Install.cmd -SteamPath "E:\Steam"`。

## 体检与报告

- 双击「体检.cmd」只读检查安装文件、插件哈希、模型必要文件、运行环境文件、本地健康响应和框架加载。
- “通过”只代表该项事实；文件存在不等于已启用，健康响应不保证本次推理成功。运行环境存在时不会执行私有 Python 来检查依赖，实际能力待翻译确认。
- “待确认”可能只是 Steam 未启动、本地服务未运行或未配置本地模型；在线翻译仍可使用。
- 端口有响应但身份不匹配时会提示冲突，不会结束不明进程。
- 双击「导出诊断报告.cmd」，在安装包目录生成 JSON。报告不含账号、本机路径、日志、进程命令行、代理配置或页面内容；发送前仍请检查。截图需遮住隐私。
- 若插件与包内文件不同，可能是另一版本；不是直接判为损坏。

## 下载失败

下载进度会区分框架、uv、Python/依赖和英中模型。框架、uv 和模型先复用通过哈希校验的文件，未完成内容保存在 `.part`；重新运行时尝试 HTTP Range 续传。不支持续传的服务器会从头重下，错误范围拒绝拼接，内容必须通过固定 SHA256 才使用。Python 和依赖下载由 uv 管理缓存与重试，不宣称所有下载都支持续传。

失败后先检查连接，再重跑；不要删除整个离线目录。默认连接失败会仅对该次下载尝试直连，不修改系统 DNS、hosts 或代理。不提供未经校验的第三方镜像。

手动下载仅从以下官方源获取：

- [Millennium 3.6.3 Windows x86_64 ZIP](https://github.com/SteamClientHomebrew/Millennium/releases/tag/v3.6.3)：放到 `%LOCALAPPDATA%\HaijingTools\downloads\millennium-v3.6.3-windows-x86_64.zip` 后重跑；或运行 `Install.cmd -FrameworkArchivePath "压缩包完整路径"`。已有框架保留，安装器不自动升级。
- [uv 0.13.5 Windows MSVC ZIP](https://github.com/astral-sh/uv/releases/tag/0.13.5)：手动下载后改名为 `uv.zip`，放到 `%LOCALAPPDATA%\HaijingTools\offline\uv.zip`。
- 英中模型：从本项目 Release 下载 `translate-en_zh-1_9.argosmodel`，放到 `%LOCALAPPDATA%\HaijingTools\offline\translate-en_zh-1_9.argosmodel`。含模型包已附带此文件。

模型完整时直接保留，不重复下载或解压；运行环境可用时复用。新安装脚本不会主动升级已安装的 Millennium，因此旧框架仍需按官方说明单独更新。

## Steam 无法启动

完全退出残留 Steam 进程后，运行「Steam打不开-先点我-停用海京Tools.cmd」。该入口和原来的停用脚本使用同一实现，只移动本插件并保留备份。恢复用「恢复海京Tools.cmd」。仍打不开时按 [启动排障](TROUBLESHOOTING.md) 继续隔离框架或网络；不能承诺停用后必定恢复。
