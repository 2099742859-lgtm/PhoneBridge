# 架构与取舍

## 为什么是「电脑端做 offerer」

两种方案都可行：

- **手机 offer**：手机天然拥有摄像头/麦克风，offer 里带 sendonly 轨道很自然；但电脑要推系统声音，就得在 answer 里往 `recvonly` 的 m-line 上 `replaceTrack`，且手机先连、电脑后连时没人发起协商。
- **电脑 offer**（本项目采用）：电脑把三条 m-line 一次写死（收画面、收麦克风、发系统声音），手机只是把轨道挂上去并 answer。

选后者的原因：

1. **重连简单**。手机上线/掉线/换网，电脑只要重新 `createOffer`，不需要任何 renegotiation 状态机。
2. **手机端代码更薄**。Android 侧不需要维护「什么时候该 offer」的逻辑，只要响应 offer。
3. **系统声音的轨道可以按需替换**。用户点「停止推送」时 `replaceTrack(null)` 即可，不用改 SDP 结构。

代价：电脑端必须先拿到系统声音轨道才能发 offer。做法是先 `getDisplayMedia`（Electron 主进程通过 `setDisplayMediaRequestHandler` 返回 `audio: 'loopback'`），拿不到就只发视频两条 m-line，仍然可用。

## 为什么文字注入用剪贴板 + 粘贴

Windows 上模拟键盘输入有两条路：

- `SendKeys` 逐字符发送：中文、emoji 全部失败，因为虚拟键码不覆盖 Unicode。
- 剪贴板 + `Ctrl+V`：任意 Unicode 都能进目标窗口，缺点是会临时占用剪贴板（用后恢复原内容）。

所以 `input-injector.ts` 采用后者，并且在粘贴完成后 350ms 把原剪贴板内容写回去。

> macOS 需要在「辅助功能」里授权，Linux 需要 `xdotool`。

## 为什么语音识别放在手机端

电脑端做 ASR 需要额外塞一个 whisper 模型（几百 MB）或调用云 API（要密钥、要联网）。

而 Android 系统自带 `SpeechRecognizer`，中文识别质量好、离线可用、零依赖。所以：

1. 手机点「开始语音输入」→ 暂停 WebRTC 麦克风轨道（Android 同一时刻只允许一个录音者）
2. `SpeechRecognizer` 连续听写，partial 结果实时通过 DataChannel 推给电脑做预览
3. `final` 结果到达电脑 → 写入面板 + 按需注入到焦点窗口

代价：手机必须在旁边（本来也是前提）。后续若要「手机只当麦克风、电脑本地跑 ASR」，把 `audio recvonly` 那条 m-line 接上 whisper.cpp 即可，协议已经预留。

## 安全模型

| 关注点 | 做法 |
| --- | --- |
| 桌面端身份 | 本机账号（离线）：首次启动由中枢签发 JWT，密钥只存在本机 |
| 手机身份 | 一次性 6 位配对码 → 独立设备令牌（JWT，含 `did`） |
| 设备撤销 | 标记 `revoked` 并立即断开该设备的 WebSocket（4403），列表同步移除；手机收到 4403 后清除令牌回到配对页 |
| 媒体加密 | WebRTC 强制 DTLS-SRTP |
| 传输范围 | 只监听局域网，不依赖公网；`network_security_config` 仅放行明文（局域网无证书） |
| 配对码爆破 | 6 位 + 5 分钟 TTL + 单次使用 + 5 次错误即销毁 |

## 已知限制

- **Linux 无法捕获系统声音**：Chromium 的 loopback 只支持 Windows/macOS 13+。Linux 上会退化为「只推画面」。
- **AP 隔离网络不可用**：公司/校园 Wi-Fi 常见，属于网络策略问题，App 无法绕过。
- **没有 TURN**：跨网段/跨 NAT 需要自建 TURN，本项目定位是同局域网。
- **语音识别依赖系统服务**：部分国产 ROM 需要手动安装 Google 语音服务或使用自带识别引擎。
- **Android 无前台服务**：目前依赖屏幕常亮，切后台可能被系统冻结摄像头。后续可加 `foregroundServiceType="camera|microphone"`。
