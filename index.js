/**
 * st-osr6-sovits — SillyTavern 纯前端扩展
 * OSR6 / SR6 六轴 TCode + 本地 GPT-SoVITS 声动同步 + 内置六轴波形模拟器
 *
 * 只通过 SillyTavern.getContext() 访问酒馆 API，避免相对路径 import 在不同安装方式下失效。
 */

import { AXES, DSTOP, MotionEngine, formatHomeCommand } from './motion-engine.js';
import { hideMotionTagsInElement, splitIntoPlaybackSegments, stripMotionTags } from './tag-parser.js';
import { MockTransport, WebSerialTransport, isWebSerialSupported } from './tcode-transport.js';
import { DEFAULT_SOVITS_SETTINGS, SovitsQueue } from './sovits-queue.js';
import { AXIS_COLORS, AXIS_LABELS, WaveformVisualizer } from './visualizer.js';

const MODULE_NAME = 'st_osr6_sovits';
const LOG = '[st-osr6-sovits]';

export const MOTION_PROMPT = `【设备联动规则】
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
<motion mode="stroke" speed="55" depth="70" intensity="70"/>现在，跟上我的节奏。`;

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    transport: 'mock', // 'mock' | 'serial'
    digits: 3,
    manualIntensity: 1.0,
    intensityCap: 0.4,
    watchdogSec: 45,
    limits: {
        L0: { min: 0.15, max: 0.85 },
        L1: { min: 0.25, max: 0.75 },
        L2: { min: 0.25, max: 0.75 },
        R0: { min: 0.25, max: 0.75 },
        R1: { min: 0.25, max: 0.75 },
        R2: { min: 0.25, max: 0.75 },
    },
    invert: { L0: false, L1: false, L2: false, R0: false, R1: false, R2: false },
    maxSpeed: { L0: 1.5, L1: 0.8, L2: 0.8, R0: 1.0, R1: 0.8, R2: 0.8 },
    hideTags: true,
    processReplies: true,
    speakOnlyTagged: false,
    injectPrompt: false,
    floatingEStop: true,
    sovits: { ...DEFAULT_SOVITS_SETTINGS },
    emotionMapText: '{\n  "whisper": { "ref_audio_path": "", "prompt_text": "", "prompt_lang": "zh" }\n}',
});

function ctx() {
    return globalThis.SillyTavern?.getContext?.() ?? null;
}

function clone(obj) {
    return typeof structuredClone === 'function' ? structuredClone(obj) : JSON.parse(JSON.stringify(obj));
}

function deepFill(target, defaults) {
    for (const key of Object.keys(defaults)) {
        const d = defaults[key];
        if (d && typeof d === 'object' && !Array.isArray(d)) {
            if (!target[key] || typeof target[key] !== 'object') target[key] = {};
            deepFill(target[key], d);
        } else if (!Object.hasOwn(target, key)) {
            target[key] = d;
        }
    }
    return target;
}

function getSettings() {
    const c = ctx();
    const store = c?.extensionSettings;
    if (!store) return clone(DEFAULT_SETTINGS);
    if (!store[MODULE_NAME] || typeof store[MODULE_NAME] !== 'object') store[MODULE_NAME] = clone(DEFAULT_SETTINGS);
    return deepFill(store[MODULE_NAME], DEFAULT_SETTINGS);
}

function saveSettings() {
    try { ctx()?.saveSettingsDebounced?.(); } catch (e) { console.warn(LOG, e); }
}

function toast(kind, message, title = 'OSR6 联动') {
    const t = globalThis.toastr;
    if (t && typeof t[kind] === 'function') t[kind](message, title);
    else console.log(LOG, title, message);
}

/* ═══════════════════════ 运行时状态 ═══════════════════════ */

const runtime = {
    engine: null,
    mock: null,
    serial: null,
    queue: null,
    visualizer: null,
    processed: new Map(), // messageId -> 已处理的原文
    observer: null,
    hideScheduled: false,
    ui: {},
};

function sendRawEverywhere(cmd) {
    try { runtime.mock?.sendRaw(cmd); } catch (e) { console.warn(LOG, e); }
    try { if (runtime.serial?.isConnected()) runtime.serial.sendRaw(cmd); } catch (e) { console.warn(LOG, e); }
}

function onEngineFrame(frame) {
    runtime.mock.write(frame);
    if (runtime.serial?.isConnected()) runtime.serial.write(frame);
}

function applySafetyFromSettings() {
    const s = getSettings();
    runtime.engine.setSafety({
        limits: s.limits,
        invert: s.invert,
        maxSpeed: s.maxSpeed,
        intensityCap: s.intensityCap,
        watchdogSec: s.watchdogSec,
    });
    runtime.engine.setManualIntensity(s.manualIntensity);
    runtime.engine.setDigits(s.digits);
}

