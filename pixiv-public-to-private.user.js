// ==UserScript==
// @name         Pixiv 公开收藏批量转私密
// @namespace    https://www.pixiv.net/
// @version      1.0.0
// @description  通过 bookmark API 分页拉取全部「公开」收藏，再逐个改为「仅自己可见」；自动跳过被屏蔽/已删除/已私密的占位作品。
// @author       -
// @match        https://www.pixiv.net/*
// @match        https://pixiv.net/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    "use strict";

    // ============================ 配置 ============================
    const CONFIG = {
        limit: 48, // 列表 API 每页数量（与抓取样本一致）
        delay: 1200, // 每处理一个作品的间隔（毫秒）
        jitter: 600, // 额外随机抖动（毫秒），降低风控概率
        pageDelay: 600, // 翻页间隔（毫秒）
        maxRetry: 2, // 单个作品失败后的重试次数
    };

    // rest=show 表示公开收藏；rest=hide 为私密收藏
    const API = {
        list: (uid, offset, limit) =>
            "https://www.pixiv.net/ajax/user/" +
            uid +
            "/illusts/bookmarks?tag=&offset=" +
            offset +
            "&limit=" +
            limit +
            "&rest=show&order=desc&mode=all&lang=zh",
        add: "https://www.pixiv.net/ajax/illusts/bookmarks/add",
    };

    // ============================ 状态 ============================
    let running = false;
    let token = "";
    let stats = { total: 0, done: 0, skipped: 0, failed: 0 };

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const $ = (id) => document.getElementById(id);

    // ============================ 数据获取辅助 ============================

    // CSRF token：优先页面全局变量，其次 __NEXT_DATA__，最后 cookie
    // （与 js_bookmark.py 中 get_csrf_token() 的路径保持一致）
    function getCsrfToken() {
        try {
            if (typeof globalInitData === "object" && globalInitData.token)
                return globalInitData.token;
        } catch (e) {
            /* ignore */
        }
        try {
            if (window.pixiv && pixiv.context && pixiv.context.token)
                return pixiv.context.token;
        } catch (e) {
            /* ignore */
        }

        try {
            const node = document.getElementById("__NEXT_DATA__");
            if (node) {
                const next = JSON.parse(
                    node.textContent || node.innerHTML || "{}",
                );
                const pp = next.props && next.props.pageProps;
                let pre = pp && pp.serverSerializedPreloadedState;
                if (typeof pre === "string") pre = JSON.parse(pre);
                if (pre && pre.api && pre.api.token) return pre.api.token;
            }
        } catch (e) {
            /* ignore */
        }

        const match = document.cookie.match(/(?:^|;\s*)CSRF_TOKEN=([^;]+)/);
        return match ? decodeURIComponent(match[1]) : "";
    }

    // 自动推断当前登录用户 ID（优先已登录用户，避免误填他人主页的 ID）
    function detectUserId() {
        try {
            if (typeof globalInitData === "object" && globalInitData.userId)
                return String(globalInitData.userId);
        } catch (e) {
            /* ignore */
        }
        try {
            if (
                window.pixiv &&
                pixiv.context &&
                pixiv.context.user &&
                pixiv.context.user.id
            ) {
                return String(pixiv.context.user.id);
            }
        } catch (e) {
            /* ignore */
        }

        try {
            const node = document.getElementById("__NEXT_DATA__");
            if (node) {
                const next = JSON.parse(
                    node.textContent || node.innerHTML || "{}",
                );
                const pp = next.props && next.props.pageProps;
                let pre = pp && pp.serverSerializedPreloadedState;
                if (typeof pre === "string") pre = JSON.parse(pre);
                const u = pre && (pre.user || (pre.self && pre.self.user));
                if (u && (u.id || u.userId)) return String(u.id || u.userId);
            }
        } catch (e) {
            /* ignore */
        }

        const m = location.pathname.match(/\/users\/(\d+)/);
        return m ? m[1] : "";
    }

    // ============================ 核心逻辑 ============================

    // 判断一个作品是否需要跳过（样本中注释为 // should skip 的那一类）
    function skipReason(work) {
        if (!work) return "数据为空";
        // 被屏蔽 / 作者删除：isMasked=true、maskReason、userId=0、isBookmarkable=false、
        // 以及 s.pximg.net 的 limit_unknown 占位缩略图，都是同一类不可用作品
        if (work.isMasked === true || work.maskReason) {
            return "被屏蔽 (" + (work.maskReason || "masked") + ")";
        }
        if (String(work.userId) === "0") return "作者已注销";
        if (work.isBookmarkable === false) return "不可收藏";
        if (
            typeof work.url === "string" &&
            /limit_unknown|no_image/i.test(work.url)
        )
            return "占位图片";
        if (work.bookmarkData && work.bookmarkData.private === true)
            return "已是私密收藏";

        const id = String(work.id || "");
        if (!/^\d+$/.test(id)) return "无效 ID";
        return "";
    }

    // 分页拉取所有公开收藏（先全部取回再处理，避免转换过程中列表长度变化导致翻页错位）
    async function fetchAllPublicBookmarks(uid) {
        const works = [];
        let offset = 0;
        let total = Infinity;

        while (offset < total) {
            const res = await fetch(API.list(uid, offset, CONFIG.limit), {
                credentials: "same-origin",
                headers: { Accept: "application/json" },
            });
            if (!res.ok)
                throw new Error(
                    "列表请求 HTTP " + res.status + " (offset=" + offset + ")",
                );

            const json = await res.json();
            if (json.error)
                throw new Error(
                    "列表 API 错误：" + (json.message || "未知错误"),
                );

            const body = json.body || {};
            const page = body.works || [];
            total = Number(body.total) || 0;

            if (!page.length) break;
            works.push.apply(works, page);
            log("已读取列表 " + works.length + " / " + total);

            offset += CONFIG.limit;
            if (offset < total) await sleep(CONFIG.pageDelay);
        }
        return works;
    }

    // 重新提交收藏并指定 restrict=1，即为「仅自己可见」。
    // 对已收藏作品调用 add 接口会更新其 restrict（Pixiv 前端切换公开/私密正是走此接口）。
    async function makePrivate(illustId) {
        const res = await fetch(API.add, {
            method: "POST",
            credentials: "same-origin",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json; charset=utf-8",
                "X-CSRF-Token": token,
            },
            body: JSON.stringify({
                illust_id: String(illustId),
                restrict: 1, // 0=公开，1=私密
                comment: "",
                tags: [],
            }),
        });

        if (res.status === 429)
            return { ok: false, msg: "HTTP 429 请求过于频繁" };
        if (!res.ok) {
            // token 过期时重新获取一次，交由外层重试
            if (res.status === 403) token = getCsrfToken();
            return { ok: false, msg: "HTTP " + res.status };
        }

        let json = null;
        try {
            json = await res.json();
        } catch (e) {
            /* ignore */
        }
        if (json && json.error)
            return { ok: false, msg: json.message || "API 返回错误" };
        return { ok: true, msg: "OK" };
    }

    async function run() {
        if (running) return;
        const uid = ($("p2p-uid").value || "").trim();
        if (!/^\d+$/.test(uid)) {
            log("请先填写有效的用户 ID", "err");
            return;
        }
        token = getCsrfToken();
        if (!token) {
            log("无法获取 CSRF token，请确认已登录 pixiv 后刷新页面", "err");
            return;
        }

        CONFIG.delay = Math.max(
            300,
            Number($("p2p-delay").value) || CONFIG.delay,
        );

        running = true;
        setRunning(true);
        stats = { total: 0, done: 0, skipped: 0, failed: 0 };
        updateProgress("拉取列表中…");

        try {
            log("开始拉取用户 " + uid + " 的公开收藏列表");
            const works = await fetchAllPublicBookmarks(uid);
            stats.total = works.length;
            log("共 " + works.length + " 个公开收藏，开始逐个转为私密");

            for (let i = 0; i < works.length; i++) {
                if (!running) {
                    log("已手动停止", "warn");
                    break;
                }

                const work = works[i];
                const id = String(work.id || "");
                const reason = skipReason(work);
                if (reason) {
                    stats.skipped++;
                    log(
                        "[" +
                            (i + 1) +
                            "/" +
                            works.length +
                            "] " +
                            id +
                            " 跳过：" +
                            reason,
                        "skip",
                    );
                    updateProgress();
                    continue;
                }

                let result = { ok: false, msg: "未执行" };
                for (let attempt = 0; attempt <= CONFIG.maxRetry; attempt++) {
                    result = await makePrivate(id);
                    if (result.ok) break;
                    if (attempt < CONFIG.maxRetry)
                        await sleep(CONFIG.delay * (attempt + 2));
                }

                if (result.ok) {
                    stats.done++;
                    log(
                        "[" +
                            (i + 1) +
                            "/" +
                            works.length +
                            "] " +
                            id +
                            " → 私密成功",
                        "ok",
                    );
                } else {
                    stats.failed++;
                    log(
                        "[" +
                            (i + 1) +
                            "/" +
                            works.length +
                            "] " +
                            id +
                            " 失败：" +
                            result.msg,
                        "err",
                    );
                }
                updateProgress();

                await sleep(CONFIG.delay + Math.random() * CONFIG.jitter);
            }

            log(
                "完成：成功 " +
                    stats.done +
                    "，跳过 " +
                    stats.skipped +
                    "，失败 " +
                    stats.failed,
                "ok",
            );
            updateProgress("已完成");
        } catch (e) {
            log("发生错误：" + (e && e.message ? e.message : e), "err");
            updateProgress("已中断");
        } finally {
            running = false;
            setRunning(false);
        }
    }

    // ============================ 界面 ============================

    function injectUI() {
        if ($("p2p-panel")) return;

        const wrap = document.createElement("div");
        wrap.id = "p2p-panel";
        wrap.innerHTML =
            "<style>" +
            "#p2p-panel{position:fixed;top:16px;right:16px;width:330px;z-index:2147483647;" +
            'font:12px/1.5 -apple-system,"Segoe UI",sans-serif;color:#eee;' +
            "background:rgba(24,26,31,.96);border:1px solid #444;border-radius:8px;" +
            "box-shadow:0 6px 24px rgba(0,0,0,.45)}" +
            "#p2p-head{padding:8px 10px;font-weight:600;cursor:default;" +
            "display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #444}" +
            "#p2p-head button{background:none;border:none;color:#eee;cursor:pointer;font-size:16px;line-height:1}" +
            "#p2p-body{padding:10px}" +
            "#p2p-panel .row{display:flex;align-items:center;gap:8px;margin-bottom:8px}" +
            "#p2p-panel label{width:62px;flex:none;color:#bbb}" +
            "#p2p-panel input{flex:1;min-width:0;background:#2c2f36;color:#eee;" +
            "border:1px solid #555;border-radius:4px;padding:4px 6px}" +
            "#p2p-panel .btns button{flex:1;background:#3a6ea5;color:#fff;border:none;" +
            "border-radius:4px;padding:6px 4px;cursor:pointer}" +
            "#p2p-panel .btns button:disabled{background:#555;color:#999;cursor:default}" +
            "#p2p-stop{background:#a53a3a !important}" +
            "#p2p-clear{background:#555 !important}" +
            "#p2p-progress{margin:6px 0 4px;color:#ccc}" +
            "#p2p-bar-wrap{height:5px;background:#333;border-radius:3px;overflow:hidden}" +
            "#p2p-bar{height:100%;width:0;background:#4caf50;transition:width .2s}" +
            "#p2p-log{margin-top:8px;height:190px;overflow:auto;background:#16181c;" +
            "border:1px solid #3a3a3a;border-radius:4px;padding:6px;" +
            "font:11px/1.55 Consolas,monospace;word-break:break-all}" +
            "#p2p-log .ok{color:#7fd17f}#p2p-log .err{color:#ff7b7b}" +
            "#p2p-log .skip{color:#9aa0aa}#p2p-log .warn{color:#ffc66d}" +
            "#p2p-tip{color:#888;font-size:10px;margin-top:6px}" +
            "</style>" +
            '<div id="p2p-head"><span>Pixiv 公开收藏 → 私密</span><button id="p2p-toggle" title="折叠">−</button></div>' +
            '<div id="p2p-body">' +
            '<div class="row"><label>用户 ID</label><input id="p2p-uid" type="text" inputmode="numeric" placeholder="自动检测"></div>' +
            '<div class="row"><label>间隔(ms)</label><input id="p2p-delay" type="number" min="300" step="100" value="1200"></div>' +
            '<div class="row btns"><button id="p2p-start">开始</button><button id="p2p-stop" disabled>停止</button><button id="p2p-clear">清空日志</button></div>' +
            '<div id="p2p-progress">状态：待机</div>' +
            '<div id="p2p-bar-wrap"><div id="p2p-bar"></div></div>' +
            '<div id="p2p-log"></div>' +
            '<div id="p2p-tip">跳过：被屏蔽 / 已删除 / 不可收藏 / 已私密。转换会清空该收藏的标签与评论。</div>' +
            "</div>";
        document.body.appendChild(wrap);

        $("p2p-uid").value = detectUserId();
        $("p2p-start").addEventListener("click", run);
        $("p2p-stop").addEventListener("click", function () {
            running = false;
        });
        $("p2p-clear").addEventListener("click", function () {
            $("p2p-log").innerHTML = "";
        });
        $("p2p-toggle").addEventListener("click", function () {
            const body = $("p2p-body");
            const hidden = body.style.display === "none";
            body.style.display = hidden ? "" : "none";
            this.textContent = hidden ? "−" : "+";
        });
    }

    function log(msg, type) {
        const box = $("p2p-log");
        if (!box) return;
        const line = document.createElement("div");
        if (type) line.className = type;
        const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
        line.textContent = "[" + time + "] " + msg;
        box.appendChild(line);
        while (box.childElementCount > 400) box.removeChild(box.firstChild);
        box.scrollTop = box.scrollHeight;
    }

    function updateProgress(text) {
        if (!$("p2p-progress")) return;
        const s = stats;
        $("p2p-progress").textContent =
            (text ? text + " | " : "状态：") +
            "成功 " +
            s.done +
            " / 跳过 " +
            s.skipped +
            " / 失败 " +
            s.failed +
            " / 共 " +
            s.total;
        const processed = s.done + s.skipped + s.failed;
        const pct = s.total ? Math.round((processed / s.total) * 100) : 0;
        $("p2p-bar").style.width = pct + "%";
    }

    function setRunning(on) {
        if (!$("p2p-start")) return;
        $("p2p-start").disabled = on;
        $("p2p-stop").disabled = !on;
        $("p2p-uid").disabled = on;
    }

    if (document.body) {
        injectUI();
    } else {
        document.addEventListener("DOMContentLoaded", injectUI);
    }
})();
