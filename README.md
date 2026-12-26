# InkLink Lite

用 iPad + Apple Pencil 控制 Windows 11 上的 Photoshop。轻量版：**一个网页 + 一条 WebSocket**，没有 WebRTC、没有连接码、没有额外依赖服务。

```
iPad Safari ──HTTP/WebSocket──► Node.js ──Koffi──► Windows Ink ──► Photoshop
  绘画 / 选择 / 屏幕预览          坐标映射         PT_PEN 或鼠标光标
```

## 快速开始

1. 电脑和 iPad 连同一个 Wi-Fi（优先 5 GHz）。
2. 双击 `start.bat`。首次运行会自动安装 `ws`、`koffi`、`jpeg-js`。
3. 控制台会打印 iPad 地址，例如：

   ```
   iPad URL  http://192.168.0.101:3000
   ```

4. iPad Safari 打开该地址。
5. 底部工具栏选择模式：

   - **绘画**：只接受 Apple Pencil，落笔才画，压感驱动线条。
   - **选择**：只移动 Windows 光标；笔移动时不按键，双击才点击；手指拖动=按住拖拽。
   - **屏幕**：显示电脑当前画面，便于定位。
   - **校准**：点电脑画面左上角和右下角，把 iPad 画布对齐到指定区域。
   - **全屏**：恢复整块 iPad 映射到整块电脑屏幕。

> 端口 3000 被占用或无权限时，会自动尝试 3001–3005，以控制台打印的地址为准。
> 首次运行 Windows 会询问是否允许 Node.js 访问专用网络，请允许。
> 建议 Safari 里“添加到主屏幕”后打开，可获得真正的全屏画板。

## 操作方式

| 输入 | 绘画模式 | 选择模式 |
| --- | --- | --- |
| Apple Pencil 落下并移动 | 画线 | 只移动光标，不按键 |
| Apple Pencil 原地抬起 | 一小段点 | 不点击，只定位 |
| 连续点两下 | 两个点 | Windows 双击 |
| 手指按下并移动 | 默认不响应 | 按住左键拖拽 |
| 手指原地抬起 | 默认不响应 | 单击 |

设计原因：Apple Pencil 每次按下都注入点击会导致无法“移动定位”。现在笔在选择模式下只发移动，双击才点击；需要拖拽窗口/选区时用一根手指按下并拖动。

## 屏幕映射

- 默认 `MAP_MODE=stretch`：整块 iPad 画布映射到整块 Windows 主屏，所以屏幕边缘和 iPad 边缘对齐。
- 如果 Pencil 落点有偏移，点工具栏 **校准**：先点电脑画面左上角，再点右下角。映射会保存到 iPad `localStorage`，下次打开继续使用。
- **全屏** 恢复默认铺满映射。
- 只操作 Windows 主显示器；多显示器暂未支持。

## 屏幕预览

选择模式会自动请求屏幕预览；切回绘画模式会自动关闭预览，也可手动点 **屏幕** 开关。实现方式：

- GDI `BitBlt` 捕获主屏；
- 在 Worker 线程里缩放并 JPEG 编码，避免阻塞输入路径；
- 默认 960×540、5 fps、质量 55，约 25–65 KB/帧；
- 二进制帧首字节 `0x01`，后面是 JPEG。

预览是**可选的**。关闭它可以进一步降低 Wi-Fi 带宽和 iPad 解码开销；绘画时是否会挡住 Photoshop 取决于你，想要纯纸张就关掉。

> 预览会把整块电脑屏幕发送到局域网里的 iPad。只在可信局域网使用，不要暴露到公网。

## 压感与输入后端

绘画模式启动时，`PenInjector` 尝试：

1. `CreateSyntheticPointerDevice(PT_PEN)` + `InjectSyntheticPointerInput`：有压感，写入 Photoshop。
2. 失败则鼠标降级：可以移动/拖拽，但**没有压感**。
3. `INPUT_BACKEND=log` 只本地预览，不写系统。

