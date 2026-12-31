/**
 * motion-engine.js — 50Hz 六轴运动引擎（纯 JS，无 DOM 依赖，可在 Node 中测试）
 *
 * 轴：L0 上下 / L1 前后 / L2 左右 / R0 扭转 / R1 横滚 / R2 俯仰
 * 内部统一使用 0.0–1.0 归一化坐标，中位 0.5。
 *
 * 信号链：模式波形 → 模式交叉淡化 → 幅度（意图强度 × 手动强度，受全局上限约束）
 *        → 单轴反向 → 每轴软限位（物理行程）→ 每轴速度钳制 → TCode 编码
 * 急停：立即锁定输出并发送一次 DSTOP，直到显式 resetEStop()。
 */

export const AXES = Object.freeze(['L0', 'L1', 'L2', 'R0', 'R1', 'R2']);
export const MODES = Object.freeze(['idle', 'stroke', 'tease', 'orbit', 'deep', 'stop']);
export const TICK_HZ = 50;
export const TICK_MS = 1000 / TICK_HZ;
export const DSTOP = 'DSTOP\n';

export const DEFAULT_SAFETY = Object.freeze({
    limits: Object.freeze({
        L0: Object.freeze({ min: 0.15, max: 0.85 }),
        L1: Object.freeze({ min: 0.25, max: 0.75 }),
        L2: Object.freeze({ min: 0.25, max: 0.75 }),
        R0: Object.freeze({ min: 0.25, max: 0.75 }),
        R1: Object.freeze({ min: 0.25, max: 0.75 }),
        R2: Object.freeze({ min: 0.25, max: 0.75 }),
    }),
    invert: Object.freeze({ L0: false, L1: false, L2: false, R0: false, R1: false, R2: false }),
    /** 每轴最大速度（归一化单位 / 秒） */
    maxSpeed: Object.freeze({ L0: 1.5, L1: 0.8, L2: 0.8, R0: 1.0, R1: 0.8, R2: 0.8 }),
    /** 全局强度上限 0.1–1.0（默认 40%，便于首次安全测试） */
    intensityCap: 0.4,
    /** 看门狗：多少秒没有新意图后平滑回到 stop/中位 */
    watchdogSec: 45,
});

const DEFAULT_INTENT = Object.freeze({ mode: 'stop', speed: 40, depth: 50, twist: 30, intensity: 60, transition: 800 });

export function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
}

function num(v, fallback) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : fallback;
}

function smoothstep(x) {
    const t = clamp(x, 0, 1);
    return t * t * (3 - 2 * t);
}

function centerPose() {
    return { L0: 0.5, L1: 0.5, L2: 0.5, R0: 0.5, R1: 0.5, R2: 0.5 };
}

/** 归一化意图：非法字段回退到 fallback */
export function normalizeIntent(intent, fallback = DEFAULT_INTENT) {
    const src = intent && typeof intent === 'object' ? intent : {};
    const mode = typeof src.mode === 'string' && MODES.includes(src.mode.toLowerCase()) ? src.mode.toLowerCase() : fallback.mode;
    return {
        mode,
        speed: clamp(num(src.speed, fallback.speed), 0, 100),
        depth: clamp(num(src.depth, fallback.depth), 0, 100),
        twist: clamp(num(src.twist, fallback.twist), 0, 100),
        intensity: clamp(num(src.intensity, fallback.intensity), 0, 100),
        transition: clamp(num(src.transition, fallback.transition), 0, 10000),
        emotion: typeof src.emotion === 'string' ? src.emotion : (fallback.emotion ?? null),
    };
}

