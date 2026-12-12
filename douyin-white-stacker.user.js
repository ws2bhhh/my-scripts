// ==UserScript==
// @name         抖音白底立绘合成器 (GPU 加速版)
// @namespace    https://workbuddy.local/
// @version      3.1.0
// @description  采集抖音图文弹窗/笔记页轮播图片，白底转透明后叠加合成。GPU 着色器逐像素处理。
// @author       WorkBuddy
// @match        https://www.douyin.com/note/*
// @match        https://www.douyin.com/discover/*
// @match        https://www.douyin.com/user/*
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
    "use strict";

    /* ==================================================================
     * 配置默认值（面板可实时调整）
     * ================================================================== */
    const CFG = {
        whiteThreshold: 245, // 通道最小值 >= 该值 → 白底 → 全透明
        softness: 18, // 边缘柔化带宽
        maxSpread: 14, // 最大通道差，超过视为彩色像素保留
        minWhiteRatio: 30, // 白底占比低于该百分比 → 自动排除 (%)
        whiteExport: true, // 合成结果铺实心白底（取消勾选则导出透明 PNG）
        workMaxDim: 1600, // 合成画布最长边
        maxImages: 60,
        sampleSize: 96, // 白底占比采样边长
        fetchTimeout: 20000,
        // 采集为串行（逐张拉取），不再并发
    };

    const PANEL_ID = "wb-ws3-panel";

    const state = {
        items: [], // { url, blob, thumbUrl, ratio, selected, autoExcluded, userOverride, proc:{sig,canvas}, failed }
        // 全尺寸 bitmap 不常驻：采集时算完占比/缩略图/首处理即 close()，
        // 参数变更时由 getProcessed 临时从 blob 解码
        resultUrl: null,
        resultBlob: null,
        collecting: false,
        composing: false,
        pendingRecompose: false,
        collapsed: false,
    };

    /* ==================================================================
     * 基础工具
     * ================================================================== */
    const $ = (s, r) => (r || document).querySelector(s);
    const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const cfgSig = () =>
        `${CFG.whiteThreshold}|${CFG.softness}|${CFG.maxSpread}|${CFG.workMaxDim}`;

    let toastEl = null,
        toastTimer = null;
    function toast(msg, ms) {
        if (!toastEl) {
            toastEl = document.createElement("div");
            toastEl.style.cssText =
                "position:fixed;left:50%;top:24px;transform:translateX(-50%);z-index:2147483647;" +
                "padding:9px 16px;border-radius:8px;background:rgba(24,24,28,.94);color:#fff;" +
                "font:13px/1.5 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35);pointer-events:none";
            document.body.appendChild(toastEl);
        }
        toastEl.textContent = msg;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            toastEl.remove();
            toastEl = null;
        }, ms || 2200);
    }

    function setStatus(html) {
        const el = $("#wb-ws3-stat");
        if (el) el.innerHTML = html;
    }

    /* ==================================================================
     * URL 采集（实测校准：弹窗轮播原图带 aweme_images 特征）
     * ================================================================== */
    function dedupKey(url) {
        try {
            const u = new URL(url, location.href);
            // 去掉 ~tplv-xxx / ~noop 等变体后缀与扩展名，只留唯一资源路径。
            // 不含主机名：抖音 p3/p9 等 CDN 分片会把同一张图镜像到不同主机。
            return u.pathname
                .replace(/~[^/]*$/, "")
                .replace(/\.(webp|jpe?g|png|image)$/i, "");
        } catch (e) {
            return url.split("?")[0];
        }
    }

    function isImageUrl(u) {
        return (
            /^https?:\/\/[^/]+\//.test(u) &&
            (/~tplv-|\.image|\.jpe?g|\.png|\.webp|\.avif/i.test(u) ||
                /byteimg|douyinpic|snssdk|pstatp|bytecdnt/i.test(u))
        );
    }

    // 轮播原图特征：aweme_images（URL 路径 ~tplv-dy-aweme-images 或 query biz_tag=aweme_images）
    // 排除：裁切封面(cropcenter)、头像(avatar/100x100)、图标(emblem)
    function isGalleryImage(u) {
        if (!isImageUrl(u)) return false;
        if (!/aweme_?images/i.test(u)) return false;
        if (/cropcenter|aweme-avatar|\/100x100\/|emblem/i.test(u)) return false;
        return true;
    }

    function collectByFeature() {
        const map = new Map();
        const consider = (su) => {
            if (!su || !isGalleryImage(su)) return;
            const k = dedupKey(su);
            if (!map.has(k)) map.set(k, su);
        };
        $$("img").forEach((im) => {
            consider(
                im.currentSrc || im.src || im.getAttribute("data-src") || "",
            );
            if (im.srcset)
                im.srcset
                    .split(",")
                    .forEach((p) => consider(p.trim().split(/\s+/)[0]));
        });
        // 背景图形式的轮播（少数版本用 div 背景）
        $$('[style*="background-image"]').forEach((el) => {
            const m = (el.style.backgroundImage || "").match(
                /url\("?([^")]+)"?\)/,
            );
            if (m) consider(m[1]);
        });
        return Array.from(map.values());
    }

    // 兜底：翻页面注入的全局状态，找图片数组（同样限定 aweme_images 特征）
    function urlFromNode(v, depth) {
        if (depth > 8) return null;
        if (typeof v === "string") return isGalleryImage(v) ? v : null;
        if (v && typeof v === "object") {
            for (const k of [
                "url_list",
                "urlList",
                "urls",
                "image_list",
                "images",
            ]) {
                const x = v[k];
                if (Array.isArray(x)) {
                    for (const o of x) {
                        const got = urlFromNode(o, depth + 1);
                        if (got) return got;
                    }
                }
            }
            for (const k of [
                "url",
                "src",
                "origin_url",
                "display_url",
                "uri",
            ]) {
                const x = v[k];
                if (typeof x === "string" && isGalleryImage(x)) return x;
            }
        }
        return null;
    }

    function collectFromState() {
        const seen = new WeakSet();
        let visited = 0;
        const VISIT_CAP = 50000; // 节点计数上限，防止主线程长任务
        let best = { n: 0, urls: [] };
        const roots = [];
        for (const k of Object.keys(window)) {
            if (/^(?:_|__)[A-Za-z0-9_]{2,24}$/.test(k)) {
                const v = window[k];
                if (v && typeof v === "object") roots.push(v);
            }
        }
        function walk(node, depth) {
            if (
                visited > VISIT_CAP ||
                depth > 10 ||
                !node ||
                typeof node !== "object" ||
                seen.has(node)
            )
                return;
            visited++;
            seen.add(node);
            if (Array.isArray(node)) {
                const urls = [];
                const uk = new Set();
                for (const n of node) {
                    const u = urlFromNode(n, depth + 1);
                    if (u) {
                        const k = dedupKey(u);
                        if (!uk.has(k)) {
                            uk.add(k);
                            urls.push(u);
                        }
                    }
                }
                if (
                    urls.length > best.n &&
                    urls.length >= 2 &&
                    urls.length <= 80
                )
                    best = { n: urls.length, urls };
            } else {
                for (const k of Object.keys(node)) {
                    try {
                        walk(node[k], depth + 1);
                    } catch (e) {
                        /* ignore */
                    }
                }
            }
        }
        roots.forEach((r) => walk(r, 0));
        return best.urls;
    }

    function collectAllUrls() {
        let urls = collectByFeature();
        let source = "DOM特征";
        if (urls.length < 2) {
            urls = collectFromState();
            source = "页面状态";
        }
        return { urls: urls.slice(0, CFG.maxImages), source };
    }

    /* ==================================================================
     * 拉取（串行调用；fetch 带 AbortController 超时，GM 兜底）
     * ================================================================== */
    function fetchBuffer(url) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), CFG.fetchTimeout);
        const viaFetch = fetch(url, {
            mode: "cors",
            credentials: "omit",
            signal: ctrl.signal,
        }).then((r) =>
            r.ok
                ? r.arrayBuffer()
                : Promise.reject(new Error("HTTP " + r.status)),
        );
        return viaFetch
            .catch(
                () =>
                    new Promise((resolve, reject) => {
                        if (typeof GM_xmlhttpRequest !== "function")
                            return reject(new Error("fetch failed & no GM"));
                        GM_xmlhttpRequest({
                            method: "GET",
                            url,
                            responseType: "arraybuffer",
                            timeout: CFG.fetchTimeout,
                            onload: (r) =>
                                r.status >= 200 && r.status < 300 && r.response
                                    ? resolve(r.response)
                                    : reject(new Error("HTTP " + r.status)),
                            onerror: () => reject(new Error("network")),
                            ontimeout: () => reject(new Error("timeout")),
                        });
                    }),
            )
            .finally(() => clearTimeout(timer));
    }

    /* ==================================================================
     * GPU 白底转透明引擎（WebGL2 片元着色器，含边缘去白污染）
     * ================================================================== */
    let glCanvas = null,
        gl = null,
        prog = null,
        uni = {},
        glTex = null,
        glReady = false;

    function initGL() {
        try {
            glCanvas = document.createElement("canvas");
            gl = glCanvas.getContext("webgl2", {
                premultipliedAlpha: false,
                preserveDrawingBuffer: true,
                antialias: false,
                powerPreference: "high-performance",
            });
            if (!gl) return false;

            const vs = `#version 300 es
        in vec2 aPos; out vec2 vUV;
        // 纹理不使用 UNPACK_FLIP_Y（Chrome 对 ImageBitmap 上传时该标志不可靠），
        // 改为在 UV 上翻转 Y：gl y=+1(画布顶) → v=0(数据首行=原图顶)
        void main(){ vUV = vec2(aPos.x*0.5+0.5, 0.5 - aPos.y*0.5); gl_Position = vec4(aPos,0.0,1.0); }`;
            const fs = `#version 300 es
        precision highp float;
        in vec2 vUV; out vec4 outColor;
        uniform sampler2D uTex;
        uniform vec3 uParams;   // x=threshold y=softness z=maxSpread (已归一化到 0~1)
        void main(){
          vec4 c = texture(uTex, vUV);
          float mx = max(max(c.r,c.g),c.b);
          float mn = min(min(c.r,c.g),c.b);
          float a = 1.0;
          if (mx - mn <= uParams.z) {
            if (mn >= uParams.x) a = 0.0;
            else if (uParams.y > 0.0 && mn > uParams.x - uParams.y)
              a = clamp((uParams.x - mn) / uParams.y, 0.0, 1.0);
          }
          a = min(a, c.a);
          // 边缘去白污染：假设半透明边缘混入的是白色，反解真实颜色
          vec3 rgb = c.rgb;
          if (a > 0.0 && a < 1.0) rgb = clamp((c.rgb - (1.0 - a)) / max(a, 1e-3), 0.0, 1.0);
          outColor = vec4(rgb, a);
        }`;

            const compile = (type, src) => {
                const s = gl.createShader(type);
                gl.shaderSource(s, src);
                gl.compileShader(s);
                if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
                    throw new Error(gl.getShaderInfoLog(s));
                return s;
            };
            prog = gl.createProgram();
            gl.attachShader(prog, compile(gl.VERTEX_SHADER, vs));
            gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fs));
            gl.linkProgram(prog);
            if (!gl.getProgramParameter(prog, gl.LINK_STATUS))
                throw new Error(gl.getProgramInfoLog(prog));
            gl.useProgram(prog);

            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(
                gl.ARRAY_BUFFER,
                new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
                gl.STATIC_DRAW,
            );
            const aPos = gl.getAttribLocation(prog, "aPos");
            gl.enableVertexAttribArray(aPos);
            gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

            uni.tex = gl.getUniformLocation(prog, "uTex");
            uni.params = gl.getUniformLocation(prog, "uParams");
            gl.uniform1i(uni.tex, 0);

            // 复用同一张纹理，避免每张图 create/delete
            glTex = gl.createTexture();
            glReady = true;
            return true;
        } catch (e) {
            console.warn("[WS3] WebGL2 不可用，回退 CPU:", e);
            glReady = false;
            return false;
        }
    }

    // GPU 路径：输入 ImageBitmap，输出已去白底的独立 canvas
    function glToAlpha(bitmap, w, h, cfg) {
        glCanvas.width = w;
        glCanvas.height = h;
        gl.viewport(0, 0, w, h);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, glTex);
        gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            gl.RGBA,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            bitmap,
        );
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.uniform3f(
            uni.params,
            cfg.whiteThreshold / 255,
            cfg.softness / 255,
            cfg.maxSpread / 255,
        );
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        const out = document.createElement("canvas");
        out.width = w;
        out.height = h;
        out.getContext("2d").drawImage(glCanvas, 0, 0);
        return out;
    }

    // CPU 回退路径：分行块处理，期间让出主线程
    async function cpuToAlpha(bitmap, w, h, cfg) {
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0, w, h);
        const img = ctx.getImageData(0, 0, w, h);
        const p = img.data;
        const thr = cfg.whiteThreshold,
            soft = cfg.softness,
            spread = cfg.maxSpread;
        const thrLow = thr - soft;
        const ROWS = Math.max(8, Math.floor(300000 / w)); // 每块约 30 万像素
        for (let y0 = 0; y0 < h; y0 += ROWS) {
            const y1 = Math.min(h, y0 + ROWS);
            for (let y = y0; y < y1; y++) {
                let i = y * w * 4;
                for (let x = 0; x < w; x++, i += 4) {
                    if (p[i + 3] === 0) continue;
                    const r = p[i],
                        g = p[i + 1],
                        b = p[i + 2];
                    const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
                    const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
                    if (mx - mn > spread) continue;
                    let a = 255;
                    if (mn >= thr) a = 0;
                    else if (soft > 0 && mn > thrLow)
                        a = Math.min(
                            255,
                            Math.round(((thr - mn) * 255) / soft),
                        );
                    if (a < p[i + 3]) p[i + 3] = a;
                }
            }
            await tick();
        }
        ctx.putImageData(img, 0, 0);
        return c;
    }

    // 占比采样画布复用，避免每次 new
    let ratioCanvas = null;
    function calcWhiteRatio(bitmap, cfg) {
        const n = CFG.sampleSize;
        if (!ratioCanvas) ratioCanvas = document.createElement("canvas");
        ratioCanvas.width = ratioCanvas.height = n;
        const ctx = ratioCanvas.getContext("2d", { willReadFrequently: true });
        ctx.clearRect(0, 0, n, n);
        ctx.drawImage(bitmap, 0, 0, n, n);
        const d = ctx.getImageData(0, 0, n, n).data;
        const thr = cfg.whiteThreshold,
            soft = cfg.softness,
            spread = cfg.maxSpread;
        let white = 0,
            total = 0;
        for (let i = 0; i < d.length; i += 4) {
            if (d[i + 3] < 10) continue;
            total++;
            const mx = Math.max(d[i], d[i + 1], d[i + 2]);
            const mn = Math.min(d[i], d[i + 1], d[i + 2]);
            if (mx - mn <= spread && mn >= thr) white++;
        }
        return total ? white / total : 0;
    }

    // 网格小缩略图（96px JPEG dataURL），避免缩略格加载全尺寸原图
    function makeThumb(bitmap) {
        const tw = 96;
        const th = Math.max(1, Math.round((tw * bitmap.height) / bitmap.width));
        const c = document.createElement("canvas");
        c.width = tw;
        c.height = th;
        c.getContext("2d").drawImage(bitmap, 0, 0, tw, th);
        return c.toDataURL("image/jpeg", 0.7);
    }

    // 单图处理（带缓存）：参数签名未变直接复用；
    // 缓存失效时临时解码 blob，处理完立即释放 bitmap，内存不常驻
    async function getProcessed(item) {
        const sig = cfgSig();
        if (item.proc && item.proc.sig === sig) return item.proc.canvas;
        const bmp = item.bitmap || (await createImageBitmap(item.blob));
        const temp = !item.bitmap; // 临时解码的用完立即 close
        try {
            const scale = Math.min(
                1,
                CFG.workMaxDim / Math.max(bmp.width, bmp.height),
            );
            const w = Math.max(1, Math.round(bmp.width * scale));
            const h = Math.max(1, Math.round(bmp.height * scale));
            const canvas = glReady
                ? glToAlpha(bmp, w, h, CFG)
                : await cpuToAlpha(bmp, w, h, CFG);
            item.proc = { sig, canvas };
            // 解码时顺带刷新占比快照（阈值/柔化变更后保持一致）
            item.ratio = calcWhiteRatio(bmp, CFG);
            return canvas;
        } finally {
            if (temp) bmp.close();
        }
    }

    /* ==================================================================
     * 合成：倒序绘制（第一张图叠最上层），中心对齐；可选铺实心白底
     * ================================================================== */
    let composeTimer = null,
        refreshTimer = null;

    async function recompose() {
        if (state.composing) {
            state.pendingRecompose = true;
            return;
        } // 不丢参数，收尾后补一次
        const sel = state.items.filter(
            (i) => !i.failed && i.selected && !i.autoExcluded,
        );
        const rimg = $("#wb-ws3-result-img");
        if (!sel.length) {
            if (rimg) rimg.removeAttribute("src");
            clearResult();
            const rbox = $("#wb-ws3-result");
            if (rbox) rbox.classList.remove("show");
            setStatus("没有参与合成的图片");
            return;
        }
        state.composing = true;
        try {
            // 确保每张图按当前参数处理过（GPU 下毫秒级；缓存命中则零开销）
            for (const it of sel) await getProcessed(it);
            const W = Math.max(...sel.map((i) => i.proc.canvas.width));
            const H = Math.max(...sel.map((i) => i.proc.canvas.height));
            const out = document.createElement("canvas");
            out.width = W;
            out.height = H;
            const octx = out.getContext("2d");
            if (CFG.whiteExport) {
                // 实心白底模式：先铺白再叠加，导出/拖拽得到的 PNG 背景为白色
                octx.fillStyle = "#ffffff";
                octx.fillRect(0, 0, W, H);
            }
            // 倒序绘制：第一张图最后画 → 位于最上层，第二张次之……
            for (let i = sel.length - 1; i >= 0; i--) {
                const c = sel[i].proc.canvas;
                octx.drawImage(
                    c,
                    Math.round((W - c.width) / 2),
                    Math.round((H - c.height) / 2),
                );
                await tick();
            }
            const blob = await new Promise((res) =>
                out.toBlob(res, "image/png"),
            );
            clearResult();
            state.resultBlob = blob;
            state.resultUrl = URL.createObjectURL(blob);
            if (rimg) rimg.src = state.resultUrl;
            const rbox = $("#wb-ws3-result");
            if (rbox) rbox.classList.add("show");
            const oimg = $("#wb-ws3-overlay-img");
            if (oimg) oimg.src = state.resultUrl;
            const dl = $('button[data-act="download"]');
            if (dl) dl.disabled = false;
            // 结果区在面板顶部，合成完滚回顶部让用户直接看到
            const bd = document.querySelector("#" + PANEL_ID + " .bd");
            if (bd) bd.scrollTop = 0;
            setStatus(
                `合成完成 <em>${W}×${H}</em> · ${sel.length} 张叠加 · 点击图片看大图`,
            );
        } finally {
            state.composing = false;
            if (state.pendingRecompose) {
                state.pendingRecompose = false;
                scheduleRecompose();
            }
        }
    }

    function scheduleRecompose() {
        if (!state.resultUrl) return; // 只在已有合成结果时跟随参数实时刷新
        clearTimeout(composeTimer);
        composeTimer = setTimeout(() => recompose(), 200);
    }

    // 阈值/柔化/长边变更：串行重解码+重处理，同时刷新占比与自动排除（不覆盖手动勾选）
    let refreshing = false,
        pendingRefresh = false;
    async function refreshAll() {
        if (refreshing) {
            pendingRefresh = true;
            return;
        }
        refreshing = true;
        try {
            for (let i = 0; i < state.items.length; i++) {
                const it = state.items[i];
                if (it.failed) continue;
                setStatus(
                    `按新参数更新中 <em>${i + 1}/${state.items.length}</em>`,
                );
                await getProcessed(it);
                await tick();
            }
            applyAutoSelection();
            renderGrid();
            if (state.resultUrl) scheduleRecompose();
            setStatus("参数已更新");
        } finally {
            refreshing = false;
            if (pendingRefresh) {
                pendingRefresh = false;
                scheduleRefresh();
            }
        }
    }

    function scheduleRefresh() {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => refreshAll(), 350);
    }

    function clearResult() {
        if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
        state.resultUrl = null;
        state.resultBlob = null;
        const dl = $('button[data-act="download"]');
        if (dl) dl.disabled = true;
    }

    /* ==================================================================
     * 采集流程（串行逐张）
     * ================================================================== */
    async function doCollect() {
        if (state.collecting) return;
        state.collecting = true;
        const btn = $('button[data-act="collect"]');
        if (btn) btn.disabled = true;

        state.items = [];
        clearResult();
        const rbox = $("#wb-ws3-result");
        if (rbox) rbox.classList.remove("show");

        try {
            if (!glReady && !initGL())
                setStatus("WebGL 不可用，使用 CPU 模式（较慢）");
            const { urls, source } = collectAllUrls();
            if (!urls.length) {
                setStatus("未找到轮播图片");
                toast("未检测到图文轮播，请确认弹窗已打开且图片已加载", 3500);
                return;
            }
            let ok = 0;
            for (let i = 0; i < urls.length; i++) {
                setStatus(
                    `采集中 <em>${i + 1}/${urls.length}</em> · 已成功 ${ok} 张`,
                );
                try {
                    const buf = await fetchBuffer(urls[i]);
                    const blob = new Blob([buf]);
                    const bitmap = await createImageBitmap(blob);
                    // 过滤小图（头像/图标混入的保险）
                    if (Math.min(bitmap.width, bitmap.height) < 200) {
                        bitmap.close();
                        continue;
                    }
                    const item = {
                        url: urls[i],
                        blob,
                        thumbUrl: makeThumb(bitmap),
                        ratio: calcWhiteRatio(bitmap, CFG),
                        selected: true,
                        autoExcluded: false,
                        userOverride: false,
                        proc: null,
                        failed: false,
                    };
                    // 首次处理直接用已解码的 bitmap，之后不再保留全尺寸位图
                    {
                        const scale = Math.min(
                            1,
                            CFG.workMaxDim /
                                Math.max(bitmap.width, bitmap.height),
                        );
                        const w = Math.max(1, Math.round(bitmap.width * scale));
                        const h = Math.max(
                            1,
                            Math.round(bitmap.height * scale),
                        );
                        item.proc = {
                            sig: cfgSig(),
                            canvas: glReady
                                ? glToAlpha(bitmap, w, h, CFG)
                                : await cpuToAlpha(bitmap, w, h, CFG),
                        };
                    }
                    bitmap.close();
                    state.items.push(item);
                    ok++;
                } catch (e) {
                    state.items.push({
                        url: urls[i],
                        failed: true,
                        selected: false,
                        autoExcluded: true,
                        ratio: 0,
                        proc: null,
                        userOverride: false,
                    });
                }
                await tick();
            }
            applyAutoSelection();
            renderGrid(); // 采集结束统一渲染一次，避免采集过程中反复重建网格
            toast(
                `采集完成：${ok}/${urls.length} 张（来源：${source}）· 点击「合成显示」生成`,
                3200,
            );
        } finally {
            state.collecting = false;
            if (btn) btn.disabled = false;
        }
    }

    // 自动排除：只按白底占比更新 autoExcluded；手动勾选过的项不覆盖 selected
    function applyAutoSelection() {
        state.items.forEach((it) => {
            if (it.failed) return;
            it.autoExcluded = it.ratio * 100 < CFG.minWhiteRatio;
            if (!it.userOverride) it.selected = !it.autoExcluded;
        });
    }

    /* ==================================================================
     * 面板 UI
     * ================================================================== */
    const CSS = `
    #${PANEL_ID}{position:fixed;right:18px;bottom:18px;width:372px;max-height:82vh;z-index:2147483646;
      background:rgba(20,20,24,.97);color:#e9e9ee;border:1px solid rgba(255,255,255,.14);border-radius:14px;
      box-shadow:0 16px 48px rgba(0,0,0,.55);font:13px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;
      display:flex;flex-direction:column;overflow:hidden}
    #${PANEL_ID} *{box-sizing:border-box}
    #${PANEL_ID} .hd{display:flex;align-items:center;gap:8px;padding:12px 14px;
      border-bottom:1px solid rgba(255,255,255,.1);cursor:move;user-select:none}
    #${PANEL_ID} .hd b{font-size:14px;font-weight:600;flex:1}
    #${PANEL_ID} .hd .dot{width:8px;height:8px;border-radius:50%;background:#ff4d6a}
    #${PANEL_ID} .hd button{background:transparent;border:0;color:#bbb;cursor:pointer;font-size:16px;padding:0 4px}
    #${PANEL_ID} .bd{padding:12px 14px;overflow:auto}
    #${PANEL_ID} .row{display:flex;align-items:center;gap:8px;margin:8px 0}
    #${PANEL_ID} .row label{flex:0 0 92px;color:#a9a9b6;font-size:12px}
    #${PANEL_ID} input[type=range]{flex:1;accent-color:#ff4d6a}
    #${PANEL_ID} .val{flex:0 0 44px;text-align:right;font-variant-numeric:tabular-nums;color:#fff}
    #${PANEL_ID} .stat{font-size:12px;color:#a9a9b6;margin:6px 0 10px}
    #${PANEL_ID} .stat em{color:#ff7a90;font-style:normal;font-weight:600}
    #${PANEL_ID} .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:7px;margin-bottom:10px}
    #${PANEL_ID} .cell{position:relative;border:2px solid transparent;border-radius:8px;overflow:hidden;
      background:#2a2a31;aspect-ratio:3/4;cursor:pointer}
    #${PANEL_ID} .cell img{width:100%;height:100%;object-fit:cover;display:block;pointer-events:none}
    #${PANEL_ID} .cell.on{border-color:#ff4d6a}
    #${PANEL_ID} .cell.off{opacity:.32}
    #${PANEL_ID} .cell.err{opacity:.5;filter:grayscale(1)}
    #${PANEL_ID} .cell .idx{position:absolute;left:3px;top:3px;background:rgba(0,0,0,.7);color:#fff;border-radius:4px;padding:0 4px;font-size:10px}
    #${PANEL_ID} .cell .pct{position:absolute;right:3px;bottom:3px;background:rgba(0,0,0,.72);color:#9ee6a8;border-radius:4px;padding:0 4px;font-size:10px}
    #${PANEL_ID} .cell .pct.low{color:#ffb36b}
    #${PANEL_ID} .btns{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0;align-items:center}
    #${PANEL_ID} .chk{display:flex;align-items:center;gap:4px;color:#a9a9b6;font-size:12px;cursor:pointer;margin-left:2px}
    #${PANEL_ID} .chk input{accent-color:#ff4d6a;cursor:pointer}
    #${PANEL_ID} button.act{background:#33333c;color:#eee;border:1px solid rgba(255,255,255,.12);
      border-radius:7px;padding:6px 10px;cursor:pointer;font-size:12px}
    #${PANEL_ID} button.act:hover{background:#41414d}
    #${PANEL_ID} button.primary{background:#ff4d6a;border-color:#ff4d6a;color:#fff;font-weight:600}
    #${PANEL_ID} button.primary:hover{background:#f33757}
    #${PANEL_ID} button:disabled{opacity:.45;cursor:not-allowed}
    #${PANEL_ID} .result{margin-top:2px;margin-bottom:10px;border:1px solid rgba(255,255,255,.1);
      border-radius:8px;padding:8px;display:none}
    #${PANEL_ID} .result.show{display:block}
    #${PANEL_ID} .result img{max-width:100%;max-height:280px;display:block;margin:0 auto;cursor:grab;border-radius:6px;
      background:linear-gradient(45deg,#3a3a42 25%,transparent 25%,transparent 75%,#3a3a42 75%),
      linear-gradient(45deg,#3a3a42 25%,transparent 25%,transparent 75%,#3a3a42 75%);
      background-size:16px 16px;background-position:0 0,8px 8px}
    #${PANEL_ID} .hint{text-align:center;color:#8f8f9c;font-size:11px;margin-top:6px}
    #${PANEL_ID}.collapsed .bd{display:none}
    #wb-ws3-launch{position:fixed;right:18px;bottom:18px;z-index:2147483645;
      background:rgba(24,24,28,.92);color:#ff7a90;border:1px solid rgba(255,122,144,.45);
      border-radius:20px;padding:8px 14px;font:12px/1 system-ui,sans-serif;font-weight:600;
      cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.4);user-select:none}
    #wb-ws3-launch:hover{background:rgba(255,77,106,.18)}
    #wb-ws3-overlay{position:fixed;inset:0;z-index:2147483647;display:none;
      align-items:center;justify-content:center;background:rgba(0,0,0,.78)}
    #wb-ws3-overlay.show{display:flex}
    #wb-ws3-overlay img{max-width:88vw;max-height:88vh;cursor:grab;border-radius:6px;
      background:linear-gradient(45deg,#3a3a42 25%,transparent 25%,transparent 75%,#3a3a42 75%),
      linear-gradient(45deg,#3a3a42 25%,transparent 25%,transparent 75%,#3a3a42 75%);
      background-size:16px 16px;background-position:0 0,8px 8px;
      box-shadow:0 12px 48px rgba(0,0,0,.6)}
    #wb-ws3-overlay .tip{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);
      color:#ccc;font:12px/1.5 system-ui,sans-serif;background:rgba(24,24,28,.85);
      padding:6px 14px;border-radius:8px;pointer-events:none}
  `;

    function renderGrid() {
        const grid = $("#wb-ws3-grid");
        if (!grid) return;
        if (grid.childElementCount !== state.items.length) {
            grid.innerHTML = "";
            state.items.forEach((it, i) => {
                const cell = document.createElement("div");
                cell.className = "cell";
                cell.dataset.index = i;
                cell.innerHTML = it.failed
                    ? `<span class="idx">${i + 1}</span><span class="pct low">失败</span>`
                    : `<img src="${it.thumbUrl}" alt=""><span class="idx">${i + 1}</span>` +
                      `<span class="pct">${Math.round(it.ratio * 100)}%</span>`;
                cell.title = it.failed
                    ? "加载失败"
                    : `第 ${i + 1} 张 · 白底占比 ${Math.round(it.ratio * 100)}%`;
                grid.appendChild(cell);
            });
        }
        state.items.forEach((it, i) => {
            const cell = grid.children[i];
            if (!cell) return;
            cell.classList.toggle("err", !!it.failed);
            cell.classList.toggle(
                "on",
                !it.failed && it.selected && !it.autoExcluded,
            );
            cell.classList.toggle(
                "off",
                !it.failed && (!it.selected || it.autoExcluded),
            );
            const pct = cell.querySelector(".pct");
            if (pct && !it.failed) {
                pct.textContent = Math.round(it.ratio * 100) + "%";
                pct.classList.toggle("low", it.autoExcluded);
            }
        });
        const sel = state.items.filter(
            (i) => !i.failed && i.selected && !i.autoExcluded,
        ).length;
        const ex = state.items.filter(
            (i) => !i.failed && i.autoExcluded,
        ).length;
        const base =
            `共采集 <em>${state.items.filter((i) => !i.failed).length}</em> 张 · 参与 <em>${sel}</em> 张` +
            (ex
                ? ` · 自动排除 <em>${ex}</em> 张（白底不足 ${CFG.minWhiteRatio}%）`
                : "");
        if (!state.collecting) setStatus(base);
    }

    function buildPanel() {
        if ($("#" + PANEL_ID)) return;
        // 启动按钮阶段可能已注入过样式，这里按 id 去重
        if (!document.getElementById("wb-ws3-style")) {
            const style = document.createElement("style");
            style.id = "wb-ws3-style";
            style.textContent = CSS;
            document.head.appendChild(style);
        }

        const panel = document.createElement("div");
        panel.id = PANEL_ID;
        panel.innerHTML = `
      <div class="hd">
        <span class="dot"></span>
        <b>白底立绘合成器 · GPU</b>
        <button data-act="collapse" title="折叠">${state.collapsed ? "▢" : "—"}</button>
        <button data-act="close" title="关闭">×</button>
      </div>
      <div class="bd">
        <div class="result" id="wb-ws3-result">
          <img id="wb-ws3-result-img" draggable="true" alt="合成结果" title="点击查看大图，按住可拖到桌面">
          <div class="hint">按住合成图拖到桌面即可保存 · 点击图片查看大图 · 懒加载的图片请先滑动浏览完再采集</div>
        </div>
        <div class="stat" id="wb-ws3-stat">初始化中…</div>
        <div class="btns">
          <button class="act primary" data-act="collect">采集图片</button>
          <button class="act" data-act="all">全选</button>
          <button class="act" data-act="none">全不选</button>
          <button class="act" data-act="auto">按阈值自动选</button>
          <button class="act" data-act="compose">合成显示</button>
          <button class="act" data-act="download" disabled>下载 PNG</button>
          <label class="chk" title="勾选：合成图铺实心白底；不勾选：导出透明背景 PNG">
            <input type="checkbox" id="wb-ws3-white" ${CFG.whiteExport ? "checked" : ""}> 白底合成
          </label>
        </div>
        <div class="row"><label>白底阈值</label>
          <input type="range" id="wb-ws3-th" min="210" max="255" value="${CFG.whiteThreshold}">
          <span class="val" id="wb-ws3-th-v">${CFG.whiteThreshold}</span></div>
        <div class="row"><label>边缘柔化</label>
          <input type="range" id="wb-ws3-soft" min="0" max="60" value="${CFG.softness}">
          <span class="val" id="wb-ws3-soft-v">${CFG.softness}</span></div>
        <div class="row"><label>最低白底占比</label>
          <input type="range" id="wb-ws3-ratio" min="0" max="100" value="${CFG.minWhiteRatio}">
          <span class="val" id="wb-ws3-ratio-v">${CFG.minWhiteRatio}%</span></div>
        <div class="row"><label>合成长边</label>
          <input type="range" id="wb-ws3-dim" min="800" max="2600" step="100" value="${CFG.workMaxDim}">
          <span class="val" id="wb-ws3-dim-v">${CFG.workMaxDim}</span></div>
        <div class="grid" id="wb-ws3-grid"></div>
      </div>`;
        document.body.appendChild(panel);

        // 大图悬浮层（点击面板内结果图打开，再点任意处关闭）
        const overlay = document.createElement("div");
        overlay.id = "wb-ws3-overlay";
        overlay.innerHTML = `<img id="wb-ws3-overlay-img" draggable="true" alt="合成结果"><div class="tip">按住图片拖到桌面即可保存 · 点击空白处关闭</div>`;
        document.body.appendChild(overlay);

        // 面板拖动
        const hd = $(".hd", panel);
        let dragging = false,
            sx = 0,
            sy = 0,
            ox = 0,
            oy = 0;
        hd.addEventListener("mousedown", (e) => {
            if (e.target.tagName === "BUTTON") return;
            dragging = true;
            const r = panel.getBoundingClientRect();
            sx = e.clientX;
            sy = e.clientY;
            ox = r.left;
            oy = r.top;
            panel.style.right = "auto";
            panel.style.bottom = "auto";
            panel.style.left = ox + "px";
            panel.style.top = oy + "px";
            e.preventDefault();
        });
        document.addEventListener("mousemove", (e) => {
            if (!dragging) return;
            panel.style.left = Math.max(0, ox + e.clientX - sx) + "px";
            panel.style.top = Math.max(0, oy + e.clientY - sy) + "px";
        });
        document.addEventListener("mouseup", () => {
            dragging = false;
        });

        // 滑块联动：阈值/柔化/长边 → 串行重解码刷新（占比/缓存一起更新）
        const bind = (id, key, onChange) => {
            const el = $("#" + id, panel),
                lab = $("#" + id + "-v", panel);
            el.addEventListener("input", () => {
                CFG[key] = Number(el.value);
                lab.textContent =
                    el.value + (key === "minWhiteRatio" ? "%" : "");
                onChange();
            });
        };
        bind("wb-ws3-th", "whiteThreshold", scheduleRefresh);
        bind("wb-ws3-soft", "softness", scheduleRefresh);
        bind("wb-ws3-dim", "workMaxDim", scheduleRefresh);
        // 最低占比：即时用现有占比快照重判（不覆盖手动勾选）
        bind("wb-ws3-ratio", "minWhiteRatio", () => {
            applyAutoSelection();
            renderGrid();
            scheduleRecompose();
        });

        // 白底合成开关
        $("#wb-ws3-white", panel).addEventListener("change", (e) => {
            CFG.whiteExport = e.target.checked;
            scheduleRecompose();
        });

        panel.addEventListener("click", (e) => {
            const btn = e.target.closest("button[data-act]");
            if (btn) return handleAction(btn.dataset.act);
            const cell = e.target.closest(".cell");
            if (cell) {
                const it = state.items[Number(cell.dataset.index)];
                if (it && !it.failed) {
                    it.selected = !it.selected;
                    it.userOverride = true; // 手动勾选后不再被自动排除覆盖
                    renderGrid();
                    scheduleRecompose();
                }
            }
        });

        // 结果拖拽到桌面（面板内预览图 + 大图悬浮层共用）
        const bindDrag = (el) => {
            el.addEventListener("dragstart", (e) => {
                if (!state.resultUrl) return;
                e.dataTransfer.effectAllowed = "copy";
                e.dataTransfer.setData(
                    "DownloadURL",
                    "image/png:composite.png:" + state.resultUrl,
                );
                e.dataTransfer.setData("text/uri-list", state.resultUrl);
                e.dataTransfer.setData("text/plain", state.resultUrl);
            });
        };
        bindDrag($("#wb-ws3-result-img", panel));
        bindDrag($("#wb-ws3-overlay-img"));

        // 点击面板内结果图 → 打开大图悬浮层；点悬浮层任意处关闭
        $("#wb-ws3-result-img", panel).addEventListener("click", () => {
            if (state.resultUrl) $("#wb-ws3-overlay").classList.add("show");
        });
        $("#wb-ws3-overlay").addEventListener("click", (e) => {
            e.currentTarget.classList.remove("show");
        });
    }

    function handleAction(act) {
        switch (act) {
            case "collect":
                doCollect();
                break;
            case "all":
                state.items.forEach((i) => {
                    if (!i.failed) {
                        i.selected = true;
                        i.userOverride = false;
                    }
                });
                applyAutoSelection();
                renderGrid();
                scheduleRecompose();
                break;
            case "none":
                state.items.forEach((i) => {
                    if (!i.failed) {
                        i.selected = false;
                        i.userOverride = true;
                    }
                });
                renderGrid();
                scheduleRecompose();
                break;
            case "auto":
                state.items.forEach((i) => {
                    i.userOverride = false;
                });
                applyAutoSelection();
                renderGrid();
                scheduleRecompose();
                break;
            case "compose":
                recompose();
                break;
            case "collapse": {
                state.collapsed = !state.collapsed;
                const p = $("#" + PANEL_ID);
                if (p) p.classList.toggle("collapsed", state.collapsed);
                const b = $('button[data-act="collapse"]');
                if (b) b.textContent = state.collapsed ? "▢" : "—";
                break;
            }
            case "close": {
                // 隐藏面板回到启动按钮，不销毁（已采集数据保留）
                const p = $("#" + PANEL_ID);
                if (p) p.style.display = "none";
                const o = $("#wb-ws3-overlay");
                if (o) o.classList.remove("show");
                break;
            }
            case "download": {
                if (!state.resultUrl) return;
                const a = document.createElement("a");
                a.href = state.resultUrl;
                a.download = "composite.png";
                document.body.appendChild(a);
                a.click();
                a.remove();
                break;
            }
        }
    }

    /* ==================================================================
     * 启动：只挂一个启动按钮，点击才展开面板并自动采集
     * ================================================================== */
    let panelBuilt = false;

    function buildLauncher() {
        if ($("#wb-ws3-launch")) return;
        // 样式必须在启动时就注入（含启动按钮/悬浮层样式），不能等面板构建
        if (!document.getElementById("wb-ws3-style")) {
            const style = document.createElement("style");
            style.id = "wb-ws3-style";
            style.textContent = CSS;
            document.head.appendChild(style);
        }
        const b = document.createElement("div");
        b.id = "wb-ws3-launch";
        b.textContent = "立绘合成";
        b.title = "白底立绘合成器";
        b.addEventListener("click", () => {
            if (!panelBuilt) {
                panelBuilt = true;
                buildPanel();
                setStatus(
                    (glReady ? "就绪（GPU 加速）" : "就绪（CPU 回退模式）") +
                        " · 正在采集…",
                );
            }
            const p = $("#" + PANEL_ID);
            if (p) p.style.display = "flex";
            // 展开面板时自动采集一次（正在采集中则跳过，避免重复）
            if (!state.collecting) doCollect();
        });
        document.body.appendChild(b);
    }

    function boot() {
        initGL(); // 仅准备 GPU 引擎，不显示任何界面、不发任何请求
        buildLauncher();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", boot, { once: true });
    } else {
        boot();
    }

    // 调试/自动化测试钩子（不影响正常使用）
    window.__WS3__ = {
        state,
        CFG,
        collectAllUrls,
        doCollect,
        recompose,
        applyAutoSelection,
        renderGrid,
        calcWhiteRatio,
        isGalleryImage,
        dedupKey,
        getProcessed,
        glReady: () => glReady,
    };
})();
