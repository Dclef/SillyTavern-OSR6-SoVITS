// Node 自检：node tests/verify.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
    if (cond) { passed++; console.log(`  ✔ ${name}`); }
    else { failed++; console.log(`  ✘ ${name} ${detail}`); }
}

console.log('1) 语法检查 node --check');
for (const f of readdirSync(root).filter(f => f.endsWith('.js'))) {
    try { execFileSync(process.execPath, ['--check', join(root, f)]); check(f, true); }
    catch (e) { check(f, false, String(e.stderr ?? e)); }
}
try { execFileSync(process.execPath, ['--check', join(root, 'tests/verify.mjs')]); check('tests/verify.mjs', true); }
catch (e) { check('tests/verify.mjs', false, String(e.stderr ?? e)); }

console.log('2) manifest.json');
{
    let m = null;
    try { m = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')); } catch (e) { /* */ }
    check('manifest 是合法 JSON', !!m);
    for (const k of ['display_name', 'loading_order', 'requires', 'optional', 'js', 'css', 'author', 'version', 'homePage']) {
        check(`manifest 含字段 ${k}`, m && Object.hasOwn(m, k));
    }
    check('manifest.js = index.js', m?.js === 'index.js');
    check('manifest.css = style.css', m?.css === 'style.css');
}

console.log('3) tag-parser.js');
const T = await import(join(root, 'tag-parser.js'));
{
    const a = T.parseMotionTag('<motion mode="stroke" speed="40" depth="70" twist="20" intensity="55" emotion="whisper" transition="1200"/>');
    check('普通标签解析', a.mode === 'stroke' && a.speed === 40 && a.depth === 70 && a.twist === 20 && a.intensity === 55 && a.emotion === 'whisper' && a.transition === 1200, JSON.stringify(a));
    const b = T.parseMotionTag("<motion  mode = 'orbit' speed = '33' ></motion>");
    check('单引号 / 成对标签 / 多余空白', b.mode === 'orbit' && b.speed === 33, JSON.stringify(b));
    const c = T.parseMotionTag('<MOTION MODE="Deep" SPEED=45/>');
    check('大小写不敏感 / 无引号属性', c.mode === 'deep' && c.speed === 45, JSON.stringify(c));
    const d = T.parseMotionTag('<motion mode="fly" speed="99999" depth="-50" twist="abc" intensity="1e9" transition="999999" unknown="x"/>');
    check('极端/非法数值被钳制或忽略', d.mode === undefined && d.speed === 100 && d.depth === 0 && d.twist === undefined && d.intensity === 100 && d.transition === 10000 && d.unknown === undefined, JSON.stringify(d));
    let crashed = false;
    try { T.parseMotionTag(null); T.splitIntoPlaybackSegments(undefined); T.splitIntoPlaybackSegments('<motion'); T.parseMotionAttributes('=== ""'); } catch { crashed = true; }
    check('异常输入不崩溃', !crashed);

    const multi = T.splitIntoPlaybackSegments('<motion mode="tease" speed="30"/>你好呀。今天<motion mode="deep" intensity="80"/>过得怎么样？\n<motion mode="stop"/>那就先到这里。');
    check('一条回复多个标签 → 3 句', multi.segments.length === 3, JSON.stringify(multi.segments));
    check('句首标签绑定到紧随其后的句子', multi.segments[0]?.motion?.mode === 'tease' && multi.segments[0]?.text === '你好呀。');
    check('句中标签绑定到所在句子', multi.segments[1]?.motion?.mode === 'deep' && multi.segments[1]?.text === '今天过得怎么样？');
    check('后续标签覆盖模式', multi.segments[2]?.motion?.mode === 'stop');
    check('干净文本去除全部标签', multi.cleanText === '你好呀。今天过得怎么样？\n那就先到这里。', JSON.stringify(multi.cleanText));

    const inherit = T.splitIntoPlaybackSegments('<motion mode="orbit"/>第一句。第二句。第三句。');
    check('无标签句子继承上一动作', inherit.segments.length === 3 && inherit.segments[2].motion?.mode === 'orbit' && inherit.segments[2].motionInherited === true);

    const en = T.splitSentences('Hello there. How are you? I am fine! Mr.');
    check('英文分句', en.length >= 3 && en[0] === 'Hello there.' && en[1] === 'How are you?', JSON.stringify(en));
    const zh = T.splitSentences('他说：“好的！”然后走了……真的吗？！价格是3.14元。');
    check('中文分句（引号、省略号、连续问叹号、小数）', zh.length === 4 && zh[0] === '他说：“好的！”' && zh[3] === '价格是3.14元。', JSON.stringify(zh));

    check('stripMotionTags 去除标签', T.stripMotionTags('a<motion mode="x"/>b') === 'a b' && T.stripMotionTags('你<motion mode="x"/>好') === '你好');
    check('流式未闭合标签被隐藏', T.stripMotionTags('你好 <motion mode="str') === '你好 ');
    check('cleanText', T.cleanText('<motion mode="idle"></motion> 早安。') === '早安。');

    // DOM 隐藏（用最小的伪 DOM 验证跨文本节点）
    const mkText = (v) => ({ nodeType: 3, nodeValue: v });
    const nodes = [mkText('你好<mot'), mkText('ion mode="stroke"/>世界<motion mode="a"'), mkText('')];
    const fakeRoot = {
        ownerDocument: {
            createTreeWalker: () => { let i = 0; return { nextNode: () => nodes[i++] ?? null }; },
        },
        querySelectorAll: () => [],
    };
    T.hideMotionTagsInElement(fakeRoot);
    const joined = nodes.map(n => n.nodeValue).join('');
    check('DOM 跨文本节点隐藏标签', joined === '你好世界', JSON.stringify(joined));
}

console.log('4) motion-engine.js');
const E = await import(join(root, 'motion-engine.js'));
const { MotionEngine, AXES } = E;
const DT = 1 / 50;
{
    check('encodeTCode 3 位', E.encodeTCode({ L0: 0.5, L1: 0, L2: 1, R0: 0.5, R1: 0.25, R2: 0.75 }) === 'L0500 L1000 L2999 R0500 R1250 R2749\n', JSON.stringify(E.encodeTCode({ L0: 0.5, L1: 0, L2: 1, R0: 0.5, R1: 0.25, R2: 0.75 })));
    check('encodeTCode 4 位', E.encodeTCode({ L0: 0.5 }, { digits: 4 }).startsWith('L05000 L15000'), E.encodeTCode({ L0: 0.5 }, { digits: 4 }));
    check('formatHomeCommand', E.formatHomeCommand(2000) === 'L0500I2000 L1500I2000 L2500I2000 R0500I2000 R1500I2000 R2500I2000\n', E.formatHomeCommand(2000));
    check('DSTOP', E.DSTOP === 'DSTOP\n');
}
{
    // 所有模式 50Hz 运行，输出合法且有运动
    for (const mode of ['idle', 'stroke', 'tease', 'orbit', 'deep', 'stop']) {
        const e = new MotionEngine({ safety: { intensityCap: 1 } });
        e.setIntent({ mode, speed: 60, depth: 80, intensity: 100, transition: 400 });
        let ok = true;
        let moved = 0;
        let prev = { ...e.output };
        let frames = 0;
        for (let i = 0; i < 300; i++) {
            const f = e.tick(DT);
            frames++;
            for (const ax of AXES) {
                const v = f.pose[ax];
                if (!Number.isFinite(v) || v < 0 || v > 1) ok = false;
                moved = Math.max(moved, Math.abs(v - prev[ax]));
            }
            if (!/^L0\d{3} L1\d{3} L2\d{3} R0\d{3} R1\d{3} R2\d{3}\n$/.test(f.tcode)) ok = false;
            prev = f.pose;
        }
        check(`模式 ${mode} 50Hz 运行 6 秒，输出合法`, ok && frames === 300 && Math.abs(e.time - 6) < 1e-6);
        if (mode === 'stop') {
            check('stop 最终回到中位', AXES.every(ax => Math.abs(e.output[ax] - 0.5) < 0.01), JSON.stringify(e.output));
        } else {
            const span = AXES.some(ax => Math.abs(e.output[ax] - 0.5) > 0.005);
            check(`模式 ${mode} 产生运动`, moved > 0 && span);
        }
    }
}
{
    // 平滑过渡：从 deep 大幅运动切换到 orbit，不应跳变
    const e = new MotionEngine({ safety: { intensityCap: 1 } });
    e.setIntent({ mode: 'deep', speed: 80, depth: 100, intensity: 100, transition: 300 });
    for (let i = 0; i < 200; i++) e.tick(DT);
    let prev = { ...e.output };
    let maxStep = 0;
    e.setIntent({ mode: 'orbit', speed: 90, depth: 100, intensity: 100, transition: 1000 });
    for (let i = 0; i < 100; i++) {
        const f = e.tick(DT);
        for (const ax of AXES) maxStep = Math.max(maxStep, Math.abs(f.pose[ax] - prev[ax]));
        prev = f.pose;
    }
    check('模式切换平滑（单帧最大变化 ≤ 速度钳制 1.5/50）', maxStep <= 1.5 * DT + 1e-9, `maxStep=${maxStep}`);

    // 过渡中途再次切换
    e.setIntent({ mode: 'tease', transition: 800 });
    for (let i = 0; i < 10; i++) e.tick(DT);
    prev = { ...e.output };
    e.setIntent({ mode: 'stroke', transition: 800 });
    maxStep = 0;
    for (let i = 0; i < 60; i++) {
        const f = e.tick(DT);
        for (const ax of AXES) maxStep = Math.max(maxStep, Math.abs(f.pose[ax] - prev[ax]));
        prev = f.pose;
    }
    check('过渡中途再次切换也不跳变', maxStep <= 1.5 * DT + 1e-9, `maxStep=${maxStep}`);
}
{
    // 软限位
    const e = new MotionEngine({ safety: { intensityCap: 1 } });
    e.setManualIntensity(1);
    const seen = Object.fromEntries(AXES.map(ax => [ax, [1, 0]]));
    for (const mode of ['stroke', 'deep', 'orbit', 'tease']) {
        e.setIntent({ mode, speed: 100, depth: 100, twist: 100, intensity: 100, transition: 200 });
        for (let i = 0; i < 400; i++) {
            const f = e.tick(DT);
            for (const ax of AXES) { seen[ax][0] = Math.min(seen[ax][0], f.pose[ax]); seen[ax][1] = Math.max(seen[ax][1], f.pose[ax]); }
        }
    }
    const lim = e.safety.limits;
    check('软限位始终生效', AXES.every(ax => seen[ax][0] >= lim[ax].min - 1e-9 && seen[ax][1] <= lim[ax].max + 1e-9), JSON.stringify(seen));

    // 自定义更紧的限位
    e.setSafety({ limits: { L0: { min: 0.4, max: 0.6 } } });
    let lo = 1, hi = 0;
    for (let i = 0; i < 400; i++) { const f = e.tick(DT); if (i < 100) continue; lo = Math.min(lo, f.pose.L0); hi = Math.max(hi, f.pose.L0); }
    check('自定义 L0 限位 0.4–0.6 生效（限速过渡后）', lo >= 0.4 - 1e-9 && hi <= 0.6 + 1e-9, `${lo}..${hi}`);
}
{
    // 全局强度上限
    const e = new MotionEngine(); // 默认 0.4
    check('默认全局强度上限 40%', e.safety.intensityCap === 0.4);
    e.setIntent({ mode: 'stroke', speed: 60, depth: 100, intensity: 100, transition: 100 });
    let lo = 1, hi = 0;
    for (let i = 0; i < 500; i++) { const f = e.tick(DT); if (i > 100) { lo = Math.min(lo, f.pose.L0); hi = Math.max(hi, f.pose.L0); } }
    check('强度上限 40% 限制 L0 幅度', hi - lo <= 0.4 * 1.0 + 0.02 && hi - lo > 0.1, `${lo}..${hi}`);
}
{
    // 反向
    const a = new MotionEngine({ safety: { intensityCap: 1 } });
    const b = new MotionEngine({ safety: { intensityCap: 1, invert: { L0: true } } });
    for (const e of [a, b]) e.setIntent({ mode: 'stroke', speed: 50, depth: 70, intensity: 100, transition: 100 });
    let ok = true;
    for (let i = 0; i < 300; i++) {
        const fa = a.tick(DT);
        const fb = b.tick(DT);
        if (Math.abs((1 - fa.pose.L0) - fb.pose.L0) > 1e-9) ok = false;
        if (Math.abs(fa.pose.L1 - fb.pose.L1) > 1e-9) ok = false;
    }
    check('单轴反向：L0 输出 = 1 - 原值，其它轴不变', ok);
}
{
    // 速度钳制：把速度上限调低，任何指令都不能超过
    const e = new MotionEngine({ safety: { intensityCap: 1, maxSpeed: { L0: 0.2 } } });
    e.setIntent({ mode: 'stroke', speed: 100, depth: 100, intensity: 100, transition: 0 });
    let prev = e.output.L0;
    let maxStep = 0;
    for (let i = 0; i < 300; i++) {
        const f = e.tick(DT);
        maxStep = Math.max(maxStep, Math.abs(f.pose.L0 - prev));
        prev = f.pose.L0;
    }
    check('速度钳制：L0 每秒最多 0.2', maxStep <= 0.2 * DT + 1e-9, `maxStep=${maxStep}`);
}
{
    // 看门狗
    const e = new MotionEngine({ safety: { intensityCap: 1, watchdogSec: 5 } });
    e.setIntent({ mode: 'stroke', speed: 60, depth: 80, intensity: 100, transition: 300 });
    for (let i = 0; i < 50 * 4; i++) e.tick(DT);
    const beforeTrip = e.watchdogTripped;
    for (let i = 0; i < 50 * 6; i++) e.tick(DT);
    check('看门狗：超时前不触发', beforeTrip === false);
    check('看门狗：超时后触发并进入 stop', e.watchdogTripped === true && e.current.mode === 'stop');
    check('看门狗：最终回到中位', AXES.every(ax => Math.abs(e.output[ax] - 0.5) < 0.01), JSON.stringify(e.output));
    e.setIntent({ mode: 'stroke' });
    check('新意图清除看门狗状态', e.watchdogTripped === false);
}
{
    // 急停
    const cmds = [];
    const e = new MotionEngine({ safety: { intensityCap: 1 }, onCommand: (c) => cmds.push(c) });
    e.start();
    e.setIntent({ mode: 'stroke', speed: 70, depth: 90, intensity: 100, transition: 200 });
    for (let i = 0; i < 100; i++) e.tick(DT);
    e.triggerEStop();
    const frozen = { ...e.output };
    check('急停发送 DSTOP', cmds.length === 1 && cmds[0] === 'DSTOP\n', JSON.stringify(cmds));
    check('急停停止循环', e.running === false);
    let locked = true;
    for (let i = 0; i < 100; i++) {
        const f = e.tick(DT);
        if (AXES.some(ax => f.pose[ax] !== frozen[ax])) locked = false;
    }
    check('急停后输出锁定不变', locked);
    check('急停期间拒绝新意图', e.setIntent({ mode: 'deep' }) === false && e.start() === false);
    e.triggerEStop();
    check('重复急停不重复发送', cmds.length === 1);
    e.resetEStop();
    check('解除后可继续，且保持 stop', e.estopped === false && e.current.mode === 'stop' && e.start() === true);
    e.stop();
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