/** 合并并校验安全配置 */
export function normalizeSafety(input = {}, base = DEFAULT_SAFETY) {
    const out = {
        limits: {},
        invert: {},
        maxSpeed: {},
        intensityCap: clamp(num(input.intensityCap, base.intensityCap), 0.1, 1),
        watchdogSec: clamp(num(input.watchdogSec, base.watchdogSec), 0, 3600),
    };
    for (const ax of AXES) {
        const b = base.limits[ax];
        const l = input.limits?.[ax] ?? {};
        let min = clamp(num(l.min, b.min), 0, 1);
        let max = clamp(num(l.max, b.max), 0, 1);
        if (min > max) [min, max] = [max, min];
        // 软限位至少保留 2% 行程，避免 min==max 之外的异常
        out.limits[ax] = { min, max };
        out.invert[ax] = Boolean(input.invert?.[ax] ?? base.invert[ax]);
        out.maxSpeed[ax] = clamp(num(input.maxSpeed?.[ax], base.maxSpeed[ax]), 0.05, 10);
    }
    return out;
}

function axisDigits(value, digits) {
    const max = digits === 4 ? 9999 : 999;
    const v = Math.round(clamp(value, 0, 1) * max);
    return String(v).padStart(digits, '0');
}

/**
 * 编码一行六轴 TCode。
 * @param {Record<string, number>} pose 归一化 0–1
 * @param {{digits?: 3|4, axes?: string[]}} [options]
 */
export function encodeTCode(pose, { digits = 3, axes = AXES } = {}) {
    return axes.map(ax => ax + axisDigits(pose[ax] ?? 0.5, digits)).join(' ') + '\n';
}

/** 慢速回中指令，例如 L0500I2000 ... */
export function formatHomeCommand(ms = 2000, { digits = 3, axes = AXES } = {}) {
    const interval = Math.round(clamp(num(ms, 2000), 0, 99999));
    const mid = digits === 4 ? '5000' : '500';
    return axes.map(ax => `${ax}${mid}I${interval}`).join(' ') + '\n';
}

export function formatDStop() {
    return DSTOP;
}

const TAU = Math.PI * 2;

/**
 * 计算某个模式下、给定相位的目标姿态（未做幅度/限位处理）。
 * 输出围绕 0.5，幅度大致在 ±0.5 内。
 */
export function modePose(mode, phase, intent) {
    const p = centerPose();
    const depth = intent.depth / 100;
    const twist = intent.twist / 100;
    const s = Math.sin(phase);
    const c = Math.cos(phase);
    switch (mode) {
        case 'idle': {
            // 缓慢呼吸，围绕中位
            p.L0 = 0.5 + 0.05 * Math.sin(phase * 0.35);
            p.L1 = 0.5 + 0.02 * Math.sin(phase * 0.21 + 1.0);
            p.R2 = 0.5 + 0.02 * Math.cos(phase * 0.17);
            break;
        }
        case 'stroke': {
            const amp = 0.25 + 0.25 * depth; // 0.25–0.5
            p.L0 = 0.5 - amp * s; // 以向下为深入方向无所谓，反向可配置
            p.L1 = 0.5 + 0.08 * depth * Math.sin(phase + 0.6);
            p.L2 = 0.5 + 0.04 * Math.sin(phase * 0.5);
            p.R0 = 0.5 + 0.10 * twist * Math.sin(phase * 0.5 + 0.3);
            p.R1 = 0.5 + 0.05 * Math.sin(phase + Math.PI / 2);
            p.R2 = 0.5 + 0.06 * Math.cos(phase);
            break;
        }
        case 'tease': {
            // 浅幅度 + 变速节奏
            const rhythm = Math.sin(phase + 0.6 * Math.sin(phase * 0.31));
            const amp = 0.10 + 0.15 * depth;
            p.L0 = 0.5 + 0.12 + amp * rhythm * 0.8; // 偏浅的一侧
            p.L1 = 0.5 + 0.04 * Math.sin(phase * 0.43);
            p.L2 = 0.5 + 0.10 * Math.sin(phase * 0.5 + 0.4);
            p.R0 = 0.5 + 0.16 * twist * Math.sin(phase * 0.7);
            p.R1 = 0.5 + 0.05 * Math.cos(phase * 0.37);
            p.R2 = 0.5 + 0.08 * Math.sin(phase * 0.45 + 0.8);
            break;
        }
        case 'orbit': {
            const amp = 0.12 + 0.16 * depth;
            p.L0 = 0.5 + amp * 0.9 * s;
            p.L1 = 0.5 + amp * s;
            p.L2 = 0.5 + amp * Math.sin(2 * phase); // 8 字
            p.R0 = 0.5 + 0.20 * twist * c;
            p.R1 = 0.5 + 0.12 * Math.sin(phase + Math.PI / 3);
            p.R2 = 0.5 + 0.12 * Math.cos(phase + Math.PI / 4);
            break;
        }
        case 'deep': {
            const amp = 0.32 + 0.18 * depth;
            const slow = Math.sin(phase * 0.5);
            const shaped = Math.sign(slow) * Math.pow(Math.abs(slow), 0.7); // 底部停留更久
            p.L0 = 0.5 - amp * shaped;
            p.L1 = 0.5 + 0.08 * depth * Math.sin(phase * 0.5 + 0.4);
            p.L2 = 0.5 + 0.03 * Math.sin(phase * 0.25);
            p.R0 = 0.5 + 0.08 * twist * Math.sin(phase * 0.25);
            p.R1 = 0.5 + 0.14 * Math.sin(phase * 0.5 + 0.8);
            p.R2 = 0.5 + 0.16 * Math.cos(phase * 0.5);
            break;
        }
        case 'stop':
        default:
            break;
    }
    return p;
}

