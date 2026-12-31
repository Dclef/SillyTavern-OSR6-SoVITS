# st-osr6-sovits — OSR6 / SR6 + GPT-SoVITS 酒馆联动（纯前端扩展）

## 一键安装（推荐）

在 SillyTavern 右侧点击 **扩展（Extensions）→ 安装扩展（Install extension）**，直接粘贴本仓库链接：

```
https://github.com/Dclef/SillyTavern-OSR6-SoVITS
```

安装后刷新页面即可在扩展面板看到 **OSR6 + GPT-SoVITS 联动**。


在桌面版 Chrome / Edge 中运行的 SillyTavern 第三方扩展：

- 角色回复里的 `<motion .../>` 标签 → 本地 50Hz 六轴运动引擎 → TCode（`L0 L1 L2 R0 R1 R2`）
- 本地 GPT-SoVITS（`api_v2.py`）按句合成语音，**每句音频真正开始播放时**才切换该句的动作
- 内置六轴实时波形模拟器（Mock），没有真机也能完整调试
- 真机通过浏览器 WebSerial 直连 USB（115200）
- 安全保护全部在本地执行：单轴反向 → 每轴软限位（约束物理行程）→ 全局强度上限（默认 40%）→ 每轴速度钳制、看门狗超时回中、急停锁定

## 安装

1. 解压 `st-osr6-sovits.zip`，把整个 `st-osr6-sovits` 文件夹放进：
   `SillyTavern/public/scripts/extensions/third-party/`
   （即 `third-party/st-osr6-sovits/manifest.json` 存在）
2. 重启 SillyTavern，刷新页面。
3. 打开右侧「扩展」面板，找到 **OSR6 + GPT-SoVITS 联动**。

> 扩展只通过 `SillyTavern.getContext()` 调用酒馆 API，不依赖 `../../../../script.js` 这类相对路径。

## 开发阶段：不用真机测试

1. 「输出」保持 **Mock 模拟器**。
2. 点击 `idle / stroke / tease / orbit / deep / stop` 按钮，观察下方六轴波形、数值和最后一行 TCode。
3. 点击「演示一段带标签的回复」，会按句播放示例（未配置 SoVITS 或关闭 TTS 时按阅读速度推进），可以看到每句开始时动作切换、结束后回到 idle。
4. 拖动「手动强度」「全局强度上限」，修改每轴软限位 / 反向，观察波形变化。
5. 点「急停」或右下角悬浮「急停」（页面右下固定按钮）：输出立即锁定，模拟器记录 `DSTOP`；按钮变为「解除急停锁定」，解除后保持停止状态，不会自动恢复动作。

也可以在浏览器控制台调试：`stOsr6Sovits.engine`、`stOsr6Sovits.queue`、`stOsr6Sovits.mock`。

## 配置 GPT-SoVITS

1. 启动 API：在 GPT-SoVITS 目录运行
   ```
   python api_v2.py -a 127.0.0.1 -p 9880
   ```
2. 在扩展里填写：
   - API 地址：`http://127.0.0.1:9880/tts`
   - `text_lang`：`zh`
   - 参考音频路径：GPT-SoVITS **所在电脑上**的 wav 路径（api_v2 要求必填）
   - 参考音频文本、`prompt_lang`
3. 点击「测试 TTS」，能听到声音即配置成功。
4. 情绪映射（可选）：`<motion emotion="whisper"/>` 会查这个 JSON，找不到就用默认参考音频。
   ```json
   {
     "whisper": { "ref_audio_path": "D:/GPT-SoVITS/refs/whisper.wav", "prompt_text": "参考音频里说的话", "prompt_lang": "zh" },
     "happy":   { "ref_audio_path": "D:/GPT-SoVITS/refs/happy.wav",   "prompt_text": "", "prompt_lang": "zh" }
   }
   ```

### CORS 说明

SillyTavern（通常 `http://127.0.0.1:8000`）和 GPT-SoVITS（`http://127.0.0.1:9880`）端口不同，属于跨域请求。当前 GPT-SoVITS 官方 `api_v2.py` **没有启用 CORS 中间件**，浏览器可能拦截请求。扩展默认「自动」：先直连，失败后改走 SillyTavern 自带的 `/proxy/`。