function ensureEngineRunning() {
    const s = getSettings();
    if (!s.enabled) return;
    if (!runtime.engine.estopped && !runtime.engine.running) runtime.engine.start();
}

/* ═══════════════════════ 消息处理 ═══════════════════════ */

function scheduleHideTags() {
    if (runtime.hideScheduled) return;
    runtime.hideScheduled = true;
    requestAnimationFrame(() => {
        runtime.hideScheduled = false;
        hideAllTags();
    });
}

function hideAllTags() {
    const s = getSettings();
    if (!s.enabled || !s.hideTags) return;
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;
    for (const mesText of chatEl.querySelectorAll('.mes .mes_text')) {
        try { hideMotionTagsInElement(mesText); } catch (e) { console.warn(LOG, 'hide tags failed', e); }
    }
}

function isAssistantMessage(msg) {
    return msg && !msg.is_user && !msg.is_system;
}

/** 正在生成新的 swipe（swipe_id 指向尚未写入的槽），此时 mes 仍可能是旧文案 */
function isPendingNewSwipe(msg) {
    if (!msg || !Array.isArray(msg.swipes)) return false;
    const sid = Number(msg.swipe_id);
    return Number.isFinite(sid) && sid >= msg.swipes.length;
}

/**
 * 处理一条角色消息。
 * @param {number} messageId
 * @param {string} [type]
 */
function processMessage(messageId, type) {
    const s = getSettings();
    if (!s.enabled || !s.processReplies) return;
    if (type === 'first_message') return;
    const c = ctx();
    const chat = c?.chat;
    const id = Number(messageId);
    if (!Array.isArray(chat) || !Number.isInteger(id) || id < 0 || id >= chat.length) return;
    const msg = chat[id];
    if (!isAssistantMessage(msg)) return;
    // 新 swipe 生成中：等 MESSAGE_RECEIVED，避免把旧 swipe 文案再播一遍
    if (type === 'swipe' && (isPendingNewSwipe(msg) || c?.isGenerating?.())) return;
    const raw = typeof msg.mes === 'string' ? msg.mes : '';
    if (!raw.trim()) return;

    const prev = runtime.processed.get(id);
    if (prev === raw && type !== 'swipe') return; // 同一条消息的重复事件；swipe 到已见过的文案仍应重播

    let source = raw;
    if (type === 'continue' && typeof prev === 'string' && raw.startsWith(prev)) {
        source = raw.slice(prev.length); // 续写：只处理新增部分
    }
    runtime.processed.set(id, raw);
    scheduleHideTags();

    const { segments } = splitIntoPlaybackSegments(source);
    if (!segments.length) return;
    const hasTag = segments.some(seg => seg.motion && !seg.motionInherited) || /<motion\b/i.test(source);
    if (s.speakOnlyTagged && !hasTag) return;

    ensureEngineRunning();
    runtime.queue.enqueue(segments, { interrupt: type !== 'continue' });
}

function onChatChanged() {
    runtime.processed.clear();
    runtime.queue?.stop({ silent: true });
    if (runtime.engine && !runtime.engine.estopped && getSettings().enabled) {
        runtime.engine.setIntent({ mode: 'idle', transition: 1200 });
    }
    scheduleHideTags();
    // 切换聊天后记录已有消息，避免把历史消息当成新回复播放
    const chat = ctx()?.chat;
    if (Array.isArray(chat)) chat.forEach((m, i) => { if (m && typeof m.mes === 'string') runtime.processed.set(i, m.mes); });
}

function applyPromptInjection() {
    const c = ctx();
    if (!c?.setExtensionPrompt) return;
    const s = getSettings();
    const value = s.enabled && s.injectPrompt ? MOTION_PROMPT : '';
    // position 1 = IN_CHAT, role 0 = SYSTEM
    c.setExtensionPrompt(MODULE_NAME, value, 1, 4, false, 0);
}

/* ═══════════════════════ UI ═══════════════════════ */

function axisRowsHtml() {
    return AXES.map(ax => `
        <tr data-axis="${ax}">
            <td><span class="osr6-dot" style="background:${AXIS_COLORS[ax]}"></span>${AXIS_LABELS[ax]}</td>
            <td><input class="text_pole osr6-axis-min" type="number" min="0" max="1" step="0.01" data-axis="${ax}"></td>
            <td><input class="text_pole osr6-axis-max" type="number" min="0" max="1" step="0.01" data-axis="${ax}"></td>
            <td class="osr6-center"><input class="osr6-axis-invert" type="checkbox" data-axis="${ax}"></td>
            <td><input class="text_pole osr6-axis-speed" type="number" min="0.05" max="10" step="0.05" data-axis="${ax}"></td>
        </tr>`).join('');
}

