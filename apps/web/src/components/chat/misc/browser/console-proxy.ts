/**
 * Inject a console proxy into the iframe window that forwards
 * console.log/warn/error/info to the parent via postMessage.
 *
 * 网络部分上报**结构化**数据（`oaw-network`），而不是像早期那样只发一行
 * 文本。原因：面板需要支持"复制请求参数""复制响应数据""复制为 cURL"，
 * 光有 `METHOD URL` 一行是做不到的。同一次请求分三段（request →
 * response → body）上报，宿主按 `networkId` 归并成一条记录。
 *
 * 三条硬约束：
 *  1. **不能影响被观测页面**：所有钩子各自 try-catch，响应体用 `clone()`
 *     读取以免消费掉调用方的流，异常一律吞掉。
 *  2. **不能泄漏凭据**：`authorization` / `cookie` / `x-api-key` 等请求头
 *     一律脱敏成 `***` 再上报——控制台内容可能被用户复制粘贴到别处。
 *  3. **不能撑爆内存**：请求/响应体各截断到 8KB，并标记 truncated。
 */
/**
 * 生成注入到 iframe 的代理脚本。
 *
 * 抽成纯函数只为一件事：**让「劫持了哪些 API」可被测试断言**。脚本要跑在被观测页面的
 * window 里，node 环境无法执行它；而漏加一个 API（比如忘了 `console.table`）在运行时
 * 表现为「这条日志就是不出现」，没有任何报错、没有任何控制台警告。用清单式断言把覆盖面
 * 钉住，是这类字符串注入唯一可自动化的一部分。
 *
 * 行为级验证仍需真实浏览器（见 `harness/` 与 `docs/browser-preview.md`）。
 */