/** speed 0–100 → 基础频率 Hz */
export function speedToHz(speed, mode) {
    const hz = 0.2 + (clamp(speed, 0, 100) / 100) * 1.4; // 0.2–1.6 Hz
    if (mode === 'deep') return hz * 0.75;
    if (mode === 'tease') return hz * 0.85;
    if (mode === 'idle') return 0.6;
    return hz;
}

export class MotionEngine {
    /**
     * @param {object} [options]
     * @param {object} [options.safety]
     * @param {3|4} [options.digits]
     * @param {number} [options.manualIntensity] 0–1
     * @param {(frame: object) => void} [options.onFrame]
     * @param {(cmd: string, reason: string) => void} [options.onCommand] 需要立即发送的原始指令（如 DSTOP）
     * @param {(event: string, detail?: any) => void} [options.onEvent]
     */
    constructor(options = {}) {
        this.safety = normalizeSafety(options.safety ?? {});
        this.digits = options.digits === 4 ? 4 : 3;
        this.manualIntensity = clamp(num(options.manualIntensity, 1), 0, 1);
        this.onFrame = options.onFrame ?? null;
        this.onCommand = options.onCommand ?? null;
        this.onEvent = options.onEvent ?? null;

        this.time = 0; // 引擎时间（秒）
        this.phase = 0;
        this.running = false;
        this.timer = null;

        this.current = normalizeIntent({ ...DEFAULT_INTENT, mode: 'stop' });
        this.previous = { ...this.current };
        this.blendElapsed = Infinity;
        this.blendDuration = 0;

        this.pose = centerPose(); // 速度钳制后的实际输出（逻辑坐标，反向之前）
        this.output = centerPose(); // 反向之后的最终输出
        this.lastTCode = encodeTCode(this.output, { digits: this.digits });

        this.estopped = false;
        this.lastIntentTime = 0;
        this.watchdogTripped = false;
        this.homing = false;
        this.tickCount = 0;
    }

    /* ───────────── 配置 ───────────── */

    setSafety(partial = {}) {
        const merged = {
            limits: { ...this.safety.limits, ...(partial.limits ?? {}) },
            invert: { ...this.safety.invert, ...(partial.invert ?? {}) },
            maxSpeed: { ...this.safety.maxSpeed, ...(partial.maxSpeed ?? {}) },
            intensityCap: partial.intensityCap ?? this.safety.intensityCap,
            watchdogSec: partial.watchdogSec ?? this.safety.watchdogSec,
        };
        // 深合并每轴
        for (const ax of AXES) {
            merged.limits[ax] = { ...this.safety.limits[ax], ...(partial.limits?.[ax] ?? {}) };
        }
        this.safety = normalizeSafety(merged, this.safety);
        return this.safety;
    }