function settingsHtml() {
    return `
<div id="osr6_settings" class="osr6-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>OSR6 + GPT-SoVITS 联动</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">

      <div class="osr6-row osr6-between">
        <label class="checkbox_label" for="osr6_enabled"><input id="osr6_enabled" type="checkbox"><span>启用联动</span></label>
        <span id="osr6_status" class="osr6-status">模拟器</span>
      </div>

      <div class="osr6-row">
        <label for="osr6_transport">输出</label>
        <select id="osr6_transport" class="text_pole osr6-flex">
          <option value="mock">Mock 模拟器（无需硬件）</option>
          <option value="serial">WebSerial 真机（USB 115200）</option>
        </select>
      </div>
      <div class="osr6-row osr6-wrap">
        <div id="osr6_serial_connect" class="menu_button osr6-btn"><i class="fa-solid fa-plug"></i> 连接串口</div>
        <div id="osr6_serial_disconnect" class="menu_button osr6-btn"><i class="fa-solid fa-link-slash"></i> 断开</div>
        <div id="osr6_home" class="menu_button osr6-btn"><i class="fa-solid fa-house"></i> 回中</div>
        <label class="osr6-inline-label" for="osr6_digits">TCode 位数</label>
        <select id="osr6_digits" class="text_pole osr6-small">
          <option value="3">3 位</option>
          <option value="4">4 位</option>
        </select>
      </div>

      <div class="osr6-estop-row">
        <button id="osr6_estop" class="osr6-estop" type="button">■ 急停 E-STOP</button>
      </div>

      <canvas id="osr6_canvas" class="osr6-canvas" height="220"></canvas>

      <div class="osr6-row osr6-wrap osr6-modes">
        <div class="menu_button osr6-btn osr6-mode" data-mode="idle">idle 待机</div>
        <div class="menu_button osr6-btn osr6-mode" data-mode="stroke">stroke 往复</div>
        <div class="menu_button osr6-btn osr6-mode" data-mode="tease">tease 挑逗</div>
        <div class="menu_button osr6-btn osr6-mode" data-mode="orbit">orbit 环绕</div>
        <div class="menu_button osr6-btn osr6-mode" data-mode="deep">deep 深入</div>
        <div class="menu_button osr6-btn osr6-mode" data-mode="stop">stop 停止</div>
      </div>
      <div class="osr6-row">
        <label for="osr6_manual_intensity">手动强度</label>
        <input id="osr6_manual_intensity" class="osr6-flex" type="range" min="0" max="100" step="1">
        <span id="osr6_manual_intensity_val" class="osr6-val"></span>
      </div>
      <div class="osr6-row">
        <label class="checkbox_label" for="osr6_floating"><input id="osr6_floating" type="checkbox"><span>显示右下角悬浮急停按钮</span></label>
      </div>

      <div class="inline-drawer osr6-subdrawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>安全设置</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <div class="osr6-row">
            <label for="osr6_cap">全局强度上限</label>
            <input id="osr6_cap" class="osr6-flex" type="range" min="10" max="100" step="1">
            <span id="osr6_cap_val" class="osr6-val"></span>
          </div>
          <div class="osr6-row">
            <label for="osr6_watchdog">看门狗超时（秒，0 关闭）</label>
            <input id="osr6_watchdog" class="text_pole osr6-small" type="number" min="0" max="3600" step="1">
          </div>
          <table class="osr6-axis-table">
            <thead><tr><th>轴</th><th>最小</th><th>最大</th><th>反向</th><th>最大速度/秒</th></tr></thead>
            <tbody>${axisRowsHtml()}</tbody>
          </table>
          <small class="osr6-hint">软限位与速度钳制始终在本地执行，模型输出的数值无法绕过。首次接真机建议保持 40% 上限。</small>
        </div>
      </div>

      <div class="inline-drawer osr6-subdrawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>GPT-SoVITS 语音</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <label class="checkbox_label" for="osr6_tts_enabled"><input id="osr6_tts_enabled" type="checkbox"><span>启用 GPT-SoVITS 朗读（关闭时按阅读速度推进动作）</span></label>
          <div class="osr6-row"><label for="osr6_tts_url">API 地址</label><input id="osr6_tts_url" class="text_pole osr6-flex" type="text" placeholder="http://127.0.0.1:9880/tts"></div>
          <div class="osr6-row"><label for="osr6_tts_text_lang">text_lang</label><input id="osr6_tts_text_lang" class="text_pole osr6-small" type="text"></div>
          <div class="osr6-row"><label for="osr6_tts_ref">参考音频路径</label><input id="osr6_tts_ref" class="text_pole osr6-flex" type="text" placeholder="例如 D:/GPT-SoVITS/refs/default.wav"></div>
          <div class="osr6-row"><label for="osr6_tts_prompt">参考音频文本</label><input id="osr6_tts_prompt" class="text_pole osr6-flex" type="text"></div>
          <div class="osr6-row"><label for="osr6_tts_prompt_lang">prompt_lang</label><input id="osr6_tts_prompt_lang" class="text_pole osr6-small" type="text"></div>
          <div class="osr6-row">
            <label for="osr6_tts_proxy">跨域 (CORS)</label>
            <select id="osr6_tts_proxy" class="text_pole osr6-flex">
              <option value="auto">自动：直连失败时走酒馆 /proxy</option>
              <option value="always">总是走酒馆 /proxy</option>
              <option value="never">只直连</option>
            </select>
          </div>
          <div class="osr6-row">
            <label for="osr6_end_behavior">播放结束后</label>
            <select id="osr6_end_behavior" class="text_pole osr6-flex">
              <option value="idle">平滑回到 idle 待机</option>
              <option value="keep">保持最后一个动作（看门狗仍会回中）</option>
            </select>
          </div>
          <div class="osr6-row"><label for="osr6_volume">音量</label><input id="osr6_volume" class="osr6-flex" type="range" min="0" max="100" step="1"><span id="osr6_volume_val" class="osr6-val"></span></div>
          <label for="osr6_emotion_map">情绪 → 参考音频映射（JSON）</label>
          <textarea id="osr6_emotion_map" class="text_pole osr6-textarea" rows="5" spellcheck="false"></textarea>
          <div id="osr6_emotion_map_status" class="osr6-hint"></div>
          <div class="osr6-row osr6-wrap">
            <div id="osr6_tts_test" class="menu_button osr6-btn"><i class="fa-solid fa-volume-high"></i> 测试 TTS</div>
            <div id="osr6_stop_playback" class="menu_button osr6-btn"><i class="fa-solid fa-stop"></i> 停止朗读</div>
            <span id="osr6_tts_status" class="osr6-hint"></span>
          </div>
        </div>
      </div>

      <div class="inline-drawer osr6-subdrawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>对话与提示词</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <label class="checkbox_label" for="osr6_process_replies"><input id="osr6_process_replies" type="checkbox"><span>处理角色回复（朗读 + 动作）</span></label>
          <label class="checkbox_label" for="osr6_hide_tags"><input id="osr6_hide_tags" type="checkbox"><span>在聊天气泡中隐藏 &lt;motion/&gt; 标签</span></label>
          <label class="checkbox_label" for="osr6_only_tagged"><input id="osr6_only_tagged" type="checkbox"><span>只处理含 &lt;motion/&gt; 标签的回复</span></label>
          <label class="checkbox_label" for="osr6_inject_prompt"><input id="osr6_inject_prompt" type="checkbox"><span>自动注入下方动作提示词（作为系统提示）</span></label>
          <textarea id="osr6_prompt" class="text_pole osr6-textarea" rows="10" readonly></textarea>
          <div class="osr6-row osr6-wrap">
            <div id="osr6_copy_prompt" class="menu_button osr6-btn"><i class="fa-solid fa-copy"></i> 复制提示词</div>
            <div id="osr6_demo" class="menu_button osr6-btn"><i class="fa-solid fa-play"></i> 演示一段带标签的回复</div>
          </div>
        </div>
      </div>

    </div>
  </div>
</div>`;
}

