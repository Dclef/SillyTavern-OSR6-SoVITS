/**
 * visualizer.js — 六轴实时波形 Canvas
 */

import { AXES } from './motion-engine.js';

export const AXIS_COLORS = Object.freeze({
    L0: '#ff6b6b',
    L1: '#ffa94d',
    L2: '#ffd43b',
    R0: '#69db7c',
    R1: '#4dabf7',
    R2: '#b197fc',
});

export const AXIS_LABELS = Object.freeze({
    L0: 'L0 上下',
    L1: 'L1 前后',
    L2: 'L2 左右',
    R0: 'R0 扭转',
    R1: 'R1 横滚',
    R2: 'R2 俯仰',
});

export class WaveformVisualizer {
    /**
     * @param {HTMLCanvasElement} canvas
     * @param {{seconds?: number, getSamples: () => {t:number, pose: Record<string, number>}[], getState: () => object}} options
     */
    constructor(canvas, { seconds = 8, getSamples, getState }) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.seconds = seconds;
        this.getSamples = getSamples;
        this.getState = getState;
        this.raf = null;
        this.visible = true;
        this._draw = this._draw.bind(this);
    }

    start() {
        if (this.raf) return;
        this.raf = requestAnimationFrame(this._draw);
    }

    stop() {
        if (this.raf) cancelAnimationFrame(this.raf);
        this.raf = null;
    }

    _resize() {
        const dpr = window.devicePixelRatio || 1;
        const rect = this.canvas.getBoundingClientRect();
        const w = Math.max(200, Math.round(rect.width));
        const h = Math.max(120, Math.round(rect.height));
        if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
            this.canvas.width = Math.round(w * dpr);
            this.canvas.height = Math.round(h * dpr);
        }
        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        return { w, h };
    }

    _draw() {
        this.raf = requestAnimationFrame(this._draw);
        if (!this.canvas.isConnected || this.canvas.offsetParent === null) return;
        const { w, h } = this._resize();
        const ctx = this.ctx;
        const state = this.getState?.() ?? {};
        const samples = this.getSamples?.() ?? [];

        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = '#15171c';
        ctx.fillRect(0, 0, w, h);

        const left = 36;
        const right = w - 8;
        const top = 22;
        const bottom = h - 18;
        const plotW = right - left;
        const plotH = bottom - top;

        // 网格
        ctx.lineWidth = 1;
        ctx.strokeStyle = '#2a2e37';
        ctx.fillStyle = '#7d8595';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        for (const v of [0, 0.25, 0.5, 0.75, 1]) {
            const y = bottom - v * plotH;
            ctx.beginPath();
            ctx.moveTo(left, y);
            ctx.lineTo(right, y);
            ctx.stroke();
            ctx.fillText(v.toFixed(2).replace('0.', '.'), left - 4, y);
        }
        // 中位线
        ctx.strokeStyle = '#3d4350';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        const midY = bottom - 0.5 * plotH;
        ctx.moveTo(left, midY);
        ctx.lineTo(right, midY);
        ctx.stroke();
        ctx.setLineDash([]);

        // 时间轴：以最新样本为右端
        const tEnd = samples.length ? samples[samples.length - 1].t : 0;
        const tStart = tEnd - this.seconds;
        const xOf = (t) => left + ((t - tStart) / this.seconds) * plotW;
        const yOf = (v) => bottom - Math.min(1, Math.max(0, v)) * plotH;

        ctx.save();
        ctx.beginPath();
        ctx.rect(left, top - 2, plotW, plotH + 4);
        ctx.clip();
        for (const ax of AXES) {
            ctx.strokeStyle = AXIS_COLORS[ax];
            ctx.lineWidth = ax === 'L0' ? 2 : 1.4;
            ctx.beginPath();
            let started = false;
            for (const s of samples) {
                if (s.t < tStart - 0.1) continue;
                const x = xOf(s.t);
                const y = yOf(s.pose?.[ax] ?? 0.5);
                if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
            }
            ctx.stroke();
        }
        ctx.restore();

        // 顶部状态
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.font = '11px sans-serif';
        let x = left;
        const modeText = state.estopped ? '急停锁定' : `${state.displayMode ?? state.mode ?? '-'}${state.transitioning ? ' (过渡中)' : ''}`;
        ctx.fillStyle = state.estopped ? '#ff6b6b' : '#d6d9e0';
        ctx.fillText(`模式: ${modeText}`, x, 5);
        x += ctx.measureText(`模式: ${modeText}`).width + 14;
        if (state.watchdogTripped) {
            ctx.fillStyle = '#ffa94d';
            ctx.fillText('看门狗回中', x, 5);
            x += ctx.measureText('看门狗回中').width + 14;
        }
        ctx.fillStyle = '#9aa3b2';
        const inten = typeof state.intensity === 'number' ? `${Math.round(state.intensity * 100)}%` : '-';
        ctx.fillText(`有效强度: ${inten}`, x, 5);

        // 底部：数值 + TCode
        ctx.textBaseline = 'bottom';
        ctx.font = '10px monospace';
        x = left;
        const pose = state.pose ?? {};
        for (const ax of AXES) {
            const label = `${ax}:${Math.round((pose[ax] ?? 0.5) * 999).toString().padStart(3, '0')}`;
            ctx.fillStyle = AXIS_COLORS[ax];
            ctx.fillText(label, x, h - 4);
            x += ctx.measureText(label).width + 8;
        }
        const tc = (state.tcode ?? '').trim();
        if (tc) {
            ctx.fillStyle = '#7d8595';
            ctx.textAlign = 'right';
            ctx.fillText(tc.length > 60 ? tc.slice(0, 60) : tc, right, h - 4);
            ctx.textAlign = 'left';
        }
    }
}
