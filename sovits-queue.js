/**
 * sovits-queue.js — 本地 GPT-SoVITS 播放队列 + 声动同步
 *
 *  - 按句排队，播放第 N 句时后台预取第 N+1 句音频
 *  - 每句的 motionIntent 在该句音频真正开始播放（play 事件）时才下发给运动引擎
 *  - TTS 关闭或合成失败时，按阅读速度的计时器顺序执行片段，动作仍可单独测试
 *  - emotion → 参考音频映射
 */

export const DEFAULT_SOVITS_SETTINGS = Object.freeze({
    enabled: true,
    apiUrl: 'http://127.0.0.1:9880/tts',
    textLang: 'zh',
    refAudioPath: '',
    promptText: '',
    promptLang: 'zh',
    textSplitMethod: 'cut5',
    speedFactor: 1.0,
    emotionMap: {},
    useProxy: 'auto', // 'auto' | 'always' | 'never'  通过 SillyTavern 自带 /proxy 规避 CORS
    volume: 1.0,
    endBehavior: 'idle', // 'idle' | 'keep'
    requestTimeoutMs: 60000,
});

/** 估算阅读时长（毫秒），用于无 TTS 时的节奏 */
export function estimateReadingMs(text) {
    const s = String(text ?? '');
    const cjk = (s.match(/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g) ?? []).length;
    const other = s.length - cjk;
    const ms = 600 + cjk * 220 + other * 60;
    return Math.min(12000, Math.max(1200, ms));
}

export class SovitsQueue {
    /**
     * @param {object} options
     * @param {() => object} options.getSettings 返回当前 SoVITS 设置
     * @param {(intent: object|null, segment: object) => void} options.onMotion 句子开始时触发
     * @param {() => void} [options.onQueueEnd] 队列播放完毕
     * @param {(status: object) => void} [options.onStatus]
     * @param {() => Record<string,string>} [options.getProxyHeaders] 走酒馆代理时需要的请求头（含 CSRF）
     */
    constructor({ getSettings, onMotion, onQueueEnd = null, onStatus = null, getProxyHeaders = null }) {
        this.getSettings = getSettings;
        this.onMotion = onMotion;
        this.onQueueEnd = onQueueEnd;
        this.onStatus = onStatus;
        this.getProxyHeaders = getProxyHeaders;

        this.items = [];
        this.playing = false;
        this.current = null;
        this.currentAudio = null;
        this.timer = null;
        this.generation = 0; // stop() 时递增，使旧的异步回调失效
        this.proxyWorking = null; // auto 模式下直连 CORS 失败后记住走代理，避免每句都先踩一次 CORS
        this.lastError = null;
        /** 同一 generation 内的合成请求共用，stop() 时 abort 以取消当前句与预取 */
        this._fetchAbort = new AbortController();
    }

    _settings() {
        return { ...DEFAULT_SOVITS_SETTINGS, ...(this.getSettings?.() ?? {}) };
    }

    _status(patch) {
        try { this.onStatus?.({ playing: this.playing, queued: this.items.length, error: this.lastError, ...patch }); } catch (e) { console.error(e); }
    }

    /**
     * 加入一组片段。
     * @param {{text: string, motion: object|null, emotion: string|null}[]} segments
     * @param {{interrupt?: boolean}} [options] interrupt=true 时打断当前播放
     */
    enqueue(segments, { interrupt = true } = {}) {
        if (!Array.isArray(segments) || !segments.length) return;
        if (interrupt) this.stop({ silent: true });
        for (const seg of segments) {
            this.items.push({ ...seg, audioPromise: null });
        }
        if (!this.playing) this._playNext();
    }

    /** 停止播放并清空队列 */
    stop({ silent = false } = {}) {
        this.generation++;
        this.items.length = 0;
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
        try { this._fetchAbort.abort(); } catch { /* ignore */ }
        this._fetchAbort = new AbortController();
        if (this.currentAudio) {
            const a = this.currentAudio;
            this.currentAudio = null;
            try { a.onended = null; a.onerror = null; a.onplay = null; a.pause(); } catch { /* ignore */ }
            if (a._objectUrl) { try { URL.revokeObjectURL(a._objectUrl); } catch { /* ignore */ } }
        }
        if (this.current?._objectUrl) { try { URL.revokeObjectURL(this.current._objectUrl); } catch { /* ignore */ } }
        this.current = null;
        const wasPlaying = this.playing;
        this.playing = false;
        if (!silent && wasPlaying) this._status({ state: 'stopped' });
    }

    get isPlaying() {
        return this.playing;
    }