function $(sel) {
    return document.querySelector(sel);
}

function updateStatus() {
    const el = $('#osr6_status');
    if (!el) return;
    const s = getSettings();
    const e = runtime.engine;
    let text;
    let cls = '';
    if (!s.enabled) { text = '已停用'; cls = 'off'; }
    else if (e.estopped) { text = '急停锁定'; cls = 'danger'; }
    else if (s.transport === 'serial') {
        text = runtime.serial?.isConnected() ? '真机已连接' : '真机未连接';
        cls = runtime.serial?.isConnected() ? 'ok' : 'warn';
    } else { text = 'Mock 模拟器'; cls = 'ok'; }
    el.textContent = text;
    el.className = `osr6-status ${cls}`;

    const btn = $('#osr6_estop');
    if (btn) {
        btn.textContent = e.estopped ? '↺ 解除急停锁定' : '■ 急停 E-STOP';
        btn.classList.toggle('locked', e.estopped);
    }
    const fab = $('#osr6_fab');
    if (fab) {
        fab.textContent = e.estopped ? '解除' : '急停';
        fab.classList.toggle('locked', e.estopped);
        fab.style.display = s.enabled && s.floatingEStop ? '' : 'none';
    }
    document.querySelectorAll('.osr6-mode').forEach(b => {
        b.classList.toggle('active', !e.estopped && b.dataset.mode === e.current.mode);
    });
}

