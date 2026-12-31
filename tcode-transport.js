/**
 * tcode-transport.js — 输出通道
 *  - MockTransport：开发期模拟器，保存最近的六轴采样（环形缓冲）与最近一行 TCode
 *  - WebSerialTransport：通过 navigator.serial 以 115200 连接真机，非阻塞写入队列（忙时只保留最新一帧）
 */

import { AXES, DSTOP } from './motion-engine.js';

export class MockTransport {
    /**
     * @param {{capacity?: number}} [options]
     */
    constructor({ capacity = 600 } = {}) {
        this.kind = 'mock';
        this.capacity = capacity;
        this.buffer = [];
        this.lastTCode = '';
        this.lastPose = null;
        this.connected = true;
        this.rawLog = [];
        this.listeners = new Set();
    }

    onChange(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    _emit(evt) {
        for (const fn of this.listeners) {
            try { fn(evt); } catch (e) { console.error('[st-osr6-sovits] mock listener error', e); }
        }
    }

    async connect() {
        this.connected = true;
        return true;
    }

    async disconnect() {
        this.connected = true; // 模拟器始终可用
        return true;
    }

    isConnected() {
        return true;
    }

    /** 写入一帧（引擎每 20ms 调用一次） */
    write(frame) {
        if (!frame) return;
        const sample = { t: frame.time ?? performance.now() / 1000, pose: { ...frame.pose }, mode: frame.displayMode ?? frame.mode };
        this.buffer.push(sample);
        if (this.buffer.length > this.capacity) this.buffer.splice(0, this.buffer.length - this.capacity);
        this.lastTCode = frame.tcode ?? this.lastTCode;
        this.lastPose = sample.pose;
    }

    sendRaw(cmd) {
        this.rawLog.push({ t: Date.now(), cmd });
        if (this.rawLog.length > 50) this.rawLog.shift();
        if (typeof cmd === 'string' && cmd.startsWith('DSTOP')) this.lastTCode = DSTOP;
        this._emit({ type: 'raw', cmd });
    }

    getSamples() {
        return this.buffer;
    }

    clear() {
        this.buffer.length = 0;
    }
}

export function isWebSerialSupported() {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
}

export class WebSerialTransport {
    /**
     * @param {{baudRate?: number, onStatus?: (status: string, detail?: any) => void}} [options]
     */
    constructor({ baudRate = 115200, onStatus = null } = {}) {
        this.kind = 'serial';
        this.baudRate = baudRate;
        this.onStatus = onStatus;
        this.port = null;
        this.writer = null;
        this.encoder = new TextEncoder();
        this.writing = false;
        this.pendingFrame = null;
        /** @type {{cmd: string, resolve?: (ok: boolean) => void}[]} */
        this.priorityQueue = [];
        this.connected = false;
        this.dropped = 0;
        this.written = 0;
        this.lastTCode = '';
        this.lastError = null;
        this._disconnectHandler = null;
    }

    _status(status, detail) {
        try { this.onStatus?.(status, detail); } catch (e) { console.error(e); }
    }