    /* ───────────── 参考音频 / 情绪 ───────────── */

    resolveReference(emotion, settings) {
        const map = settings.emotionMap && typeof settings.emotionMap === 'object' ? settings.emotionMap : {};
        const key = typeof emotion === 'string' ? emotion.toLowerCase() : '';
        const hit = key ? (map[key] ?? map[emotion]) : null;
        if (hit && typeof hit === 'object' && hit.ref_audio_path) {
            return {
                ref_audio_path: String(hit.ref_audio_path),
                prompt_text: String(hit.prompt_text ?? settings.promptText ?? ''),
                prompt_lang: String(hit.prompt_lang ?? settings.promptLang ?? 'zh'),
            };
        }
        return {
            ref_audio_path: String(settings.refAudioPath ?? ''),
            prompt_text: String(settings.promptText ?? ''),
            prompt_lang: String(settings.promptLang ?? 'zh'),
        };
    }

    buildRequestBody(text, emotion, settings) {
        const ref = this.resolveReference(emotion, settings);
        return {
            text,
            text_lang: settings.textLang || 'zh',
            ref_audio_path: ref.ref_audio_path,
            prompt_text: ref.prompt_text,
            prompt_lang: ref.prompt_lang,
            text_split_method: settings.textSplitMethod || 'cut5',
            speed_factor: Number(settings.speedFactor) || 1.0,
            media_type: 'wav',
            streaming_mode: false,
        };
    }