function syncUiFromSettings() {
    const s = getSettings();
    const setChecked = (sel, v) => { const el = $(sel); if (el) el.checked = !!v; };
    const setValue = (sel, v) => { const el = $(sel); if (el) el.value = v; };
    setChecked('#osr6_enabled', s.enabled);
    setValue('#osr6_transport', s.transport);
    setValue('#osr6_digits', String(s.digits));
    setChecked('#osr6_floating', s.floatingEStop);
    setValue('#osr6_manual_intensity', Math.round(s.manualIntensity * 100));
    $('#osr6_manual_intensity_val').textContent = `${Math.round(s.manualIntensity * 100)}%`;
    setValue('#osr6_cap', Math.round(s.intensityCap * 100));
    $('#osr6_cap_val').textContent = `${Math.round(s.intensityCap * 100)}%`;
    setValue('#osr6_watchdog', s.watchdogSec);
    for (const ax of AXES) {
        setValue(`.osr6-axis-min[data-axis="${ax}"]`, s.limits[ax].min);
        setValue(`.osr6-axis-max[data-axis="${ax}"]`, s.limits[ax].max);
        setChecked(`.osr6-axis-invert[data-axis="${ax}"]`, s.invert[ax]);
        setValue(`.osr6-axis-speed[data-axis="${ax}"]`, s.maxSpeed[ax]);
    }
    const v = s.sovits;
    setChecked('#osr6_tts_enabled', v.enabled);
    setValue('#osr6_tts_url', v.apiUrl);
    setValue('#osr6_tts_text_lang', v.textLang);
    setValue('#osr6_tts_ref', v.refAudioPath);
    setValue('#osr6_tts_prompt', v.promptText);
    setValue('#osr6_tts_prompt_lang', v.promptLang);
    setValue('#osr6_tts_proxy', v.useProxy);
    setValue('#osr6_end_behavior', v.endBehavior);
    setValue('#osr6_volume', Math.round((v.volume ?? 1) * 100));
    $('#osr6_volume_val').textContent = `${Math.round((v.volume ?? 1) * 100)}%`;
    setValue('#osr6_emotion_map', s.emotionMapText);
    setChecked('#osr6_process_replies', s.processReplies);
    setChecked('#osr6_hide_tags', s.hideTags);
    setChecked('#osr6_only_tagged', s.speakOnlyTagged);
    setChecked('#osr6_inject_prompt', s.injectPrompt);
    setValue('#osr6_prompt', MOTION_PROMPT);
    updateStatus();
}

function parseEmotionMap(text) {
    const status = $('#osr6_emotion_map_status');
    const s = getSettings();
    try {
        const obj = text.trim() ? JSON.parse(text) : {};
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('必须是 JSON 对象');
        s.sovits.emotionMap = obj;
        s.emotionMapText = text;
        if (status) { status.textContent = `已保存，共 ${Object.keys(obj).length} 个情绪`; status.classList.remove('error'); }
        saveSettings();
    } catch (e) {
        if (status) { status.textContent = `JSON 格式错误：${e.message}` ; status.classList.add('error'); }
    }
}

function triggerEStopOrUnlock() {
    const e = runtime.engine;
    if (e.estopped) {
        e.resetEStop();
        if (getSettings().enabled) e.start();
        toast('info', '急停已解除，设备保持停止回中状态');
    } else {
        runtime.queue?.stop({ silent: true });
        e.triggerEStop(); // 引擎通过 onCommand 发送一次 DSTOP
        toast('warning', '已急停：输出锁定，点击“解除急停锁定”后才能继续');
    }
    updateStatus();
}

async function connectSerial() {
    const s = getSettings();
    if (!isWebSerialSupported()) {
        toast('error', '当前浏览器不支持 WebSerial，请使用桌面版 Chrome 或 Edge');
        return;
    }
    try {
        await runtime.serial.connect();
        s.transport = 'serial';
        saveSettings();
        $('#osr6_transport').value = 'serial';
        ensureEngineRunning();
        toast('success', '串口已连接（115200）');
    } catch (e) {
        if (e?.name !== 'NotFoundError') toast('error', `串口连接失败：${e?.message ?? e}`);
    }
    updateStatus();
}