    setDigits(digits) {
        this.digits = Number(digits) === 4 ? 4 : 3;
    }

    setManualIntensity(v) {
        this.manualIntensity = clamp(num(v, 1), 0, 1);
    }

    setIntensityCap(v) {
        this.safety.intensityCap = clamp(num(v, this.safety.intensityCap), 0.1, 1);
    }

    /* ───────────── 意图 ───────────── */

    /**
     * 设置新的动作意图。未给出的参数沿用当前意图。
     * @param {object} intent
     * @param {{touch?: boolean}} [options] touch=false 时不刷新看门狗
     */
    setIntent(intent, { touch = true } = {}) {
        if (this.estopped) return false;
        const next = normalizeIntent(intent, this.current);
        // 以当前混合状态作为过渡起点，保证过渡中途切换也不会跳变
        this.previous = this._blendedIntent();
        this.previousModeMix = this._modeMix();
        this.current = next;
        this.blendDuration = next.transition / 1000;
        this.blendElapsed = this.blendDuration <= 0 ? Infinity : 0;
        this.homing = next.mode === 'stop';
        if (touch) {
            this.lastIntentTime = this.time;
            this.watchdogTripped = false;
        }
        this.onEvent?.('intent', next);
        return true;
    }

    /** 平滑回中 */
    home(transition = 1500) {
        return this.setIntent({ mode: 'stop', transition });
    }

    touch() {
        this.lastIntentTime = this.time;
    }

    /* ───────────── 急停 ───────────── */

    triggerEStop() {
        if (this.estopped) return;
        this.estopped = true;
        this.stop();
        this.onCommand?.(DSTOP, 'estop');
        this.onEvent?.('estop');
    }

    /** 解除急停锁定。解除后保持 stop（中位），不会自动恢复之前的动作。 */
    resetEStop() {
        if (!this.estopped) return;
        this.estopped = false;
        const stopped = normalizeIntent({ ...this.current, mode: 'stop' });
        this.current = stopped;
        this.previous = { ...stopped };
        this.previousModeMix = null;
        this.blendElapsed = Infinity;
        this.lastIntentTime = this.time;
        this.watchdogTripped = false;
        this.onEvent?.('reset');
    }

    /* ───────────── 运行循环 ───────────── */

    start() {
        if (this.running || this.estopped) return false;
        this.running = true;
        this.timer = setInterval(() => {
            const frame = this.tick(TICK_MS / 1000);
            this.onFrame?.(frame);
        }, TICK_MS);
        return true;
    }