两种解决办法，任选其一：

- **酒馆代理**：在 `SillyTavern/config.yaml` 设置 `enableCorsProxy: true`，重启酒馆；扩展 CORS 选项保持「自动」或选「总是走酒馆 /proxy」。
- **给 SoVITS 开 CORS**：在 `api_v2.py` 中 `APP = FastAPI()` 之后加入：
  ```python
  from fastapi.middleware.cors import CORSMiddleware
  APP.add_middleware(
      CORSMiddleware,
      allow_origins=["http://127.0.0.1:8000", "http://localhost:8000"],
      allow_methods=["*"],
      allow_headers=["*"],
  )
  ```

如果 TTS 失败，扩展会自动退回「按阅读速度推进动作」，动作联动不会中断。

## 让模型输出动作标签

在「对话与提示词」里点「复制提示词」，粘贴到角色卡的系统提示、预设或世界书；也可以勾选「自动注入下方动作提示词」。

```text
【设备联动规则】
你正在与用户进行角色扮演，并且可以通过一台六轴体感设备回应用户。请遵守以下规则：
1. 当你希望设备的动作发生变化时，在对应句子的前面插入一个动作标签，格式如下：
<motion mode="模式" speed="速度" depth="幅度" twist="扭转" intensity="强度" emotion="情绪" transition="过渡毫秒"/>
2. 参数说明（全部可选，不写则沿用上一句）：
- mode：idle（轻柔待机）/ stroke（规律往复）/ tease（轻浅挑逗、节奏多变）/ orbit（六轴环绕）/ deep（缓慢深入）/ stop（平滑停止回中）
- speed：0–100，动作速度
- depth：0–100，动作幅度
- twist：0–100，扭转幅度
- intensity：0–100，整体强度
- emotion：本句语音的情绪，例如 normal / whisper / happy / shy，用于切换参考音频
- transition：0–10000，切换到新动作的过渡时间（毫秒）
3. 标签会在显示和朗读前被自动移除，不要在正文里解释或提到标签本身。
4. 根据剧情自然地调整动作，不要每句都加标签；场景结束或需要停下时使用 mode="stop"。
5. 示例：
<motion mode="tease" speed="30" depth="40" intensity="45" emotion="whisper" transition="1200"/>别急嘛，先让我看看你。
<motion mode="stroke" speed="55" depth="70" intensity="70"/>现在，跟上我的节奏。
```

标签只在聊天气泡的显示中被隐藏，聊天记录原文不变（重新生成 / 切换 swipe 仍可解析）。

## 真机到手后

1. USB 连接 OSR6，先用 MultiFunPlayer 或串口工具确认 115200 能通信、各轴方向正常。
2. 扩展「输出」选 **WebSerial 真机**，点「连接串口」，在浏览器弹窗中选择对应串口。
3. 不装配件、固定底座，先点「回中」，再逐个用低强度测试模式按钮。
4. 保持全局强度上限 40%，确认无限位撞击、无异响后再逐步放开。某轴装反时勾选该轴「反向」。
5. 注意：同一个串口不能同时被 MultiFunPlayer 等程序占用。

WebSerial 仅桌面 Chrome / Edge 支持，且需要安全上下文（`http://localhost` / `http://127.0.0.1` 或 HTTPS）。

## 文件说明

| 文件 | 作用 |
|---|---|
| `manifest.json` | 扩展清单 |
| `index.js` | 入口：设置面板、事件钩子、标签隐藏、悬浮急停 |
| `motion-engine.js` | 50Hz 六轴引擎、模式波形、安全层、TCode 编码 |
| `tag-parser.js` | `<motion/>` 解析、按句切分、标签隐藏 |
| `tcode-transport.js` | Mock 模拟器 / WebSerial 输出 |
| `sovits-queue.js` | GPT-SoVITS 请求、预取队列、声动同步 |
| `visualizer.js` | 六轴波形 Canvas |
| `style.css` | 样式 |
| `tests/verify.mjs` | Node 自检脚本：`node tests/verify.mjs` |