function bindUi() {
    const s = () => getSettings();

    $('#osr6_enabled').addEventListener('change', (ev) => {
        s().enabled = ev.target.checked;
        if (!s().enabled) {
            runtime.queue.stop({ silent: true });
            if (!runtime.engine.estopped) {
                runtime.engine.setIntent({ mode: 'stop', transition: 1000 });
                sendRawEverywhere(formatHomeCommand(1500, { digits: s().digits }));
            }
        } else {
            ensureEngineRunning();
        }
        applyPromptInjection();
        saveSettings();
        updateStatus();
    });

    $('#osr6_transport').addEventListener('change', (ev) => {
        s().transport = ev.target.value === 'serial' ? 'serial' : 'mock';
        saveSettings();
        updateStatus();
    });

    $('#osr6_digits').addEventListener('change', (ev) => {
        s().digits = Number(ev.target.value) === 4 ? 4 : 3;
        runtime.engine.setDigits(s().digits);
        saveSettings();
    });

    $('#osr6_serial_connect').addEventListener('click', connectSerial);
    $('#osr6_serial_disconnect').addEventListener('click', async () => {
        if (runtime.serial?.isConnected()) {
            await runtime.serial.sendRaw(formatHomeCommand(2000, { digits: s().digits }));
            await new Promise(r => setTimeout(r, 100));
            await runtime.serial.disconnect();
            toast('info', '串口已断开');
        }
        updateStatus();
    });

    $('#osr6_home').addEventListener('click', () => {
        if (runtime.engine.estopped) { toast('warning', '急停锁定中，请先解除'); return; }
        runtime.queue.stop({ silent: true });
        ensureEngineRunning();
        runtime.engine.home(1500);
        updateStatus();
    });

    $('#osr6_estop').addEventListener('click', triggerEStopOrUnlock);

    document.querySelectorAll('.osr6-mode').forEach(btn => {
        btn.addEventListener('click', () => {
            if (runtime.engine.estopped) { toast('warning', '急停锁定中，请先解除'); return; }
            ensureEngineRunning();
            const mode = btn.dataset.mode;
            const presets = {
                idle: { mode, speed: 30, depth: 30, intensity: 60, transition: 1000 },
                stroke: { mode, speed: 50, depth: 70, twist: 30, intensity: 80, transition: 800 },
                tease: { mode, speed: 35, depth: 40, twist: 50, intensity: 70, transition: 800 },
                orbit: { mode, speed: 45, depth: 60, twist: 60, intensity: 80, transition: 1000 },
                deep: { mode, speed: 40, depth: 90, twist: 30, intensity: 90, transition: 1200 },
                stop: { mode, transition: 1200 },
            };
            runtime.engine.setIntent(presets[mode] ?? { mode });
            updateStatus();
        });
    });

    $('#osr6_manual_intensity').addEventListener('input', (ev) => {
        const v = Math.min(100, Math.max(0, Number(ev.target.value))) / 100;
        s().manualIntensity = v;
        runtime.engine.setManualIntensity(v);
        $('#osr6_manual_intensity_val').textContent = `${Math.round(v * 100)}%`;
        saveSettings();
    });

    $('#osr6_floating').addEventListener('change', (ev) => {
        s().floatingEStop = ev.target.checked;
        saveSettings();
        updateStatus();
    });

    $('#osr6_cap').addEventListener('input', (ev) => {
        const v = Math.min(100, Math.max(10, Number(ev.target.value))) / 100;
        s().intensityCap = v;
        runtime.engine.setIntensityCap(v);
        $('#osr6_cap_val').textContent = `${Math.round(v * 100)}%`;
        saveSettings();
    });

    $('#osr6_watchdog').addEventListener('change', (ev) => {
        const v = Math.min(3600, Math.max(0, Number(ev.target.value) || 0));
        s().watchdogSec = v;
        ev.target.value = v;
        runtime.engine.setSafety({ watchdogSec: v });
        saveSettings();
    });

    const axisChanged = () => {
        for (const ax of AXES) {
            const min = Number($(`.osr6-axis-min[data-axis="${ax}"]`).value);
            const max = Number($(`.osr6-axis-max[data-axis="${ax}"]`).value);
            const speed = Number($(`.osr6-axis-speed[data-axis="${ax}"]`).value);
            if (Number.isFinite(min)) s().limits[ax].min = Math.min(1, Math.max(0, min));
            if (Number.isFinite(max)) s().limits[ax].max = Math.min(1, Math.max(0, max));
            if (s().limits[ax].min > s().limits[ax].max) {
                const t = s().limits[ax].min; s().limits[ax].min = s().limits[ax].max; s().limits[ax].max = t;
            }
            s().invert[ax] = $(`.osr6-axis-invert[data-axis="${ax}"]`).checked;
            if (Number.isFinite(speed) && speed > 0) s().maxSpeed[ax] = speed;
        }
        applySafetyFromSettings();
        saveSettings();
        syncUiFromSettings();
    };
    document.querySelectorAll('.osr6-axis-table input').forEach(inp => inp.addEventListener('change', axisChanged));

    // SoVITS
    const bindText = (sel, key) => {
        $(sel).addEventListener('change', (ev) => { s().sovits[key] = ev.target.value.trim(); saveSettings(); });
    };
    $('#osr6_tts_enabled').addEventListener('change', (ev) => { s().sovits.enabled = ev.target.checked; saveSettings(); });
    bindText('#osr6_tts_url', 'apiUrl');
    bindText('#osr6_tts_text_lang', 'textLang');
    bindText('#osr6_tts_ref', 'refAudioPath');
    bindText('#osr6_tts_prompt', 'promptText');
    bindText('#osr6_tts_prompt_lang', 'promptLang');
    $('#osr6_tts_proxy').addEventListener('change', (ev) => { s().sovits.useProxy = ev.target.value; saveSettings(); });
    $('#osr6_end_behavior').addEventListener('change', (ev) => { s().sovits.endBehavior = ev.target.value === 'keep' ? 'keep' : 'idle'; saveSettings(); });
    $('#osr6_volume').addEventListener('input', (ev) => {
        const v = Math.min(100, Math.max(0, Number(ev.target.value))) / 100;
        s().sovits.volume = v;
        $('#osr6_volume_val').textContent = `${Math.round(v * 100)}%`;
        saveSettings();
    });
    $('#osr6_emotion_map').addEventListener('change', (ev) => parseEmotionMap(ev.target.value));

    $('#osr6_tts_test').addEventListener('click', async () => {
        const st = $('#osr6_tts_status');
        st.textContent = '正在请求 GPT-SoVITS…';
        const r = await runtime.queue.testTts();
        st.textContent = r.message;
        st.classList.toggle('error', !r.ok);
    });
    $('#osr6_stop_playback').addEventListener('click', () => {
        runtime.queue.stop();
        if (!runtime.engine.estopped) runtime.engine.setIntent({ mode: 'idle', transition: 1200 });
    });

    // 对话
    $('#osr6_process_replies').addEventListener('change', (ev) => { s().processReplies = ev.target.checked; saveSettings(); });
    $('#osr6_hide_tags').addEventListener('change', (ev) => { s().hideTags = ev.target.checked; saveSettings(); scheduleHideTags(); });
    $('#osr6_only_tagged').addEventListener('change', (ev) => { s().speakOnlyTagged = ev.target.checked; saveSettings(); });
    $('#osr6_inject_prompt').addEventListener('change', (ev) => { s().injectPrompt = ev.target.checked; saveSettings(); applyPromptInjection(); });

    $('#osr6_copy_prompt').addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(MOTION_PROMPT);
            toast('success', '提示词已复制');
        } catch {
            const ta = $('#osr6_prompt');
            ta.removeAttribute('readonly');
            ta.select();
            document.execCommand('copy');
            ta.setAttribute('readonly', '');
            toast('info', '已尝试复制，如失败请手动全选复制');
        }
    });

    $('#osr6_demo').addEventListener('click', () => {
        if (!s().enabled) { toast('warning', '请先启用联动'); return; }
        ensureEngineRunning();
        const demo = '<motion mode="tease" speed="30" depth="40" intensity="60" emotion="whisper" transition="1000"/>别急嘛，先让我看看你。\n<motion mode="stroke" speed="55" depth="70" intensity="80"/>现在，跟上我的节奏。\n<motion mode="deep" speed="40" depth="90" intensity="90" transition="1500"/>再深一点，好吗？\n<motion mode="stop" transition="1500"/>好了，先休息一下。';
        const { segments } = splitIntoPlaybackSegments(demo);
        runtime.queue.enqueue(segments, { interrupt: true });
        toast('info', `演示开始，共 ${segments.length} 句`);
    });
}