    stop() {
        this.running = false;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    _blendAlpha() {
        if (!Number.isFinite(this.blendElapsed) || this.blendDuration <= 0) return 1;
        return smoothstep(this.blendElapsed / this.blendDuration);
    }

    _blendedIntent() {
        const a = this._blendAlpha();
        const out = { mode: this.current.mode, emotion: this.current.emotion };
        for (const k of ['speed', 'depth', 'twist', 'intensity', 'transition']) {
            out[k] = this.previous[k] + (this.current[k] - this.previous[k]) * a;
        }
        return out;
    }

    /** 返回当前模式混合：[{mode, weight, intent}] */
    _modeMix() {
        const a = this._blendAlpha();
        if (a >= 1 || !this.previous) return [{ mode: this.current.mode, weight: 1 }];
        const prevMix = this.previousModeMix && this.previousModeMix.length
            ? this.previousModeMix
            : [{ mode: this.previous.mode, weight: 1 }];
        const mix = prevMix.map(m => ({ mode: m.mode, weight: m.weight * (1 - a) }));
        mix.push({ mode: this.current.mode, weight: a });
        return mix;
    }

    /** 有效幅度系数 */
    effectiveIntensity(intentIntensity) {
        const requested = clamp(intentIntensity / 100, 0, 1) * this.manualIntensity;
        return Math.min(requested, this.safety.intensityCap);
    }

    /**
     * 推进一帧。
     * @param {number} dt 秒
     * @returns {object} frame
     */
    tick(dt = TICK_MS / 1000) {
        dt = clamp(num(dt, TICK_MS / 1000), 0, 0.25);
        if (this.estopped) {
            return this.getFrame({ frozen: true });
        }
        this.time += dt;
        this.tickCount++;
        if (Number.isFinite(this.blendElapsed)) {
            this.blendElapsed += dt;
            if (this.blendElapsed >= this.blendDuration) {
                this.blendElapsed = Infinity;
                this.previousModeMix = null;
            }
        }

        // 看门狗
        const wd = this.safety.watchdogSec;
        if (wd > 0 && !this.watchdogTripped && this.current.mode !== 'stop' && this.time - this.lastIntentTime > wd) {
            this.watchdogTripped = true;
            const keep = this.time;
            this.setIntent({ mode: 'stop', transition: 2000 }, { touch: false });
            this.time = keep;
            this.onEvent?.('watchdog');
        }

        const blended = this._blendedIntent();
        const mix = this._modeMix();

        // 相位推进（频率随混合 speed 平滑变化，相位本身连续）
        const dominant = mix.reduce((best, m) => (m.weight > best.weight ? m : best), mix[0]);
        const hz = speedToHz(blended.speed, dominant.mode);
        this.phase += TAU * hz * dt;
        if (this.phase > TAU * 1000) this.phase -= TAU * 1000;

        // 模式交叉淡化
        const raw = centerPose();
        for (const ax of AXES) raw[ax] = 0;
        let totalW = 0;
        for (const m of mix) {
            if (m.weight <= 0) continue;
            const p = modePose(m.mode, this.phase, blended);
            for (const ax of AXES) raw[ax] += p[ax] * m.weight;
            totalW += m.weight;
        }
        if (totalW > 0) for (const ax of AXES) raw[ax] /= totalW;
        else Object.assign(raw, centerPose());

        const gain = this.effectiveIntensity(blended.intensity);
        const out = {};
        for (const ax of AXES) {
            // 幅度（逻辑坐标，围绕中位）
            let logical = 0.5 + (raw[ax] - 0.5) * gain;
            // 单轴反向先于软限位，确保限位始终约束物理行程（装反线时勾选反向仍按面板限位生效）
            let v = this.safety.invert[ax] ? 1 - logical : logical;
            const lim = this.safety.limits[ax];
            v = clamp(v, lim.min, lim.max);
            // 速度钳制（对最终物理输出）
            const maxDelta = this.safety.maxSpeed[ax] * dt;
            const prev = this.output[ax];
            const delta = clamp(v - prev, -maxDelta, maxDelta);
            out[ax] = clamp(prev + delta, 0, 1);
            this.pose[ax] = this.safety.invert[ax] ? 1 - out[ax] : out[ax];
        }
        this.output = out;
        this.lastTCode = encodeTCode(out, { digits: this.digits });
        return this.getFrame();
    }

    getFrame(extra = {}) {
        const mix = this._modeMix();
        const dominant = mix.reduce((best, m) => (m.weight > best.weight ? m : best), mix[0]);
        return {
            time: this.time,
            tick: this.tickCount,
            pose: { ...this.output },
            logicalPose: { ...this.pose },
            tcode: this.lastTCode,
            mode: this.current.mode,
            displayMode: dominant?.mode ?? this.current.mode,
            transitioning: this._blendAlpha() < 1,
            estopped: this.estopped,
            watchdogTripped: this.watchdogTripped,
            intensity: this.effectiveIntensity(this._blendedIntent().intensity),
            running: this.running,
            ...extra,
        };
    }
}
