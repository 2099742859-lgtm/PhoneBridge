# 协议说明

所有消息都是 JSON 文本。信令走 WebSocket（`ws://<pc>:8787/ws`），媒体走 WebRTC，控制与听写文字走 DataChannel。

## 1. HTTP 接口

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/health` | - | 存活探测 |
| GET | `/api/info` | - | 名称、版本、端口、本机所有局域网地址 |
| POST | `/api/auth/device/start` | - | 启动 GitHub Device Flow，返回 `user_code` / `verification_uri` / `device_code` |
| POST | `/api/auth/device/poll` | - | 轮询授权结果，`{deviceCode}`；成功后返回桌面端 JWT |
| POST | `/api/auth/local` | - | 未配置 OAuth 时的本地账号，返回 JWT |
| GET | `/api/me` | Bearer | 当前账号 |
| GET | `/api/pair/code` | Bearer | 生成 6 位配对码（5 分钟 TTL） |
| POST | `/api/pair/redeem` | - | 手机用配对码换取设备令牌 |
| GET | `/api/devices` | Bearer | 已配对设备列表 |
| DELETE | `/api/devices/:id` | Bearer | 解除某个设备 |
| GET | `/` | - | 手机浏览器可访问的落地页（若目录里有 `app-debug.apk` 会显示下载按钮） |

JWT 为 HS256，密钥在 `store.json` 首次启动时随机生成。桌面端令牌 `role=desktop`，手机令牌 `role=phone` 且带 `did`（设备 id）。

## 2. WebSocket 握手

```
ws://<pc>:8787/ws?token=<JWT>&name=<设备名>&platform=<android|windows|macos|linux>
```

令牌非法直接 `close(4401)`；设备被解除则 `close(4403)`。成功后服务端立即推送 `hello.ok`。

## 3. 客户端 → 中枢

```jsonc
{ "type": "signal",  "to": "<peerId>", "kind": "offer|answer|candidate", "payload": { } }
{ "type": "control", "to": "<peerId>", "action": "camera.facing", "value": "back" }
{ "type": "ping", "ts": 1730000000000 }
{ "type": "bye" }
```

## 4. 中枢 → 客户端

```jsonc
{ "type": "hello.ok", "peerId": "...", "role": "desktop|phone",
  "account": { "id": "...", "login": "...", "avatarUrl": "..." },
  "peers": [ { "peerId": "...", "role": "phone", "name": "...", "platform": "android" } ],
  "hub": { "name": "PhoneBridge", "version": "1.0.0", "port": 8787 } }

{ "type": "peer.joined", "peer": { } }
{ "type": "peer.left",   "peer": { } }
{ "type": "signal",  "from": "<peerId>", "kind": "answer", "payload": { } }
{ "type": "control", "from": "<peerId>", "action": "voice.start", "value": null }
{ "type": "error", "code": "no_peer", "message": "..." }
{ "type": "pong", "ts": 1730000000000 }
```

中枢只做同账号内的转发，跨账号直接返回 `no_peer`。

## 5. DataChannel（`ctl`，由桌面端创建）

```jsonc
// 手机 → 电脑
{ "type": "hello",  "device": "Xiaomi 14", "platform": "android", "appVersion": "1.0.0" }
{ "type": "stt",    "text": "帮我把这段翻译一下", "final": true, "lang": "zh-CN" }
{ "type": "camera", "facing": "back", "torch": false }

// 电脑 → 手机
{ "type": "cmd", "action": "camera.facing", "value": "front" }
{ "type": "cmd", "action": "torch",         "value": true }
{ "type": "cmd", "action": "voice.start" }
{ "type": "cmd", "action": "voice.stop" }
{ "type": "cmd", "action": "volume",        "value": 0.6 }
```

`stt` 的 `final=false` 是实时预览，`final=true` 才会触发电脑端文字注入。

## 6. 媒体协商

1. 手机连上后，桌面端收到 `peer.joined` → 新建 `RTCPeerConnection`
2. 桌面端依次添加：`video recvonly`、`audio recvonly`、`audio sendonly`（系统声音轨道）
3. 发送 offer
4. 手机 `setRemoteDescription` 后，按 transceiver 的 `mediaType + direction` 找到两个可发送的 m-line，分别挂上摄像头轨道和麦克风轨道
5. 手机 createAnswer → 回传 → ICE 交换完成

方向判定不依赖 m-line 顺序：

- `mediaType=video && direction != recvonly` → 摄像头
- `mediaType=audio && direction != recvonly` → 麦克风
- 剩下那条 `audio`（`direction == recvonly`）就是电脑推过来的系统声音

## 7. 配对码格式

```
phonebridge://pair?host=192.168.1.20&port=8787&code=123456
```

二维码内容就是这个 URI，App 已注册该 scheme，任何扫码器扫完都会直接唤起 App 并填好参数。