function createFloatingButton() {
    if ($('#osr6_fab')) return;
    const fab = document.createElement('button');
    fab.id = 'osr6_fab';
    fab.type = 'button';
    fab.className = 'osr6-fab';
    fab.title = 'OSR6 急停';
    fab.textContent = '急停';
    fab.addEventListener('click', triggerEStopOrUnlock);
    document.body.appendChild(fab);
}

function mountUi() {
    if ($('#osr6_settings')) return true;
    const host = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    if (!host) return false;
    host.insertAdjacentHTML('beforeend', settingsHtml());
    bindUi();
    createFloatingButton();
    const canvas = $('#osr6_canvas');
    runtime.visualizer = new WaveformVisualizer(canvas, {
        seconds: 8,
        getSamples: () => runtime.mock.getSamples(),
        getState: () => {
            const f = runtime.engine.getFrame();
            return { ...f, tcode: runtime.engine.estopped ? DSTOP : f.tcode };
        },
    });
    runtime.visualizer.start();
    syncUiFromSettings();
    return true;
}

/* ═══════════════════════ 初始化 ═══════════════════════ */

function initRuntime() {
    const s = getSettings();
    // 载入情绪映射
    try {
        const obj = JSON.parse(s.emotionMapText || '{}');
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) s.sovits.emotionMap = obj;
    } catch { /* 保留默认 */ }

    runtime.mock = new MockTransport({ capacity: 600 });
    runtime.serial = new WebSerialTransport({
        baudRate: 115200,
        onStatus: (status, detail) => {
            if (status === 'disconnected') {
                console.warn(LOG, '串口断开：', detail);
                if (getSettings().transport === 'serial') toast('warning', `串口已断开：${detail ?? ''}`);
            }
            updateStatus();
        },
    });
    runtime.engine = new MotionEngine({
        onFrame: onEngineFrame,
        onCommand: (cmd) => sendRawEverywhere(cmd),
        onEvent: (evt) => {
            if (evt === 'watchdog') console.info(LOG, '看门狗超时，平滑回中');
            updateStatus();
        },
    });
    applySafetyFromSettings();

    runtime.queue = new SovitsQueue({
        getSettings: () => getSettings().sovits,
        getProxyHeaders: () => {
            try { return ctx()?.getRequestHeaders?.() ?? {}; } catch { return {}; }
        },
        onMotion: (intent) => {
            const e = runtime.engine;
            if (!getSettings().enabled || e.estopped) return;
            ensureEngineRunning();
            if (intent && typeof intent === 'object') {
                e.setIntent(intent);
            } else {
                e.touch(); // 没有动作标签：保持当前动作，但刷新看门狗
            }
        },
        onQueueEnd: (behavior) => {
            const e = runtime.engine;
            if (!getSettings().enabled || e.estopped) return;
            if (behavior !== 'keep') e.setIntent({ mode: 'idle', transition: 1500 });
        },
        onStatus: (st) => {
            const el = $('#osr6_tts_status');
            if (!el) return;
            const map = { synthesizing: '合成中', playing: '播放中', timed: '计时推进（未使用 TTS）', 'tts-error': 'TTS 失败，已改用计时', finished: '播放结束', stopped: '已停止' };
            el.textContent = (map[st.state] ?? st.state ?? '') + (st.error && st.state === 'tts-error' ? `：${st.error}` : '');
            el.classList.toggle('error', st.state === 'tts-error');
        },
    });
}