    async _fetchDirect(url, body, signal) {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal,
        });
        return res;
    }

    async _fetchViaProxy(url, body, signal) {
        const headers = { 'Content-Type': 'application/json', ...(this.getProxyHeaders?.() ?? {}) };
        const res = await fetch('/proxy/' + url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal,
        });
        return res;
    }

    /**
     * 向 GPT-SoVITS 请求一句音频。
     * @returns {Promise<Blob>}
     */
    async synthesize(text, emotion = null) {
        const settings = this._settings();
        const body = this.buildRequestBody(text, emotion, settings);
        if (!body.ref_audio_path) {
            throw new Error('未设置 GPT-SoVITS 参考音频路径 ref_audio_path');
        }
        // 与队列 generation 绑定：stop() abort 共用 controller，当前句与预取一并取消；再叠加单次超时
        const genAbort = this._fetchAbort;
        const local = new AbortController();
        const onGenAbort = () => local.abort();
        genAbort.signal.addEventListener('abort', onGenAbort);
        if (genAbort.signal.aborted) local.abort();
        const timer = setTimeout(() => local.abort(), settings.requestTimeoutMs || 60000);
        try {
            let res;
            const mode = settings.useProxy || 'auto';
            const tryProxy = async () => {
                res = await this._fetchViaProxy(settings.apiUrl, body, local.signal);
                this.proxyWorking = true;
            };
            if (mode === 'always' || (mode === 'auto' && this.proxyWorking)) {
                try {
                    await tryProxy();
                } catch (err) {
                    if (mode === 'always' || local.signal.aborted) throw err;
                    // 代理突然不可用时回退直连，并清除偏好
                    this.proxyWorking = null;
                    res = await this._fetchDirect(settings.apiUrl, body, local.signal);
                }
            } else {
                try {
                    res = await this._fetchDirect(settings.apiUrl, body, local.signal);
                } catch (err) {
                    if (mode === 'never' || local.signal.aborted) throw err;
                    // 多半是 CORS 或连接失败，尝试酒馆代理
                    try {
                        await tryProxy();
                    } catch (err2) {
                        throw new Error(`无法连接 GPT-SoVITS（直连失败：${err.message}；经酒馆代理也失败：${err2.message}）`);
                    }
                }
            }
            if (!res.ok) {
                let detail = '';
                try { detail = (await res.text()).slice(0, 300); } catch { /* ignore */ }
                if (res.status === 404 && (mode === 'always' || this.proxyWorking)) {
                    detail += ' （若提示 CORS proxy is disabled，请在 config.yaml 设置 enableCorsProxy: true）';
                }
                throw new Error(`GPT-SoVITS 返回 HTTP ${res.status} ${detail}`);
            }
            const blob = await res.blob();
            if (!blob || blob.size < 44) throw new Error('GPT-SoVITS 返回的音频为空');
            return blob;
        } finally {
            clearTimeout(timer);
            genAbort.signal.removeEventListener('abort', onGenAbort);
        }
    }

    _prefetch(item) {
        const settings = this._settings();
        if (!settings.enabled || !item || item.audioPromise || !item.text || !item.text.trim()) return;
        if (!this.resolveReference(item.emotion, settings).ref_audio_path) return;
        item.audioPromise = this.synthesize(item.text, item.emotion).then(
            blob => ({ ok: true, blob }),
            error => ({ ok: false, error }),
        );
    }

    async _playNext() {
        const gen = this.generation;
        const item = this.items.shift();
        if (!item) {
            this.playing = false;
            this.current = null;
            this._finishQueue();
            return;
        }
        this.playing = true;
        this.current = item;
        const settings = this._settings();

        // 预取下一句
        this._prefetch(this.items[0]);

        const refConfigured = !!this.resolveReference(item.emotion, settings).ref_audio_path;
        const useTts = settings.enabled && refConfigured && item.text && item.text.trim();
        if (!useTts) {
            this._playTimed(item, gen, !settings.enabled ? 'tts-off' : (!refConfigured ? 'no-ref' : 'empty'));
            return;
        }

        this._prefetch(item);
        this._status({ state: 'synthesizing', text: item.text });
        const result = await item.audioPromise;
        if (gen !== this.generation) return;
        if (!result.ok) {
            this.lastError = result.error?.message ?? String(result.error);
            console.warn('[st-osr6-sovits] TTS 合成失败，改用计时模式：', this.lastError);
            this._status({ state: 'tts-error', error: this.lastError });
            this._playTimed(item, gen, 'tts-error');
            return;
        }
        this.lastError = null;

        const url = URL.createObjectURL(result.blob);
        const audio = new Audio(url);
        audio._objectUrl = url;
        audio.volume = Math.min(1, Math.max(0, Number(settings.volume ?? 1)));
        this.currentAudio = audio;

        let started = false;
        const startMotion = () => {
            if (started || gen !== this.generation) return;
            started = true;
            this._status({ state: 'playing', text: item.text });
            this._fireMotion(item);
        };
        audio.addEventListener('play', startMotion, { once: true });

        const finish = () => {
            if (gen !== this.generation) return;
            try { URL.revokeObjectURL(url); } catch { /* ignore */ }
            if (this.currentAudio === audio) this.currentAudio = null;
            this._playNext();
        };
        audio.onended = finish;
        audio.onerror = () => {
            this.lastError = '音频播放失败';
            finish();
        };

        try {
            await audio.play();
            startMotion();
        } catch (err) {
            if (gen !== this.generation) return;
            // 浏览器自动播放策略拦截等：退回计时模式，动作仍然执行
            this.lastError = `音频无法播放：${err?.message ?? err}`;
            console.warn('[st-osr6-sovits]', this.lastError);
            try { URL.revokeObjectURL(url); } catch { /* ignore */ }
            this.currentAudio = null;
            this._playTimed(item, gen, 'play-blocked');
        }
    }

    _playTimed(item, gen, reason) {
        if (gen !== this.generation) return;
        this._status({ state: 'timed', reason, text: item.text });
        this._fireMotion(item);
        const ms = item.motionOnly ? 800 : estimateReadingMs(item.text);
        this.timer = setTimeout(() => {
            this.timer = null;
            if (gen !== this.generation) return;
            this._playNext();
        }, ms);
    }

    _fireMotion(item) {
        try {
            this.onMotion?.(item.motion ?? null, item);
        } catch (e) {
            console.error('[st-osr6-sovits] onMotion error', e);
        }
    }

    _finishQueue() {
        const settings = this._settings();
        this._status({ state: 'finished' });
        try { this.onQueueEnd?.(settings.endBehavior || 'idle'); } catch (e) { console.error(e); }
    }

    /**
     * 一键测试 TTS：合成并播放一段示例文本。
     * @param {string} sampleText
     * @returns {Promise<{ok: boolean, message: string}>}
     */
    async testTts(sampleText = '你好，这是一段 GPT-SoVITS 语音测试。') {
        let url = null;
        try {
            const blob = await this.synthesize(sampleText, null);
            url = URL.createObjectURL(blob);
            const audio = new Audio(url);
            audio.volume = Math.min(1, Math.max(0, Number(this._settings().volume ?? 1)));
            const revoke = () => {
                if (!url) return;
                try { URL.revokeObjectURL(url); } catch { /* ignore */ }
                url = null;
            };
            audio.onended = revoke;
            audio.onerror = revoke;
            await audio.play();
            return { ok: true, message: `合成成功，音频 ${(blob.size / 1024).toFixed(1)} KB，正在播放` };
        } catch (err) {
            if (url) { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }
            return { ok: false, message: err?.message ?? String(err) };
        }
    }
}
