// ==UserScript==
// @name         Bilibili 收藏夹 AI Agent 分析助手
// @namespace    https://github.com/local/bilibili-fav-agent
// @version      0.2.0
// @description  读取 B 站收藏夹视频标题、简介与评论区（含楼中楼），接入 OpenAI 格式 Agent 实现按需分批抓评（命中即停）、自定义结构化输出、逐视频分析与 Markdown 表格 / JSON 导出
// @author       Antigravity
// @downloadURL  https://raw.githubusercontent.com/ushi-w-chan/bilibili-fav-agent/main/bilibili-fav-agent.user.js
// @updateURL    https://raw.githubusercontent.com/ushi-w-chan/bilibili-fav-agent/main/bilibili-fav-agent.user.js
// @match        *://space.bilibili.com/*/favlist*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @connect      api.bilibili.com
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // =========================================================================
    // 1. Constants & Default Config
    // =========================================================================
    const STORAGE_KEYS = {
        CONFIG: 'bfa_config_v1',
        CACHE: 'bfa_results_cache_v1',
    };

    const FIELD_TYPE_LABELS = {
        string: '文本 (string)',
        string_array: '列表 (string[])',
        number: '数字 (number)',
        boolean: '布尔 (boolean)',
    };

    const SCHEMA_PRESETS = {
        general: {
            label: '通用内容与评论提炼',
            fields: [
                { key: 'summary', label: '核心摘要', type: 'string', description: '一句话概括视频核心主题与内容', required: true },
                { key: 'highlights', label: '评论区干货', type: 'string_array', description: '评论区最有价值的补充信息、干货或共识要点', required: true },
                { key: 'controversies', label: '争议/避坑', type: 'string_array', description: '评论区指出的错误、争议或避坑提醒（无则空数组）', required: false },
                { key: 'score', label: '推荐指数', type: 'number', description: '综合视频与评论反馈给出 1-5 的推荐评分', required: false },
            ],
        },
        resource: {
            label: '资源 / 链接 / 课代表提取',
            fields: [
                { key: 'summary', label: '课代表总结', type: 'string', description: '提炼视频或评论区课代表的核心总结', required: true },
                { key: 'resources', label: '资源/工具线索', type: 'string_array', description: '提取到的工具名、书单、片名、链接或资源关键词', required: true },
                { key: 'steps', label: '关键步骤', type: 'string_array', description: '教程步骤或实操要点（无则空数组）', required: false },
                { key: 'pitfalls', label: '避坑提醒', type: 'string_array', description: '评论区提到的注意事项或失效提醒（无则空数组）', required: false },
            ],
        },
        media: {
            label: '影视 / 番剧 / 书单 / 游戏盘点',
            fields: [
                { key: 'work_names', label: '提及作品', type: 'string_array', description: '视频或评论区提到的具体片名、番名、书名或游戏名', required: true },
                { key: 'category', label: '分类/题材', type: 'string', description: '作品所属类型或题材', required: true },
                { key: 'verdict', label: '口碑评价', type: 'string', description: '评论区对作品的整体评价与看点', required: true },
                { key: 'worth_watching', label: '值得一看', type: 'boolean', description: '综合评论区反馈判断是否值得观看或体验', required: false },
            ],
        },
        custom: {
            label: '自定义字段',
            fields: [],
        },
    };

    const PROMPT_PRESETS = {
        general: {
            label: '通用内容与评论提炼',
            prompt: '请结合视频标题、简介和评论区内容，总结该视频的核心主题、评论区最有价值的补充信息/共识/争议点，并给出简短标签。只要评论区已经提供了足够代表性的核心观点或干货，即可判定信息充足并停止继续抓取评论。',
        },
        resource: {
            label: '评论区找资源 / 链接 / 课代表',
            prompt: '请从标题、简介和评论区中提取“课代表总结”、教程步骤、推荐工具/书单/片名/资源线索或避坑提醒。一旦在评论区找到了明确的课代表总结或核心资源信息，就判定信息充足并立即停止抓取更多评论。',
        },
        media: {
            label: '影视 / 番剧 / 书单 / 游戏盘点',
            prompt: '请从标题、简介和评论区中识别视频讨论的具体作品名称、题材分类与观众真实口碑评价。一旦评论区已确认作品名和主要口碑评价，即可判定信息充足并停止抓取。',
        },
        custom: {
            label: '自定义分析目标',
            prompt: '',
        },
    };

    function cloneFields(fields) {
        return (fields || []).map((f) => ({
            key: String(f.key || '').trim(),
            label: String(f.label || '').trim(),
            type: FIELD_TYPE_LABELS[f.type] ? f.type : 'string',
            description: String(f.description || '').trim(),
            required: Boolean(f.required),
        }));
    }

    const DEFAULT_CONFIG = {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini',
        temperature: 0.3,
        maxVideos: 20,
        maxCommentPages: 3,
        commentMode: 3, // 3: 按热度, 2: 按时间
        fetchFullSubReplies: false, // 默认仅用主评论自带的楼中楼预览（0额外请求）
        fetchFullDesc: false, // 默认使用收藏夹列表自带的 intro；开启后会调 view 接口补全完整简介
        requestDelayMs: 1200,
        skipCached: true,
        presetKey: 'general',
        userPrompt: PROMPT_PRESETS.general.prompt,
        structuredOutputEnabled: true,
        schemaPresetKey: 'general',
        outputFields: cloneFields(SCHEMA_PRESETS.general.fields),
        responseFormatMode: 'auto', // 'auto' | 'json_schema' | 'json_object' | 'none'
        summaryPrompt: '请基于以下收藏夹中各个视频的分析结果，生成一份结构清晰的 Markdown 全局汇总报告：包括整体主题分布、高价值精选推荐、共性干货/结论汇总。',
    };

    // WBI 签名重排表（B 站官方算法）
    const MIXIN_KEY_ENC_TAB = [
        46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
        33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
        61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
        36, 20, 34, 44, 52,
    ];

    // =========================================================================
    // 2. Runtime State
    // =========================================================================
    const state = {
        config: loadConfig(),
        cache: loadCache(), // { [mediaId]: { [bvid]: AnalysisRecord } }
        folders: [],
        selectedMediaId: '',
        wbiCache: { mixinKey: '', fetchedAt: 0 },
        llmFormatSupport: {}, // { [baseUrl|model]: 'json_schema' | 'json_object' | 'none' }
        run: {
            running: false,
            paused: false,
            aborted: false,
            currentVideoIndex: 0,
            totalVideos: 0,
            statusText: '就绪',
            logs: [],
        },
        globalSummary: '',
        activeTab: 'run',
        drawerOpen: false,
    };

    // =========================================================================
    // 3. Storage & Pure Utilities
    // =========================================================================
    function loadConfig() {
        try {
            const raw = GM_getValue(STORAGE_KEYS.CONFIG, '');
            if (!raw) return { ...DEFAULT_CONFIG, outputFields: cloneFields(DEFAULT_CONFIG.outputFields) };
            const parsed = JSON.parse(raw);
            return {
                ...DEFAULT_CONFIG,
                ...parsed,
                outputFields: Array.isArray(parsed.outputFields)
                    ? cloneFields(parsed.outputFields)
                    : cloneFields(DEFAULT_CONFIG.outputFields),
            };
        } catch {
            return { ...DEFAULT_CONFIG, outputFields: cloneFields(DEFAULT_CONFIG.outputFields) };
        }
    }

    function saveConfig() {
        GM_setValue(STORAGE_KEYS.CONFIG, JSON.stringify(state.config));
    }

    function loadCache() {
        try {
            const raw = GM_getValue(STORAGE_KEYS.CACHE, '');
            return raw ? JSON.parse(raw) : {};
        } catch {
            return {};
        }
    }

    function saveCache() {
        GM_setValue(STORAGE_KEYS.CACHE, JSON.stringify(state.cache));
    }

    function getFolderCache(mediaId) {
        if (!mediaId) return {};
        if (!state.cache[mediaId]) state.cache[mediaId] = {};
        return state.cache[mediaId];
    }

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async function jitterSleep(baseMs) {
        const jitter = Math.floor(Math.random() * Math.max(250, baseMs * 0.4));
        await sleep(baseMs + jitter);
    }

    async function waitIfPausedOrAborted() {
        while (state.run.paused && !state.run.aborted) {
            await sleep(250);
        }
        if (state.run.aborted) {
            throw new Error('USER_ABORTED');
        }
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function addLog(message, level = 'info') {
        const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        state.run.logs.unshift({ time, message, level });
        if (state.run.logs.length > 120) state.run.logs.length = 120;
        console.log(`[BFA ${time}] ${message}`);
        renderLogs();
    }

    // Pure-JS MD5 for WBI signing (RFC 1321)
    function md5(input) {
        function rotateLeft(lValue, iShiftBits) {
            return (lValue << iShiftBits) | (lValue >>> (32 - iShiftBits));
        }
        function addUnsigned(lX, lY) {
            const lX4 = lX & 0x40000000;
            const lY4 = lY & 0x40000000;
            const lX8 = lX & 0x80000000;
            const lY8 = lY & 0x80000000;
            const lResult = (lX & 0x3fffffff) + (lY & 0x3fffffff);
            if (lX4 & lY4) return lResult ^ 0x80000000 ^ lX8 ^ lY8;
            if (lX4 | lY4) {
                if (lResult & 0x40000000) return lResult ^ 0xc0000000 ^ lX8 ^ lY8;
                return lResult ^ 0x40000000 ^ lX8 ^ lY8;
            }
            return lResult ^ lX8 ^ lY8;
        }
        const F = (x, y, z) => (x & y) | (~x & z);
        const G = (x, y, z) => (x & z) | (y & ~z);
        const H = (x, y, z) => x ^ y ^ z;
        const I = (x, y, z) => y ^ (x | ~z);
        const FF = (a, b, c, d, x, s, ac) => addUnsigned(rotateLeft(addUnsigned(a, addUnsigned(addUnsigned(F(b, c, d), x), ac)), s), b);
        const GG = (a, b, c, d, x, s, ac) => addUnsigned(rotateLeft(addUnsigned(a, addUnsigned(addUnsigned(G(b, c, d), x), ac)), s), b);
        const HH = (a, b, c, d, x, s, ac) => addUnsigned(rotateLeft(addUnsigned(a, addUnsigned(addUnsigned(H(b, c, d), x), ac)), s), b);
        const II = (a, b, c, d, x, s, ac) => addUnsigned(rotateLeft(addUnsigned(a, addUnsigned(addUnsigned(I(b, c, d), x), ac)), s), b);

        function utf8Encode(str) {
            return unescape(encodeURIComponent(str));
        }

        function convertToWordArray(str) {
            const len = str.length;
            const numWordsTemp1 = len + 8;
            const numWordsTemp2 = (numWordsTemp1 - (numWordsTemp1 % 64)) / 64;
            const numWords = (numWordsTemp2 + 1) * 16;
            const wordArray = new Array(numWords - 1).fill(0);
            let bytePos = 0;
            let byteCount = 0;
            while (byteCount < len) {
                const wordCount = (byteCount - (byteCount % 4)) / 4;
                bytePos = (byteCount % 4) * 8;
                wordArray[wordCount] = wordArray[wordCount] | (str.charCodeAt(byteCount) << bytePos);
                byteCount++;
            }
            const wordCount = (byteCount - (byteCount % 4)) / 4;
            bytePos = (byteCount % 4) * 8;
            wordArray[wordCount] = wordArray[wordCount] | (0x80 << bytePos);
            wordArray[numWords - 2] = len << 3;
            wordArray[numWords - 1] = len >>> 29;
            return wordArray;
        }

        function wordToHex(lValue) {
            let str = '';
            for (let lCount = 0; lCount <= 3; lCount++) {
                const lByte = (lValue >>> (lCount * 8)) & 255;
                str += ('0' + lByte.toString(16)).slice(-2);
            }
            return str;
        }

        const x = convertToWordArray(utf8Encode(input));
        let a = 0x67452301;
        let b = 0xefcdab89;
        let c = 0x98badcfe;
        let d = 0x10325476;

        for (let k = 0; k < x.length; k += 16) {
            const AA = a, BB = b, CC = c, DD = d;
            a = FF(a, b, c, d, x[k + 0], 7, 0xd76aa478);
            d = FF(d, a, b, c, x[k + 1], 12, 0xe8c7b756);
            c = FF(c, d, a, b, x[k + 2], 17, 0x242070db);
            b = FF(b, c, d, a, x[k + 3], 22, 0xc1bdceee);
            a = FF(a, b, c, d, x[k + 4], 7, 0xf57c0faf);
            d = FF(d, a, b, c, x[k + 5], 12, 0x4787c62a);
            c = FF(c, d, a, b, x[k + 6], 17, 0xa8304613);
            b = FF(b, c, d, a, x[k + 7], 22, 0xfd469501);
            a = FF(a, b, c, d, x[k + 8], 7, 0x698098d8);
            d = FF(d, a, b, c, x[k + 9], 12, 0x8b44f7af);
            c = FF(c, d, a, b, x[k + 10], 17, 0xffff5bb1);
            b = FF(b, c, d, a, x[k + 11], 22, 0x895cd7be);
            a = FF(a, b, c, d, x[k + 12], 7, 0x6b901122);
            d = FF(d, a, b, c, x[k + 13], 12, 0xfd987193);
            c = FF(c, d, a, b, x[k + 14], 17, 0xa679438e);
            b = FF(b, c, d, a, x[k + 15], 22, 0x49b40821);

            a = GG(a, b, c, d, x[k + 1], 5, 0xf61e2562);
            d = GG(d, a, b, c, x[k + 6], 9, 0xc040b340);
            c = GG(c, d, a, b, x[k + 11], 14, 0x265e5a51);
            b = GG(b, c, d, a, x[k + 0], 20, 0xe9b6c7aa);
            a = GG(a, b, c, d, x[k + 5], 5, 0xd62f105d);
            d = GG(d, a, b, c, x[k + 10], 9, 0x02441453);
            c = GG(c, d, a, b, x[k + 15], 14, 0xd8a1e681);
            b = GG(b, c, d, a, x[k + 4], 20, 0xe7d3fbc8);
            a = GG(a, b, c, d, x[k + 9], 5, 0x21e1cde6);
            d = GG(d, a, b, c, x[k + 14], 9, 0xc33707d6);
            c = GG(c, d, a, b, x[k + 3], 14, 0xf4d50d87);
            b = GG(b, c, d, a, x[k + 8], 20, 0x455a14ed);
            a = GG(a, b, c, d, x[k + 13], 5, 0xa9e3e905);
            d = GG(d, a, b, c, x[k + 2], 9, 0xfcefa3f8);
            c = GG(c, d, a, b, x[k + 7], 14, 0x676f02d9);
            b = GG(b, c, d, a, x[k + 12], 20, 0x8d2a4c8a);

            a = HH(a, b, c, d, x[k + 5], 4, 0xfffa3942);
            d = HH(d, a, b, c, x[k + 8], 11, 0x8771f681);
            c = HH(c, d, a, b, x[k + 11], 16, 0x6d9d6122);
            b = HH(b, c, d, a, x[k + 14], 23, 0xfde5380c);
            a = HH(a, b, c, d, x[k + 1], 4, 0xa4beea44);
            d = HH(d, a, b, c, x[k + 4], 11, 0x4bdecfa9);
            c = HH(c, d, a, b, x[k + 7], 16, 0xf6bb4b60);
            b = HH(b, c, d, a, x[k + 10], 23, 0xbebfbc70);
            a = HH(a, b, c, d, x[k + 13], 4, 0x289b7ec6);
            d = HH(d, a, b, c, x[k + 0], 11, 0xeaa127fa);
            c = HH(c, d, a, b, x[k + 3], 16, 0xd4ef3085);
            b = HH(b, c, d, a, x[k + 6], 23, 0x04881d05);
            a = HH(a, b, c, d, x[k + 9], 4, 0xd9d4d039);
            d = HH(d, a, b, c, x[k + 12], 11, 0xe6db99e5);
            c = HH(c, d, a, b, x[k + 15], 16, 0x1fa27cf8);
            b = HH(b, c, d, a, x[k + 2], 23, 0xc4ac5665);

            a = II(a, b, c, d, x[k + 0], 6, 0xf4292244);
            d = II(d, a, b, c, x[k + 7], 10, 0x432aff97);
            c = II(c, d, a, b, x[k + 14], 15, 0xab9423a7);
            b = II(b, c, d, a, x[k + 5], 21, 0xfc93a039);
            a = II(a, b, c, d, x[k + 12], 6, 0x655b59c3);
            d = II(d, a, b, c, x[k + 3], 10, 0x8f0ccc92);
            c = II(c, d, a, b, x[k + 10], 15, 0xffeff47d);
            b = II(b, c, d, a, x[k + 1], 21, 0x85845dd1);
            a = II(a, b, c, d, x[k + 8], 6, 0x6fa87e4f);
            d = II(d, a, b, c, x[k + 15], 10, 0xfe2ce6e0);
            c = II(c, d, a, b, x[k + 6], 15, 0xa3014314);
            b = II(b, c, d, a, x[k + 13], 21, 0x4e0811a1);
            a = II(a, b, c, d, x[k + 4], 6, 0xf7537e82);
            d = II(d, a, b, c, x[k + 11], 10, 0xbd3af235);
            c = II(c, d, a, b, x[k + 2], 15, 0x2ad7d2bb);
            b = II(b, c, d, a, x[k + 9], 21, 0xeb86d391);

            a = addUnsigned(a, AA);
            b = addUnsigned(b, BB);
            c = addUnsigned(c, CC);
            d = addUnsigned(d, DD);
        }
        return (wordToHex(a) + wordToHex(b) + wordToHex(c) + wordToHex(d)).toLowerCase();
    }

    // =========================================================================
    // 4. HTTP Helper (GM_xmlhttpRequest + Retry)
    // =========================================================================
    function gmRequest({ method = 'GET', url, headers = {}, data = null, timeout = 30000 }) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method,
                url,
                headers,
                data,
                timeout,
                onload(resp) {
                    resolve({
                        status: resp.status,
                        text: resp.responseText,
                        json: (() => {
                            try {
                                return JSON.parse(resp.responseText);
                            } catch {
                                return null;
                            }
                        })(),
                    });
                },
                onerror(err) {
                    reject(new Error(err?.error || '网络请求失败'));
                },
                ontimeout() {
                    reject(new Error('请求超时'));
                },
            });
        });
    }

    async function withRetry(fn, { retries = 2, baseDelay = 1000, label = '', shouldRetry = () => true } = {}) {
        let lastErr;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                return await fn(attempt);
            } catch (err) {
                if (err.message === 'USER_ABORTED') throw err;
                lastErr = err;
                if (attempt < retries && shouldRetry(err)) {
                    const waitMs = baseDelay * Math.pow(2, attempt) + Math.floor(Math.random() * 500);
                    addLog(`${label ? label + ' ' : ''}失败(${err.message})，${waitMs}ms 后重试 (${attempt + 1}/${retries})`, 'warn');
                    await sleep(waitMs);
                } else {
                    break;
                }
            }
        }
        throw lastErr;
    }

    // =========================================================================
    // 5. Bilibili API Layer (Favlist + Video Detail + WBI Signed Comments)
    // =========================================================================
    function getMidFromUrl() {
        const match = window.location.pathname.match(/^\/(\d+)/);
        return match ? match[1] : '';
    }

    function getFidFromUrl() {
        const params = new URLSearchParams(window.location.search);
        return params.get('fid') || '';
    }

    async function getNavInfo() {
        const res = await gmRequest({
            url: 'https://api.bilibili.com/x/web-interface/nav',
            headers: { Referer: 'https://www.bilibili.com/' },
        });
        if (!res.json || res.json.code !== 0) {
            throw new Error(`获取 B 站用户信息失败 (code: ${res.json?.code ?? res.status})`);
        }
        return res.json.data;
    }

    async function getWbiMixinKey(force = false) {
        const now = Date.now();
        if (!force && state.wbiCache.mixinKey && now - state.wbiCache.fetchedAt < 3600 * 1000) {
            return state.wbiCache.mixinKey;
        }
        const nav = await getNavInfo();
        const imgUrl = nav?.wbi_img?.img_url || '';
        const subUrl = nav?.wbi_img?.sub_url || '';
        const imgKey = imgUrl.slice(imgUrl.lastIndexOf('/') + 1, imgUrl.lastIndexOf('.'));
        const subKey = subUrl.slice(subUrl.lastIndexOf('/') + 1, subUrl.lastIndexOf('.'));
        if (!imgKey || !subKey) {
            throw new Error('无法提取 WBI 密钥，请确认已登录 B 站');
        }
        const raw = imgKey + subKey;
        const mixinKey = MIXIN_KEY_ENC_TAB.map((i) => raw[i]).join('').slice(0, 32);
        state.wbiCache = { mixinKey, fetchedAt: now };
        return mixinKey;
    }

    function signWbiParams(params, mixinKey) {
        const currParams = { ...params, wts: Math.floor(Date.now() / 1000) };
        const chrFilter = /[!'()*]/g;
        const query = Object.keys(currParams)
            .sort()
            .map((key) => {
                const value = String(currParams[key] ?? '').replace(chrFilter, '');
                return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
            })
            .join('&');
        const wRid = md5(query + mixinKey);
        return `${query}&w_rid=${wRid}`;
    }

    async function fetchUserFavFolders() {
        let mid = getMidFromUrl();
        if (!mid) {
            const nav = await getNavInfo();
            mid = String(nav.mid || '');
        }
        if (!mid) throw new Error('未能识别用户 UID');

        const res = await gmRequest({
            url: `https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${mid}`,
            headers: { Referer: 'https://space.bilibili.com/' },
        });
        if (!res.json || res.json.code !== 0) {
            throw new Error(`获取收藏夹列表失败: ${res.json?.message || res.status}`);
        }
        state.folders = res.json.data?.list || [];
        const urlFid = getFidFromUrl();
        if (urlFid && state.folders.some((f) => String(f.id) === String(urlFid))) {
            state.selectedMediaId = String(urlFid);
        } else if (!state.selectedMediaId && state.folders.length > 0) {
            state.selectedMediaId = String(state.folders[0].id);
        }
        return state.folders;
    }

    async function fetchFavVideos(mediaId, maxVideos) {
        const ps = 20;
        let pn = 1;
        let hasMore = true;
        const videos = [];

        while (hasMore && videos.length < maxVideos) {
            await waitIfPausedOrAborted();
            const res = await withRetry(
                async () => {
                    const r = await gmRequest({
                        url: `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${mediaId}&pn=${pn}&ps=${ps}&order=mtime&type=0&platform=web`,
                        headers: { Referer: 'https://space.bilibili.com/' },
                    });
                    if (r.status !== 200 || !r.json || r.json.code !== 0) {
                        throw new Error(`收藏夹第 ${pn} 页失败 (${r.json?.code ?? r.status})`);
                    }
                    return r.json.data;
                },
                { retries: 2, label: `读取收藏夹第 ${pn} 页` }
            );

            const medias = res?.medias || [];
            for (const item of medias) {
                if (videos.length >= maxVideos) break;
                // 跳过已失效视频
                if (item.attr === 9 || item.title === '已失效视频' || !item.id) {
                    addLog(`跳过失效视频: ${item.bvid || item.id || '未知'}`, 'warn');
                    continue;
                }
                videos.push({
                    aid: item.id,
                    bvid: item.bvid || `av${item.id}`,
                    title: (item.title || '').trim(),
                    intro: (item.intro || '').trim(),
                    url: `https://www.bilibili.com/video/${item.bvid || 'av' + item.id}`,
                });
            }

            hasMore = Boolean(res?.has_more) && medias.length > 0;
            pn++;
            if (hasMore && videos.length < maxVideos) {
                await jitterSleep(Math.min(800, state.config.requestDelayMs));
            }
        }
        return videos;
    }

    async function fetchVideoFullDesc(aid) {
        try {
            const res = await gmRequest({
                url: `https://api.bilibili.com/x/web-interface/view?aid=${aid}`,
                headers: { Referer: 'https://www.bilibili.com/' },
            });
            if (res.json?.code === 0 && res.json?.data) {
                return (res.json.data.desc || '').trim();
            }
        } catch {
            // 降级使用收藏夹自带 intro
        }
        return '';
    }

    async function fetchSubReplies(aid, rootRpid, ps = 20) {
        const res = await withRetry(
            async () => {
                const r = await gmRequest({
                    url: `https://api.bilibili.com/x/v2/reply/reply?oid=${aid}&type=1&root=${rootRpid}&pn=1&ps=${ps}`,
                    headers: { Referer: `https://www.bilibili.com/video/av${aid}` },
                });
                if (r.status === 412 || r.json?.code === -352) {
                    throw new Error(`触发风控 (${r.json?.code ?? r.status})`);
                }
                if (!r.json || r.json.code !== 0) {
                    throw new Error(`楼中楼接口错误 (${r.json?.code ?? r.status})`);
                }
                return r.json.data;
            },
            { retries: 1, baseDelay: 1500, label: `拉取楼中楼(${rootRpid})` }
        );
        const list = res?.replies || [];
        return list.map((sub) => (sub?.content?.message || '').trim()).filter(Boolean);
    }

    /**
     * 拉取单个视频的一批评论（仅保留正文与楼中楼正文，剥离发布者/时间等无关信息）
     */
    async function fetchCommentBatch(aid, cursorOffset = '', { mode = 3, fetchFullSubReplies = false } = {}) {
        const mixinKey = await getWbiMixinKey();
        const params = {
            oid: aid,
            type: 1,
            mode, // 3: 按热度, 2: 按时间
            plat: 1,
            web_location: 1315875,
            pagination_str: JSON.stringify({ offset: cursorOffset || '' }),
        };

        const data = await withRetry(
            async (attempt) => {
                const key = attempt > 0 ? await getWbiMixinKey(true) : mixinKey;
                const qs = signWbiParams(params, key);
                const r = await gmRequest({
                    url: `https://api.bilibili.com/x/v2/reply/wbi/main?${qs}`,
                    headers: { Referer: `https://www.bilibili.com/video/av${aid}` },
                });
                if (r.status === 412 || r.json?.code === -352) {
                    throw new Error(`评论接口风控 (${r.json?.code ?? r.status})，请调大请求间隔`);
                }
                if (r.json?.code === 12002) {
                    // 评论区已关闭
                    return { closed: true, replies: [], top_replies: [], cursor: { is_end: true } };
                }
                if (!r.json || r.json.code !== 0) {
                    throw new Error(`评论接口异常 (${r.json?.code ?? r.status}: ${r.json?.message || ''})`);
                }
                return r.json.data;
            },
            { retries: 2, baseDelay: 1800, label: `抓评论(av${aid})` }
        );

        if (data.closed) {
            return { comments: [], nextOffset: null, isEnd: true, closed: true };
        }

        const rawReplies = [];
        // 仅第一页合并置顶评论
        if (!cursorOffset && Array.isArray(data.top_replies)) {
            for (const top of data.top_replies) {
                rawReplies.push({ ...top, _isTop: true });
            }
        }
        if (Array.isArray(data.replies)) {
            rawReplies.push(...data.replies);
        }

        const seenRpid = new Set();
        const comments = [];
        for (const item of rawReplies) {
            if (!item || seenRpid.has(item.rpid)) continue;
            seenRpid.add(item.rpid);

            const text = (item?.content?.message || '').trim();
            if (!text) continue;

            // 默认先提取主评论接口自带的楼中楼预览（最多 3 条，0 额外请求）
            let subReplies = Array.isArray(item.replies)
                ? item.replies.map((sub) => (sub?.content?.message || '').trim()).filter(Boolean)
                : [];

            // 如用户开启了“展开拉取完整楼中楼”且实际子评数多于预览数，则调用 reply/reply 补拉
            if (fetchFullSubReplies && (item.rcount || 0) > subReplies.length) {
                await waitIfPausedOrAborted();
                await jitterSleep(Math.max(600, Math.floor(state.config.requestDelayMs * 0.7)));
                try {
                    const fullSubs = await fetchSubReplies(aid, item.rpid, 20);
                    const merged = [];
                    const subSeen = new Set();
                    for (const s of [...subReplies, ...fullSubs]) {
                        if (!subSeen.has(s)) {
                            subSeen.add(s);
                            merged.push(s);
                        }
                    }
                    subReplies = merged;
                } catch (err) {
                    addLog(`楼中楼补拉跳过(${item.rpid}): ${err.message}`, 'warn');
                }
            }

            comments.push({
                isTop: Boolean(item._isTop),
                text,
                subReplies,
            });
        }

        const nextOffset = data?.cursor?.pagination_reply?.next_offset || null;
        const isEnd = Boolean(data?.cursor?.is_end) || !nextOffset || (data.replies || []).length === 0;

        return { comments, nextOffset, isEnd, closed: false };
    }

    function formatCommentsForPrompt(comments, startIndex = 1) {
        if (!comments.length) return '（本批无评论）';
        return comments
            .map((c, idx) => {
                const prefix = c.isTop ? `[置顶#${startIndex + idx}]` : `[#${startIndex + idx}]`;
                let block = `${prefix} ${c.text}`;
                if (c.subReplies && c.subReplies.length > 0) {
                    const subs = c.subReplies.map((s) => `  ↳ ${s}`).join('\n');
                    block += `\n${subs}`;
                }
                return block;
            })
            .join('\n');
    }

    // =========================================================================
    // 6. OpenAI-Compatible Agent Layer (Structured Output & Sufficient-Check)
    // =========================================================================
    function sanitizeFieldKey(rawKey, fallbackIndex = 1) {
        const cleaned = String(rawKey || '')
            .trim()
            .replace(/[^\w\u4e00-\u9fa5]+/g, '_')
            .replace(/^_+|_+$/g, '');
        return cleaned || `field_${fallbackIndex}`;
    }

    function getActiveSchemaFields() {
        if (!state.config.structuredOutputEnabled) return [];
        const seen = new Set();
        const result = [];
        (state.config.outputFields || []).forEach((f, idx) => {
            const key = sanitizeFieldKey(f.key, idx + 1);
            if (!key || seen.has(key)) return;
            seen.add(key);
            result.push({
                key,
                label: (f.label || '').trim() || key,
                type: FIELD_TYPE_LABELS[f.type] ? f.type : 'string',
                description: (f.description || '').trim(),
                required: Boolean(f.required),
            });
        });
        return result;
    }

    function buildAgentJsonSchema(schemaFields) {
        const baseProps = {
            sufficient: {
                type: 'boolean',
                description: '当前信息是否已满足用户分析目标；true 表示命中即停不再抓评，false 表示继续抓取下一批评论',
            },
            reason: {
                type: 'string',
                description: '判定 sufficient 为 true 或 false 的简短理由',
            },
            tags: {
                type: 'array',
                items: { type: 'string' },
                description: '2-6 个简短关键词标签',
            },
        };

        if (schemaFields.length > 0) {
            const dataProps = {};
            const dataRequired = [];
            for (const f of schemaFields) {
                const desc = f.description || f.label;
                if (f.type === 'string_array') {
                    dataProps[f.key] = { type: 'array', items: { type: 'string' }, description: desc };
                } else if (f.type === 'number') {
                    dataProps[f.key] = { type: f.required ? 'number' : ['number', 'null'], description: desc };
                } else if (f.type === 'boolean') {
                    dataProps[f.key] = { type: f.required ? 'boolean' : ['boolean', 'null'], description: desc };
                } else {
                    dataProps[f.key] = { type: f.required ? 'string' : ['string', 'null'], description: desc };
                }
                dataRequired.push(f.key);
            }
            return {
                name: 'bilibili_video_analysis',
                strict: true,
                schema: {
                    type: 'object',
                    properties: {
                        ...baseProps,
                        data: {
                            type: 'object',
                            description: '按用户定义字段提取的结构化分析结果',
                            properties: dataProps,
                            required: dataRequired,
                            additionalProperties: false,
                        },
                    },
                    required: ['sufficient', 'reason', 'tags', 'data'],
                    additionalProperties: false,
                },
            };
        }

        return {
            name: 'bilibili_video_analysis',
            strict: true,
            schema: {
                type: 'object',
                properties: {
                    ...baseProps,
                    result: {
                        type: 'string',
                        description: '基于目前信息的分析结果',
                    },
                },
                required: ['sufficient', 'reason', 'tags', 'result'],
                additionalProperties: false,
            },
        };
    }

    function buildPromptSchemaExample(schemaFields) {
        if (!schemaFields.length) {
            return '{"sufficient": true, "reason": "判定理由", "tags": ["关键词1", "关键词2"], "result": "基于目前信息的分析结果"}';
        }
        const dataExample = {};
        for (const f of schemaFields) {
            if (f.type === 'string_array') dataExample[f.key] = ['条目1', '条目2'];
            else if (f.type === 'number') dataExample[f.key] = 4.5;
            else if (f.type === 'boolean') dataExample[f.key] = true;
            else dataExample[f.key] = f.label;
        }
        return JSON.stringify(
            {
                sufficient: true,
                reason: '判定理由',
                tags: ['关键词1', '关键词2'],
                data: dataExample,
            },
            null,
            2
        );
    }

    function normalizeStructuredValue(val, type) {
        if (type === 'string_array') {
            if (Array.isArray(val)) return val.map((v) => String(v ?? '').trim()).filter(Boolean);
            if (typeof val === 'string' && val.trim()) {
                return val
                    .split(/[\n;；、]+/)
                    .map((s) => s.trim())
                    .filter(Boolean);
            }
            return [];
        }
        if (type === 'number') {
            if (val === null || val === undefined || val === '') return null;
            const n = Number(val);
            return Number.isFinite(n) ? n : null;
        }
        if (type === 'boolean') {
            if (val === null || val === undefined || val === '') return null;
            if (typeof val === 'boolean') return val;
            if (typeof val === 'string') {
                const lower = val.trim().toLowerCase();
                if (['true', 'yes', '1', '是'].includes(lower)) return true;
                if (['false', 'no', '0', '否'].includes(lower)) return false;
            }
            return Boolean(val);
        }
        if (val === null || val === undefined) return '';
        if (typeof val === 'string') return val.trim();
        if (Array.isArray(val)) return val.map(String).join('；');
        return JSON.stringify(val);
    }

    function formatStructuredValueForDisplay(val, type) {
        if (val === null || val === undefined || val === '') return '—';
        if (type === 'string_array' || Array.isArray(val)) {
            const arr = Array.isArray(val) ? val : [val];
            return arr.length ? arr.join('；') : '—';
        }
        if (type === 'boolean' || typeof val === 'boolean') {
            return val ? '是' : '否';
        }
        return String(val);
    }

    function formatStructuredToText(structured, schemaFields) {
        if (!structured || typeof structured !== 'object') return '';
        const fields = schemaFields?.length
            ? schemaFields
            : Object.keys(structured).map((key) => ({ key, label: key, type: Array.isArray(structured[key]) ? 'string_array' : 'string' }));
        return fields
            .map((f) => `- ${f.label}：${formatStructuredValueForDisplay(structured[f.key], f.type)}`)
            .join('\n');
    }

    function buildOpenAiEndpoint(baseUrl) {
        const trimmed = (baseUrl || '').trim().replace(/\/+$/, '');
        if (!trimmed) throw new Error('请先在设置中填写 OpenAI Base URL');
        if (trimmed.endsWith('/chat/completions')) return trimmed;
        return `${trimmed}/chat/completions`;
    }

    function getFormatFallbackChain(requestedMode, cacheKey) {
        const mode = requestedMode || 'auto';
        if (mode === 'none') return ['none'];
        if (mode === 'json_object') return ['json_object', 'none'];
        // auto 或 json_schema：优先用该端点已知最高支持级别
        const known = state.llmFormatSupport[cacheKey];
        if (known === 'none') return ['none'];
        if (known === 'json_object') return ['json_object', 'none'];
        return ['json_schema', 'json_object', 'none'];
    }

    function isResponseFormatUnsupported(status, errMsg) {
        if (status !== 400 && status !== 422) return false;
        const msg = String(errMsg || '').toLowerCase();
        if (/api[_ ]?key|unauthorized|quota|balance|rate limit|context length|too many tokens|model.*not.*found/.test(msg)) {
            return false;
        }
        return /response_format|json_schema|json_object|structured|schema|additionalproperties|unsupported|invalid.*parameter|not support/.test(msg);
    }

    async function callOpenAiChat(messages, { temperature = state.config.temperature, jsonSchema = null, useStructuredFormat = false } = {}) {
        const { baseUrl, apiKey, model } = state.config;
        if (!apiKey.trim()) throw new Error('请先在设置中填写 API Key');
        if (!model.trim()) throw new Error('请先在设置中填写 Model 名称');

        const url = buildOpenAiEndpoint(baseUrl);
        const cacheKey = `${url}|${model.trim()}`;
        const chain = useStructuredFormat ? getFormatFallbackChain(state.config.responseFormatMode, cacheKey) : ['none'];

        let lastErr = null;
        for (let i = 0; i < chain.length; i++) {
            const fmtMode = chain[i];
            const payload = {
                model: model.trim(),
                temperature: Number(temperature),
                messages,
            };
            if (fmtMode === 'json_schema' && jsonSchema) {
                payload.response_format = { type: 'json_schema', json_schema: jsonSchema };
            } else if (fmtMode === 'json_object') {
                payload.response_format = { type: 'json_object' };
            }

            try {
                const res = await withRetry(
                    async () => {
                        const r = await gmRequest({
                            method: 'POST',
                            url,
                            headers: {
                                'Content-Type': 'application/json',
                                Authorization: `Bearer ${apiKey.trim()}`,
                            },
                            data: JSON.stringify(payload),
                            timeout: 60000,
                        });
                        if (r.status < 200 || r.status >= 300) {
                            const errMsg = r.json?.error?.message || r.text?.slice(0, 260) || `HTTP ${r.status}`;
                            const err = new Error(`LLM 接口错误 (${r.status}): ${errMsg}`);
                            err.httpStatus = r.status;
                            err.rawErrMsg = errMsg;
                            if (fmtMode !== 'none' && isResponseFormatUnsupported(r.status, errMsg)) {
                                err.isFormatUnsupported = true;
                            }
                            throw err;
                        }
                        const content = r.json?.choices?.[0]?.message?.content;
                        if (typeof content !== 'string') {
                            throw new Error('LLM 返回格式异常，缺少 choices[0].message.content');
                        }
                        return content;
                    },
                    {
                        retries: 1,
                        baseDelay: 1500,
                        label: '调用 Agent',
                        shouldRetry: (err) => !err.isFormatUnsupported,
                    }
                );
                if (useStructuredFormat && !state.llmFormatSupport[cacheKey]) {
                    state.llmFormatSupport[cacheKey] = fmtMode;
                }
                return res;
            } catch (err) {
                lastErr = err;
                if (err.isFormatUnsupported && i < chain.length - 1) {
                    const nextMode = chain[i + 1];
                    state.llmFormatSupport[cacheKey] = nextMode;
                    addLog(`当前接口不支持 response_format=${fmtMode}，已自动降级为 ${nextMode}`, 'warn');
                    continue;
                }
                throw err;
            }
        }
        throw lastErr;
    }

    function parseAgentJsonDecision(rawText, schemaFields = []) {
        const cleaned = (rawText || '').trim();
        const candidates = [];

        // 1. 提取 ```json ... ``` 代码块
        const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
        if (fenceMatch) candidates.push(fenceMatch[1].trim());

        // 2. 尝试原文直接解析
        candidates.push(cleaned);

        // 3. 提取最外层 { ... }
        const firstBrace = cleaned.indexOf('{');
        const lastBrace = cleaned.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
            candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
        }

        for (const cand of candidates) {
            try {
                const obj = JSON.parse(cand);
                if (obj && typeof obj === 'object') {
                    const tags = Array.isArray(obj.tags) ? obj.tags.map(String).filter(Boolean).slice(0, 8) : [];
                    if (schemaFields.length > 0) {
                        const rawData =
                            obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
                                ? obj.data
                                : obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)
                                  ? obj.result
                                  : obj;
                        const structured = {};
                        for (const f of schemaFields) {
                            structured[f.key] = normalizeStructuredValue(rawData[f.key], f.type);
                        }
                        const resultText =
                            typeof obj.result === 'string' && obj.result.trim()
                                ? obj.result.trim()
                                : formatStructuredToText(structured, schemaFields);
                        return {
                            sufficient: Boolean(obj.sufficient),
                            reason: String(obj.reason || ''),
                            result: resultText,
                            structured,
                            tags,
                            parseOk: true,
                        };
                    }

                    return {
                        sufficient: Boolean(obj.sufficient),
                        reason: String(obj.reason || ''),
                        result: typeof obj.result === 'string' ? obj.result : JSON.stringify(obj.result ?? '', null, 2),
                        structured: null,
                        tags,
                        parseOk: true,
                    };
                }
            } catch {
                // try next candidate
            }
        }

        // 兜底：模型未遵守 JSON 时，视为已给出文本结果并停止抓取
        return {
            sufficient: true,
            reason: '模型返回了非 JSON 文本，已自动作为最终结果保存',
            result: cleaned,
            structured: null,
            tags: [],
            parseOk: false,
        };
    }

    /**
     * 核心工作流：对单个视频执行“按需分批抓评论 -> Agent 判定 -> 命中即停”循环
     */
    async function analyzeSingleVideo(video, onStepUpdate) {
        const maxPages = Math.max(1, Number(state.config.maxCommentPages) || 3);
        const userGoal = (state.config.userPrompt || PROMPT_PRESETS.general.prompt).trim();
        const schemaFields = getActiveSchemaFields();
        const jsonSchema = buildAgentJsonSchema(schemaFields);

        // 可选补全完整简介
        let desc = video.intro;
        if (state.config.fetchFullDesc) {
            onStepUpdate?.('正在补全视频完整简介...');
            const fullDesc = await fetchVideoFullDesc(video.aid);
            if (fullDesc) desc = fullDesc;
            await jitterSleep(Math.min(600, state.config.requestDelayMs));
        }

        const fieldInstructions = schemaFields.length
            ? [
                  '请在返回 JSON 的 `data` 对象中严格按以下字段提取结构化结果：',
                  ...schemaFields.map(
                      (f) =>
                          `- \`${f.key}\` (${f.label}, 类型: ${f.type}, ${f.required ? '必填' : '选填，未提及可填 null/空数组/空字符串'}): ${f.description || f.label}`
                  ),
              ].join('\n')
            : '请在返回 JSON 的 `result` 字符串字段中给出清晰的分析结果。';

        const systemPrompt = [
            '你是一个 B 站视频与评论区智能分析 Agent。',
            '我会按批次提供同一个视频的标题、简介以及评论区正文（含楼中楼，已去除发布者与时间）。',
            '每收到一批评论，请你完成两件事：',
            '1. 判断当前已看到的信息是否已经满足用户的分析目标（即评论里是否已经出现了需要的内容）。',
            '2. 如果已经满足，将 sufficient 设为 true，系统会立即停止继续抓取该视频的后续评论；如果还没找到需要的内容且希望看下一批评论，将 sufficient 设为 false。',
            fieldInstructions,
            '你必须严格输出一个合法的 JSON 对象（不要输出额外解释或 Markdown 说明），示例格式如下：',
            buildPromptSchemaExample(schemaFields),
        ].join('\n');

        const messages = [{ role: 'system', content: systemPrompt }];
        const allComments = [];
        let cursorOffset = '';
        let round = 0;
        let stopReason = '';
        let lastDecision = { sufficient: true, reason: '', result: '', structured: null, tags: [] };

        while (round < maxPages) {
            await waitIfPausedOrAborted();
            round++;
            onStepUpdate?.(`第 ${round}/${maxPages} 批：正在抓取评论...`);

            const batch = await fetchCommentBatch(video.aid, cursorOffset, {
                mode: Number(state.config.commentMode) || 3,
                fetchFullSubReplies: Boolean(state.config.fetchFullSubReplies),
            });

            const startIdx = allComments.length + 1;
            allComments.push(...batch.comments);
            cursorOffset = batch.nextOffset || '';

            const formattedBatch = formatCommentsForPrompt(batch.comments, startIdx);
            const hasMoreText = batch.closed
                ? '（该视频评论区已关闭，无后续评论）'
                : batch.isEnd
                  ? '（已到达评论区末尾，无更多评论）'
                  : round >= maxPages
                    ? `（已达到最大抓取批数上限 ${maxPages}，这是最后一批）`
                    : '（若信息不足，可返回 sufficient: false 以继续抓取下一批）';

            if (round === 1) {
                messages.push({
                    role: 'user',
                    content: [
                        `【用户分析目标】\n${userGoal}`,
                        `【视频标题】\n${video.title}`,
                        `【视频简介】\n${desc || '（无简介）'}`,
                        `【第 1 批评论（共 ${batch.comments.length} 条主评）】${hasMoreText}\n${formattedBatch}`,
                    ].join('\n\n'),
                });
            } else {
                messages.push({
                    role: 'user',
                    content: `【第 ${round} 批新增评论（共 ${batch.comments.length} 条主评）】${hasMoreText}\n${formattedBatch}\n\n请结合此前内容更新你的判断与结构化分析结果，仍以严格 JSON 返回。`,
                });
            }

            onStepUpdate?.(`第 ${round}/${maxPages} 批（累计 ${allComments.length} 条主评）：Agent 分析中...`);
            const rawReply = await callOpenAiChat(messages, {
                jsonSchema,
                useStructuredFormat: true,
            });
            messages.push({ role: 'assistant', content: rawReply });
            lastDecision = parseAgentJsonDecision(rawReply, schemaFields);

            if (lastDecision.sufficient) {
                stopReason = batch.closed
                    ? '评论区已关闭'
                    : round < maxPages && !batch.isEnd
                      ? `Agent 判定命中，第 ${round} 批提前停抓`
                      : `第 ${round} 批分析完成`;
                addLog(`「${video.title.slice(0, 22)}」${stopReason}`, 'success');
                break;
            }

            if (batch.isEnd) {
                stopReason = `已抓完全部评论（共 ${round} 批）`;
                addLog(`「${video.title.slice(0, 22)}」${stopReason}`, 'info');
                break;
            }

            if (round >= maxPages) {
                stopReason = `达到最大批数上限（${maxPages} 批）`;
                addLog(`「${video.title.slice(0, 22)}」${stopReason}`, 'warn');
                break;
            }

            addLog(`「${video.title.slice(0, 22)}」第 ${round} 批未命中(${lastDecision.reason || '信息不足'})，继续抓取下一批...`, 'info');
            await jitterSleep(state.config.requestDelayMs);
        }

        const totalSubReplies = allComments.reduce((sum, c) => sum + (c.subReplies?.length || 0), 0);

        return {
            aid: video.aid,
            bvid: video.bvid,
            title: video.title,
            intro: desc,
            url: video.url,
            rounds: round,
            commentCount: allComments.length,
            subReplyCount: totalSubReplies,
            sufficient: lastDecision.sufficient,
            stopReason,
            reason: lastDecision.reason,
            result: lastDecision.result,
            structured: lastDecision.structured,
            schemaSnapshot: schemaFields.length ? cloneFields(schemaFields) : null,
            tags: lastDecision.tags,
            comments: allComments,
            analyzedAt: new Date().toISOString(),
            status: 'done',
        };
    }

    // =========================================================================
    // 7. Batch Runner & Global Summary & Export
    // =========================================================================
    async function startBatchRun() {
        if (state.run.running) return;
        if (!state.selectedMediaId) {
            alert('请先选择一个收藏夹');
            return;
        }
        if (!state.config.apiKey.trim()) {
            alert('请先在「设置」标签页填写 OpenAI API Key');
            switchTab('settings');
            return;
        }

        state.run.running = true;
        state.run.paused = false;
        state.run.aborted = false;
        state.run.currentVideoIndex = 0;
        state.run.totalVideos = 0;
        state.run.statusText = '正在读取收藏夹视频列表...';
        renderAll();

        try {
            const folder = state.folders.find((f) => String(f.id) === String(state.selectedMediaId));
            const maxVideos = Math.max(1, Number(state.config.maxVideos) || 20);
            addLog(`开始读取收藏夹「${folder?.title || state.selectedMediaId}」（上限 ${maxVideos} 条）`, 'info');

            const videos = await fetchFavVideos(state.selectedMediaId, maxVideos);
            state.run.totalVideos = videos.length;
            addLog(`成功获取 ${videos.length} 个有效视频`, 'success');
            renderRunStatus();

            const folderCache = getFolderCache(state.selectedMediaId);

            for (let i = 0; i < videos.length; i++) {
                await waitIfPausedOrAborted();
                const video = videos[i];
                state.run.currentVideoIndex = i + 1;

                if (state.config.skipCached && folderCache[video.bvid]?.status === 'done') {
                    state.run.statusText = `[${i + 1}/${videos.length}] 跳过已缓存：${video.title}`;
                    addLog(`跳过已缓存视频：${video.title}`, 'info');
                    renderRunStatus();
                    continue;
                }

                try {
                    const record = await analyzeSingleVideo(video, (stepMsg) => {
                        state.run.statusText = `[${i + 1}/${videos.length}] ${video.title.slice(0, 24)} - ${stepMsg}`;
                        renderRunStatus();
                    });
                    folderCache[video.bvid] = record;
                    saveCache();
                    renderResults();
                } catch (err) {
                    if (err.message === 'USER_ABORTED') throw err;
                    addLog(`视频「${video.title.slice(0, 22)}」处理失败: ${err.message}`, 'error');
                    folderCache[video.bvid] = {
                        aid: video.aid,
                        bvid: video.bvid,
                        title: video.title,
                        intro: video.intro,
                        url: video.url,
                        status: 'error',
                        error: err.message,
                        analyzedAt: new Date().toISOString(),
                    };
                    saveCache();
                    renderResults();
                }

                if (i < videos.length - 1) {
                    await jitterSleep(state.config.requestDelayMs);
                }
            }

            state.run.statusText = `全部完成（共 ${videos.length} 个视频）`;
            addLog('收藏夹批量分析任务已完成！', 'success');
        } catch (err) {
            if (err.message === 'USER_ABORTED') {
                state.run.statusText = '任务已手动停止（已完成的结果已自动缓存）';
                addLog('任务已手动停止', 'warn');
            } else {
                state.run.statusText = `任务中断：${err.message}`;
                addLog(`任务中断：${err.message}`, 'error');
            }
        } finally {
            state.run.running = false;
            state.run.paused = false;
            renderAll();
        }
    }

    async function reanalyzeSingleVideo(bvid) {
        if (state.run.running) {
            alert('当前有批量任务正在运行，请等待完成或先停止');
            return;
        }
        const folderCache = getFolderCache(state.selectedMediaId);
        const existing = folderCache[bvid];
        if (!existing) return;

        state.run.running = true;
        state.run.paused = false;
        state.run.aborted = false;
        state.run.statusText = `正在重新分析：${existing.title}`;
        renderAll();

        try {
            const record = await analyzeSingleVideo(existing, (stepMsg) => {
                state.run.statusText = `${existing.title.slice(0, 24)} - ${stepMsg}`;
                renderRunStatus();
            });
            folderCache[bvid] = record;
            saveCache();
            addLog(`重新分析完成：${existing.title}`, 'success');
        } catch (err) {
            addLog(`重新分析失败：${err.message}`, 'error');
            alert(`重新分析失败：${err.message}`);
        } finally {
            state.run.running = false;
            state.run.statusText = '就绪';
            renderAll();
        }
    }

    async function generateGlobalSummary() {
        const records = Object.values(getFolderCache(state.selectedMediaId)).filter((r) => r.status === 'done');
        if (!records.length) {
            alert('当前收藏夹还没有已完成的分析结果');
            return;
        }
        const btn = document.getElementById('bfa-btn-summary');
        if (btn) {
            btn.disabled = true;
            btn.textContent = '正在生成全局汇总...';
        }
        try {
            const itemsText = records
                .map((r, idx) => {
                    const bodyText =
                        r.structured && typeof r.structured === 'object'
                            ? formatStructuredToText(r.structured, r.schemaSnapshot)
                            : r.result || '（无结果）';
                    return `### ${idx + 1}. ${r.title} (${r.bvid})\n- 链接：${r.url}\n- 标签：${(r.tags || []).join('、') || '无'}\n${bodyText}`;
                })
                .join('\n\n');

            const summary = await callOpenAiChat([
                { role: 'system', content: '你是一个擅长整理知识库与收藏夹的 AI 助手，请输出结构清晰的 Markdown 报告。' },
                {
                    role: 'user',
                    content: `${state.config.summaryPrompt}\n\n以下是共 ${records.length} 个视频的逐条分析结果：\n\n${itemsText}`,
                },
            ]);
            state.globalSummary = summary;
            addLog('全局汇总报告生成成功', 'success');
            renderResults();
        } catch (err) {
            addLog(`生成全局汇总失败: ${err.message}`, 'error');
            alert(`生成全局汇总失败: ${err.message}`);
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = '生成全局汇总报告';
            }
        }
    }

    function escapeMdTableCell(val) {
        return String(val ?? '—')
            .replace(/\|/g, '\\|')
            .replace(/\r?\n/g, '<br>')
            .trim() || '—';
    }

    function collectExportSchemaColumns(records) {
        const colMap = new Map();
        // 优先纳入当前启用的字段顺序
        for (const f of getActiveSchemaFields()) {
            colMap.set(f.key, { key: f.key, label: f.label, type: f.type });
        }
        // 补齐历史记录中存在但当前配置里已移除的字段
        for (const r of records) {
            if (r.status !== 'done' || !r.structured || typeof r.structured !== 'object') continue;
            if (Array.isArray(r.schemaSnapshot)) {
                for (const f of r.schemaSnapshot) {
                    if (f?.key && !colMap.has(f.key)) {
                        colMap.set(f.key, { key: f.key, label: f.label || f.key, type: f.type || 'string' });
                    }
                }
            }
            for (const key of Object.keys(r.structured)) {
                if (!colMap.has(key)) {
                    colMap.set(key, { key, label: key, type: Array.isArray(r.structured[key]) ? 'string_array' : 'string' });
                }
            }
        }
        return Array.from(colMap.values());
    }

    function buildMarkdownTable(records) {
        const doneRecords = records.filter((r) => r.status === 'done');
        const cols = collectExportSchemaColumns(doneRecords);
        const hasStructured = doneRecords.some((r) => r.structured && typeof r.structured === 'object');

        if (!hasStructured || !cols.length) {
            const headers = ['序号', '视频标题', 'BV号', '标签', '分析结果'];
            const sep = headers.map(() => '---');
            const rows = records.map((r, idx) => {
                if (r.status === 'error') {
                    return [idx + 1, `[${escapeMdTableCell(r.title)}](${r.url})`, `\`${r.bvid}\``, '—', `失败：${escapeMdTableCell(r.error)}`];
                }
                return [
                    idx + 1,
                    `[${escapeMdTableCell(r.title)}](${r.url})`,
                    `\`${r.bvid}\``,
                    escapeMdTableCell((r.tags || []).join('、') || '—'),
                    escapeMdTableCell(r.result || '—'),
                ];
            });
            return [
                `| ${headers.join(' | ')} |`,
                `| ${sep.join(' | ')} |`,
                ...rows.map((row) => `| ${row.join(' | ')} |`),
            ].join('\n');
        }

        const headers = ['序号', '视频标题', 'BV号', ...cols.map((c) => escapeMdTableCell(c.label)), '标签'];
        const sep = headers.map(() => '---');
        const rows = records.map((r, idx) => {
            if (r.status === 'error') {
                return [
                    idx + 1,
                    `[${escapeMdTableCell(r.title)}](${r.url})`,
                    `\`${r.bvid}\``,
                    ...cols.map((_, ci) => (ci === 0 ? `失败：${escapeMdTableCell(r.error)}` : '—')),
                    '—',
                ];
            }
            const fieldCells = cols.map((c) => {
                if (r.structured && Object.prototype.hasOwnProperty.call(r.structured, c.key)) {
                    return escapeMdTableCell(formatStructuredValueForDisplay(r.structured[c.key], c.type));
                }
                return '—';
            });
            return [
                idx + 1,
                `[${escapeMdTableCell(r.title)}](${r.url})`,
                `\`${r.bvid}\``,
                ...fieldCells,
                escapeMdTableCell((r.tags || []).join('、') || '—'),
            ];
        });

        return [
            `| ${headers.join(' | ')} |`,
            `| ${sep.join(' | ')} |`,
            ...rows.map((row) => `| ${row.join(' | ')} |`),
        ].join('\n');
    }

    function buildMarkdownExport() {
        const folder = state.folders.find((f) => String(f.id) === String(state.selectedMediaId));
        const records = Object.values(getFolderCache(state.selectedMediaId));
        const lines = [
            `# B站收藏夹 AI 分析报告：${folder?.title || state.selectedMediaId}`,
            '',
            `- 导出时间：${new Date().toLocaleString('zh-CN')}`,
            `- 分析目标：${state.config.userPrompt}`,
            `- 视频数量：${records.length}`,
            '',
        ];

        if (state.globalSummary) {
            lines.push('## 全局汇总', '', state.globalSummary, '', '---', '');
        }

        lines.push('## 结构化汇总表格', '', buildMarkdownTable(records), '', '---', '');

        lines.push('## 逐视频分析详情', '');
        records.forEach((r, idx) => {
            lines.push(`### ${idx + 1}. [${r.title}](${r.url})`);
            if (r.status === 'error') {
                lines.push(`- **状态**：失败（${r.error}）`, '');
                return;
            }
            lines.push(`- **BV号**：\`${r.bvid}\``);
            lines.push(`- **抓评情况**：${r.rounds} 批 / ${r.commentCount} 条主评 / ${r.subReplyCount || 0} 条楼中楼（${r.stopReason || ''}）`);
            if (r.tags?.length) lines.push(`- **标签**：${r.tags.map((t) => `\`${t}\``).join(' ')}`);
            if (r.reason) lines.push(`- **判定理由**：${r.reason}`);
            if (r.structured && typeof r.structured === 'object') {
                const fields = Array.isArray(r.schemaSnapshot) && r.schemaSnapshot.length
                    ? r.schemaSnapshot
                    : Object.keys(r.structured).map((key) => ({ key, label: key, type: Array.isArray(r.structured[key]) ? 'string_array' : 'string' }));
                lines.push('');
                for (const f of fields) {
                    const val = r.structured[f.key];
                    lines.push(`- **${f.label}**：${formatStructuredValueForDisplay(val, f.type)}`);
                }
                lines.push('');
            } else {
                lines.push('', r.result || '（无结果）', '');
            }
        });
        return lines.join('\n');
    }

    function buildStructuredJsonExport(records) {
        const folder = state.folders.find((f) => String(f.id) === String(state.selectedMediaId));
        return {
            mediaId: state.selectedMediaId,
            folderTitle: folder?.title || '',
            exportedAt: new Date().toISOString(),
            userPrompt: state.config.userPrompt,
            structuredOutputEnabled: Boolean(state.config.structuredOutputEnabled),
            schema: collectExportSchemaColumns(records),
            globalSummary: state.globalSummary || '',
            items: records.map((r) => ({
                aid: r.aid,
                bvid: r.bvid,
                title: r.title,
                url: r.url,
                status: r.status,
                error: r.error || undefined,
                rounds: r.rounds,
                commentCount: r.commentCount,
                subReplyCount: r.subReplyCount,
                sufficient: r.sufficient,
                stopReason: r.stopReason,
                reason: r.reason,
                tags: r.tags || [],
                data: r.structured || null,
                resultText: r.result || '',
                analyzedAt: r.analyzedAt,
            })),
        };
    }

    function downloadFile(filename, content, mime = 'text/plain;charset=utf-8') {
        const blob = new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    }

    // =========================================================================
    // 8. UI Layer (Floating Trigger + Slide-over Drawer)
    // =========================================================================
    function injectStyles() {
        GM_addStyle(`
            #bfa-fab {
                position: fixed;
                right: 24px;
                bottom: 92px;
                z-index: 99990;
                background: linear-gradient(135deg, #fb7299 0%, #f25d8e 100%);
                color: #fff;
                border: none;
                border-radius: 999px;
                padding: 10px 18px;
                font-size: 14px;
                font-weight: 600;
                box-shadow: 0 6px 18px rgba(251, 114, 153, 0.35);
                cursor: pointer;
                display: flex;
                align-items: center;
                gap: 6px;
                transition: transform 0.15s ease, box-shadow 0.15s ease;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
            }
            #bfa-fab:hover {
                transform: translateY(-2px);
                box-shadow: 0 8px 22px rgba(251, 114, 153, 0.48);
            }
            #bfa-drawer {
                position: fixed;
                top: 0;
                right: 0;
                width: 520px;
                max-width: 94vw;
                height: 100vh;
                z-index: 99999;
                background: #ffffff;
                color: #18191c;
                box-shadow: -8px 0 32px rgba(0, 0, 0, 0.16);
                display: flex;
                flex-direction: column;
                transform: translateX(100%);
                transition: transform 0.22s ease;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
                font-size: 13px;
                line-height: 1.5;
                box-sizing: border-box;
            }
            #bfa-drawer.open { transform: translateX(0); }
            #bfa-drawer * { box-sizing: border-box; }
            .bfa-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 14px 18px;
                border-bottom: 1px solid #e3e5e7;
                background: #f6f7f8;
            }
            .bfa-title { font-size: 15px; font-weight: 700; color: #18191c; }
            .bfa-close {
                background: transparent;
                border: none;
                font-size: 20px;
                color: #61666d;
                cursor: pointer;
                padding: 2px 6px;
            }
            .bfa-tabs {
                display: flex;
                border-bottom: 1px solid #e3e5e7;
                background: #fff;
                padding: 0 12px;
            }
            .bfa-tab {
                padding: 10px 14px;
                cursor: pointer;
                border: none;
                background: transparent;
                color: #61666d;
                font-weight: 500;
                border-bottom: 2px solid transparent;
                font-size: 13px;
            }
            .bfa-tab.active {
                color: #fb7299;
                border-bottom-color: #fb7299;
                font-weight: 600;
            }
            .bfa-body {
                flex: 1;
                overflow-y: auto;
                padding: 16px 18px;
            }
            .bfa-section { margin-bottom: 14px; }
            .bfa-label {
                display: block;
                font-weight: 600;
                margin-bottom: 5px;
                color: #2f3238;
            }
            .bfa-input, .bfa-select, .bfa-textarea {
                width: 100%;
                padding: 8px 10px;
                border: 1px solid #d0d4d9;
                border-radius: 6px;
                font-size: 13px;
                color: #18191c;
                background: #fff;
            }
            .bfa-textarea { min-height: 82px; resize: vertical; font-family: inherit; }
            .bfa-row { display: flex; gap: 8px; align-items: center; }
            .bfa-row > * { flex: 1; }
            .bfa-btn {
                padding: 8px 14px;
                border-radius: 6px;
                border: 1px solid #d0d4d9;
                background: #fff;
                color: #18191c;
                cursor: pointer;
                font-size: 13px;
                font-weight: 500;
                transition: background 0.15s;
            }
            .bfa-btn:hover:not(:disabled) { background: #f1f2f3; }
            .bfa-btn:disabled { opacity: 0.55; cursor: not-allowed; }
            .bfa-btn-primary {
                background: #fb7299;
                border-color: #fb7299;
                color: #fff;
            }
            .bfa-btn-primary:hover:not(:disabled) { background: #e85a84; }
            .bfa-btn-danger {
                background: #ff4d4f;
                border-color: #ff4d4f;
                color: #fff;
            }
            .bfa-btn-danger:hover:not(:disabled) { background: #d9363e; }
            .bfa-btn-sm { padding: 4px 10px; font-size: 12px; }
            .bfa-progress-wrap {
                background: #f1f2f3;
                border-radius: 6px;
                height: 8px;
                overflow: hidden;
                margin: 8px 0;
            }
            .bfa-progress-bar {
                height: 100%;
                background: #00aeec;
                width: 0%;
                transition: width 0.25s ease;
            }
            .bfa-status {
                font-size: 12px;
                color: #61666d;
                word-break: break-all;
            }
            .bfa-logs {
                background: #18191c;
                color: #e3e5e7;
                border-radius: 6px;
                padding: 10px;
                height: 180px;
                overflow-y: auto;
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                font-size: 11.5px;
            }
            .bfa-log-info { color: #d0d4d9; }
            .bfa-log-success { color: #52c41a; }
            .bfa-log-warn { color: #faad14; }
            .bfa-log-error { color: #ff7875; }
            .bfa-card {
                border: 1px solid #e3e5e7;
                border-radius: 8px;
                padding: 12px;
                margin-bottom: 10px;
                background: #fafbfc;
            }
            .bfa-card-title {
                font-weight: 600;
                color: #18191c;
                text-decoration: none;
                display: block;
                margin-bottom: 4px;
            }
            .bfa-card-title:hover { color: #00aeec; }
            .bfa-meta {
                font-size: 11.5px;
                color: #61666d;
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                margin-bottom: 6px;
            }
            .bfa-badge {
                display: inline-block;
                padding: 1px 6px;
                border-radius: 4px;
                font-size: 11px;
                background: #e6f4ff;
                color: #0958d9;
            }
            .bfa-badge-ok { background: #f6ffed; color: #389e0d; }
            .bfa-badge-err { background: #fff2f0; color: #cf1322; }
            .bfa-result-box {
                white-space: pre-wrap;
                background: #fff;
                border: 1px solid #edf0f2;
                border-radius: 6px;
                padding: 8px 10px;
                font-size: 12.5px;
                margin-top: 6px;
            }
            .bfa-checkbox-row {
                display: flex;
                align-items: center;
                gap: 6px;
                margin: 6px 0;
                cursor: pointer;
                user-select: none;
            }
            .bfa-hint { font-size: 11.5px; color: #8c929c; margin-top: 3px; }
            details.bfa-details { margin-top: 6px; font-size: 12px; color: #61666d; }
            details.bfa-details pre {
                white-space: pre-wrap;
                background: #f4f5f7;
                padding: 8px;
                border-radius: 4px;
                max-height: 180px;
                overflow-y: auto;
                margin-top: 4px;
            }
            .bfa-schema-box {
                border: 1px solid #e3e5e7;
                border-radius: 8px;
                padding: 10px;
                background: #fafbfc;
                margin-top: 6px;
            }
            .bfa-schema-list {
                display: flex;
                flex-direction: column;
                gap: 8px;
                margin-top: 8px;
            }
            .bfa-schema-item {
                background: #fff;
                border: 1px solid #e3e5e7;
                border-radius: 6px;
                padding: 8px;
            }
            .bfa-schema-item-top {
                display: flex;
                gap: 6px;
                align-items: center;
                margin-bottom: 6px;
            }
            .bfa-schema-item-top input, .bfa-schema-item-top select {
                padding: 5px 7px;
                font-size: 12px;
            }
            .bfa-schema-item-bottom {
                display: flex;
                gap: 6px;
                align-items: center;
            }
            .bfa-schema-item-bottom input[type="text"] {
                padding: 5px 7px;
                font-size: 12px;
                flex: 1;
            }
            .bfa-kv-list {
                background: #fff;
                border: 1px solid #edf0f2;
                border-radius: 6px;
                padding: 8px 10px;
                margin-top: 6px;
                display: flex;
                flex-direction: column;
                gap: 6px;
                font-size: 12.5px;
            }
            .bfa-kv-row {
                display: flex;
                gap: 8px;
                align-items: flex-start;
                border-bottom: 1px dashed #f0f1f2;
                padding-bottom: 5px;
            }
            .bfa-kv-row:last-child {
                border-bottom: none;
                padding-bottom: 0;
            }
            .bfa-kv-key {
                flex: 0 0 88px;
                font-weight: 600;
                color: #4e535b;
                word-break: break-all;
            }
            .bfa-kv-val {
                flex: 1;
                color: #18191c;
                white-space: pre-wrap;
                word-break: break-word;
            }
            .bfa-chip {
                display: inline-block;
                background: #f1f2f3;
                color: #2f3238;
                border-radius: 4px;
                padding: 1px 6px;
                margin: 0 4px 4px 0;
                font-size: 11.5px;
            }
        `);
    }

    function createUI() {
        if (document.getElementById('bfa-fab')) return;

        const fab = document.createElement('button');
        fab.id = 'bfa-fab';
        fab.innerHTML = '<span>AI 收藏夹分析</span>';
        fab.addEventListener('click', toggleDrawer);
        document.body.appendChild(fab);

        const drawer = document.createElement('div');
        drawer.id = 'bfa-drawer';
        drawer.innerHTML = `
            <div class="bfa-header">
                <div class="bfa-title">Bilibili 收藏夹 AI Agent 助手</div>
                <button class="bfa-close" id="bfa-close-btn" title="关闭">&times;</button>
            </div>
            <div class="bfa-tabs">
                <button class="bfa-tab active" data-tab="run">任务与运行</button>
                <button class="bfa-tab" data-tab="results">分析结果 <span id="bfa-res-count"></span></button>
                <button class="bfa-tab" data-tab="settings">Agent 与抓评设置</button>
            </div>
            <div class="bfa-body">
                <div id="bfa-pane-run"></div>
                <div id="bfa-pane-results" style="display:none;"></div>
                <div id="bfa-pane-settings" style="display:none;"></div>
            </div>
        `;
        document.body.appendChild(drawer);

        document.getElementById('bfa-close-btn').addEventListener('click', () => setDrawerOpen(false));
        drawer.querySelectorAll('.bfa-tab').forEach((btn) => {
            btn.addEventListener('click', () => switchTab(btn.dataset.tab));
        });

        renderAll();
    }

    function toggleDrawer() {
        setDrawerOpen(!state.drawerOpen);
    }

    async function setDrawerOpen(open) {
        state.drawerOpen = open;
        const drawer = document.getElementById('bfa-drawer');
        if (drawer) drawer.classList.toggle('open', open);
        if (open && state.folders.length === 0) {
            try {
                await fetchUserFavFolders();
                renderAll();
            } catch (err) {
                addLog(`加载收藏夹列表失败: ${err.message}`, 'error');
            }
        }
    }

    function switchTab(tab) {
        state.activeTab = tab;
        document.querySelectorAll('#bfa-drawer .bfa-tab').forEach((el) => {
            el.classList.toggle('active', el.dataset.tab === tab);
        });
        ['run', 'results', 'settings'].forEach((t) => {
            const pane = document.getElementById(`bfa-pane-${t}`);
            if (pane) pane.style.display = t === tab ? 'block' : 'none';
        });
        if (tab === 'results') renderResults();
    }

    function renderAll() {
        renderRunPane();
        renderResults();
        renderSettingsPane();
        renderLogs();
    }

    function renderRunPane() {
        const pane = document.getElementById('bfa-pane-run');
        if (!pane) return;

        const folderOptions = state.folders.length
            ? state.folders
                  .map(
                      (f) =>
                          `<option value="${escapeHtml(f.id)}" ${String(f.id) === String(state.selectedMediaId) ? 'selected' : ''}>${escapeHtml(f.title)} (${f.media_count}个视频)</option>`
                  )
                  .join('')
            : '<option value="">点击右侧刷新加载收藏夹...</option>';

        const presetOptions = Object.entries(PROMPT_PRESETS)
            .map(([k, v]) => `<option value="${k}" ${state.config.presetKey === k ? 'selected' : ''}>${escapeHtml(v.label)}</option>`)
            .join('');

        const schemaPresetOptions = Object.entries(SCHEMA_PRESETS)
            .map(([k, v]) => `<option value="${k}" ${state.config.schemaPresetKey === k ? 'selected' : ''}>${escapeHtml(v.label)}</option>`)
            .join('');

        const disabledAttr = state.run.running ? 'disabled' : '';
        const schemaFieldsHtml = (state.config.outputFields || [])
            .map((f, idx) => {
                const typeOptions = Object.entries(FIELD_TYPE_LABELS)
                    .map(([tk, tl]) => `<option value="${tk}" ${f.type === tk ? 'selected' : ''}>${escapeHtml(tl)}</option>`)
                    .join('');
                return `
                    <div class="bfa-schema-item" data-idx="${idx}">
                        <div class="bfa-schema-item-top">
                            <input type="text" class="bfa-input bfa-sf-key" data-idx="${idx}" value="${escapeHtml(f.key)}" placeholder="字段名(如 summary)" style="flex:1;" ${disabledAttr} />
                            <input type="text" class="bfa-input bfa-sf-label" data-idx="${idx}" value="${escapeHtml(f.label)}" placeholder="显示名/列名" style="flex:1;" ${disabledAttr} />
                            <select class="bfa-select bfa-sf-type" data-idx="${idx}" style="flex:0 0 116px;" ${disabledAttr}>${typeOptions}</select>
                            <button class="bfa-btn bfa-btn-sm bfa-sf-del" data-idx="${idx}" title="删除字段" style="flex:0 0 auto;color:#cf1322;" ${disabledAttr}>&times;</button>
                        </div>
                        <div class="bfa-schema-item-bottom">
                            <input type="text" class="bfa-input bfa-sf-desc" data-idx="${idx}" value="${escapeHtml(f.description)}" placeholder="字段提取说明（告诉 Agent 该填什么）" ${disabledAttr} />
                            <label style="display:flex;align-items:center;gap:4px;font-size:11.5px;color:#61666d;white-space:nowrap;cursor:pointer;">
                                <input type="checkbox" class="bfa-sf-req" data-idx="${idx}" ${f.required ? 'checked' : ''} ${disabledAttr} />
                                <span>必填</span>
                            </label>
                        </div>
                    </div>
                `;
            })
            .join('');

        pane.innerHTML = `
            <div class="bfa-section">
                <label class="bfa-label">选择收藏夹</label>
                <div class="bfa-row">
                    <select class="bfa-select" id="bfa-folder-select" ${disabledAttr}>${folderOptions}</select>
                    <button class="bfa-btn" id="bfa-refresh-folders" style="flex:0 0 auto;" ${disabledAttr}>刷新</button>
                </div>
            </div>

            <div class="bfa-section">
                <div class="bfa-row">
                    <div>
                        <label class="bfa-label">本次处理视频上限</label>
                        <input type="number" class="bfa-input" id="bfa-max-videos" min="1" max="500" value="${state.config.maxVideos}" ${disabledAttr} />
                    </div>
                    <div>
                        <label class="bfa-label">单视频最大抓评批数</label>
                        <input type="number" class="bfa-input" id="bfa-max-pages-quick" min="1" max="15" value="${state.config.maxCommentPages}" ${disabledAttr} />
                    </div>
                </div>
                <label class="bfa-checkbox-row">
                    <input type="checkbox" id="bfa-skip-cached" ${state.config.skipCached ? 'checked' : ''} ${disabledAttr} />
                    <span>跳过已缓存结果的视频（支持断点续传）</span>
                </label>
            </div>

            <div class="bfa-section">
                <label class="bfa-label">Agent 分析目标（决定何时停止抓评）</label>
                <select class="bfa-select" id="bfa-preset-select" style="margin-bottom:6px;" ${disabledAttr}>${presetOptions}</select>
                <textarea class="bfa-textarea" id="bfa-user-prompt" placeholder="描述你希望 Agent 从标题、简介和评论区中分析/提取什么内容..." ${disabledAttr}>${escapeHtml(state.config.userPrompt)}</textarea>
                <div class="bfa-hint">每抓完 1 批评论（约 20 条主评+楼中楼），Agent 会判断信息是否充足；命中即停，不再继续抓评。</div>
            </div>

            <div class="bfa-section">
                <label class="bfa-checkbox-row" style="margin-bottom:2px;">
                    <input type="checkbox" id="bfa-structured-enabled" ${state.config.structuredOutputEnabled ? 'checked' : ''} ${disabledAttr} />
                    <span class="bfa-label" style="margin:0;">启用结构化输出（自定义字段 / Schema）</span>
                </label>
                ${
                    state.config.structuredOutputEnabled
                        ? `
                            <div class="bfa-schema-box">
                                <div class="bfa-row">
                                    <select class="bfa-select" id="bfa-schema-preset" ${disabledAttr}>${schemaPresetOptions}</select>
                                    <button class="bfa-btn bfa-btn-sm" id="bfa-btn-add-field" style="flex:0 0 auto;" ${disabledAttr}>+ 添加字段</button>
                                </div>
                                <div class="bfa-schema-list" id="bfa-schema-list">
                                    ${schemaFieldsHtml || '<div class="bfa-hint">暂无字段，请点击「+ 添加字段」或选择预设模板。</div>'}
                                </div>
                            </div>
                          `
                        : '<div class="bfa-hint">关闭时将仅输出单段文本结果；开启后可按字段提取并导出 Markdown 表格与结构化 JSON。</div>'
                }
            </div>

            <div class="bfa-section bfa-row">
                ${
                    !state.run.running
                        ? `<button class="bfa-btn bfa-btn-primary" id="bfa-btn-start">开始分析</button>`
                        : `
                            <button class="bfa-btn" id="bfa-btn-pause">${state.run.paused ? '继续' : '暂停'}</button>
                            <button class="bfa-btn bfa-btn-danger" id="bfa-btn-stop">停止</button>
                          `
                }
                <button class="bfa-btn" id="bfa-btn-clear-cache" style="flex:0 0 auto;" ${state.run.running ? 'disabled' : ''}>清空当前夹缓存</button>
            </div>

            <div class="bfa-section">
                <div class="bfa-progress-wrap"><div class="bfa-progress-bar" id="bfa-progress-bar"></div></div>
                <div class="bfa-status" id="bfa-status-text">${escapeHtml(state.run.statusText)}</div>
            </div>

            <div class="bfa-section">
                <label class="bfa-label">运行日志</label>
                <div class="bfa-logs" id="bfa-logs-box"></div>
            </div>
        `;

        document.getElementById('bfa-folder-select')?.addEventListener('change', (e) => {
            state.selectedMediaId = e.target.value;
            state.globalSummary = '';
            renderResults();
        });
        document.getElementById('bfa-refresh-folders')?.addEventListener('click', async () => {
            try {
                await fetchUserFavFolders();
                addLog(`已刷新收藏夹列表（共 ${state.folders.length} 个）`, 'success');
                renderAll();
            } catch (err) {
                addLog(`刷新收藏夹失败: ${err.message}`, 'error');
            }
        });
        document.getElementById('bfa-max-videos')?.addEventListener('change', (e) => {
            state.config.maxVideos = Math.max(1, Number(e.target.value) || 20);
            saveConfig();
        });
        document.getElementById('bfa-max-pages-quick')?.addEventListener('change', (e) => {
            state.config.maxCommentPages = Math.max(1, Number(e.target.value) || 3);
            saveConfig();
        });
        document.getElementById('bfa-skip-cached')?.addEventListener('change', (e) => {
            state.config.skipCached = e.target.checked;
            saveConfig();
        });
        document.getElementById('bfa-preset-select')?.addEventListener('change', (e) => {
            const key = e.target.value;
            state.config.presetKey = key;
            if (PROMPT_PRESETS[key]?.prompt) {
                state.config.userPrompt = PROMPT_PRESETS[key].prompt;
                const ta = document.getElementById('bfa-user-prompt');
                if (ta) ta.value = state.config.userPrompt;
            }
            if (SCHEMA_PRESETS[key]?.fields?.length) {
                state.config.schemaPresetKey = key;
                state.config.outputFields = cloneFields(SCHEMA_PRESETS[key].fields);
                saveConfig();
                renderRunPane();
                return;
            }
            saveConfig();
        });
        document.getElementById('bfa-user-prompt')?.addEventListener('input', (e) => {
            state.config.userPrompt = e.target.value;
            saveConfig();
        });
        document.getElementById('bfa-structured-enabled')?.addEventListener('change', (e) => {
            state.config.structuredOutputEnabled = e.target.checked;
            saveConfig();
            renderRunPane();
        });
        document.getElementById('bfa-schema-preset')?.addEventListener('change', (e) => {
            const key = e.target.value;
            state.config.schemaPresetKey = key;
            if (SCHEMA_PRESETS[key]?.fields?.length) {
                state.config.outputFields = cloneFields(SCHEMA_PRESETS[key].fields);
            }
            saveConfig();
            renderRunPane();
        });
        document.getElementById('bfa-btn-add-field')?.addEventListener('click', () => {
            const nextNum = (state.config.outputFields?.length || 0) + 1;
            state.config.schemaPresetKey = 'custom';
            state.config.outputFields.push({
                key: `field_${nextNum}`,
                label: `字段${nextNum}`,
                type: 'string',
                description: '',
                required: false,
            });
            saveConfig();
            renderRunPane();
        });
        pane.querySelectorAll('.bfa-sf-key').forEach((el) => {
            el.addEventListener('input', (e) => {
                const idx = Number(e.target.dataset.idx);
                if (state.config.outputFields[idx]) {
                    state.config.outputFields[idx].key = e.target.value;
                    state.config.schemaPresetKey = 'custom';
                    saveConfig();
                }
            });
        });
        pane.querySelectorAll('.bfa-sf-label').forEach((el) => {
            el.addEventListener('input', (e) => {
                const idx = Number(e.target.dataset.idx);
                if (state.config.outputFields[idx]) {
                    state.config.outputFields[idx].label = e.target.value;
                    state.config.schemaPresetKey = 'custom';
                    saveConfig();
                }
            });
        });
        pane.querySelectorAll('.bfa-sf-type').forEach((el) => {
            el.addEventListener('change', (e) => {
                const idx = Number(e.target.dataset.idx);
                if (state.config.outputFields[idx]) {
                    state.config.outputFields[idx].type = e.target.value;
                    state.config.schemaPresetKey = 'custom';
                    saveConfig();
                }
            });
        });
        pane.querySelectorAll('.bfa-sf-desc').forEach((el) => {
            el.addEventListener('input', (e) => {
                const idx = Number(e.target.dataset.idx);
                if (state.config.outputFields[idx]) {
                    state.config.outputFields[idx].description = e.target.value;
                    state.config.schemaPresetKey = 'custom';
                    saveConfig();
                }
            });
        });
        pane.querySelectorAll('.bfa-sf-req').forEach((el) => {
            el.addEventListener('change', (e) => {
                const idx = Number(e.target.dataset.idx);
                if (state.config.outputFields[idx]) {
                    state.config.outputFields[idx].required = e.target.checked;
                    state.config.schemaPresetKey = 'custom';
                    saveConfig();
                }
            });
        });
        pane.querySelectorAll('.bfa-sf-del').forEach((el) => {
            el.addEventListener('click', (e) => {
                const idx = Number(e.currentTarget.dataset.idx);
                state.config.outputFields.splice(idx, 1);
                state.config.schemaPresetKey = 'custom';
                saveConfig();
                renderRunPane();
            });
        });
        document.getElementById('bfa-btn-start')?.addEventListener('click', startBatchRun);
        document.getElementById('bfa-btn-pause')?.addEventListener('click', () => {
            state.run.paused = !state.run.paused;
            addLog(state.run.paused ? '任务已暂停' : '任务已继续', 'warn');
            renderRunPane();
            renderRunStatus();
            renderLogs();
        });
        document.getElementById('bfa-btn-stop')?.addEventListener('click', () => {
            state.run.aborted = true;
            state.run.paused = false;
            addLog('正在停止任务...', 'warn');
        });
        document.getElementById('bfa-btn-clear-cache')?.addEventListener('click', () => {
            if (!state.selectedMediaId) return;
            if (!confirm('确定要清空当前收藏夹的已缓存分析结果吗？')) return;
            delete state.cache[state.selectedMediaId];
            state.globalSummary = '';
            saveCache();
            addLog('已清空当前收藏夹缓存', 'info');
            renderResults();
        });

        renderRunStatus();
        renderLogs();
    }

    function renderRunStatus() {
        const bar = document.getElementById('bfa-progress-bar');
        const txt = document.getElementById('bfa-status-text');
        if (bar) {
            const pct = state.run.totalVideos > 0 ? Math.min(100, Math.round((state.run.currentVideoIndex / state.run.totalVideos) * 100)) : 0;
            bar.style.width = `${pct}%`;
        }
        if (txt) txt.textContent = state.run.statusText;
    }

    function renderLogs() {
        const box = document.getElementById('bfa-logs-box');
        if (!box) return;
        box.innerHTML = state.run.logs
            .map((l) => `<div class="bfa-log-${l.level}">[${l.time}] ${escapeHtml(l.message)}</div>`)
            .join('');
    }

    function renderResults() {
        const pane = document.getElementById('bfa-pane-results');
        const badge = document.getElementById('bfa-res-count');
        const records = Object.values(getFolderCache(state.selectedMediaId));
        if (badge) badge.textContent = records.length ? `(${records.length})` : '';
        if (!pane) return;

        if (!records.length) {
            pane.innerHTML = '<div style="color:#8c929c;text-align:center;padding:40px 0;">当前收藏夹暂无分析结果，请先在「任务与运行」中开始分析。</div>';
            return;
        }

        const summaryHtml = state.globalSummary
            ? `<div class="bfa-card" style="border-color:#fb7299;background:#fff8fa;">
                    <div style="font-weight:700;margin-bottom:6px;color:#d6336c;">全局汇总报告</div>
                    <div class="bfa-result-box">${escapeHtml(state.globalSummary)}</div>
               </div>`
            : '';

        const cardsHtml = records
            .map((r) => {
                if (r.status === 'error') {
                    return `
                        <div class="bfa-card">
                            <a class="bfa-card-title" href="${escapeHtml(r.url)}" target="_blank">${escapeHtml(r.title)}</a>
                            <div class="bfa-meta">
                                <span class="bfa-badge bfa-badge-err">失败</span>
                                <span>${escapeHtml(r.error || '未知错误')}</span>
                                <button class="bfa-btn bfa-btn-sm bfa-rerun-btn" data-bvid="${escapeHtml(r.bvid)}">重试</button>
                            </div>
                        </div>
                    `;
                }
                const tagsHtml = (r.tags || []).map((t) => `<span class="bfa-badge">${escapeHtml(t)}</span>`).join('');
                const commentsPreview = formatCommentsForPrompt(r.comments || [], 1);
                let resultBodyHtml = `<div class="bfa-result-box">${escapeHtml(r.result || '')}</div>`;
                if (r.structured && typeof r.structured === 'object') {
                    const fields =
                        Array.isArray(r.schemaSnapshot) && r.schemaSnapshot.length
                            ? r.schemaSnapshot
                            : Object.keys(r.structured).map((key) => ({
                                  key,
                                  label: key,
                                  type: Array.isArray(r.structured[key]) ? 'string_array' : 'string',
                              }));
                    const kvRows = fields
                        .map((f) => {
                            const val = r.structured[f.key];
                            let valHtml = '';
                            if (f.type === 'string_array' || Array.isArray(val)) {
                                const arr = Array.isArray(val) ? val : val ? [val] : [];
                                valHtml = arr.length
                                    ? arr.map((item) => `<span class="bfa-chip">${escapeHtml(item)}</span>`).join('')
                                    : '<span style="color:#8c929c;">—</span>';
                            } else if (f.type === 'boolean' || typeof val === 'boolean') {
                                valHtml =
                                    val === null || val === undefined
                                        ? '<span style="color:#8c929c;">—</span>'
                                        : `<span class="bfa-badge ${val ? 'bfa-badge-ok' : 'bfa-badge-err'}">${val ? '是' : '否'}</span>`;
                            } else {
                                valHtml =
                                    val === null || val === undefined || val === ''
                                        ? '<span style="color:#8c929c;">—</span>'
                                        : escapeHtml(String(val));
                            }
                            return `<div class="bfa-kv-row"><div class="bfa-kv-key">${escapeHtml(f.label)}</div><div class="bfa-kv-val">${valHtml}</div></div>`;
                        })
                        .join('');
                    resultBodyHtml = `<div class="bfa-kv-list">${kvRows}</div>`;
                }
                return `
                    <div class="bfa-card">
                        <a class="bfa-card-title" href="${escapeHtml(r.url)}" target="_blank">${escapeHtml(r.title)}</a>
                        <div class="bfa-meta">
                            <span class="bfa-badge bfa-badge-ok">${escapeHtml(r.stopReason || '完成')}</span>
                            <span>${r.rounds} 批 / ${r.commentCount} 主评 / ${r.subReplyCount || 0} 楼中楼</span>
                            <button class="bfa-btn bfa-btn-sm bfa-rerun-btn" data-bvid="${escapeHtml(r.bvid)}" style="margin-left:auto;">重跑</button>
                        </div>
                        ${tagsHtml ? `<div class="bfa-meta">${tagsHtml}</div>` : ''}
                        ${r.reason ? `<div class="bfa-hint">判定理由：${escapeHtml(r.reason)}</div>` : ''}
                        ${resultBodyHtml}
                        <details class="bfa-details">
                            <summary>查看已抓取的纯文本评论（${r.commentCount} 条主评）</summary>
                            <pre>${escapeHtml(commentsPreview)}</pre>
                        </details>
                    </div>
                `;
            })
            .join('');

        pane.innerHTML = `
            <div class="bfa-section bfa-row" style="flex-wrap:wrap;">
                <button class="bfa-btn bfa-btn-primary" id="bfa-btn-summary">生成全局汇总报告</button>
                <button class="bfa-btn" id="bfa-btn-export-md">导出 Markdown</button>
                <button class="bfa-btn" id="bfa-btn-export-md-table">导出 MD 表格</button>
                <button class="bfa-btn" id="bfa-btn-export-json">导出结构化 JSON</button>
            </div>
            ${summaryHtml}
            ${cardsHtml}
        `;

        document.getElementById('bfa-btn-summary')?.addEventListener('click', generateGlobalSummary);
        document.getElementById('bfa-btn-export-md')?.addEventListener('click', () => {
            downloadFile(`bilibili-fav-analysis-${state.selectedMediaId}.md`, buildMarkdownExport(), 'text/markdown;charset=utf-8');
        });
        document.getElementById('bfa-btn-export-md-table')?.addEventListener('click', () => {
            downloadFile(`bilibili-fav-table-${state.selectedMediaId}.md`, buildMarkdownTable(records), 'text/markdown;charset=utf-8');
        });
        document.getElementById('bfa-btn-export-json')?.addEventListener('click', () => {
            const payload = buildStructuredJsonExport(records);
            downloadFile(`bilibili-fav-analysis-${state.selectedMediaId}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
        });
        pane.querySelectorAll('.bfa-rerun-btn').forEach((btn) => {
            btn.addEventListener('click', () => reanalyzeSingleVideo(btn.dataset.bvid));
        });
    }

    function renderSettingsPane() {
        const pane = document.getElementById('bfa-pane-settings');
        if (!pane) return;

        pane.innerHTML = `
            <div class="bfa-section">
                <label class="bfa-label">OpenAI API Base URL</label>
                <input type="text" class="bfa-input" id="bfa-set-baseurl" value="${escapeHtml(state.config.baseUrl)}" placeholder="https://api.openai.com/v1" />
                <div class="bfa-hint">支持任意 OpenAI 兼容接口（如 DeepSeek、OpenRouter、硅基流动、本地 Ollama 等）</div>
            </div>

            <div class="bfa-section">
                <label class="bfa-label">API Key</label>
                <input type="password" class="bfa-input" id="bfa-set-apikey" value="${escapeHtml(state.config.apiKey)}" placeholder="sk-..." />
            </div>

            <div class="bfa-section bfa-row">
                <div>
                    <label class="bfa-label">Model 名称</label>
                    <input type="text" class="bfa-input" id="bfa-set-model" value="${escapeHtml(state.config.model)}" placeholder="gpt-4o-mini" />
                </div>
                <div>
                    <label class="bfa-label">Temperature</label>
                    <input type="number" step="0.1" min="0" max="2" class="bfa-input" id="bfa-set-temp" value="${state.config.temperature}" />
                </div>
            </div>

            <div class="bfa-section">
                <label class="bfa-label">结构化输出协议（OpenAI response_format）</label>
                <select class="bfa-select" id="bfa-set-response-format">
                    <option value="auto" ${state.config.responseFormatMode === 'auto' ? 'selected' : ''}>自动适配（优先 json_schema，不支持时自动降级）</option>
                    <option value="json_schema" ${state.config.responseFormatMode === 'json_schema' ? 'selected' : ''}>json_schema（严格结构化，不支持时自动降级）</option>
                    <option value="json_object" ${state.config.responseFormatMode === 'json_object' ? 'selected' : ''}>json_object（通用 JSON 模式）</option>
                    <option value="none" ${state.config.responseFormatMode === 'none' ? 'selected' : ''}>仅 Prompt 约束（不传 response_format）</option>
                </select>
                <div class="bfa-hint">适配 OpenAI、DeepSeek、OpenRouter、硅基流动、Ollama 等不同接口对结构化输出的支持差异。</div>
            </div>

            <div class="bfa-section">
                <button class="bfa-btn" id="bfa-btn-test-llm">测试 Agent 连接</button>
                <span id="bfa-test-llm-msg" class="bfa-hint" style="margin-left:8px;"></span>
            </div>

            <hr style="border:none;border-top:1px solid #e3e5e7;margin:14px 0;" />

            <div class="bfa-section bfa-row">
                <div>
                    <label class="bfa-label">评论排序方式</label>
                    <select class="bfa-select" id="bfa-set-cmode">
                        <option value="3" ${Number(state.config.commentMode) === 3 ? 'selected' : ''}>按热度（推荐）</option>
                        <option value="2" ${Number(state.config.commentMode) === 2 ? 'selected' : ''}>按时间</option>
                    </select>
                </div>
                <div>
                    <label class="bfa-label">请求基础间隔 (ms)</label>
                    <input type="number" min="300" max="10000" step="100" class="bfa-input" id="bfa-set-delay" value="${state.config.requestDelayMs}" />
                </div>
            </div>

            <div class="bfa-section">
                <label class="bfa-checkbox-row">
                    <input type="checkbox" id="bfa-set-full-sub" ${state.config.fetchFullSubReplies ? 'checked' : ''} />
                    <span>展开拉取完整楼中楼（调用 /x/v2/reply/reply，请求数会增加）</span>
                </label>
                <div class="bfa-hint">关闭时仍会自动提取主评论接口自带的热门楼中楼预览（每条最多 3 条，0 额外请求）。</div>

                <label class="bfa-checkbox-row" style="margin-top:8px;">
                    <input type="checkbox" id="bfa-set-full-desc" ${state.config.fetchFullDesc ? 'checked' : ''} />
                    <span>调详情接口补全完整视频简介（/x/web-interface/view）</span>
                </label>
            </div>

            <div class="bfa-section">
                <label class="bfa-label">全局汇总 Prompt</label>
                <textarea class="bfa-textarea" id="bfa-set-summary-prompt">${escapeHtml(state.config.summaryPrompt)}</textarea>
            </div>

            <div class="bfa-section">
                <button class="bfa-btn bfa-btn-primary" id="bfa-btn-save-settings">保存设置</button>
            </div>
        `;

        document.getElementById('bfa-btn-save-settings')?.addEventListener('click', () => {
            state.config.baseUrl = document.getElementById('bfa-set-baseurl').value.trim();
            state.config.apiKey = document.getElementById('bfa-set-apikey').value.trim();
            state.config.model = document.getElementById('bfa-set-model').value.trim();
            state.config.temperature = Number(document.getElementById('bfa-set-temp').value) || 0.3;
            state.config.responseFormatMode = document.getElementById('bfa-set-response-format').value || 'auto';
            state.config.commentMode = Number(document.getElementById('bfa-set-cmode').value) || 3;
            state.config.requestDelayMs = Math.max(300, Number(document.getElementById('bfa-set-delay').value) || 1200);
            state.config.fetchFullSubReplies = document.getElementById('bfa-set-full-sub').checked;
            state.config.fetchFullDesc = document.getElementById('bfa-set-full-desc').checked;
            state.config.summaryPrompt = document.getElementById('bfa-set-summary-prompt').value.trim();
            state.llmFormatSupport = {};
            saveConfig();
            addLog('设置已保存', 'success');
            alert('设置已保存！');
        });

        document.getElementById('bfa-btn-test-llm')?.addEventListener('click', async () => {
            // 先临时同步输入框的值方便测试
            state.config.baseUrl = document.getElementById('bfa-set-baseurl').value.trim();
            state.config.apiKey = document.getElementById('bfa-set-apikey').value.trim();
            state.config.model = document.getElementById('bfa-set-model').value.trim();
            saveConfig();

            const msgEl = document.getElementById('bfa-test-llm-msg');
            if (msgEl) msgEl.textContent = '测试中...';
            try {
                const reply = await callOpenAiChat([
                    { role: 'user', content: '请只回复 OK' },
                ]);
                if (msgEl) msgEl.textContent = `连接成功！回复：${reply.slice(0, 30)}`;
            } catch (err) {
                if (msgEl) msgEl.textContent = `失败：${err.message}`;
            }
        });
    }

    // =========================================================================
    // 9. Bootstrap
    // =========================================================================
    function init() {
        injectStyles();
        createUI();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
