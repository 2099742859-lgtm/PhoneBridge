# PhoneBridge

[![CI](https://github.com/2099742859-lgtm/PhoneBridge/actions/workflows/ci.yml/badge.svg)](https://github.com/2099742859-lgtm/PhoneBridge/actions/workflows/ci.yml)
[![Android APK](https://github.com/2099742859-lgtm/PhoneBridge/actions/workflows/android.yml/badge.svg)](https://github.com/2099742859-lgtm/PhoneBridge/actions/workflows/android.yml)
[![Desktop app](https://github.com/2099742859-lgtm/PhoneBridge/actions/workflows/desktop.yml/badge.svg)](https://github.com/2099742859-lgtm/PhoneBridge/actions/workflows/desktop.yml)

把 Android 手机变成电脑的**无线摄像头、扬声器和麦克风**——全部走同一个局域网，不经过任何服务器。

> **直接下载**：<https://github.com/2099742859-lgtm/PhoneBridge/releases/latest>
> 里面有 Windows 安装包 / 便携版、macOS dmg、Linux AppImage/deb，以及手机 APK。

- **手机摄像头 → 电脑**：前摄 / 后摄随时切换，支持手电筒、镜像、截图、全屏
- **手机 = 电脑的真·摄像头**：内置 DirectShow 虚拟摄像头，微信 / Zoom / 浏览器 / OBS 的设备列表里直接选 `PhoneBridge Camera`
- **手机 = 电脑的真·麦克风**：经 VB-CABLE 虚拟声卡中转，任何软件都能把手机当麦克风录音
- **电脑声音 → 手机扬声器**：Windows 系统回环捕获（WASAPI loopback），手机当无线音箱用
- **手机语音 → 电脑输入**：手机端连续听写，识别结果实时打到电脑当前焦点窗口
- **局域网直连**：WebRTC 点对点，mDNS 自动发现 + 6 位配对码 / 扫码配对
- **GitHub OAuth 登录**：桌面端用 GitHub Device Flow 授权，配对码与设备绑定到账号

## 让电脑把手机当硬件用

| 想要的效果 | 做法 | 依赖 |
| --- | --- | --- |
| 摄像头出现在**任何软件**的设备列表 | 下载 `PhoneBridge-vcam-*.zip`，解压后右键 `install.bat` → 以管理员身份运行（一次性注册），之后在软件里选 `PhoneBridge Camera` | 无 |
| 手机当**系统麦克风** | 装免费的 [VB-CABLE](https://vb-audio.com/Cable/)，桌面端点「手机麦克风 → 电脑」，选 `CABLE Input`；录音软件里选 `CABLE Output` | VB-CABLE |
| 手机当**扬声器** | 桌面端点「开始推送」，手机端音量可调 | 无 |

> 为什么麦克风要绕一圈：Windows 不允许用户态程序凭空造音频设备，那需要签名内核驱动（EV 证书 + 微软认证）。虚拟声卡中转是唯一不需要我们发驱动的做法。
> 摄像头则没这个问题——DirectShow 滤镜就是普通的 in-proc COM DLL，一次 `regsvr32` 即可。

**画质**：手机端可在画面左上角切换 720p / 1080p / 2K，默认 1080p。桌面端右上角 HUD 会显示实际分辨率、码率和 RTT。

---

## 架构

```
┌────────────────────────────┐            ┌──────────────────────────────┐
│  Android (Kotlin/Compose)  │            │  Desktop (Electron)          │
│                            │            │                              │
│  Camera2 ──┐               │            │   ┌── 主进程 ──────────────┐  │
│  Mic ──────┼─ WebRTC ──────┼── UDP ─────┼───┤ LAN Hub (HTTP + WS)    │  │
│  Speaker ◄─┘   (P2P)       │            │   │  · GitHub OAuth        │  │
│                            │            │   │  · 配对 / 设备令牌      │  │
│  SpeechRecognizer ─┐       │            │   │  · 信令中继            │  │
│                    └─ DataChannel ──────┼───┤  · mDNS 广播           │  │
│  控制指令 ◄────────┘       │            │   └────────────────────────┘  │
└────────────────────────────┘            │   ┌── 渲染进程 ────────────┐  │
                                          │   │  RTCPeerConnection     │  │
                                          │   │  系统声音回环捕获      │  │
                                          │   │  文字注入 (剪贴板+粘贴)│  │
                                          │   └────────────────────────┘  │
                                          └──────────────────────────────┘
```

关键设计：**电脑端永远是 offerer**，它发布三条 m-line：

| m-line | 方向 | 用途 |
| --- | --- | --- |
| video | recvonly | 接收手机摄像头 |
| audio | recvonly | 接收手机麦克风（预留给后续 PC 端 ASR） |
| audio | sendonly | 把电脑系统声音推给手机 |

手机只需把摄像头 / 麦克风轨道挂到对应的 transceiver 上并 answer，重连逻辑也就变成「重新发一个 offer」。

## 目录结构

```
packages/
  server/    局域网中枢：GitHub OAuth Device Flow、JWT、配对码、WebSocket 信令、mDNS
  desktop/   Electron 桌面端（主进程 + preload + 渲染层）
  android/   Android 客户端（Compose + libwebrtc）
scripts/
  e2e-hub.mjs   中枢端到端冒烟测试（20 项断言，CI 会跑）
.github/workflows/
  ci.yml / desktop.yml / android.yml / release.yml
```

---

## 快速开始

### 1. 电脑端

```bash
npm install
npm run dev          # 编译并启动 Electron
```

首次启动会弹出登录框：

- **使用 GitHub 登录**：走 OAuth Device Flow（需要先配置 Client ID，见下文）
- **跳过登录（本地模式）**：不配置任何东西也能立刻用，账号为 `local`

启动后左侧会显示 **6 位配对码 + 二维码 + 局域网地址**。

打包安装包：

```bash
npm run dist:win     # Windows: NSIS 安装包 + 免安装版
npm run dist         # 当前平台
```

### 2. 手机端

**方式 A：下载现成的 APK（最省事）**

打开 <https://github.com/2099742859-lgtm/PhoneBridge/releases/latest>，下载 `PhoneBridge-1.0.0.apk` 装到手机。

这是**正式签名的 release 包**，不是 debug 包：体积更小、可长期升级覆盖安装。

**方式 B：GitHub Actions 编译**

进入 `Actions → Android APK → 最新一次运行 → Artifacts`，下载 `phonebridge-apk`。

**方式 C：本地编译**

```bash
cd packages/android
./gradlew assembleDebug        # wrapper 已提交进仓库，无需再生成
# 产物：app/build/outputs/apk/debug/app-debug.apk
```

或用 Android Studio 直接打开 `packages/android`。

### 3. 配对

1. 手机和电脑连**同一个 Wi-Fi**（不要一个连 5G 一个连 2.4G 的不同网段，也不要用手机热点给电脑）
2. 电脑端复制 6 位配对码
3. 手机端填 IP + 端口 + 配对码 → 点「连接」
   - IP 就是电脑端左侧显示的地址（如 `192.168.1.20`）
   - 也可以点「同一网络下发现」里自动搜到的设备
   - 用任意扫码器扫电脑上的二维码，会直接打开 App 并填好参数
4. 连接成功后：手机出现自己的画面预览，电脑出现「已连接」，系统声音自动开始推送

---

## GitHub OAuth 配置（桌面端登录）

1. 打开 <https://github.com/settings/developers> → **New OAuth App**
   - Application name：`PhoneBridge`
   - Homepage URL：`http://localhost:8787`
   - Authorization callback URL：`http://localhost:8787/`（Device Flow 不用回调，但必填）
2. 创建后进入应用详情，勾选 **Enable Device Flow**（必须，否则拿不到验证码）
3. 把 Client ID 配给桌面端，任选一种：
   - 环境变量：`PHONEBRIDGE_GITHUB_CLIENT_ID=Ov23li...`
   - 文件：写入 `packages/desktop/assets/github-client-id.txt`（打包时会带进安装包）

> Device Flow 不需要 Client Secret，所以安装包里没有密钥，分发是安全的。

---

## 用 OAuth 推送代码到 GitHub

本项目**不使用账号密码**，全部走 OAuth 设备码授权：

```bash
# 1. 安装 GitHub CLI（Windows）
winget install --id GitHub.cli -e

# 2. 浏览器 OAuth 登录：终端会打印一次性验证码，浏览器里粘贴确认
gh auth login --hostname github.com --git-protocol https --web

# 3. 建仓库并推送（首次）
gh repo create PhoneBridge --private --source=. --remote=origin --push

# 之后日常推送
git push
```

`gh auth login --web` 用的就是 OAuth Device Flow：终端只拿一个短期验证码，令牌由 GitHub 直接下发给 `gh`，不会经过任何中间人，也不会写进仓库。

如果想手动验证：

```bash
gh auth status
git remote -v
```

---

## CI / CD

| 工作流 | 触发 | 产物 |
| --- | --- | --- |
| `ci.yml` | push / PR | 类型检查 + 中枢 20 项端到端测试 |
| `desktop.yml` | push / PR | Windows `.exe`、macOS `.dmg`、Linux `.AppImage/.deb` |
| `android.yml` | push / PR | `app-debug.apk` / `app-release.apk` |
| `vcam.yml` | push / PR（改动 `packages/vcam`） | Windows 虚拟摄像头 DLL |
| `release.yml` | 打 tag `v1.0.0` | 汇总所有产物到 GitHub Release |

发布一个版本：

```bash
git tag v1.0.0
git push origin v1.0.0
```

`release.yml` 会把三平台安装包和 APK 汇总到 GitHub Release，用户可以直接下载。

> CI 踩过的两个坑，已在工作流里修掉，备忘：
> 1. `android-actions/setup-android@v3` 会执行 `sdkmanager tools`，新版 cmdline-tools 已删除该包 → 改用 runner 预装 SDK
> 2. `gradle wrapper` 会解析 AGP 全量插件类路径，共享 runner 的出口 IP 常被 Maven Central 限流 429 → wrapper 改为提交进仓库

**Android 签名**。仓库里已经配好了一套固定签名密钥，CI 每次都用它签 release APK，所以升级覆盖安装不会失败。四个 Secret：

| Secret | 内容 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | keystore 文件的 base64（PKCS12） |
| `ANDROID_KEYSTORE_PASSWORD` | keystore 密码 |
| `ANDROID_KEY_ALIAS` | 密钥别名 |
| `ANDROID_KEY_PASSWORD` | 密钥密码（PKCS12 与 store 密码相同） |

换一套自己的密钥：

```bash
# 生成 PKCS12（有效期 30 年）
openssl req -x509 -newkey rsa:2048 -sha256 -days 10950 -nodes \
  -keyout key.pem -out cert.pem -subj "/CN=PhoneBridge/O=PhoneBridge/C=CN"
openssl pkcs12 -export -in cert.pem -inkey key.pem \
  -name phonebridge -out phonebridge-release.p12 -passout pass:你的密码

gh secret set ANDROID_KEYSTORE_BASE64 --body "$(base64 -w0 phonebridge-release.p12)"
gh secret set ANDROID_KEYSTORE_PASSWORD --body '你的密码'
gh secret set ANDROID_KEY_PASSWORD --body '你的密码'
gh secret set ANDROID_KEY_ALIAS --body 'phonebridge'
```

> 换密钥后已装的手机会因为签名不同而无法覆盖安装，需要先卸载。
> **务必自己备份 keystore 和密码**——丢了就再也不能给已发布的 App 发升级包。

---

## 常见问题

**手机连不上电脑**
- 确认同一网段：手机 `192.168.1.x`、电脑也得是 `192.168.1.x`
- Windows 防火墙会拦入站：首次运行允许「专用网络」，或手动放行 8787 端口
  ```powershell
  New-NetFirewallRule -DisplayName "PhoneBridge" -Direction Inbound -LocalPort 8787 -Protocol TCP -Action Allow -Profile Private
  ```
- 公司/校园 Wi-Fi 常开 AP 隔离（client isolation），此时设备之间互相不可见，只能改用手机热点给电脑连

**电脑端看不到画面 / 一直「协商中」**
- WebRTC 需要 UDP 直连。若网络禁止 UDP，只能靠 STUN 打洞，成功率下降
- 检查是否开了 VPN / 代理软件的 TUN 模式，它会改路由导致 ICE 失败
- 两端都在同一 NAT 后，正常情况下 host candidate 就够用，无需 TURN

**手机听不到电脑声音**
- Windows：正常应自动工作（WASAPI loopback）
- macOS：需要在「系统设置 → 隐私与安全性 → 屏幕录制」里授权（系统声音回环走的是屏幕捕获权限）
- Linux：Chromium 不支持 loopback，会退化为「只推画面」

**语音输入没反应**
- 手机上第一次点「开始语音输入」要允许麦克风权限
- Android 自带的语音识别在部分机型上需要联网，且中文需要系统装好中文识别包
- 听写时 WebRTC 麦克风会被临时关闭（Android 同一时刻只能有一个录音者）

**关掉窗口后手机还连着**
这是设计如此：关窗口只是最小化到托盘，中枢继续跑，托盘右键「退出」才真正结束。

---

## 安全说明

- 所有流量都在局域网内，媒体走 WebRTC DTLS-SRTP 加密
- 配对码 6 位、5 分钟过期、只能用一次，连续试错 5 次即失效
- 手机拿到的是独立设备令牌，可在电脑端「已配对设备」里单独解除，不影响桌面端登录
- 中枢只监听局域网，不向外网暴露；如要跨网使用请自行加 TURN / 内网穿透，并注意令牌泄露风险

## License

MIT