function registerEvents() {
    const c = ctx();
    if (!c?.eventSource) { console.warn(LOG, '无法获取 eventSource'); return; }
    const es = c.eventSource;
    const et = c.eventTypes ?? c.event_types ?? {};
    const on = (name, fn) => { if (et[name]) es.on(et[name], fn); };

    on('MESSAGE_RECEIVED', (id, type) => {
        try { processMessage(id, type); } catch (e) { console.error(LOG, e); }
    });
    on('CHARACTER_MESSAGE_RENDERED', (id, type) => {
        try { processMessage(id, type); } catch (e) { console.error(LOG, e); }
        scheduleHideTags();
    });
    on('STREAM_TOKEN_RECEIVED', () => scheduleHideTags());
    on('MESSAGE_UPDATED', () => scheduleHideTags());
    on('MESSAGE_SWIPED', (id) => {
        // 先停掉旧回复。浏览已有 swipe 时酒馆不会再发 MESSAGE_RECEIVED，需在这里直接处理；
        // 正在生成新 swipe 时 processMessage 会自行跳过，等生成结束的 MESSAGE_RECEIVED。
        runtime.queue?.stop({ silent: true });
        runtime.processed.delete(Number(id));
        scheduleHideTags();
        try { processMessage(id, 'swipe'); } catch (e) { console.error(LOG, e); }
    });
    on('MESSAGE_EDITED', (id) => {
        // 编辑保存后重播（MESSAGE_UPDATED 紧随其后，只负责藏标签，避免播两遍）
        scheduleHideTags();
        try {
            runtime.processed.delete(Number(id));
            processMessage(id, 'edited');
        } catch (e) { console.error(LOG, e); }
    });
    on('CHAT_CHANGED', () => {
        try { onChatChanged(); } catch (e) { console.error(LOG, e); }
        applyPromptInjection();
    });
    on('GENERATION_STOPPED', () => scheduleHideTags());
}

function startObserver() {
    const chatEl = document.getElementById('chat');
    if (!chatEl || runtime.observer) return;
    runtime.observer = new MutationObserver(() => scheduleHideTags());
    runtime.observer.observe(chatEl, { childList: true, subtree: true, characterData: true });
}

async function init() {
    if (!ctx()) {
        console.error(LOG, 'SillyTavern.getContext() 不可用，扩展未启动');
        return;
    }
    initRuntime();
    let tries = 0;
    while (!mountUi() && tries < 50) {
        tries++;
        await new Promise(r => setTimeout(r, 200));
    }
    registerEvents();
    startObserver();
    applyPromptInjection();
    const chat = ctx()?.chat;
    if (Array.isArray(chat)) chat.forEach((m, i) => { if (m && typeof m.mes === 'string') runtime.processed.set(i, m.mes); });
    scheduleHideTags();
    if (getSettings().enabled) runtime.engine.start();
    console.info(LOG, '已加载');
}

// 暴露给调试控制台
globalThis.stOsr6Sovits = runtime;

export { stripMotionTags };

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => init());
} else {
    init();
}