选择模式不经过 Windows Ink，使用独立的 `MouseController`（`SetCursorPos` + `mouse_event`），不会产生笔迹。

压感要求：

- Windows 10 1809+ / Windows 11。
- 从**普通桌面**运行 `start.bat`，不要从低权限 IDE/服务终端运行；Windows 会拒绝低完整性进程的合成输入。
- Photoshop 以管理员运行时，`start.bat` 也要以管理员运行。
- 若看到 `CreateSyntheticPointerDevice failed with Win32 error 5`，就是权限/完整性不匹配。

检查本机能力：

```bat
node tools\probe-pen.js
node tools\probe-pen.js --inject
```

`--inject` 会在屏幕中央画一笔测试线。退出码 2 表示没有合成笔设备，3 表示注入失败。

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 固定端口；不设置时 3000 失败自动尝试 3001–3005 |
| `INPUT_BACKEND` | `auto` | `auto` / `synthetic` / `mouse` / `log` |
| `MAP_MODE` | `stretch` | `stretch` 整屏铺满；`fit43` 保持 4:3 居中 |
| `SCREEN_PREVIEW` | `1` | `0` 关闭屏幕预览能力 |
| `SCREEN_FPS` | `5` | 预览帧率，1–10 |
| `SCREEN_WIDTH_PREVIEW` | `960` | 预览最大宽度，320–1600 |
| `SCREEN_QUALITY` | `55` | JPEG 质量，30–85 |

临时改端口：

```bat
set PORT=3005 && start.bat
```

测试用鼠标/手指（默认绘画模式只收笔）：

```
http://电脑IP:3000/?allowMouse=1
http://电脑IP:3000/?allowFinger=1
```

## 延迟

- 传输是单条二进制 WebSocket，`perMessageDeflate` 关闭，服务端开启 `TCP_NODELAY`。
- 每个 `pointermove` 及其合并事件立即发送；没有固定 60/120 Hz 节流。
- 屏幕预览在 Worker 中采集/编码，输入包不等待 JPEG 编码。
- 页面用应用层 ping 显示网络 RTT；没有做 iPad/电脑时钟同步，因此不显示端到端毫秒数。
- 想进一步降低：关闭屏幕预览、5 GHz Wi-Fi、关闭 iPad 低电量模式、电脑与 iPad 尽量靠近 AP、Photoshop 关闭不必要的平滑/防抖。

## 文件

```
server.js             HTTP + WebSocket + 映射 + 输入调度 + 预览广播
index.html            iPad 单页（HTML/CSS/JS 全内联）
lib/protocol.js       二进制协议、坐标映射、压感映射
lib/input.js          Koffi / Windows Ink，鼠标降级
lib/mouse.js          选择模式的光标移动/点击/拖拽
lib/screen.js         GDI 抓屏、缩放、JPEG 编码
lib/screen-worker.js  抓屏编码 Worker
tools/probe-pen.js    本机合成笔探针
start.bat             双击启动
package.json          仅 ws + koffi + jpeg-js
```

## 测试

```bat
node --check server.js
node --check lib\mouse.js
node --check lib\screen.js
node tools\probe-pen.js
```

自动化测试在完整版 `..\ipad-pen-tablet\test\` 中；轻量版没有重复测试框架。

## 安全与限制

- 服务监听局域网，没有登录/连接码；只在可信局域网使用，不要暴露到公网。
- 屏幕预览会把桌面画面发给已连接的浏览器，注意隐私。
- 同一时间建议只开一个 iPad 页面，避免多个输入源争用光标/Windows Ink。
- 无线链路、iPad 屏幕刷新和 Photoshop 自身平滑都会叠加延迟；软件路径已尽量短，但无法保证所有环境都低于 10 ms。
- 低权限终端下无法验证 Windows Ink 压感和光标控制；这是 Windows 完整性限制，不是协议问题。
- 仅支持主显示器；屏幕预览在部分受保护窗口（DRM）上可能显示黑屏。