    /**
     * 请求用户选择串口并打开。必须在用户点击事件中调用。
     * @param {{reuseGranted?: boolean}} [options] reuseGranted=true 时优先使用之前授权过的端口
     */
    async connect({ reuseGranted = false } = {}) {
        if (!isWebSerialSupported()) {
            throw new Error('当前浏览器不支持 WebSerial，请使用桌面版 Chrome / Edge。');
        }
        if (this.connected) return true;
        let port = null;
        if (reuseGranted) {
            const ports = await navigator.serial.getPorts();
            port = ports[0] ?? null;
        }
        if (!port) port = await navigator.serial.requestPort();
        await port.open({ baudRate: this.baudRate, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' });
        this.port = port;
        this.writer = port.writable.getWriter();
        this.connected = true;
        this.lastError = null;

        this._disconnectHandler = (event) => {
            if (event.target === this.port || event.port === this.port) {
                this._handleLost('设备已拔出');
            }
        };
        navigator.serial.addEventListener('disconnect', this._disconnectHandler);
        this._status('connected');
        return true;
    }

    _clearDisconnectHandler() {
        if (this._disconnectHandler) {
            try { navigator.serial.removeEventListener('disconnect', this._disconnectHandler); } catch { /* ignore */ }
            this._disconnectHandler = null;
        }
    }

    _handleLost(reason) {
        this._clearDisconnectHandler();
        this.connected = false;
        this.pendingFrame = null;
        this._failPriority(false);
        try { this.writer?.releaseLock(); } catch { /* ignore */ }
        this.writer = null;
        this.port = null;
        this._status('disconnected', reason);
    }

    async disconnect() {
        this._clearDisconnectHandler();
        const writer = this.writer;
        const port = this.port;
        this.connected = false;
        this.writer = null;
        this.port = null;
        this.pendingFrame = null;
        this._failPriority(false);
        try {
            if (writer) {
                // close() 会释放锁；再 releaseLock 可能抛错，忽略即可
                await writer.close().catch(() => {});
                try { writer.releaseLock(); } catch { /* ignore */ }
            }
        } catch { /* ignore */ }
        try { await port?.close(); } catch { /* ignore */ }
        this._status('disconnected', '手动断开');
    }

    isConnected() {
        return this.connected && !!this.writer;
    }

    /**
     * 非阻塞写入一帧。若串口仍在写上一帧，则只保留最新帧，丢弃过期帧，避免堆积延迟。
     */
    write(frame) {
        if (!frame || !this.isConnected()) return;
        const line = frame.tcode;
        if (!line) return;
        if (this.writing) {
            if (this.pendingFrame !== null) this.dropped++;
            this.pendingFrame = line;
            return;
        }
        this._writeLoop(line);
    }

    _failPriority(ok = false) {
        while (this.priorityQueue.length) {
            const item = this.priorityQueue.shift();
            try { item.resolve?.(ok); } catch { /* ignore */ }
        }
    }

    async _writeLoop(firstCmd) {
        this.writing = true;
        /** @type {{cmd: string, resolve?: (ok: boolean) => void}|null} */
        let next = { cmd: firstCmd };
        try {
            while (next !== null && this.writer) {
                await this.writer.write(this.encoder.encode(next.cmd));
                this.written++;
                this.lastTCode = next.cmd;
                try { next.resolve?.(true); } catch { /* ignore */ }
                if (this.priorityQueue.length) {
                    next = this.priorityQueue.shift();
                    this.pendingFrame = null; // 优先指令之后丢弃旧帧
                } else if (this.pendingFrame !== null) {
                    next = { cmd: this.pendingFrame };
                    this.pendingFrame = null;
                } else {
                    next = null;
                }
            }
        } catch (error) {
            this.lastError = error;
            console.error('[st-osr6-sovits] 串口写入失败', error);
            try { next?.resolve?.(false); } catch { /* ignore */ }
            this._failPriority(false);
            this._handleLost(error?.message ?? '写入失败');
        } finally {
            this.writing = false;
            // 若循环因 writer 被清空而退出，确保排队中的优先指令不会永远挂起
            if (this.priorityQueue.length && !this.writer) this._failPriority(false);
        }
    }

    /**
     * 立即发送原始指令（急停 DSTOP、回中等），优先于普通帧。
     * 返回的 Promise 在该指令实际写出（或连接丢失）后 resolve。
     * @param {string} cmd
     */
    async sendRaw(cmd) {
        if (!this.isConnected() || typeof cmd !== 'string') return false;
        this.pendingFrame = null;
        if (this.writing) {
            return await new Promise((resolve) => {
                this.priorityQueue.push({ cmd, resolve });
            });
        }
        await this._writeLoop(cmd);
        return this.isConnected();
    }
}

export { AXES };