export function buildConsoleProxyScript(): string {
  return `
      (function() {
        // 防御策略:每段独立 try-catch,任何一段失败都不影响其他;
        // 不覆盖 history.pushState/replaceState(很多 userscript 也猴补丁这俩,
        // 重复 wrap 会破坏链式调用),改用 location 轮询。
        var marker = '__OAW_PROXY_INSTALLED__';
        if (window[marker]) return;
        try { Object.defineProperty(window, marker, { value: true, configurable: false }); }
        catch(e) { window[marker] = true; }

        // ── console 代理 ────────────────────────────────────────────
        // 覆盖 DevTools 里用户真正会用的那些方法。漏掉一个的表现是「这条日志
        // 就是不出现」，没有任何报错——所以宁可多接，也不要让用户怀疑工具。
        try {
          var origConsole = {
            log: console.log,
            info: console.info,
            warn: console.warn,
            error: console.error,
            debug: console.debug,
            table: console.table,
            trace: console.trace,
            dir: console.dir,
            group: console.group,
            groupCollapsed: console.groupCollapsed,
            groupEnd: console.groupEnd,
            assert: console.assert,
            count: console.count,
            countReset: console.countReset,
            time: console.time,
            timeEnd: console.timeEnd,
            timeLog: console.timeLog
          };

          function stringify(args) {
            return Array.from(args).map(function(a) {
              if (a === null) return 'null';
              if (a === undefined) return 'undefined';
              if (typeof a === 'object') {
                try { return JSON.stringify(a, null, 2); } catch(e) { return String(a); }
              }
              return String(a);
            }).join(' ');
          }

          /**
           * 分组缩进。group 之后的所有输出缩进两格，groupEnd 收回。
           *
           * 深度上限 8 层：页面里写出递归 group（忘了 groupEnd）时不至于把单条日志
           * 撑成几百个空格，也不会让 indented() 变成 O(深度) 的字符串拼接热点。
           */
          var groupDepth = 0;
          var GROUP_INDENT = '  ';
          var GROUP_DEPTH_LIMIT = 8;
          function indented(text) {
            if (groupDepth <= 0) return text;
            var prefix = '';
            var depth = groupDepth < GROUP_DEPTH_LIMIT ? groupDepth : GROUP_DEPTH_LIMIT;
            for (var i = 0; i < depth; i++) prefix += GROUP_INDENT;
            return prefix + text;
          }

          function emit(level, message) {
            try {
              parent.postMessage(
                { type: 'oaw-console', level: level, message: indented(message) },
                '*'
              );
            } catch(e) {}
          }

          // 基础五档
          ['log','info','warn','error','debug'].forEach(function(level) {
            var orig = origConsole[level];
            console[level] = function() {
              try { orig.apply(console, arguments); } catch(e) {}
              emit(level, stringify(arguments));
            };
          });

          /**
           * console.table：按 DevTools 的「(index) + 列名」TSV 口径输出。
           *
           * 不用 JSON —— 表格的价值就是「一行一个对象、列对齐」，摊平成嵌套 JSON
           * 反而看不出哪一列是什么。列名取所有行的并集（首见顺序），与 DevTools 一致。
           */
          function stringifyTable(data, columns) {
            try {
              if (data === null || data === undefined) return String(data);
              var rows;
              if (Array.isArray(data)) {
                rows = data;
              } else if (typeof data === 'object') {
                rows = [];
                for (var key in data) {
                  if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
                  rows.push(data[key]);
                }
              } else {
                return String(data);
              }
              if (rows.length === 0) return '(empty table)';

              var cols = [];
              if (Array.isArray(columns) && columns.length > 0) {
                for (var c = 0; c < columns.length; c++) cols.push(String(columns[c]));
              } else {
                var seen = {};
                for (var r = 0; r < rows.length; r++) {
                  var row = rows[r];
                  if (row === null || typeof row !== 'object') continue;
                  for (var name in row) {
                    if (!Object.prototype.hasOwnProperty.call(row, name)) continue;
                    if (seen[name]) continue;
                    seen[name] = true;
                    cols.push(name);
                  }
                }
              }
              if (cols.length === 0) return '(index) ' + rows.length + ' items';

              var lines = ['(index)\\t' + cols.join('\\t')];
              for (var i = 0; i < rows.length; i++) {
                var item = rows[i];
                var cells = [String(i)];
                for (var j = 0; j < cols.length; j++) {
                  var value;
                  try {
                    value = item === null || item === undefined ? undefined : item[cols[j]];
                  } catch(e) {
                    // getter 抛错不该让整张表消失
                    value = '[getter threw]';
                  }
                  cells.push(value === undefined ? '' : String(value));
                }
                lines.push(cells.join('\\t'));
              }
              return lines.join('\\n');
            } catch(e) {
              return '[table]';
            }
          }

          console.table = function(data, columns) {
            try { origConsole.table.apply(console, arguments); } catch(e) {}
            emit('log', stringifyTable(data, columns));
          };

          /**
           * console.trace：正文之后附调用栈。
           *
           * 栈取自 new Error().stack，首行是 Error 本身（去掉以免与正文混淆），
           * 只留前 10 帧 —— 注入脚本拿不到 source map，长栈对用户没有额外价值，
           * 反而把一条日志撑成几十行。
           */
          console.trace = function() {
            try { origConsole.trace.apply(console, arguments); } catch(e) {}
            var text = stringify(arguments);
            var stack = '';
            try {
              var raw = new Error().stack || '';
              var frames = raw.split('\\n');
              if (frames.length > 1) {
                stack = frames.slice(1, 11).join('\\n');
              }
            } catch(e) {}
            emit('log', 'Trace:' + (text ? ' ' + text : '') + (stack ? '\\n' + stack : ''));
          };

          // console.dir：与 log 同口径（对象走 JSON）。单独接是因为它默认不在
          // 上面那五档里，不接就完全不显示。
          console.dir = function() {
            try { origConsole.dir.apply(console, arguments); } catch(e) {}
            emit('log', stringify(arguments));
          };

          // 分组：开组时把组名当一条日志，其后的输出缩进
          console.group = function() {
            try { origConsole.group.apply(console, arguments); } catch(e) {}
            var label = stringify(arguments);
            if (label) emit('log', label);
            if (groupDepth < GROUP_DEPTH_LIMIT) groupDepth += 1;
          };
          console.groupCollapsed = function() {
            try { origConsole.groupCollapsed.apply(console, arguments); } catch(e) {}
            var label = stringify(arguments);
            if (label) emit('log', label);
            if (groupDepth < GROUP_DEPTH_LIMIT) groupDepth += 1;
          };
          console.groupEnd = function() {
            try { origConsole.groupEnd.apply(console, arguments); } catch(e) {}
            if (groupDepth > 0) groupDepth -= 1;
          };

          /**
           * assert：只在断言失败时输出，且必须是 error 级。
           *
           * 成功时静默是 assert 的语义 —— 每次都发一条「通过了」会让面板被淹没，
           * 而那正是用户开 assert 想避免的噪声。
           */
          console.assert = function(condition) {
            try { origConsole.assert.apply(console, arguments); } catch(e) {}
            if (condition) return;
            var rest = Array.prototype.slice.call(arguments, 1);
            emit('error', 'Assertion failed' + (rest.length > 0 ? ': ' + stringify(rest) : ''));
          };

          // count / countReset：标签缺省为 'default'，与 DevTools 一致
          var counters = {};
          function counterKey(label) {
            return label === undefined ? 'default' : String(label);
          }
          console.count = function(label) {
            try { origConsole.count.apply(console, arguments); } catch(e) {}
            var key = counterKey(label);
            counters[key] = (counters[key] || 0) + 1;
            emit('log', key + ': ' + counters[key]);
          };
          console.countReset = function(label) {
            try { origConsole.countReset.apply(console, arguments); } catch(e) {}
            counters[counterKey(label)] = 0;
          };

          // time / timeLog / timeEnd：未 start 就 end 时静默（DevTools 也只警告）
          var timers = {};
          console.time = function(label) {
            try { origConsole.time.apply(console, arguments); } catch(e) {}
            timers[counterKey(label)] = Date.now();
          };
          console.timeLog = function(label) {
            try { origConsole.timeLog.apply(console, arguments); } catch(e) {}
            var key = counterKey(label);
            var startedAt = timers[key];
            if (startedAt === undefined) return;
            var rest = Array.prototype.slice.call(arguments, 1);
            emit(
              'log',
              key + ': ' + (Date.now() - startedAt) + 'ms' +
                (rest.length > 0 ? ' ' + stringify(rest) : '')
            );
          };
          console.timeEnd = function(label) {
            try { origConsole.timeEnd.apply(console, arguments); } catch(e) {}
            var key = counterKey(label);
            var startedAt = timers[key];
            if (startedAt === undefined) return;
            var elapsed = Date.now() - startedAt;
            delete timers[key];
            emit('log', key + ': ' + elapsed + 'ms');
          };
        } catch(e) {}

        // ── 错误捕获(addEventListener 而非 onerror,避免覆盖现有 handler)──
        try {
          window.addEventListener('error', function(e) {
            try {
              parent.postMessage({
                type: 'oaw-error',
                message: String(e && e.message || 'Error'),
                filename: (e && e.filename) || '',
                lineno: (e && e.lineno) || 0
              }, '*');
            } catch(_) {}
          });
          window.addEventListener('unhandledrejection', function(e) {
            try {
              parent.postMessage({
                type: 'oaw-error',
                message: 'Unhandled Promise Rejection: ' + (e && e.reason ? String(e.reason.message || e.reason) : 'unknown'),
                filename: '',
                lineno: 0
              }, '*');
            } catch(_) {}
          });
        } catch(e) {}

        // ── 导航监听：History API 同步通知，轮询仅兜底标题变化 ──
        try {
          var lastHref = location.href;
          var lastTitle = document.title;
          function notify(reason) {
            try {
              var href = location.href;
              var title = document.title || '';
              if (href === lastHref && title === lastTitle) return;
              lastHref = href;
              lastTitle = title;
              parent.postMessage({
                type: 'oaw-navigate',
                url: href,
                title: title,
                reason: reason || 'change'
              }, '*');
            } catch(e) {}
          }
          ['pushState', 'replaceState'].forEach(function(method) {
            try {
              var original = history[method];
              history[method] = function() {
                var result = original.apply(this, arguments);
                notify(method);
                return result;
              };
            } catch(e) {}
          });
          setInterval(function() {
            if (location.href !== lastHref || document.title !== lastTitle) notify('poll');
          }, 500);
          window.addEventListener('popstate', function() { notify('popstate'); });
          window.addEventListener('hashchange', function() { notify('hashchange'); });
          // 把页面的新窗口导航接回宿主标签栏，避免弹出窗口脱离内置浏览器状态。
          window.addEventListener('click', function(event) {
            var target = event && event.target;
            while (target && target !== document && String(target.tagName || '').toLowerCase() !== 'a') {
              target = target.parentNode;
            }
            if (!target || String(target.tagName || '').toLowerCase() !== 'a') return;
            var anchor = target;
            if (anchor.target !== '_blank' || !anchor.href) return;
            event.preventDefault();
            parent.postMessage({ type: 'oaw-open-tab', url: anchor.href }, '*');
          }, true);
          try {
            var originalOpen = window.open;
            window.open = function(url) {
              if (url) parent.postMessage({ type: 'oaw-open-tab', url: String(url) }, '*');
              return null;
            };
            window.open.__oawOriginal = originalOpen;
          } catch(e) {}
          // 初次:发送一次让 parent 知道真正的 location
          setTimeout(function() {
            try {
              parent.postMessage({
                type: 'oaw-navigate',
                url: location.href,
                title: document.title || '',
                reason: 'load'
              }, '*');
              lastHref = location.href;
              lastTitle = document.title;
            } catch(e) {}
          }, 0);
        } catch(e) {}

        // ── 网络上报工具 ────────────────────────────────────────────
        var MAX_BODY_CHARS = 8192;
        // clone().text() 会把**整个**响应读进内存再截断。对几百 KB 以上的
        // 响应来说这个代价不值得，因此先看 content-length 再决定要不要读。
        var MAX_BODY_READ_CHARS = 262144;
        var BODY_SKIPPED_HINT = '[响应体过大(>256KB),已跳过捕获]';
        var SENSITIVE_HEADERS = ['authorization','cookie','set-cookie','proxy-authorization','x-api-key','x-auth-token'];
        var reqSeq = 0;

        function isSensitiveHeader(name) {
          var lower = String(name || '').toLowerCase();
          for (var i = 0; i < SENSITIVE_HEADERS.length; i++) {
            if (lower === SENSITIVE_HEADERS[i]) return true;
          }
          return false;
        }

        function headerValue(name, value) {
          return isSensitiveHeader(name) ? '***' : String(value);
        }

        function headersToObject(headers) {
          var out = {};
          try {
            if (!headers) return out;
            if (typeof Headers === 'function' && headers instanceof Headers) {
              headers.forEach(function(v, k) { out[k] = headerValue(k, v); });
              return out;
            }
            if (Array.isArray(headers)) {
              for (var i = 0; i < headers.length; i++) {
                var pair = headers[i];
                if (pair && pair.length >= 2) {
                  var key = String(pair[0]);
                  out[key] = headerValue(key, pair[1]);
                }
              }
              return out;
            }
            if (typeof headers === 'object') {
              for (var name in headers) {
                if (!Object.prototype.hasOwnProperty.call(headers, name)) continue;
                out[name] = headerValue(name, headers[name]);
              }
            }
          } catch(e) {}
          return out;
        }

        function bodyToString(body) {
          if (body === null || body === undefined) return '';
          try {
            if (typeof body === 'string') return body;
            if (typeof URLSearchParams === 'function' && body instanceof URLSearchParams) return body.toString();
            if (typeof FormData === 'function' && body instanceof FormData) {
              var parts = [];
              try {
                body.forEach(function(v, k) { parts.push(k + '=' + (typeof v === 'string' ? v : '[File]')); });
              } catch(e) {}
              return parts.join('&');
            }
            if (typeof Blob === 'function' && body instanceof Blob) return '[Blob ' + body.size + ' bytes]';
            if (typeof ArrayBuffer === 'function' && body instanceof ArrayBuffer) return '[ArrayBuffer ' + body.byteLength + ' bytes]';
            if (typeof ArrayBuffer === 'function' && ArrayBuffer.isView && ArrayBuffer.isView(body)) {
              var typeName = (body.constructor && body.constructor.name) || 'TypedArray';
              return '[' + typeName + ' ' + body.byteLength + ' bytes]';
            }
            return JSON.stringify(body);
          } catch(e) {
            try { return String(body); } catch(_) { return ''; }
          }
        }

        function truncateBody(value) {
          var text = typeof value === 'string' ? value : '';
          if (text.length <= MAX_BODY_CHARS) return { text: text, truncated: false };
          return { text: text.slice(0, MAX_BODY_CHARS), truncated: true };
        }

        function nextNetworkId() {
          reqSeq += 1;
          return 'net-' + reqSeq + '-' + Date.now();
        }

        function postNetwork(payload) {
          try {
            payload.type = 'oaw-network';
            parent.postMessage(payload, '*');
          } catch(e) {}
        }

        /** 只对文本类响应读体;SSE 等流式响应跳过,否则会一直挂着。 */
        function isTextualContentType(ct) {
          if (!ct) return true;
          if (ct.indexOf('text/event-stream') === 0) return false;
          if (ct.indexOf('text/') === 0) return true;
          return ct.indexOf('application/json') >= 0 ||
            ct.indexOf('+json') >= 0 ||
            ct.indexOf('application/xml') >= 0 ||
            ct.indexOf('application/javascript') >= 0 ||
            ct.indexOf('application/x-www-form-urlencoded') >= 0;
        }

        function contentTypeOf(headers) {
          try {
            if (headers && typeof headers.get === 'function') {
              var value = headers.get('content-type');
              return value ? String(value).toLowerCase() : '';
            }
          } catch(e) {}
          return '';
        }

        /** content-length 超过阈值时不读体,避免为了展示 8KB 而复制整个响应。 */
        function isBodyTooLargeToRead(headers) {
          try {
            if (headers && typeof headers.get === 'function') {
              var raw = headers.get('content-length');
              var length = parseInt(raw || '', 10);
              if (!isNaN(length) && length > MAX_BODY_READ_CHARS) return true;
            }
          } catch(e) {}
          return false;
        }

        // ── fetch 钩子(检测是否已被其他扩展 wrap) ──────────────────
        try {
          var origFetch = window.fetch;
          if (typeof origFetch === 'function' && !origFetch.__oawWrapped) {
            var newFetch = function() {
              var args = Array.prototype.slice.call(arguments);
              var input = args[0];
              var init = args[1] || {};
              var method = (init.method || (input && input.method) || 'GET').toUpperCase();
              var url = typeof input === 'string' ? input : (input && input.url) || String(input);
              var startedAt = Date.now();
              var networkId = nextNetworkId();
              var requestBody = truncateBody(bodyToString(init.body));

              postNetwork({
                networkId: networkId,
                source: 'fetch',
                method: method,
                url: url,
                requestHeaders: headersToObject(init.headers),
                requestBody: requestBody.text,
                requestBodyTruncated: requestBody.truncated
              });

              return origFetch.apply(this, args).then(function(res) {
                var durationMs = Date.now() - startedAt;
                postNetwork({
                  networkId: networkId,
                  source: 'fetch',
                  method: method,
                  url: url,
                  status: res.status,
                  statusText: res.statusText || '',
                  ok: !!res.ok,
                  durationMs: durationMs,
                  responseHeaders: headersToObject(res.headers)
                });

                try {
                  if (isTextualContentType(contentTypeOf(res.headers)) && typeof res.clone === 'function') {
                    if (isBodyTooLargeToRead(res.headers)) {
                      postNetwork({
                        networkId: networkId,
                        source: 'fetch',
                        method: method,
                        url: url,
                        responseBody: BODY_SKIPPED_HINT
                      });
                    } else {
                      res.clone().text().then(function(text) {
                        var responseBody = truncateBody(text);
                        postNetwork({
                          networkId: networkId,
                          source: 'fetch',
                          method: method,
                          url: url,
                          responseBody: responseBody.text,
                          responseBodyTruncated: responseBody.truncated
                        });
                      }, function() {});
                    }
                  }
                } catch(e) {}

                return res;
              }, function(err) {
                var durationMs = Date.now() - startedAt;
                postNetwork({
                  networkId: networkId,
                  source: 'fetch',
                  method: method,
                  url: url,
                  durationMs: durationMs,
                  errorMessage: String((err && err.message) || err || 'network error')
                });
                throw err;
              });
            };
            try { newFetch.__oawWrapped = true; } catch(e) {}
            window.fetch = newFetch;
          }
        } catch(e) {}

        // ── XHR 钩子 ────────────────────────────────────────────────
        try {
          if (typeof window.XMLHttpRequest === 'function') {
            var OrigXHR = window.XMLHttpRequest;
            var origOpen = OrigXHR.prototype.open;
            var origSetRequestHeader = OrigXHR.prototype.setRequestHeader;
            var origSend = OrigXHR.prototype.send;

            if (typeof origOpen === 'function' && !origOpen.__oawWrapped) {
              var newOpen = function(method, url) {
                this.__oawMethod = method;
                this.__oawUrl = url;
                return origOpen.apply(this, arguments);
              };
              try { newOpen.__oawWrapped = true; } catch(e) {}
              OrigXHR.prototype.open = newOpen;
            }

            if (typeof origSetRequestHeader === 'function' && !origSetRequestHeader.__oawWrapped) {
              var newSetRequestHeader = function(name, value) {
                try {
                  if (!this.__oawReqHeaders) this.__oawReqHeaders = {};
                  this.__oawReqHeaders[String(name)] = headerValue(name, value);
                } catch(e) {}
                return origSetRequestHeader.apply(this, arguments);
              };
              try { newSetRequestHeader.__oawWrapped = true; } catch(e) {}
              OrigXHR.prototype.setRequestHeader = newSetRequestHeader;
            }

            if (typeof origSend === 'function' && !origSend.__oawWrapped) {
              var newSend = function(body) {
                var self = this;
                var startedAt = Date.now();
                var method = (self.__oawMethod || 'GET').toUpperCase();
                var url = String(self.__oawUrl || '');
                var networkId = nextNetworkId();
                var requestBody = truncateBody(bodyToString(body));

                postNetwork({
                  networkId: networkId,
                  source: 'xhr',
                  method: method,
                  url: url,
                  requestHeaders: headersToObject(self.__oawReqHeaders),
                  requestBody: requestBody.text,
                  requestBodyTruncated: requestBody.truncated
                });

                try {
                  self.addEventListener('loadend', function() {
                    var status = self.status || 0;
                    var payload = {
                      networkId: networkId,
                      source: 'xhr',
                      method: method,
                      url: url,
                      status: status,
                      statusText: self.statusText || '',
                      ok: status >= 200 && status < 300,
                      durationMs: Date.now() - startedAt
                    };
                    try {
                      var responseType = self.responseType;
                      if (!responseType || responseType === 'text') {
                        var text = truncateBody(self.responseText);
                        payload.responseBody = text.text;
                        payload.responseBodyTruncated = text.truncated;
                      }
                    } catch(e) {}
                    postNetwork(payload);
                  });
                } catch(e) {}

                return origSend.apply(this, arguments);
              };
              try { newSend.__oawWrapped = true; } catch(e) {}
              OrigXHR.prototype.send = newSend;
            }
          }
        } catch(e) {}

        /**
         * ── WebSocket 钩子 ──────────────────────────────────────────
         *
         * **只上报连接生命周期（open / close / error），不上报 message。**
         *
         * 这不是偷懒：WS 本来就是流式高频，一个聊天类页面每秒几十条消息，逐条
         * 塞进网络面板会直接把它打死（面板是"列表 + 归并"模型，不是日志流）。
         * 而用户真正需要从面板里回答的问题是「为什么没数据」—— 那 99% 是连接
         * 没建立或中途断了。消息内容属于另一个功能（需要 UI 支持展开流），
         * 不该用半成品的形式塞进来。
         */
        try {
          if (typeof window.WebSocket === 'function') {
            var OrigWS = window.WebSocket;
            var WrappedWS = function(url, protocols) {
              var socket = protocols === undefined
                ? new OrigWS(url)
                : new OrigWS(url, protocols);
              var networkId = nextNetworkId();
              var startedAt = Date.now();
              var targetUrl = String(url);
              try {
                socket.addEventListener('open', function() {
                  postNetwork({
                    networkId: networkId,
                    source: 'websocket',
                    method: 'WS',
                    url: targetUrl,
                    status: 101,
                    statusText: 'Switching Protocols',
                    ok: true,
                    durationMs: Date.now() - startedAt
                  });
                });
                socket.addEventListener('error', function() {
                  postNetwork({
                    networkId: networkId,
                    source: 'websocket',
                    method: 'WS',
                    url: targetUrl,
                    durationMs: Date.now() - startedAt,
                    errorMessage: 'WebSocket error'
                  });
                });
                socket.addEventListener('close', function(event) {
                  var payload = {
                    networkId: networkId,
                    source: 'websocket',
                    method: 'WS',
                    url: targetUrl,
                    statusText: (event && event.reason) || 'Closed',
                    durationMs: Date.now() - startedAt
                  };
                  // 不用对象展开（spread）：本脚本整体是 ES5 写法，注入到页面后一旦
                  // 出现语法错误，**整个 IIFE 都不会执行**，连 console 代理一起失效。
                  var code = event && typeof event.code === 'number' ? event.code : undefined;
                  if (code !== undefined) payload.status = code;
                  postNetwork(payload);
                });
              } catch(e) {}
              return socket;
            };
            // 原型共享：socket instanceof WebSocket 必须仍然成立，否则页面里
            // 那些 if (x instanceof WebSocket) 的分支会全部走错。
            WrappedWS.prototype = OrigWS.prototype;
            ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function(key) {
              try { WrappedWS[key] = OrigWS[key]; } catch(e) {}
            });
            window.WebSocket = WrappedWS;
          }
        } catch(e) {}

        /**
         * ── EventSource 钩子 ────────────────────────────────────────
         *
         * 与 WebSocket 同一口径：只上报 open / error，不逐条上报 message。
         * SSE 的 error 事件语义特殊 —— 浏览器会自动重连，因此它同时代表
         * 「连接失败」与「正在重连」，这里如实标注而不擅自判定为失败。
         */
        try {
          if (typeof window.EventSource === 'function') {
            var OrigES = window.EventSource;
            var WrappedES = function(url, config) {
              var source = config === undefined ? new OrigES(url) : new OrigES(url, config);
              var networkId = nextNetworkId();
              var startedAt = Date.now();
              var targetUrl = String(url);
              try {
                source.addEventListener('open', function() {
                  postNetwork({
                    networkId: networkId,
                    source: 'eventsource',
                    method: 'SSE',
                    url: targetUrl,
                    status: 200,
                    statusText: 'OK',
                    ok: true,
                    durationMs: Date.now() - startedAt
                  });
                });
                source.addEventListener('error', function() {
                  postNetwork({
                    networkId: networkId,
                    source: 'eventsource',
                    method: 'SSE',
                    url: targetUrl,
                    durationMs: Date.now() - startedAt,
                    errorMessage: 'EventSource error (浏览器会自动重连)'
                  });
                });
              } catch(e) {}
              return source;
            };
            WrappedES.prototype = OrigES.prototype;
            ['CONNECTING', 'OPEN', 'CLOSED'].forEach(function(key) {
              try { WrappedES[key] = OrigES[key]; } catch(e) {}
            });
            window.EventSource = WrappedES;
          }
        } catch(e) {}

        /**
         * ── navigator.sendBeacon 钩子 ───────────────────────────────
         *
         * 埋点 / 页面卸载上报的常用通道，也是最容易"看起来没发出去"的一条：
         * 它没有响应、不返回 Promise，失败时只有布尔 false。面板里能看到
         * 请求本身，就已经解决了大部分排查需求。
         *
         * 属性可能是只读的（部分浏览器），失败就静默跳过 —— 观测手段不该
         * 因为装不上而影响页面。
         */
        try {
          if (navigator && typeof navigator.sendBeacon === 'function') {
            var origSendBeacon = navigator.sendBeacon;
            var newSendBeacon = function(url, data) {
              try {
                var body = truncateBody(bodyToString(data));
                postNetwork({
                  networkId: nextNetworkId(),
                  source: 'beacon',
                  method: 'POST',
                  url: String(url),
                  requestBody: body.text,
                  requestBodyTruncated: body.truncated
                });
              } catch(e) {}
              return origSendBeacon.apply(navigator, arguments);
            };
            try { newSendBeacon.__oawWrapped = true; } catch(e) {}
            navigator.sendBeacon = newSendBeacon;
          }
        } catch(e) {}
      })();
    `;
}

/**
 * 把代理脚本注入 iframe 的文档。
 *
 * 跨域时 `contentWindow.document` 会抛 `SecurityError` —— 这是浏览器同源策略的硬限制，
 * 调用方据此回退（见 `browser-content-area.tsx` 的 `injectConsoleProxyOnce`）。
 */
export function injectConsoleProxy(iframeWindow: Window): void {
  try {
    const script = iframeWindow.document.createElement('script');
    script.textContent = buildConsoleProxyScript();
    iframeWindow.document.head.appendChild(script);
  } catch {
    // Cross-origin — can't inject
  }
}
