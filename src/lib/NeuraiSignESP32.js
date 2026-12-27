var NeuraiSignESP32Bundle = (function () {
    'use strict';

    const MAX_MONEY = 2100000000000000000n;
    const SCALE = 100000000n;
    /** Reject numbers whose original low bits may already have been lost. */
    function toRawAmount(value, label = 'amount') {
        let raw;
        if (typeof value === 'bigint')
            raw = value;
        else if (typeof value === 'number' && Number.isSafeInteger(value))
            raw = BigInt(value);
        else if (typeof value === 'string' && /^\d{1,19}$/.test(value))
            raw = BigInt(value);
        else
            throw new Error(`${label}: expected bigint, integer text or a safe integer number`);
        if (raw < 0n || raw > MAX_MONEY)
            throw new Error(`${label}: outside Neurai monetary range`);
        return raw;
    }
    /** JSON compatibility: numeric safe integers, decimal integer text otherwise. */
    function rawAmountForDevice(value) {
        const raw = toRawAmount(value);
        return raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : raw.toString();
    }
    function decimalRatio(value, label) {
        if (typeof value !== 'string' && typeof value !== 'number')
            throw new Error(`${label}: expected decimal text or number`);
        if (typeof value === 'number' && (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER)) {
            throw new Error(`${label}: expected a finite non-negative safe number`);
        }
        const text = String(value);
        if (text.length > 100)
            throw new Error(`${label}: decimal text is too long`);
        const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
        if (!match)
            throw new Error(`${label}: invalid non-negative decimal`);
        const exponent = Number(match[3] ?? 0);
        if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100)
            throw new Error(`${label}: exponent is out of range`);
        const fraction = match[2] ?? '';
        const shift = exponent - fraction.length;
        const digits = BigInt(match[1] + fraction);
        return shift >= 0 ? [digits * 10n ** BigInt(shift), 1n] : [digits, 10n ** BigInt(-shift)];
    }
    /** Round a fractional sat/byte fee upward once, using integer arithmetic. */
    function estimateFee(size, rate) {
        if (!Number.isSafeInteger(size) || size < 0)
            throw new Error('Invalid transaction size');
        const [numerator, denominator] = decimalRatio(rate, 'feeRate');
        return toRawAmount((BigInt(size) * numerator + denominator - 1n) / denominator, 'fee');
    }
    /** Validate display units; keep caller-provided plain decimal text unchanged. */
    function formatDisplayAmount(value) {
        if (typeof value === 'string' && !/^\d+(?:\.\d{1,8})?$/.test(value)) {
            throw new Error('Display amount must be plain decimal text with at most eight decimals');
        }
        const [numerator, denominator] = decimalRatio(value, 'display amount');
        if (numerator * SCALE % denominator !== 0n)
            throw new Error('Display amount exceeds eight decimals');
        const raw = toRawAmount(numerator * SCALE / denominator, 'display amount');
        if (typeof value === 'number' && raw > BigInt(Number.MAX_SAFE_INTEGER) && !Number.isSafeInteger(value)) {
            throw new Error('Large fractional display amounts must be supplied as decimal text');
        }
        if (typeof value === 'string')
            return value;
        return `${raw / SCALE}.${(raw % SCALE).toString().padStart(8, '0')}`;
    }

    function buildAssetTransferDisplayMetadata(options) {
        return {
            kind: "asset_transfer",
            assetName: options.assetName,
            assetAmount: formatDisplayAmount(options.assetAmount),
            destinationAddress: options.destinationAddress,
            destinationCount: options.destinationCount ?? 1,
            changeAddress: options.changeAddress,
            changeCount: options.changeCount ?? 0,
            inputAddresses: options.inputAddresses ?? [],
            feeAmount: options.feeAmount === undefined ? undefined : formatDisplayAmount(options.feeAmount),
            baseCurrency: options.baseCurrency ?? "XNA",
        };
    }
    /** Validate display data even when callers bypass the convenience builder. */
    function normalizeSigningDisplay(display) {
        return {
            ...display,
            assetAmount: formatDisplayAmount(display.assetAmount),
            ...(display.feeAmount === undefined ? {} : { feeAmount: formatDisplayAmount(display.feeAmount) }),
        };
    }

    /** Capabilities a NeuraiHW firmware must advertise for DePIN messaging. */
    const DEPIN_REQUIRED_CAPABILITIES = [
        "depin_identity",
        "depin_session_key",
        "depin_rpc_v6",
        "depin_message_v3",
        "depin_bulk_decrypt_b64",
    ];
    /** Capabilities a NeuraiHW firmware must advertise for the DePIN PQ mode. */
    const DEPIN_PQ_REQUIRED_CAPABILITIES = ["depin_identity", "depin_session_key", "depin_pq_v1"];
    class DepinDeviceError extends Error {
        constructor(code, message, options) {
            super(message);
            this.name = "DepinDeviceError";
            this.code = code;
            if (options?.cause !== undefined)
                this.cause = options.cause;
        }
    }

    /**
     * Transport-agnostic NeuraiHW protocol layer.
     *
     * `SerialProtocol` implements the full NeuraiHW JSON command/response protocol
     * — the chunked-write firmware workaround, line buffering, JSON parsing, the
     * response queue and the various timeout strategies — on top of a byte-level
     * {@link IByteChannel}. This is the shared logic behind every transport: the
     * Web Serial `SerialConnection` and the React Native USB channel both reuse it,
     * so the platform-specific code only has to move raw bytes.
     *
     * If you build your own channel, you do NOT need to replicate the 256-byte /
     * 8 ms chunked writes — that lives here and applies to every channel.
     */
    class SerialProtocol {
        constructor(channel) {
            this.responseQueue = [];
            this.decoder = new TextDecoder();
            this.encoder = new TextEncoder();
            this.buffer = "";
            this.opened = false;
            this.channel = channel;
            this.channel.onData((chunk) => this.handleBytes(chunk));
        }
        get connected() {
            return this.opened && this.channel.isOpen;
        }
        async open() {
            await this.channel.open();
            this.opened = true;
            // The device emits several plain-text boot lines before the first JSON
            // message; wait for it to settle, then drop anything buffered so far.
            await this.delay(1200);
            this.responseQueue = [];
            this.buffer = "";
        }
        async close() {
            this.opened = false;
            await this.channel.close();
            this.responseQueue = [];
            this.buffer = "";
        }
        async sendCommand(command, timeoutMs = 65000) {
            await this.writeCommand(command, timeoutMs);
            const response = await this.waitForResponse(timeoutMs);
            if (!response) {
                throw new Error("Device response timeout");
            }
            return response;
        }
        async sendCommandFinal(command, timeoutMs = 65000) {
            await this.writeCommand(command, timeoutMs);
            const startTime = Date.now();
            while (Date.now() - startTime < timeoutMs) {
                const response = await this.waitForResponse(timeoutMs - (Date.now() - startTime));
                if (!response) {
                    throw new Error("Device response timeout");
                }
                if (response.status === "processing") {
                    continue;
                }
                return response;
            }
            throw new Error("Device response timeout");
        }
        /**
         * Like {@link sendCommandFinal}, but the timeout window is reset on every
         * `processing` heartbeat instead of being a single global deadline. Suited to
         * long, multi-step operations (e.g. PQ ML-DSA signing of several inputs),
         * where each input may take many seconds and the device pings between steps.
         *
         * @param perResponseTimeoutMs max time to wait for the *next* message (reset per heartbeat)
         * @param maxTotalMs hard ceiling across the whole operation (safety net)
         */
        async sendCommandHeartbeat(command, perResponseTimeoutMs = 30000, maxTotalMs = 600000) {
            await this.writeCommand(command, perResponseTimeoutMs);
            const startTime = Date.now();
            for (;;) {
                if (Date.now() - startTime > maxTotalMs) {
                    throw new Error("Device response timeout");
                }
                const response = await this.waitForResponse(perResponseTimeoutMs);
                if (!response) {
                    throw new Error("Device response timeout");
                }
                if (response.status === "processing") {
                    // Heartbeat: keep waiting; the per-response window resets next iteration.
                    continue;
                }
                return response;
            }
        }
        async writeCommand(command, timeoutMs) {
            if (!this.channel.isOpen) {
                throw new Error("Serial port not connected");
            }
            this.responseQueue = [];
            const json = JSON.stringify(command);
            console.debug("[NeuraiESP32 Serial] Sending command", {
                action: command.action,
                payloadLength: json.length + 1,
                timeoutMs,
            });
            await this.writeChunked(json);
            // The newline terminator is sent separately, after all chunks, so the
            // firmware only processes the command once the full JSON has arrived.
            await this.channel.write(this.encoder.encode("\n"));
        }
        handleBytes(chunk) {
            this.buffer += this.decoder.decode(chunk, { stream: true });
            const lines = this.buffer.split("\n");
            this.buffer = lines.pop() ?? "";
            for (const rawLine of lines) {
                const line = rawLine.trim().replace(/\r/g, "");
                if (line.length === 0)
                    continue;
                if (line.startsWith("{")) {
                    try {
                        const data = JSON.parse(line);
                        console.debug("[NeuraiESP32 Serial] JSON line received", data);
                        this.responseQueue.push(data);
                    }
                    catch {
                        console.debug("[NeuraiESP32 Serial] Invalid JSON line", line);
                    }
                }
                else {
                    console.debug("[NeuraiESP32 Serial] Non-JSON serial line", line);
                }
            }
        }
        waitForResponse(timeoutMs) {
            return new Promise((resolve) => {
                const startTime = Date.now();
                const check = () => {
                    if (this.responseQueue.length > 0) {
                        const response = this.responseQueue.shift();
                        console.debug("[NeuraiESP32 Serial] Response dequeued", {
                            waitedMs: Date.now() - startTime,
                            pendingResponses: this.responseQueue.length,
                            status: response.status,
                        });
                        resolve(response);
                    }
                    else if (Date.now() - startTime > timeoutMs) {
                        console.error("[NeuraiESP32 Serial] Response timeout", {
                            timeoutMs,
                            queuedResponses: this.responseQueue.length,
                        });
                        resolve(null);
                    }
                    else {
                        setTimeout(check, 50);
                    }
                };
                check();
            });
        }
        /**
         * Split an outgoing message into small chunks. The ESP32 CDC serial buffer can
         * lose data when the host sends a large payload in a single write, so every
         * message is written in 256-byte chunks with an 8 ms pause between each one.
         */
        async writeChunked(data, chunkSize = 256, pauseMs = 8) {
            const bytes = this.encoder.encode(data);
            const totalChunks = Math.ceil(bytes.length / chunkSize) || 1;
            const startedAt = Date.now();
            console.debug("[NeuraiESP32 Serial][writeChunked] start", {
                totalBytes: bytes.length,
                chunkSize,
                pauseMs,
                totalChunks,
            });
            for (let offset = 0, chunkIndex = 0; offset < bytes.length; offset += chunkSize, chunkIndex += 1) {
                const chunk = bytes.subarray(offset, offset + chunkSize);
                const writeStartedAt = Date.now();
                await this.channel.write(chunk);
                const writeMs = Date.now() - writeStartedAt;
                let actualPauseMs = 0;
                if (pauseMs > 0 && offset + chunkSize < bytes.length) {
                    const pauseStartedAt = Date.now();
                    await this.delay(pauseMs);
                    actualPauseMs = Date.now() - pauseStartedAt;
                }
                console.debug("[NeuraiESP32 Serial][writeChunked] chunk", {
                    chunkIndex: chunkIndex + 1,
                    totalChunks,
                    chunkBytes: chunk.length,
                    writeMs,
                    pauseMs: actualPauseMs,
                });
            }
            console.debug("[NeuraiESP32 Serial][writeChunked] complete", {
                totalBytes: bytes.length,
                totalChunks,
                totalMs: Date.now() - startedAt,
            });
        }
        delay(ms) {
            return new Promise((resolve) => setTimeout(resolve, ms));
        }
    }

    /**
     * Web Serial API byte channel for the ESP32 hardware wallet.
     *
     * This is the browser-specific half of the transport: it opens a USB serial
     * port via the Web Serial API and moves raw bytes. All protocol logic (chunked
     * writes, line buffering, JSON parsing, timeouts) lives in {@link SerialProtocol}.
     */
    const DEFAULT_FILTERS = [
        { usbVendorId: 0x303a, usbProductId: 0x1001 },
        { usbVendorId: 0x303a },
        { usbVendorId: 0x10c4, usbProductId: 0xea60 },
        { usbVendorId: 0x1a86, usbProductId: 0x7523 },
        { usbVendorId: 0x0403, usbProductId: 0x6001 },
        { usbVendorId: 0x067b, usbProductId: 0x2303 },
        { usbVendorId: 0x2886 },
    ];
    const DEFAULT_BAUD_RATE = 115200;
    class WebSerialByteChannel {
        constructor(options) {
            this.port = null;
            this.reader = null;
            this.writer = null;
            this.handler = null;
            this.reading = false;
            this.baudRate = options?.baudRate ?? DEFAULT_BAUD_RATE;
            this.filters = options?.filters ?? DEFAULT_FILTERS;
        }
        static isSupported() {
            return typeof navigator !== "undefined" && "serial" in navigator;
        }
        get isOpen() {
            return this.port !== null && this.writer !== null;
        }
        onData(handler) {
            this.handler = handler;
        }
        async open() {
            if (!WebSerialByteChannel.isSupported()) {
                throw new Error("Web Serial API not supported. Use Chrome, Edge, or Opera.");
            }
            this.port = await navigator.serial.requestPort({ filters: this.filters });
            await this.port.open({
                baudRate: this.baudRate,
                dataBits: 8,
                stopBits: 1,
                parity: "none",
                flowControl: "none",
                bufferSize: 8192,
            });
            this.reader = this.port.readable.getReader();
            this.writer = this.port.writable.getWriter();
            this.reading = true;
            void this.readLoop();
        }
        async write(data) {
            if (!this.writer) {
                throw new Error("Serial port not connected");
            }
            await this.writer.ready;
            await this.writer.write(data);
        }
        async close() {
            this.reading = false;
            if (this.reader) {
                await this.reader.cancel().catch(() => { });
                try {
                    this.reader.releaseLock();
                }
                catch {
                    // already released
                }
                this.reader = null;
            }
            if (this.writer) {
                await this.writer.close().catch(() => { });
                this.writer = null;
            }
            if (this.port) {
                await this.port.close().catch(() => { });
                this.port = null;
            }
        }
        async readLoop() {
            while (this.reading && this.reader) {
                try {
                    const { value, done } = await this.reader.read();
                    if (done)
                        break;
                    if (value && value.length > 0) {
                        this.handler?.(value);
                    }
                }
                catch {
                    break;
                }
            }
        }
    }

    /**
     * Web Serial connection for the ESP32 hardware wallet.
     *
     * `SerialConnection` is the default, browser-targeted transport: it drives the
     * NeuraiHW JSON protocol ({@link SerialProtocol}) over a Web Serial byte channel
     * ({@link WebSerialByteChannel}). Its public API is unchanged — it remains the
     * out-of-the-box transport `NeuraiESP32` uses when none is injected.
     *
     * To run the library on another platform (e.g. React Native / Android USB),
     * implement an `IByteChannel`, wrap it in a `SerialProtocol`, and pass that as
     * `transport` to `NeuraiESP32`. See `src/channels/` and the README.
     */
    class SerialConnection extends SerialProtocol {
        constructor(options) {
            super(new WebSerialByteChannel(options));
        }
        static isSupported() {
            return WebSerialByteChannel.isSupported();
        }
    }

    var buffer = {};

    var base64Js = {};

    var hasRequiredBase64Js;

    function requireBase64Js () {
    	if (hasRequiredBase64Js) return base64Js;
    	hasRequiredBase64Js = 1;

    	base64Js.byteLength = byteLength;
    	base64Js.toByteArray = toByteArray;
    	base64Js.fromByteArray = fromByteArray;

    	var lookup = [];
    	var revLookup = [];
    	var Arr = typeof Uint8Array !== 'undefined' ? Uint8Array : Array;

    	var code = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    	for (var i = 0, len = code.length; i < len; ++i) {
    	  lookup[i] = code[i];
    	  revLookup[code.charCodeAt(i)] = i;
    	}

    	// Support decoding URL-safe base64 strings, as Node.js does.
    	// See: https://en.wikipedia.org/wiki/Base64#URL_applications
    	revLookup['-'.charCodeAt(0)] = 62;
    	revLookup['_'.charCodeAt(0)] = 63;

    	function getLens (b64) {
    	  var len = b64.length;

    	  if (len % 4 > 0) {
    	    throw new Error('Invalid string. Length must be a multiple of 4')
    	  }

    	  // Trim off extra bytes after placeholder bytes are found
    	  // See: https://github.com/beatgammit/base64-js/issues/42
    	  var validLen = b64.indexOf('=');
    	  if (validLen === -1) validLen = len;

    	  var placeHoldersLen = validLen === len
    	    ? 0
    	    : 4 - (validLen % 4);

    	  return [validLen, placeHoldersLen]
    	}

    	// base64 is 4/3 + up to two characters of the original data
    	function byteLength (b64) {
    	  var lens = getLens(b64);
    	  var validLen = lens[0];
    	  var placeHoldersLen = lens[1];
    	  return ((validLen + placeHoldersLen) * 3 / 4) - placeHoldersLen
    	}

    	function _byteLength (b64, validLen, placeHoldersLen) {
    	  return ((validLen + placeHoldersLen) * 3 / 4) - placeHoldersLen
    	}

    	function toByteArray (b64) {
    	  var tmp;
    	  var lens = getLens(b64);
    	  var validLen = lens[0];
    	  var placeHoldersLen = lens[1];

    	  var arr = new Arr(_byteLength(b64, validLen, placeHoldersLen));

    	  var curByte = 0;

    	  // if there are placeholders, only get up to the last complete 4 chars
    	  var len = placeHoldersLen > 0
    	    ? validLen - 4
    	    : validLen;

    	  var i;
    	  for (i = 0; i < len; i += 4) {
    	    tmp =
    	      (revLookup[b64.charCodeAt(i)] << 18) |
    	      (revLookup[b64.charCodeAt(i + 1)] << 12) |
    	      (revLookup[b64.charCodeAt(i + 2)] << 6) |
    	      revLookup[b64.charCodeAt(i + 3)];
    	    arr[curByte++] = (tmp >> 16) & 0xFF;
    	    arr[curByte++] = (tmp >> 8) & 0xFF;
    	    arr[curByte++] = tmp & 0xFF;
    	  }

    	  if (placeHoldersLen === 2) {
    	    tmp =
    	      (revLookup[b64.charCodeAt(i)] << 2) |
    	      (revLookup[b64.charCodeAt(i + 1)] >> 4);
    	    arr[curByte++] = tmp & 0xFF;
    	  }

    	  if (placeHoldersLen === 1) {
    	    tmp =
    	      (revLookup[b64.charCodeAt(i)] << 10) |
    	      (revLookup[b64.charCodeAt(i + 1)] << 4) |
    	      (revLookup[b64.charCodeAt(i + 2)] >> 2);
    	    arr[curByte++] = (tmp >> 8) & 0xFF;
    	    arr[curByte++] = tmp & 0xFF;
    	  }

    	  return arr
    	}

    	function tripletToBase64 (num) {
    	  return lookup[num >> 18 & 0x3F] +
    	    lookup[num >> 12 & 0x3F] +
    	    lookup[num >> 6 & 0x3F] +
    	    lookup[num & 0x3F]
    	}

    	function encodeChunk (uint8, start, end) {
    	  var tmp;
    	  var output = [];
    	  for (var i = start; i < end; i += 3) {
    	    tmp =
    	      ((uint8[i] << 16) & 0xFF0000) +
    	      ((uint8[i + 1] << 8) & 0xFF00) +
    	      (uint8[i + 2] & 0xFF);
    	    output.push(tripletToBase64(tmp));
    	  }
    	  return output.join('')
    	}

    	function fromByteArray (uint8) {
    	  var tmp;
    	  var len = uint8.length;
    	  var extraBytes = len % 3; // if we have 1 byte left, pad 2 bytes
    	  var parts = [];
    	  var maxChunkLength = 16383; // must be multiple of 3

    	  // go through the array every three bytes, we'll deal with trailing stuff later
    	  for (var i = 0, len2 = len - extraBytes; i < len2; i += maxChunkLength) {
    	    parts.push(encodeChunk(uint8, i, (i + maxChunkLength) > len2 ? len2 : (i + maxChunkLength)));
    	  }

    	  // pad the end with zeros, but make sure to not forget the extra bytes
    	  if (extraBytes === 1) {
    	    tmp = uint8[len - 1];
    	    parts.push(
    	      lookup[tmp >> 2] +
    	      lookup[(tmp << 4) & 0x3F] +
    	      '=='
    	    );
    	  } else if (extraBytes === 2) {
    	    tmp = (uint8[len - 2] << 8) + uint8[len - 1];
    	    parts.push(
    	      lookup[tmp >> 10] +
    	      lookup[(tmp >> 4) & 0x3F] +
    	      lookup[(tmp << 2) & 0x3F] +
    	      '='
    	    );
    	  }

    	  return parts.join('')
    	}
    	return base64Js;
    }

    var ieee754 = {};

    /*! ieee754. BSD-3-Clause License. Feross Aboukhadijeh <https://feross.org/opensource> */

    var hasRequiredIeee754;

    function requireIeee754 () {
    	if (hasRequiredIeee754) return ieee754;
    	hasRequiredIeee754 = 1;
    	ieee754.read = function (buffer, offset, isLE, mLen, nBytes) {
    	  var e, m;
    	  var eLen = (nBytes * 8) - mLen - 1;
    	  var eMax = (1 << eLen) - 1;
    	  var eBias = eMax >> 1;
    	  var nBits = -7;
    	  var i = isLE ? (nBytes - 1) : 0;
    	  var d = isLE ? -1 : 1;
    	  var s = buffer[offset + i];

    	  i += d;

    	  e = s & ((1 << (-nBits)) - 1);
    	  s >>= (-nBits);
    	  nBits += eLen;
    	  for (; nBits > 0; e = (e * 256) + buffer[offset + i], i += d, nBits -= 8) {}

    	  m = e & ((1 << (-nBits)) - 1);
    	  e >>= (-nBits);
    	  nBits += mLen;
    	  for (; nBits > 0; m = (m * 256) + buffer[offset + i], i += d, nBits -= 8) {}

    	  if (e === 0) {
    	    e = 1 - eBias;
    	  } else if (e === eMax) {
    	    return m ? NaN : ((s ? -1 : 1) * Infinity)
    	  } else {
    	    m = m + Math.pow(2, mLen);
    	    e = e - eBias;
    	  }
    	  return (s ? -1 : 1) * m * Math.pow(2, e - mLen)
    	};

    	ieee754.write = function (buffer, value, offset, isLE, mLen, nBytes) {
    	  var e, m, c;
    	  var eLen = (nBytes * 8) - mLen - 1;
    	  var eMax = (1 << eLen) - 1;
    	  var eBias = eMax >> 1;
    	  var rt = (mLen === 23 ? Math.pow(2, -24) - Math.pow(2, -77) : 0);
    	  var i = isLE ? 0 : (nBytes - 1);
    	  var d = isLE ? 1 : -1;
    	  var s = value < 0 || (value === 0 && 1 / value < 0) ? 1 : 0;

    	  value = Math.abs(value);

    	  if (isNaN(value) || value === Infinity) {
    	    m = isNaN(value) ? 1 : 0;
    	    e = eMax;
    	  } else {
    	    e = Math.floor(Math.log(value) / Math.LN2);
    	    if (value * (c = Math.pow(2, -e)) < 1) {
    	      e--;
    	      c *= 2;
    	    }
    	    if (e + eBias >= 1) {
    	      value += rt / c;
    	    } else {
    	      value += rt * Math.pow(2, 1 - eBias);
    	    }
    	    if (value * c >= 2) {
    	      e++;
    	      c /= 2;
    	    }

    	    if (e + eBias >= eMax) {
    	      m = 0;
    	      e = eMax;
    	    } else if (e + eBias >= 1) {
    	      m = ((value * c) - 1) * Math.pow(2, mLen);
    	      e = e + eBias;
    	    } else {
    	      m = value * Math.pow(2, eBias - 1) * Math.pow(2, mLen);
    	      e = 0;
    	    }
    	  }

    	  for (; mLen >= 8; buffer[offset + i] = m & 0xff, i += d, m /= 256, mLen -= 8) {}

    	  e = (e << mLen) | m;
    	  eLen += mLen;
    	  for (; eLen > 0; buffer[offset + i] = e & 0xff, i += d, e /= 256, eLen -= 8) {}

    	  buffer[offset + i - d] |= s * 128;
    	};
    	return ieee754;
    }

    /*!
     * The buffer module from node.js, for the browser.
     *
     * @author   Feross Aboukhadijeh <https://feross.org>
     * @license  MIT
     */

    var hasRequiredBuffer;

    function requireBuffer () {
    	if (hasRequiredBuffer) return buffer;
    	hasRequiredBuffer = 1;
    	(function (exports) {

    		const base64 = requireBase64Js();
    		const ieee754 = requireIeee754();
    		const customInspectSymbol =
    		  (typeof Symbol === 'function' && typeof Symbol['for'] === 'function') // eslint-disable-line dot-notation
    		    ? Symbol['for']('nodejs.util.inspect.custom') // eslint-disable-line dot-notation
    		    : null;

    		exports.Buffer = Buffer;
    		exports.SlowBuffer = SlowBuffer;
    		exports.INSPECT_MAX_BYTES = 50;

    		const K_MAX_LENGTH = 0x7fffffff;
    		exports.kMaxLength = K_MAX_LENGTH;

    		/**
    		 * If `Buffer.TYPED_ARRAY_SUPPORT`:
    		 *   === true    Use Uint8Array implementation (fastest)
    		 *   === false   Print warning and recommend using `buffer` v4.x which has an Object
    		 *               implementation (most compatible, even IE6)
    		 *
    		 * Browsers that support typed arrays are IE 10+, Firefox 4+, Chrome 7+, Safari 5.1+,
    		 * Opera 11.6+, iOS 4.2+.
    		 *
    		 * We report that the browser does not support typed arrays if the are not subclassable
    		 * using __proto__. Firefox 4-29 lacks support for adding new properties to `Uint8Array`
    		 * (See: https://bugzilla.mozilla.org/show_bug.cgi?id=695438). IE 10 lacks support
    		 * for __proto__ and has a buggy typed array implementation.
    		 */
    		Buffer.TYPED_ARRAY_SUPPORT = typedArraySupport();

    		if (!Buffer.TYPED_ARRAY_SUPPORT && typeof console !== 'undefined' &&
    		    typeof console.error === 'function') {
    		  console.error(
    		    'This browser lacks typed array (Uint8Array) support which is required by ' +
    		    '`buffer` v5.x. Use `buffer` v4.x if you require old browser support.'
    		  );
    		}

    		function typedArraySupport () {
    		  // Can typed array instances can be augmented?
    		  try {
    		    const arr = new Uint8Array(1);
    		    const proto = { foo: function () { return 42 } };
    		    Object.setPrototypeOf(proto, Uint8Array.prototype);
    		    Object.setPrototypeOf(arr, proto);
    		    return arr.foo() === 42
    		  } catch (e) {
    		    return false
    		  }
    		}

    		Object.defineProperty(Buffer.prototype, 'parent', {
    		  enumerable: true,
    		  get: function () {
    		    if (!Buffer.isBuffer(this)) return undefined
    		    return this.buffer
    		  }
    		});

    		Object.defineProperty(Buffer.prototype, 'offset', {
    		  enumerable: true,
    		  get: function () {
    		    if (!Buffer.isBuffer(this)) return undefined
    		    return this.byteOffset
    		  }
    		});

    		function createBuffer (length) {
    		  if (length > K_MAX_LENGTH) {
    		    throw new RangeError('The value "' + length + '" is invalid for option "size"')
    		  }
    		  // Return an augmented `Uint8Array` instance
    		  const buf = new Uint8Array(length);
    		  Object.setPrototypeOf(buf, Buffer.prototype);
    		  return buf
    		}

    		/**
    		 * The Buffer constructor returns instances of `Uint8Array` that have their
    		 * prototype changed to `Buffer.prototype`. Furthermore, `Buffer` is a subclass of
    		 * `Uint8Array`, so the returned instances will have all the node `Buffer` methods
    		 * and the `Uint8Array` methods. Square bracket notation works as expected -- it
    		 * returns a single octet.
    		 *
    		 * The `Uint8Array` prototype remains unmodified.
    		 */

    		function Buffer (arg, encodingOrOffset, length) {
    		  // Common case.
    		  if (typeof arg === 'number') {
    		    if (typeof encodingOrOffset === 'string') {
    		      throw new TypeError(
    		        'The "string" argument must be of type string. Received type number'
    		      )
    		    }
    		    return allocUnsafe(arg)
    		  }
    		  return from(arg, encodingOrOffset, length)
    		}

    		Buffer.poolSize = 8192; // not used by this implementation

    		function from (value, encodingOrOffset, length) {
    		  if (typeof value === 'string') {
    		    return fromString(value, encodingOrOffset)
    		  }

    		  if (ArrayBuffer.isView(value)) {
    		    return fromArrayView(value)
    		  }

    		  if (value == null) {
    		    throw new TypeError(
    		      'The first argument must be one of type string, Buffer, ArrayBuffer, Array, ' +
    		      'or Array-like Object. Received type ' + (typeof value)
    		    )
    		  }

    		  if (isInstance(value, ArrayBuffer) ||
    		      (value && isInstance(value.buffer, ArrayBuffer))) {
    		    return fromArrayBuffer(value, encodingOrOffset, length)
    		  }

    		  if (typeof SharedArrayBuffer !== 'undefined' &&
    		      (isInstance(value, SharedArrayBuffer) ||
    		      (value && isInstance(value.buffer, SharedArrayBuffer)))) {
    		    return fromArrayBuffer(value, encodingOrOffset, length)
    		  }

    		  if (typeof value === 'number') {
    		    throw new TypeError(
    		      'The "value" argument must not be of type number. Received type number'
    		    )
    		  }

    		  const valueOf = value.valueOf && value.valueOf();
    		  if (valueOf != null && valueOf !== value) {
    		    return Buffer.from(valueOf, encodingOrOffset, length)
    		  }

    		  const b = fromObject(value);
    		  if (b) return b

    		  if (typeof Symbol !== 'undefined' && Symbol.toPrimitive != null &&
    		      typeof value[Symbol.toPrimitive] === 'function') {
    		    return Buffer.from(value[Symbol.toPrimitive]('string'), encodingOrOffset, length)
    		  }

    		  throw new TypeError(
    		    'The first argument must be one of type string, Buffer, ArrayBuffer, Array, ' +
    		    'or Array-like Object. Received type ' + (typeof value)
    		  )
    		}

    		/**
    		 * Functionally equivalent to Buffer(arg, encoding) but throws a TypeError
    		 * if value is a number.
    		 * Buffer.from(str[, encoding])
    		 * Buffer.from(array)
    		 * Buffer.from(buffer)
    		 * Buffer.from(arrayBuffer[, byteOffset[, length]])
    		 **/
    		Buffer.from = function (value, encodingOrOffset, length) {
    		  return from(value, encodingOrOffset, length)
    		};

    		// Note: Change prototype *after* Buffer.from is defined to workaround Chrome bug:
    		// https://github.com/feross/buffer/pull/148
    		Object.setPrototypeOf(Buffer.prototype, Uint8Array.prototype);
    		Object.setPrototypeOf(Buffer, Uint8Array);

    		function assertSize (size) {
    		  if (typeof size !== 'number') {
    		    throw new TypeError('"size" argument must be of type number')
    		  } else if (size < 0) {
    		    throw new RangeError('The value "' + size + '" is invalid for option "size"')
    		  }
    		}

    		function alloc (size, fill, encoding) {
    		  assertSize(size);
    		  if (size <= 0) {
    		    return createBuffer(size)
    		  }
    		  if (fill !== undefined) {
    		    // Only pay attention to encoding if it's a string. This
    		    // prevents accidentally sending in a number that would
    		    // be interpreted as a start offset.
    		    return typeof encoding === 'string'
    		      ? createBuffer(size).fill(fill, encoding)
    		      : createBuffer(size).fill(fill)
    		  }
    		  return createBuffer(size)
    		}

    		/**
    		 * Creates a new filled Buffer instance.
    		 * alloc(size[, fill[, encoding]])
    		 **/
    		Buffer.alloc = function (size, fill, encoding) {
    		  return alloc(size, fill, encoding)
    		};

    		function allocUnsafe (size) {
    		  assertSize(size);
    		  return createBuffer(size < 0 ? 0 : checked(size) | 0)
    		}

    		/**
    		 * Equivalent to Buffer(num), by default creates a non-zero-filled Buffer instance.
    		 * */
    		Buffer.allocUnsafe = function (size) {
    		  return allocUnsafe(size)
    		};
    		/**
    		 * Equivalent to SlowBuffer(num), by default creates a non-zero-filled Buffer instance.
    		 */
    		Buffer.allocUnsafeSlow = function (size) {
    		  return allocUnsafe(size)
    		};

    		function fromString (string, encoding) {
    		  if (typeof encoding !== 'string' || encoding === '') {
    		    encoding = 'utf8';
    		  }

    		  if (!Buffer.isEncoding(encoding)) {
    		    throw new TypeError('Unknown encoding: ' + encoding)
    		  }

    		  const length = byteLength(string, encoding) | 0;
    		  let buf = createBuffer(length);

    		  const actual = buf.write(string, encoding);

    		  if (actual !== length) {
    		    // Writing a hex string, for example, that contains invalid characters will
    		    // cause everything after the first invalid character to be ignored. (e.g.
    		    // 'abxxcd' will be treated as 'ab')
    		    buf = buf.slice(0, actual);
    		  }

    		  return buf
    		}

    		function fromArrayLike (array) {
    		  const length = array.length < 0 ? 0 : checked(array.length) | 0;
    		  const buf = createBuffer(length);
    		  for (let i = 0; i < length; i += 1) {
    		    buf[i] = array[i] & 255;
    		  }
    		  return buf
    		}

    		function fromArrayView (arrayView) {
    		  if (isInstance(arrayView, Uint8Array)) {
    		    const copy = new Uint8Array(arrayView);
    		    return fromArrayBuffer(copy.buffer, copy.byteOffset, copy.byteLength)
    		  }
    		  return fromArrayLike(arrayView)
    		}

    		function fromArrayBuffer (array, byteOffset, length) {
    		  if (byteOffset < 0 || array.byteLength < byteOffset) {
    		    throw new RangeError('"offset" is outside of buffer bounds')
    		  }

    		  if (array.byteLength < byteOffset + (length || 0)) {
    		    throw new RangeError('"length" is outside of buffer bounds')
    		  }

    		  let buf;
    		  if (byteOffset === undefined && length === undefined) {
    		    buf = new Uint8Array(array);
    		  } else if (length === undefined) {
    		    buf = new Uint8Array(array, byteOffset);
    		  } else {
    		    buf = new Uint8Array(array, byteOffset, length);
    		  }

    		  // Return an augmented `Uint8Array` instance
    		  Object.setPrototypeOf(buf, Buffer.prototype);

    		  return buf
    		}

    		function fromObject (obj) {
    		  if (Buffer.isBuffer(obj)) {
    		    const len = checked(obj.length) | 0;
    		    const buf = createBuffer(len);

    		    if (buf.length === 0) {
    		      return buf
    		    }

    		    obj.copy(buf, 0, 0, len);
    		    return buf
    		  }

    		  if (obj.length !== undefined) {
    		    if (typeof obj.length !== 'number' || numberIsNaN(obj.length)) {
    		      return createBuffer(0)
    		    }
    		    return fromArrayLike(obj)
    		  }

    		  if (obj.type === 'Buffer' && Array.isArray(obj.data)) {
    		    return fromArrayLike(obj.data)
    		  }
    		}

    		function checked (length) {
    		  // Note: cannot use `length < K_MAX_LENGTH` here because that fails when
    		  // length is NaN (which is otherwise coerced to zero.)
    		  if (length >= K_MAX_LENGTH) {
    		    throw new RangeError('Attempt to allocate Buffer larger than maximum ' +
    		                         'size: 0x' + K_MAX_LENGTH.toString(16) + ' bytes')
    		  }
    		  return length | 0
    		}

    		function SlowBuffer (length) {
    		  if (+length != length) { // eslint-disable-line eqeqeq
    		    length = 0;
    		  }
    		  return Buffer.alloc(+length)
    		}

    		Buffer.isBuffer = function isBuffer (b) {
    		  return b != null && b._isBuffer === true &&
    		    b !== Buffer.prototype // so Buffer.isBuffer(Buffer.prototype) will be false
    		};

    		Buffer.compare = function compare (a, b) {
    		  if (isInstance(a, Uint8Array)) a = Buffer.from(a, a.offset, a.byteLength);
    		  if (isInstance(b, Uint8Array)) b = Buffer.from(b, b.offset, b.byteLength);
    		  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) {
    		    throw new TypeError(
    		      'The "buf1", "buf2" arguments must be one of type Buffer or Uint8Array'
    		    )
    		  }

    		  if (a === b) return 0

    		  let x = a.length;
    		  let y = b.length;

    		  for (let i = 0, len = Math.min(x, y); i < len; ++i) {
    		    if (a[i] !== b[i]) {
    		      x = a[i];
    		      y = b[i];
    		      break
    		    }
    		  }

    		  if (x < y) return -1
    		  if (y < x) return 1
    		  return 0
    		};

    		Buffer.isEncoding = function isEncoding (encoding) {
    		  switch (String(encoding).toLowerCase()) {
    		    case 'hex':
    		    case 'utf8':
    		    case 'utf-8':
    		    case 'ascii':
    		    case 'latin1':
    		    case 'binary':
    		    case 'base64':
    		    case 'ucs2':
    		    case 'ucs-2':
    		    case 'utf16le':
    		    case 'utf-16le':
    		      return true
    		    default:
    		      return false
    		  }
    		};

    		Buffer.concat = function concat (list, length) {
    		  if (!Array.isArray(list)) {
    		    throw new TypeError('"list" argument must be an Array of Buffers')
    		  }

    		  if (list.length === 0) {
    		    return Buffer.alloc(0)
    		  }

    		  let i;
    		  if (length === undefined) {
    		    length = 0;
    		    for (i = 0; i < list.length; ++i) {
    		      length += list[i].length;
    		    }
    		  }

    		  const buffer = Buffer.allocUnsafe(length);
    		  let pos = 0;
    		  for (i = 0; i < list.length; ++i) {
    		    let buf = list[i];
    		    if (isInstance(buf, Uint8Array)) {
    		      if (pos + buf.length > buffer.length) {
    		        if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
    		        buf.copy(buffer, pos);
    		      } else {
    		        Uint8Array.prototype.set.call(
    		          buffer,
    		          buf,
    		          pos
    		        );
    		      }
    		    } else if (!Buffer.isBuffer(buf)) {
    		      throw new TypeError('"list" argument must be an Array of Buffers')
    		    } else {
    		      buf.copy(buffer, pos);
    		    }
    		    pos += buf.length;
    		  }
    		  return buffer
    		};

    		function byteLength (string, encoding) {
    		  if (Buffer.isBuffer(string)) {
    		    return string.length
    		  }
    		  if (ArrayBuffer.isView(string) || isInstance(string, ArrayBuffer)) {
    		    return string.byteLength
    		  }
    		  if (typeof string !== 'string') {
    		    throw new TypeError(
    		      'The "string" argument must be one of type string, Buffer, or ArrayBuffer. ' +
    		      'Received type ' + typeof string
    		    )
    		  }

    		  const len = string.length;
    		  const mustMatch = (arguments.length > 2 && arguments[2] === true);
    		  if (!mustMatch && len === 0) return 0

    		  // Use a for loop to avoid recursion
    		  let loweredCase = false;
    		  for (;;) {
    		    switch (encoding) {
    		      case 'ascii':
    		      case 'latin1':
    		      case 'binary':
    		        return len
    		      case 'utf8':
    		      case 'utf-8':
    		        return utf8ToBytes(string).length
    		      case 'ucs2':
    		      case 'ucs-2':
    		      case 'utf16le':
    		      case 'utf-16le':
    		        return len * 2
    		      case 'hex':
    		        return len >>> 1
    		      case 'base64':
    		        return base64ToBytes(string).length
    		      default:
    		        if (loweredCase) {
    		          return mustMatch ? -1 : utf8ToBytes(string).length // assume utf8
    		        }
    		        encoding = ('' + encoding).toLowerCase();
    		        loweredCase = true;
    		    }
    		  }
    		}
    		Buffer.byteLength = byteLength;

    		function slowToString (encoding, start, end) {
    		  let loweredCase = false;

    		  // No need to verify that "this.length <= MAX_UINT32" since it's a read-only
    		  // property of a typed array.

    		  // This behaves neither like String nor Uint8Array in that we set start/end
    		  // to their upper/lower bounds if the value passed is out of range.
    		  // undefined is handled specially as per ECMA-262 6th Edition,
    		  // Section 13.3.3.7 Runtime Semantics: KeyedBindingInitialization.
    		  if (start === undefined || start < 0) {
    		    start = 0;
    		  }
    		  // Return early if start > this.length. Done here to prevent potential uint32
    		  // coercion fail below.
    		  if (start > this.length) {
    		    return ''
    		  }

    		  if (end === undefined || end > this.length) {
    		    end = this.length;
    		  }

    		  if (end <= 0) {
    		    return ''
    		  }

    		  // Force coercion to uint32. This will also coerce falsey/NaN values to 0.
    		  end >>>= 0;
    		  start >>>= 0;

    		  if (end <= start) {
    		    return ''
    		  }

    		  if (!encoding) encoding = 'utf8';

    		  while (true) {
    		    switch (encoding) {
    		      case 'hex':
    		        return hexSlice(this, start, end)

    		      case 'utf8':
    		      case 'utf-8':
    		        return utf8Slice(this, start, end)

    		      case 'ascii':
    		        return asciiSlice(this, start, end)

    		      case 'latin1':
    		      case 'binary':
    		        return latin1Slice(this, start, end)

    		      case 'base64':
    		        return base64Slice(this, start, end)

    		      case 'ucs2':
    		      case 'ucs-2':
    		      case 'utf16le':
    		      case 'utf-16le':
    		        return utf16leSlice(this, start, end)

    		      default:
    		        if (loweredCase) throw new TypeError('Unknown encoding: ' + encoding)
    		        encoding = (encoding + '').toLowerCase();
    		        loweredCase = true;
    		    }
    		  }
    		}

    		// This property is used by `Buffer.isBuffer` (and the `is-buffer` npm package)
    		// to detect a Buffer instance. It's not possible to use `instanceof Buffer`
    		// reliably in a browserify context because there could be multiple different
    		// copies of the 'buffer' package in use. This method works even for Buffer
    		// instances that were created from another copy of the `buffer` package.
    		// See: https://github.com/feross/buffer/issues/154
    		Buffer.prototype._isBuffer = true;

    		function swap (b, n, m) {
    		  const i = b[n];
    		  b[n] = b[m];
    		  b[m] = i;
    		}

    		Buffer.prototype.swap16 = function swap16 () {
    		  const len = this.length;
    		  if (len % 2 !== 0) {
    		    throw new RangeError('Buffer size must be a multiple of 16-bits')
    		  }
    		  for (let i = 0; i < len; i += 2) {
    		    swap(this, i, i + 1);
    		  }
    		  return this
    		};

    		Buffer.prototype.swap32 = function swap32 () {
    		  const len = this.length;
    		  if (len % 4 !== 0) {
    		    throw new RangeError('Buffer size must be a multiple of 32-bits')
    		  }
    		  for (let i = 0; i < len; i += 4) {
    		    swap(this, i, i + 3);
    		    swap(this, i + 1, i + 2);
    		  }
    		  return this
    		};

    		Buffer.prototype.swap64 = function swap64 () {
    		  const len = this.length;
    		  if (len % 8 !== 0) {
    		    throw new RangeError('Buffer size must be a multiple of 64-bits')
    		  }
    		  for (let i = 0; i < len; i += 8) {
    		    swap(this, i, i + 7);
    		    swap(this, i + 1, i + 6);
    		    swap(this, i + 2, i + 5);
    		    swap(this, i + 3, i + 4);
    		  }
    		  return this
    		};

    		Buffer.prototype.toString = function toString () {
    		  const length = this.length;
    		  if (length === 0) return ''
    		  if (arguments.length === 0) return utf8Slice(this, 0, length)
    		  return slowToString.apply(this, arguments)
    		};

    		Buffer.prototype.toLocaleString = Buffer.prototype.toString;

    		Buffer.prototype.equals = function equals (b) {
    		  if (!Buffer.isBuffer(b)) throw new TypeError('Argument must be a Buffer')
    		  if (this === b) return true
    		  return Buffer.compare(this, b) === 0
    		};

    		Buffer.prototype.inspect = function inspect () {
    		  let str = '';
    		  const max = exports.INSPECT_MAX_BYTES;
    		  str = this.toString('hex', 0, max).replace(/(.{2})/g, '$1 ').trim();
    		  if (this.length > max) str += ' ... ';
    		  return '<Buffer ' + str + '>'
    		};
    		if (customInspectSymbol) {
    		  Buffer.prototype[customInspectSymbol] = Buffer.prototype.inspect;
    		}

    		Buffer.prototype.compare = function compare (target, start, end, thisStart, thisEnd) {
    		  if (isInstance(target, Uint8Array)) {
    		    target = Buffer.from(target, target.offset, target.byteLength);
    		  }
    		  if (!Buffer.isBuffer(target)) {
    		    throw new TypeError(
    		      'The "target" argument must be one of type Buffer or Uint8Array. ' +
    		      'Received type ' + (typeof target)
    		    )
    		  }

    		  if (start === undefined) {
    		    start = 0;
    		  }
    		  if (end === undefined) {
    		    end = target ? target.length : 0;
    		  }
    		  if (thisStart === undefined) {
    		    thisStart = 0;
    		  }
    		  if (thisEnd === undefined) {
    		    thisEnd = this.length;
    		  }

    		  if (start < 0 || end > target.length || thisStart < 0 || thisEnd > this.length) {
    		    throw new RangeError('out of range index')
    		  }

    		  if (thisStart >= thisEnd && start >= end) {
    		    return 0
    		  }
    		  if (thisStart >= thisEnd) {
    		    return -1
    		  }
    		  if (start >= end) {
    		    return 1
    		  }

    		  start >>>= 0;
    		  end >>>= 0;
    		  thisStart >>>= 0;
    		  thisEnd >>>= 0;

    		  if (this === target) return 0

    		  let x = thisEnd - thisStart;
    		  let y = end - start;
    		  const len = Math.min(x, y);

    		  const thisCopy = this.slice(thisStart, thisEnd);
    		  const targetCopy = target.slice(start, end);

    		  for (let i = 0; i < len; ++i) {
    		    if (thisCopy[i] !== targetCopy[i]) {
    		      x = thisCopy[i];
    		      y = targetCopy[i];
    		      break
    		    }
    		  }

    		  if (x < y) return -1
    		  if (y < x) return 1
    		  return 0
    		};

    		// Finds either the first index of `val` in `buffer` at offset >= `byteOffset`,
    		// OR the last index of `val` in `buffer` at offset <= `byteOffset`.
    		//
    		// Arguments:
    		// - buffer - a Buffer to search
    		// - val - a string, Buffer, or number
    		// - byteOffset - an index into `buffer`; will be clamped to an int32
    		// - encoding - an optional encoding, relevant is val is a string
    		// - dir - true for indexOf, false for lastIndexOf
    		function bidirectionalIndexOf (buffer, val, byteOffset, encoding, dir) {
    		  // Empty buffer means no match
    		  if (buffer.length === 0) return -1

    		  // Normalize byteOffset
    		  if (typeof byteOffset === 'string') {
    		    encoding = byteOffset;
    		    byteOffset = 0;
    		  } else if (byteOffset > 0x7fffffff) {
    		    byteOffset = 0x7fffffff;
    		  } else if (byteOffset < -2147483648) {
    		    byteOffset = -2147483648;
    		  }
    		  byteOffset = +byteOffset; // Coerce to Number.
    		  if (numberIsNaN(byteOffset)) {
    		    // byteOffset: it it's undefined, null, NaN, "foo", etc, search whole buffer
    		    byteOffset = dir ? 0 : (buffer.length - 1);
    		  }

    		  // Normalize byteOffset: negative offsets start from the end of the buffer
    		  if (byteOffset < 0) byteOffset = buffer.length + byteOffset;
    		  if (byteOffset >= buffer.length) {
    		    if (dir) return -1
    		    else byteOffset = buffer.length - 1;
    		  } else if (byteOffset < 0) {
    		    if (dir) byteOffset = 0;
    		    else return -1
    		  }

    		  // Normalize val
    		  if (typeof val === 'string') {
    		    val = Buffer.from(val, encoding);
    		  }

    		  // Finally, search either indexOf (if dir is true) or lastIndexOf
    		  if (Buffer.isBuffer(val)) {
    		    // Special case: looking for empty string/buffer always fails
    		    if (val.length === 0) {
    		      return -1
    		    }
    		    return arrayIndexOf(buffer, val, byteOffset, encoding, dir)
    		  } else if (typeof val === 'number') {
    		    val = val & 0xFF; // Search for a byte value [0-255]
    		    if (typeof Uint8Array.prototype.indexOf === 'function') {
    		      if (dir) {
    		        return Uint8Array.prototype.indexOf.call(buffer, val, byteOffset)
    		      } else {
    		        return Uint8Array.prototype.lastIndexOf.call(buffer, val, byteOffset)
    		      }
    		    }
    		    return arrayIndexOf(buffer, [val], byteOffset, encoding, dir)
    		  }

    		  throw new TypeError('val must be string, number or Buffer')
    		}

    		function arrayIndexOf (arr, val, byteOffset, encoding, dir) {
    		  let indexSize = 1;
    		  let arrLength = arr.length;
    		  let valLength = val.length;

    		  if (encoding !== undefined) {
    		    encoding = String(encoding).toLowerCase();
    		    if (encoding === 'ucs2' || encoding === 'ucs-2' ||
    		        encoding === 'utf16le' || encoding === 'utf-16le') {
    		      if (arr.length < 2 || val.length < 2) {
    		        return -1
    		      }
    		      indexSize = 2;
    		      arrLength /= 2;
    		      valLength /= 2;
    		      byteOffset /= 2;
    		    }
    		  }

    		  function read (buf, i) {
    		    if (indexSize === 1) {
    		      return buf[i]
    		    } else {
    		      return buf.readUInt16BE(i * indexSize)
    		    }
    		  }

    		  let i;
    		  if (dir) {
    		    let foundIndex = -1;
    		    for (i = byteOffset; i < arrLength; i++) {
    		      if (read(arr, i) === read(val, foundIndex === -1 ? 0 : i - foundIndex)) {
    		        if (foundIndex === -1) foundIndex = i;
    		        if (i - foundIndex + 1 === valLength) return foundIndex * indexSize
    		      } else {
    		        if (foundIndex !== -1) i -= i - foundIndex;
    		        foundIndex = -1;
    		      }
    		    }
    		  } else {
    		    if (byteOffset + valLength > arrLength) byteOffset = arrLength - valLength;
    		    for (i = byteOffset; i >= 0; i--) {
    		      let found = true;
    		      for (let j = 0; j < valLength; j++) {
    		        if (read(arr, i + j) !== read(val, j)) {
    		          found = false;
    		          break
    		        }
    		      }
    		      if (found) return i
    		    }
    		  }

    		  return -1
    		}

    		Buffer.prototype.includes = function includes (val, byteOffset, encoding) {
    		  return this.indexOf(val, byteOffset, encoding) !== -1
    		};

    		Buffer.prototype.indexOf = function indexOf (val, byteOffset, encoding) {
    		  return bidirectionalIndexOf(this, val, byteOffset, encoding, true)
    		};

    		Buffer.prototype.lastIndexOf = function lastIndexOf (val, byteOffset, encoding) {
    		  return bidirectionalIndexOf(this, val, byteOffset, encoding, false)
    		};

    		function hexWrite (buf, string, offset, length) {
    		  offset = Number(offset) || 0;
    		  const remaining = buf.length - offset;
    		  if (!length) {
    		    length = remaining;
    		  } else {
    		    length = Number(length);
    		    if (length > remaining) {
    		      length = remaining;
    		    }
    		  }

    		  const strLen = string.length;

    		  if (length > strLen / 2) {
    		    length = strLen / 2;
    		  }
    		  let i;
    		  for (i = 0; i < length; ++i) {
    		    const parsed = parseInt(string.substr(i * 2, 2), 16);
    		    if (numberIsNaN(parsed)) return i
    		    buf[offset + i] = parsed;
    		  }
    		  return i
    		}

    		function utf8Write (buf, string, offset, length) {
    		  return blitBuffer(utf8ToBytes(string, buf.length - offset), buf, offset, length)
    		}

    		function asciiWrite (buf, string, offset, length) {
    		  return blitBuffer(asciiToBytes(string), buf, offset, length)
    		}

    		function base64Write (buf, string, offset, length) {
    		  return blitBuffer(base64ToBytes(string), buf, offset, length)
    		}

    		function ucs2Write (buf, string, offset, length) {
    		  return blitBuffer(utf16leToBytes(string, buf.length - offset), buf, offset, length)
    		}

    		Buffer.prototype.write = function write (string, offset, length, encoding) {
    		  // Buffer#write(string)
    		  if (offset === undefined) {
    		    encoding = 'utf8';
    		    length = this.length;
    		    offset = 0;
    		  // Buffer#write(string, encoding)
    		  } else if (length === undefined && typeof offset === 'string') {
    		    encoding = offset;
    		    length = this.length;
    		    offset = 0;
    		  // Buffer#write(string, offset[, length][, encoding])
    		  } else if (isFinite(offset)) {
    		    offset = offset >>> 0;
    		    if (isFinite(length)) {
    		      length = length >>> 0;
    		      if (encoding === undefined) encoding = 'utf8';
    		    } else {
    		      encoding = length;
    		      length = undefined;
    		    }
    		  } else {
    		    throw new Error(
    		      'Buffer.write(string, encoding, offset[, length]) is no longer supported'
    		    )
    		  }

    		  const remaining = this.length - offset;
    		  if (length === undefined || length > remaining) length = remaining;

    		  if ((string.length > 0 && (length < 0 || offset < 0)) || offset > this.length) {
    		    throw new RangeError('Attempt to write outside buffer bounds')
    		  }

    		  if (!encoding) encoding = 'utf8';

    		  let loweredCase = false;
    		  for (;;) {
    		    switch (encoding) {
    		      case 'hex':
    		        return hexWrite(this, string, offset, length)

    		      case 'utf8':
    		      case 'utf-8':
    		        return utf8Write(this, string, offset, length)

    		      case 'ascii':
    		      case 'latin1':
    		      case 'binary':
    		        return asciiWrite(this, string, offset, length)

    		      case 'base64':
    		        // Warning: maxLength not taken into account in base64Write
    		        return base64Write(this, string, offset, length)

    		      case 'ucs2':
    		      case 'ucs-2':
    		      case 'utf16le':
    		      case 'utf-16le':
    		        return ucs2Write(this, string, offset, length)

    		      default:
    		        if (loweredCase) throw new TypeError('Unknown encoding: ' + encoding)
    		        encoding = ('' + encoding).toLowerCase();
    		        loweredCase = true;
    		    }
    		  }
    		};

    		Buffer.prototype.toJSON = function toJSON () {
    		  return {
    		    type: 'Buffer',
    		    data: Array.prototype.slice.call(this._arr || this, 0)
    		  }
    		};

    		function base64Slice (buf, start, end) {
    		  if (start === 0 && end === buf.length) {
    		    return base64.fromByteArray(buf)
    		  } else {
    		    return base64.fromByteArray(buf.slice(start, end))
    		  }
    		}

    		function utf8Slice (buf, start, end) {
    		  end = Math.min(buf.length, end);
    		  const res = [];

    		  let i = start;
    		  while (i < end) {
    		    const firstByte = buf[i];
    		    let codePoint = null;
    		    let bytesPerSequence = (firstByte > 0xEF)
    		      ? 4
    		      : (firstByte > 0xDF)
    		          ? 3
    		          : (firstByte > 0xBF)
    		              ? 2
    		              : 1;

    		    if (i + bytesPerSequence <= end) {
    		      let secondByte, thirdByte, fourthByte, tempCodePoint;

    		      switch (bytesPerSequence) {
    		        case 1:
    		          if (firstByte < 0x80) {
    		            codePoint = firstByte;
    		          }
    		          break
    		        case 2:
    		          secondByte = buf[i + 1];
    		          if ((secondByte & 0xC0) === 0x80) {
    		            tempCodePoint = (firstByte & 0x1F) << 0x6 | (secondByte & 0x3F);
    		            if (tempCodePoint > 0x7F) {
    		              codePoint = tempCodePoint;
    		            }
    		          }
    		          break
    		        case 3:
    		          secondByte = buf[i + 1];
    		          thirdByte = buf[i + 2];
    		          if ((secondByte & 0xC0) === 0x80 && (thirdByte & 0xC0) === 0x80) {
    		            tempCodePoint = (firstByte & 0xF) << 0xC | (secondByte & 0x3F) << 0x6 | (thirdByte & 0x3F);
    		            if (tempCodePoint > 0x7FF && (tempCodePoint < 0xD800 || tempCodePoint > 0xDFFF)) {
    		              codePoint = tempCodePoint;
    		            }
    		          }
    		          break
    		        case 4:
    		          secondByte = buf[i + 1];
    		          thirdByte = buf[i + 2];
    		          fourthByte = buf[i + 3];
    		          if ((secondByte & 0xC0) === 0x80 && (thirdByte & 0xC0) === 0x80 && (fourthByte & 0xC0) === 0x80) {
    		            tempCodePoint = (firstByte & 0xF) << 0x12 | (secondByte & 0x3F) << 0xC | (thirdByte & 0x3F) << 0x6 | (fourthByte & 0x3F);
    		            if (tempCodePoint > 0xFFFF && tempCodePoint < 0x110000) {
    		              codePoint = tempCodePoint;
    		            }
    		          }
    		      }
    		    }

    		    if (codePoint === null) {
    		      // we did not generate a valid codePoint so insert a
    		      // replacement char (U+FFFD) and advance only 1 byte
    		      codePoint = 0xFFFD;
    		      bytesPerSequence = 1;
    		    } else if (codePoint > 0xFFFF) {
    		      // encode to utf16 (surrogate pair dance)
    		      codePoint -= 0x10000;
    		      res.push(codePoint >>> 10 & 0x3FF | 0xD800);
    		      codePoint = 0xDC00 | codePoint & 0x3FF;
    		    }

    		    res.push(codePoint);
    		    i += bytesPerSequence;
    		  }

    		  return decodeCodePointsArray(res)
    		}

    		// Based on http://stackoverflow.com/a/22747272/680742, the browser with
    		// the lowest limit is Chrome, with 0x10000 args.
    		// We go 1 magnitude less, for safety
    		const MAX_ARGUMENTS_LENGTH = 0x1000;

    		function decodeCodePointsArray (codePoints) {
    		  const len = codePoints.length;
    		  if (len <= MAX_ARGUMENTS_LENGTH) {
    		    return String.fromCharCode.apply(String, codePoints) // avoid extra slice()
    		  }

    		  // Decode in chunks to avoid "call stack size exceeded".
    		  let res = '';
    		  let i = 0;
    		  while (i < len) {
    		    res += String.fromCharCode.apply(
    		      String,
    		      codePoints.slice(i, i += MAX_ARGUMENTS_LENGTH)
    		    );
    		  }
    		  return res
    		}

    		function asciiSlice (buf, start, end) {
    		  let ret = '';
    		  end = Math.min(buf.length, end);

    		  for (let i = start; i < end; ++i) {
    		    ret += String.fromCharCode(buf[i] & 0x7F);
    		  }
    		  return ret
    		}

    		function latin1Slice (buf, start, end) {
    		  let ret = '';
    		  end = Math.min(buf.length, end);

    		  for (let i = start; i < end; ++i) {
    		    ret += String.fromCharCode(buf[i]);
    		  }
    		  return ret
    		}

    		function hexSlice (buf, start, end) {
    		  const len = buf.length;

    		  if (!start || start < 0) start = 0;
    		  if (!end || end < 0 || end > len) end = len;

    		  let out = '';
    		  for (let i = start; i < end; ++i) {
    		    out += hexSliceLookupTable[buf[i]];
    		  }
    		  return out
    		}

    		function utf16leSlice (buf, start, end) {
    		  const bytes = buf.slice(start, end);
    		  let res = '';
    		  // If bytes.length is odd, the last 8 bits must be ignored (same as node.js)
    		  for (let i = 0; i < bytes.length - 1; i += 2) {
    		    res += String.fromCharCode(bytes[i] + (bytes[i + 1] * 256));
    		  }
    		  return res
    		}

    		Buffer.prototype.slice = function slice (start, end) {
    		  const len = this.length;
    		  start = ~~start;
    		  end = end === undefined ? len : ~~end;

    		  if (start < 0) {
    		    start += len;
    		    if (start < 0) start = 0;
    		  } else if (start > len) {
    		    start = len;
    		  }

    		  if (end < 0) {
    		    end += len;
    		    if (end < 0) end = 0;
    		  } else if (end > len) {
    		    end = len;
    		  }

    		  if (end < start) end = start;

    		  const newBuf = this.subarray(start, end);
    		  // Return an augmented `Uint8Array` instance
    		  Object.setPrototypeOf(newBuf, Buffer.prototype);

    		  return newBuf
    		};

    		/*
    		 * Need to make sure that buffer isn't trying to write out of bounds.
    		 */
    		function checkOffset (offset, ext, length) {
    		  if ((offset % 1) !== 0 || offset < 0) throw new RangeError('offset is not uint')
    		  if (offset + ext > length) throw new RangeError('Trying to access beyond buffer length')
    		}

    		Buffer.prototype.readUintLE =
    		Buffer.prototype.readUIntLE = function readUIntLE (offset, byteLength, noAssert) {
    		  offset = offset >>> 0;
    		  byteLength = byteLength >>> 0;
    		  if (!noAssert) checkOffset(offset, byteLength, this.length);

    		  let val = this[offset];
    		  let mul = 1;
    		  let i = 0;
    		  while (++i < byteLength && (mul *= 0x100)) {
    		    val += this[offset + i] * mul;
    		  }

    		  return val
    		};

    		Buffer.prototype.readUintBE =
    		Buffer.prototype.readUIntBE = function readUIntBE (offset, byteLength, noAssert) {
    		  offset = offset >>> 0;
    		  byteLength = byteLength >>> 0;
    		  if (!noAssert) {
    		    checkOffset(offset, byteLength, this.length);
    		  }

    		  let val = this[offset + --byteLength];
    		  let mul = 1;
    		  while (byteLength > 0 && (mul *= 0x100)) {
    		    val += this[offset + --byteLength] * mul;
    		  }

    		  return val
    		};

    		Buffer.prototype.readUint8 =
    		Buffer.prototype.readUInt8 = function readUInt8 (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 1, this.length);
    		  return this[offset]
    		};

    		Buffer.prototype.readUint16LE =
    		Buffer.prototype.readUInt16LE = function readUInt16LE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 2, this.length);
    		  return this[offset] | (this[offset + 1] << 8)
    		};

    		Buffer.prototype.readUint16BE =
    		Buffer.prototype.readUInt16BE = function readUInt16BE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 2, this.length);
    		  return (this[offset] << 8) | this[offset + 1]
    		};

    		Buffer.prototype.readUint32LE =
    		Buffer.prototype.readUInt32LE = function readUInt32LE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 4, this.length);

    		  return ((this[offset]) |
    		      (this[offset + 1] << 8) |
    		      (this[offset + 2] << 16)) +
    		      (this[offset + 3] * 0x1000000)
    		};

    		Buffer.prototype.readUint32BE =
    		Buffer.prototype.readUInt32BE = function readUInt32BE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 4, this.length);

    		  return (this[offset] * 0x1000000) +
    		    ((this[offset + 1] << 16) |
    		    (this[offset + 2] << 8) |
    		    this[offset + 3])
    		};

    		Buffer.prototype.readBigUInt64LE = defineBigIntMethod(function readBigUInt64LE (offset) {
    		  offset = offset >>> 0;
    		  validateNumber(offset, 'offset');
    		  const first = this[offset];
    		  const last = this[offset + 7];
    		  if (first === undefined || last === undefined) {
    		    boundsError(offset, this.length - 8);
    		  }

    		  const lo = first +
    		    this[++offset] * 2 ** 8 +
    		    this[++offset] * 2 ** 16 +
    		    this[++offset] * 2 ** 24;

    		  const hi = this[++offset] +
    		    this[++offset] * 2 ** 8 +
    		    this[++offset] * 2 ** 16 +
    		    last * 2 ** 24;

    		  return BigInt(lo) + (BigInt(hi) << BigInt(32))
    		});

    		Buffer.prototype.readBigUInt64BE = defineBigIntMethod(function readBigUInt64BE (offset) {
    		  offset = offset >>> 0;
    		  validateNumber(offset, 'offset');
    		  const first = this[offset];
    		  const last = this[offset + 7];
    		  if (first === undefined || last === undefined) {
    		    boundsError(offset, this.length - 8);
    		  }

    		  const hi = first * 2 ** 24 +
    		    this[++offset] * 2 ** 16 +
    		    this[++offset] * 2 ** 8 +
    		    this[++offset];

    		  const lo = this[++offset] * 2 ** 24 +
    		    this[++offset] * 2 ** 16 +
    		    this[++offset] * 2 ** 8 +
    		    last;

    		  return (BigInt(hi) << BigInt(32)) + BigInt(lo)
    		});

    		Buffer.prototype.readIntLE = function readIntLE (offset, byteLength, noAssert) {
    		  offset = offset >>> 0;
    		  byteLength = byteLength >>> 0;
    		  if (!noAssert) checkOffset(offset, byteLength, this.length);

    		  let val = this[offset];
    		  let mul = 1;
    		  let i = 0;
    		  while (++i < byteLength && (mul *= 0x100)) {
    		    val += this[offset + i] * mul;
    		  }
    		  mul *= 0x80;

    		  if (val >= mul) val -= Math.pow(2, 8 * byteLength);

    		  return val
    		};

    		Buffer.prototype.readIntBE = function readIntBE (offset, byteLength, noAssert) {
    		  offset = offset >>> 0;
    		  byteLength = byteLength >>> 0;
    		  if (!noAssert) checkOffset(offset, byteLength, this.length);

    		  let i = byteLength;
    		  let mul = 1;
    		  let val = this[offset + --i];
    		  while (i > 0 && (mul *= 0x100)) {
    		    val += this[offset + --i] * mul;
    		  }
    		  mul *= 0x80;

    		  if (val >= mul) val -= Math.pow(2, 8 * byteLength);

    		  return val
    		};

    		Buffer.prototype.readInt8 = function readInt8 (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 1, this.length);
    		  if (!(this[offset] & 0x80)) return (this[offset])
    		  return ((0xff - this[offset] + 1) * -1)
    		};

    		Buffer.prototype.readInt16LE = function readInt16LE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 2, this.length);
    		  const val = this[offset] | (this[offset + 1] << 8);
    		  return (val & 0x8000) ? val | 0xFFFF0000 : val
    		};

    		Buffer.prototype.readInt16BE = function readInt16BE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 2, this.length);
    		  const val = this[offset + 1] | (this[offset] << 8);
    		  return (val & 0x8000) ? val | 0xFFFF0000 : val
    		};

    		Buffer.prototype.readInt32LE = function readInt32LE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 4, this.length);

    		  return (this[offset]) |
    		    (this[offset + 1] << 8) |
    		    (this[offset + 2] << 16) |
    		    (this[offset + 3] << 24)
    		};

    		Buffer.prototype.readInt32BE = function readInt32BE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 4, this.length);

    		  return (this[offset] << 24) |
    		    (this[offset + 1] << 16) |
    		    (this[offset + 2] << 8) |
    		    (this[offset + 3])
    		};

    		Buffer.prototype.readBigInt64LE = defineBigIntMethod(function readBigInt64LE (offset) {
    		  offset = offset >>> 0;
    		  validateNumber(offset, 'offset');
    		  const first = this[offset];
    		  const last = this[offset + 7];
    		  if (first === undefined || last === undefined) {
    		    boundsError(offset, this.length - 8);
    		  }

    		  const val = this[offset + 4] +
    		    this[offset + 5] * 2 ** 8 +
    		    this[offset + 6] * 2 ** 16 +
    		    (last << 24); // Overflow

    		  return (BigInt(val) << BigInt(32)) +
    		    BigInt(first +
    		    this[++offset] * 2 ** 8 +
    		    this[++offset] * 2 ** 16 +
    		    this[++offset] * 2 ** 24)
    		});

    		Buffer.prototype.readBigInt64BE = defineBigIntMethod(function readBigInt64BE (offset) {
    		  offset = offset >>> 0;
    		  validateNumber(offset, 'offset');
    		  const first = this[offset];
    		  const last = this[offset + 7];
    		  if (first === undefined || last === undefined) {
    		    boundsError(offset, this.length - 8);
    		  }

    		  const val = (first << 24) + // Overflow
    		    this[++offset] * 2 ** 16 +
    		    this[++offset] * 2 ** 8 +
    		    this[++offset];

    		  return (BigInt(val) << BigInt(32)) +
    		    BigInt(this[++offset] * 2 ** 24 +
    		    this[++offset] * 2 ** 16 +
    		    this[++offset] * 2 ** 8 +
    		    last)
    		});

    		Buffer.prototype.readFloatLE = function readFloatLE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 4, this.length);
    		  return ieee754.read(this, offset, true, 23, 4)
    		};

    		Buffer.prototype.readFloatBE = function readFloatBE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 4, this.length);
    		  return ieee754.read(this, offset, false, 23, 4)
    		};

    		Buffer.prototype.readDoubleLE = function readDoubleLE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 8, this.length);
    		  return ieee754.read(this, offset, true, 52, 8)
    		};

    		Buffer.prototype.readDoubleBE = function readDoubleBE (offset, noAssert) {
    		  offset = offset >>> 0;
    		  if (!noAssert) checkOffset(offset, 8, this.length);
    		  return ieee754.read(this, offset, false, 52, 8)
    		};

    		function checkInt (buf, value, offset, ext, max, min) {
    		  if (!Buffer.isBuffer(buf)) throw new TypeError('"buffer" argument must be a Buffer instance')
    		  if (value > max || value < min) throw new RangeError('"value" argument is out of bounds')
    		  if (offset + ext > buf.length) throw new RangeError('Index out of range')
    		}

    		Buffer.prototype.writeUintLE =
    		Buffer.prototype.writeUIntLE = function writeUIntLE (value, offset, byteLength, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  byteLength = byteLength >>> 0;
    		  if (!noAssert) {
    		    const maxBytes = Math.pow(2, 8 * byteLength) - 1;
    		    checkInt(this, value, offset, byteLength, maxBytes, 0);
    		  }

    		  let mul = 1;
    		  let i = 0;
    		  this[offset] = value & 0xFF;
    		  while (++i < byteLength && (mul *= 0x100)) {
    		    this[offset + i] = (value / mul) & 0xFF;
    		  }

    		  return offset + byteLength
    		};

    		Buffer.prototype.writeUintBE =
    		Buffer.prototype.writeUIntBE = function writeUIntBE (value, offset, byteLength, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  byteLength = byteLength >>> 0;
    		  if (!noAssert) {
    		    const maxBytes = Math.pow(2, 8 * byteLength) - 1;
    		    checkInt(this, value, offset, byteLength, maxBytes, 0);
    		  }

    		  let i = byteLength - 1;
    		  let mul = 1;
    		  this[offset + i] = value & 0xFF;
    		  while (--i >= 0 && (mul *= 0x100)) {
    		    this[offset + i] = (value / mul) & 0xFF;
    		  }

    		  return offset + byteLength
    		};

    		Buffer.prototype.writeUint8 =
    		Buffer.prototype.writeUInt8 = function writeUInt8 (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 1, 0xff, 0);
    		  this[offset] = (value & 0xff);
    		  return offset + 1
    		};

    		Buffer.prototype.writeUint16LE =
    		Buffer.prototype.writeUInt16LE = function writeUInt16LE (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 2, 0xffff, 0);
    		  this[offset] = (value & 0xff);
    		  this[offset + 1] = (value >>> 8);
    		  return offset + 2
    		};

    		Buffer.prototype.writeUint16BE =
    		Buffer.prototype.writeUInt16BE = function writeUInt16BE (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 2, 0xffff, 0);
    		  this[offset] = (value >>> 8);
    		  this[offset + 1] = (value & 0xff);
    		  return offset + 2
    		};

    		Buffer.prototype.writeUint32LE =
    		Buffer.prototype.writeUInt32LE = function writeUInt32LE (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 4, 0xffffffff, 0);
    		  this[offset + 3] = (value >>> 24);
    		  this[offset + 2] = (value >>> 16);
    		  this[offset + 1] = (value >>> 8);
    		  this[offset] = (value & 0xff);
    		  return offset + 4
    		};

    		Buffer.prototype.writeUint32BE =
    		Buffer.prototype.writeUInt32BE = function writeUInt32BE (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 4, 0xffffffff, 0);
    		  this[offset] = (value >>> 24);
    		  this[offset + 1] = (value >>> 16);
    		  this[offset + 2] = (value >>> 8);
    		  this[offset + 3] = (value & 0xff);
    		  return offset + 4
    		};

    		function wrtBigUInt64LE (buf, value, offset, min, max) {
    		  checkIntBI(value, min, max, buf, offset, 7);

    		  let lo = Number(value & BigInt(0xffffffff));
    		  buf[offset++] = lo;
    		  lo = lo >> 8;
    		  buf[offset++] = lo;
    		  lo = lo >> 8;
    		  buf[offset++] = lo;
    		  lo = lo >> 8;
    		  buf[offset++] = lo;
    		  let hi = Number(value >> BigInt(32) & BigInt(0xffffffff));
    		  buf[offset++] = hi;
    		  hi = hi >> 8;
    		  buf[offset++] = hi;
    		  hi = hi >> 8;
    		  buf[offset++] = hi;
    		  hi = hi >> 8;
    		  buf[offset++] = hi;
    		  return offset
    		}

    		function wrtBigUInt64BE (buf, value, offset, min, max) {
    		  checkIntBI(value, min, max, buf, offset, 7);

    		  let lo = Number(value & BigInt(0xffffffff));
    		  buf[offset + 7] = lo;
    		  lo = lo >> 8;
    		  buf[offset + 6] = lo;
    		  lo = lo >> 8;
    		  buf[offset + 5] = lo;
    		  lo = lo >> 8;
    		  buf[offset + 4] = lo;
    		  let hi = Number(value >> BigInt(32) & BigInt(0xffffffff));
    		  buf[offset + 3] = hi;
    		  hi = hi >> 8;
    		  buf[offset + 2] = hi;
    		  hi = hi >> 8;
    		  buf[offset + 1] = hi;
    		  hi = hi >> 8;
    		  buf[offset] = hi;
    		  return offset + 8
    		}

    		Buffer.prototype.writeBigUInt64LE = defineBigIntMethod(function writeBigUInt64LE (value, offset = 0) {
    		  return wrtBigUInt64LE(this, value, offset, BigInt(0), BigInt('0xffffffffffffffff'))
    		});

    		Buffer.prototype.writeBigUInt64BE = defineBigIntMethod(function writeBigUInt64BE (value, offset = 0) {
    		  return wrtBigUInt64BE(this, value, offset, BigInt(0), BigInt('0xffffffffffffffff'))
    		});

    		Buffer.prototype.writeIntLE = function writeIntLE (value, offset, byteLength, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) {
    		    const limit = Math.pow(2, (8 * byteLength) - 1);

    		    checkInt(this, value, offset, byteLength, limit - 1, -limit);
    		  }

    		  let i = 0;
    		  let mul = 1;
    		  let sub = 0;
    		  this[offset] = value & 0xFF;
    		  while (++i < byteLength && (mul *= 0x100)) {
    		    if (value < 0 && sub === 0 && this[offset + i - 1] !== 0) {
    		      sub = 1;
    		    }
    		    this[offset + i] = ((value / mul) >> 0) - sub & 0xFF;
    		  }

    		  return offset + byteLength
    		};

    		Buffer.prototype.writeIntBE = function writeIntBE (value, offset, byteLength, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) {
    		    const limit = Math.pow(2, (8 * byteLength) - 1);

    		    checkInt(this, value, offset, byteLength, limit - 1, -limit);
    		  }

    		  let i = byteLength - 1;
    		  let mul = 1;
    		  let sub = 0;
    		  this[offset + i] = value & 0xFF;
    		  while (--i >= 0 && (mul *= 0x100)) {
    		    if (value < 0 && sub === 0 && this[offset + i + 1] !== 0) {
    		      sub = 1;
    		    }
    		    this[offset + i] = ((value / mul) >> 0) - sub & 0xFF;
    		  }

    		  return offset + byteLength
    		};

    		Buffer.prototype.writeInt8 = function writeInt8 (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 1, 0x7f, -128);
    		  if (value < 0) value = 0xff + value + 1;
    		  this[offset] = (value & 0xff);
    		  return offset + 1
    		};

    		Buffer.prototype.writeInt16LE = function writeInt16LE (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 2, 0x7fff, -32768);
    		  this[offset] = (value & 0xff);
    		  this[offset + 1] = (value >>> 8);
    		  return offset + 2
    		};

    		Buffer.prototype.writeInt16BE = function writeInt16BE (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 2, 0x7fff, -32768);
    		  this[offset] = (value >>> 8);
    		  this[offset + 1] = (value & 0xff);
    		  return offset + 2
    		};

    		Buffer.prototype.writeInt32LE = function writeInt32LE (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 4, 0x7fffffff, -2147483648);
    		  this[offset] = (value & 0xff);
    		  this[offset + 1] = (value >>> 8);
    		  this[offset + 2] = (value >>> 16);
    		  this[offset + 3] = (value >>> 24);
    		  return offset + 4
    		};

    		Buffer.prototype.writeInt32BE = function writeInt32BE (value, offset, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) checkInt(this, value, offset, 4, 0x7fffffff, -2147483648);
    		  if (value < 0) value = 0xffffffff + value + 1;
    		  this[offset] = (value >>> 24);
    		  this[offset + 1] = (value >>> 16);
    		  this[offset + 2] = (value >>> 8);
    		  this[offset + 3] = (value & 0xff);
    		  return offset + 4
    		};

    		Buffer.prototype.writeBigInt64LE = defineBigIntMethod(function writeBigInt64LE (value, offset = 0) {
    		  return wrtBigUInt64LE(this, value, offset, -BigInt('0x8000000000000000'), BigInt('0x7fffffffffffffff'))
    		});

    		Buffer.prototype.writeBigInt64BE = defineBigIntMethod(function writeBigInt64BE (value, offset = 0) {
    		  return wrtBigUInt64BE(this, value, offset, -BigInt('0x8000000000000000'), BigInt('0x7fffffffffffffff'))
    		});

    		function checkIEEE754 (buf, value, offset, ext, max, min) {
    		  if (offset + ext > buf.length) throw new RangeError('Index out of range')
    		  if (offset < 0) throw new RangeError('Index out of range')
    		}

    		function writeFloat (buf, value, offset, littleEndian, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) {
    		    checkIEEE754(buf, value, offset, 4);
    		  }
    		  ieee754.write(buf, value, offset, littleEndian, 23, 4);
    		  return offset + 4
    		}

    		Buffer.prototype.writeFloatLE = function writeFloatLE (value, offset, noAssert) {
    		  return writeFloat(this, value, offset, true, noAssert)
    		};

    		Buffer.prototype.writeFloatBE = function writeFloatBE (value, offset, noAssert) {
    		  return writeFloat(this, value, offset, false, noAssert)
    		};

    		function writeDouble (buf, value, offset, littleEndian, noAssert) {
    		  value = +value;
    		  offset = offset >>> 0;
    		  if (!noAssert) {
    		    checkIEEE754(buf, value, offset, 8);
    		  }
    		  ieee754.write(buf, value, offset, littleEndian, 52, 8);
    		  return offset + 8
    		}

    		Buffer.prototype.writeDoubleLE = function writeDoubleLE (value, offset, noAssert) {
    		  return writeDouble(this, value, offset, true, noAssert)
    		};

    		Buffer.prototype.writeDoubleBE = function writeDoubleBE (value, offset, noAssert) {
    		  return writeDouble(this, value, offset, false, noAssert)
    		};

    		// copy(targetBuffer, targetStart=0, sourceStart=0, sourceEnd=buffer.length)
    		Buffer.prototype.copy = function copy (target, targetStart, start, end) {
    		  if (!Buffer.isBuffer(target)) throw new TypeError('argument should be a Buffer')
    		  if (!start) start = 0;
    		  if (!end && end !== 0) end = this.length;
    		  if (targetStart >= target.length) targetStart = target.length;
    		  if (!targetStart) targetStart = 0;
    		  if (end > 0 && end < start) end = start;

    		  // Copy 0 bytes; we're done
    		  if (end === start) return 0
    		  if (target.length === 0 || this.length === 0) return 0

    		  // Fatal error conditions
    		  if (targetStart < 0) {
    		    throw new RangeError('targetStart out of bounds')
    		  }
    		  if (start < 0 || start >= this.length) throw new RangeError('Index out of range')
    		  if (end < 0) throw new RangeError('sourceEnd out of bounds')

    		  // Are we oob?
    		  if (end > this.length) end = this.length;
    		  if (target.length - targetStart < end - start) {
    		    end = target.length - targetStart + start;
    		  }

    		  const len = end - start;

    		  if (this === target && typeof Uint8Array.prototype.copyWithin === 'function') {
    		    // Use built-in when available, missing from IE11
    		    this.copyWithin(targetStart, start, end);
    		  } else {
    		    Uint8Array.prototype.set.call(
    		      target,
    		      this.subarray(start, end),
    		      targetStart
    		    );
    		  }

    		  return len
    		};

    		// Usage:
    		//    buffer.fill(number[, offset[, end]])
    		//    buffer.fill(buffer[, offset[, end]])
    		//    buffer.fill(string[, offset[, end]][, encoding])
    		Buffer.prototype.fill = function fill (val, start, end, encoding) {
    		  // Handle string cases:
    		  if (typeof val === 'string') {
    		    if (typeof start === 'string') {
    		      encoding = start;
    		      start = 0;
    		      end = this.length;
    		    } else if (typeof end === 'string') {
    		      encoding = end;
    		      end = this.length;
    		    }
    		    if (encoding !== undefined && typeof encoding !== 'string') {
    		      throw new TypeError('encoding must be a string')
    		    }
    		    if (typeof encoding === 'string' && !Buffer.isEncoding(encoding)) {
    		      throw new TypeError('Unknown encoding: ' + encoding)
    		    }
    		    if (val.length === 1) {
    		      const code = val.charCodeAt(0);
    		      if ((encoding === 'utf8' && code < 128) ||
    		          encoding === 'latin1') {
    		        // Fast path: If `val` fits into a single byte, use that numeric value.
    		        val = code;
    		      }
    		    }
    		  } else if (typeof val === 'number') {
    		    val = val & 255;
    		  } else if (typeof val === 'boolean') {
    		    val = Number(val);
    		  }

    		  // Invalid ranges are not set to a default, so can range check early.
    		  if (start < 0 || this.length < start || this.length < end) {
    		    throw new RangeError('Out of range index')
    		  }

    		  if (end <= start) {
    		    return this
    		  }

    		  start = start >>> 0;
    		  end = end === undefined ? this.length : end >>> 0;

    		  if (!val) val = 0;

    		  let i;
    		  if (typeof val === 'number') {
    		    for (i = start; i < end; ++i) {
    		      this[i] = val;
    		    }
    		  } else {
    		    const bytes = Buffer.isBuffer(val)
    		      ? val
    		      : Buffer.from(val, encoding);
    		    const len = bytes.length;
    		    if (len === 0) {
    		      throw new TypeError('The value "' + val +
    		        '" is invalid for argument "value"')
    		    }
    		    for (i = 0; i < end - start; ++i) {
    		      this[i + start] = bytes[i % len];
    		    }
    		  }

    		  return this
    		};

    		// CUSTOM ERRORS
    		// =============

    		// Simplified versions from Node, changed for Buffer-only usage
    		const errors = {};
    		function E (sym, getMessage, Base) {
    		  errors[sym] = class NodeError extends Base {
    		    constructor () {
    		      super();

    		      Object.defineProperty(this, 'message', {
    		        value: getMessage.apply(this, arguments),
    		        writable: true,
    		        configurable: true
    		      });

    		      // Add the error code to the name to include it in the stack trace.
    		      this.name = `${this.name} [${sym}]`;
    		      // Access the stack to generate the error message including the error code
    		      // from the name.
    		      this.stack; // eslint-disable-line no-unused-expressions
    		      // Reset the name to the actual name.
    		      delete this.name;
    		    }

    		    get code () {
    		      return sym
    		    }

    		    set code (value) {
    		      Object.defineProperty(this, 'code', {
    		        configurable: true,
    		        enumerable: true,
    		        value,
    		        writable: true
    		      });
    		    }

    		    toString () {
    		      return `${this.name} [${sym}]: ${this.message}`
    		    }
    		  };
    		}

    		E('ERR_BUFFER_OUT_OF_BOUNDS',
    		  function (name) {
    		    if (name) {
    		      return `${name} is outside of buffer bounds`
    		    }

    		    return 'Attempt to access memory outside buffer bounds'
    		  }, RangeError);
    		E('ERR_INVALID_ARG_TYPE',
    		  function (name, actual) {
    		    return `The "${name}" argument must be of type number. Received type ${typeof actual}`
    		  }, TypeError);
    		E('ERR_OUT_OF_RANGE',
    		  function (str, range, input) {
    		    let msg = `The value of "${str}" is out of range.`;
    		    let received = input;
    		    if (Number.isInteger(input) && Math.abs(input) > 2 ** 32) {
    		      received = addNumericalSeparator(String(input));
    		    } else if (typeof input === 'bigint') {
    		      received = String(input);
    		      if (input > BigInt(2) ** BigInt(32) || input < -(BigInt(2) ** BigInt(32))) {
    		        received = addNumericalSeparator(received);
    		      }
    		      received += 'n';
    		    }
    		    msg += ` It must be ${range}. Received ${received}`;
    		    return msg
    		  }, RangeError);

    		function addNumericalSeparator (val) {
    		  let res = '';
    		  let i = val.length;
    		  const start = val[0] === '-' ? 1 : 0;
    		  for (; i >= start + 4; i -= 3) {
    		    res = `_${val.slice(i - 3, i)}${res}`;
    		  }
    		  return `${val.slice(0, i)}${res}`
    		}

    		// CHECK FUNCTIONS
    		// ===============

    		function checkBounds (buf, offset, byteLength) {
    		  validateNumber(offset, 'offset');
    		  if (buf[offset] === undefined || buf[offset + byteLength] === undefined) {
    		    boundsError(offset, buf.length - (byteLength + 1));
    		  }
    		}

    		function checkIntBI (value, min, max, buf, offset, byteLength) {
    		  if (value > max || value < min) {
    		    const n = typeof min === 'bigint' ? 'n' : '';
    		    let range;
    		    {
    		      if (min === 0 || min === BigInt(0)) {
    		        range = `>= 0${n} and < 2${n} ** ${(byteLength + 1) * 8}${n}`;
    		      } else {
    		        range = `>= -(2${n} ** ${(byteLength + 1) * 8 - 1}${n}) and < 2 ** ` +
    		                `${(byteLength + 1) * 8 - 1}${n}`;
    		      }
    		    }
    		    throw new errors.ERR_OUT_OF_RANGE('value', range, value)
    		  }
    		  checkBounds(buf, offset, byteLength);
    		}

    		function validateNumber (value, name) {
    		  if (typeof value !== 'number') {
    		    throw new errors.ERR_INVALID_ARG_TYPE(name, 'number', value)
    		  }
    		}

    		function boundsError (value, length, type) {
    		  if (Math.floor(value) !== value) {
    		    validateNumber(value, type);
    		    throw new errors.ERR_OUT_OF_RANGE('offset', 'an integer', value)
    		  }

    		  if (length < 0) {
    		    throw new errors.ERR_BUFFER_OUT_OF_BOUNDS()
    		  }

    		  throw new errors.ERR_OUT_OF_RANGE('offset',
    		                                    `>= ${0} and <= ${length}`,
    		                                    value)
    		}

    		// HELPER FUNCTIONS
    		// ================

    		const INVALID_BASE64_RE = /[^+/0-9A-Za-z-_]/g;

    		function base64clean (str) {
    		  // Node takes equal signs as end of the Base64 encoding
    		  str = str.split('=')[0];
    		  // Node strips out invalid characters like \n and \t from the string, base64-js does not
    		  str = str.trim().replace(INVALID_BASE64_RE, '');
    		  // Node converts strings with length < 2 to ''
    		  if (str.length < 2) return ''
    		  // Node allows for non-padded base64 strings (missing trailing ===), base64-js does not
    		  while (str.length % 4 !== 0) {
    		    str = str + '=';
    		  }
    		  return str
    		}

    		function utf8ToBytes (string, units) {
    		  units = units || Infinity;
    		  let codePoint;
    		  const length = string.length;
    		  let leadSurrogate = null;
    		  const bytes = [];

    		  for (let i = 0; i < length; ++i) {
    		    codePoint = string.charCodeAt(i);

    		    // is surrogate component
    		    if (codePoint > 0xD7FF && codePoint < 0xE000) {
    		      // last char was a lead
    		      if (!leadSurrogate) {
    		        // no lead yet
    		        if (codePoint > 0xDBFF) {
    		          // unexpected trail
    		          if ((units -= 3) > -1) bytes.push(0xEF, 0xBF, 0xBD);
    		          continue
    		        } else if (i + 1 === length) {
    		          // unpaired lead
    		          if ((units -= 3) > -1) bytes.push(0xEF, 0xBF, 0xBD);
    		          continue
    		        }

    		        // valid lead
    		        leadSurrogate = codePoint;

    		        continue
    		      }

    		      // 2 leads in a row
    		      if (codePoint < 0xDC00) {
    		        if ((units -= 3) > -1) bytes.push(0xEF, 0xBF, 0xBD);
    		        leadSurrogate = codePoint;
    		        continue
    		      }

    		      // valid surrogate pair
    		      codePoint = (leadSurrogate - 0xD800 << 10 | codePoint - 0xDC00) + 0x10000;
    		    } else if (leadSurrogate) {
    		      // valid bmp char, but last char was a lead
    		      if ((units -= 3) > -1) bytes.push(0xEF, 0xBF, 0xBD);
    		    }

    		    leadSurrogate = null;

    		    // encode utf8
    		    if (codePoint < 0x80) {
    		      if ((units -= 1) < 0) break
    		      bytes.push(codePoint);
    		    } else if (codePoint < 0x800) {
    		      if ((units -= 2) < 0) break
    		      bytes.push(
    		        codePoint >> 0x6 | 0xC0,
    		        codePoint & 0x3F | 0x80
    		      );
    		    } else if (codePoint < 0x10000) {
    		      if ((units -= 3) < 0) break
    		      bytes.push(
    		        codePoint >> 0xC | 0xE0,
    		        codePoint >> 0x6 & 0x3F | 0x80,
    		        codePoint & 0x3F | 0x80
    		      );
    		    } else if (codePoint < 0x110000) {
    		      if ((units -= 4) < 0) break
    		      bytes.push(
    		        codePoint >> 0x12 | 0xF0,
    		        codePoint >> 0xC & 0x3F | 0x80,
    		        codePoint >> 0x6 & 0x3F | 0x80,
    		        codePoint & 0x3F | 0x80
    		      );
    		    } else {
    		      throw new Error('Invalid code point')
    		    }
    		  }

    		  return bytes
    		}

    		function asciiToBytes (str) {
    		  const byteArray = [];
    		  for (let i = 0; i < str.length; ++i) {
    		    // Node's code seems to be doing this and not & 0x7F..
    		    byteArray.push(str.charCodeAt(i) & 0xFF);
    		  }
    		  return byteArray
    		}

    		function utf16leToBytes (str, units) {
    		  let c, hi, lo;
    		  const byteArray = [];
    		  for (let i = 0; i < str.length; ++i) {
    		    if ((units -= 2) < 0) break

    		    c = str.charCodeAt(i);
    		    hi = c >> 8;
    		    lo = c % 256;
    		    byteArray.push(lo);
    		    byteArray.push(hi);
    		  }

    		  return byteArray
    		}

    		function base64ToBytes (str) {
    		  return base64.toByteArray(base64clean(str))
    		}

    		function blitBuffer (src, dst, offset, length) {
    		  let i;
    		  for (i = 0; i < length; ++i) {
    		    if ((i + offset >= dst.length) || (i >= src.length)) break
    		    dst[i + offset] = src[i];
    		  }
    		  return i
    		}

    		// ArrayBuffer or Uint8Array objects from other contexts (i.e. iframes) do not pass
    		// the `instanceof` check but they should be treated as of that type.
    		// See: https://github.com/feross/buffer/issues/166
    		function isInstance (obj, type) {
    		  return obj instanceof type ||
    		    (obj != null && obj.constructor != null && obj.constructor.name != null &&
    		      obj.constructor.name === type.name)
    		}
    		function numberIsNaN (obj) {
    		  // For IE11 support
    		  return obj !== obj // eslint-disable-line no-self-compare
    		}

    		// Create lookup table for `toString('hex')`
    		// See: https://github.com/feross/buffer/issues/219
    		const hexSliceLookupTable = (function () {
    		  const alphabet = '0123456789abcdef';
    		  const table = new Array(256);
    		  for (let i = 0; i < 16; ++i) {
    		    const i16 = i * 16;
    		    for (let j = 0; j < 16; ++j) {
    		      table[i16 + j] = alphabet[i] + alphabet[j];
    		    }
    		  }
    		  return table
    		})();

    		// Return not function with Error if BigInt not supported
    		function defineBigIntMethod (fn) {
    		  return typeof BigInt === 'undefined' ? BufferBigIntNotDefined : fn
    		}

    		function BufferBigIntNotDefined () {
    		  throw new Error('BigInt not supported')
    		} 
    	} (buffer));
    	return buffer;
    }

    var bufferExports = requireBuffer();

    /**
     * Represents the Bitcoin network configuration.
     */
    const bitcoin = {
      /**
       * The message prefix used for signing Bitcoin messages.
       */
      messagePrefix: '\x18Bitcoin Signed Message:\n',
      /**
       * The Bech32 prefix used for Bitcoin addresses.
       */
      bech32: 'bc',
      /**
       * The BIP32 key prefixes for Bitcoin.
       */
      bip32: {
        /**
         * The public key prefix for BIP32 extended public keys.
         */
        public: 0x0488b21e,
        /**
         * The private key prefix for BIP32 extended private keys.
         */
        private: 0x0488ade4,
      },
      /**
       * The prefix for Bitcoin public key hashes.
       */
      pubKeyHash: 0x00,
      /**
       * The prefix for Bitcoin script hashes.
       */
      scriptHash: 0x05,
      /**
       * The prefix for Bitcoin Wallet Import Format (WIF) private keys.
       */
      wif: 0x80,
    };

    // Reference https://github.com/bitcoin/bips/blob/master/bip-0066.mediawiki
    // Format: 0x30 [total-length] 0x02 [R-length] [R] 0x02 [S-length] [S]
    // NOTE: SIGHASH byte ignored AND restricted, truncate before use
    /**
     * Checks if the given buffer is a valid BIP66-encoded signature.
     *
     * @param buffer - The buffer to check.
     * @returns A boolean indicating whether the buffer is a valid BIP66-encoded signature.
     */
    function check(buffer) {
      if (buffer.length < 8) return false;
      if (buffer.length > 72) return false;
      if (buffer[0] !== 0x30) return false;
      if (buffer[1] !== buffer.length - 2) return false;
      if (buffer[2] !== 0x02) return false;
      const lenR = buffer[3];
      if (lenR === 0) return false;
      if (5 + lenR >= buffer.length) return false;
      if (buffer[4 + lenR] !== 0x02) return false;
      const lenS = buffer[5 + lenR];
      if (lenS === 0) return false;
      if (6 + lenR + lenS !== buffer.length) return false;
      if (buffer[4] & 0x80) return false;
      if (lenR > 1 && buffer[4] === 0x00 && !(buffer[5] & 0x80)) return false;
      if (buffer[lenR + 6] & 0x80) return false;
      if (lenS > 1 && buffer[lenR + 6] === 0x00 && !(buffer[lenR + 7] & 0x80))
        return false;
      return true;
    }

    // Define OPS enum
    var OPS$6;
    (function (OPS) {
      OPS[(OPS['OP_FALSE'] = 0)] = 'OP_FALSE';
      OPS[(OPS['OP_0'] = 0)] = 'OP_0';
      OPS[(OPS['OP_PUSHDATA1'] = 76)] = 'OP_PUSHDATA1';
      OPS[(OPS['OP_PUSHDATA2'] = 77)] = 'OP_PUSHDATA2';
      OPS[(OPS['OP_PUSHDATA4'] = 78)] = 'OP_PUSHDATA4';
      OPS[(OPS['OP_1NEGATE'] = 79)] = 'OP_1NEGATE';
      OPS[(OPS['OP_RESERVED'] = 80)] = 'OP_RESERVED';
      OPS[(OPS['OP_TRUE'] = 81)] = 'OP_TRUE';
      OPS[(OPS['OP_1'] = 81)] = 'OP_1';
      OPS[(OPS['OP_2'] = 82)] = 'OP_2';
      OPS[(OPS['OP_3'] = 83)] = 'OP_3';
      OPS[(OPS['OP_4'] = 84)] = 'OP_4';
      OPS[(OPS['OP_5'] = 85)] = 'OP_5';
      OPS[(OPS['OP_6'] = 86)] = 'OP_6';
      OPS[(OPS['OP_7'] = 87)] = 'OP_7';
      OPS[(OPS['OP_8'] = 88)] = 'OP_8';
      OPS[(OPS['OP_9'] = 89)] = 'OP_9';
      OPS[(OPS['OP_10'] = 90)] = 'OP_10';
      OPS[(OPS['OP_11'] = 91)] = 'OP_11';
      OPS[(OPS['OP_12'] = 92)] = 'OP_12';
      OPS[(OPS['OP_13'] = 93)] = 'OP_13';
      OPS[(OPS['OP_14'] = 94)] = 'OP_14';
      OPS[(OPS['OP_15'] = 95)] = 'OP_15';
      OPS[(OPS['OP_16'] = 96)] = 'OP_16';
      OPS[(OPS['OP_NOP'] = 97)] = 'OP_NOP';
      OPS[(OPS['OP_VER'] = 98)] = 'OP_VER';
      OPS[(OPS['OP_IF'] = 99)] = 'OP_IF';
      OPS[(OPS['OP_NOTIF'] = 100)] = 'OP_NOTIF';
      OPS[(OPS['OP_VERIF'] = 101)] = 'OP_VERIF';
      OPS[(OPS['OP_VERNOTIF'] = 102)] = 'OP_VERNOTIF';
      OPS[(OPS['OP_ELSE'] = 103)] = 'OP_ELSE';
      OPS[(OPS['OP_ENDIF'] = 104)] = 'OP_ENDIF';
      OPS[(OPS['OP_VERIFY'] = 105)] = 'OP_VERIFY';
      OPS[(OPS['OP_RETURN'] = 106)] = 'OP_RETURN';
      OPS[(OPS['OP_TOALTSTACK'] = 107)] = 'OP_TOALTSTACK';
      OPS[(OPS['OP_FROMALTSTACK'] = 108)] = 'OP_FROMALTSTACK';
      OPS[(OPS['OP_2DROP'] = 109)] = 'OP_2DROP';
      OPS[(OPS['OP_2DUP'] = 110)] = 'OP_2DUP';
      OPS[(OPS['OP_3DUP'] = 111)] = 'OP_3DUP';
      OPS[(OPS['OP_2OVER'] = 112)] = 'OP_2OVER';
      OPS[(OPS['OP_2ROT'] = 113)] = 'OP_2ROT';
      OPS[(OPS['OP_2SWAP'] = 114)] = 'OP_2SWAP';
      OPS[(OPS['OP_IFDUP'] = 115)] = 'OP_IFDUP';
      OPS[(OPS['OP_DEPTH'] = 116)] = 'OP_DEPTH';
      OPS[(OPS['OP_DROP'] = 117)] = 'OP_DROP';
      OPS[(OPS['OP_DUP'] = 118)] = 'OP_DUP';
      OPS[(OPS['OP_NIP'] = 119)] = 'OP_NIP';
      OPS[(OPS['OP_OVER'] = 120)] = 'OP_OVER';
      OPS[(OPS['OP_PICK'] = 121)] = 'OP_PICK';
      OPS[(OPS['OP_ROLL'] = 122)] = 'OP_ROLL';
      OPS[(OPS['OP_ROT'] = 123)] = 'OP_ROT';
      OPS[(OPS['OP_SWAP'] = 124)] = 'OP_SWAP';
      OPS[(OPS['OP_TUCK'] = 125)] = 'OP_TUCK';
      OPS[(OPS['OP_CAT'] = 126)] = 'OP_CAT';
      OPS[(OPS['OP_SUBSTR'] = 127)] = 'OP_SUBSTR';
      OPS[(OPS['OP_LEFT'] = 128)] = 'OP_LEFT';
      OPS[(OPS['OP_RIGHT'] = 129)] = 'OP_RIGHT';
      OPS[(OPS['OP_SIZE'] = 130)] = 'OP_SIZE';
      OPS[(OPS['OP_INVERT'] = 131)] = 'OP_INVERT';
      OPS[(OPS['OP_AND'] = 132)] = 'OP_AND';
      OPS[(OPS['OP_OR'] = 133)] = 'OP_OR';
      OPS[(OPS['OP_XOR'] = 134)] = 'OP_XOR';
      OPS[(OPS['OP_EQUAL'] = 135)] = 'OP_EQUAL';
      OPS[(OPS['OP_EQUALVERIFY'] = 136)] = 'OP_EQUALVERIFY';
      OPS[(OPS['OP_RESERVED1'] = 137)] = 'OP_RESERVED1';
      OPS[(OPS['OP_RESERVED2'] = 138)] = 'OP_RESERVED2';
      OPS[(OPS['OP_1ADD'] = 139)] = 'OP_1ADD';
      OPS[(OPS['OP_1SUB'] = 140)] = 'OP_1SUB';
      OPS[(OPS['OP_2MUL'] = 141)] = 'OP_2MUL';
      OPS[(OPS['OP_2DIV'] = 142)] = 'OP_2DIV';
      OPS[(OPS['OP_NEGATE'] = 143)] = 'OP_NEGATE';
      OPS[(OPS['OP_ABS'] = 144)] = 'OP_ABS';
      OPS[(OPS['OP_NOT'] = 145)] = 'OP_NOT';
      OPS[(OPS['OP_0NOTEQUAL'] = 146)] = 'OP_0NOTEQUAL';
      OPS[(OPS['OP_ADD'] = 147)] = 'OP_ADD';
      OPS[(OPS['OP_SUB'] = 148)] = 'OP_SUB';
      OPS[(OPS['OP_MUL'] = 149)] = 'OP_MUL';
      OPS[(OPS['OP_DIV'] = 150)] = 'OP_DIV';
      OPS[(OPS['OP_MOD'] = 151)] = 'OP_MOD';
      OPS[(OPS['OP_LSHIFT'] = 152)] = 'OP_LSHIFT';
      OPS[(OPS['OP_RSHIFT'] = 153)] = 'OP_RSHIFT';
      OPS[(OPS['OP_BOOLAND'] = 154)] = 'OP_BOOLAND';
      OPS[(OPS['OP_BOOLOR'] = 155)] = 'OP_BOOLOR';
      OPS[(OPS['OP_NUMEQUAL'] = 156)] = 'OP_NUMEQUAL';
      OPS[(OPS['OP_NUMEQUALVERIFY'] = 157)] = 'OP_NUMEQUALVERIFY';
      OPS[(OPS['OP_NUMNOTEQUAL'] = 158)] = 'OP_NUMNOTEQUAL';
      OPS[(OPS['OP_LESSTHAN'] = 159)] = 'OP_LESSTHAN';
      OPS[(OPS['OP_GREATERTHAN'] = 160)] = 'OP_GREATERTHAN';
      OPS[(OPS['OP_LESSTHANOREQUAL'] = 161)] = 'OP_LESSTHANOREQUAL';
      OPS[(OPS['OP_GREATERTHANOREQUAL'] = 162)] = 'OP_GREATERTHANOREQUAL';
      OPS[(OPS['OP_MIN'] = 163)] = 'OP_MIN';
      OPS[(OPS['OP_MAX'] = 164)] = 'OP_MAX';
      OPS[(OPS['OP_WITHIN'] = 165)] = 'OP_WITHIN';
      OPS[(OPS['OP_RIPEMD160'] = 166)] = 'OP_RIPEMD160';
      OPS[(OPS['OP_SHA1'] = 167)] = 'OP_SHA1';
      OPS[(OPS['OP_SHA256'] = 168)] = 'OP_SHA256';
      OPS[(OPS['OP_HASH160'] = 169)] = 'OP_HASH160';
      OPS[(OPS['OP_HASH256'] = 170)] = 'OP_HASH256';
      OPS[(OPS['OP_CODESEPARATOR'] = 171)] = 'OP_CODESEPARATOR';
      OPS[(OPS['OP_CHECKSIG'] = 172)] = 'OP_CHECKSIG';
      OPS[(OPS['OP_CHECKSIGVERIFY'] = 173)] = 'OP_CHECKSIGVERIFY';
      OPS[(OPS['OP_CHECKMULTISIG'] = 174)] = 'OP_CHECKMULTISIG';
      OPS[(OPS['OP_CHECKMULTISIGVERIFY'] = 175)] = 'OP_CHECKMULTISIGVERIFY';
      OPS[(OPS['OP_NOP1'] = 176)] = 'OP_NOP1';
      OPS[(OPS['OP_CHECKLOCKTIMEVERIFY'] = 177)] = 'OP_CHECKLOCKTIMEVERIFY';
      OPS[(OPS['OP_NOP2'] = 177)] = 'OP_NOP2';
      OPS[(OPS['OP_CHECKSEQUENCEVERIFY'] = 178)] = 'OP_CHECKSEQUENCEVERIFY';
      OPS[(OPS['OP_NOP3'] = 178)] = 'OP_NOP3';
      OPS[(OPS['OP_NOP4'] = 179)] = 'OP_NOP4';
      OPS[(OPS['OP_NOP5'] = 180)] = 'OP_NOP5';
      OPS[(OPS['OP_NOP6'] = 181)] = 'OP_NOP6';
      OPS[(OPS['OP_NOP7'] = 182)] = 'OP_NOP7';
      OPS[(OPS['OP_NOP8'] = 183)] = 'OP_NOP8';
      OPS[(OPS['OP_NOP9'] = 184)] = 'OP_NOP9';
      OPS[(OPS['OP_NOP10'] = 185)] = 'OP_NOP10';
      OPS[(OPS['OP_CHECKSIGADD'] = 186)] = 'OP_CHECKSIGADD';
      OPS[(OPS['OP_PUBKEYHASH'] = 253)] = 'OP_PUBKEYHASH';
      OPS[(OPS['OP_PUBKEY'] = 254)] = 'OP_PUBKEY';
      OPS[(OPS['OP_INVALIDOPCODE'] = 255)] = 'OP_INVALIDOPCODE';
    })(OPS$6 || (OPS$6 = {}));

    const HEX_STRINGS = "0123456789abcdefABCDEF";
    const HEX_CODES = HEX_STRINGS.split("").map((c) => c.codePointAt(0));
    const HEX_CODEPOINTS = Array(256)
        .fill(true)
        .map((_, i) => {
        const s = String.fromCodePoint(i);
        const index = HEX_STRINGS.indexOf(s);
        // ABCDEF will use 10 - 15
        return index < 0 ? undefined : index < 16 ? index : index - 6;
    });
    const ENCODER = new TextEncoder();
    const DECODER = new TextDecoder();
    function concat(arrays) {
        const totalLength = arrays.reduce((a, b) => a + b.length, 0);
        const result = new Uint8Array(totalLength);
        let offset = 0;
        for (const array of arrays) {
            result.set(array, offset);
            offset += array.length;
        }
        return result;
    }
    // There are two implementations.
    // One optimizes for length of the bytes, and uses TextDecoder.
    // One optimizes for iteration count, and appends strings.
    // This removes the overhead of TextDecoder.
    function toHex(bytes) {
        const b = bytes || new Uint8Array();
        return b.length > 512 ? _toHexLengthPerf(b) : _toHexIterPerf(b);
    }
    function _toHexIterPerf(bytes) {
        let s = "";
        for (let i = 0; i < bytes.length; ++i) {
            s += HEX_STRINGS[HEX_CODEPOINTS[HEX_CODES[bytes[i] >> 4]]];
            s += HEX_STRINGS[HEX_CODEPOINTS[HEX_CODES[bytes[i] & 15]]];
        }
        return s;
    }
    function _toHexLengthPerf(bytes) {
        const hexBytes = new Uint8Array(bytes.length * 2);
        for (let i = 0; i < bytes.length; ++i) {
            hexBytes[i * 2] = HEX_CODES[bytes[i] >> 4];
            hexBytes[i * 2 + 1] = HEX_CODES[bytes[i] & 15];
        }
        return DECODER.decode(hexBytes);
    }
    // Mimics Buffer.from(x, 'hex') logic
    // Stops on first non-hex string and returns
    // https://github.com/nodejs/node/blob/v14.18.1/src/string_bytes.cc#L246-L261
    function fromHex(hexString) {
        const hexBytes = ENCODER.encode(hexString || "");
        const resultBytes = new Uint8Array(Math.floor(hexBytes.length / 2));
        let i;
        for (i = 0; i < resultBytes.length; i++) {
            const a = HEX_CODEPOINTS[hexBytes[i * 2]];
            const b = HEX_CODEPOINTS[hexBytes[i * 2 + 1]];
            if (a === undefined || b === undefined) {
                break;
            }
            resultBytes[i] = (a << 4) | b;
        }
        return i === resultBytes.length ? resultBytes : resultBytes.slice(0, i);
    }
    // Same behavior as Buffer.compare()
    function compare(v1, v2) {
        const minLength = Math.min(v1.length, v2.length);
        for (let i = 0; i < minLength; ++i) {
            if (v1[i] !== v2[i]) {
                return v1[i] < v2[i] ? -1 : 1;
            }
        }
        return v1.length === v2.length ? 0 : v1.length > v2.length ? 1 : -1;
    }
    function writeUInt8(buffer, offset, value) {
        if (offset + 1 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        if (value > 0xff) {
            throw new Error(`The value of "value" is out of range. It must be >= 0 and <= ${0xff}. Received ${value}`);
        }
        buffer[offset] = value;
        return offset + 1;
    }
    function writeUInt16(buffer, offset, value, littleEndian) {
        if (offset + 2 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        littleEndian = littleEndian.toUpperCase();
        if (value > 0xffff) {
            throw new Error(`The value of "value" is out of range. It must be >= 0 and <= ${0xffff}. Received ${value}`);
        }
        if (littleEndian === "LE") {
            buffer[offset] = value & 0xff;
            buffer[offset + 1] = (value >> 8) & 0xff;
        }
        else {
            buffer[offset] = (value >> 8) & 0xff;
            buffer[offset + 1] = value & 0xff;
        }
        return offset + 2;
    }
    function writeUInt32(buffer, offset, value, littleEndian) {
        if (offset + 4 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        littleEndian = littleEndian.toUpperCase();
        if (value > 0xffffffff) {
            throw new Error(`The value of "value" is out of range. It must be >= 0 and <= ${0xffffffff}. Received ${value}`);
        }
        if (littleEndian === "LE") {
            buffer[offset] = value & 0xff;
            buffer[offset + 1] = (value >> 8) & 0xff;
            buffer[offset + 2] = (value >> 16) & 0xff;
            buffer[offset + 3] = (value >> 24) & 0xff;
        }
        else {
            buffer[offset] = (value >> 24) & 0xff;
            buffer[offset + 1] = (value >> 16) & 0xff;
            buffer[offset + 2] = (value >> 8) & 0xff;
            buffer[offset + 3] = value & 0xff;
        }
        return offset + 4;
    }
    function writeUInt64(buffer, offset, value, littleEndian) {
        if (offset + 8 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        littleEndian = littleEndian.toUpperCase();
        if (value > 0xffffffffffffffffn) {
            throw new Error(`The value of "value" is out of range. It must be >= 0 and <= ${0xffffffffffffffffn}. Received ${value}`);
        }
        if (littleEndian === "LE") {
            buffer[offset] = Number(value & 0xffn);
            buffer[offset + 1] = Number((value >> 8n) & 0xffn);
            buffer[offset + 2] = Number((value >> 16n) & 0xffn);
            buffer[offset + 3] = Number((value >> 24n) & 0xffn);
            buffer[offset + 4] = Number((value >> 32n) & 0xffn);
            buffer[offset + 5] = Number((value >> 40n) & 0xffn);
            buffer[offset + 6] = Number((value >> 48n) & 0xffn);
            buffer[offset + 7] = Number((value >> 56n) & 0xffn);
        }
        else {
            buffer[offset] = Number((value >> 56n) & 0xffn);
            buffer[offset + 1] = Number((value >> 48n) & 0xffn);
            buffer[offset + 2] = Number((value >> 40n) & 0xffn);
            buffer[offset + 3] = Number((value >> 32n) & 0xffn);
            buffer[offset + 4] = Number((value >> 24n) & 0xffn);
            buffer[offset + 5] = Number((value >> 16n) & 0xffn);
            buffer[offset + 6] = Number((value >> 8n) & 0xffn);
            buffer[offset + 7] = Number(value & 0xffn);
        }
        return offset + 8;
    }
    function readUInt8(buffer, offset) {
        if (offset + 1 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        return buffer[offset];
    }
    function readUInt16(buffer, offset, littleEndian) {
        if (offset + 2 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        littleEndian = littleEndian.toUpperCase();
        if (littleEndian === "LE") {
            let num = 0;
            num = (num << 8) + buffer[offset + 1];
            num = (num << 8) + buffer[offset];
            return num;
        }
        else {
            let num = 0;
            num = (num << 8) + buffer[offset];
            num = (num << 8) + buffer[offset + 1];
            return num;
        }
    }
    function readUInt32(buffer, offset, littleEndian) {
        if (offset + 4 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        littleEndian = littleEndian.toUpperCase();
        if (littleEndian === "LE") {
            let num = 0;
            num = ((num << 8) + buffer[offset + 3]) >>> 0;
            num = ((num << 8) + buffer[offset + 2]) >>> 0;
            num = ((num << 8) + buffer[offset + 1]) >>> 0;
            num = ((num << 8) + buffer[offset]) >>> 0;
            return num;
        }
        else {
            let num = 0;
            num = ((num << 8) + buffer[offset]) >>> 0;
            num = ((num << 8) + buffer[offset + 1]) >>> 0;
            num = ((num << 8) + buffer[offset + 2]) >>> 0;
            num = ((num << 8) + buffer[offset + 3]) >>> 0;
            return num;
        }
    }
    function readUInt64(buffer, offset, littleEndian) {
        if (offset + 8 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        littleEndian = littleEndian.toUpperCase();
        if (littleEndian === "LE") {
            let num = 0n;
            num = (num << 8n) + BigInt(buffer[offset + 7]);
            num = (num << 8n) + BigInt(buffer[offset + 6]);
            num = (num << 8n) + BigInt(buffer[offset + 5]);
            num = (num << 8n) + BigInt(buffer[offset + 4]);
            num = (num << 8n) + BigInt(buffer[offset + 3]);
            num = (num << 8n) + BigInt(buffer[offset + 2]);
            num = (num << 8n) + BigInt(buffer[offset + 1]);
            num = (num << 8n) + BigInt(buffer[offset]);
            return num;
        }
        else {
            let num = 0n;
            num = (num << 8n) + BigInt(buffer[offset]);
            num = (num << 8n) + BigInt(buffer[offset + 1]);
            num = (num << 8n) + BigInt(buffer[offset + 2]);
            num = (num << 8n) + BigInt(buffer[offset + 3]);
            num = (num << 8n) + BigInt(buffer[offset + 4]);
            num = (num << 8n) + BigInt(buffer[offset + 5]);
            num = (num << 8n) + BigInt(buffer[offset + 6]);
            num = (num << 8n) + BigInt(buffer[offset + 7]);
            return num;
        }
    }
    function writeInt32(buffer, offset, value, littleEndian) {
        if (offset + 4 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        if (value > 0x7fffffff || value < -2147483648) {
            throw new Error(`The value of "value" is out of range. It must be >= ${ -2147483648} and <= ${0x7fffffff}. Received ${value}`);
        }
        littleEndian = littleEndian.toUpperCase();
        if (littleEndian === "LE") {
            buffer[offset] = value & 0xff;
            buffer[offset + 1] = (value >> 8) & 0xff;
            buffer[offset + 2] = (value >> 16) & 0xff;
            buffer[offset + 3] = (value >> 24) & 0xff;
        }
        else {
            buffer[offset] = (value >> 24) & 0xff;
            buffer[offset + 1] = (value >> 16) & 0xff;
            buffer[offset + 2] = (value >> 8) & 0xff;
            buffer[offset + 3] = value & 0xff;
        }
        return offset + 4;
    }
    function writeInt64(buffer, offset, value, littleEndian) {
        if (offset + 8 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        if (value > 0x7fffffffffffffffn || value < -0x8000000000000000n) {
            throw new Error(`The value of "value" is out of range. It must be >= ${-0x8000000000000000n} and <= ${0x7fffffffffffffffn}. Received ${value}`);
        }
        littleEndian = littleEndian.toUpperCase();
        if (littleEndian === "LE") {
            buffer[offset] = Number(value & 0xffn);
            buffer[offset + 1] = Number((value >> 8n) & 0xffn);
            buffer[offset + 2] = Number((value >> 16n) & 0xffn);
            buffer[offset + 3] = Number((value >> 24n) & 0xffn);
            buffer[offset + 4] = Number((value >> 32n) & 0xffn);
            buffer[offset + 5] = Number((value >> 40n) & 0xffn);
            buffer[offset + 6] = Number((value >> 48n) & 0xffn);
            buffer[offset + 7] = Number((value >> 56n) & 0xffn);
        }
        else {
            buffer[offset] = Number((value >> 56n) & 0xffn);
            buffer[offset + 1] = Number((value >> 48n) & 0xffn);
            buffer[offset + 2] = Number((value >> 40n) & 0xffn);
            buffer[offset + 3] = Number((value >> 32n) & 0xffn);
            buffer[offset + 4] = Number((value >> 24n) & 0xffn);
            buffer[offset + 5] = Number((value >> 16n) & 0xffn);
            buffer[offset + 6] = Number((value >> 8n) & 0xffn);
            buffer[offset + 7] = Number(value & 0xffn);
        }
        return offset + 8;
    }
    function readInt32(buffer, offset, littleEndian) {
        if (offset + 4 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        littleEndian = littleEndian.toUpperCase();
        if (littleEndian === "LE") {
            const val = buffer[offset] +
                (buffer[offset + 1] << 8) +
                (buffer[offset + 2] << 16) +
                ((buffer[offset + 3] << 24) >>> 0);
            return buffer[offset + 3] <= 0x7f ? val : val - 0x100000000;
        }
        else {
            const val = ((buffer[offset] << 24) >>> 0) +
                (buffer[offset + 1] << 16) +
                (buffer[offset + 2] << 8) +
                buffer[offset + 3];
            return buffer[offset] <= 0x7f ? val : val - 0x100000000;
        }
    }
    function readInt64(buffer, offset, littleEndian) {
        if (offset + 8 > buffer.length) {
            throw new Error("Offset is outside the bounds of Uint8Array");
        }
        littleEndian = littleEndian.toUpperCase();
        let num = 0n;
        if (littleEndian === "LE") {
            num = (num << 8n) + BigInt(buffer[offset + 7]);
            num = (num << 8n) + BigInt(buffer[offset + 6]);
            num = (num << 8n) + BigInt(buffer[offset + 5]);
            num = (num << 8n) + BigInt(buffer[offset + 4]);
            num = (num << 8n) + BigInt(buffer[offset + 3]);
            num = (num << 8n) + BigInt(buffer[offset + 2]);
            num = (num << 8n) + BigInt(buffer[offset + 1]);
            num = (num << 8n) + BigInt(buffer[offset]);
            return buffer[offset + 7] <= 0x7f ? num : num - 0x10000000000000000n;
        }
        else {
            let num = 0n;
            num = (num << 8n) + BigInt(buffer[offset]);
            num = (num << 8n) + BigInt(buffer[offset + 1]);
            num = (num << 8n) + BigInt(buffer[offset + 2]);
            num = (num << 8n) + BigInt(buffer[offset + 3]);
            num = (num << 8n) + BigInt(buffer[offset + 4]);
            num = (num << 8n) + BigInt(buffer[offset + 5]);
            num = (num << 8n) + BigInt(buffer[offset + 6]);
            num = (num << 8n) + BigInt(buffer[offset + 7]);
            return buffer[offset] <= 0x7f ? num : num - 0x10000000000000000n;
        }
    }

    /**
     * Calculates the encoding length of a number used for push data in Bitcoin transactions.
     * @param i The number to calculate the encoding length for.
     * @returns The encoding length of the number.
     */
    function encodingLength$2(i) {
      return i < OPS$6.OP_PUSHDATA1 ? 1 : i <= 0xff ? 2 : i <= 0xffff ? 3 : 5;
    }
    /**
     * Encodes a number into a buffer using a variable-length encoding scheme.
     * The encoded buffer is written starting at the specified offset.
     * Returns the size of the encoded buffer.
     *
     * @param buffer - The buffer to write the encoded data into.
     * @param num - The number to encode.
     * @param offset - The offset at which to start writing the encoded buffer.
     * @returns The size of the encoded buffer.
     */
    function encode$3(buffer, num, offset) {
      const size = encodingLength$2(num);
      // ~6 bit
      if (size === 1) {
        writeUInt8(buffer, offset, num);
        // 8 bit
      } else if (size === 2) {
        writeUInt8(buffer, offset, OPS$6.OP_PUSHDATA1);
        writeUInt8(buffer, offset + 1, num);
        // 16 bit
      } else if (size === 3) {
        writeUInt8(buffer, offset, OPS$6.OP_PUSHDATA2);
        writeUInt16(buffer, offset + 1, num, 'LE');
        // 32 bit
      } else {
        writeUInt8(buffer, offset, OPS$6.OP_PUSHDATA4);
        writeUInt32(buffer, offset + 1, num, 'LE');
      }
      return size;
    }
    /**
     * Decodes a buffer and returns information about the opcode, number, and size.
     * @param buffer - The buffer to decode.
     * @param offset - The offset within the buffer to start decoding.
     * @returns An object containing the opcode, number, and size, or null if decoding fails.
     */
    function decode$2(buffer, offset) {
      const opcode = readUInt8(buffer, offset);
      let num;
      let size;
      // ~6 bit
      if (opcode < OPS$6.OP_PUSHDATA1) {
        num = opcode;
        size = 1;
        // 8 bit
      } else if (opcode === OPS$6.OP_PUSHDATA1) {
        if (offset + 2 > buffer.length) return null;
        num = readUInt8(buffer, offset + 1);
        size = 2;
        // 16 bit
      } else if (opcode === OPS$6.OP_PUSHDATA2) {
        if (offset + 3 > buffer.length) return null;
        num = readUInt16(buffer, offset + 1, 'LE');
        size = 3;
        // 32 bit
      } else {
        if (offset + 5 > buffer.length) return null;
        if (opcode !== OPS$6.OP_PUSHDATA4) throw new Error('Unexpected opcode');
        num = readUInt32(buffer, offset + 1, 'LE');
        size = 5;
      }
      return {
        opcode,
        number: num,
        size,
      };
    }

    function scriptNumSize(i) {
      return i > 0x7fffffff
        ? 5
        : i > 0x7fffff
          ? 4
          : i > 0x7fff
            ? 3
            : i > 0x7f
              ? 2
              : i > 0x00
                ? 1
                : 0;
    }
    /**
     * Encodes a number into a Uint8Array using a specific format.
     *
     * @param _number - The number to encode.
     * @returns The encoded number as a Uint8Array.
     */
    function encode$2(_number) {
      let value = Math.abs(_number);
      const size = scriptNumSize(value);
      const buffer = new Uint8Array(size);
      const negative = _number < 0;
      for (let i = 0; i < size; ++i) {
        writeUInt8(buffer, i, value & 0xff);
        value >>= 8;
      }
      if (buffer[size - 1] & 0x80) {
        writeUInt8(buffer, size - 1, negative ? 0x80 : 0x00);
      } else if (negative) {
        buffer[size - 1] |= 0x80;
      }
      return buffer;
    }

    //#region src/storages/globalConfig/globalConfig.ts
    const DEFAULT_CONFIG = {
    	lang: void 0,
    	message: void 0,
    	abortEarly: void 0,
    	abortPipeEarly: void 0
    };
    /**
    * Returns the global configuration.
    *
    * @param config The config to merge.
    *
    * @returns The configuration.
    */
    /* @__NO_SIDE_EFFECTS__ */
    function getGlobalConfig(config$1) {
    	return DEFAULT_CONFIG;
    }

    //#endregion
    //#region src/storages/globalMessage/globalMessage.ts
    let store$3;
    /**
    * Returns a global error message.
    *
    * @param lang The language of the message.
    *
    * @returns The error message.
    */
    /* @__NO_SIDE_EFFECTS__ */
    function getGlobalMessage(lang) {
    	return store$3?.get(lang);
    }

    //#endregion
    //#region src/storages/schemaMessage/schemaMessage.ts
    let store$2;
    /**
    * Returns a schema error message.
    *
    * @param lang The language of the message.
    *
    * @returns The error message.
    */
    /* @__NO_SIDE_EFFECTS__ */
    function getSchemaMessage(lang) {
    	return store$2?.get(lang);
    }

    //#endregion
    //#region src/storages/specificMessage/specificMessage.ts
    let store$1;
    /**
    * Returns a specific error message.
    *
    * @param reference The identifier reference.
    * @param lang The language of the message.
    *
    * @returns The error message.
    */
    /* @__NO_SIDE_EFFECTS__ */
    function getSpecificMessage(reference, lang) {
    	return store$1?.get(reference)?.get(lang);
    }

    //#endregion
    //#region src/utils/_stringify/_stringify.ts
    /**
    * Stringifies an unknown input to a literal or type string.
    *
    * @param input The unknown input.
    *
    * @returns A literal or type string.
    *
    * @internal
    */
    /* @__NO_SIDE_EFFECTS__ */
    function _stringify(input) {
    	const type = typeof input;
    	if (type === "string") return `"${input}"`;
    	if (type === "number" || type === "bigint" || type === "boolean") return `${input}`;
    	if (type === "object" || type === "function") return (input && Object.getPrototypeOf(input)?.constructor?.name) ?? "null";
    	return type;
    }

    //#endregion
    //#region src/utils/_addIssue/_addIssue.ts
    /**
    * Adds an issue to the dataset.
    *
    * @param context The issue context.
    * @param label The issue label.
    * @param dataset The input dataset.
    * @param config The configuration.
    * @param other The optional props.
    *
    * @internal
    */
    function _addIssue(context, label, dataset, config$1, other) {
    	const input = other && "input" in other ? other.input : dataset.value;
    	const expected = other?.expected ?? context.expects ?? null;
    	const received = other?.received ?? /* @__PURE__ */ _stringify(input);
    	const issue = {
    		kind: context.kind,
    		type: context.type,
    		input,
    		expected,
    		received,
    		message: `Invalid ${label}: ${expected ? `Expected ${expected} but r` : "R"}eceived ${received}`,
    		requirement: context.requirement,
    		path: other?.path,
    		issues: other?.issues,
    		lang: config$1.lang,
    		abortEarly: config$1.abortEarly,
    		abortPipeEarly: config$1.abortPipeEarly
    	};
    	const isSchema = context.kind === "schema";
    	const message$1 = other?.message ?? context.message ?? /* @__PURE__ */ getSpecificMessage(context.reference, issue.lang) ?? (isSchema ? /* @__PURE__ */ getSchemaMessage(issue.lang) : null) ?? config$1.message ?? /* @__PURE__ */ getGlobalMessage(issue.lang);
    	if (message$1 !== void 0) issue.message = typeof message$1 === "function" ? message$1(issue) : message$1;
    	if (isSchema) dataset.typed = false;
    	if (dataset.issues) dataset.issues.push(issue);
    	else dataset.issues = [issue];
    }

    //#endregion
    //#region src/utils/_getStandardProps/_getStandardProps.ts
    const _standardCache = /* @__PURE__ */ new WeakMap();
    /**
    * Returns the Standard Schema properties.
    *
    * @param context The schema context.
    *
    * @returns The Standard Schema properties.
    */
    /* @__NO_SIDE_EFFECTS__ */
    function _getStandardProps(context) {
    	let cached = _standardCache.get(context);
    	if (!cached) {
    		cached = {
    			version: 1,
    			vendor: "valibot",
    			validate(value$1) {
    				return context["~run"]({ value: value$1 }, /* @__PURE__ */ getGlobalConfig());
    			}
    		};
    		_standardCache.set(context, cached);
    	}
    	return cached;
    }

    //#endregion
    //#region src/utils/_joinExpects/_joinExpects.ts
    /**
    * Joins multiple `expects` values with the given separator.
    *
    * @param values The `expects` values.
    * @param separator The separator.
    *
    * @returns The joined `expects` property.
    *
    * @internal
    */
    /* @__NO_SIDE_EFFECTS__ */
    function _joinExpects(values$1, separator) {
    	const list = [...new Set(values$1)];
    	if (list.length > 1) return `(${list.join(` ${separator} `)})`;
    	return list[0] ?? "never";
    }

    //#endregion
    //#region src/utils/ValiError/ValiError.ts
    /**
    * A Valibot error with useful information.
    */
    var ValiError = class extends Error {
    	/**
    	* Creates a Valibot error with useful information.
    	*
    	* @param issues The error issues.
    	*/
    	constructor(issues) {
    		super(issues[0].message);
    		this.name = "ValiError";
    		this.issues = issues;
    	}
    };

    //#endregion
    //#region src/actions/everyItem/everyItem.ts
    /* @__NO_SIDE_EFFECTS__ */
    function everyItem(requirement, message$1) {
    	return {
    		kind: "validation",
    		type: "every_item",
    		reference: everyItem,
    		async: false,
    		expects: null,
    		requirement,
    		message: message$1,
    		"~run"(dataset, config$1) {
    			if (dataset.typed && !dataset.value.every(this.requirement)) _addIssue(this, "item", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/actions/integer/integer.ts
    /* @__NO_SIDE_EFFECTS__ */
    function integer(message$1) {
    	return {
    		kind: "validation",
    		type: "integer",
    		reference: integer,
    		async: false,
    		expects: null,
    		requirement: Number.isInteger,
    		message: message$1,
    		"~run"(dataset, config$1) {
    			if (dataset.typed && !this.requirement(dataset.value)) _addIssue(this, "integer", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/actions/length/length.ts
    /* @__NO_SIDE_EFFECTS__ */
    function length(requirement, message$1) {
    	return {
    		kind: "validation",
    		type: "length",
    		reference: length,
    		async: false,
    		expects: `${requirement}`,
    		requirement,
    		message: message$1,
    		"~run"(dataset, config$1) {
    			if (dataset.typed && dataset.value.length !== this.requirement) _addIssue(this, "length", dataset, config$1, { received: `${dataset.value.length}` });
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/actions/maxValue/maxValue.ts
    /* @__NO_SIDE_EFFECTS__ */
    function maxValue(requirement, message$1) {
    	return {
    		kind: "validation",
    		type: "max_value",
    		reference: maxValue,
    		async: false,
    		expects: `<=${requirement instanceof Date ? requirement.toJSON() : /* @__PURE__ */ _stringify(requirement)}`,
    		requirement,
    		message: message$1,
    		"~run"(dataset, config$1) {
    			if (dataset.typed && !(dataset.value <= this.requirement)) _addIssue(this, "value", dataset, config$1, { received: dataset.value instanceof Date ? dataset.value.toJSON() : /* @__PURE__ */ _stringify(dataset.value) });
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/actions/minValue/minValue.ts
    /* @__NO_SIDE_EFFECTS__ */
    function minValue(requirement, message$1) {
    	return {
    		kind: "validation",
    		type: "min_value",
    		reference: minValue,
    		async: false,
    		expects: `>=${requirement instanceof Date ? requirement.toJSON() : /* @__PURE__ */ _stringify(requirement)}`,
    		requirement,
    		message: message$1,
    		"~run"(dataset, config$1) {
    			if (dataset.typed && !(dataset.value >= this.requirement)) _addIssue(this, "value", dataset, config$1, { received: dataset.value instanceof Date ? dataset.value.toJSON() : /* @__PURE__ */ _stringify(dataset.value) });
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/const.ts
    const ABORT_EARLY_CONFIG = { abortEarly: true };

    //#endregion
    //#region src/methods/getFallback/getFallback.ts
    /**
    * Returns the fallback value of the schema.
    *
    * @param schema The schema to get it from.
    * @param dataset The output dataset if available.
    * @param config The config if available.
    *
    * @returns The fallback value.
    */
    /* @__NO_SIDE_EFFECTS__ */
    function getFallback(schema, dataset, config$1) {
    	return typeof schema.fallback === "function" ? schema.fallback(dataset, config$1) : schema.fallback;
    }

    //#endregion
    //#region src/methods/getDefault/getDefault.ts
    /**
    * Returns the default value of the schema.
    *
    * @param schema The schema to get it from.
    * @param dataset The input dataset if available.
    * @param config The config if available.
    *
    * @returns The default value.
    */
    /* @__NO_SIDE_EFFECTS__ */
    function getDefault(schema, dataset, config$1) {
    	return typeof schema.default === "function" ? schema.default(dataset, config$1) : schema.default;
    }

    //#endregion
    //#region src/methods/is/is.ts
    /**
    * Checks if the input matches the schema. By using a type predicate, this
    * function can be used as a type guard.
    *
    * @param schema The schema to be used.
    * @param input The input to be tested.
    *
    * @returns Whether the input matches the schema.
    */
    /* @__NO_SIDE_EFFECTS__ */
    function is(schema, input) {
    	return !schema["~run"]({ value: input }, ABORT_EARLY_CONFIG).issues;
    }

    //#endregion
    //#region src/schemas/any/any.ts
    /**
    * Creates an any schema.
    *
    * Hint: This schema function exists only for completeness and is not
    * recommended in practice. Instead, `unknown` should be used to accept
    * unknown data.
    *
    * @returns An any schema.
    */
    /* @__NO_SIDE_EFFECTS__ */
    function any() {
    	return {
    		kind: "schema",
    		type: "any",
    		reference: any,
    		expects: "any",
    		async: false,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset) {
    			dataset.typed = true;
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/schemas/array/array.ts
    /* @__NO_SIDE_EFFECTS__ */
    function array(item, message$1) {
    	return {
    		kind: "schema",
    		type: "array",
    		reference: array,
    		expects: "Array",
    		async: false,
    		item,
    		message: message$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			const input = dataset.value;
    			if (Array.isArray(input)) {
    				dataset.typed = true;
    				dataset.value = [];
    				for (let key = 0; key < input.length; key++) {
    					const value$1 = input[key];
    					const itemDataset = this.item["~run"]({ value: value$1 }, config$1);
    					if (itemDataset.issues) {
    						const pathItem = {
    							type: "array",
    							origin: "value",
    							input,
    							key,
    							value: value$1
    						};
    						for (const issue of itemDataset.issues) {
    							if (issue.path) issue.path.unshift(pathItem);
    							else issue.path = [pathItem];
    							dataset.issues?.push(issue);
    						}
    						if (!dataset.issues) dataset.issues = itemDataset.issues;
    						if (config$1.abortEarly) {
    							dataset.typed = false;
    							break;
    						}
    					}
    					if (!itemDataset.typed) dataset.typed = false;
    					dataset.value.push(itemDataset.value);
    				}
    			} else _addIssue(this, "type", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/schemas/bigint/bigint.ts
    /* @__NO_SIDE_EFFECTS__ */
    function bigint(message$1) {
    	return {
    		kind: "schema",
    		type: "bigint",
    		reference: bigint,
    		expects: "bigint",
    		async: false,
    		message: message$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			if (typeof dataset.value === "bigint") dataset.typed = true;
    			else _addIssue(this, "type", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/schemas/custom/custom.ts
    /* @__NO_SIDE_EFFECTS__ */
    function custom(check$1, message$1) {
    	return {
    		kind: "schema",
    		type: "custom",
    		reference: custom,
    		expects: "unknown",
    		async: false,
    		check: check$1,
    		message: message$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			if (this.check(dataset.value)) dataset.typed = true;
    			else _addIssue(this, "type", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/schemas/instance/instance.ts
    /* @__NO_SIDE_EFFECTS__ */
    function instance(class_, message$1) {
    	return {
    		kind: "schema",
    		type: "instance",
    		reference: instance,
    		expects: class_.name,
    		async: false,
    		class: class_,
    		message: message$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			if (dataset.value instanceof this.class) dataset.typed = true;
    			else _addIssue(this, "type", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/schemas/nullable/nullable.ts
    /* @__NO_SIDE_EFFECTS__ */
    function nullable(wrapped, default_) {
    	return {
    		kind: "schema",
    		type: "nullable",
    		reference: nullable,
    		expects: `(${wrapped.expects} | null)`,
    		async: false,
    		wrapped,
    		default: default_,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			if (dataset.value === null) {
    				if (this.default !== void 0) dataset.value = /* @__PURE__ */ getDefault(this, dataset, config$1);
    				if (dataset.value === null) {
    					dataset.typed = true;
    					return dataset;
    				}
    			}
    			return this.wrapped["~run"](dataset, config$1);
    		}
    	};
    }

    //#endregion
    //#region src/schemas/nullish/nullish.ts
    /* @__NO_SIDE_EFFECTS__ */
    function nullish(wrapped, default_) {
    	return {
    		kind: "schema",
    		type: "nullish",
    		reference: nullish,
    		expects: `(${wrapped.expects} | null | undefined)`,
    		async: false,
    		wrapped,
    		default: default_,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			if (dataset.value === null || dataset.value === void 0) {
    				if (this.default !== void 0) dataset.value = /* @__PURE__ */ getDefault(this, dataset, config$1);
    				if (dataset.value === null || dataset.value === void 0) {
    					dataset.typed = true;
    					return dataset;
    				}
    			}
    			return this.wrapped["~run"](dataset, config$1);
    		}
    	};
    }

    //#endregion
    //#region src/schemas/number/number.ts
    /* @__NO_SIDE_EFFECTS__ */
    function number(message$1) {
    	return {
    		kind: "schema",
    		type: "number",
    		reference: number,
    		expects: "number",
    		async: false,
    		message: message$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			if (typeof dataset.value === "number" && !isNaN(dataset.value)) dataset.typed = true;
    			else _addIssue(this, "type", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/schemas/object/object.ts
    /* @__NO_SIDE_EFFECTS__ */
    function object(entries$1, message$1) {
    	return {
    		kind: "schema",
    		type: "object",
    		reference: object,
    		expects: "Object",
    		async: false,
    		entries: entries$1,
    		message: message$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			const input = dataset.value;
    			if (input && typeof input === "object") {
    				dataset.typed = true;
    				dataset.value = {};
    				for (const key in this.entries) {
    					const valueSchema = this.entries[key];
    					if (key in input || (valueSchema.type === "exact_optional" || valueSchema.type === "optional" || valueSchema.type === "nullish") && valueSchema.default !== void 0) {
    						const value$1 = key in input ? input[key] : /* @__PURE__ */ getDefault(valueSchema);
    						const valueDataset = valueSchema["~run"]({ value: value$1 }, config$1);
    						if (valueDataset.issues) {
    							const pathItem = {
    								type: "object",
    								origin: "value",
    								input,
    								key,
    								value: value$1
    							};
    							for (const issue of valueDataset.issues) {
    								if (issue.path) issue.path.unshift(pathItem);
    								else issue.path = [pathItem];
    								dataset.issues?.push(issue);
    							}
    							if (!dataset.issues) dataset.issues = valueDataset.issues;
    							if (config$1.abortEarly) {
    								dataset.typed = false;
    								break;
    							}
    						}
    						if (!valueDataset.typed) dataset.typed = false;
    						dataset.value[key] = valueDataset.value;
    					} else if (valueSchema.fallback !== void 0) dataset.value[key] = /* @__PURE__ */ getFallback(valueSchema);
    					else if (valueSchema.type !== "exact_optional" && valueSchema.type !== "optional" && valueSchema.type !== "nullish") {
    						_addIssue(this, "key", dataset, config$1, {
    							input: void 0,
    							expected: `"${key}"`,
    							path: [{
    								type: "object",
    								origin: "key",
    								input,
    								key,
    								value: input[key]
    							}]
    						});
    						if (config$1.abortEarly) break;
    					}
    				}
    			} else _addIssue(this, "type", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/schemas/optional/optional.ts
    /* @__NO_SIDE_EFFECTS__ */
    function optional(wrapped, default_) {
    	return {
    		kind: "schema",
    		type: "optional",
    		reference: optional,
    		expects: `(${wrapped.expects} | undefined)`,
    		async: false,
    		wrapped,
    		default: default_,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			if (dataset.value === void 0) {
    				if (this.default !== void 0) dataset.value = /* @__PURE__ */ getDefault(this, dataset, config$1);
    				if (dataset.value === void 0) {
    					dataset.typed = true;
    					return dataset;
    				}
    			}
    			return this.wrapped["~run"](dataset, config$1);
    		}
    	};
    }

    //#endregion
    //#region src/schemas/string/string.ts
    /* @__NO_SIDE_EFFECTS__ */
    function string(message$1) {
    	return {
    		kind: "schema",
    		type: "string",
    		reference: string,
    		expects: "string",
    		async: false,
    		message: message$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			if (typeof dataset.value === "string") dataset.typed = true;
    			else _addIssue(this, "type", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/schemas/tuple/tuple.ts
    /* @__NO_SIDE_EFFECTS__ */
    function tuple(items, message$1) {
    	return {
    		kind: "schema",
    		type: "tuple",
    		reference: tuple,
    		expects: "Array",
    		async: false,
    		items,
    		message: message$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			const input = dataset.value;
    			if (Array.isArray(input)) {
    				dataset.typed = true;
    				dataset.value = [];
    				for (let key = 0; key < this.items.length; key++) {
    					const value$1 = input[key];
    					const itemDataset = this.items[key]["~run"]({ value: value$1 }, config$1);
    					if (itemDataset.issues) {
    						const pathItem = {
    							type: "array",
    							origin: "value",
    							input,
    							key,
    							value: value$1
    						};
    						for (const issue of itemDataset.issues) {
    							if (issue.path) issue.path.unshift(pathItem);
    							else issue.path = [pathItem];
    							dataset.issues?.push(issue);
    						}
    						if (!dataset.issues) dataset.issues = itemDataset.issues;
    						if (config$1.abortEarly) {
    							dataset.typed = false;
    							break;
    						}
    					}
    					if (!itemDataset.typed) dataset.typed = false;
    					dataset.value.push(itemDataset.value);
    				}
    			} else _addIssue(this, "type", dataset, config$1);
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/schemas/union/utils/_subIssues/_subIssues.ts
    /**
    * Returns the sub issues of the provided datasets for the union issue.
    *
    * @param datasets The datasets.
    *
    * @returns The sub issues.
    *
    * @internal
    */
    /* @__NO_SIDE_EFFECTS__ */
    function _subIssues(datasets) {
    	let issues;
    	if (datasets) for (const dataset of datasets) if (issues) for (const issue of dataset.issues) issues.push(issue);
    	else issues = dataset.issues;
    	return issues;
    }

    //#endregion
    //#region src/schemas/union/union.ts
    /* @__NO_SIDE_EFFECTS__ */
    function union(options, message$1) {
    	return {
    		kind: "schema",
    		type: "union",
    		reference: union,
    		expects: /* @__PURE__ */ _joinExpects(options.map((option) => option.expects), "|"),
    		async: false,
    		options,
    		message: message$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			let validDataset;
    			let typedDatasets;
    			let untypedDatasets;
    			for (const schema of this.options) {
    				const optionDataset = schema["~run"]({ value: dataset.value }, config$1);
    				if (optionDataset.typed) if (optionDataset.issues) if (typedDatasets) typedDatasets.push(optionDataset);
    				else typedDatasets = [optionDataset];
    				else {
    					validDataset = optionDataset;
    					break;
    				}
    				else if (untypedDatasets) untypedDatasets.push(optionDataset);
    				else untypedDatasets = [optionDataset];
    			}
    			if (validDataset) return validDataset;
    			if (typedDatasets) {
    				if (typedDatasets.length === 1) return typedDatasets[0];
    				_addIssue(this, "type", dataset, config$1, { issues: /* @__PURE__ */ _subIssues(typedDatasets) });
    				dataset.typed = true;
    			} else if (untypedDatasets?.length === 1) return untypedDatasets[0];
    			else _addIssue(this, "type", dataset, config$1, { issues: /* @__PURE__ */ _subIssues(untypedDatasets) });
    			return dataset;
    		}
    	};
    }

    //#endregion
    //#region src/methods/parse/parse.ts
    /**
    * Parses an unknown input based on a schema.
    *
    * @param schema The schema to be used.
    * @param input The input to be parsed.
    * @param config The parse configuration.
    *
    * @returns The parsed input.
    */
    function parse(schema, input, config$1) {
    	const dataset = schema["~run"]({ value: input }, /* @__PURE__ */ getGlobalConfig());
    	if (dataset.issues) throw new ValiError(dataset.issues);
    	return dataset.value;
    }

    //#endregion
    //#region src/methods/partial/partial.ts
    /* @__NO_SIDE_EFFECTS__ */
    function partial(schema, keys) {
    	const entries$1 = {};
    	for (const key in schema.entries) entries$1[key] = /* @__PURE__ */ optional(schema.entries[key]) ;
    	return {
    		...schema,
    		entries: entries$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		}
    	};
    }

    //#endregion
    //#region src/methods/pipe/pipe.ts
    /* @__NO_SIDE_EFFECTS__ */
    function pipe(...pipe$1) {
    	return {
    		...pipe$1[0],
    		pipe: pipe$1,
    		get "~standard"() {
    			return /* @__PURE__ */ _getStandardProps(this);
    		},
    		"~run"(dataset, config$1) {
    			for (const item of pipe$1) if (item.kind !== "metadata") {
    				if (dataset.issues && (item.kind === "schema" || item.kind === "transformation")) {
    					dataset.typed = false;
    					break;
    				}
    				if (!dataset.issues || !config$1.abortEarly && !config$1.abortPipeEarly) dataset = item["~run"](dataset, config$1);
    			}
    			return dataset;
    		}
    	};
    }

    const ZERO32 = new Uint8Array(32);
    const EC_P = fromHex(
      'fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f',
    );
    const NBufferSchemaFactory = size =>
      pipe(instance(Uint8Array), length(size));
    /**
     * Checks if two arrays of Buffers are equal.
     * @param a - The first array of Buffers.
     * @param b - The second array of Buffers.
     * @returns True if the arrays are equal, false otherwise.
     */
    function stacksEqual(a, b) {
      if (a.length !== b.length) return false;
      return a.every((x, i) => {
        return compare(x, b[i]) === 0;
      });
    }
    /**
     * Checks if the given value is a valid elliptic curve point.
     * @param p - The value to check.
     * @returns True if the value is a valid elliptic curve point, false otherwise.
     */
    function isPoint(p) {
      if (!(p instanceof Uint8Array)) return false;
      if (p.length < 33) return false;
      const t = p[0];
      const x = p.slice(1, 33);
      if (compare(ZERO32, x) === 0) return false;
      if (compare(x, EC_P) >= 0) return false;
      if ((t === 0x02 || t === 0x03) && p.length === 33) {
        return true;
      }
      const y = p.slice(33);
      if (compare(ZERO32, y) === 0) return false;
      if (compare(y, EC_P) >= 0) return false;
      if (t === 0x04 && p.length === 65) return true;
      return false;
    }
    const TAPLEAF_VERSION_MASK = 0xfe;
    function isTapleaf(o) {
      if (!o || !('output' in o)) return false;
      if (!(o.output instanceof Uint8Array)) return false;
      if (o.version !== undefined)
        return (o.version & TAPLEAF_VERSION_MASK) === o.version;
      return true;
    }
    function isTaptree(scriptTree) {
      if (!Array.isArray(scriptTree)) return isTapleaf(scriptTree);
      if (scriptTree.length !== 2) return false;
      return scriptTree.every(t => isTaptree(t));
    }
    const Buffer256bitSchema = NBufferSchemaFactory(32);
    const Hash160bitSchema = NBufferSchemaFactory(20);
    const Hash256bitSchema = NBufferSchemaFactory(32);
    const BufferSchema = instance(Uint8Array);
    const UInt8Schema = pipe(
      number(),
      integer(),
      minValue(0),
      maxValue(0xff),
    );
    const UInt32Schema = pipe(
      number(),
      integer(),
      minValue(0),
      maxValue(0xffffffff),
    );
    const SatoshiSchema = pipe(
      bigint(),
      minValue(0n),
      maxValue(0x7fffffffffffffffn),
    );
    const NullablePartial = a =>
      object(
        Object.entries(a).reduce(
          (acc, next) => ({ ...acc, [next[0]]: nullish(next[1]) }),
          {},
        ),
      );

    /**
     * Script tools module for working with Bitcoin scripts.
     * Provides utilities such as decompiling, compiling, converting to/from ASM, stack manipulation,
     * and script validation functions.
     *
     * @packageDocumentation
     */
    /** Base opcode for OP_INT values. */
    const OP_INT_BASE = OPS$6.OP_RESERVED; // OP_1 - 1
    /** Validation schema for a Bitcoin script stack. */
    const StackSchema = array(union([instance(Uint8Array), number()]));
    /**
     * Determines if a value corresponds to an OP_INT opcode.
     *
     * @param value - The opcode to check.
     * @returns True if the value is an OP_INT, false otherwise.
     */
    function isOPInt(value) {
      return (
        is(number(), value) &&
        (value === OPS$6.OP_0 ||
          (value >= OPS$6.OP_1 && value <= OPS$6.OP_16) ||
          value === OPS$6.OP_1NEGATE)
      );
    }
    /**
     * Checks if a script chunk is push-only (contains only data or OP_INT opcodes).
     *
     * @param value - The chunk to check.
     * @returns True if the chunk is push-only, false otherwise.
     */
    function isPushOnlyChunk(value) {
      return is(BufferSchema, value) || isOPInt(value);
    }
    /**
     * Determines if a stack consists of only push operations.
     *
     * @param value - The stack to check.
     * @returns True if all elements in the stack are push-only, false otherwise.
     */
    function isPushOnly(value) {
      return is(pipe(any(), everyItem(isPushOnlyChunk)), value);
    }
    /**
     * Counts the number of non-push-only opcodes in a stack.
     *
     * @param value - The stack to analyze.
     * @returns The count of non-push-only opcodes.
     */
    function countNonPushOnlyOPs(value) {
      return value.length - value.filter(isPushOnlyChunk).length;
    }
    /**
     * Converts a minimal script buffer to its corresponding opcode, if applicable.
     *
     * @param buffer - The buffer to check.
     * @returns The corresponding opcode or undefined if not minimal.
     */
    function asMinimalOP(buffer) {
      if (buffer.length === 0) return OPS$6.OP_0;
      if (buffer.length !== 1) return;
      if (buffer[0] >= 1 && buffer[0] <= 16) return OP_INT_BASE + buffer[0];
      if (buffer[0] === 0x81) return OPS$6.OP_1NEGATE;
    }
    /**
     * Determines if a buffer or stack is a Uint8Array.
     *
     * @param buf - The buffer or stack to check.
     * @returns True if the input is a Uint8Array, false otherwise.
     */
    function chunksIsBuffer(buf) {
      return buf instanceof Uint8Array;
    }
    /**
     * Determines if a buffer or stack is a valid stack.
     *
     * @param buf - The buffer or stack to check.
     * @returns True if the input is a stack, false otherwise.
     */
    function chunksIsArray(buf) {
      return is(StackSchema, buf);
    }
    /**
     * Determines if a single chunk is a Uint8Array.
     *
     * @param buf - The chunk to check.
     * @returns True if the chunk is a Uint8Array, false otherwise.
     */
    function singleChunkIsBuffer(buf) {
      return buf instanceof Uint8Array;
    }
    /**
     * Compiles an array of script chunks into a Uint8Array.
     *
     * @param chunks - The chunks to compile.
     * @returns The compiled script as a Uint8Array.
     * @throws Error if compilation fails.
     */
    function compile(chunks) {
      if (chunksIsBuffer(chunks)) return chunks;
      parse(StackSchema, chunks);
      const bufferSize = chunks.reduce((accum, chunk) => {
        if (singleChunkIsBuffer(chunk)) {
          // adhere to BIP62.3, minimal push policy
          if (chunk.length === 1 && asMinimalOP(chunk) !== undefined) {
            return accum + 1;
          }
          return accum + encodingLength$2(chunk.length) + chunk.length;
        }
        return accum + 1;
      }, 0);
      const buffer = new Uint8Array(bufferSize);
      let offset = 0;
      chunks.forEach(chunk => {
        if (singleChunkIsBuffer(chunk)) {
          // adhere to BIP62.3, minimal push policy
          const opcode = asMinimalOP(chunk);
          if (opcode !== undefined) {
            writeUInt8(buffer, offset, opcode);
            offset += 1;
            return;
          }
          offset += encode$3(buffer, chunk.length, offset);
          buffer.set(chunk, offset);
          offset += chunk.length;
          // opcode
        } else {
          writeUInt8(buffer, offset, chunk);
          offset += 1;
        }
      });
      if (offset !== buffer.length) throw new Error('Could not decode chunks');
      return buffer;
    }
    /**
     * Decompiles a script buffer into an array of chunks.
     *
     * @param buffer - The script buffer to decompile.
     * @returns The decompiled chunks or null if decompilation fails.
     */
    function decompile(buffer) {
      if (chunksIsArray(buffer)) return buffer;
      parse(BufferSchema, buffer);
      const chunks = [];
      let i = 0;
      while (i < buffer.length) {
        const opcode = buffer[i];
        if (opcode > OPS$6.OP_0 && opcode <= OPS$6.OP_PUSHDATA4) {
          const d = decode$2(buffer, i);
          // did reading a pushDataInt fail?
          if (d === null) return null;
          i += d.size;
          // attempt to read too much data?
          if (i + d.number > buffer.length) return null;
          const data = buffer.slice(i, i + d.number);
          i += d.number;
          // decompile minimally
          const op = asMinimalOP(data);
          if (op !== undefined) {
            chunks.push(op);
          } else {
            chunks.push(data);
          }
        } else {
          chunks.push(opcode);
          i += 1;
        }
      }
      return chunks;
    }
    /**
     * Converts the given chunks into a stack of buffers.
     *
     * @param chunks - The chunks to convert.
     * @returns The stack of buffers.
     */
    function toStack(chunks) {
      chunks = decompile(chunks);
      parse(custom(isPushOnly), chunks);
      return chunks.map(op => {
        if (singleChunkIsBuffer(op)) return op;
        if (op === OPS$6.OP_0) return new Uint8Array(0);
        return encode$2(op - OP_INT_BASE);
      });
    }
    /**
     * Checks if the provided hash type is defined.
     *
     * A hash type is considered defined if its modified value (after masking with ~0x80)
     * is greater than 0x00 and less than 0x04.
     *
     * @param hashType - The hash type to check.
     * @returns True if the hash type is defined, false otherwise.
     */
    function isDefinedHashType(hashType) {
      const hashTypeMod = hashType & -129;
      return hashTypeMod > 0x00 && hashTypeMod < 0x04;
    }
    /**
     * Checks if the provided buffer is a canonical script signature.
     *
     * A canonical script signature is a valid DER-encoded signature followed by a valid hash type byte.
     *
     * @param buffer - The buffer to check.
     * @returns `true` if the buffer is a canonical script signature, `false` otherwise.
     */
    function isCanonicalScriptSignature(buffer) {
      if (!(buffer instanceof Uint8Array)) return false;
      if (!isDefinedHashType(buffer[buffer.length - 1])) return false;
      return check(buffer.slice(0, -1));
    }

    function prop(object, name, f) {
      Object.defineProperty(object, name, {
        configurable: true,
        enumerable: true,
        get() {
          const _value = f.call(this);
          this[name] = _value;
          return _value;
        },
        set(_value) {
          Object.defineProperty(this, name, {
            configurable: true,
            enumerable: true,
            value: _value,
            writable: true,
          });
        },
      });
    }
    function value(f) {
      let _value;
      return () => {
        if (_value !== undefined) return _value;
        _value = f();
        return _value;
      };
    }

    const OPS$5 = OPS$6;
    OPS$5.OP_RESERVED; // OP_1 - 1

    /**
     * Utilities for hex, bytes, CSPRNG.
     * @module
     */
    /*! noble-hashes - MIT License (c) 2022 Paul Miller (paulmillr.com) */
    // We use WebCrypto aka globalThis.crypto, which exists in browsers and node.js 16+.
    // node.js versions earlier than v19 don't declare it in global scope.
    // For node.js, package.json#exports field mapping rewrites import
    // from `crypto` to `cryptoNode`, which imports native module.
    // Makes the utils un-importable in browsers without a bundler.
    // Once node.js 18 is deprecated (2025-04-30), we can just drop the import.
    /** Checks if something is Uint8Array. Be careful: nodejs Buffer will return true. */
    function isBytes$1(a) {
        return a instanceof Uint8Array || (ArrayBuffer.isView(a) && a.constructor.name === 'Uint8Array');
    }
    /** Asserts something is Uint8Array. */
    function abytes$1(b, ...lengths) {
        if (!isBytes$1(b))
            throw new Error('Uint8Array expected');
        if (lengths.length > 0 && !lengths.includes(b.length))
            throw new Error('Uint8Array expected of length ' + lengths + ', got length=' + b.length);
    }
    /** Asserts a hash instance has not been destroyed / finished */
    function aexists$1(instance, checkFinished = true) {
        if (instance.destroyed)
            throw new Error('Hash instance has been destroyed');
        if (checkFinished && instance.finished)
            throw new Error('Hash#digest() has already been called');
    }
    /** Asserts output is properly-sized byte array */
    function aoutput$1(out, instance) {
        abytes$1(out);
        const min = instance.outputLen;
        if (out.length < min) {
            throw new Error('digestInto() expects output buffer of length at least ' + min);
        }
    }
    /** Zeroize a byte array. Warning: JS provides no guarantees. */
    function clean$1(...arrays) {
        for (let i = 0; i < arrays.length; i++) {
            arrays[i].fill(0);
        }
    }
    /** Create DataView of an array for easy byte-level manipulation. */
    function createView$1(arr) {
        return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
    }
    /** The rotate right (circular right shift) operation for uint32 */
    function rotr$1(word, shift) {
        return (word << (32 - shift)) | (word >>> shift);
    }
    /** The rotate left (circular left shift) operation for uint32 */
    function rotl$1(word, shift) {
        return (word << shift) | ((word >>> (32 - shift)) >>> 0);
    }
    /**
     * Converts string to bytes using UTF8 encoding.
     * @example utf8ToBytes('abc') // Uint8Array.from([97, 98, 99])
     */
    function utf8ToBytes(str) {
        if (typeof str !== 'string')
            throw new Error('string expected');
        return new Uint8Array(new TextEncoder().encode(str)); // https://bugzil.la/1681809
    }
    /**
     * Normalizes (non-hex) string or Uint8Array to Uint8Array.
     * Warning: when Uint8Array is passed, it would NOT get copied.
     * Keep in mind for future mutable operations.
     */
    function toBytes(data) {
        if (typeof data === 'string')
            data = utf8ToBytes(data);
        abytes$1(data);
        return data;
    }
    /** For runtime check if class implements interface */
    class Hash {
    }
    /** Wraps hash function, creating an interface on top of it */
    function createHasher$1(hashCons) {
        const hashC = (msg) => hashCons().update(toBytes(msg)).digest();
        const tmp = hashCons();
        hashC.outputLen = tmp.outputLen;
        hashC.blockLen = tmp.blockLen;
        hashC.create = () => hashCons();
        return hashC;
    }

    /**
     * Internal Merkle-Damgard hash utils.
     * @module
     */
    /** Polyfill for Safari 14. https://caniuse.com/mdn-javascript_builtins_dataview_setbiguint64 */
    function setBigUint64(view, byteOffset, value, isLE) {
        if (typeof view.setBigUint64 === 'function')
            return view.setBigUint64(byteOffset, value, isLE);
        const _32n = BigInt(32);
        const _u32_max = BigInt(0xffffffff);
        const wh = Number((value >> _32n) & _u32_max);
        const wl = Number(value & _u32_max);
        const h = isLE ? 4 : 0;
        const l = isLE ? 0 : 4;
        view.setUint32(byteOffset + h, wh, isLE);
        view.setUint32(byteOffset + l, wl, isLE);
    }
    /** Choice: a ? b : c */
    function Chi$1(a, b, c) {
        return (a & b) ^ (~a & c);
    }
    /** Majority function, true if any two inputs is true. */
    function Maj$1(a, b, c) {
        return (a & b) ^ (a & c) ^ (b & c);
    }
    /**
     * Merkle-Damgard hash construction base class.
     * Could be used to create MD5, RIPEMD, SHA1, SHA2.
     */
    let HashMD$1 = class HashMD extends Hash {
        constructor(blockLen, outputLen, padOffset, isLE) {
            super();
            this.finished = false;
            this.length = 0;
            this.pos = 0;
            this.destroyed = false;
            this.blockLen = blockLen;
            this.outputLen = outputLen;
            this.padOffset = padOffset;
            this.isLE = isLE;
            this.buffer = new Uint8Array(blockLen);
            this.view = createView$1(this.buffer);
        }
        update(data) {
            aexists$1(this);
            data = toBytes(data);
            abytes$1(data);
            const { view, buffer, blockLen } = this;
            const len = data.length;
            for (let pos = 0; pos < len;) {
                const take = Math.min(blockLen - this.pos, len - pos);
                // Fast path: we have at least one block in input, cast it to view and process
                if (take === blockLen) {
                    const dataView = createView$1(data);
                    for (; blockLen <= len - pos; pos += blockLen)
                        this.process(dataView, pos);
                    continue;
                }
                buffer.set(data.subarray(pos, pos + take), this.pos);
                this.pos += take;
                pos += take;
                if (this.pos === blockLen) {
                    this.process(view, 0);
                    this.pos = 0;
                }
            }
            this.length += data.length;
            this.roundClean();
            return this;
        }
        digestInto(out) {
            aexists$1(this);
            aoutput$1(out, this);
            this.finished = true;
            // Padding
            // We can avoid allocation of buffer for padding completely if it
            // was previously not allocated here. But it won't change performance.
            const { buffer, view, blockLen, isLE } = this;
            let { pos } = this;
            // append the bit '1' to the message
            buffer[pos++] = 0b10000000;
            clean$1(this.buffer.subarray(pos));
            // we have less than padOffset left in buffer, so we cannot put length in
            // current block, need process it and pad again
            if (this.padOffset > blockLen - pos) {
                this.process(view, 0);
                pos = 0;
            }
            // Pad until full block byte with zeros
            for (let i = pos; i < blockLen; i++)
                buffer[i] = 0;
            // Note: sha512 requires length to be 128bit integer, but length in JS will overflow before that
            // You need to write around 2 exabytes (u64_max / 8 / (1024**6)) for this to happen.
            // So we just write lowest 64 bits of that value.
            setBigUint64(view, blockLen - 8, BigInt(this.length * 8), isLE);
            this.process(view, 0);
            const oview = createView$1(out);
            const len = this.outputLen;
            // NOTE: we do division by 4 later, which should be fused in single op with modulo by JIT
            if (len % 4)
                throw new Error('_sha2: outputLen should be aligned to 32bit');
            const outLen = len / 4;
            const state = this.get();
            if (outLen > state.length)
                throw new Error('_sha2: outputLen bigger than state');
            for (let i = 0; i < outLen; i++)
                oview.setUint32(4 * i, state[i], isLE);
        }
        digest() {
            const { buffer, outputLen } = this;
            this.digestInto(buffer);
            const res = buffer.slice(0, outputLen);
            this.destroy();
            return res;
        }
        _cloneInto(to) {
            to || (to = new this.constructor());
            to.set(...this.get());
            const { blockLen, buffer, length, finished, destroyed, pos } = this;
            to.destroyed = destroyed;
            to.finished = finished;
            to.length = length;
            to.pos = pos;
            if (length % blockLen)
                to.buffer.set(buffer);
            return to;
        }
        clone() {
            return this._cloneInto();
        }
    };
    /**
     * Initial SHA-2 state: fractional parts of square roots of first 16 primes 2..53.
     * Check out `test/misc/sha2-gen-iv.js` for recomputation guide.
     */
    /** Initial SHA256 state. Bits 0..32 of frac part of sqrt of primes 2..19 */
    const SHA256_IV$1 = /* @__PURE__ */ Uint32Array.from([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);

    /**

    SHA1 (RFC 3174), MD5 (RFC 1321) and RIPEMD160 (RFC 2286) legacy, weak hash functions.
    Don't use them in a new protocol. What "weak" means:

    - Collisions can be made with 2^18 effort in MD5, 2^60 in SHA1, 2^80 in RIPEMD160.
    - No practical pre-image attacks (only theoretical, 2^123.4)
    - HMAC seems kinda ok: https://datatracker.ietf.org/doc/html/rfc6151
     * @module
     */
    // RIPEMD-160
    const Rho160$1 = /* @__PURE__ */ Uint8Array.from([
        7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
    ]);
    const Id160$1 = /* @__PURE__ */ (() => Uint8Array.from(new Array(16).fill(0).map((_, i) => i)))();
    const Pi160$1 = /* @__PURE__ */ (() => Id160$1.map((i) => (9 * i + 5) % 16))();
    const idxLR$1 = /* @__PURE__ */ (() => {
        const L = [Id160$1];
        const R = [Pi160$1];
        const res = [L, R];
        for (let i = 0; i < 4; i++)
            for (let j of res)
                j.push(j[i].map((k) => Rho160$1[k]));
        return res;
    })();
    const idxL$1 = /* @__PURE__ */ (() => idxLR$1[0])();
    const idxR$1 = /* @__PURE__ */ (() => idxLR$1[1])();
    // const [idxL, idxR] = idxLR;
    const shifts160$1 = /* @__PURE__ */ [
        [11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8],
        [12, 13, 11, 15, 6, 9, 9, 7, 12, 15, 11, 13, 7, 8, 7, 7],
        [13, 15, 14, 11, 7, 7, 6, 8, 13, 14, 13, 12, 5, 5, 6, 9],
        [14, 11, 12, 14, 8, 6, 5, 5, 15, 12, 15, 14, 9, 9, 8, 6],
        [15, 12, 13, 13, 9, 5, 8, 6, 14, 11, 12, 11, 8, 6, 5, 5],
    ].map((i) => Uint8Array.from(i));
    const shiftsL160$1 = /* @__PURE__ */ idxL$1.map((idx, i) => idx.map((j) => shifts160$1[i][j]));
    const shiftsR160$1 = /* @__PURE__ */ idxR$1.map((idx, i) => idx.map((j) => shifts160$1[i][j]));
    const Kl160$1 = /* @__PURE__ */ Uint32Array.from([
        0x00000000, 0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xa953fd4e,
    ]);
    const Kr160$1 = /* @__PURE__ */ Uint32Array.from([
        0x50a28be6, 0x5c4dd124, 0x6d703ef3, 0x7a6d76e9, 0x00000000,
    ]);
    // It's called f() in spec.
    function ripemd_f$1(group, x, y, z) {
        if (group === 0)
            return x ^ y ^ z;
        if (group === 1)
            return (x & y) | (~x & z);
        if (group === 2)
            return (x | ~y) ^ z;
        if (group === 3)
            return (x & z) | (y & ~z);
        return x ^ (y | ~z);
    }
    // Reusable temporary buffer
    const BUF_160$1 = /* @__PURE__ */ new Uint32Array(16);
    class RIPEMD160 extends HashMD$1 {
        constructor() {
            super(64, 20, 8, true);
            this.h0 = 0x67452301 | 0;
            this.h1 = 0xefcdab89 | 0;
            this.h2 = 0x98badcfe | 0;
            this.h3 = 0x10325476 | 0;
            this.h4 = 0xc3d2e1f0 | 0;
        }
        get() {
            const { h0, h1, h2, h3, h4 } = this;
            return [h0, h1, h2, h3, h4];
        }
        set(h0, h1, h2, h3, h4) {
            this.h0 = h0 | 0;
            this.h1 = h1 | 0;
            this.h2 = h2 | 0;
            this.h3 = h3 | 0;
            this.h4 = h4 | 0;
        }
        process(view, offset) {
            for (let i = 0; i < 16; i++, offset += 4)
                BUF_160$1[i] = view.getUint32(offset, true);
            // prettier-ignore
            let al = this.h0 | 0, ar = al, bl = this.h1 | 0, br = bl, cl = this.h2 | 0, cr = cl, dl = this.h3 | 0, dr = dl, el = this.h4 | 0, er = el;
            // Instead of iterating 0 to 80, we split it into 5 groups
            // And use the groups in constants, functions, etc. Much simpler
            for (let group = 0; group < 5; group++) {
                const rGroup = 4 - group;
                const hbl = Kl160$1[group], hbr = Kr160$1[group]; // prettier-ignore
                const rl = idxL$1[group], rr = idxR$1[group]; // prettier-ignore
                const sl = shiftsL160$1[group], sr = shiftsR160$1[group]; // prettier-ignore
                for (let i = 0; i < 16; i++) {
                    const tl = (rotl$1(al + ripemd_f$1(group, bl, cl, dl) + BUF_160$1[rl[i]] + hbl, sl[i]) + el) | 0;
                    al = el, el = dl, dl = rotl$1(cl, 10) | 0, cl = bl, bl = tl; // prettier-ignore
                }
                // 2 loops are 10% faster
                for (let i = 0; i < 16; i++) {
                    const tr = (rotl$1(ar + ripemd_f$1(rGroup, br, cr, dr) + BUF_160$1[rr[i]] + hbr, sr[i]) + er) | 0;
                    ar = er, er = dr, dr = rotl$1(cr, 10) | 0, cr = br, br = tr; // prettier-ignore
                }
            }
            // Add the compressed chunk to the current hash value
            this.set((this.h1 + cl + dr) | 0, (this.h2 + dl + er) | 0, (this.h3 + el + ar) | 0, (this.h4 + al + br) | 0, (this.h0 + bl + cr) | 0);
        }
        roundClean() {
            clean$1(BUF_160$1);
        }
        destroy() {
            this.destroyed = true;
            clean$1(this.buffer);
            this.set(0, 0, 0, 0, 0);
        }
    }
    /**
     * RIPEMD-160 - a legacy hash function from 1990s.
     * * https://homes.esat.kuleuven.be/~bosselae/ripemd160.html
     * * https://homes.esat.kuleuven.be/~bosselae/ripemd160/pdf/AB-9601/AB-9601.pdf
     */
    const ripemd160$2 = /* @__PURE__ */ createHasher$1(() => new RIPEMD160());

    /**
     * RIPEMD-160 legacy hash function.
     * https://homes.esat.kuleuven.be/~bosselae/ripemd160.html
     * https://homes.esat.kuleuven.be/~bosselae/ripemd160/pdf/AB-9601/AB-9601.pdf
     * @module
     * @deprecated
     */
    /** @deprecated Use import from `noble/hashes/legacy` module */
    const ripemd160$1 = ripemd160$2;

    /**
     * SHA2 hash function. A.k.a. sha256, sha384, sha512, sha512_224, sha512_256.
     * SHA256 is the fastest hash implementable in JS, even faster than Blake3.
     * Check out [RFC 4634](https://datatracker.ietf.org/doc/html/rfc4634) and
     * [FIPS 180-4](https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.180-4.pdf).
     * @module
     */
    /**
     * Round constants:
     * First 32 bits of fractional parts of the cube roots of the first 64 primes 2..311)
     */
    // prettier-ignore
    const SHA256_K$1 = /* @__PURE__ */ Uint32Array.from([
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]);
    /** Reusable temporary buffer. "W" comes straight from spec. */
    const SHA256_W$1 = /* @__PURE__ */ new Uint32Array(64);
    class SHA256 extends HashMD$1 {
        constructor(outputLen = 32) {
            super(64, outputLen, 8, false);
            // We cannot use array here since array allows indexing by variable
            // which means optimizer/compiler cannot use registers.
            this.A = SHA256_IV$1[0] | 0;
            this.B = SHA256_IV$1[1] | 0;
            this.C = SHA256_IV$1[2] | 0;
            this.D = SHA256_IV$1[3] | 0;
            this.E = SHA256_IV$1[4] | 0;
            this.F = SHA256_IV$1[5] | 0;
            this.G = SHA256_IV$1[6] | 0;
            this.H = SHA256_IV$1[7] | 0;
        }
        get() {
            const { A, B, C, D, E, F, G, H } = this;
            return [A, B, C, D, E, F, G, H];
        }
        // prettier-ignore
        set(A, B, C, D, E, F, G, H) {
            this.A = A | 0;
            this.B = B | 0;
            this.C = C | 0;
            this.D = D | 0;
            this.E = E | 0;
            this.F = F | 0;
            this.G = G | 0;
            this.H = H | 0;
        }
        process(view, offset) {
            // Extend the first 16 words into the remaining 48 words w[16..63] of the message schedule array
            for (let i = 0; i < 16; i++, offset += 4)
                SHA256_W$1[i] = view.getUint32(offset, false);
            for (let i = 16; i < 64; i++) {
                const W15 = SHA256_W$1[i - 15];
                const W2 = SHA256_W$1[i - 2];
                const s0 = rotr$1(W15, 7) ^ rotr$1(W15, 18) ^ (W15 >>> 3);
                const s1 = rotr$1(W2, 17) ^ rotr$1(W2, 19) ^ (W2 >>> 10);
                SHA256_W$1[i] = (s1 + SHA256_W$1[i - 7] + s0 + SHA256_W$1[i - 16]) | 0;
            }
            // Compression function main loop, 64 rounds
            let { A, B, C, D, E, F, G, H } = this;
            for (let i = 0; i < 64; i++) {
                const sigma1 = rotr$1(E, 6) ^ rotr$1(E, 11) ^ rotr$1(E, 25);
                const T1 = (H + sigma1 + Chi$1(E, F, G) + SHA256_K$1[i] + SHA256_W$1[i]) | 0;
                const sigma0 = rotr$1(A, 2) ^ rotr$1(A, 13) ^ rotr$1(A, 22);
                const T2 = (sigma0 + Maj$1(A, B, C)) | 0;
                H = G;
                G = F;
                F = E;
                E = (D + T1) | 0;
                D = C;
                C = B;
                B = A;
                A = (T1 + T2) | 0;
            }
            // Add the compressed chunk to the current hash value
            A = (A + this.A) | 0;
            B = (B + this.B) | 0;
            C = (C + this.C) | 0;
            D = (D + this.D) | 0;
            E = (E + this.E) | 0;
            F = (F + this.F) | 0;
            G = (G + this.G) | 0;
            H = (H + this.H) | 0;
            this.set(A, B, C, D, E, F, G, H);
        }
        roundClean() {
            clean$1(SHA256_W$1);
        }
        destroy() {
            this.set(0, 0, 0, 0, 0, 0, 0, 0);
            clean$1(this.buffer);
        }
    }
    /**
     * SHA2-256 hash function from RFC 4634.
     *
     * It is the fastest JS hash, even faster than Blake3.
     * To break sha256 using birthday attack, attackers need to try 2^128 hashes.
     * BTC network is doing 2^70 hashes/sec (2^95 hashes/year) as per 2025.
     */
    const sha256$3 = /* @__PURE__ */ createHasher$1(() => new SHA256());

    /**
     * SHA2-256 a.k.a. sha256. In JS, it is the fastest hash, even faster than Blake3.
     *
     * To break sha256 using birthday attack, attackers need to try 2^128 hashes.
     * BTC network is doing 2^70 hashes/sec (2^95 hashes/year) as per 2025.
     *
     * Check out [FIPS 180-4](https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.180-4.pdf).
     * @module
     * @deprecated
     */
    /** @deprecated Use import from `noble/hashes/sha2` module */
    const sha256$2 = sha256$3;

    /**
     * A module for hashing functions.
     * include ripemd160、sha1、sha256、hash160、hash256、taggedHash
     *
     * @packageDocumentation
     */
    /**
     * Computes the HASH160 (RIPEMD-160 after SHA-256) of the given buffer.
     *
     * @param buffer - The input data to be hashed.
     * @returns The HASH160 of the input buffer.
     */
    function hash160$2(buffer) {
      return ripemd160$1(sha256$2(buffer));
    }
    /**
     * Computes the double SHA-256 hash of the given buffer.
     *
     * @param buffer - The input data to be hashed.
     * @returns The double SHA-256 hash of the input buffer.
     */
    function hash256$2(buffer) {
      return sha256$2(sha256$2(buffer));
    }
    /**
     * A collection of tagged hash prefixes used in various BIP (Bitcoin Improvement Proposals)
     * and Taproot-related operations. Each prefix is represented as a `Uint8Array`.
     *
     * @constant
     * @type {TaggedHashPrefixes}
     *
     * @property {'BIP0340/challenge'} - Prefix for BIP0340 challenge.
     * @property {'BIP0340/aux'} - Prefix for BIP0340 auxiliary data.
     * @property {'BIP0340/nonce'} - Prefix for BIP0340 nonce.
     * @property {TapLeaf} - Prefix for Taproot leaf.
     * @property {TapBranch} - Prefix for Taproot branch.
     * @property {TapSighash} - Prefix for Taproot sighash.
     * @property {TapTweak} - Prefix for Taproot tweak.
     * @property {'KeyAgg list'} - Prefix for key aggregation list.
     * @property {'KeyAgg coefficient'} - Prefix for key aggregation coefficient.
     */
    const TAGGED_HASH_PREFIXES = {
      'BIP0340/challenge': Uint8Array.from([
        123, 181, 45, 122, 159, 239, 88, 50, 62, 177, 191, 122, 64, 125, 179, 130,
        210, 243, 242, 216, 27, 177, 34, 79, 73, 254, 81, 143, 109, 72, 211, 124,
        123, 181, 45, 122, 159, 239, 88, 50, 62, 177, 191, 122, 64, 125, 179, 130,
        210, 243, 242, 216, 27, 177, 34, 79, 73, 254, 81, 143, 109, 72, 211, 124,
      ]),
      'BIP0340/aux': Uint8Array.from([
        241, 239, 78, 94, 192, 99, 202, 218, 109, 148, 202, 250, 157, 152, 126, 160,
        105, 38, 88, 57, 236, 193, 31, 151, 45, 119, 165, 46, 216, 193, 204, 144,
        241, 239, 78, 94, 192, 99, 202, 218, 109, 148, 202, 250, 157, 152, 126, 160,
        105, 38, 88, 57, 236, 193, 31, 151, 45, 119, 165, 46, 216, 193, 204, 144,
      ]),
      'BIP0340/nonce': Uint8Array.from([
        7, 73, 119, 52, 167, 155, 203, 53, 91, 155, 140, 125, 3, 79, 18, 28, 244,
        52, 215, 62, 247, 45, 218, 25, 135, 0, 97, 251, 82, 191, 235, 47, 7, 73,
        119, 52, 167, 155, 203, 53, 91, 155, 140, 125, 3, 79, 18, 28, 244, 52, 215,
        62, 247, 45, 218, 25, 135, 0, 97, 251, 82, 191, 235, 47,
      ]),
      TapLeaf: Uint8Array.from([
        174, 234, 143, 220, 66, 8, 152, 49, 5, 115, 75, 88, 8, 29, 30, 38, 56, 211,
        95, 28, 181, 64, 8, 212, 211, 87, 202, 3, 190, 120, 233, 238, 174, 234, 143,
        220, 66, 8, 152, 49, 5, 115, 75, 88, 8, 29, 30, 38, 56, 211, 95, 28, 181,
        64, 8, 212, 211, 87, 202, 3, 190, 120, 233, 238,
      ]),
      TapBranch: Uint8Array.from([
        25, 65, 161, 242, 229, 110, 185, 95, 162, 169, 241, 148, 190, 92, 1, 247,
        33, 111, 51, 237, 130, 176, 145, 70, 52, 144, 208, 91, 245, 22, 160, 21, 25,
        65, 161, 242, 229, 110, 185, 95, 162, 169, 241, 148, 190, 92, 1, 247, 33,
        111, 51, 237, 130, 176, 145, 70, 52, 144, 208, 91, 245, 22, 160, 21,
      ]),
      TapSighash: Uint8Array.from([
        244, 10, 72, 223, 75, 42, 112, 200, 180, 146, 75, 242, 101, 70, 97, 237, 61,
        149, 253, 102, 163, 19, 235, 135, 35, 117, 151, 198, 40, 228, 160, 49, 244,
        10, 72, 223, 75, 42, 112, 200, 180, 146, 75, 242, 101, 70, 97, 237, 61, 149,
        253, 102, 163, 19, 235, 135, 35, 117, 151, 198, 40, 228, 160, 49,
      ]),
      TapTweak: Uint8Array.from([
        232, 15, 225, 99, 156, 156, 160, 80, 227, 175, 27, 57, 193, 67, 198, 62, 66,
        156, 188, 235, 21, 217, 64, 251, 181, 197, 161, 244, 175, 87, 197, 233, 232,
        15, 225, 99, 156, 156, 160, 80, 227, 175, 27, 57, 193, 67, 198, 62, 66, 156,
        188, 235, 21, 217, 64, 251, 181, 197, 161, 244, 175, 87, 197, 233,
      ]),
      'KeyAgg list': Uint8Array.from([
        72, 28, 151, 28, 60, 11, 70, 215, 240, 178, 117, 174, 89, 141, 78, 44, 126,
        215, 49, 156, 89, 74, 92, 110, 199, 158, 160, 212, 153, 2, 148, 240, 72, 28,
        151, 28, 60, 11, 70, 215, 240, 178, 117, 174, 89, 141, 78, 44, 126, 215, 49,
        156, 89, 74, 92, 110, 199, 158, 160, 212, 153, 2, 148, 240,
      ]),
      'KeyAgg coefficient': Uint8Array.from([
        191, 201, 4, 3, 77, 28, 136, 232, 200, 14, 34, 229, 61, 36, 86, 109, 100,
        130, 78, 214, 66, 114, 129, 192, 145, 0, 249, 77, 205, 82, 201, 129, 191,
        201, 4, 3, 77, 28, 136, 232, 200, 14, 34, 229, 61, 36, 86, 109, 100, 130,
        78, 214, 66, 114, 129, 192, 145, 0, 249, 77, 205, 82, 201, 129,
      ]),
    };
    /**
     * Computes a tagged hash using the specified prefix and data.
     *
     * @param prefix - The prefix to use for the tagged hash. This should be one of the values from the `TaggedHashPrefix` enum.
     * @param data - The data to hash, provided as a `Uint8Array`.
     * @returns The resulting tagged hash as a `Uint8Array`.
     */
    function taggedHash$2(prefix, data) {
      return sha256$2(concat([TAGGED_HASH_PREFIXES[prefix], data]));
    }

    // base-x encoding / decoding
    // Copyright (c) 2018 base-x contributors
    // Copyright (c) 2014-2018 The Bitcoin Core developers (base58.cpp)
    // Distributed under the MIT software license, see the accompanying
    // file LICENSE or http://www.opensource.org/licenses/mit-license.php.
    function base$1 (ALPHABET) {
      if (ALPHABET.length >= 255) { throw new TypeError('Alphabet too long') }
      const BASE_MAP = new Uint8Array(256);
      for (let j = 0; j < BASE_MAP.length; j++) {
        BASE_MAP[j] = 255;
      }
      for (let i = 0; i < ALPHABET.length; i++) {
        const x = ALPHABET.charAt(i);
        const xc = x.charCodeAt(0);
        if (BASE_MAP[xc] !== 255) { throw new TypeError(x + ' is ambiguous') }
        BASE_MAP[xc] = i;
      }
      const BASE = ALPHABET.length;
      const LEADER = ALPHABET.charAt(0);
      const FACTOR = Math.log(BASE) / Math.log(256); // log(BASE) / log(256), rounded up
      const iFACTOR = Math.log(256) / Math.log(BASE); // log(256) / log(BASE), rounded up
      function encode (source) {
        // eslint-disable-next-line no-empty
        if (source instanceof Uint8Array) ; else if (ArrayBuffer.isView(source)) {
          source = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        } else if (Array.isArray(source)) {
          source = Uint8Array.from(source);
        }
        if (!(source instanceof Uint8Array)) { throw new TypeError('Expected Uint8Array') }
        if (source.length === 0) { return '' }
        // Skip & count leading zeroes.
        let zeroes = 0;
        let length = 0;
        let pbegin = 0;
        const pend = source.length;
        while (pbegin !== pend && source[pbegin] === 0) {
          pbegin++;
          zeroes++;
        }
        // Allocate enough space in big-endian base58 representation.
        const size = ((pend - pbegin) * iFACTOR + 1) >>> 0;
        const b58 = new Uint8Array(size);
        // Process the bytes.
        while (pbegin !== pend) {
          let carry = source[pbegin];
          // Apply "b58 = b58 * 256 + ch".
          let i = 0;
          for (let it1 = size - 1; (carry !== 0 || i < length) && (it1 !== -1); it1--, i++) {
            carry += (256 * b58[it1]) >>> 0;
            b58[it1] = (carry % BASE) >>> 0;
            carry = (carry / BASE) >>> 0;
          }
          if (carry !== 0) { throw new Error('Non-zero carry') }
          length = i;
          pbegin++;
        }
        // Skip leading zeroes in base58 result.
        let it2 = size - length;
        while (it2 !== size && b58[it2] === 0) {
          it2++;
        }
        // Translate the result into a string.
        let str = LEADER.repeat(zeroes);
        for (; it2 < size; ++it2) { str += ALPHABET.charAt(b58[it2]); }
        return str
      }
      function decodeUnsafe (source) {
        if (typeof source !== 'string') { throw new TypeError('Expected String') }
        if (source.length === 0) { return new Uint8Array() }
        let psz = 0;
        // Skip and count leading '1's.
        let zeroes = 0;
        let length = 0;
        while (source[psz] === LEADER) {
          zeroes++;
          psz++;
        }
        // Allocate enough space in big-endian base256 representation.
        const size = (((source.length - psz) * FACTOR) + 1) >>> 0; // log(58) / log(256), rounded up.
        const b256 = new Uint8Array(size);
        // Process the characters.
        while (psz < source.length) {
          // Find code of next character
          const charCode = source.charCodeAt(psz);
          // Base map can not be indexed using char code
          if (charCode > 255) { return }
          // Decode character
          let carry = BASE_MAP[charCode];
          // Invalid character
          if (carry === 255) { return }
          let i = 0;
          for (let it3 = size - 1; (carry !== 0 || i < length) && (it3 !== -1); it3--, i++) {
            carry += (BASE * b256[it3]) >>> 0;
            b256[it3] = (carry % 256) >>> 0;
            carry = (carry / 256) >>> 0;
          }
          if (carry !== 0) { throw new Error('Non-zero carry') }
          length = i;
          psz++;
        }
        // Skip leading zeroes in b256.
        let it4 = size - length;
        while (it4 !== size && b256[it4] === 0) {
          it4++;
        }
        const vch = new Uint8Array(zeroes + (size - it4));
        let j = zeroes;
        while (it4 !== size) {
          vch[j++] = b256[it4++];
        }
        return vch
      }
      function decode (string) {
        const buffer = decodeUnsafe(string);
        if (buffer) { return buffer }
        throw new Error('Non-base' + BASE + ' character')
      }
      return {
        encode,
        decodeUnsafe,
        decode
      }
    }

    var ALPHABET$1 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    var base58 = base$1(ALPHABET$1);

    function bs58checkBase (checksumFn) {
        // Encode a buffer as a base58-check encoded string
        function encode(payload) {
            var payloadU8 = Uint8Array.from(payload);
            var checksum = checksumFn(payloadU8);
            var length = payloadU8.length + 4;
            var both = new Uint8Array(length);
            both.set(payloadU8, 0);
            both.set(checksum.subarray(0, 4), payloadU8.length);
            return base58.encode(both);
        }
        function decodeRaw(buffer) {
            var payload = buffer.slice(0, -4);
            var checksum = buffer.slice(-4);
            var newChecksum = checksumFn(payload);
            // eslint-disable-next-line
            if (checksum[0] ^ newChecksum[0] |
                checksum[1] ^ newChecksum[1] |
                checksum[2] ^ newChecksum[2] |
                checksum[3] ^ newChecksum[3])
                return;
            return payload;
        }
        // Decode a base58-check encoded string to a buffer, no result if checksum is wrong
        function decodeUnsafe(str) {
            var buffer = base58.decodeUnsafe(str);
            if (buffer == null)
                return;
            return decodeRaw(buffer);
        }
        function decode(str) {
            var buffer = base58.decode(str);
            var payload = decodeRaw(buffer);
            if (payload == null)
                throw new Error('Invalid checksum');
            return payload;
        }
        return {
            encode: encode,
            decode: decode,
            decodeUnsafe: decodeUnsafe
        };
    }

    // SHA256(SHA256(buffer))
    function sha256x2(buffer) {
        return sha256$2(sha256$2(buffer));
    }
    var bs58check = bs58checkBase(sha256x2);

    const OPS$4 = OPS$6;
    // input: {signature} {pubkey}
    // output: OP_DUP OP_HASH160 {hash160(pubkey)} OP_EQUALVERIFY OP_CHECKSIG
    /**
     * Creates a Pay-to-Public-Key-Hash (P2PKH) payment object.
     *
     * @param a - The payment object containing the necessary data.
     * @param opts - Optional payment options.
     * @returns The P2PKH payment object.
     * @throws {TypeError} If the required data is not provided or if the data is invalid.
     */
    function p2pkh(a, opts) {
      if (!a.address && !a.hash && !a.output && !a.pubkey && !a.input)
        throw new TypeError('Not enough data');
      opts = Object.assign({ validate: true }, opts || {});
      parse(
        partial(
          object({
            network: object({}),
            address: string(),
            hash: Hash160bitSchema,
            output: NBufferSchemaFactory(25),
            pubkey: custom(isPoint),
            signature: custom(isCanonicalScriptSignature),
            input: BufferSchema,
          }),
        ),
        a,
      );
      const _address = value(() => {
        const payload = bs58check.decode(a.address);
        const version = readUInt8(payload, 0);
        const hash = payload.slice(1);
        return { version, hash };
      });
      const _chunks = value(() => {
        return decompile(a.input);
      });
      const network = a.network || bitcoin;
      const o = { name: 'p2pkh', network };
      prop(o, 'address', () => {
        if (!o.hash) return;
        const payload = new Uint8Array(21);
        writeUInt8(payload, 0, network.pubKeyHash);
        payload.set(o.hash, 1);
        return bs58check.encode(payload);
      });
      prop(o, 'hash', () => {
        if (a.output) return a.output.slice(3, 23);
        if (a.address) return _address().hash;
        if (a.pubkey || o.pubkey) return hash160$2(a.pubkey || o.pubkey);
      });
      prop(o, 'output', () => {
        if (!o.hash) return;
        return compile([
          OPS$4.OP_DUP,
          OPS$4.OP_HASH160,
          o.hash,
          OPS$4.OP_EQUALVERIFY,
          OPS$4.OP_CHECKSIG,
        ]);
      });
      prop(o, 'pubkey', () => {
        if (!a.input) return;
        return _chunks()[1];
      });
      prop(o, 'signature', () => {
        if (!a.input) return;
        return _chunks()[0];
      });
      prop(o, 'input', () => {
        if (!a.pubkey) return;
        if (!a.signature) return;
        return compile([a.signature, a.pubkey]);
      });
      prop(o, 'witness', () => {
        if (!o.input) return;
        return [];
      });
      // extended validation
      if (opts.validate) {
        let hash = Uint8Array.from([]);
        if (a.address) {
          if (_address().version !== network.pubKeyHash)
            throw new TypeError('Invalid version or Network mismatch');
          if (_address().hash.length !== 20) throw new TypeError('Invalid address');
          hash = _address().hash;
        }
        if (a.hash) {
          if (hash.length > 0 && compare(hash, a.hash) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = a.hash;
        }
        if (a.output) {
          if (
            a.output.length !== 25 ||
            a.output[0] !== OPS$4.OP_DUP ||
            a.output[1] !== OPS$4.OP_HASH160 ||
            a.output[2] !== 0x14 ||
            a.output[23] !== OPS$4.OP_EQUALVERIFY ||
            a.output[24] !== OPS$4.OP_CHECKSIG
          )
            throw new TypeError('Output is invalid');
          const hash2 = a.output.slice(3, 23);
          if (hash.length > 0 && compare(hash, hash2) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = hash2;
        }
        if (a.pubkey) {
          const pkh = hash160$2(a.pubkey);
          if (hash.length > 0 && compare(hash, pkh) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = pkh;
        }
        if (a.input) {
          const chunks = _chunks();
          if (chunks.length !== 2) throw new TypeError('Input is invalid');
          if (!isCanonicalScriptSignature(chunks[0]))
            throw new TypeError('Input has invalid signature');
          if (!isPoint(chunks[1])) throw new TypeError('Input has invalid pubkey');
          if (a.signature && compare(a.signature, chunks[0]) !== 0)
            throw new TypeError('Signature mismatch');
          if (a.pubkey && compare(a.pubkey, chunks[1]) !== 0)
            throw new TypeError('Pubkey mismatch');
          const pkh = hash160$2(chunks[1]);
          if (hash.length > 0 && compare(hash, pkh) !== 0)
            throw new TypeError('Hash mismatch');
        }
      }
      return Object.assign(o, a);
    }

    const OPS$3 = OPS$6;
    // input: [redeemScriptSig ...] {redeemScript}
    // witness: <?>
    // output: OP_HASH160 {hash160(redeemScript)} OP_EQUAL
    /**
     * Creates a Pay-to-Script-Hash (P2SH) payment object.
     *
     * @param a - The payment object containing the necessary data.
     * @param opts - Optional payment options.
     * @returns The P2SH payment object.
     * @throws {TypeError} If the required data is not provided or if the data is invalid.
     */
    function p2sh(a, opts) {
      if (!a.address && !a.hash && !a.output && !a.redeem && !a.input)
        throw new TypeError('Not enough data');
      opts = Object.assign({ validate: true }, opts || {});
      parse(
        partial(
          object({
            network: object({}),
            address: string(),
            hash: NBufferSchemaFactory(20),
            output: NBufferSchemaFactory(23),
            redeem: partial(
              object({
                network: object({}),
                output: BufferSchema,
                input: BufferSchema,
                witness: array(BufferSchema),
              }),
            ),
            input: BufferSchema,
            witness: array(BufferSchema),
          }),
        ),
        a,
      );
      let network = a.network;
      if (!network) {
        network = (a.redeem && a.redeem.network) || bitcoin;
      }
      const o = { network };
      const _address = value(() => {
        const payload = bs58check.decode(a.address);
        const version = readUInt8(payload, 0);
        const hash = payload.slice(1);
        return { version, hash };
      });
      const _chunks = value(() => {
        return decompile(a.input);
      });
      const _redeem = value(() => {
        const chunks = _chunks();
        const lastChunk = chunks[chunks.length - 1];
        return {
          network,
          output: lastChunk === OPS$3.OP_FALSE ? Uint8Array.from([]) : lastChunk,
          input: compile(chunks.slice(0, -1)),
          witness: a.witness || [],
        };
      });
      // output dependents
      prop(o, 'address', () => {
        if (!o.hash) return;
        const payload = new Uint8Array(21);
        writeUInt8(payload, 0, o.network.scriptHash);
        payload.set(o.hash, 1);
        return bs58check.encode(payload);
      });
      prop(o, 'hash', () => {
        // in order of least effort
        if (a.output) return a.output.slice(2, 22);
        if (a.address) return _address().hash;
        if (o.redeem && o.redeem.output) return hash160$2(o.redeem.output);
      });
      prop(o, 'output', () => {
        if (!o.hash) return;
        return compile([OPS$3.OP_HASH160, o.hash, OPS$3.OP_EQUAL]);
      });
      // input dependents
      prop(o, 'redeem', () => {
        if (!a.input) return;
        return _redeem();
      });
      prop(o, 'input', () => {
        if (!a.redeem || !a.redeem.input || !a.redeem.output) return;
        return compile(
          [].concat(decompile(a.redeem.input), a.redeem.output),
        );
      });
      prop(o, 'witness', () => {
        if (o.redeem && o.redeem.witness) return o.redeem.witness;
        if (o.input) return [];
      });
      prop(o, 'name', () => {
        const nameParts = ['p2sh'];
        if (o.redeem !== undefined && o.redeem.name !== undefined)
          nameParts.push(o.redeem.name);
        return nameParts.join('-');
      });
      if (opts.validate) {
        let hash = Uint8Array.from([]);
        if (a.address) {
          if (_address().version !== network.scriptHash)
            throw new TypeError('Invalid version or Network mismatch');
          if (_address().hash.length !== 20) throw new TypeError('Invalid address');
          hash = _address().hash;
        }
        if (a.hash) {
          if (hash.length > 0 && compare(hash, a.hash) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = a.hash;
        }
        if (a.output) {
          if (
            a.output.length !== 23 ||
            a.output[0] !== OPS$3.OP_HASH160 ||
            a.output[1] !== 0x14 ||
            a.output[22] !== OPS$3.OP_EQUAL
          )
            throw new TypeError('Output is invalid');
          const hash2 = a.output.slice(2, 22);
          if (hash.length > 0 && compare(hash, hash2) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = hash2;
        }
        // inlined to prevent 'no-inner-declarations' failing
        const checkRedeem = redeem => {
          // is the redeem output empty/invalid?
          if (redeem.output) {
            const decompile$1 = decompile(redeem.output);
            if (!decompile$1 || decompile$1.length < 1)
              throw new TypeError('Redeem.output too short');
            if (redeem.output.byteLength > 520)
              throw new TypeError(
                'Redeem.output unspendable if larger than 520 bytes',
              );
            if (countNonPushOnlyOPs(decompile$1) > 201)
              throw new TypeError(
                'Redeem.output unspendable with more than 201 non-push ops',
              );
            // match hash against other sources
            const hash2 = hash160$2(redeem.output);
            if (hash.length > 0 && compare(hash, hash2) !== 0)
              throw new TypeError('Hash mismatch');
            else hash = hash2;
          }
          if (redeem.input) {
            const hasInput = redeem.input.length > 0;
            const hasWitness = redeem.witness && redeem.witness.length > 0;
            if (!hasInput && !hasWitness) throw new TypeError('Empty input');
            if (hasInput && hasWitness)
              throw new TypeError('Input and witness provided');
            if (hasInput) {
              const richunks = decompile(redeem.input);
              if (!isPushOnly(richunks))
                throw new TypeError('Non push-only scriptSig');
            }
          }
        };
        if (a.input) {
          const chunks = _chunks();
          if (!chunks || chunks.length < 1) throw new TypeError('Input too short');
          if (!(_redeem().output instanceof Uint8Array))
            throw new TypeError('Input is invalid');
          checkRedeem(_redeem());
        }
        if (a.redeem) {
          if (a.redeem.network && a.redeem.network !== network)
            throw new TypeError('Network mismatch');
          if (a.input) {
            const redeem = _redeem();
            if (
              a.redeem.output &&
              compare(a.redeem.output, redeem.output) !== 0
            )
              throw new TypeError('Redeem.output mismatch');
            if (a.redeem.input && compare(a.redeem.input, redeem.input) !== 0)
              throw new TypeError('Redeem.input mismatch');
          }
          checkRedeem(a.redeem);
        }
        if (a.witness) {
          if (
            a.redeem &&
            a.redeem.witness &&
            !stacksEqual(a.redeem.witness, a.witness)
          )
            throw new TypeError('Witness and redeem.witness mismatch');
        }
      }
      return Object.assign(o, a);
    }

    var dist$1 = {};

    var hasRequiredDist$1;

    function requireDist$1 () {
    	if (hasRequiredDist$1) return dist$1;
    	hasRequiredDist$1 = 1;
    	Object.defineProperty(dist$1, "__esModule", { value: true });
    	dist$1.bech32m = dist$1.bech32 = void 0;
    	const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
    	const ALPHABET_MAP = {};
    	for (let z = 0; z < ALPHABET.length; z++) {
    	    const x = ALPHABET.charAt(z);
    	    ALPHABET_MAP[x] = z;
    	}
    	function polymodStep(pre) {
    	    const b = pre >> 25;
    	    return (((pre & 0x1ffffff) << 5) ^
    	        (-((b >> 0) & 1) & 0x3b6a57b2) ^
    	        (-((b >> 1) & 1) & 0x26508e6d) ^
    	        (-((b >> 2) & 1) & 0x1ea119fa) ^
    	        (-((b >> 3) & 1) & 0x3d4233dd) ^
    	        (-((b >> 4) & 1) & 0x2a1462b3));
    	}
    	function prefixChk(prefix) {
    	    let chk = 1;
    	    for (let i = 0; i < prefix.length; ++i) {
    	        const c = prefix.charCodeAt(i);
    	        if (c < 33 || c > 126)
    	            return 'Invalid prefix (' + prefix + ')';
    	        chk = polymodStep(chk) ^ (c >> 5);
    	    }
    	    chk = polymodStep(chk);
    	    for (let i = 0; i < prefix.length; ++i) {
    	        const v = prefix.charCodeAt(i);
    	        chk = polymodStep(chk) ^ (v & 0x1f);
    	    }
    	    return chk;
    	}
    	function convert(data, inBits, outBits, pad) {
    	    let value = 0;
    	    let bits = 0;
    	    const maxV = (1 << outBits) - 1;
    	    const result = [];
    	    for (let i = 0; i < data.length; ++i) {
    	        value = (value << inBits) | data[i];
    	        bits += inBits;
    	        while (bits >= outBits) {
    	            bits -= outBits;
    	            result.push((value >> bits) & maxV);
    	        }
    	    }
    	    if (pad) {
    	        if (bits > 0) {
    	            result.push((value << (outBits - bits)) & maxV);
    	        }
    	    }
    	    else {
    	        if (bits >= inBits)
    	            return 'Excess padding';
    	        if ((value << (outBits - bits)) & maxV)
    	            return 'Non-zero padding';
    	    }
    	    return result;
    	}
    	function toWords(bytes) {
    	    return convert(bytes, 8, 5, true);
    	}
    	function fromWordsUnsafe(words) {
    	    const res = convert(words, 5, 8, false);
    	    if (Array.isArray(res))
    	        return res;
    	}
    	function fromWords(words) {
    	    const res = convert(words, 5, 8, false);
    	    if (Array.isArray(res))
    	        return res;
    	    throw new Error(res);
    	}
    	function getLibraryFromEncoding(encoding) {
    	    let ENCODING_CONST;
    	    if (encoding === 'bech32') {
    	        ENCODING_CONST = 1;
    	    }
    	    else {
    	        ENCODING_CONST = 0x2bc830a3;
    	    }
    	    function encode(prefix, words, LIMIT) {
    	        LIMIT = LIMIT || 90;
    	        if (prefix.length + 7 + words.length > LIMIT)
    	            throw new TypeError('Exceeds length limit');
    	        prefix = prefix.toLowerCase();
    	        // determine chk mod
    	        let chk = prefixChk(prefix);
    	        if (typeof chk === 'string')
    	            throw new Error(chk);
    	        let result = prefix + '1';
    	        for (let i = 0; i < words.length; ++i) {
    	            const x = words[i];
    	            if (x >> 5 !== 0)
    	                throw new Error('Non 5-bit word');
    	            chk = polymodStep(chk) ^ x;
    	            result += ALPHABET.charAt(x);
    	        }
    	        for (let i = 0; i < 6; ++i) {
    	            chk = polymodStep(chk);
    	        }
    	        chk ^= ENCODING_CONST;
    	        for (let i = 0; i < 6; ++i) {
    	            const v = (chk >> ((5 - i) * 5)) & 0x1f;
    	            result += ALPHABET.charAt(v);
    	        }
    	        return result;
    	    }
    	    function __decode(str, LIMIT) {
    	        LIMIT = LIMIT || 90;
    	        if (str.length < 8)
    	            return str + ' too short';
    	        if (str.length > LIMIT)
    	            return 'Exceeds length limit';
    	        // don't allow mixed case
    	        const lowered = str.toLowerCase();
    	        const uppered = str.toUpperCase();
    	        if (str !== lowered && str !== uppered)
    	            return 'Mixed-case string ' + str;
    	        str = lowered;
    	        const split = str.lastIndexOf('1');
    	        if (split === -1)
    	            return 'No separator character for ' + str;
    	        if (split === 0)
    	            return 'Missing prefix for ' + str;
    	        const prefix = str.slice(0, split);
    	        const wordChars = str.slice(split + 1);
    	        if (wordChars.length < 6)
    	            return 'Data too short';
    	        let chk = prefixChk(prefix);
    	        if (typeof chk === 'string')
    	            return chk;
    	        const words = [];
    	        for (let i = 0; i < wordChars.length; ++i) {
    	            const c = wordChars.charAt(i);
    	            const v = ALPHABET_MAP[c];
    	            if (v === undefined)
    	                return 'Unknown character ' + c;
    	            chk = polymodStep(chk) ^ v;
    	            // not in the checksum?
    	            if (i + 6 >= wordChars.length)
    	                continue;
    	            words.push(v);
    	        }
    	        if (chk !== ENCODING_CONST)
    	            return 'Invalid checksum for ' + str;
    	        return { prefix, words };
    	    }
    	    function decodeUnsafe(str, LIMIT) {
    	        const res = __decode(str, LIMIT);
    	        if (typeof res === 'object')
    	            return res;
    	    }
    	    function decode(str, LIMIT) {
    	        const res = __decode(str, LIMIT);
    	        if (typeof res === 'object')
    	            return res;
    	        throw new Error(res);
    	    }
    	    return {
    	        decodeUnsafe,
    	        decode,
    	        encode,
    	        toWords,
    	        fromWordsUnsafe,
    	        fromWords,
    	    };
    	}
    	dist$1.bech32 = getLibraryFromEncoding('bech32');
    	dist$1.bech32m = getLibraryFromEncoding('bech32m');
    	return dist$1;
    }

    var distExports = requireDist$1();

    const OPS$2 = OPS$6;
    const EMPTY_BUFFER$2 = new Uint8Array(0);
    // witness: {signature} {pubKey}
    // input: <>
    // output: OP_0 {pubKeyHash}
    /**
     * Creates a pay-to-witness-public-key-hash (p2wpkh) payment object.
     *
     * @param a - The payment object containing the necessary data.
     * @param opts - Optional payment options.
     * @returns The p2wpkh payment object.
     * @throws {TypeError} If the required data is missing or invalid.
     */
    function p2wpkh(a, opts) {
      if (!a.address && !a.hash && !a.output && !a.pubkey && !a.witness)
        throw new TypeError('Not enough data');
      opts = Object.assign({ validate: true }, opts || {});
      parse(
        partial(
          object({
            address: string(),
            hash: NBufferSchemaFactory(20),
            input: NBufferSchemaFactory(0),
            network: object({}),
            output: NBufferSchemaFactory(22),
            pubkey: custom(isPoint, 'Not a valid pubkey'),
            signature: custom(isCanonicalScriptSignature),
            witness: array(BufferSchema),
          }),
        ),
        a,
      );
      const _address = value(() => {
        const result = distExports.bech32.decode(a.address);
        const version = result.words.shift();
        const data = distExports.bech32.fromWords(result.words);
        return {
          version,
          prefix: result.prefix,
          data: Uint8Array.from(data),
        };
      });
      const network = a.network || bitcoin;
      const o = { name: 'p2wpkh', network };
      prop(o, 'address', () => {
        if (!o.hash) return;
        const words = distExports.bech32.toWords(o.hash);
        words.unshift(0x00);
        return distExports.bech32.encode(network.bech32, words);
      });
      prop(o, 'hash', () => {
        if (a.output) return a.output.slice(2, 22);
        if (a.address) return _address().data;
        if (a.pubkey || o.pubkey) return hash160$2(a.pubkey || o.pubkey);
      });
      prop(o, 'output', () => {
        if (!o.hash) return;
        return compile([OPS$2.OP_0, o.hash]);
      });
      prop(o, 'pubkey', () => {
        if (a.pubkey) return a.pubkey;
        if (!a.witness) return;
        return a.witness[1];
      });
      prop(o, 'signature', () => {
        if (!a.witness) return;
        return a.witness[0];
      });
      prop(o, 'input', () => {
        if (!o.witness) return;
        return EMPTY_BUFFER$2;
      });
      prop(o, 'witness', () => {
        if (!a.pubkey) return;
        if (!a.signature) return;
        return [a.signature, a.pubkey];
      });
      // extended validation
      if (opts.validate) {
        let hash = Uint8Array.from([]);
        if (a.address) {
          if (network && network.bech32 !== _address().prefix)
            throw new TypeError('Invalid prefix or Network mismatch');
          if (_address().version !== 0x00)
            throw new TypeError('Invalid address version');
          if (_address().data.length !== 20)
            throw new TypeError('Invalid address data');
          hash = _address().data;
        }
        if (a.hash) {
          if (hash.length > 0 && compare(hash, a.hash) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = a.hash;
        }
        if (a.output) {
          if (
            a.output.length !== 22 ||
            a.output[0] !== OPS$2.OP_0 ||
            a.output[1] !== 0x14
          )
            throw new TypeError('Output is invalid');
          if (hash.length > 0 && compare(hash, a.output.slice(2)) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = a.output.slice(2);
        }
        if (a.pubkey) {
          const pkh = hash160$2(a.pubkey);
          if (hash.length > 0 && compare(hash, pkh) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = pkh;
          if (!isPoint(a.pubkey) || a.pubkey.length !== 33)
            throw new TypeError('Invalid pubkey for p2wpkh');
        }
        if (a.witness) {
          if (a.witness.length !== 2) throw new TypeError('Witness is invalid');
          if (!isCanonicalScriptSignature(a.witness[0]))
            throw new TypeError('Witness has invalid signature');
          if (!isPoint(a.witness[1]) || a.witness[1].length !== 33)
            throw new TypeError('Witness has invalid pubkey');
          if (a.signature && compare(a.signature, a.witness[0]) !== 0)
            throw new TypeError('Signature mismatch');
          // if (a.pubkey && !a.pubkey.equals(a.witness[1]))
          if (a.pubkey && compare(a.pubkey, a.witness[1]) !== 0)
            throw new TypeError('Pubkey mismatch');
          const pkh = hash160$2(a.witness[1]);
          if (hash.length > 0 && compare(hash, pkh) !== 0)
            throw new TypeError('Hash mismatch');
        }
      }
      return Object.assign(o, a);
    }

    const OPS$1 = OPS$6;
    const EMPTY_BUFFER$1 = new Uint8Array(0);
    function chunkHasUncompressedPubkey(chunk) {
      if (
        chunk instanceof Uint8Array &&
        chunk.length === 65 &&
        chunk[0] === 0x04 &&
        isPoint(chunk)
      ) {
        return true;
      } else {
        return false;
      }
    }
    // input: <>
    // witness: [redeemScriptSig ...] {redeemScript}
    // output: OP_0 {sha256(redeemScript)}
    /**
     * Creates a Pay-to-Witness-Script-Hash (P2WSH) payment object.
     *
     * @param a - The payment object containing the necessary data.
     * @param opts - Optional payment options.
     * @returns The P2WSH payment object.
     * @throws {TypeError} If the required data is missing or invalid.
     */
    function p2wsh(a, opts) {
      if (!a.address && !a.hash && !a.output && !a.redeem && !a.witness)
        throw new TypeError('Not enough data');
      opts = Object.assign({ validate: true }, opts || {});
      parse(
        NullablePartial({
          network: object({}),
          address: string(),
          hash: Buffer256bitSchema,
          output: NBufferSchemaFactory(34),
          redeem: NullablePartial({
            input: BufferSchema,
            network: object({}),
            output: BufferSchema,
            witness: array(BufferSchema),
          }),
          input: NBufferSchemaFactory(0),
          witness: array(BufferSchema),
        }),
        a,
      );
      const _address = value(() => {
        const result = distExports.bech32.decode(a.address);
        const version = result.words.shift();
        const data = distExports.bech32.fromWords(result.words);
        return {
          version,
          prefix: result.prefix,
          data: Uint8Array.from(data),
        };
      });
      const _rchunks = value(() => {
        return decompile(a.redeem.input);
      });
      let network = a.network;
      if (!network) {
        network = (a.redeem && a.redeem.network) || bitcoin;
      }
      const o = { network };
      prop(o, 'address', () => {
        if (!o.hash) return;
        const words = distExports.bech32.toWords(o.hash);
        words.unshift(0x00);
        return distExports.bech32.encode(network.bech32, words);
      });
      prop(o, 'hash', () => {
        if (a.output) return a.output.slice(2);
        if (a.address) return _address().data;
        if (o.redeem && o.redeem.output) return sha256$2(o.redeem.output);
      });
      prop(o, 'output', () => {
        if (!o.hash) return;
        return compile([OPS$1.OP_0, o.hash]);
      });
      prop(o, 'redeem', () => {
        if (!a.witness) return;
        return {
          output: a.witness[a.witness.length - 1],
          input: EMPTY_BUFFER$1,
          witness: a.witness.slice(0, -1),
        };
      });
      prop(o, 'input', () => {
        if (!o.witness) return;
        return EMPTY_BUFFER$1;
      });
      prop(o, 'witness', () => {
        // transform redeem input to witness stack?
        if (
          a.redeem &&
          a.redeem.input &&
          a.redeem.input.length > 0 &&
          a.redeem.output &&
          a.redeem.output.length > 0
        ) {
          const stack = toStack(_rchunks());
          // assign, and blank the existing input
          o.redeem = Object.assign({ witness: stack }, a.redeem);
          o.redeem.input = EMPTY_BUFFER$1;
          return [].concat(stack, a.redeem.output);
        }
        if (!a.redeem) return;
        if (!a.redeem.output) return;
        if (!a.redeem.witness) return;
        return [].concat(a.redeem.witness, a.redeem.output);
      });
      prop(o, 'name', () => {
        const nameParts = ['p2wsh'];
        if (o.redeem !== undefined && o.redeem.name !== undefined)
          nameParts.push(o.redeem.name);
        return nameParts.join('-');
      });
      // extended validation
      if (opts.validate) {
        let hash = Uint8Array.from([]);
        if (a.address) {
          if (_address().prefix !== network.bech32)
            throw new TypeError('Invalid prefix or Network mismatch');
          if (_address().version !== 0x00)
            throw new TypeError('Invalid address version');
          if (_address().data.length !== 32)
            throw new TypeError('Invalid address data');
          hash = _address().data;
        }
        if (a.hash) {
          if (hash.length > 0 && compare(hash, a.hash) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = a.hash;
        }
        if (a.output) {
          if (
            a.output.length !== 34 ||
            a.output[0] !== OPS$1.OP_0 ||
            a.output[1] !== 0x20
          )
            throw new TypeError('Output is invalid');
          const hash2 = a.output.slice(2);
          if (hash.length > 0 && compare(hash, hash2) !== 0)
            throw new TypeError('Hash mismatch');
          else hash = hash2;
        }
        if (a.redeem) {
          if (a.redeem.network && a.redeem.network !== network)
            throw new TypeError('Network mismatch');
          // is there two redeem sources?
          if (
            a.redeem.input &&
            a.redeem.input.length > 0 &&
            a.redeem.witness &&
            a.redeem.witness.length > 0
          )
            throw new TypeError('Ambiguous witness source');
          // is the redeem output non-empty/valid?
          if (a.redeem.output) {
            const decompile$1 = decompile(a.redeem.output);
            if (!decompile$1 || decompile$1.length < 1)
              throw new TypeError('Redeem.output is invalid');
            if (a.redeem.output.byteLength > 3600)
              throw new TypeError(
                'Redeem.output unspendable if larger than 3600 bytes',
              );
            if (countNonPushOnlyOPs(decompile$1) > 201)
              throw new TypeError(
                'Redeem.output unspendable with more than 201 non-push ops',
              );
            // match hash against other sources
            const hash2 = sha256$2(a.redeem.output);
            if (hash.length > 0 && compare(hash, hash2) !== 0)
              throw new TypeError('Hash mismatch');
            else hash = hash2;
          }
          if (a.redeem.input && !isPushOnly(_rchunks()))
            throw new TypeError('Non push-only scriptSig');
          if (
            a.witness &&
            a.redeem.witness &&
            !stacksEqual(a.witness, a.redeem.witness)
          )
            throw new TypeError('Witness and redeem.witness mismatch');
          if (
            (a.redeem.input && _rchunks().some(chunkHasUncompressedPubkey)) ||
            (a.redeem.output &&
              (decompile(a.redeem.output) || []).some(
                chunkHasUncompressedPubkey,
              ))
          ) {
            throw new TypeError(
              'redeem.input or redeem.output contains uncompressed pubkey',
            );
          }
        }
        if (a.witness && a.witness.length > 0) {
          const wScript = a.witness[a.witness.length - 1];
          if (
            a.redeem &&
            a.redeem.output &&
            compare(a.redeem.output, wScript) !== 0
          )
            throw new TypeError('Witness and redeem.output mismatch');
          if (
            a.witness.some(chunkHasUncompressedPubkey) ||
            (decompile(wScript) || []).some(chunkHasUncompressedPubkey)
          )
            throw new TypeError('Witness contains uncompressed pubkey');
        }
      }
      return Object.assign(o, a);
    }

    const _ECCLIB_CACHE = {};
    /**
     * Retrieves the ECC Library instance.
     * Throws an error if the ECC Library is not provided.
     * You must call initEccLib() with a valid TinySecp256k1Interface instance before calling this function.
     * @returns The ECC Library instance.
     * @throws Error if the ECC Library is not provided.
     */
    function getEccLib() {
      if (!_ECCLIB_CACHE.eccLib)
        throw new Error(
          'No ECC Library provided. You must call initEccLib() with a valid TinySecp256k1Interface instance',
        );
      return _ECCLIB_CACHE.eccLib;
    }

    const checkUInt64$1 = (n) => {
        if (n < 0 || n > 0xffffffffffffffffn) {
            throw new RangeError('value out of range');
        }
    };
    function checkUInt53$1(n) {
        if (n < 0 || n > Number.MAX_SAFE_INTEGER || n % 1 !== 0)
            throw new RangeError('value out of range');
    }
    function checkUint53OrUint64$1(n) {
        if (typeof n === 'number')
            checkUInt53$1(n);
        else
            checkUInt64$1(n);
    }
    function encode$1(n, buffer, offset) {
        checkUint53OrUint64$1(n);
        if (offset === undefined)
            offset = 0;
        if (buffer === undefined) {
            buffer = new Uint8Array(encodingLength$1(n));
        }
        let bytes = 0;
        // 8 bit
        if (n < 0xfd) {
            buffer.set([Number(n)], offset);
            bytes = 1;
            // 16 bit
        }
        else if (n <= 0xffff) {
            buffer.set([0xfd], offset);
            writeUInt16(buffer, offset + 1, Number(n), 'LE');
            bytes = 3;
            // 32 bit
        }
        else if (n <= 0xffffffff) {
            buffer.set([0xfe], offset);
            writeUInt32(buffer, offset + 1, Number(n), 'LE');
            bytes = 5;
            // 64 bit
        }
        else {
            buffer.set([0xff], offset);
            writeUInt64(buffer, offset + 1, BigInt(n), 'LE');
            bytes = 9;
        }
        return { buffer, bytes };
    }
    function decode$1(buffer, offset) {
        if (offset === undefined)
            offset = 0;
        const first = buffer.at(offset);
        if (first === undefined)
            throw new Error('buffer too small');
        // 8 bit
        if (first < 0xfd) {
            return { numberValue: first, bigintValue: BigInt(first), bytes: 1 };
            // 16 bit
        }
        else if (first === 0xfd) {
            const val = readUInt16(buffer, offset + 1, 'LE');
            return {
                numberValue: val,
                bigintValue: BigInt(val),
                bytes: 3
            };
            // 32 bit
        }
        else if (first === 0xfe) {
            const val = readUInt32(buffer, offset + 1, 'LE');
            return {
                numberValue: val,
                bigintValue: BigInt(val),
                bytes: 5
            };
            // 64 bit
        }
        else {
            const number = readUInt64(buffer, offset + 1, 'LE');
            return { numberValue: number <= Number.MAX_SAFE_INTEGER ? Number(number) : null, bigintValue: number, bytes: 9 };
        }
    }
    function encodingLength$1(n) {
        checkUint53OrUint64$1(n);
        return n < 0xfd ? 1 : n <= 0xffff ? 3 : n <= 0xffffffff ? 5 : 9;
    }

    const MAX_JS_NUMBER = 0x001fffffffffffff;
    // https://github.com/feross/buffer/blob/master/index.js#L1127
    function verifuint(value, max) {
      if (typeof value !== 'number' && typeof value !== 'bigint')
        throw new Error('cannot write a non-number as a number');
      if (value < 0 && value < BigInt(0))
        throw new Error('specified a negative value for writing an unsigned value');
      if (value > max && value > BigInt(max))
        throw new Error('RangeError: value out of range');
      if (Math.floor(Number(value)) !== Number(value))
        throw new Error('value has a fractional component');
    }
    /**
     * Reverses the order of bytes in a buffer.
     * @param buffer - The buffer to reverse.
     * @returns A new buffer with the bytes reversed.
     */
    function reverseBuffer(buffer) {
      if (buffer.length < 1) return buffer;
      let j = buffer.length - 1;
      let tmp = 0;
      for (let i = 0; i < buffer.length / 2; i++) {
        tmp = buffer[i];
        buffer[i] = buffer[j];
        buffer[j] = tmp;
        j--;
      }
      return buffer;
    }
    /**
     * Helper class for serialization of bitcoin data types into a pre-allocated buffer.
     */
    class BufferWriter {
      buffer;
      offset;
      static withCapacity(size) {
        return new BufferWriter(new Uint8Array(size));
      }
      constructor(buffer, offset = 0) {
        this.buffer = buffer;
        this.offset = offset;
        parse(tuple([BufferSchema, UInt32Schema]), [
          buffer,
          offset,
        ]);
      }
      writeUInt8(i) {
        this.offset = writeUInt8(this.buffer, this.offset, i);
      }
      writeInt32(i) {
        this.offset = writeInt32(this.buffer, this.offset, i, 'LE');
      }
      writeInt64(i) {
        this.offset = writeInt64(this.buffer, this.offset, BigInt(i), 'LE');
      }
      writeUInt32(i) {
        this.offset = writeUInt32(this.buffer, this.offset, i, 'LE');
      }
      writeUInt64(i) {
        this.offset = writeUInt64(this.buffer, this.offset, BigInt(i), 'LE');
      }
      writeVarInt(i) {
        const { bytes } = encode$1(i, this.buffer, this.offset);
        this.offset += bytes;
      }
      writeSlice(slice) {
        if (this.buffer.length < this.offset + slice.length) {
          throw new Error('Cannot write slice out of bounds');
        }
        this.buffer.set(slice, this.offset);
        this.offset += slice.length;
      }
      writeVarSlice(slice) {
        this.writeVarInt(slice.length);
        this.writeSlice(slice);
      }
      writeVector(vector) {
        this.writeVarInt(vector.length);
        vector.forEach(buf => this.writeVarSlice(buf));
      }
      end() {
        if (this.buffer.length === this.offset) {
          return this.buffer;
        }
        throw new Error(`buffer size ${this.buffer.length}, offset ${this.offset}`);
      }
    }
    /**
     * Helper class for reading of bitcoin data types from a buffer.
     */
    class BufferReader {
      buffer;
      offset;
      constructor(buffer, offset = 0) {
        this.buffer = buffer;
        this.offset = offset;
        parse(tuple([BufferSchema, UInt32Schema]), [
          buffer,
          offset,
        ]);
      }
      readUInt8() {
        const result = readUInt8(this.buffer, this.offset);
        this.offset++;
        return result;
      }
      readInt32() {
        const result = readInt32(this.buffer, this.offset, 'LE');
        this.offset += 4;
        return result;
      }
      readUInt32() {
        const result = readUInt32(this.buffer, this.offset, 'LE');
        this.offset += 4;
        return result;
      }
      readInt64() {
        const result = readInt64(this.buffer, this.offset, 'LE');
        this.offset += 8;
        return result;
      }
      readVarInt() {
        const { bigintValue, bytes } = decode$1(this.buffer, this.offset);
        this.offset += bytes;
        return bigintValue;
      }
      readSlice(n) {
        verifuint(n, MAX_JS_NUMBER);
        const num = Number(n);
        if (this.buffer.length < this.offset + num) {
          throw new Error('Cannot read slice out of bounds');
        }
        const result = this.buffer.slice(this.offset, this.offset + num);
        this.offset += num;
        return result;
      }
      readVarSlice() {
        return this.readSlice(this.readVarInt());
      }
      readVector() {
        const count = this.readVarInt();
        const vector = [];
        for (let i = 0; i < count; i++) vector.push(this.readVarSlice());
        return vector;
      }
    }

    const LEAF_VERSION_TAPSCRIPT = 0xc0;
    const isHashBranch = ht => 'left' in ht && 'right' in ht;
    /**
     * Calculates the root hash from a given control block and leaf hash.
     * @param controlBlock - The control block buffer.
     * @param leafHash - The leaf hash buffer.
     * @returns The root hash buffer.
     * @throws {TypeError} If the control block length is less than 33.
     */
    function rootHashFromPath(controlBlock, leafHash) {
      if (controlBlock.length < 33)
        throw new TypeError(
          `The control-block length is too small. Got ${controlBlock.length}, expected min 33.`,
        );
      const m = (controlBlock.length - 33) / 32;
      let kj = leafHash;
      for (let j = 0; j < m; j++) {
        const ej = controlBlock.slice(33 + 32 * j, 65 + 32 * j);
        if (compare(kj, ej) < 0) {
          kj = tapBranchHash(kj, ej);
        } else {
          kj = tapBranchHash(ej, kj);
        }
      }
      return kj;
    }
    /**
     * Build a hash tree of merkle nodes from the scripts binary tree.
     * @param scriptTree - the tree of scripts to pairwise hash.
     */
    function toHashTree(scriptTree) {
      if (isTapleaf(scriptTree)) return { hash: tapleafHash(scriptTree) };
      const hashes = [toHashTree(scriptTree[0]), toHashTree(scriptTree[1])];
      // hashes.sort((a, b) => a.hash.compare(b.hash));
      hashes.sort((a, b) => compare(a.hash, b.hash));
      const [left, right] = hashes;
      return {
        hash: tapBranchHash(left.hash, right.hash),
        left,
        right,
      };
    }
    /**
     * Given a HashTree, finds the path from a particular hash to the root.
     * @param node - the root of the tree
     * @param hash - the hash to search for
     * @returns - array of sibling hashes, from leaf (inclusive) to root
     * (exclusive) needed to prove inclusion of the specified hash. undefined if no
     * path is found
     */
    function findScriptPath(node, hash) {
      if (isHashBranch(node)) {
        const leftPath = findScriptPath(node.left, hash);
        if (leftPath !== undefined) return [...leftPath, node.right.hash];
        const rightPath = findScriptPath(node.right, hash);
        if (rightPath !== undefined) return [...rightPath, node.left.hash];
      } else if (compare(node.hash, hash) === 0) {
        return [];
      }
      return undefined;
    }
    /**
     * Calculates the tapleaf hash for a given Tapleaf object.
     * @param leaf - The Tapleaf object to calculate the hash for.
     * @returns The tapleaf hash as a Buffer.
     */
    function tapleafHash(leaf) {
      const version = leaf.version || LEAF_VERSION_TAPSCRIPT;
      return taggedHash$2(
        'TapLeaf',
        concat([Uint8Array.from([version]), serializeScript(leaf.output)]),
      );
    }
    /**
     * Computes the taproot tweak hash for a given public key and optional hash.
     * If a hash is provided, the public key and hash are concatenated before computing the hash.
     * If no hash is provided, only the public key is used to compute the hash.
     *
     * @param pubKey - The public key buffer.
     * @param h - The optional hash buffer.
     * @returns The taproot tweak hash.
     */
    function tapTweakHash(pubKey, h) {
      return taggedHash$2(
        'TapTweak',
        concat(h ? [pubKey, h] : [pubKey]),
      );
    }
    /**
     * Tweak a public key with a given tweak hash.
     * @param pubKey - The public key to be tweaked.
     * @param h - The tweak hash.
     * @returns The tweaked public key or null if the input is invalid.
     */
    function tweakKey(pubKey, h) {
      if (!(pubKey instanceof Uint8Array)) return null;
      if (pubKey.length !== 32) return null;
      if (h && h.length !== 32) return null;
      const tweakHash = tapTweakHash(pubKey, h);
      const res = getEccLib().xOnlyPointAddTweak(pubKey, tweakHash);
      if (!res || res.xOnlyPubkey === null) return null;
      return {
        parity: res.parity,
        x: Uint8Array.from(res.xOnlyPubkey),
      };
    }
    /**
     * Computes the TapBranch hash by concatenating two buffers and applying the 'TapBranch' tagged hash algorithm.
     *
     * @param a - The first buffer.
     * @param b - The second buffer.
     * @returns The TapBranch hash of the concatenated buffers.
     */
    function tapBranchHash(a, b) {
      return taggedHash$2('TapBranch', concat([a, b]));
    }
    /**
     * Serializes a script by encoding its length as a varint and concatenating it with the script.
     *
     * @param s - The script to be serialized.
     * @returns The serialized script as a Buffer.
     */
    function serializeScript(s) {
      /* global BigInt */
      const varintLen = encodingLength$1(s.length);
      const buffer = new Uint8Array(varintLen);
      encode$1(s.length, buffer);
      return concat([buffer, s]);
    }

    const OPS = OPS$6;
    const TAPROOT_WITNESS_VERSION = 0x01;
    const ANNEX_PREFIX = 0x50;
    /**
     * Creates a Pay-to-Taproot (P2TR) payment object.
     *
     * @param a - The payment object containing the necessary data for P2TR.
     * @param opts - Optional payment options.
     * @returns The P2TR payment object.
     * @throws {TypeError} If the provided data is invalid or insufficient.
     */
    function p2tr(a, opts) {
      if (
        !a.address &&
        !a.output &&
        !a.pubkey &&
        !a.internalPubkey &&
        !(a.witness && a.witness.length > 1)
      )
        throw new TypeError('Not enough data');
      opts = Object.assign({ validate: true }, opts || {});
      parse(
        partial(
          object({
            address: string(),
            input: NBufferSchemaFactory(0),
            network: object({}),
            output: NBufferSchemaFactory(34),
            internalPubkey: NBufferSchemaFactory(32),
            hash: NBufferSchemaFactory(32), // merkle root hash, the tweak
            pubkey: NBufferSchemaFactory(32), // tweaked with `hash` from `internalPubkey`
            signature: union([
              NBufferSchemaFactory(64),
              NBufferSchemaFactory(65),
            ]),
            witness: array(BufferSchema),
            scriptTree: custom(isTaptree, 'Taptree is not of type isTaptree'),
            redeem: partial(
              object({
                output: BufferSchema, // tapleaf script
                redeemVersion: number(), // tapleaf version
                witness: array(BufferSchema),
              }),
            ),
            redeemVersion: number(),
          }),
        ),
        a,
      );
      const _address = value(() => {
        return fromBech32(a.address);
      });
      // remove annex if present, ignored by taproot
      const _witness = value(() => {
        if (!a.witness || !a.witness.length) return;
        if (
          a.witness.length >= 2 &&
          a.witness[a.witness.length - 1][0] === ANNEX_PREFIX
        ) {
          return a.witness.slice(0, -1);
        }
        return a.witness.slice();
      });
      const _hashTree = value(() => {
        if (a.scriptTree) return toHashTree(a.scriptTree);
        if (a.hash) return { hash: a.hash };
        return;
      });
      const network = a.network || bitcoin;
      const o = { name: 'p2tr', network };
      prop(o, 'address', () => {
        if (!o.pubkey) return;
        const words = distExports.bech32m.toWords(o.pubkey);
        words.unshift(TAPROOT_WITNESS_VERSION);
        return distExports.bech32m.encode(network.bech32, words);
      });
      prop(o, 'hash', () => {
        const hashTree = _hashTree();
        if (hashTree) return hashTree.hash;
        const w = _witness();
        if (w && w.length > 1) {
          const controlBlock = w[w.length - 1];
          const leafVersion = controlBlock[0] & TAPLEAF_VERSION_MASK;
          const script = w[w.length - 2];
          const leafHash = tapleafHash({ output: script, version: leafVersion });
          return rootHashFromPath(controlBlock, leafHash);
        }
        return null;
      });
      prop(o, 'output', () => {
        if (!o.pubkey) return;
        return compile([OPS.OP_1, o.pubkey]);
      });
      prop(o, 'redeemVersion', () => {
        if (a.redeemVersion) return a.redeemVersion;
        if (
          a.redeem &&
          a.redeem.redeemVersion !== undefined &&
          a.redeem.redeemVersion !== null
        ) {
          return a.redeem.redeemVersion;
        }
        return LEAF_VERSION_TAPSCRIPT;
      });
      prop(o, 'redeem', () => {
        const witness = _witness(); // witness without annex
        if (!witness || witness.length < 2) return;
        return {
          output: witness[witness.length - 2],
          witness: witness.slice(0, -2),
          redeemVersion: witness[witness.length - 1][0] & TAPLEAF_VERSION_MASK,
        };
      });
      prop(o, 'pubkey', () => {
        if (a.pubkey) return a.pubkey;
        if (a.output) return a.output.slice(2);
        if (a.address) return _address().data;
        if (o.internalPubkey) {
          const tweakedKey = tweakKey(o.internalPubkey, o.hash);
          if (tweakedKey) return tweakedKey.x;
        }
      });
      prop(o, 'internalPubkey', () => {
        if (a.internalPubkey) return a.internalPubkey;
        const witness = _witness();
        if (witness && witness.length > 1)
          return witness[witness.length - 1].slice(1, 33);
      });
      prop(o, 'signature', () => {
        if (a.signature) return a.signature;
        const witness = _witness(); // witness without annex
        if (!witness || witness.length !== 1) return;
        return witness[0];
      });
      prop(o, 'witness', () => {
        if (a.witness) return a.witness;
        const hashTree = _hashTree();
        if (hashTree && a.redeem && a.redeem.output && a.internalPubkey) {
          const leafHash = tapleafHash({
            output: a.redeem.output,
            version: o.redeemVersion,
          });
          const path = findScriptPath(hashTree, leafHash);
          if (!path) return;
          const outputKey = tweakKey(a.internalPubkey, hashTree.hash);
          if (!outputKey) return;
          const controlBock = concat(
            [
              Uint8Array.from([o.redeemVersion | outputKey.parity]),
              a.internalPubkey,
            ].concat(path),
          );
          return [a.redeem.output, controlBock];
        }
        if (a.signature) return [a.signature];
      });
      // extended validation
      if (opts.validate) {
        let pubkey = Uint8Array.from([]);
        if (a.address) {
          if (network && network.bech32 !== _address().prefix)
            throw new TypeError('Invalid prefix or Network mismatch');
          if (_address().version !== TAPROOT_WITNESS_VERSION)
            throw new TypeError('Invalid address version');
          if (_address().data.length !== 32)
            throw new TypeError('Invalid address data');
          pubkey = _address().data;
        }
        if (a.pubkey) {
          if (pubkey.length > 0 && compare(pubkey, a.pubkey) !== 0)
            throw new TypeError('Pubkey mismatch');
          else pubkey = a.pubkey;
        }
        if (a.output) {
          if (
            a.output.length !== 34 ||
            a.output[0] !== OPS.OP_1 ||
            a.output[1] !== 0x20
          )
            throw new TypeError('Output is invalid');
          if (pubkey.length > 0 && compare(pubkey, a.output.slice(2)) !== 0)
            throw new TypeError('Pubkey mismatch');
          else pubkey = a.output.slice(2);
        }
        if (a.internalPubkey) {
          const tweakedKey = tweakKey(a.internalPubkey, o.hash);
          if (pubkey.length > 0 && compare(pubkey, tweakedKey.x) !== 0)
            throw new TypeError('Pubkey mismatch');
          else pubkey = tweakedKey.x;
        }
        if (pubkey && pubkey.length) {
          if (!getEccLib().isXOnlyPoint(pubkey))
            throw new TypeError('Invalid pubkey for p2tr');
        }
        const hashTree = _hashTree();
        if (a.hash && hashTree) {
          if (compare(a.hash, hashTree.hash) !== 0)
            throw new TypeError('Hash mismatch');
        }
        if (a.redeem && a.redeem.output && hashTree) {
          const leafHash = tapleafHash({
            output: a.redeem.output,
            version: o.redeemVersion,
          });
          if (!findScriptPath(hashTree, leafHash))
            throw new TypeError('Redeem script not in tree');
        }
        const witness = _witness();
        // compare the provided redeem data with the one computed from witness
        if (a.redeem && o.redeem) {
          if (a.redeem.redeemVersion) {
            if (a.redeem.redeemVersion !== o.redeem.redeemVersion)
              throw new TypeError('Redeem.redeemVersion and witness mismatch');
          }
          if (a.redeem.output) {
            if (decompile(a.redeem.output).length === 0)
              throw new TypeError('Redeem.output is invalid');
            // output redeem is constructed from the witness
            if (
              o.redeem.output &&
              compare(a.redeem.output, o.redeem.output) !== 0
            )
              throw new TypeError('Redeem.output and witness mismatch');
          }
          if (a.redeem.witness) {
            if (
              o.redeem.witness &&
              !stacksEqual(a.redeem.witness, o.redeem.witness)
            )
              throw new TypeError('Redeem.witness and witness mismatch');
          }
        }
        if (witness && witness.length) {
          if (witness.length === 1) {
            // key spending
            if (a.signature && compare(a.signature, witness[0]) !== 0)
              throw new TypeError('Signature mismatch');
          } else {
            // script path spending
            const controlBlock = witness[witness.length - 1];
            if (controlBlock.length < 33)
              throw new TypeError(
                `The control-block length is too small. Got ${controlBlock.length}, expected min 33.`,
              );
            if ((controlBlock.length - 33) % 32 !== 0)
              throw new TypeError(
                `The control-block length of ${controlBlock.length} is incorrect!`,
              );
            const m = (controlBlock.length - 33) / 32;
            if (m > 128)
              throw new TypeError(
                `The script path is too long. Got ${m}, expected max 128.`,
              );
            const internalPubkey = controlBlock.slice(1, 33);
            if (
              a.internalPubkey &&
              compare(a.internalPubkey, internalPubkey) !== 0
            )
              throw new TypeError('Internal pubkey mismatch');
            if (!getEccLib().isXOnlyPoint(internalPubkey))
              throw new TypeError('Invalid internalPubkey for p2tr witness');
            const leafVersion = controlBlock[0] & TAPLEAF_VERSION_MASK;
            const script = witness[witness.length - 2];
            const leafHash = tapleafHash({ output: script, version: leafVersion });
            const hash = rootHashFromPath(controlBlock, leafHash);
            const outputKey = tweakKey(internalPubkey, hash);
            if (!outputKey)
              // todo: needs test data
              throw new TypeError('Invalid outputKey for p2tr witness');
            if (pubkey.length && compare(pubkey, outputKey.x) !== 0)
              throw new TypeError('Pubkey mismatch for p2tr witness');
            if (outputKey.parity !== (controlBlock[0] & 1))
              throw new Error('Incorrect parity');
          }
        }
      }
      return Object.assign(o, a);
    }

    const FUTURE_SEGWIT_MAX_SIZE = 40;
    const FUTURE_SEGWIT_MIN_SIZE = 2;
    const FUTURE_SEGWIT_MAX_VERSION = 16;
    const FUTURE_SEGWIT_MIN_VERSION = 2;
    const FUTURE_SEGWIT_VERSION_DIFF = 0x50;
    const FUTURE_SEGWIT_VERSION_WARNING =
      'WARNING: Sending to a future segwit version address can lead to loss of funds. ' +
      'End users MUST be warned carefully in the GUI and asked if they wish to proceed ' +
      'with caution. Wallets should verify the segwit version from the output of fromBech32, ' +
      'then decide when it is safe to use which version of segwit.';
    const WARNING_STATES = [false, false];
    /**
     * Decodes a base58check encoded Bitcoin address and returns the version and hash.
     *
     * @param address - The base58check encoded Bitcoin address to decode.
     * @returns An object containing the version and hash of the decoded address.
     * @throws {TypeError} If the address is too short or too long.
     */
    function fromBase58Check(address) {
      const payload = bs58check.decode(address);
      // TODO: 4.0.0, move to "toOutputScript"
      if (payload.length < 21) throw new TypeError(address + ' is too short');
      if (payload.length > 21) throw new TypeError(address + ' is too long');
      const version = readUInt8(payload, 0);
      const hash = payload.slice(1);
      return { version, hash };
    }
    /**
     * Converts a Bech32 or Bech32m encoded address to its corresponding data representation.
     * @param address - The Bech32 or Bech32m encoded address.
     * @returns An object containing the version, prefix, and data of the address.
     * @throws {TypeError} If the address uses the wrong encoding.
     */
    function fromBech32(address) {
      let result;
      let version;
      try {
        result = distExports.bech32.decode(address);
      } catch (e) {}
      if (result) {
        version = result.words[0];
        if (version !== 0) throw new TypeError(address + ' uses wrong encoding');
      } else {
        result = distExports.bech32m.decode(address);
        version = result.words[0];
        if (version === 0) throw new TypeError(address + ' uses wrong encoding');
      }
      const data = distExports.bech32.fromWords(result.words.slice(1));
      return {
        version,
        prefix: result.prefix,
        data: Uint8Array.from(data),
      };
    }
    /**
     * Converts a hash to a Base58Check-encoded string.
     * @param hash - The hash to be encoded.
     * @param version - The version byte to be prepended to the encoded string.
     * @returns The Base58Check-encoded string.
     */
    function toBase58Check(hash, version) {
      parse(tuple([Hash160bitSchema, UInt8Schema]), [hash, version]);
      const payload = new Uint8Array(21);
      writeUInt8(payload, 0, version);
      payload.set(hash, 1);
      return bs58check.encode(payload);
    }
    /**
     * Converts a Bitcoin address to its corresponding output script.
     * @param address - The Bitcoin address to convert.
     * @param network - The Bitcoin network to use. Defaults to the Bitcoin network.
     * @returns The corresponding output script as a Buffer.
     * @throws If the address has an invalid prefix or no matching script.
     */
    function toOutputScript(address, network) {
      network = network || bitcoin;
      let decodeBase58;
      let decodeBech32;
      try {
        decodeBase58 = fromBase58Check(address);
      } catch (e) {}
      if (decodeBase58) {
        if (decodeBase58.version === network.pubKeyHash)
          return p2pkh({ hash: decodeBase58.hash }).output;
        if (decodeBase58.version === network.scriptHash)
          return p2sh({ hash: decodeBase58.hash }).output;
      } else {
        try {
          decodeBech32 = fromBech32(address);
        } catch (e) {}
        if (decodeBech32) {
          if (decodeBech32.prefix !== network.bech32)
            throw new Error(address + ' has an invalid prefix');
          if (decodeBech32.version === 0) {
            if (decodeBech32.data.length === 20)
              return p2wpkh({ hash: decodeBech32.data }).output;
            if (decodeBech32.data.length === 32)
              return p2wsh({ hash: decodeBech32.data }).output;
          } else if (decodeBech32.version === 1) {
            if (decodeBech32.data.length === 32)
              return p2tr({ pubkey: decodeBech32.data }).output;
          } else if (
            decodeBech32.version >= FUTURE_SEGWIT_MIN_VERSION &&
            decodeBech32.version <= FUTURE_SEGWIT_MAX_VERSION &&
            decodeBech32.data.length >= FUTURE_SEGWIT_MIN_SIZE &&
            decodeBech32.data.length <= FUTURE_SEGWIT_MAX_SIZE
          ) {
            if (WARNING_STATES[1] === false) {
              console.warn(FUTURE_SEGWIT_VERSION_WARNING);
              WARNING_STATES[1] = true;
            }
            return compile([
              decodeBech32.version + FUTURE_SEGWIT_VERSION_DIFF,
              decodeBech32.data,
            ]);
          }
        }
      }
      throw new Error(address + ' has no matching Script');
    }

    function varSliceSize(someScript) {
      const length = someScript.length;
      return encodingLength$1(length) + length;
    }
    function vectorSize(someVector) {
      const length = someVector.length;
      return (
        encodingLength$1(length) +
        someVector.reduce((sum, witness) => {
          return sum + varSliceSize(witness);
        }, 0)
      );
    }
    const EMPTY_BUFFER = new Uint8Array(0);
    const EMPTY_WITNESS = [];
    const ZERO = fromHex(
      '0000000000000000000000000000000000000000000000000000000000000000',
    );
    const ONE = fromHex(
      '0000000000000000000000000000000000000000000000000000000000000001',
    );
    const VALUE_UINT64_MAX = fromHex('ffffffffffffffff');
    const BLANK_OUTPUT = {
      script: EMPTY_BUFFER,
      valueBuffer: VALUE_UINT64_MAX,
    };
    function isOutput(out) {
      return out.value !== undefined;
    }
    /**
     * Represents a Bitcoin transaction.
     */
    class Transaction {
      static DEFAULT_SEQUENCE = 0xffffffff;
      static SIGHASH_DEFAULT = 0x00;
      static SIGHASH_ALL = 0x01;
      static SIGHASH_NONE = 0x02;
      static SIGHASH_SINGLE = 0x03;
      static SIGHASH_ANYONECANPAY = 0x80;
      static SIGHASH_OUTPUT_MASK = 0x03;
      static SIGHASH_INPUT_MASK = 0x80;
      static ADVANCED_TRANSACTION_MARKER = 0x00;
      static ADVANCED_TRANSACTION_FLAG = 0x01;
      static fromBuffer(buffer, _NO_STRICT) {
        const bufferReader = new BufferReader(buffer);
        const tx = new Transaction();
        tx.version = bufferReader.readUInt32();
        const marker = bufferReader.readUInt8();
        const flag = bufferReader.readUInt8();
        let hasWitnesses = false;
        if (
          marker === Transaction.ADVANCED_TRANSACTION_MARKER &&
          flag === Transaction.ADVANCED_TRANSACTION_FLAG
        ) {
          hasWitnesses = true;
        } else {
          bufferReader.offset -= 2;
        }
        const vinLen = bufferReader.readVarInt();
        for (let i = 0; i < vinLen; ++i) {
          tx.ins.push({
            hash: bufferReader.readSlice(32),
            index: bufferReader.readUInt32(),
            script: bufferReader.readVarSlice(),
            sequence: bufferReader.readUInt32(),
            witness: EMPTY_WITNESS,
          });
        }
        const voutLen = bufferReader.readVarInt();
        for (let i = 0; i < voutLen; ++i) {
          tx.outs.push({
            value: bufferReader.readInt64(),
            script: bufferReader.readVarSlice(),
          });
        }
        if (hasWitnesses) {
          for (let i = 0; i < vinLen; ++i) {
            tx.ins[i].witness = bufferReader.readVector();
          }
          // was this pointless?
          if (!tx.hasWitnesses())
            throw new Error('Transaction has superfluous witness data');
        }
        tx.locktime = bufferReader.readUInt32();
        if (_NO_STRICT) return tx;
        if (bufferReader.offset !== buffer.length)
          throw new Error('Transaction has unexpected data');
        return tx;
      }
      static fromHex(hex) {
        return Transaction.fromBuffer(fromHex(hex), false);
      }
      static isCoinbaseHash(buffer) {
        parse(Hash256bitSchema, buffer);
        for (let i = 0; i < 32; ++i) {
          if (buffer[i] !== 0) return false;
        }
        return true;
      }
      version = 1;
      locktime = 0;
      ins = [];
      outs = [];
      isCoinbase() {
        return (
          this.ins.length === 1 && Transaction.isCoinbaseHash(this.ins[0].hash)
        );
      }
      addInput(hash, index, sequence, scriptSig) {
        parse(
          tuple([
            Hash256bitSchema,
            UInt32Schema,
            nullable(optional(UInt32Schema)),
            nullable(optional(BufferSchema)),
          ]),
          [hash, index, sequence, scriptSig],
        );
        if (sequence === undefined || sequence === null) {
          sequence = Transaction.DEFAULT_SEQUENCE;
        }
        // Add the input and return the input's index
        return (
          this.ins.push({
            hash,
            index,
            script: scriptSig || EMPTY_BUFFER,
            sequence: sequence,
            witness: EMPTY_WITNESS,
          }) - 1
        );
      }
      addOutput(scriptPubKey, value) {
        parse(tuple([BufferSchema, SatoshiSchema]), [
          scriptPubKey,
          value,
        ]);
        // Add the output and return the output's index
        return (
          this.outs.push({
            script: scriptPubKey,
            value,
          }) - 1
        );
      }
      hasWitnesses() {
        return this.ins.some(x => {
          return x.witness.length !== 0;
        });
      }
      stripWitnesses() {
        this.ins.forEach(input => {
          input.witness = EMPTY_WITNESS; // Set witness data to an empty array
        });
      }
      weight() {
        const base = this.byteLength(false);
        const total = this.byteLength(true);
        return base * 3 + total;
      }
      virtualSize() {
        return Math.ceil(this.weight() / 4);
      }
      byteLength(_ALLOW_WITNESS = true) {
        const hasWitnesses = _ALLOW_WITNESS && this.hasWitnesses();
        return (
          (hasWitnesses ? 10 : 8) +
          encodingLength$1(this.ins.length) +
          encodingLength$1(this.outs.length) +
          this.ins.reduce((sum, input) => {
            return sum + 40 + varSliceSize(input.script);
          }, 0) +
          this.outs.reduce((sum, output) => {
            return sum + 8 + varSliceSize(output.script);
          }, 0) +
          (hasWitnesses
            ? this.ins.reduce((sum, input) => {
                return sum + vectorSize(input.witness);
              }, 0)
            : 0)
        );
      }
      clone() {
        const newTx = new Transaction();
        newTx.version = this.version;
        newTx.locktime = this.locktime;
        newTx.ins = this.ins.map(txIn => {
          return {
            hash: txIn.hash,
            index: txIn.index,
            script: txIn.script,
            sequence: txIn.sequence,
            witness: txIn.witness,
          };
        });
        newTx.outs = this.outs.map(txOut => {
          return {
            script: txOut.script,
            value: txOut.value,
          };
        });
        return newTx;
      }
      /**
       * Hash transaction for signing a specific input.
       *
       * Bitcoin uses a different hash for each signed transaction input.
       * This method copies the transaction, makes the necessary changes based on the
       * hashType, and then hashes the result.
       * This hash can then be used to sign the provided transaction input.
       */
      hashForSignature(inIndex, prevOutScript, hashType) {
        parse(tuple([UInt32Schema, BufferSchema, number()]), [
          inIndex,
          prevOutScript,
          hashType,
        ]);
        // https://github.com/bitcoin/bitcoin/blob/master/src/test/sighash_tests.cpp#L29
        if (inIndex >= this.ins.length) return ONE;
        // ignore OP_CODESEPARATOR
        const ourScript = compile(
          decompile(prevOutScript).filter(x => {
            return x !== OPS$6.OP_CODESEPARATOR;
          }),
        );
        const txTmp = this.clone();
        // SIGHASH_NONE: ignore all outputs? (wildcard payee)
        if ((hashType & 0x1f) === Transaction.SIGHASH_NONE) {
          txTmp.outs = [];
          // ignore sequence numbers (except at inIndex)
          txTmp.ins.forEach((input, i) => {
            if (i === inIndex) return;
            input.sequence = 0;
          });
          // SIGHASH_SINGLE: ignore all outputs, except at the same index?
        } else if ((hashType & 0x1f) === Transaction.SIGHASH_SINGLE) {
          // https://github.com/bitcoin/bitcoin/blob/master/src/test/sighash_tests.cpp#L60
          if (inIndex >= this.outs.length) return ONE;
          // truncate outputs after
          txTmp.outs.length = inIndex + 1;
          // "blank" outputs before
          for (let i = 0; i < inIndex; i++) {
            txTmp.outs[i] = BLANK_OUTPUT;
          }
          // ignore sequence numbers (except at inIndex)
          txTmp.ins.forEach((input, y) => {
            if (y === inIndex) return;
            input.sequence = 0;
          });
        }
        // SIGHASH_ANYONECANPAY: ignore inputs entirely?
        if (hashType & Transaction.SIGHASH_ANYONECANPAY) {
          txTmp.ins = [txTmp.ins[inIndex]];
          txTmp.ins[0].script = ourScript;
          // SIGHASH_ALL: only ignore input scripts
        } else {
          // "blank" others input scripts
          txTmp.ins.forEach(input => {
            input.script = EMPTY_BUFFER;
          });
          txTmp.ins[inIndex].script = ourScript;
        }
        // serialize and hash
        const buffer = new Uint8Array(txTmp.byteLength(false) + 4);
        writeInt32(buffer, buffer.length - 4, hashType, 'LE');
        txTmp.__toBuffer(buffer, 0, false);
        return hash256$2(buffer);
      }
      hashForWitnessV1(inIndex, prevOutScripts, values, hashType, leafHash, annex) {
        // https://github.com/bitcoin/bips/blob/master/bip-0341.mediawiki#common-signature-message
        parse(
          tuple([
            UInt32Schema,
            array(BufferSchema),
            array(SatoshiSchema),
            UInt32Schema,
          ]),
          [inIndex, prevOutScripts, values, hashType],
        );
        if (
          values.length !== this.ins.length ||
          prevOutScripts.length !== this.ins.length
        ) {
          throw new Error('Must supply prevout script and value for all inputs');
        }
        const outputType =
          hashType === Transaction.SIGHASH_DEFAULT
            ? Transaction.SIGHASH_ALL
            : hashType & Transaction.SIGHASH_OUTPUT_MASK;
        const inputType = hashType & Transaction.SIGHASH_INPUT_MASK;
        const isAnyoneCanPay = inputType === Transaction.SIGHASH_ANYONECANPAY;
        const isNone = outputType === Transaction.SIGHASH_NONE;
        const isSingle = outputType === Transaction.SIGHASH_SINGLE;
        let hashPrevouts = EMPTY_BUFFER;
        let hashAmounts = EMPTY_BUFFER;
        let hashScriptPubKeys = EMPTY_BUFFER;
        let hashSequences = EMPTY_BUFFER;
        let hashOutputs = EMPTY_BUFFER;
        if (!isAnyoneCanPay) {
          let bufferWriter = BufferWriter.withCapacity(36 * this.ins.length);
          this.ins.forEach(txIn => {
            bufferWriter.writeSlice(txIn.hash);
            bufferWriter.writeUInt32(txIn.index);
          });
          hashPrevouts = sha256$2(bufferWriter.end());
          bufferWriter = BufferWriter.withCapacity(8 * this.ins.length);
          values.forEach(value => bufferWriter.writeInt64(value));
          hashAmounts = sha256$2(bufferWriter.end());
          bufferWriter = BufferWriter.withCapacity(
            prevOutScripts.map(varSliceSize).reduce((a, b) => a + b),
          );
          prevOutScripts.forEach(prevOutScript =>
            bufferWriter.writeVarSlice(prevOutScript),
          );
          hashScriptPubKeys = sha256$2(bufferWriter.end());
          bufferWriter = BufferWriter.withCapacity(4 * this.ins.length);
          this.ins.forEach(txIn => bufferWriter.writeUInt32(txIn.sequence));
          hashSequences = sha256$2(bufferWriter.end());
        }
        if (!(isNone || isSingle)) {
          if (!this.outs.length)
            throw new Error('Add outputs to the transaction before signing.');
          const txOutsSize = this.outs
            .map(output => 8 + varSliceSize(output.script))
            .reduce((a, b) => a + b);
          const bufferWriter = BufferWriter.withCapacity(txOutsSize);
          this.outs.forEach(out => {
            bufferWriter.writeInt64(out.value);
            bufferWriter.writeVarSlice(out.script);
          });
          hashOutputs = sha256$2(bufferWriter.end());
        } else if (isSingle && inIndex < this.outs.length) {
          const output = this.outs[inIndex];
          const bufferWriter = BufferWriter.withCapacity(
            8 + varSliceSize(output.script),
          );
          bufferWriter.writeInt64(output.value);
          bufferWriter.writeVarSlice(output.script);
          hashOutputs = sha256$2(bufferWriter.end());
        }
        const spendType = (leafHash ? 2 : 0) + (annex ? 1 : 0);
        // Length calculation from:
        // https://github.com/bitcoin/bips/blob/master/bip-0341.mediawiki#cite_note-14
        // With extension from:
        // https://github.com/bitcoin/bips/blob/master/bip-0342.mediawiki#signature-validation
        const sigMsgSize =
          174 -
          (isAnyoneCanPay ? 49 : 0) -
          (isNone ? 32 : 0) +
          (annex ? 32 : 0) +
          (leafHash ? 37 : 0);
        const sigMsgWriter = BufferWriter.withCapacity(sigMsgSize);
        sigMsgWriter.writeUInt8(hashType);
        // Transaction
        sigMsgWriter.writeUInt32(this.version);
        sigMsgWriter.writeUInt32(this.locktime);
        sigMsgWriter.writeSlice(hashPrevouts);
        sigMsgWriter.writeSlice(hashAmounts);
        sigMsgWriter.writeSlice(hashScriptPubKeys);
        sigMsgWriter.writeSlice(hashSequences);
        if (!(isNone || isSingle)) {
          sigMsgWriter.writeSlice(hashOutputs);
        }
        // Input
        sigMsgWriter.writeUInt8(spendType);
        if (isAnyoneCanPay) {
          const input = this.ins[inIndex];
          sigMsgWriter.writeSlice(input.hash);
          sigMsgWriter.writeUInt32(input.index);
          sigMsgWriter.writeInt64(values[inIndex]);
          sigMsgWriter.writeVarSlice(prevOutScripts[inIndex]);
          sigMsgWriter.writeUInt32(input.sequence);
        } else {
          sigMsgWriter.writeUInt32(inIndex);
        }
        if (annex) {
          const bufferWriter = BufferWriter.withCapacity(varSliceSize(annex));
          bufferWriter.writeVarSlice(annex);
          sigMsgWriter.writeSlice(sha256$2(bufferWriter.end()));
        }
        // Output
        if (isSingle) {
          sigMsgWriter.writeSlice(hashOutputs);
        }
        // BIP342 extension
        if (leafHash) {
          sigMsgWriter.writeSlice(leafHash);
          sigMsgWriter.writeUInt8(0);
          sigMsgWriter.writeUInt32(0xffffffff);
        }
        // Extra zero byte because:
        // https://github.com/bitcoin/bips/blob/master/bip-0341.mediawiki#cite_note-19
        return taggedHash$2(
          'TapSighash',
          concat([Uint8Array.from([0x00]), sigMsgWriter.end()]),
        );
      }
      hashForWitnessV0(inIndex, prevOutScript, value, hashType) {
        parse(
          tuple([
            UInt32Schema,
            BufferSchema,
            SatoshiSchema,
            UInt32Schema,
          ]),
          [inIndex, prevOutScript, value, hashType],
        );
        let tbuffer = Uint8Array.from([]);
        let bufferWriter;
        let hashOutputs = ZERO;
        let hashPrevouts = ZERO;
        let hashSequence = ZERO;
        if (!(hashType & Transaction.SIGHASH_ANYONECANPAY)) {
          tbuffer = new Uint8Array(36 * this.ins.length);
          bufferWriter = new BufferWriter(tbuffer, 0);
          this.ins.forEach(txIn => {
            bufferWriter.writeSlice(txIn.hash);
            bufferWriter.writeUInt32(txIn.index);
          });
          hashPrevouts = hash256$2(tbuffer);
        }
        if (
          !(hashType & Transaction.SIGHASH_ANYONECANPAY) &&
          (hashType & 0x1f) !== Transaction.SIGHASH_SINGLE &&
          (hashType & 0x1f) !== Transaction.SIGHASH_NONE
        ) {
          tbuffer = new Uint8Array(4 * this.ins.length);
          bufferWriter = new BufferWriter(tbuffer, 0);
          this.ins.forEach(txIn => {
            bufferWriter.writeUInt32(txIn.sequence);
          });
          hashSequence = hash256$2(tbuffer);
        }
        if (
          (hashType & 0x1f) !== Transaction.SIGHASH_SINGLE &&
          (hashType & 0x1f) !== Transaction.SIGHASH_NONE
        ) {
          const txOutsSize = this.outs.reduce((sum, output) => {
            return sum + 8 + varSliceSize(output.script);
          }, 0);
          tbuffer = new Uint8Array(txOutsSize);
          bufferWriter = new BufferWriter(tbuffer, 0);
          this.outs.forEach(out => {
            bufferWriter.writeInt64(out.value);
            bufferWriter.writeVarSlice(out.script);
          });
          hashOutputs = hash256$2(tbuffer);
        } else if (
          (hashType & 0x1f) === Transaction.SIGHASH_SINGLE &&
          inIndex < this.outs.length
        ) {
          const output = this.outs[inIndex];
          tbuffer = new Uint8Array(8 + varSliceSize(output.script));
          bufferWriter = new BufferWriter(tbuffer, 0);
          bufferWriter.writeInt64(output.value);
          bufferWriter.writeVarSlice(output.script);
          hashOutputs = hash256$2(tbuffer);
        }
        tbuffer = new Uint8Array(156 + varSliceSize(prevOutScript));
        bufferWriter = new BufferWriter(tbuffer, 0);
        const input = this.ins[inIndex];
        bufferWriter.writeUInt32(this.version);
        bufferWriter.writeSlice(hashPrevouts);
        bufferWriter.writeSlice(hashSequence);
        bufferWriter.writeSlice(input.hash);
        bufferWriter.writeUInt32(input.index);
        bufferWriter.writeVarSlice(prevOutScript);
        bufferWriter.writeInt64(value);
        bufferWriter.writeUInt32(input.sequence);
        bufferWriter.writeSlice(hashOutputs);
        bufferWriter.writeUInt32(this.locktime);
        bufferWriter.writeUInt32(hashType);
        return hash256$2(tbuffer);
      }
      getHash(forWitness) {
        // wtxid for coinbase is always 32 bytes of 0x00
        if (forWitness && this.isCoinbase()) return new Uint8Array(32);
        return hash256$2(this.__toBuffer(undefined, undefined, forWitness));
      }
      getId() {
        // transaction hash's are displayed in reverse order
        return toHex(reverseBuffer(this.getHash(false)));
      }
      toBuffer(buffer, initialOffset) {
        return this.__toBuffer(buffer, initialOffset, true);
      }
      toHex() {
        return toHex(this.toBuffer(undefined, undefined));
      }
      setInputScript(index, scriptSig) {
        parse(tuple([number(), BufferSchema]), [index, scriptSig]);
        this.ins[index].script = scriptSig;
      }
      setWitness(index, witness) {
        parse(tuple([number(), array(BufferSchema)]), [
          index,
          witness,
        ]);
        this.ins[index].witness = witness;
      }
      __toBuffer(buffer, initialOffset, _ALLOW_WITNESS = false) {
        if (!buffer) buffer = new Uint8Array(this.byteLength(_ALLOW_WITNESS));
        const bufferWriter = new BufferWriter(buffer, initialOffset || 0);
        bufferWriter.writeUInt32(this.version);
        const hasWitnesses = _ALLOW_WITNESS && this.hasWitnesses();
        if (hasWitnesses) {
          bufferWriter.writeUInt8(Transaction.ADVANCED_TRANSACTION_MARKER);
          bufferWriter.writeUInt8(Transaction.ADVANCED_TRANSACTION_FLAG);
        }
        bufferWriter.writeVarInt(this.ins.length);
        this.ins.forEach(txIn => {
          bufferWriter.writeSlice(txIn.hash);
          bufferWriter.writeUInt32(txIn.index);
          bufferWriter.writeVarSlice(txIn.script);
          bufferWriter.writeUInt32(txIn.sequence);
        });
        bufferWriter.writeVarInt(this.outs.length);
        this.outs.forEach(txOut => {
          if (isOutput(txOut)) {
            bufferWriter.writeInt64(txOut.value);
          } else {
            bufferWriter.writeSlice(txOut.valueBuffer);
          }
          bufferWriter.writeVarSlice(txOut.script);
        });
        if (hasWitnesses) {
          this.ins.forEach(input => {
            bufferWriter.writeVector(input.witness);
          });
        }
        bufferWriter.writeUInt32(this.locktime);
        // avoid slicing unless necessary
        if (initialOffset !== undefined)
          return buffer.slice(initialOffset, bufferWriter.offset);
        return buffer;
      }
    }

    var GlobalTypes;
    (function(GlobalTypes) {
      GlobalTypes[(GlobalTypes['UNSIGNED_TX'] = 0)] = 'UNSIGNED_TX';
      GlobalTypes[(GlobalTypes['GLOBAL_XPUB'] = 1)] = 'GLOBAL_XPUB';
    })(GlobalTypes || (GlobalTypes = {}));
    var InputTypes;
    (function(InputTypes) {
      InputTypes[(InputTypes['NON_WITNESS_UTXO'] = 0)] = 'NON_WITNESS_UTXO';
      InputTypes[(InputTypes['WITNESS_UTXO'] = 1)] = 'WITNESS_UTXO';
      InputTypes[(InputTypes['PARTIAL_SIG'] = 2)] = 'PARTIAL_SIG';
      InputTypes[(InputTypes['SIGHASH_TYPE'] = 3)] = 'SIGHASH_TYPE';
      InputTypes[(InputTypes['REDEEM_SCRIPT'] = 4)] = 'REDEEM_SCRIPT';
      InputTypes[(InputTypes['WITNESS_SCRIPT'] = 5)] = 'WITNESS_SCRIPT';
      InputTypes[(InputTypes['BIP32_DERIVATION'] = 6)] = 'BIP32_DERIVATION';
      InputTypes[(InputTypes['FINAL_SCRIPTSIG'] = 7)] = 'FINAL_SCRIPTSIG';
      InputTypes[(InputTypes['FINAL_SCRIPTWITNESS'] = 8)] = 'FINAL_SCRIPTWITNESS';
      InputTypes[(InputTypes['POR_COMMITMENT'] = 9)] = 'POR_COMMITMENT';
      InputTypes[(InputTypes['TAP_KEY_SIG'] = 19)] = 'TAP_KEY_SIG';
      InputTypes[(InputTypes['TAP_SCRIPT_SIG'] = 20)] = 'TAP_SCRIPT_SIG';
      InputTypes[(InputTypes['TAP_LEAF_SCRIPT'] = 21)] = 'TAP_LEAF_SCRIPT';
      InputTypes[(InputTypes['TAP_BIP32_DERIVATION'] = 22)] =
        'TAP_BIP32_DERIVATION';
      InputTypes[(InputTypes['TAP_INTERNAL_KEY'] = 23)] = 'TAP_INTERNAL_KEY';
      InputTypes[(InputTypes['TAP_MERKLE_ROOT'] = 24)] = 'TAP_MERKLE_ROOT';
    })(InputTypes || (InputTypes = {}));
    var OutputTypes;
    (function(OutputTypes) {
      OutputTypes[(OutputTypes['REDEEM_SCRIPT'] = 0)] = 'REDEEM_SCRIPT';
      OutputTypes[(OutputTypes['WITNESS_SCRIPT'] = 1)] = 'WITNESS_SCRIPT';
      OutputTypes[(OutputTypes['BIP32_DERIVATION'] = 2)] = 'BIP32_DERIVATION';
      OutputTypes[(OutputTypes['TAP_INTERNAL_KEY'] = 5)] = 'TAP_INTERNAL_KEY';
      OutputTypes[(OutputTypes['TAP_TREE'] = 6)] = 'TAP_TREE';
      OutputTypes[(OutputTypes['TAP_BIP32_DERIVATION'] = 7)] =
        'TAP_BIP32_DERIVATION';
    })(OutputTypes || (OutputTypes = {}));

    const checkUInt64 = (n) => {
        if (n < 0 || n > 0xffffffffffffffffn) {
            throw new RangeError('value out of range');
        }
    };
    function checkUInt53(n) {
        if (n < 0 || n > Number.MAX_SAFE_INTEGER || n % 1 !== 0)
            throw new RangeError('value out of range');
    }
    function checkUint53OrUint64(n) {
        if (typeof n === 'number')
            checkUInt53(n);
        else
            checkUInt64(n);
    }
    function encode(n, buffer, offset) {
        checkUint53OrUint64(n);
        if (offset === undefined)
            offset = 0;
        if (buffer === undefined) {
            buffer = new Uint8Array(encodingLength(n));
        }
        let bytes = 0;
        // 8 bit
        if (n < 0xfd) {
            buffer.set([Number(n)], offset);
            bytes = 1;
            // 16 bit
        }
        else if (n <= 0xffff) {
            buffer.set([0xfd], offset);
            writeUInt16(buffer, offset + 1, Number(n), 'LE');
            bytes = 3;
            // 32 bit
        }
        else if (n <= 0xffffffff) {
            buffer.set([0xfe], offset);
            writeUInt32(buffer, offset + 1, Number(n), 'LE');
            bytes = 5;
            // 64 bit
        }
        else {
            buffer.set([0xff], offset);
            writeUInt64(buffer, offset + 1, BigInt(n), 'LE');
            bytes = 9;
        }
        return { buffer, bytes };
    }
    function decode(buffer, offset) {
        if (offset === undefined)
            offset = 0;
        const first = buffer.at(offset);
        if (first === undefined)
            throw new Error('buffer too small');
        // 8 bit
        if (first < 0xfd) {
            return { numberValue: first, bigintValue: BigInt(first), bytes: 1 };
            // 16 bit
        }
        else if (first === 0xfd) {
            const val = readUInt16(buffer, offset + 1, 'LE');
            return {
                numberValue: val,
                bigintValue: BigInt(val),
                bytes: 3
            };
            // 32 bit
        }
        else if (first === 0xfe) {
            const val = readUInt32(buffer, offset + 1, 'LE');
            return {
                numberValue: val,
                bigintValue: BigInt(val),
                bytes: 5
            };
            // 64 bit
        }
        else {
            const number = readUInt64(buffer, offset + 1, 'LE');
            return { numberValue: number <= Number.MAX_SAFE_INTEGER ? Number(number) : null, bigintValue: number, bytes: 9 };
        }
    }
    function encodingLength(n) {
        checkUint53OrUint64(n);
        return n < 0xfd ? 1 : n <= 0xffff ? 3 : n <= 0xffffffff ? 5 : 9;
    }

    const range = n => [...Array(n).keys()];
    const isValidDERKey = pubkey =>
      (pubkey.length === 33 && [2, 3].includes(pubkey[0])) ||
      (pubkey.length === 65 && 4 === pubkey[0]);
    function makeConverter$4(TYPE_BYTE, isValidPubkey = isValidDERKey) {
      function decode(keyVal) {
        if (keyVal.key[0] !== TYPE_BYTE) {
          throw new Error(
            'Decode Error: could not decode bip32Derivation with key 0x' +
              toHex(keyVal.key),
          );
        }
        const pubkey = keyVal.key.slice(1);
        if (!isValidPubkey(pubkey)) {
          throw new Error(
            'Decode Error: bip32Derivation has invalid pubkey in key 0x' +
              toHex(keyVal.key),
          );
        }
        if ((keyVal.value.length / 4) % 1 !== 0) {
          throw new Error(
            'Decode Error: Input BIP32_DERIVATION value length should be multiple of 4',
          );
        }
        const data = {
          masterFingerprint: keyVal.value.slice(0, 4),
          pubkey,
          path: 'm',
        };
        for (const i of range(keyVal.value.length / 4 - 1)) {
          const val = readUInt32(keyVal.value, i * 4 + 4, 'LE');
          const isHard = !!(val & 0x80000000);
          const idx = val & 0x7fffffff;
          data.path += '/' + idx.toString(10) + (isHard ? "'" : '');
        }
        return data;
      }
      function encode(data) {
        const head = Uint8Array.from([TYPE_BYTE]);
        const key = concat([head, data.pubkey]);
        const splitPath = data.path.split('/');
        const value = new Uint8Array(splitPath.length * 4);
        value.set(data.masterFingerprint, 0);
        let offset = 4;
        splitPath.slice(1).forEach(level => {
          const isHard = level.slice(-1) === "'";
          let num = 0x7fffffff & parseInt(isHard ? level.slice(0, -1) : level, 10);
          if (isHard) num += 0x80000000;
          writeUInt32(value, offset, num, 'LE');
          offset += 4;
        });
        return {
          key,
          value,
        };
      }
      const expected =
        '{ masterFingerprint: Uint8Array; pubkey: Uint8Array; path: string; }';
      function check(data) {
        return (
          data.pubkey instanceof Uint8Array &&
          data.masterFingerprint instanceof Uint8Array &&
          typeof data.path === 'string' &&
          isValidPubkey(data.pubkey) &&
          data.masterFingerprint.length === 4
        );
      }
      function canAddToArray(array, item, dupeSet) {
        const dupeString = toHex(item.pubkey);
        if (dupeSet.has(dupeString)) return false;
        dupeSet.add(dupeString);
        return (
          array.filter(v => compare(v.pubkey, item.pubkey) === 0).length === 0
        );
      }
      return {
        decode,
        encode,
        check,
        expected,
        canAddToArray,
      };
    }

    function makeChecker(pubkeyTypes) {
      return checkPubkey;
      function checkPubkey(keyVal) {
        let pubkey;
        if (pubkeyTypes.includes(keyVal.key[0])) {
          pubkey = keyVal.key.slice(1);
          if (
            !(pubkey.length === 33 || pubkey.length === 65) ||
            ![2, 3, 4].includes(pubkey[0])
          ) {
            throw new Error(
              'Format Error: invalid pubkey in key 0x' + toHex(keyVal.key),
            );
          }
        }
        return pubkey;
      }
    }

    function makeConverter$3(TYPE_BYTE) {
      function decode(keyVal) {
        if (keyVal.key[0] !== TYPE_BYTE) {
          throw new Error(
            'Decode Error: could not decode redeemScript with key 0x' +
              toHex(keyVal.key),
          );
        }
        return keyVal.value;
      }
      function encode(data) {
        const key = Uint8Array.from([TYPE_BYTE]);
        return {
          key,
          value: data,
        };
      }
      const expected = 'Uint8Array';
      function check(data) {
        return data instanceof Uint8Array;
      }
      function canAdd(currentData, newData) {
        return !!currentData && !!newData && currentData.redeemScript === undefined;
      }
      return {
        decode,
        encode,
        check,
        expected,
        canAdd,
      };
    }

    const isValidBIP340Key = pubkey => pubkey.length === 32;
    function makeConverter$2(TYPE_BYTE) {
      const parent = makeConverter$4(TYPE_BYTE, isValidBIP340Key);
      function decode$1(keyVal) {
        const { numberValue: nHashes, bytes: nHashesLen } = decode(
          keyVal.value,
        );
        const base = parent.decode({
          key: keyVal.key,
          value: keyVal.value.slice(nHashesLen + Number(nHashes) * 32),
        });
        const leafHashes = new Array(Number(nHashes));
        for (let i = 0, _offset = nHashesLen; i < nHashes; i++, _offset += 32) {
          leafHashes[i] = keyVal.value.slice(_offset, _offset + 32);
        }
        return { ...base, leafHashes };
      }
      function encode$1(data) {
        const base = parent.encode(data);
        const nHashesLen = encodingLength(data.leafHashes.length);
        const nHashesBuf = new Uint8Array(nHashesLen);
        encode(data.leafHashes.length, nHashesBuf);
        const value = concat([nHashesBuf, ...data.leafHashes, base.value]);
        return { ...base, value };
      }
      const expected =
        '{ ' +
        'masterFingerprint: Uint8Array; ' +
        'pubkey: Uint8Array; ' +
        'path: string; ' +
        'leafHashes: Uint8Array[]; ' +
        '}';
      function check(data) {
        return (
          Array.isArray(data.leafHashes) &&
          data.leafHashes.every(
            leafHash => leafHash instanceof Uint8Array && leafHash.length === 32,
          ) &&
          parent.check(data)
        );
      }
      return {
        decode: decode$1,
        encode: encode$1,
        check,
        expected,
        canAddToArray: parent.canAddToArray,
      };
    }

    function makeConverter$1(TYPE_BYTE) {
      function decode(keyVal) {
        if (keyVal.key[0] !== TYPE_BYTE || keyVal.key.length !== 1) {
          throw new Error(
            'Decode Error: could not decode tapInternalKey with key 0x' +
              toHex(keyVal.key),
          );
        }
        if (keyVal.value.length !== 32) {
          throw new Error(
            'Decode Error: tapInternalKey not a 32-byte x-only pubkey',
          );
        }
        return keyVal.value;
      }
      function encode(value) {
        const key = Uint8Array.from([TYPE_BYTE]);
        return { key, value };
      }
      const expected = 'Uint8Array';
      function check(data) {
        return data instanceof Uint8Array && data.length === 32;
      }
      function canAdd(currentData, newData) {
        return (
          !!currentData && !!newData && currentData.tapInternalKey === undefined
        );
      }
      return {
        decode,
        encode,
        check,
        expected,
        canAdd,
      };
    }

    function makeConverter(TYPE_BYTE) {
      function decode(keyVal) {
        if (keyVal.key[0] !== TYPE_BYTE) {
          throw new Error(
            'Decode Error: could not decode witnessScript with key 0x' +
              toHex(keyVal.key),
          );
        }
        return keyVal.value;
      }
      function encode(data) {
        const key = Uint8Array.from([TYPE_BYTE]);
        return {
          key,
          value: data,
        };
      }
      const expected = 'Uint8Array';
      function check(data) {
        return data instanceof Uint8Array;
      }
      function canAdd(currentData, newData) {
        return (
          !!currentData && !!newData && currentData.witnessScript === undefined
        );
      }
      return {
        decode,
        encode,
        check,
        expected,
        canAdd,
      };
    }

    ({
      bip32Derivation: makeConverter$4(InputTypes.BIP32_DERIVATION),
      redeemScript: makeConverter$3(InputTypes.REDEEM_SCRIPT),
      witnessScript: makeConverter(InputTypes.WITNESS_SCRIPT),
      checkPubkey: makeChecker([
        InputTypes.PARTIAL_SIG,
        InputTypes.BIP32_DERIVATION,
      ]),
      tapBip32Derivation: makeConverter$2(
        InputTypes.TAP_BIP32_DERIVATION,
      ),
      tapInternalKey: makeConverter$1(InputTypes.TAP_INTERNAL_KEY)});
    ({
      bip32Derivation: makeConverter$4(OutputTypes.BIP32_DERIVATION),
      redeemScript: makeConverter$3(OutputTypes.REDEEM_SCRIPT),
      witnessScript: makeConverter(OutputTypes.WITNESS_SCRIPT),
      checkPubkey: makeChecker([OutputTypes.BIP32_DERIVATION]),
      tapBip32Derivation: makeConverter$2(
        OutputTypes.TAP_BIP32_DERIVATION,
      ),
      tapInternalKey: makeConverter$1(OutputTypes.TAP_INTERNAL_KEY),
    });

    /** Exact monetary primitives. This module has no runtime dependencies. */
    /** Normalize a raw integer without preserving an already rounded number. */
    function toRawInteger(value, label = 'amount') {
        if (typeof value === 'bigint')
            return value;
        if (typeof value === 'number' && Number.isSafeInteger(value))
            return BigInt(value);
        if (typeof value === 'string' && /^-?\d+$/.test(value) && value.length <= 100)
            return BigInt(value);
        throw new Error(`${label}: expected an exact integer; use bigint or an integer string for large values`);
    }

    function ensureHex(hex, label = 'hex') {
        const normalized = String(hex || '').trim().toLowerCase();
        if (!/^[0-9a-f]*$/.test(normalized) || normalized.length % 2 !== 0) {
            throw new Error(`Invalid ${label}: expected even-length hex string`);
        }
        return normalized;
    }
    function hexToBytes(hex) {
        const normalized = ensureHex(hex);
        const bytes = new Uint8Array(normalized.length / 2);
        for (let i = 0; i < normalized.length; i += 2) {
            bytes[i / 2] = Number.parseInt(normalized.slice(i, i + 2), 16);
        }
        return bytes;
    }
    function bytesToHex$1(bytes) {
        return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
    }
    function concatBytes(...parts) {
        const total = parts.reduce((sum, part) => sum + part.length, 0);
        const out = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
            out.set(part, offset);
            offset += part.length;
        }
        return out;
    }
    function asciiBytes(text) {
        return Uint8Array.from(Array.from(text, (char) => char.charCodeAt(0)));
    }
    function reverseBytes(bytes) {
        return Uint8Array.from(Array.from(bytes).reverse());
    }
    function u32LE(value) {
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
            throw new Error(`uint32 out of range: ${value}`);
        }
        const out = new Uint8Array(4);
        const view = new DataView(out.buffer);
        view.setUint32(0, value, true);
        return out;
    }
    function u64LE(value) {
        const bigintValue = toRawInteger(value);
        if (bigintValue < 0n || bigintValue > 0xffffffffffffffffn) {
            throw new Error(`uint64 out of range: ${bigintValue}`);
        }
        const out = new Uint8Array(8);
        let remaining = bigintValue;
        for (let i = 0; i < 8; i += 1) {
            out[i] = Number(remaining & 0xffn);
            remaining >>= 8n;
        }
        return out;
    }
    function i64LE(value) {
        const bigintValue = toRawInteger(value);
        if (bigintValue < -0x8000000000000000n || bigintValue > 0x7fffffffffffffffn) {
            throw new Error(`int64 out of range: ${bigintValue}`);
        }
        const out = new Uint8Array(8);
        const view = new DataView(out.buffer);
        view.setBigInt64(0, bigintValue, true);
        return out;
    }
    function compactSize(value) {
        const bigintValue = toRawInteger(value);
        if (bigintValue < 0n)
            throw new Error('CompactSize cannot encode negative numbers');
        if (bigintValue < 253n) {
            return Uint8Array.of(Number(bigintValue));
        }
        if (bigintValue <= 0xffffn) {
            return concatBytes(Uint8Array.of(0xfd), u16LE(Number(bigintValue)));
        }
        if (bigintValue <= 0xffffffffn) {
            return concatBytes(Uint8Array.of(0xfe), u32LE(Number(bigintValue)));
        }
        return concatBytes(Uint8Array.of(0xff), u64LE(bigintValue));
    }
    function u16LE(value) {
        if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
            throw new Error(`uint16 out of range: ${value}`);
        }
        const out = new Uint8Array(2);
        const view = new DataView(out.buffer);
        view.setUint16(0, value, true);
        return out;
    }
    function pushData$1(data) {
        if (data.length > 0xffff) {
            throw new Error(`Pushdata too large for current implementation: ${data.length} bytes`);
        }
        if (data.length < 0x4c) {
            return concatBytes(Uint8Array.of(data.length), data);
        }
        if (data.length <= 0xff) {
            return concatBytes(Uint8Array.of(0x4c, data.length), data);
        }
        return concatBytes(Uint8Array.of(0x4d), u16LE(data.length), data);
    }

    // base-x encoding / decoding
    // Copyright (c) 2018 base-x contributors
    // Copyright (c) 2014-2018 The Bitcoin Core developers (base58.cpp)
    // Distributed under the MIT software license, see the accompanying
    // file LICENSE or http://www.opensource.org/licenses/mit-license.php.
    function base (ALPHABET) {
      if (ALPHABET.length >= 255) { throw new TypeError('Alphabet too long') }
      const BASE_MAP = new Uint8Array(256);
      for (let j = 0; j < BASE_MAP.length; j++) {
        BASE_MAP[j] = 255;
      }
      for (let i = 0; i < ALPHABET.length; i++) {
        const x = ALPHABET.charAt(i);
        const xc = x.charCodeAt(0);
        if (BASE_MAP[xc] !== 255) { throw new TypeError(x + ' is ambiguous') }
        BASE_MAP[xc] = i;
      }
      const BASE = ALPHABET.length;
      const LEADER = ALPHABET.charAt(0);
      const FACTOR = Math.log(BASE) / Math.log(256); // log(BASE) / log(256), rounded up
      const iFACTOR = Math.log(256) / Math.log(BASE); // log(256) / log(BASE), rounded up
      function encode (source) {
        // eslint-disable-next-line no-empty
        if (source instanceof Uint8Array) ; else if (ArrayBuffer.isView(source)) {
          source = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        } else if (Array.isArray(source)) {
          source = Uint8Array.from(source);
        }
        if (!(source instanceof Uint8Array)) { throw new TypeError('Expected Uint8Array') }
        if (source.length === 0) { return '' }
        // Skip & count leading zeroes.
        let zeroes = 0;
        let length = 0;
        let pbegin = 0;
        const pend = source.length;
        while (pbegin !== pend && source[pbegin] === 0) {
          pbegin++;
          zeroes++;
        }
        // Allocate enough space in big-endian base58 representation.
        const size = ((pend - pbegin) * iFACTOR + 1) >>> 0;
        const b58 = new Uint8Array(size);
        // Process the bytes.
        while (pbegin !== pend) {
          let carry = source[pbegin];
          // Apply "b58 = b58 * 256 + ch".
          let i = 0;
          for (let it1 = size - 1; (carry !== 0 || i < length) && (it1 !== -1); it1--, i++) {
            carry += (256 * b58[it1]) >>> 0;
            b58[it1] = (carry % BASE) >>> 0;
            carry = (carry / BASE) >>> 0;
          }
          if (carry !== 0) { throw new Error('Non-zero carry') }
          length = i;
          pbegin++;
        }
        // Skip leading zeroes in base58 result.
        let it2 = size - length;
        while (it2 !== size && b58[it2] === 0) {
          it2++;
        }
        // Translate the result into a string.
        let str = LEADER.repeat(zeroes);
        for (; it2 < size; ++it2) { str += ALPHABET.charAt(b58[it2]); }
        return str
      }
      function decodeUnsafe (source) {
        if (typeof source !== 'string') { throw new TypeError('Expected String') }
        if (source.length === 0) { return new Uint8Array() }
        let psz = 0;
        // Skip and count leading '1's.
        let zeroes = 0;
        let length = 0;
        while (source[psz] === LEADER) {
          zeroes++;
          psz++;
        }
        // Allocate enough space in big-endian base256 representation.
        const size = (((source.length - psz) * FACTOR) + 1) >>> 0; // log(58) / log(256), rounded up.
        const b256 = new Uint8Array(size);
        // Process the characters.
        while (psz < source.length) {
          // Find code of next character
          const charCode = source.charCodeAt(psz);
          // Base map can not be indexed using char code
          if (charCode > 255) { return }
          // Decode character
          let carry = BASE_MAP[charCode];
          // Invalid character
          if (carry === 255) { return }
          let i = 0;
          for (let it3 = size - 1; (carry !== 0 || i < length) && (it3 !== -1); it3--, i++) {
            carry += (BASE * b256[it3]) >>> 0;
            b256[it3] = (carry % 256) >>> 0;
            carry = (carry / 256) >>> 0;
          }
          if (carry !== 0) { throw new Error('Non-zero carry') }
          length = i;
          psz++;
        }
        // Skip leading zeroes in b256.
        let it4 = size - length;
        while (it4 !== size && b256[it4] === 0) {
          it4++;
        }
        const vch = new Uint8Array(zeroes + (size - it4));
        let j = zeroes;
        while (it4 !== size) {
          vch[j++] = b256[it4++];
        }
        return vch
      }
      function decode (string) {
        const buffer = decodeUnsafe(string);
        if (buffer) { return buffer }
        throw new Error('Non-base' + BASE + ' character')
      }
      return {
        encode,
        decodeUnsafe,
        decode
      }
    }

    var ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    base(ALPHABET);

    var dist = {};

    var hasRequiredDist;

    function requireDist () {
    	if (hasRequiredDist) return dist;
    	hasRequiredDist = 1;
    	Object.defineProperty(dist, "__esModule", { value: true });
    	dist.bech32m = dist.bech32 = void 0;
    	const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
    	const ALPHABET_MAP = {};
    	for (let z = 0; z < ALPHABET.length; z++) {
    	    const x = ALPHABET.charAt(z);
    	    ALPHABET_MAP[x] = z;
    	}
    	function polymodStep(pre) {
    	    const b = pre >> 25;
    	    return (((pre & 0x1ffffff) << 5) ^
    	        (-((b >> 0) & 1) & 0x3b6a57b2) ^
    	        (-((b >> 1) & 1) & 0x26508e6d) ^
    	        (-((b >> 2) & 1) & 0x1ea119fa) ^
    	        (-((b >> 3) & 1) & 0x3d4233dd) ^
    	        (-((b >> 4) & 1) & 0x2a1462b3));
    	}
    	function prefixChk(prefix) {
    	    let chk = 1;
    	    for (let i = 0; i < prefix.length; ++i) {
    	        const c = prefix.charCodeAt(i);
    	        if (c < 33 || c > 126)
    	            return 'Invalid prefix (' + prefix + ')';
    	        chk = polymodStep(chk) ^ (c >> 5);
    	    }
    	    chk = polymodStep(chk);
    	    for (let i = 0; i < prefix.length; ++i) {
    	        const v = prefix.charCodeAt(i);
    	        chk = polymodStep(chk) ^ (v & 0x1f);
    	    }
    	    return chk;
    	}
    	function convert(data, inBits, outBits, pad) {
    	    let value = 0;
    	    let bits = 0;
    	    const maxV = (1 << outBits) - 1;
    	    const result = [];
    	    for (let i = 0; i < data.length; ++i) {
    	        value = (value << inBits) | data[i];
    	        bits += inBits;
    	        while (bits >= outBits) {
    	            bits -= outBits;
    	            result.push((value >> bits) & maxV);
    	        }
    	    }
    	    if (pad) {
    	        if (bits > 0) {
    	            result.push((value << (outBits - bits)) & maxV);
    	        }
    	    }
    	    else {
    	        if (bits >= inBits)
    	            return 'Excess padding';
    	        if ((value << (outBits - bits)) & maxV)
    	            return 'Non-zero padding';
    	    }
    	    return result;
    	}
    	function toWords(bytes) {
    	    return convert(bytes, 8, 5, true);
    	}
    	function fromWordsUnsafe(words) {
    	    const res = convert(words, 5, 8, false);
    	    if (Array.isArray(res))
    	        return res;
    	}
    	function fromWords(words) {
    	    const res = convert(words, 5, 8, false);
    	    if (Array.isArray(res))
    	        return res;
    	    throw new Error(res);
    	}
    	function getLibraryFromEncoding(encoding) {
    	    let ENCODING_CONST;
    	    if (encoding === 'bech32') {
    	        ENCODING_CONST = 1;
    	    }
    	    else {
    	        ENCODING_CONST = 0x2bc830a3;
    	    }
    	    function encode(prefix, words, LIMIT) {
    	        LIMIT = LIMIT || 90;
    	        if (prefix.length + 7 + words.length > LIMIT)
    	            throw new TypeError('Exceeds length limit');
    	        prefix = prefix.toLowerCase();
    	        // determine chk mod
    	        let chk = prefixChk(prefix);
    	        if (typeof chk === 'string')
    	            throw new Error(chk);
    	        let result = prefix + '1';
    	        for (let i = 0; i < words.length; ++i) {
    	            const x = words[i];
    	            if (x >> 5 !== 0)
    	                throw new Error('Non 5-bit word');
    	            chk = polymodStep(chk) ^ x;
    	            result += ALPHABET.charAt(x);
    	        }
    	        for (let i = 0; i < 6; ++i) {
    	            chk = polymodStep(chk);
    	        }
    	        chk ^= ENCODING_CONST;
    	        for (let i = 0; i < 6; ++i) {
    	            const v = (chk >> ((5 - i) * 5)) & 0x1f;
    	            result += ALPHABET.charAt(v);
    	        }
    	        return result;
    	    }
    	    function __decode(str, LIMIT) {
    	        LIMIT = LIMIT || 90;
    	        if (str.length < 8)
    	            return str + ' too short';
    	        if (str.length > LIMIT)
    	            return 'Exceeds length limit';
    	        // don't allow mixed case
    	        const lowered = str.toLowerCase();
    	        const uppered = str.toUpperCase();
    	        if (str !== lowered && str !== uppered)
    	            return 'Mixed-case string ' + str;
    	        str = lowered;
    	        const split = str.lastIndexOf('1');
    	        if (split === -1)
    	            return 'No separator character for ' + str;
    	        if (split === 0)
    	            return 'Missing prefix for ' + str;
    	        const prefix = str.slice(0, split);
    	        const wordChars = str.slice(split + 1);
    	        if (wordChars.length < 6)
    	            return 'Data too short';
    	        let chk = prefixChk(prefix);
    	        if (typeof chk === 'string')
    	            return chk;
    	        const words = [];
    	        for (let i = 0; i < wordChars.length; ++i) {
    	            const c = wordChars.charAt(i);
    	            const v = ALPHABET_MAP[c];
    	            if (v === undefined)
    	                return 'Unknown character ' + c;
    	            chk = polymodStep(chk) ^ v;
    	            // not in the checksum?
    	            if (i + 6 >= wordChars.length)
    	                continue;
    	            words.push(v);
    	        }
    	        if (chk !== ENCODING_CONST)
    	            return 'Invalid checksum for ' + str;
    	        return { prefix, words };
    	    }
    	    function decodeUnsafe(str, LIMIT) {
    	        const res = __decode(str, LIMIT);
    	        if (typeof res === 'object')
    	            return res;
    	    }
    	    function decode(str, LIMIT) {
    	        const res = __decode(str, LIMIT);
    	        if (typeof res === 'object')
    	            return res;
    	        throw new Error(res);
    	    }
    	    return {
    	        decodeUnsafe,
    	        decode,
    	        encode,
    	        toWords,
    	        fromWordsUnsafe,
    	        fromWords,
    	    };
    	}
    	dist.bech32 = getLibraryFromEncoding('bech32');
    	dist.bech32m = getLibraryFromEncoding('bech32m');
    	return dist;
    }

    requireDist();
    const OP_1 = 0x51;
    const WITNESS_FAMILIES = [
        {
            type: 'authscript',
            witnessVersion: 1,
            hrp: { mainnet: 'nc', testnet: 'tnc' },
            network: { mainnet: 'xna-authscript', testnet: 'xna-authscript-test' }
        },
        {
            type: 'pq',
            witnessVersion: 2,
            hrp: { mainnet: 'pq', testnet: 'tpq' },
            network: { mainnet: 'xna-pq', testnet: 'xna-pq-test' }
        },
        {
            type: 'ecdsa',
            witnessVersion: 3,
            hrp: { mainnet: 'nq', testnet: 'tnq' },
            network: { mainnet: 'xna', testnet: 'xna-test' }
        }
    ];
    /** The family encoded by `witnessVersion`, or undefined for any other version. */
    function witnessFamilyByVersion(witnessVersion) {
        return WITNESS_FAMILIES.find((family) => family.witnessVersion === witnessVersion);
    }
    /**
     * Classify a scriptPubKey by its destination prefix, ignoring any trailing
     * asset wrapper: `76a914<20>88ac…` is P2PKH, `5120<32>…`, `5220<32>…` and
     * `5320<32>…` are AuthScript v1 (generic), v2 (PQ) and v3 (ECDSA).
     */
    function classifyScriptPubKey(script) {
        const bytes = typeof script === 'string' ? hexToBytes(script) : script;
        if (bytes.length >= 25 &&
            bytes[0] === 0x76 &&
            bytes[1] === 0xa9 &&
            bytes[2] === 0x14 &&
            bytes[23] === 0x88 &&
            bytes[24] === 0xac) {
            return { type: 'p2pkh', program: bytes.slice(3, 23), hasSuffix: bytes.length > 25 };
        }
        if (bytes.length >= 34 && bytes[1] === 0x20) {
            const family = witnessFamilyByVersion(bytes[0] - (OP_1 - 1));
            if (family) {
                return {
                    type: family.type,
                    witnessVersion: family.witnessVersion,
                    program: bytes.slice(2, 34),
                    hasSuffix: bytes.length > 34
                };
            }
        }
        return { type: 'unknown', hasSuffix: false };
    }

    /**
     * Checks if something is Uint8Array. Be careful: nodejs Buffer will return true.
     * @param a - value to test
     * @returns `true` when the value is a Uint8Array-compatible view.
     * @example
     * Check whether a value is a Uint8Array-compatible view.
     * ```ts
     * isBytes(new Uint8Array([1, 2, 3]));
     * ```
     */
    function isBytes(a) {
        // Plain `instanceof Uint8Array` is too strict for some Buffer / proxy / cross-realm cases.
        // The fallback still requires a real ArrayBuffer view, so plain
        // JSON-deserialized `{ constructor: ... }` spoofing is rejected, and
        // `BYTES_PER_ELEMENT === 1` keeps the fallback on byte-oriented views.
        return (a instanceof Uint8Array ||
            (ArrayBuffer.isView(a) &&
                a.constructor.name === 'Uint8Array' &&
                'BYTES_PER_ELEMENT' in a &&
                a.BYTES_PER_ELEMENT === 1));
    }
    /**
     * Asserts something is Uint8Array.
     * @param value - value to validate
     * @param length - optional exact length constraint
     * @param title - label included in thrown errors
     * @returns The validated byte array.
     * @throws On wrong argument types. {@link TypeError}
     * @throws On wrong argument ranges or values. {@link RangeError}
     * @example
     * Validate that a value is a byte array.
     * ```ts
     * abytes(new Uint8Array([1, 2, 3]));
     * ```
     */
    function abytes(value, length, title = '') {
        const bytes = isBytes(value);
        const len = value?.length;
        const needsLen = length !== undefined;
        if (!bytes || (needsLen)) {
            const prefix = title && `"${title}" `;
            const ofLen = '';
            const got = bytes ? `length=${len}` : `type=${typeof value}`;
            const message = prefix + 'expected Uint8Array' + ofLen + ', got ' + got;
            if (!bytes)
                throw new TypeError(message);
            throw new RangeError(message);
        }
        return value;
    }
    /**
     * Asserts a hash instance has not been destroyed or finished.
     * @param instance - hash instance to validate
     * @param checkFinished - whether to reject finalized instances
     * @throws If the hash instance has already been destroyed or finalized. {@link Error}
     * @example
     * Validate that a hash instance is still usable.
     * ```ts
     * import { aexists } from '@noble/hashes/utils.js';
     * import { sha256 } from '@noble/hashes/sha2.js';
     * const hash = sha256.create();
     * aexists(hash);
     * ```
     */
    function aexists(instance, checkFinished = true) {
        if (instance.destroyed)
            throw new Error('Hash instance has been destroyed');
        if (checkFinished && instance.finished)
            throw new Error('Hash#digest() has already been called');
    }
    /**
     * Asserts output is a sufficiently-sized byte array.
     * @param out - destination buffer
     * @param instance - hash instance providing output length
     * Oversized buffers are allowed; downstream code only promises to fill the first `outputLen` bytes.
     * @throws On wrong argument types. {@link TypeError}
     * @throws On wrong argument ranges or values. {@link RangeError}
     * @example
     * Validate a caller-provided digest buffer.
     * ```ts
     * import { aoutput } from '@noble/hashes/utils.js';
     * import { sha256 } from '@noble/hashes/sha2.js';
     * const hash = sha256.create();
     * aoutput(new Uint8Array(hash.outputLen), hash);
     * ```
     */
    function aoutput(out, instance) {
        abytes(out, undefined, 'digestInto() output');
        const min = instance.outputLen;
        if (out.length < min) {
            throw new RangeError('"digestInto() output" expected to be of length >=' + min);
        }
    }
    /**
     * Zeroizes typed arrays in place. Warning: JS provides no guarantees.
     * @param arrays - arrays to overwrite with zeros
     * @example
     * Zeroize sensitive buffers in place.
     * ```ts
     * clean(new Uint8Array([1, 2, 3]));
     * ```
     */
    function clean(...arrays) {
        for (let i = 0; i < arrays.length; i++) {
            arrays[i].fill(0);
        }
    }
    /**
     * Creates a DataView for byte-level manipulation.
     * @param arr - source typed array
     * @returns DataView over the same buffer region.
     * @example
     * Create a DataView over an existing buffer.
     * ```ts
     * createView(new Uint8Array(4));
     * ```
     */
    function createView(arr) {
        return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
    }
    /**
     * Rotate-right operation for uint32 values.
     * @param word - source word
     * @param shift - shift amount in bits
     * @returns Rotated word.
     * @example
     * Rotate a 32-bit word to the right.
     * ```ts
     * rotr(0x12345678, 8);
     * ```
     */
    function rotr(word, shift) {
        return (word << (32 - shift)) | (word >>> shift);
    }
    /**
     * Rotate-left operation for uint32 values.
     * @param word - source word
     * @param shift - shift amount in bits
     * @returns Rotated word.
     * @example
     * Rotate a 32-bit word to the left.
     * ```ts
     * rotl(0x12345678, 8);
     * ```
     */
    function rotl(word, shift) {
        return (word << shift) | ((word >>> (32 - shift)) >>> 0);
    }
    /**
     * Creates a callable hash function from a stateful class constructor.
     * @param hashCons - hash constructor or factory
     * @param info - optional metadata such as DER OID
     * @returns Frozen callable hash wrapper with `.create()`.
     *   Wrapper construction eagerly calls `hashCons(undefined)` once to read
     *   `outputLen` / `blockLen`, so constructor side effects happen at module
     *   init time.
     * @example
     * Wrap a stateful hash constructor into a callable helper.
     * ```ts
     * import { createHasher } from '@noble/hashes/utils.js';
     * import { sha256 } from '@noble/hashes/sha2.js';
     * const wrapped = createHasher(sha256.create, { oid: sha256.oid });
     * wrapped(new Uint8Array([1]));
     * ```
     */
    function createHasher(hashCons, info = {}) {
        const hashC = (msg, opts) => hashCons(opts)
            .update(msg)
            .digest();
        const tmp = hashCons(undefined);
        hashC.outputLen = tmp.outputLen;
        hashC.blockLen = tmp.blockLen;
        hashC.canXOF = tmp.canXOF;
        hashC.create = (opts) => hashCons(opts);
        Object.assign(hashC, info);
        return Object.freeze(hashC);
    }
    /**
     * Creates OID metadata for NIST hashes with prefix `06 09 60 86 48 01 65 03 04 02`.
     * @param suffix - final OID byte for the selected hash.
     *   The helper accepts any byte even though only the documented NIST hash
     *   suffixes are meaningful downstream.
     * @returns Object containing the DER-encoded OID.
     * @example
     * Build OID metadata for a NIST hash.
     * ```ts
     * oidNist(0x01);
     * ```
     */
    const oidNist = (suffix) => ({
        // Current NIST hashAlgs suffixes used here fit in one DER subidentifier octet.
        // Larger suffix values would need base-128 OID encoding and a different length byte.
        oid: Uint8Array.from([0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, suffix]),
    });

    /**
     * Internal Merkle-Damgard hash utils.
     * @module
     */
    /**
     * Shared 32-bit conditional boolean primitive reused by SHA-256, SHA-1, and MD5 `F`.
     * Returns bits from `b` when `a` is set, otherwise from `c`.
     * The XOR form is equivalent to MD5's `F(X,Y,Z) = XY v not(X)Z` because the masked terms never
     * set the same bit.
     * @param a - selector word
     * @param b - word chosen when selector bit is set
     * @param c - word chosen when selector bit is clear
     * @returns Mixed 32-bit word.
     * @example
     * Combine three words with the shared 32-bit choice primitive.
     * ```ts
     * Chi(0xffffffff, 0x12345678, 0x87654321);
     * ```
     */
    function Chi(a, b, c) {
        return (a & b) ^ (~a & c);
    }
    /**
     * Shared 32-bit majority primitive reused by SHA-256 and SHA-1.
     * Returns bits shared by at least two inputs.
     * @param a - first input word
     * @param b - second input word
     * @param c - third input word
     * @returns Mixed 32-bit word.
     * @example
     * Combine three words with the shared 32-bit majority primitive.
     * ```ts
     * Maj(0xffffffff, 0x12345678, 0x87654321);
     * ```
     */
    function Maj(a, b, c) {
        return (a & b) ^ (a & c) ^ (b & c);
    }
    /**
     * Merkle-Damgard hash construction base class.
     * Could be used to create MD5, RIPEMD, SHA1, SHA2.
     * Accepts only byte-aligned `Uint8Array` input, even when the underlying spec describes bit
     * strings with partial-byte tails.
     * @param blockLen - internal block size in bytes
     * @param outputLen - digest size in bytes
     * @param padOffset - trailing length field size in bytes
     * @param isLE - whether length and state words are encoded in little-endian
     * @example
     * Use a concrete subclass to get the shared Merkle-Damgard update/digest flow.
     * ```ts
     * import { _SHA1 } from '@noble/hashes/legacy.js';
     * const hash = new _SHA1();
     * hash.update(new Uint8Array([97, 98, 99]));
     * hash.digest();
     * ```
     */
    class HashMD {
        blockLen;
        outputLen;
        canXOF = false;
        padOffset;
        isLE;
        // For partial updates less than block size
        buffer;
        view;
        finished = false;
        length = 0;
        pos = 0;
        destroyed = false;
        constructor(blockLen, outputLen, padOffset, isLE) {
            this.blockLen = blockLen;
            this.outputLen = outputLen;
            this.padOffset = padOffset;
            this.isLE = isLE;
            this.buffer = new Uint8Array(blockLen);
            this.view = createView(this.buffer);
        }
        update(data) {
            aexists(this);
            abytes(data);
            const { view, buffer, blockLen } = this;
            const len = data.length;
            for (let pos = 0; pos < len;) {
                const take = Math.min(blockLen - this.pos, len - pos);
                // Fast path only when there is no buffered partial block: `take === blockLen` implies
                // `this.pos === 0`, so we can process full blocks directly from the input view.
                if (take === blockLen) {
                    const dataView = createView(data);
                    for (; blockLen <= len - pos; pos += blockLen)
                        this.process(dataView, pos);
                    continue;
                }
                buffer.set(data.subarray(pos, pos + take), this.pos);
                this.pos += take;
                pos += take;
                if (this.pos === blockLen) {
                    this.process(view, 0);
                    this.pos = 0;
                }
            }
            this.length += data.length;
            this.roundClean();
            return this;
        }
        digestInto(out) {
            aexists(this);
            aoutput(out, this);
            this.finished = true;
            // Padding
            // We can avoid allocation of buffer for padding completely if it
            // was previously not allocated here. But it won't change performance.
            const { buffer, view, blockLen, isLE } = this;
            let { pos } = this;
            // append the bit '1' to the message
            buffer[pos++] = 0b10000000;
            clean(this.buffer.subarray(pos));
            // we have less than padOffset left in buffer, so we cannot put length in
            // current block, need process it and pad again
            if (this.padOffset > blockLen - pos) {
                this.process(view, 0);
                pos = 0;
            }
            // Pad until full block byte with zeros
            for (let i = pos; i < blockLen; i++)
                buffer[i] = 0;
            // `padOffset` reserves the whole length field. For SHA-384/512 the high 64 bits stay zero from
            // the padding fill above, and JS will overflow before user input can make that half non-zero.
            // So we only need to write the low 64 bits here.
            view.setBigUint64(blockLen - 8, BigInt(this.length * 8), isLE);
            this.process(view, 0);
            const oview = createView(out);
            const len = this.outputLen;
            // NOTE: we do division by 4 later, which must be fused in single op with modulo by JIT
            if (len % 4)
                throw new Error('_sha2: outputLen must be aligned to 32bit');
            const outLen = len / 4;
            const state = this.get();
            if (outLen > state.length)
                throw new Error('_sha2: outputLen bigger than state');
            for (let i = 0; i < outLen; i++)
                oview.setUint32(4 * i, state[i], isLE);
        }
        digest() {
            const { buffer, outputLen } = this;
            this.digestInto(buffer);
            // Copy before destroy(): subclasses wipe `buffer` during cleanup, but `digest()` must return
            // fresh bytes to the caller.
            const res = buffer.slice(0, outputLen);
            this.destroy();
            return res;
        }
        _cloneInto(to) {
            to ||= new this.constructor();
            to.set(...this.get());
            const { blockLen, buffer, length, finished, destroyed, pos } = this;
            to.destroyed = destroyed;
            to.finished = finished;
            to.length = length;
            to.pos = pos;
            // Only partial-block bytes need copying: when `length % blockLen === 0`, `pos === 0` and
            // later `update()` / `digestInto()` overwrite `to.buffer` from the start before reading it.
            if (length % blockLen)
                to.buffer.set(buffer);
            return to;
        }
        clone() {
            return this._cloneInto();
        }
    }
    /**
     * Initial SHA-2 state: fractional parts of square roots of first 16 primes 2..53.
     * Check out `test/misc/sha2-gen-iv.js` for recomputation guide.
     */
    /** Initial SHA256 state from RFC 6234 §6.1: the first 32 bits of the fractional parts of the
     * square roots of the first eight prime numbers. Exported as a shared table; callers must treat
     * it as read-only because constructors copy words from it by index. */
    const SHA256_IV = /* @__PURE__ */ Uint32Array.from([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);

    /**
     * SHA2 hash function. A.k.a. sha256, sha384, sha512, sha512_224, sha512_256.
     * SHA256 is the fastest hash implementable in JS, even faster than Blake3.
     * Check out {@link https://www.rfc-editor.org/rfc/rfc4634 | RFC 4634} and
     * {@link https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.180-4.pdf | FIPS 180-4}.
     * @module
     */
    /**
     * SHA-224 / SHA-256 round constants from RFC 6234 §5.1: the first 32 bits
     * of the cube roots of the first 64 primes (2..311).
     */
    // prettier-ignore
    const SHA256_K = /* @__PURE__ */ Uint32Array.from([
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]);
    /** Reusable SHA-224 / SHA-256 message schedule buffer `W_t` from RFC 6234 §6.2 step 1. */
    const SHA256_W = /* @__PURE__ */ new Uint32Array(64);
    /** Internal SHA-224 / SHA-256 compression engine from RFC 6234 §6.2. */
    class SHA2_32B extends HashMD {
        constructor(outputLen) {
            super(64, outputLen, 8, false);
        }
        get() {
            const { A, B, C, D, E, F, G, H } = this;
            return [A, B, C, D, E, F, G, H];
        }
        // prettier-ignore
        set(A, B, C, D, E, F, G, H) {
            this.A = A | 0;
            this.B = B | 0;
            this.C = C | 0;
            this.D = D | 0;
            this.E = E | 0;
            this.F = F | 0;
            this.G = G | 0;
            this.H = H | 0;
        }
        process(view, offset) {
            // Extend the first 16 words into the remaining 48 words w[16..63] of the message schedule array
            for (let i = 0; i < 16; i++, offset += 4)
                SHA256_W[i] = view.getUint32(offset, false);
            for (let i = 16; i < 64; i++) {
                const W15 = SHA256_W[i - 15];
                const W2 = SHA256_W[i - 2];
                const s0 = rotr(W15, 7) ^ rotr(W15, 18) ^ (W15 >>> 3);
                const s1 = rotr(W2, 17) ^ rotr(W2, 19) ^ (W2 >>> 10);
                SHA256_W[i] = (s1 + SHA256_W[i - 7] + s0 + SHA256_W[i - 16]) | 0;
            }
            // Compression function main loop, 64 rounds
            let { A, B, C, D, E, F, G, H } = this;
            for (let i = 0; i < 64; i++) {
                const sigma1 = rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25);
                const T1 = (H + sigma1 + Chi(E, F, G) + SHA256_K[i] + SHA256_W[i]) | 0;
                const sigma0 = rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22);
                const T2 = (sigma0 + Maj(A, B, C)) | 0;
                H = G;
                G = F;
                F = E;
                E = (D + T1) | 0;
                D = C;
                C = B;
                B = A;
                A = (T1 + T2) | 0;
            }
            // Add the compressed chunk to the current hash value
            A = (A + this.A) | 0;
            B = (B + this.B) | 0;
            C = (C + this.C) | 0;
            D = (D + this.D) | 0;
            E = (E + this.E) | 0;
            F = (F + this.F) | 0;
            G = (G + this.G) | 0;
            H = (H + this.H) | 0;
            this.set(A, B, C, D, E, F, G, H);
        }
        roundClean() {
            clean(SHA256_W);
        }
        destroy() {
            // HashMD callers route post-destroy usability through `destroyed`; zeroizing alone still leaves
            // update()/digest() callable on reused instances.
            this.destroyed = true;
            this.set(0, 0, 0, 0, 0, 0, 0, 0);
            clean(this.buffer);
        }
    }
    /** Internal SHA-256 hash class grounded in RFC 6234 §6.2. */
    class _SHA256 extends SHA2_32B {
        // We cannot use array here since array allows indexing by variable
        // which means optimizer/compiler cannot use registers.
        A = SHA256_IV[0] | 0;
        B = SHA256_IV[1] | 0;
        C = SHA256_IV[2] | 0;
        D = SHA256_IV[3] | 0;
        E = SHA256_IV[4] | 0;
        F = SHA256_IV[5] | 0;
        G = SHA256_IV[6] | 0;
        H = SHA256_IV[7] | 0;
        constructor() {
            super(32);
        }
    }
    /**
     * SHA2-256 hash function from RFC 4634. In JS it's the fastest: even faster than Blake3. Some info:
     *
     * - Trying 2^128 hashes would get 50% chance of collision, using birthday attack.
     * - BTC network is doing 2^70 hashes/sec (2^95 hashes/year) as per 2025.
     * - Each sha256 hash is executing 2^18 bit operations.
     * - Good 2024 ASICs can do 200Th/sec with 3500 watts of power, corresponding to 2^36 hashes/joule.
     * @param msg - message bytes to hash
     * @returns Digest bytes.
     * @example
     * Hash a message with SHA2-256.
     * ```ts
     * sha256(new Uint8Array([97, 98, 99]));
     * ```
     */
    const sha256$1 = /* @__PURE__ */ createHasher(() => new _SHA256(), 
    /* @__PURE__ */ oidNist(0x01));

    // Hard deserialization bound, mirroring the node (serialize.h MAX_SIZE):
    // ReadCompactSize rejects anything above it, canonical or not.
    const MAX_SIZE = 0x02000000;
    // nVersion of a Seldon v1 private spend: the wire bytes "SLD1" as an int32.
    const SELDON_SPEND_VERSION = 0x31444c53;
    // Option of the extended format that announces one.
    const SELDON_SPEND_FLAG = 4;
    /**
     * Seldon v1 private spends have no inputs. The same version with inputs is an
     * ordinary transaction (primitives/transaction.h IsSeldonSpend).
     */
    function isSeldonSpend(tx) {
        return tx.version === SELDON_SPEND_VERSION && tx.inputs.length === 0;
    }
    function hash256$1(bytes) {
        return sha256$1(sha256$1(bytes));
    }
    class ByteReader {
        bytes;
        offset = 0;
        constructor(bytes) {
            this.bytes = bytes;
        }
        need(count) {
            if (count > this.bytes.length - this.offset) {
                throw new Error(`Transaction hex truncated: need ${count} more byte(s) at offset ${this.offset}, ` +
                    `${this.bytes.length - this.offset} remaining`);
            }
        }
        readBytes(count) {
            this.need(count);
            const slice = this.bytes.subarray(this.offset, this.offset + count);
            this.offset += count;
            return slice;
        }
        readU8() {
            return this.readBytes(1)[0];
        }
        readU32() {
            const slice = this.readBytes(4);
            return (slice[0] | (slice[1] << 8) | (slice[2] << 16) | (slice[3] << 24)) >>> 0;
        }
        readU64() {
            const slice = this.readBytes(8);
            let value = 0n;
            for (let i = 7; i >= 0; i -= 1) {
                value = (value << 8n) | BigInt(slice[i]);
            }
            return value;
        }
        // Canonical CompactSize with the node's range bound: the shortest encoding
        // is mandatory and anything above MAX_SIZE throws, exactly like
        // ReadCompactSize. Lengths are validated against the remaining bytes by the
        // callers BEFORE any allocation or iteration.
        readCompactSize() {
            const first = this.readU8();
            let value;
            if (first < 0xfd) {
                value = first;
            }
            else if (first === 0xfd) {
                const slice = this.readBytes(2);
                value = slice[0] | (slice[1] << 8);
                if (value < 0xfd)
                    throw new Error('Non-canonical CompactSize (0xfd form for value < 253)');
            }
            else if (first === 0xfe) {
                value = this.readU32();
                if (value < 0x10000)
                    throw new Error('Non-canonical CompactSize (0xfe form for value < 0x10000)');
            }
            else {
                const big = this.readU64();
                if (big < 0x100000000n)
                    throw new Error('Non-canonical CompactSize (0xff form for value < 2^32)');
                if (big > BigInt(MAX_SIZE))
                    throw new Error(`CompactSize exceeds MAX_SIZE: ${big}`);
                value = Number(big);
            }
            if (value > MAX_SIZE) {
                throw new Error(`CompactSize exceeds MAX_SIZE: ${value}`);
            }
            return value;
        }
        /** Read a length prefix that must fit in the remaining bytes at `bytesPerItem`. */
        readCount(bytesPerItem, label) {
            const count = this.readCompactSize();
            if (count * bytesPerItem > this.bytes.length - this.offset) {
                throw new Error(`Declared ${label} count ${count} does not fit in the remaining ` +
                    `${this.bytes.length - this.offset} byte(s)`);
            }
            return count;
        }
        get finished() {
            return this.offset === this.bytes.length;
        }
        get position() {
            return this.offset;
        }
    }
    function readOutpoint(reader) {
        const txid = bytesToHex$1(reverseBytes(reader.readBytes(32)));
        const vout = reader.readU32();
        return { txid, vout };
    }
    function readInput(reader) {
        const { txid, vout } = readOutpoint(reader);
        const scriptLength = reader.readCount(1, 'scriptSig');
        const scriptSigHex = bytesToHex$1(reader.readBytes(scriptLength));
        const sequence = reader.readU32();
        return { txid, vout, scriptSigHex, sequence };
    }
    function readOutput(reader) {
        const valueSats = reader.readU64();
        const scriptLength = reader.readCount(1, 'scriptPubKey');
        const scriptPubKeyHex = bytesToHex$1(reader.readBytes(scriptLength));
        return { valueSats, scriptPubKeyHex };
    }
    // Minimum serialized size per item, used only to bound counts before reading:
    // input = outpoint(36) + compactSize(1) + sequence(4); output = value(8) +
    // compactSize(1); witness element = compactSize(1).
    const MIN_INPUT_SIZE = 41;
    const MIN_OUTPUT_SIZE = 9;
    function parseTransaction(hex) {
        const reader = new ByteReader(hexToBytes(ensureHex(hex, 'transaction hex')));
        // nVersion is a signed int32 (negative versions exist on-chain historically).
        const version = reader.readU32() | 0;
        const inputs = [];
        const outputs = [];
        let flags = 0;
        const vinCount = reader.readCount(MIN_INPUT_SIZE, 'input');
        if (vinCount === 0) {
            // Either a dummy marker for the extended (witness) format, or a genuinely
            // empty vin. Mirrors UnserializeTransaction: a flags byte follows; when it
            // is non-zero the real vin/vout follow, when zero the vout is NOT read.
            flags = reader.readU8();
            if (flags !== 0) {
                const realVinCount = reader.readCount(MIN_INPUT_SIZE, 'input');
                for (let i = 0; i < realVinCount; i += 1)
                    inputs.push(readInput(reader));
                const voutCount = reader.readCount(MIN_OUTPUT_SIZE, 'output');
                for (let i = 0; i < voutCount; i += 1)
                    outputs.push(readOutput(reader));
            }
        }
        else {
            for (let i = 0; i < vinCount; i += 1)
                inputs.push(readInput(reader));
            const voutCount = reader.readCount(MIN_OUTPUT_SIZE, 'output');
            for (let i = 0; i < voutCount; i += 1)
                outputs.push(readOutput(reader));
        }
        // Seldon v1: option 0x04 stands alone and only on a private spend, which
        // must carry it. Read at any height, like the node.
        if (flags & SELDON_SPEND_FLAG) {
            if (flags !== SELDON_SPEND_FLAG || !isSeldonSpend({ version, inputs })) {
                throw new Error(`Invalid Seldon v1 transaction options (flags 0x${flags.toString(16)})`);
            }
            flags = 0;
        }
        else if (isSeldonSpend({ version, inputs })) {
            throw new Error('Missing Seldon v1 transaction option (flag 0x04)');
        }
        // NIP-014: reference inputs sit between vout and witness, announced by flag
        // 0x02. Without the flag a version 3 transaction reads as 1.0.7 reads it.
        const vrefin = [];
        const hasRefInputs = (flags & 2) !== 0;
        if (hasRefInputs) {
            flags ^= 2;
            const refCount = reader.readCount(36, 'refinput');
            for (let i = 0; i < refCount; i += 1)
                vrefin.push(readOutpoint(reader));
            if (vrefin.length === 0) {
                // One encoding per transaction: the flag means some.
                throw new Error('Superfluous reference inputs record (flag 0x02 with no reference inputs)');
            }
        }
        if (flags & 1) {
            flags ^= 1;
            for (const input of inputs) {
                const stackSize = reader.readCount(1, 'witness element');
                const stack = [];
                for (let i = 0; i < stackSize; i += 1) {
                    const elementLength = reader.readCount(1, 'witness bytes');
                    stack.push(bytesToHex$1(reader.readBytes(elementLength)));
                }
                input.witness = stack;
            }
            if (hasRefInputs && !inputs.some(inputHasWitness)) {
                // With reference inputs the witness flag means some witness; 1.0.7 reads
                // an empty witness record without them, and so does the node.
                throw new Error('Superfluous witness record (flag 0x01 with no witness data)');
            }
        }
        if (flags) {
            throw new Error(`Unknown transaction optional data (flags 0x${flags.toString(16)})`);
        }
        const locktime = reader.readU32();
        if (!reader.finished) {
            throw new Error(`Trailing bytes after transaction (offset ${reader.position})`);
        }
        return { version, inputs, outputs, vrefin, locktime };
    }
    function serializeOutpoint(ref) {
        const txid = hexToBytes(ensureHex(ref.txid, 'txid'));
        if (txid.length !== 32) {
            throw new Error(`Invalid txid: expected 32 bytes, got ${txid.length}`);
        }
        return concatBytes(reverseBytes(txid), u32LE(ref.vout));
    }
    function serializeCodecInput(input) {
        const scriptSig = hexToBytes(ensureHex(input.scriptSigHex ?? '', 'scriptSigHex'));
        return concatBytes(serializeOutpoint(input), compactSize(scriptSig.length), scriptSig, u32LE(input.sequence ?? 0xffffffff));
    }
    function serializeCodecOutput(output) {
        const script = hexToBytes(ensureHex(output.scriptPubKeyHex, 'scriptPubKeyHex'));
        return concatBytes(u64LE(output.valueSats), compactSize(script.length), script);
    }
    function inputHasWitness(input) {
        return (input.witness?.length ?? 0) > 0;
    }
    function serializeTransaction(tx, options = {}) {
        if (!Number.isInteger(tx.version) || tx.version < -2147483648 || tx.version > 0x7fffffff) {
            throw new Error(`Transaction version out of int32 range: ${tx.version}`);
        }
        const vrefin = tx.vrefin ?? [];
        if (tx.version !== 3 && vrefin.length > 0) {
            throw new Error(`vrefin requires transaction version 3 (got version ${tx.version})`);
        }
        const withWitness = (options.includeWitness ?? true) && tx.inputs.some(inputHasWitness);
        // NIP-014: reference inputs keep the extended format without witnesses too,
        // because the txid commits to them. So does a Seldon v1 private spend, which
        // has neither inputs nor reference inputs.
        const flags = (withWitness ? 1 : 0) | (vrefin.length > 0 ? 2 : 0) | (isSeldonSpend(tx) ? SELDON_SPEND_FLAG : 0);
        const parts = [u32LE(tx.version >>> 0)];
        if (flags) {
            // Extended format: dummy empty vin + flags byte.
            parts.push(Uint8Array.of(0x00, flags));
        }
        parts.push(compactSize(tx.inputs.length));
        for (const input of tx.inputs)
            parts.push(serializeCodecInput(input));
        parts.push(compactSize(tx.outputs.length));
        for (const output of tx.outputs)
            parts.push(serializeCodecOutput(output));
        if (flags & 2) {
            parts.push(compactSize(vrefin.length));
            for (const ref of vrefin)
                parts.push(serializeOutpoint(ref));
        }
        if (withWitness) {
            // One stack per input, empty (CompactSize 0) where the input has none.
            for (const input of tx.inputs) {
                const stack = input.witness ?? [];
                parts.push(compactSize(stack.length));
                for (const element of stack) {
                    const bytes = hexToBytes(ensureHex(element, 'witness element'));
                    parts.push(compactSize(bytes.length), bytes);
                }
            }
        }
        parts.push(u32LE(tx.locktime));
        return bytesToHex$1(concatBytes(...parts));
    }
    function toDecoded(txOrHex) {
        return typeof txOrHex === 'string' ? parseTransaction(txOrHex) : txOrHex;
    }
    function computeTxid(txOrHex) {
        const stripped = serializeTransaction(toDecoded(txOrHex), { includeWitness: false });
        return bytesToHex$1(reverseBytes(hash256$1(hexToBytes(stripped))));
    }

    /**

    SHA1 (RFC 3174), MD5 (RFC 1321), and RIPEMD160 legacy, weak hash functions.
    RFC 2286 only covers HMAC-RIPEMD160 wrapper material and test vectors,
    not the base RIPEMD-160 compression spec.
    Don't use them in a new protocol. What "weak" means:

    - Collisions can be made with 2^18 effort in MD5, 2^60 in SHA1, 2^80 in RIPEMD160.
    - No practical pre-image attacks (only theoretical, 2^123.4)
    - HMAC seems kinda ok: https://www.rfc-editor.org/rfc/rfc6151
     * @module
     */
    // RIPEMD-160
    // Permutation repeatedly applied to derive the later RIPEMD-160 message-order tables.
    const Rho160 = /* @__PURE__ */ Uint8Array.from([
        7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
    ]);
    const Id160 = /* @__PURE__ */ (() => Uint8Array.from(new Array(16).fill(0).map((_, i) => i)))();
    const Pi160 = /* @__PURE__ */ (() => Id160.map((i) => (9 * i + 5) % 16))();
    // Five left/right message-word orderings for the RIPEMD-160 dual-lane rounds.
    const idxLR = /* @__PURE__ */ (() => {
        const L = [Id160];
        const R = [Pi160];
        const res = [L, R];
        for (let i = 0; i < 4; i++)
            for (let j of res)
                j.push(j[i].map((k) => Rho160[k]));
        return res;
    })();
    const idxL = /* @__PURE__ */ (() => idxLR[0])();
    const idxR = /* @__PURE__ */ (() => idxLR[1])();
    // const [idxL, idxR] = idxLR;
    // Base per-group shift table before the left/right message-order permutations are applied.
    const shifts160 = /* @__PURE__ */ [
        [11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8],
        [12, 13, 11, 15, 6, 9, 9, 7, 12, 15, 11, 13, 7, 8, 7, 7],
        [13, 15, 14, 11, 7, 7, 6, 8, 13, 14, 13, 12, 5, 5, 6, 9],
        [14, 11, 12, 14, 8, 6, 5, 5, 15, 12, 15, 14, 9, 9, 8, 6],
        [15, 12, 13, 13, 9, 5, 8, 6, 14, 11, 12, 11, 8, 6, 5, 5],
    ].map((i) => Uint8Array.from(i));
    const shiftsL160 = /* @__PURE__ */ idxL.map((idx, i) => idx.map((j) => shifts160[i][j]));
    const shiftsR160 = /* @__PURE__ */ idxR.map((idx, i) => idx.map((j) => shifts160[i][j]));
    // Five left-lane additive constants for RIPEMD-160.
    const Kl160 = /* @__PURE__ */ Uint32Array.from([
        0x00000000, 0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xa953fd4e,
    ]);
    // Five right-lane additive constants for RIPEMD-160.
    const Kr160 = /* @__PURE__ */ Uint32Array.from([
        0x50a28be6, 0x5c4dd124, 0x6d703ef3, 0x7a6d76e9, 0x00000000,
    ]);
    // Called `f()` in the spec; valid `group` values are 0..4, and out-of-range
    // inputs currently fall through to the group-4 branch.
    function ripemd_f(group, x, y, z) {
        if (group === 0)
            return x ^ y ^ z;
        if (group === 1)
            return (x & y) | (~x & z);
        if (group === 2)
            return (x | ~y) ^ z;
        if (group === 3)
            return (x & z) | (y & ~z);
        return x ^ (y | ~z);
    }
    // Reusable 16-word RIPEMD-160 message block buffer.
    const BUF_160 = /* @__PURE__ */ new Uint32Array(16);
    /**
     * Internal RIPEMD-160 legacy hash class.
     * RFC 2286 only adds HMAC-RIPEMD160 material, not the core hash specification.
     */
    class _RIPEMD160 extends HashMD {
        h0 = 0x67452301 | 0;
        h1 = 0xefcdab89 | 0;
        h2 = 0x98badcfe | 0;
        h3 = 0x10325476 | 0;
        h4 = 0xc3d2e1f0 | 0;
        constructor() {
            super(64, 20, 8, true);
        }
        get() {
            const { h0, h1, h2, h3, h4 } = this;
            return [h0, h1, h2, h3, h4];
        }
        set(h0, h1, h2, h3, h4) {
            this.h0 = h0 | 0;
            this.h1 = h1 | 0;
            this.h2 = h2 | 0;
            this.h3 = h3 | 0;
            this.h4 = h4 | 0;
        }
        process(view, offset) {
            for (let i = 0; i < 16; i++, offset += 4)
                BUF_160[i] = view.getUint32(offset, true);
            // prettier-ignore
            let al = this.h0 | 0, ar = al, bl = this.h1 | 0, br = bl, cl = this.h2 | 0, cr = cl, dl = this.h3 | 0, dr = dl, el = this.h4 | 0, er = el;
            // Instead of iterating 0 to 80, we split it into 5 groups
            // And use the groups in constants, functions, etc. Much simpler
            for (let group = 0; group < 5; group++) {
                const rGroup = 4 - group;
                const hbl = Kl160[group], hbr = Kr160[group]; // prettier-ignore
                const rl = idxL[group], rr = idxR[group]; // prettier-ignore
                const sl = shiftsL160[group], sr = shiftsR160[group]; // prettier-ignore
                for (let i = 0; i < 16; i++) {
                    const tl = (rotl(al + ripemd_f(group, bl, cl, dl) + BUF_160[rl[i]] + hbl, sl[i]) + el) | 0;
                    al = el, el = dl, dl = rotl(cl, 10) | 0, cl = bl, bl = tl; // prettier-ignore
                }
                // 2 loops are 10% faster
                for (let i = 0; i < 16; i++) {
                    const tr = (rotl(ar + ripemd_f(rGroup, br, cr, dr) + BUF_160[rr[i]] + hbr, sr[i]) + er) | 0;
                    ar = er, er = dr, dr = rotl(cr, 10) | 0, cr = br, br = tr; // prettier-ignore
                }
            }
            // Add the compressed chunk to the current hash value
            // Final recombination cross-adds the left/right lane accumulators into the next h0..h4 order.
            this.set((this.h1 + cl + dr) | 0, (this.h2 + dl + er) | 0, (this.h3 + el + ar) | 0, (this.h4 + al + br) | 0, (this.h0 + bl + cr) | 0);
        }
        roundClean() {
            clean(BUF_160);
        }
        destroy() {
            this.destroyed = true;
            clean(this.buffer);
            this.set(0, 0, 0, 0, 0);
        }
    }
    /**
     * RIPEMD-160 - a legacy hash function from 1990s.
     * RFC 2286 only covers HMAC-RIPEMD160 test material; the links below point
     * at the base RIPEMD-160 references.
     * * {@link https://homes.esat.kuleuven.be/~bosselae/ripemd160.html}
     * * {@link https://homes.esat.kuleuven.be/~bosselae/ripemd160/pdf/AB-9601/AB-9601.pdf}
     * @param msg - message bytes to hash
     * @returns Digest bytes.
     * @example
     * Hash a message with RIPEMD-160.
     * ```ts
     * ripemd160(new Uint8Array([97, 98, 99]));
     * ```
     */
    const ripemd160 = /* @__PURE__ */ createHasher(() => new _RIPEMD160());

    const PSBT_MAGIC = Uint8Array.of(0x70, 0x73, 0x62, 0x74, 0xff);
    const PSBT_GLOBAL_UNSIGNED_TX = 0x00;
    const PSBT_GLOBAL_VERSION = 0xfb;
    const PSBT_IN_NON_WITNESS_UTXO = 0x00;
    const PSBT_IN_WITNESS_UTXO = 0x01;
    const PSBT_IN_PARTIAL_SIG$1 = 0x02;
    const PSBT_IN_SIGHASH_TYPE$1 = 0x03;
    const PSBT_IN_REDEEM_SCRIPT = 0x04;
    const PSBT_IN_WITNESS_SCRIPT = 0x05;
    const PSBT_IN_BIP32_DERIVATION = 0x06;
    const PSBT_IN_FINAL_SCRIPTSIG = 0x07;
    const PSBT_IN_FINAL_SCRIPTWITNESS = 0x08;
    const PSBT_OUT_REDEEM_SCRIPT = 0x00;
    const PSBT_OUT_WITNESS_SCRIPT = 0x01;
    const PSBT_OUT_BIP32_DERIVATION = 0x02;
    const INPUT_FIELD_NAMES = {
        [PSBT_IN_NON_WITNESS_UTXO]: 'previous transaction',
        [PSBT_IN_WITNESS_UTXO]: 'witness UTXO',
        [PSBT_IN_PARTIAL_SIG$1]: 'partial signature',
        [PSBT_IN_SIGHASH_TYPE$1]: 'sighash type',
        [PSBT_IN_REDEEM_SCRIPT]: 'redeem script',
        [PSBT_IN_WITNESS_SCRIPT]: 'witness script',
        [PSBT_IN_BIP32_DERIVATION]: 'BIP32 derivation',
        [PSBT_IN_FINAL_SCRIPTSIG]: 'final scriptSig',
        [PSBT_IN_FINAL_SCRIPTWITNESS]: 'final script witness'
    };
    const OUTPUT_FIELD_NAMES = {
        [PSBT_OUT_REDEEM_SCRIPT]: 'redeem script',
        [PSBT_OUT_WITNESS_SCRIPT]: 'witness script',
        [PSBT_OUT_BIP32_DERIVATION]: 'BIP32 derivation'
    };
    // A Finalizer clears the signing data it knows about (BIP-174) and keeps the
    // UTXO, the final scripts and the fields it does not interpret.
    const CLEARED_ON_FINALIZE = new Set([
        PSBT_IN_PARTIAL_SIG$1,
        PSBT_IN_SIGHASH_TYPE$1,
        PSBT_IN_REDEEM_SCRIPT,
        PSBT_IN_WITNESS_SCRIPT,
        PSBT_IN_BIP32_DERIVATION
    ]);
    const UPDATE_FIELDS = new Set([
        'previousTx',
        'witnessUtxo',
        'witnessScript',
        'sighashType',
        'bip32Derivation',
        'partialSig',
        'finalScriptSig',
        'finalScriptWitness'
    ]);
    // Strict ECDSA (AuthScript witness v3): witness [authType 0x02, sig, pubkey, OP_TRUE]
    // against taggedHash("NeuraiAuthScript", 0x03 || 0x02 || HASH160(pubkey) || SHA256(OP_TRUE)).
    const AUTHSCRIPT_TAG$1 = 'NeuraiAuthScript';
    const ECDSA_WITNESS_VERSION = 0x03;
    const ECDSA_AUTH_TYPE$2 = 0x02;
    const OP_TRUE_SCRIPT = Uint8Array.of(0x51);
    const HARDENED = 0x80000000;
    // ---------------------------------------------------------------------------
    // Bytes
    const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    function bytesToBase64(bytes) {
        let out = '';
        for (let i = 0; i < bytes.length; i += 3) {
            const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
            out += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63];
            out += i + 1 < bytes.length ? BASE64[(n >> 6) & 63] : '=';
            out += i + 2 < bytes.length ? BASE64[n & 63] : '=';
        }
        return out;
    }
    function base64ToBytes$1(text) {
        if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
            throw new Error('PSBT string is neither base64 nor hex');
        }
        const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
        const out = new Uint8Array((text.length / 4) * 3 - padding);
        const digit = (char) => (char === '=' ? 0 : BASE64.indexOf(char));
        let o = 0;
        for (let i = 0; i < text.length; i += 4) {
            const n = (digit(text[i]) << 18) | (digit(text[i + 1]) << 12) | (digit(text[i + 2]) << 6) | digit(text[i + 3]);
            for (const shift of [16, 8, 0])
                if (o < out.length)
                    out[o++] = (n >> shift) & 255;
        }
        return out;
    }
    function psbtBytes(psbt) {
        if (psbt instanceof Uint8Array)
            return psbt;
        if (typeof psbt !== 'string')
            throw new TypeError('PSBT must be a base64 or hex string, or bytes');
        const text = psbt.trim();
        return /^70736274ff/i.test(text) ? hexToBytes(text) : base64ToBytes$1(text);
    }
    function equalBytes(a, b) {
        return a.length === b.length && a.every((value, index) => value === b[index]);
    }
    /** Byte-wise order, a prefix first: how BIP-174 serializers sort map keys. */
    function compareBytes(a, b) {
        for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
            if (a[i] !== b[i])
                return a[i] < b[i] ? -1 : 1;
        }
        return a.length - b.length;
    }
    function readU32LE(bytes) {
        return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
    }
    function hash160$1(bytes) {
        return ripemd160(sha256$1(bytes));
    }
    function taggedHash$1(tag, message) {
        const tagHash = sha256$1(asciiBytes(tag));
        return sha256$1(concatBytes(tagHash, tagHash, message));
    }
    function ecdsaV3Commitment(pubkey) {
        return taggedHash$1(AUTHSCRIPT_TAG$1, concatBytes(Uint8Array.of(ECDSA_WITNESS_VERSION, ECDSA_AUTH_TYPE$2), hash160$1(pubkey), sha256$1(OP_TRUE_SCRIPT)));
    }
    class Reader {
        bytes;
        label;
        offset = 0;
        constructor(bytes, label) {
            this.bytes = bytes;
            this.label = label;
        }
        get finished() {
            return this.offset === this.bytes.length;
        }
        readBytes(count) {
            if (count > this.bytes.length - this.offset) {
                throw new Error(`${this.label} is truncated (need ${count} byte(s) at offset ${this.offset})`);
            }
            const out = this.bytes.subarray(this.offset, this.offset + count);
            this.offset += count;
            return out;
        }
        /** Canonical CompactSize, bounded by the bytes left (every length or count here is). */
        readCompactSize() {
            const first = this.readBytes(1)[0];
            let value = BigInt(first);
            if (first >= 0xfd) {
                const width = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
                const bytes = this.readBytes(width);
                value = 0n;
                for (let i = width - 1; i >= 0; i -= 1)
                    value = (value << 8n) | BigInt(bytes[i]);
                const minimum = width === 2 ? 0xfdn : width === 4 ? 0x10000n : 0x100000000n;
                if (value < minimum)
                    throw new Error(`${this.label}: non-canonical CompactSize at offset ${this.offset - width - 1}`);
            }
            if (value > BigInt(this.bytes.length - this.offset)) {
                throw new Error(`${this.label} is truncated (length ${value} at offset ${this.offset})`);
            }
            return Number(value);
        }
        readMap(mapLabel) {
            const map = [];
            const seen = new Set();
            for (;;) {
                const keyLength = this.readCompactSize();
                if (keyLength === 0)
                    return map;
                const key = this.readBytes(keyLength);
                const value = this.readBytes(this.readCompactSize());
                const keyHex = bytesToHex$1(key);
                if (seen.has(keyHex))
                    throw new Error(`PSBT ${mapLabel}: duplicate key ${keyHex}`);
                seen.add(keyHex);
                map.push({ key, value });
            }
        }
    }
    function encodeWitnessStack(stack) {
        if (!Array.isArray(stack))
            throw new Error('finalScriptWitness must be an array of hex strings');
        return concatBytes(compactSize(stack.length), ...stack.map((element) => {
            const bytes = hexToBytes(ensureHex(element, 'witness element'));
            return concatBytes(compactSize(bytes.length), bytes);
        }));
    }
    function decodeWitnessStack(bytes, label) {
        const reader = new Reader(bytes, label);
        const count = reader.readCompactSize();
        const stack = [];
        for (let i = 0; i < count; i += 1)
            stack.push(bytesToHex$1(reader.readBytes(reader.readCompactSize())));
        if (!reader.finished)
            throw new Error(`${label} has trailing data`);
        return stack;
    }
    // BIP-66 DER structure followed by one sighash byte.
    function isDerSignatureWithSighash(sig) {
        if (sig.length < 9 || sig.length > 73 || sig[0] !== 0x30 || sig[1] !== sig.length - 3)
            return false;
        const rLength = sig[3];
        if (sig[2] !== 0x02 || rLength === 0 || 5 + rLength >= sig.length)
            return false;
        const sLength = sig[5 + rLength];
        if (sig[4 + rLength] !== 0x02 || sLength === 0)
            return false;
        return rLength + sLength + 7 === sig.length;
    }
    function isPublicKey(pubkey) {
        return (pubkey.length === 33 && (pubkey[0] === 0x02 || pubkey[0] === 0x03)) || (pubkey.length === 65 && pubkey[0] === 0x04);
    }
    function encodePath(path, label) {
        if (typeof path !== 'string' || !/^m(\/\d+['h]?)*$/.test(path)) {
            throw new Error(`${label}: invalid derivation path "${path}"`);
        }
        return concatBytes(...path
            .split('/')
            .slice(1)
            .map((level) => {
            const hardened = /['h]$/.test(level);
            const index = Number(hardened ? level.slice(0, -1) : level);
            if (!Number.isSafeInteger(index) || index >= HARDENED)
                throw new Error(`${label}: derivation index out of range in "${path}"`);
            return u32LE(hardened ? index + HARDENED : index);
        }));
    }
    function decodePath(bytes) {
        let path = 'm';
        for (let offset = 0; offset < bytes.length; offset += 4) {
            const value = readU32LE(bytes.subarray(offset, offset + 4));
            path += `/${value & 0x7fffffff}${value >= HARDENED ? "'" : ''}`;
        }
        return path;
    }
    // ---------------------------------------------------------------------------
    // Maps
    function fieldName(map, key) {
        const names = map.startsWith('input') ? INPUT_FIELD_NAMES : map.startsWith('output') ? OUTPUT_FIELD_NAMES : {};
        const name = names[key[0]] ?? `key type 0x${key[0].toString(16).padStart(2, '0')}`;
        return key.length > 1 ? `${name} ${bytesToHex$1(key.subarray(1))}` : name;
    }
    function singleByteKey(entry, map) {
        if (entry.key.length !== 1)
            throw new Error(`PSBT ${map}: the ${fieldName(map, entry.key)} key has unexpected key data`);
    }
    function keyPublicKey(entry, map) {
        const pubkey = entry.key.subarray(1);
        if (!isPublicKey(pubkey))
            throw new Error(`PSBT ${map}: invalid public key in the ${fieldName(map, entry.key)} key`);
        return pubkey;
    }
    function decodeDerivation(entry, map) {
        const pubkey = keyPublicKey(entry, map);
        if (entry.value.length < 4 || entry.value.length % 4 !== 0) {
            throw new Error(`PSBT ${map}: BIP32 derivation value must be a fingerprint and 4-byte path elements`);
        }
        return { masterFingerprint: entry.value.subarray(0, 4), pubkey, path: decodePath(entry.value.subarray(4)) };
    }
    function decodeInputMap(map, label) {
        const view = { partialSig: [], bip32Derivation: [], unknown: [] };
        for (const entry of map) {
            const { key, value } = entry;
            switch (key[0]) {
                case PSBT_IN_NON_WITNESS_UTXO:
                    singleByteKey(entry, label);
                    view.previousTx = value;
                    break;
                case PSBT_IN_WITNESS_UTXO: {
                    singleByteKey(entry, label);
                    const reader = new Reader(value, `PSBT ${label} witness UTXO`);
                    const amountBytes = reader.readBytes(8);
                    const amount = new DataView(amountBytes.buffer, amountBytes.byteOffset, 8).getBigInt64(0, true);
                    const script = reader.readBytes(reader.readCompactSize());
                    if (!reader.finished || amount < 0n)
                        throw new Error(`PSBT ${label}: malformed witness UTXO`);
                    view.witnessUtxo = { script, value: amount };
                    break;
                }
                case PSBT_IN_PARTIAL_SIG$1: {
                    const pubkey = keyPublicKey(entry, label);
                    if (!isDerSignatureWithSighash(value)) {
                        throw new Error(`PSBT ${label}: the signature for ${bytesToHex$1(pubkey)} is not DER followed by a sighash byte`);
                    }
                    view.partialSig.push({ pubkey, signature: value });
                    break;
                }
                case PSBT_IN_SIGHASH_TYPE$1:
                    singleByteKey(entry, label);
                    if (value.length !== 4)
                        throw new Error(`PSBT ${label}: the sighash type must be 4 bytes`);
                    view.sighashType = readU32LE(value);
                    break;
                case PSBT_IN_REDEEM_SCRIPT:
                    singleByteKey(entry, label);
                    view.redeemScript = value;
                    break;
                case PSBT_IN_WITNESS_SCRIPT:
                    singleByteKey(entry, label);
                    view.witnessScript = value;
                    break;
                case PSBT_IN_BIP32_DERIVATION:
                    view.bip32Derivation.push(decodeDerivation(entry, label));
                    break;
                case PSBT_IN_FINAL_SCRIPTSIG:
                    singleByteKey(entry, label);
                    view.finalScriptSig = value;
                    break;
                case PSBT_IN_FINAL_SCRIPTWITNESS:
                    singleByteKey(entry, label);
                    view.finalScriptWitness = decodeWitnessStack(value, `PSBT ${label} final script witness`);
                    break;
                default:
                    view.unknown.push(entry);
            }
        }
        return view;
    }
    function decodeOutputMap(map, label) {
        const view = { bip32Derivation: [], unknown: [] };
        for (const entry of map) {
            switch (entry.key[0]) {
                case PSBT_OUT_REDEEM_SCRIPT:
                    singleByteKey(entry, label);
                    view.redeemScript = entry.value;
                    break;
                case PSBT_OUT_WITNESS_SCRIPT:
                    singleByteKey(entry, label);
                    view.witnessScript = entry.value;
                    break;
                case PSBT_OUT_BIP32_DERIVATION:
                    view.bip32Derivation.push(decodeDerivation(entry, label));
                    break;
                default:
                    view.unknown.push(entry);
            }
        }
        return view;
    }
    function encodeDerivation(type, derivation, label) {
        const fingerprint = hexToBytes(ensureHex(derivation.masterFingerprintHex, 'masterFingerprintHex'));
        if (fingerprint.length !== 4)
            throw new Error(`${label}: the master fingerprint must be 4 bytes`);
        return {
            key: concatBytes(Uint8Array.of(type), hexToBytes(ensureHex(derivation.pubkeyHex, 'pubkeyHex'))),
            value: concatBytes(fingerprint, encodePath(derivation.path, label))
        };
    }
    function encodeOutputFields(fields, index) {
        if (!fields || typeof fields !== 'object')
            throw new Error(`PSBT output ${index}: fields must be an object`);
        for (const name of Object.keys(fields)) {
            if (name !== 'bip32Derivation')
                throw new Error(`PSBT output ${index}: unknown field "${name}"`);
        }
        return (fields.bip32Derivation ?? []).map((derivation) => encodeDerivation(PSBT_OUT_BIP32_DERIVATION, derivation, `PSBT output ${index}`));
    }
    function encodeInputFields(fields, index) {
        if (!fields || typeof fields !== 'object')
            throw new Error(`PSBT input ${index}: fields must be an object`);
        for (const name of Object.keys(fields)) {
            if (!UPDATE_FIELDS.has(name))
                throw new Error(`PSBT input ${index}: unknown field "${name}"`);
        }
        const bytes = (hex, label) => hexToBytes(ensureHex(hex, label));
        const entries = [];
        const add = (type, keyData, value) => entries.push({ key: concatBytes(Uint8Array.of(type), keyData), value });
        const none = new Uint8Array();
        if (fields.previousTx !== undefined)
            add(PSBT_IN_NON_WITNESS_UTXO, none, bytes(fields.previousTx, 'previousTx'));
        if (fields.witnessUtxo !== undefined) {
            const value = toRawInteger(fields.witnessUtxo.valueSats, 'witnessUtxo.valueSats');
            if (value < 0n)
                throw new Error(`PSBT input ${index}: negative witnessUtxo value`);
            const script = bytes(fields.witnessUtxo.scriptPubKeyHex, 'witnessUtxo.scriptPubKeyHex');
            add(PSBT_IN_WITNESS_UTXO, none, concatBytes(i64LE(value), compactSize(script.length), script));
        }
        if (fields.witnessScript !== undefined)
            add(PSBT_IN_WITNESS_SCRIPT, none, bytes(fields.witnessScript, 'witnessScript'));
        if (fields.sighashType !== undefined) {
            const type = fields.sighashType;
            if (!Number.isInteger(type) || type < 0 || type > 0xffffffff)
                throw new Error(`PSBT input ${index}: invalid sighashType ${type}`);
            add(PSBT_IN_SIGHASH_TYPE$1, none, u32LE(type));
        }
        for (const derivation of fields.bip32Derivation ?? []) {
            entries.push(encodeDerivation(PSBT_IN_BIP32_DERIVATION, derivation, `PSBT input ${index}`));
        }
        for (const sig of fields.partialSig ?? []) {
            add(PSBT_IN_PARTIAL_SIG$1, bytes(sig.pubkeyHex, 'pubkeyHex'), bytes(sig.signatureHex, 'signatureHex'));
        }
        if (fields.finalScriptSig !== undefined)
            add(PSBT_IN_FINAL_SCRIPTSIG, none, bytes(fields.finalScriptSig, 'finalScriptSig'));
        if (fields.finalScriptWitness !== undefined) {
            add(PSBT_IN_FINAL_SCRIPTWITNESS, none, encodeWitnessStack(fields.finalScriptWitness));
        }
        return entries;
    }
    // ---------------------------------------------------------------------------
    // Reading and writing
    function assertUnsigned(tx, label) {
        if (tx.inputs.length === 0)
            throw new Error(`${label} has no inputs`);
        tx.inputs.forEach((input, index) => {
            if (input.scriptSigHex) {
                throw new Error(`${label}: input ${index} has a scriptSig (the transaction of a PSBT is unsigned)`);
            }
            if (input.witness && input.witness.length > 0) {
                throw new Error(`${label}: input ${index} has a witness (the transaction of a PSBT is unsigned)`);
            }
        });
    }
    /** The global transaction: unsigned, in the plain (non-witness) Neurai serialization. */
    function parseUnsignedTransaction(bytes) {
        const hex = bytesToHex$1(bytes);
        let tx;
        try {
            tx = parseTransaction(hex);
        }
        catch (error) {
            throw new Error(`PSBT unsigned transaction is unreadable: ${error.message}`);
        }
        assertUnsigned(tx, 'PSBT unsigned transaction');
        if (serializeTransaction(tx, { includeWitness: false }) !== hex) {
            throw new Error('PSBT unsigned transaction is not in the plain serialization');
        }
        return tx;
    }
    /** Previous output of an input, its previous transaction checked against the outpoint. */
    function previousOutputOf(input, outpoint, index) {
        if (input.previousTx) {
            const previousHex = bytesToHex$1(input.previousTx);
            let previous;
            try {
                previous = parseTransaction(previousHex);
            }
            catch (error) {
                throw new Error(`PSBT input ${index}: unreadable previous transaction (${error.message})`);
            }
            const txid = computeTxid(previous);
            if (txid !== outpoint.txid) {
                throw new Error(`PSBT input ${index}: the previous transaction is ${txid}, but the input spends ${outpoint.txid}:${outpoint.vout}`);
            }
            const output = previous.outputs[outpoint.vout];
            if (!output)
                throw new Error(`PSBT input ${index}: the previous transaction has no output ${outpoint.vout}`);
            if (input.witnessUtxo &&
                (bytesToHex$1(input.witnessUtxo.script) !== output.scriptPubKeyHex || input.witnessUtxo.value !== output.valueSats)) {
                throw new Error(`PSBT input ${index}: the witness UTXO contradicts the previous transaction`);
            }
            return { scriptPubKeyHex: output.scriptPubKeyHex, valueSats: output.valueSats };
        }
        if (input.witnessUtxo) {
            return { scriptPubKeyHex: bytesToHex$1(input.witnessUtxo.script), valueSats: input.witnessUtxo.value };
        }
        return null;
    }
    /** Parse and validate: structure, every interpreted field, and the profile rules. */
    function loadPsbt(psbt) {
        const bytes = psbtBytes(psbt);
        if (bytes.length < PSBT_MAGIC.length || !equalBytes(bytes.subarray(0, PSBT_MAGIC.length), PSBT_MAGIC)) {
            throw new Error('Not a PSBT: missing the "psbt" magic and 0xff separator');
        }
        const reader = new Reader(bytes.subarray(PSBT_MAGIC.length), 'PSBT');
        const global = reader.readMap('global map');
        const txEntries = global.filter((entry) => entry.key[0] === PSBT_GLOBAL_UNSIGNED_TX);
        if (txEntries.length !== 1 || txEntries[0].key.length !== 1) {
            throw new Error('PSBT global map must hold exactly one unsigned transaction (PSBT version 0)');
        }
        const version = global.find((entry) => entry.key.length === 1 && entry.key[0] === PSBT_GLOBAL_VERSION);
        if (version && (version.value.length !== 4 || readU32LE(version.value) !== 0)) {
            throw new Error('Only PSBT version 0 is supported');
        }
        const tx = parseUnsignedTransaction(txEntries[0].value);
        const inputs = tx.inputs.map((_, index) => reader.readMap(`input ${index}`));
        const outputs = tx.outputs.map((_, index) => reader.readMap(`output ${index}`));
        if (!reader.finished)
            throw new Error('PSBT has data after its last output map');
        inputs.forEach((map, index) => previousOutputOf(decodeInputMap(map, `input ${index}`), tx.inputs[index], index));
        outputs.forEach((map, index) => decodeOutputMap(map, `output ${index}`));
        return { tx, global, inputs, outputs };
    }
    /** Canonical form: every map sorted by key, as BIP-174 serializers write it. */
    function encodePsbt(loaded) {
        const map = (entries) => concatBytes(...[...entries]
            .sort((a, b) => compareBytes(a.key, b.key))
            .flatMap(({ key, value }) => [compactSize(key.length), key, compactSize(value.length), value]), Uint8Array.of(0));
        return bytesToBase64(concatBytes(PSBT_MAGIC, map(loaded.global), ...loaded.inputs.map(map), ...loaded.outputs.map(map)));
    }
    /** Union of key-value maps; the same key with a different value is a conflict, never a choice. */
    function mergeMap(target, other, map) {
        for (const entry of other) {
            const existing = target.find((candidate) => equalBytes(candidate.key, entry.key));
            if (!existing) {
                target.push(entry);
            }
            else if (!equalBytes(existing.value, entry.value)) {
                throw new Error(`PSBT conflict in ${map}: ${fieldName(map, entry.key)} already holds a different value`);
            }
        }
    }
    /** Re-read after a change, so the result passes the same validation as any input. */
    function revalidated(loaded) {
        return encodePsbt(loadPsbt(encodePsbt(loaded)));
    }
    function checkIndex(index, count, kind) {
        if (!Number.isInteger(index) || index < 0 || index >= count) {
            throw new Error(`PSBT has no ${kind} ${index} (it has ${count})`);
        }
    }
    // ---------------------------------------------------------------------------
    // Public API
    /** Creator + Updater: a PSBT for an unsigned transaction, with optional fields per input and output. */
    function createPsbt(params) {
        const { unsignedTx } = params;
        const tx = typeof unsignedTx === 'string' ? parseTransaction(unsignedTx) : unsignedTx;
        assertUnsigned(tx, 'createPsbt: the transaction');
        const fields = params.inputs ?? [];
        if (fields.length > tx.inputs.length) {
            throw new Error(`createPsbt: fields for ${fields.length} inputs, but the transaction has ${tx.inputs.length}`);
        }
        const outputFields = params.outputs ?? [];
        if (outputFields.length > tx.outputs.length) {
            throw new Error(`createPsbt: fields for ${outputFields.length} outputs, but the transaction has ${tx.outputs.length}`);
        }
        const inputs = tx.inputs.map((_, index) => []);
        fields.forEach((inputFields, index) => {
            if (inputFields !== undefined)
                mergeMap(inputs[index], encodeInputFields(inputFields, index), `input ${index}`);
        });
        const outputs = tx.outputs.map((_, index) => []);
        outputFields.forEach((fieldsOfOutput, index) => {
            if (fieldsOfOutput !== undefined)
                mergeMap(outputs[index], encodeOutputFields(fieldsOfOutput, index), `output ${index}`);
        });
        return revalidated({
            global: [
                { key: Uint8Array.of(PSBT_GLOBAL_UNSIGNED_TX), value: hexToBytes(serializeTransaction(tx, { includeWitness: false })) }
            ],
            inputs,
            outputs
        });
    }
    /** Read a PSBT, enforcing the Neurai profile (previous transactions match their outpoints). */
    function decodePsbt(psbt) {
        const { tx, global, inputs, outputs } = loadPsbt(psbt);
        const keyValues = (entries) => entries.map((entry) => ({ keyHex: bytesToHex$1(entry.key), valueHex: bytesToHex$1(entry.value) }));
        const derivations = (list) => list.map((derivation) => ({
            masterFingerprintHex: bytesToHex$1(derivation.masterFingerprint),
            pubkeyHex: bytesToHex$1(derivation.pubkey),
            path: derivation.path
        }));
        const hex = (bytes) => (bytes ? bytesToHex$1(bytes) : undefined);
        const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
        return {
            unsignedTx: tx,
            txid: computeTxid(tx),
            inputs: inputs.map((map, index) => {
                const view = decodeInputMap(map, `input ${index}`);
                return defined({
                    previousTx: hex(view.previousTx),
                    witnessUtxo: view.witnessUtxo && {
                        scriptPubKeyHex: bytesToHex$1(view.witnessUtxo.script),
                        valueSats: view.witnessUtxo.value
                    },
                    partialSig: view.partialSig.map((sig) => ({
                        pubkeyHex: bytesToHex$1(sig.pubkey),
                        signatureHex: bytesToHex$1(sig.signature)
                    })),
                    sighashType: view.sighashType,
                    redeemScript: hex(view.redeemScript),
                    witnessScript: hex(view.witnessScript),
                    bip32Derivation: derivations(view.bip32Derivation),
                    finalScriptSig: hex(view.finalScriptSig),
                    finalScriptWitness: view.finalScriptWitness,
                    unknown: keyValues(view.unknown)
                });
            }),
            outputs: outputs.map((map, index) => {
                const view = decodeOutputMap(map, `output ${index}`);
                return defined({
                    redeemScript: hex(view.redeemScript),
                    witnessScript: hex(view.witnessScript),
                    bip32Derivation: derivations(view.bip32Derivation),
                    unknown: keyValues(view.unknown)
                });
            }),
            unknown: keyValues(global.filter((entry) => entry.key[0] !== PSBT_GLOBAL_UNSIGNED_TX))
        };
    }
    /**
     * Add fields to one input. A field already present with the same value is
     * left as is; with a different value it is a conflict and throws.
     */
    function updatePsbtInput(psbt, index, fields) {
        const loaded = loadPsbt(psbt);
        checkIndex(index, loaded.tx.inputs.length, 'input');
        mergeMap(loaded.inputs[index], encodeInputFields(fields, index), `input ${index}`);
        return revalidated(loaded);
    }
    /**
     * Combiner: union of PSBTs of the same transaction. Unlike BIP-174's
     * "pick one", a key present with different values is rejected.
     */
    function combinePsbts(base, ...others) {
        const merged = loadPsbt(base);
        const baseTx = serializeTransaction(merged.tx, { includeWitness: false });
        for (const other of others.map(loadPsbt)) {
            if (serializeTransaction(other.tx, { includeWitness: false }) !== baseTx) {
                throw new Error('Cannot combine PSBTs of different transactions');
            }
            mergeMap(merged.global, other.global, 'global map');
            other.inputs.forEach((map, index) => mergeMap(merged.inputs[index], map, `input ${index}`));
            other.outputs.forEach((map, index) => mergeMap(merged.outputs[index], map, `output ${index}`));
        }
        return revalidated(merged);
    }
    function signatureFor(input, index, family, ownsKey) {
        if (input.partialSig.length === 0)
            throw new Error(`PSBT input ${index} (${family}) is not signed`);
        const match = input.partialSig.find((sig) => ownsKey(sig.pubkey));
        if (!match)
            throw new Error(`PSBT input ${index}: no signature from the key its ${family} previous output pays to`);
        const used = match.signature[match.signature.length - 1];
        if (input.sighashType !== undefined && used !== input.sighashType) {
            throw new Error(`PSBT input ${index}: the signature uses sighash 0x${used.toString(16).padStart(2, '0')}, ` +
                `but the input asks for 0x${input.sighashType.toString(16).padStart(2, '0')}`);
        }
        return match;
    }
    /** Final key-value pairs of one input: final scripts built (or kept), signing data cleared. */
    function finalizeInputMap(map, outpoint, index) {
        const input = decodeInputMap(map, `input ${index}`);
        const finals = [];
        if (!input.finalScriptSig && !input.finalScriptWitness) {
            const previous = previousOutputOf(input, outpoint, index);
            if (!previous)
                throw new Error(`PSBT input ${index} carries neither its previous transaction nor a witness UTXO`);
            const kind = classifyScriptPubKey(previous.scriptPubKeyHex);
            const program = kind.program ?? new Uint8Array();
            if (kind.type === 'p2pkh') {
                const sig = signatureFor(input, index, 'P2PKH', (pubkey) => equalBytes(hash160$1(pubkey), program));
                finals.push({
                    key: Uint8Array.of(PSBT_IN_FINAL_SCRIPTSIG),
                    value: concatBytes(pushData$1(sig.signature), pushData$1(sig.pubkey))
                });
            }
            else if (kind.type === 'ecdsa') {
                const sig = signatureFor(input, index, 'ECDSA (AuthScript v3)', (pubkey) => pubkey.length === 33 && equalBytes(ecdsaV3Commitment(pubkey), program));
                finals.push({
                    key: Uint8Array.of(PSBT_IN_FINAL_SCRIPTWITNESS),
                    value: encodeWitnessStack([
                        bytesToHex$1(Uint8Array.of(ECDSA_AUTH_TYPE$2)),
                        bytesToHex$1(sig.signature),
                        bytesToHex$1(sig.pubkey),
                        bytesToHex$1(OP_TRUE_SCRIPT)
                    ])
                });
            }
            else if (kind.type === 'authscript' || kind.type === 'pq') {
                throw new Error(`PSBT input ${index}: an AuthScript v${kind.witnessVersion} input is finalized by its signer ` +
                    '(final script witness), and this one has none');
            }
            else {
                throw new Error(`PSBT input ${index}: no finalization template for scriptPubKey ${previous.scriptPubKeyHex}`);
            }
        }
        return [...map.filter((entry) => !CLEARED_ON_FINALIZE.has(entry.key[0])), ...finals];
    }
    /**
     * Finalizer. P2PKH and strict ECDSA (AuthScript v3) inputs are completed from
     * their `partialSig`; inputs that already carry finalScriptSig/finalScriptWitness
     * (covenant branches, PQ) are kept. A signature whose sighash byte differs from
     * the input's `sighashType` is rejected. Finalized inputs keep only the UTXO,
     * the final scripts and the fields this module does not interpret.
     */
    function finalizePsbt(psbt, options = {}) {
        const loaded = loadPsbt(psbt);
        const count = loaded.tx.inputs.length;
        const selection = options.inputs ?? 'all';
        let indexes;
        if (selection === 'all') {
            indexes = loaded.tx.inputs.map((_, index) => index);
        }
        else if (Array.isArray(selection)) {
            selection.forEach((index) => checkIndex(index, count, 'input'));
            indexes = [...new Set(selection)];
        }
        else {
            throw new Error(`finalizePsbt: inputs must be 'all' or a list of indexes`);
        }
        for (const index of indexes) {
            loaded.inputs[index] = finalizeInputMap(loaded.inputs[index], loaded.tx.inputs[index], index);
        }
        return revalidated(loaded);
    }
    /**
     * Extractor: the network transaction from the final scripts. Inputs without
     * them make it throw, unless `allowIncomplete` is set: they are then left
     * empty and listed in `incomplete` (for callers that add other unlocking data).
     */
    function extractPsbtTransaction(psbt, options = {}) {
        const loaded = loadPsbt(psbt);
        const incomplete = [];
        const inputs = loaded.tx.inputs.map((outpoint, index) => {
            const input = decodeInputMap(loaded.inputs[index], `input ${index}`);
            if (!input.finalScriptSig && !input.finalScriptWitness) {
                incomplete.push(index);
                return { ...outpoint };
            }
            const signed = {
                ...outpoint,
                scriptSigHex: input.finalScriptSig ? bytesToHex$1(input.finalScriptSig) : ''
            };
            if (input.finalScriptWitness)
                signed.witness = input.finalScriptWitness;
            return signed;
        });
        if (incomplete.length > 0 && !options.allowIncomplete) {
            throw new Error(`PSBT is not finalized: input(s) ${incomplete.join(', ')} have no final scriptSig or witness`);
        }
        const hex = serializeTransaction({ ...loaded.tx, inputs });
        return { hex, txid: computeTxid(hex), incomplete };
    }

    /**
     * Neurai network configurations for bitcoinjs-lib
     *
     * Defines all Neurai networks (mainnet, testnet, legacy variants)
     * in the format required by bitcoinjs-lib v7.
     */
    // ─── Neurai Mainnet (coin type 1900) ────────────────────────────────────────
    // NetworkType "xna": Legacy P2PKH m/44'/1900'/… (neurai-key 5: "xna-legacy").
    const neuraiMainnet = {
        messagePrefix: "Neurai Signed Message:\n",
        bech32: "",
        bip32: {
            public: 76067358,
            private: 76066276,
        },
        pubKeyHash: 53, // 0x35 → prefix "N"
        scriptHash: 117, // 0x75
        wif: 128, // 0x80
    };
    // ─── Neurai Testnet ──────────────────────────────────────────────────────────
    // NetworkType "xna-test": Legacy P2PKH m/44'/1'/… (neurai-key 5: "xna-legacy-test").
    const neuraiTestnet = {
        messagePrefix: "Neurai Signed Message:\n",
        bech32: "",
        bip32: {
            public: 70617039,
            private: 70615956,
        },
        pubKeyHash: 127, // 0x7f
        scriptHash: 196, // 0xc4
        wif: 239, // 0xef
    };
    // ─── Neurai Legacy Mainnet (coin type 0) ─────────────────────────────────────
    // NetworkType "xna-legacy": Legacy P2PKH m/44'/0'/… (neurai-key 5: "xna-old-legacy").
    const neuraiLegacyMainnet = {
        messagePrefix: "Neurai Signed Message:\n",
        bech32: "",
        bip32: {
            public: 76067358,
            private: 76066276,
        },
        pubKeyHash: 53,
        scriptHash: 117,
        wif: 128,
    };
    // ─── Neurai Legacy Testnet ───────────────────────────────────────────────────
    const neuraiLegacyTestnet = {
        messagePrefix: "Neurai Signed Message:\n",
        bech32: "",
        bip32: {
            public: 70617039,
            private: 70615956,
        },
        pubKeyHash: 127,
        scriptHash: 196,
        wif: 239,
    };
    // ─── Network map ─────────────────────────────────────────────────────────────
    // PQ networks reuse the base secp256k1 params (used only when a PQ flow needs a
    // bitcoinjs-lib Network for non-PQ outputs/change); PQ addresses themselves are
    // bech32m and encoded separately (see pq-address.ts), in the family the device
    // reports (strict PQ v2, or generic AuthScript v1 up to firmware 0.2.7). The
    // `bech32` field is not used for them.
    const neuraiPQMainnetBjs = { ...neuraiMainnet, bech32: "nc" };
    const neuraiPQTestnetBjs = { ...neuraiTestnet, bech32: "tnc" };
    const networkMap = {
        xna: neuraiMainnet,
        "xna-test": neuraiTestnet,
        "xna-legacy": neuraiLegacyMainnet,
        "xna-legacy-test": neuraiLegacyTestnet,
        "xna-pq": neuraiPQMainnetBjs,
        "xna-pq-test": neuraiPQTestnetBjs,
    };
    const NEURAI_KEY_ALIASES = {
        "xna-old-legacy": "xna-legacy",
        "xna-authscript": "xna-pq",
        "xna-authscript-test": "xna-pq-test",
    };
    /**
     * Get the bitcoinjs-lib Network object for a given Neurai network type.
     * Also accepts the unambiguous neurai-key 5 names {@link NeuraiKeyNetworkAlias}.
     */
    function getNetwork(network) {
        const resolved = NEURAI_KEY_ALIASES[network] ?? network;
        const net = networkMap[resolved];
        if (!net) {
            throw new Error(`Unknown network: ${network}`);
        }
        return net;
    }
    /**
     * Translate a `@neuraiproject/neurai-key` 5 network name into this package's
     * {@link NetworkType}, interpreting the name with key-5 semantics:
     *
     * - `xna-legacy` / `xna-legacy-test` → `xna` / `xna-test` (P2PKH, coin 1900 / 1)
     * - `xna-old-legacy` → `xna-legacy` (P2PKH, coin type 0)
     * - `xna-pq` / `xna-pq-test` → `xna-pq` / `xna-pq-test` (strict PQ witness
     *   v2, the device's PQ address)
     * - `xna-authscript` / `xna-authscript-test` → `xna-pq` / `xna-pq-test`
     *   (generic AuthScript v1, the device's PQ address up to firmware 0.2.7)
     *
     * Throws for `xna` / `xna-test` (strict ECDSA witness v3), which have no
     * NeuraiHW network here: ECDSA devices sign through `sign_psbt` with
     * `xna` / `xna-test` of this package. Sending TO those addresses works with
     * any network (see `encodeDestinationScript`).
     */
    function fromNeuraiKeyNetwork(name) {
        switch (name) {
            case "xna-legacy":
                return "xna";
            case "xna-legacy-test":
                return "xna-test";
            case "xna-old-legacy":
                return "xna-legacy";
            case "xna-pq":
            case "xna-authscript":
                return "xna-pq";
            case "xna-pq-test":
            case "xna-authscript-test":
                return "xna-pq-test";
            case "xna":
            case "xna-test":
                throw new Error(`neurai-key 5 network "${name}" is the strict ECDSA witness v3 family (nq1r… / tnq1r…); ` +
                    'it has no NeuraiHW network here. For Legacy P2PKH use neurai-key "xna-legacy" (this package: "xna").');
            default:
                throw new Error(`Unknown neurai-key network: ${name}`);
        }
    }
    /**
     * Canonical HRP / witness-version pairs (node base58.cpp DecodeDestination).
     * Any other combination is invalid, including the old `nq1p…` / `tnq1p…`
     * encoding of witness v1.
     *
     * - `authscript`: generic AuthScript v1, `nc1p…` / `tnc1p…`, any authType and
     *   witnessScript: contract addresses (and the NeuraiHW PQ address up to
     *   firmware 0.2.7: authType 0x01, witnessScript OP_TRUE).
     * - `pq`: strict PQ witness v2, `pq1z…` / `tpq1z…`: the PQ wallet address.
     * - `ecdsa`: strict ECDSA witness v3, `nq1r…` / `tnq1r…`.
     *
     * The strict families (v2/v3) are only active where the node activated them
     * (regtest today). Before activation an OP_2/OP_3 output is anyone-can-spend,
     * and this library cannot know the activation state of the target chain.
     */
    const AUTHSCRIPT_FAMILIES = {
        authscript: { family: "authscript", witnessVersion: 1, hrp: { mainnet: "nc", testnet: "tnc" } },
        pq: { family: "pq", witnessVersion: 2, authType: 0x01, hrp: { mainnet: "pq", testnet: "tpq" } },
        ecdsa: { family: "ecdsa", witnessVersion: 3, authType: 0x02, hrp: { mainnet: "nq", testnet: "tnq" } },
    };
    /** Family bound to a witness version (1, 2 or 3), or undefined. */
    function authScriptFamilyByVersion(witnessVersion) {
        return Object.values(AUTHSCRIPT_FAMILIES).find((f) => f.witnessVersion === witnessVersion);
    }
    /** Family and chain of a (lower-case) HRP, or undefined for a foreign HRP. */
    function authScriptFamilyByHrp(hrp) {
        const lowered = hrp.toLowerCase();
        for (const params of Object.values(AUTHSCRIPT_FAMILIES)) {
            if (params.hrp.mainnet === lowered)
                return { params, network: "mainnet" };
            if (params.hrp.testnet === lowered)
                return { params, network: "testnet" };
        }
        return undefined;
    }
    /**
     * Generic AuthScript v1 with a PQ key (`nc1p…`): the NeuraiHW PQ address up to
     * firmware 0.2.7. Up to 0.6.x of this package the HRP was "nq" (`nq1p…`),
     * which the node now rejects; the scriptPubKey and commitment are unchanged.
     */
    const neuraiPQMainnet = {
        hrp: "nc",
        witnessVersion: 1,
        coinType: 1900,
        purpose: 100,
    };
    const neuraiPQTestnet = {
        hrp: "tnc",
        witnessVersion: 1,
        coinType: 1,
        purpose: 100,
    };
    /**
     * Strict PQ witness v2 (`pq1z…` / `tpq1z…`), neurai-key 5 `xna-pq`: the PQ
     * wallet address of the node and of the NeuraiHW firmware.
     */
    const neuraiPQStrictMainnet = {
        hrp: "pq",
        witnessVersion: 2,
        coinType: 1900,
        purpose: 100,
    };
    const neuraiPQStrictTestnet = {
        hrp: "tpq",
        witnessVersion: 2,
        coinType: 1,
        purpose: 100,
    };
    /**
     * Resolve the (Network, KeyType) public axes to the internal NetworkType.
     *
     * `KeyType: "legacy"` and `"ecdsa"` map to the standard secp256k1 networks
     * (coin type 1900/1): both sign with the same PSBT flow, and the address
     * family (P2PKH or strict witness v3) comes from each script. The coin-type-0
     * `xna-legacy*` networks are a separate concern and are not produced here.
     */
    function resolveNetwork(network, keyType) {
        if (keyType === "pq") {
            return network === "testnet" ? "xna-pq-test" : "xna-pq";
        }
        return network === "testnet" ? "xna-test" : "xna";
    }
    /**
     * PQ network params for a given public Network. `witnessVersion` 2 (default)
     * is strict PQ (`pq1z…`), the device's address; 1 is generic AuthScript
     * (`nc1p…`), its address up to firmware 0.2.7.
     */
    function getPQNetworkParams(network, witnessVersion = 2) {
        if (witnessVersion === 2) {
            return network === "testnet" ? neuraiPQStrictTestnet : neuraiPQStrictMainnet;
        }
        return network === "testnet" ? neuraiPQTestnet : neuraiPQMainnet;
    }

    /**
     * Address utilities for Neurai legacy (P2PKH) and AuthScript (Bech32m witness)
     * addresses.
     *
     * This module is pure (no device / no secret material). It covers:
     * - detecting and decoding every Neurai address type,
     * - encoding destination scriptPubKeys (for outputs / sending to any type),
     * - deriving an address from the public key the device exposes (`get_address`).
     *
     * Address families (node base58.cpp; only these HRP/version pairs are valid):
     *
     *   family       witver  HRP (main / test)  scriptPubKey    authType  witnessScript
     *   authscript     1     nc   / tnc         OP_1 0x20 <C>   any       any
     *   pq (strict)    2     pq   / tpq         OP_2 0x20 <C>   0x01      0x51 (fixed)
     *   ecdsa (strict) 3     nq   / tnq         OP_3 0x20 <C>   0x02      0x51 (fixed)
     *
     * The AuthScript construction mirrors the firmware exactly (uNeurai/NeuraiPQ):
     *   auth_descriptor = 0x01 || HASH160(0x05 || pqPubKey1312)       (PQ key)
     *                   | 0x02 || HASH160(compressedSecp256k1Pubkey)  (ECDSA key)
     *   commitment      = taggedHash("NeuraiAuthScript",
     *                       witnessVersion || auth_descriptor || SHA256(witnessScript))
     *   scriptPubKey    = OP_n (0x50 + witnessVersion) || 0x20 || commitment
     *   address         = bech32m(hrp, witnessVersion, commitment)
     *
     * The device's PQ address is strict PQ witness v2 (`pq1z…` / `tpq1z…`), the
     * node wallet's PQ address. NeuraiHW firmware up to 0.2.7 used the generic
     * family with the same key (witness v1, authType 0x01, witnessScript
     * OP_TRUE): `nc1p…` / `tnc1p…`, a contract (script) address the device can
     * still sign for. Up to 0.6.x of this package those v1 addresses were encoded
     * as `nq1p…` / `tnq1p…`, which the node now rejects (`nq` / `tnq` belong to
     * the strict ECDSA family); the scriptPubKey is unchanged.
     *
     * See docs/pq-protocol-design.md.
     */
    // ─── AuthScript constants (match firmware) ───────────────────────────────────
    const AUTHSCRIPT_TAG = "NeuraiAuthScript";
    const PQ_AUTH_TYPE$1 = 0x01;
    const ECDSA_AUTH_TYPE$1 = 0x02;
    const PQ_PUBLIC_KEY_HEADER = 0x05;
    /** Longest Bech32 string the node's decoder accepts (bech32.cpp). */
    const BECH32M_MAX_LENGTH = 90;
    const AUTHSCRIPT_PROGRAM_LENGTH = 32;
    /** Default witnessScript for phase-1 single-sig PQ addresses: OP_TRUE. */
    const DEFAULT_WITNESS_SCRIPT_HEX = "51";
    // ─── Small helpers ───────────────────────────────────────────────────────────
    function toBuffer(input) {
        if (typeof input === "string")
            return bufferExports.Buffer.from(input, "hex");
        return bufferExports.Buffer.from(input);
    }
    function sha256(data) {
        return bufferExports.Buffer.from(sha256$2(data));
    }
    function hash160(data) {
        return bufferExports.Buffer.from(hash160$2(data));
    }
    /** taggedHash(tag, data) = SHA256(SHA256(tag) || SHA256(tag) || data). */
    function taggedHash(tag, data) {
        const tagHash = sha256(bufferExports.Buffer.from(tag, "utf8"));
        return sha256(bufferExports.Buffer.concat([tagHash, tagHash, data]));
    }
    /** Minimal script data push (covers 20/32-byte payloads; supports up to PUSHDATA1). */
    function pushData(data) {
        if (data.length < 0x4c) {
            return bufferExports.Buffer.concat([bufferExports.Buffer.from([data.length]), data]);
        }
        if (data.length <= 0xff) {
            return bufferExports.Buffer.concat([bufferExports.Buffer.from([0x4c, data.length]), data]);
        }
        throw new Error("pushData: payload too large for this helper");
    }
    function assertCompressedPublicKey(pubkey) {
        if (pubkey.length !== 33 || (pubkey[0] !== 0x02 && pubkey[0] !== 0x03)) {
            throw new Error("The strict ECDSA family (witness v3) needs a 33-byte compressed secp256k1 public key");
        }
    }
    // ─── AuthScript primitives ───────────────────────────────────────────────────
    /** auth_descriptor = 0x01 || HASH160(0x05 || pqPubKey). */
    function pqAuthDescriptor(pqPubkey) {
        const pubkey = toBuffer(pqPubkey);
        return bufferExports.Buffer.concat([
            bufferExports.Buffer.from([PQ_AUTH_TYPE$1]),
            hash160(bufferExports.Buffer.concat([bufferExports.Buffer.from([PQ_PUBLIC_KEY_HEADER]), pubkey])),
        ]);
    }
    /** auth_descriptor = 0x02 || HASH160(compressed secp256k1 pubkey). */
    function ecdsaAuthDescriptor(pubkey) {
        return bufferExports.Buffer.concat([bufferExports.Buffer.from([ECDSA_AUTH_TYPE$1]), hash160(toBuffer(pubkey))]);
    }
    /**
     * commitment (32B) = taggedHash("NeuraiAuthScript",
     *   witnessVersion || auth_descriptor || SHA256(witnessScript)).
     * The strict families enforce their consensus template (authType bound to the
     * version, witnessScript OP_TRUE, compressed key for ECDSA) so an unspendable
     * program is never produced.
     */
    function authScriptCommitment(options) {
        const { witnessVersion, authType } = options;
        const witnessScriptHex = options.witnessScript ?? DEFAULT_WITNESS_SCRIPT_HEX;
        const family = authScriptFamilyByVersion(witnessVersion);
        if (!family) {
            throw new Error(`Unsupported AuthScript witness version ${witnessVersion}`);
        }
        if (family.authType !== undefined) {
            if (authType !== family.authType) {
                throw new Error(`Witness v${witnessVersion} requires authType 0x0${family.authType} (got 0x0${authType})`);
            }
            if (witnessScriptHex.toLowerCase() !== DEFAULT_WITNESS_SCRIPT_HEX) {
                throw new Error(`Witness v${witnessVersion} requires the OP_TRUE witnessScript ("51")`);
            }
        }
        const pubkey = toBuffer(options.publicKey);
        let authDescriptor;
        if (authType === PQ_AUTH_TYPE$1) {
            authDescriptor = pqAuthDescriptor(pubkey);
        }
        else if (authType === ECDSA_AUTH_TYPE$1) {
            if (witnessVersion === 3)
                assertCompressedPublicKey(pubkey);
            authDescriptor = ecdsaAuthDescriptor(pubkey);
        }
        else {
            throw new Error(`Unsupported authType ${authType}`);
        }
        const witnessScriptHash = sha256(bufferExports.Buffer.from(witnessScriptHex, "hex"));
        return taggedHash(AUTHSCRIPT_TAG, bufferExports.Buffer.concat([bufferExports.Buffer.from([witnessVersion]), authDescriptor, witnessScriptHash]));
    }
    /**
     * PQ-key commitment. `witnessVersion` 1 (default) is the device's generic
     * AuthScript flow; 2 is strict PQ (witnessScript must stay OP_TRUE):
     *   taggedHash("NeuraiAuthScript", witnessVersion || auth_descriptor || SHA256(witnessScript)).
     */
    function pqCommitment(pqPubkey, witnessScriptHex = DEFAULT_WITNESS_SCRIPT_HEX, witnessVersion = 1) {
        return authScriptCommitment({
            witnessVersion,
            authType: PQ_AUTH_TYPE$1,
            publicKey: pqPubkey,
            witnessScript: witnessScriptHex,
        });
    }
    /** Strict ECDSA (witness v3) commitment of a compressed secp256k1 key. */
    function ecdsaCommitment(pubkey) {
        return authScriptCommitment({ witnessVersion: 3, authType: ECDSA_AUTH_TYPE$1, publicKey: pubkey });
    }
    /** Encode a 32-byte program as the canonical address of its family on `network`. */
    function authScriptAddressFromProgram(witnessVersion, network, program) {
        const family = authScriptFamilyByVersion(witnessVersion);
        if (!family)
            throw new Error(`Unsupported AuthScript witness version ${witnessVersion}`);
        const bytes = toBuffer(program);
        if (bytes.length !== AUTHSCRIPT_PROGRAM_LENGTH) {
            throw new Error(`AuthScript program must be ${AUTHSCRIPT_PROGRAM_LENGTH} bytes`);
        }
        const hrp = network === "testnet" ? family.hrp.testnet : family.hrp.mainnet;
        return distExports.bech32m.encode(hrp, [witnessVersion, ...distExports.bech32m.toWords(bytes)]);
    }
    /**
     * Encode a PQ address (bech32m) from a raw ML-DSA-44 public key. The family
     * follows `params`: the strict params (default of `getPQNetworkParams`) give
     * `tpq1z…`, {@link neuraiPQTestnet}-style params the generic v1 address
     * (`tnc1p…`). The commitment lead byte is `params.witnessVersion`.
     */
    function pqAddressFromPublicKey(pqPubkey, params, witnessScriptHex = DEFAULT_WITNESS_SCRIPT_HEX) {
        if (params.witnessVersion !== 1 && params.witnessVersion !== 2) {
            throw new Error(`PQ addresses use witness v1 or v2 (got v${params.witnessVersion})`);
        }
        const commitment = pqCommitment(pqPubkey, witnessScriptHex, params.witnessVersion);
        const words = [params.witnessVersion, ...distExports.bech32m.toWords(commitment)];
        return distExports.bech32m.encode(params.hrp, words);
    }
    /**
     * Strict ECDSA witness v3 address (`nq1r…` / `tnq1r…`) of a compressed
     * secp256k1 key — neurai-key 5 network `xna` / `xna-test`
     * (m/84'/1900'/account'/change/index).
     */
    function ecdsaAddressFromPublicKey(pubkey, network) {
        return authScriptAddressFromProgram(3, network, ecdsaCommitment(pubkey));
    }
    function tryBech32mDecode(address) {
        try {
            const { prefix, words } = distExports.bech32m.decode(address, BECH32M_MAX_LENGTH);
            return { prefix: prefix.toLowerCase(), words };
        }
        catch {
            return null;
        }
    }
    function decodeWitnessAddress(address, parts) {
        const owner = authScriptFamilyByHrp(parts.prefix);
        if (!owner) {
            throw new Error(`Unsupported Bech32m prefix "${parts.prefix}" for ${address}`);
        }
        if (parts.words.length === 0) {
            throw new Error(`Empty witness program in ${address}`);
        }
        const witnessVersion = parts.words[0];
        const { params, network } = owner;
        if (witnessVersion !== params.witnessVersion) {
            const actual = authScriptFamilyByVersion(witnessVersion);
            const hint = actual
                ? `; witness v${witnessVersion} addresses use the "${actual.hrp[network]}" prefix`
                : "";
            const legacyHint = params.family === "ecdsa" && witnessVersion === 1
                ? " Generic AuthScript v1 addresses are now encoded as nc1p… / tnc1p… (same scriptPubKey): " +
                    "regenerate the address."
                : "";
            throw new Error(`Address ${address}: the "${parts.prefix}" prefix only encodes witness v${params.witnessVersion}, ` +
                `not v${witnessVersion}${hint}.${legacyHint}`);
        }
        let commitment;
        try {
            commitment = bufferExports.Buffer.from(distExports.bech32m.fromWords(parts.words.slice(1)));
        }
        catch {
            throw new Error(`Invalid witness program padding in ${address}`);
        }
        if (commitment.length !== AUTHSCRIPT_PROGRAM_LENGTH) {
            throw new Error(`Unsupported AuthScript program length ${commitment.length} for ${address} (expected ${AUTHSCRIPT_PROGRAM_LENGTH})`);
        }
        return {
            type: "pq",
            family: params.family,
            address,
            commitment,
            witnessVersion: params.witnessVersion,
            hrp: parts.prefix,
            network,
        };
    }
    /**
     * Decode any Neurai address the way the node does: Bech32m first (any case;
     * canonical HRP/version pairs only), Base58Check P2PKH otherwise. The old
     * `nq1p…` / `tnq1p…` witness-v1 encoding is rejected with a hint to use the
     * `nc1p…` / `tnc1p…` form.
     *
     * The decoder does not know whether the strict families (v2/v3) are active on
     * the target chain: before activation an OP_2/OP_3 output is anyone-can-spend.
     */
    function decodeAddress(address) {
        const normalized = address.trim();
        if (!normalized)
            throw new Error("Address is required");
        const parts = tryBech32mDecode(normalized);
        if (parts) {
            return decodeWitnessAddress(normalized, parts);
        }
        try {
            const { version, hash } = fromBase58Check(normalized);
            return { type: "legacy", family: "legacy", address: normalized, hash: bufferExports.Buffer.from(hash), version };
        }
        catch (legacyError) {
            // Not Base58 either. With a known Bech32m prefix the Bech32m failure
            // (checksum, case, character) is the useful diagnosis.
            const separator = normalized.lastIndexOf("1");
            const hrp = separator > 0 ? normalized.slice(0, separator) : "";
            if (authScriptFamilyByHrp(hrp)) {
                throw new Error(`Invalid Bech32m address ${normalized} (checksum, case or character error)`);
            }
            throw legacyError;
        }
    }
    /**
     * True if `address` is a valid Neurai Bech32m AuthScript address of any family
     * (`nc1p…`, `pq1z…`, `nq1r…` and their testnet forms). Base58 addresses that
     * merely start with such a prefix (e.g. `NQ1…`) are not.
     */
    function isWitnessAddress(address) {
        try {
            return decodeAddress(address).type === "pq";
        }
        catch {
            return false;
        }
    }
    /**
     * @deprecated Use {@link isWitnessAddress} (same result) or
     * {@link getAddressFamily}. Kept for compatibility: it has always meant "a
     * Bech32m AuthScript address that needs a raw scriptPubKey", so it is true for
     * every family (`nc1p…`, `pq1z…`, `nq1r…`), not only for ML-DSA keys. Since
     * 0.7.0 it validates the address instead of matching the `nq1`/`tnq1` prefix.
     */
    function isPQAddress(address) {
        return isWitnessAddress(address);
    }
    /** Address family of a valid address (throws like {@link decodeAddress}). */
    function getAddressFamily(address) {
        return decodeAddress(address).family;
    }
    /**
     * Witness version (1, 2 or 3) of an AuthScript scriptPubKey `OP_n 0x20 <32>`,
     * optionally followed by an asset payload (`… OP_XNA_ASSET …`); 0 otherwise.
     */
    function authScriptWitnessVersionOfScript(script) {
        const bytes = toBuffer(script);
        if (bytes.length < 34 || bytes[1] !== 0x20)
            return 0;
        if (bytes.length > 34 && bytes[34] !== 0xc0)
            return 0;
        if (bytes[0] === 0x51)
            return 1;
        if (bytes[0] === 0x52)
            return 2;
        if (bytes[0] === 0x53)
            return 3;
        return 0;
    }
    /**
     * Re-encode an address reported by a device running firmware built against
     * uNeurai < 0.2.0, which renders generic AuthScript v1 as `nq1p…` / `tnq1p…`,
     * into the `nc1p…` / `tnc1p…` form the node accepts. The scriptPubKey does not
     * change. Any other string is returned unchanged. Only meant for addresses the
     * device derived from its own key; user input should go through
     * {@link decodeAddress}, which rejects the old form like the node.
     */
    function normalizeDeviceAuthScriptAddress(address) {
        const trimmed = address.trim();
        const parts = tryBech32mDecode(trimmed);
        if (!parts || parts.words[0] !== 1)
            return address;
        if (parts.prefix !== "nq" && parts.prefix !== "tnq")
            return address;
        const hrp = parts.prefix === "tnq"
            ? AUTHSCRIPT_FAMILIES.authscript.hrp.testnet
            : AUTHSCRIPT_FAMILIES.authscript.hrp.mainnet;
        return distExports.bech32m.encode(hrp, parts.words);
    }
    // ─── Destination scriptPubKey encoding (for outputs) ─────────────────────────
    /**
     * AuthScript output scriptPubKey (34 bytes): OP_n || 0x20 || commitment with
     * OP_n = OP_1 / OP_2 / OP_3 for `nc1p…` / `pq1z…` / `nq1r…` addresses.
     */
    function encodeAuthScriptDestination(address) {
        const decoded = decodeAddress(address);
        if (decoded.type !== "pq") {
            throw new Error(`Address ${address} is not an AuthScript (Bech32m) address`);
        }
        return bufferExports.Buffer.concat([bufferExports.Buffer.from([0x50 + decoded.witnessVersion]), pushData(decoded.commitment)]);
    }
    /** Legacy P2PKH output scriptPubKey: OP_DUP OP_HASH160 <20B> OP_EQUALVERIFY OP_CHECKSIG. */
    function encodeP2PKHDestination(address) {
        const decoded = decodeAddress(address);
        if (decoded.type !== "legacy") {
            throw new Error(`Address ${address} is not a legacy P2PKH address`);
        }
        return bufferExports.Buffer.concat([
            bufferExports.Buffer.from([0x76, 0xa9, 0x14]),
            decoded.hash,
            bufferExports.Buffer.from([0x88, 0xac]),
        ]);
    }
    /** Encode the scriptPubKey for any supported destination address. */
    function encodeDestinationScript(address) {
        return decodeAddress(address).type === "pq"
            ? encodeAuthScriptDestination(address)
            : encodeP2PKHDestination(address);
    }
    // ─── Public key → address (what the device exposes via get_address) ──────────
    /**
     * Derive a Neurai address from the public key the device exposes plus the mode.
     * - legacy: base58check(versionByte || HASH160(compressed secp256k1 pubkey))
     * - ecdsa:  strict ECDSA witness v3 `nq1r…` / `tnq1r…` of a compressed
     *           secp256k1 pubkey (see ecdsaAddressFromPublicKey)
     * - pq:     AuthScript bech32m address (see pqAddressFromPublicKey) — strict
     *           PQ v2 `pq1z…` / `tpq1z…` by default (witnessScript must then stay
     *           "51"), the generic v1 `nc1p…` / `tnc1p…` of firmware up to 0.2.7
     *           with `witnessVersion: 1`.
     */
    function publicKeyToAddress(pubkeyHex, opts) {
        const pubkey = bufferExports.Buffer.from(pubkeyHex, "hex");
        if (opts.keyType === "pq") {
            return pqAddressFromPublicKey(pubkey, getPQNetworkParams(opts.network, opts.witnessVersion ?? 2), opts.witnessScript ?? DEFAULT_WITNESS_SCRIPT_HEX);
        }
        if (opts.keyType === "ecdsa") {
            return ecdsaAddressFromPublicKey(pubkey, opts.network);
        }
        const bjs = getNetwork(resolveNetwork(opts.network, "legacy"));
        return toBase58Check(hash160(pubkey), bjs.pubKeyHash);
    }

    /**
     * PSBT helpers for Neurai transactions, on the Neurai PSBT profile of
     * `@neuraiproject/neurai-create-transaction` (BIP-174 version 0 whose
     * transactions use the Neurai serialization).
     *
     * This package supports two build paths:
     * - high-level build from UTXOs + outputs + fee estimation
     * - low-level build from an already-created raw unsigned transaction
     *
     * The second path matches the webwallet integration, where coin selection
     * and fee calculation already happen elsewhere. It accepts any Neurai
     * transaction (version 3 with NIP-014 reference inputs included) and any
     * input, with the covenant behind an AuthScript input as `witnessScript`:
     * Neurai Connect signers handle those. The NeuraiHW firmware does not, and
     * `assertDeviceCanSignPSBT` (called by `NeuraiESP32.signPsbt`) rejects them
     * before anything reaches the device.
     *
     * Outputs may pay to any Neurai address type (P2PKH, `nc1p…`, `pq1z…`,
     * `nq1r…`). Inputs signed with a `partialSig` are P2PKH, or strict ECDSA
     * witness v3 (`nq1r…`) prevouts signed by firmware built with uNeurai >= 0.2.0,
     * whose `PSBT::sign` uses the strict sighash for them; the finalizer then
     * builds the witness `[0x02, sig, pubkey, 0x51]`. Generic AuthScript v1 and
     * strict PQ v2 inputs are not signed with a `partialSig` (see
     * `buildUnsignedPQTransaction` / `sign_tx` for v1).
     *
     * Previous transactions (`nonWitnessUtxo`) may be any Neurai transaction,
     * version 3 included, and must hash to the txid the input spends.
     */
    const DEFAULT_FEE_RATE$1 = 1024;
    const TX_OVERHEAD$1 = 10;
    const INPUT_SIZE = 148;
    /** Strict ECDSA v3 input: 41 B non-witness + ~112 WU witness (+ marker/flag). */
    const ECDSA_V3_INPUT_SIZE = 69;
    const OUTPUT_SIZE = 34;
    /** AuthScript output: value(8) + len(1) + OP_n 0x20 <32>. */
    const AUTHSCRIPT_OUTPUT_SIZE = 43;
    const DUST_THRESHOLD$1 = 546n;
    const PSBT_IN_PARTIAL_SIG = 0x02;
    const PSBT_IN_SIGHASH_TYPE = 0x03;
    /** Estimated size of a P2PKH (148) or strict ECDSA v3 (69) input. */
    function inputSize(scriptPubKeyHex) {
        return scriptPubKeyHex && authScriptWitnessVersionOfScript(scriptPubKeyHex) === 3
            ? ECDSA_V3_INPUT_SIZE
            : INPUT_SIZE;
    }
    /** Estimated size of a P2PKH (34) or AuthScript (43) output. */
    function outputSize(address) {
        return decodeAddress(address).type === "pq" ? AUTHSCRIPT_OUTPUT_SIZE : OUTPUT_SIZE;
    }
    function parseMasterFingerprint(hex) {
        if (hex.length !== 8) {
            throw new Error(`Invalid master fingerprint: expected 8 hex chars, got ${hex.length}`);
        }
        return hex;
    }
    /**
     * scriptPubKey (hex) of a destination address. AuthScript (Bech32m: `nc1p…`,
     * `pq1z…`, `nq1r…`) addresses are checked against the network's chain here;
     * legacy addresses go through bitcoinjs-lib, which checks their version byte.
     */
    function outputScript(address, network) {
        const decoded = decodeAddress(address);
        if (decoded.type === "pq") {
            const psbtIsTestnet = network.endsWith("-test");
            if ((decoded.network === "testnet") !== psbtIsTestnet) {
                throw new Error(`Address ${address} is a ${decoded.network} address but the PSBT network is ${network}`);
            }
            return encodeDestinationScript(address).toString("hex");
        }
        return bufferExports.Buffer.from(toOutputScript(address, getNetwork(network))).toString("hex");
    }
    function buildPSBT(options) {
        const { network, utxos, outputs, changeAddress, pubkey, masterFingerprint, derivationPath, feeRate = DEFAULT_FEE_RATE$1, } = options;
        if (utxos.length === 0) {
            throw new Error("No UTXOs provided");
        }
        if (outputs.length === 0) {
            throw new Error("No outputs provided");
        }
        const outputValues = outputs.map(output => toRawAmount(output.value, "output.value"));
        const totalOutputValue = toRawAmount(outputValues.reduce((sum, value) => sum + value, 0n), "total outputs");
        const inputValues = utxos.map(utxo => toRawAmount(utxo.satoshis, "utxo.satoshis"));
        const totalInputValue = toRawAmount(inputValues.reduce((sum, value) => sum + value, 0n), "total inputs");
        const estimatedSize = TX_OVERHEAD$1 +
            utxos.reduce((sum, utxo) => sum + inputSize(utxo.scriptPubKey), 0) +
            outputs.reduce((sum, output) => sum + outputSize(output.address), 0) +
            outputSize(changeAddress);
        const fee = estimateFee(estimatedSize, feeRate);
        const change = totalInputValue - totalOutputValue - fee;
        if (change < 0n) {
            throw new Error(`Insufficient funds: inputs=${totalInputValue}, outputs=${totalOutputValue}, fee=${fee}`);
        }
        const bip32Derivation = [
            {
                masterFingerprintHex: parseMasterFingerprint(masterFingerprint),
                path: derivationPath,
                pubkeyHex: pubkey,
            },
        ];
        const withChange = change >= DUST_THRESHOLD$1;
        const unsignedTx = {
            version: 2,
            inputs: utxos.map((utxo) => ({ txid: utxo.txid, vout: utxo.vout, scriptSigHex: "", sequence: 0xffffffff })),
            outputs: [
                ...outputs.map((output, index) => ({
                    valueSats: outputValues[index],
                    scriptPubKeyHex: outputScript(output.address, network),
                })),
                ...(withChange ? [{ valueSats: change, scriptPubKeyHex: outputScript(changeAddress, network) }] : []),
            ],
            vrefin: [],
            locktime: 0,
        };
        return createPsbt({
            unsignedTx,
            inputs: utxos.map((utxo) => ({ previousTx: utxo.rawTxHex, bip32Derivation })),
            // The change output carries the device's key path, so it is shown as change.
            outputs: withChange ? [...outputs.map(() => undefined), { bip32Derivation }] : [],
        });
    }
    /**
     * PSBT of an already-built transaction. Unlocking data present in it
     * (scriptSig, witness) is not carried: the PSBT transaction is unsigned.
     * `inputs[i]` describes input i, which must spend `txid:vout`.
     */
    function buildPSBTFromRawTransaction(options) {
        getNetwork(options.network);
        const tx = parseTransaction(options.rawUnsignedTransaction);
        const inputs = [];
        const unsignedTx = {
            ...tx,
            inputs: tx.inputs.map((input, index) => {
                const metadata = options.inputs[index];
                if (!metadata) {
                    throw new Error(`Missing input metadata for input #${index}`);
                }
                if (metadata.txid.toLowerCase() !== input.txid || metadata.vout !== input.vout) {
                    throw new Error(`Input #${index}: the metadata describes ${metadata.txid}:${metadata.vout}, ` +
                        `but the transaction spends ${input.txid}:${input.vout}`);
                }
                const fields = { previousTx: metadata.rawTxHex };
                if (metadata.masterFingerprint && metadata.derivationPath && metadata.pubkey) {
                    fields.bip32Derivation = [
                        {
                            masterFingerprintHex: parseMasterFingerprint(metadata.masterFingerprint),
                            path: metadata.derivationPath,
                            pubkeyHex: metadata.pubkey,
                        },
                    ];
                }
                if (metadata.sighashType !== undefined)
                    fields.sighashType = metadata.sighashType;
                if (metadata.witnessScript !== undefined)
                    fields.witnessScript = metadata.witnessScript;
                inputs.push(fields);
                return { txid: input.txid, vout: input.vout, scriptSigHex: "", sequence: metadata.sequence ?? input.sequence };
            }),
        };
        return createPsbt({ unsignedTx, inputs });
    }
    /** Finalize every input of a signed PSBT and extract the transaction. */
    function finalizePSBT(signedPsbtBase64, network) {
        getNetwork(network);
        const { hex, txid } = extractPsbtTransaction(finalizePsbt(signedPsbtBase64));
        return { txHex: hex, txId: txid };
    }
    /**
     * Merge a signer's PSBT (the device's, or a Neurai Connect wallet's) into the
     * original, finalize the inputs it signed and extract the transaction; inputs
     * nobody signed are left empty. A signature whose sighash differs from the
     * input's `sighashType`, or any field the two PSBTs disagree on, is an error.
     */
    function finalizeSignedPSBT(originalPsbtBase64, signedPsbtBase64, network) {
        getNetwork(network);
        const merged = mergeSignerPsbt(originalPsbtBase64, signedPsbtBase64);
        const signedInputs = decodePsbt(merged).inputs.flatMap((input, index) => input.partialSig.length > 0 || input.finalScriptSig !== undefined || input.finalScriptWitness !== undefined
            ? [index]
            : []);
        const finalized = signedInputs.length > 0 ? finalizePsbt(merged, { inputs: signedInputs }) : merged;
        const { hex, txid } = extractPsbtTransaction(finalized, { allowIncomplete: true });
        return { txHex: hex, txId: txid };
    }
    function validatePSBT(psbtBase64, network) {
        try {
            getNetwork(network);
            decodePsbt(psbtBase64);
            return true;
        }
        catch {
            return false;
        }
    }
    const SELDON_PREVOUT_CAPABILITY = "seldon_v1_prevout";
    /** Sign an ECDSA v3 withdrawal payout only on firmware that announced support. */
    function assertDeviceCanSignPSBT(psbtBase64, capabilities = []) {
        const decoded = decodePsbt(psbtBase64);
        if (decoded.unsignedTx.version === 3) {
            throw new Error("NeuraiHW cannot sign a version-3 transaction: its firmware does not read NIP-014 reference inputs");
        }
        decoded.inputs.forEach((input, index) => {
            const previous = input.previousTx === undefined ? undefined : parseTransaction(input.previousTx);
            if (previous?.version === 3) {
                throw new Error(`NeuraiHW cannot sign this transaction: the previous transaction of input #${index} is version 3, ` +
                    "which its firmware cannot read");
            }
            // No other transaction lacks inputs.
            if (previous?.inputs.length === 0) {
                if (!Array.isArray(capabilities) || !capabilities.includes(SELDON_PREVOUT_CAPABILITY)) {
                    throw new Error(`NeuraiHW cannot sign this transaction: the previous transaction of input #${index} is a Seldon v1 private ` +
                        "withdrawal. Call ping() first and check for seldon_v1_prevout");
                }
                const [carrier, payout] = previous.outputs;
                if (previous.version !== 0x31444c53 || previous.locktime !== 0 || previous.outputs.length !== 2 ||
                    decoded.unsignedTx.inputs[index].vout !== 1 || carrier.valueSats !== 0n ||
                    !/^6a4dd50a534c443103[0-9a-f]{5536}$/.test(carrier.scriptPubKeyHex) ||
                    !/^5320[0-9a-f]{64}$/.test(payout.scriptPubKeyHex) || payout.valueSats <= 0n) {
                    throw new Error("Expected an ECDSA v3 payout of a Seldon v1 withdrawal");
                }
            }
            if (input.witnessScript !== undefined) {
                throw new Error(`NeuraiHW cannot sign input #${index}: it carries a witnessScript (an AuthScript covenant), ` +
                    "which its firmware does not sign");
            }
        });
    }
    /**
     * A signer's PSBT merged into the original. A standard PSBT is combined
     * (conflicts and a different transaction are errors). Only a response that is
     * not a readable PSBT is tried as the firmware's minimal form.
     */
    function mergeSignerPsbt(originalPsbtBase64, signedPsbtBase64) {
        let readable = true;
        try {
            decodePsbt(signedPsbtBase64);
        }
        catch {
            readable = false;
        }
        return readable
            ? combinePsbts(originalPsbtBase64, signedPsbtBase64)
            : applyMinimalDevicePsbt(originalPsbtBase64, signedPsbtBase64);
    }
    /**
     * The firmware's minimal PSBT (uNeurai `PSBT::to_stream`): a global map with
     * only the unsigned transaction, input maps with only PSBT_IN_SIGHASH_TYPE and
     * PSBT_IN_PARTIAL_SIG, and empty output maps, which may be missing. The
     * transaction must be byte for byte the one of the original PSBT before any
     * signature is taken; the signatures then go through `updatePsbtInput`.
     */
    function applyMinimalDevicePsbt(originalPsbtBase64, signedPsbtBase64) {
        const original = decodePsbt(originalPsbtBase64);
        const originalTx = serializeTransaction(original.unsignedTx, { includeWitness: false });
        const buffer = bufferExports.Buffer.from(signedPsbtBase64, "base64");
        if (buffer.length < 5 || buffer.toString("ascii", 0, 4) !== "psbt" || buffer[4] !== 0xff) {
            throw new Error("NeuraiHW returned an invalid PSBT header");
        }
        let offset = 5;
        const readMap = () => {
            const entries = [];
            for (;;) {
                const keyLen = readPsbtVarInt(buffer, offset);
                offset += keyLen.size;
                if (keyLen.value === 0)
                    return entries;
                const key = readBytes(keyLen.value);
                const valueLen = readPsbtVarInt(buffer, offset);
                offset += valueLen.size;
                entries.push({ key, value: readBytes(valueLen.value) });
            }
        };
        // A copy: under Hermes a subarray of the bundled Buffer is a plain Uint8Array,
        // without toString("hex") / readUInt32LE.
        const readBytes = (length) => {
            if (offset + length > buffer.length)
                throw new Error("Format Error: Unexpected End of PSBT");
            const bytes = bufferExports.Buffer.from(buffer.subarray(offset, offset + length));
            offset += length;
            return bytes;
        };
        const global = readMap();
        if (global.length !== 1 || global[0].key.length !== 1 || global[0].key[0] !== 0x00) {
            throw new Error("NeuraiHW returned a PSBT whose global map is not just the unsigned transaction");
        }
        if (global[0].value.toString("hex") !== originalTx) {
            throw new Error("NeuraiHW returned a PSBT for a different transaction than the one it was sent");
        }
        let merged = originalPsbtBase64;
        original.inputs.forEach((input, index) => {
            const partialSig = [];
            for (const { key, value } of readMap()) {
                if (key[0] === PSBT_IN_PARTIAL_SIG && key.length > 1) {
                    partialSig.push({ pubkeyHex: key.toString("hex", 1), signatureHex: value.toString("hex") });
                }
                else if (key.length === 1 && key[0] === PSBT_IN_SIGHASH_TYPE && value.length === 4) {
                    if (value.readUInt32LE(0) !== input.sighashType) {
                        throw new Error(`NeuraiHW returned input #${index} with a sighash type the original PSBT does not have`);
                    }
                }
                else {
                    throw new Error(`NeuraiHW returned input #${index} with an unexpected field (key ${key.toString("hex")})`);
                }
            }
            if (partialSig.length > 0)
                merged = updatePsbtInput(merged, index, { partialSig });
        });
        // Output maps: empty, or not written at all.
        const rest = buffer.subarray(offset);
        if (rest.length > original.outputs.length || rest.some((byte) => byte !== 0)) {
            throw new Error("NeuraiHW returned a PSBT with unexpected data after its inputs");
        }
        return merged;
    }
    function readPsbtVarInt(buffer, offset) {
        if (offset >= buffer.length) {
            throw new Error("Format Error: Unexpected End of PSBT");
        }
        const first = buffer[offset];
        if (first < 0xfd) {
            return { value: first, size: 1 };
        }
        if (first === 0xfd) {
            if (offset + 2 >= buffer.length) {
                throw new Error("Format Error: Unexpected End of PSBT");
            }
            return { value: buffer.readUInt16LE(offset + 1), size: 3 };
        }
        if (first === 0xfe) {
            if (offset + 4 >= buffer.length) {
                throw new Error("Format Error: Unexpected End of PSBT");
            }
            return { value: buffer.readUInt32LE(offset + 1), size: 5 };
        }
        throw new Error("PSBT values larger than 32 bits are not supported");
    }

    /**
     * Raw-transaction builder for the Post-Quantum (ML-DSA-44 / AuthScript) signing
     * path. PSBT cannot represent AuthScript inputs, so spending from PQ addresses
     * uses an unsigned raw transaction + per-input metadata sent to the device via
     * the `sign_tx` action. See docs/pq-protocol-design.md §4.
     *
     * The device's PQ wallet address is strict PQ witness v2 (`pq1z…` / `tpq1z…`,
     * scriptPubKey `5220<C>`) on firmware with the `sign_tx_pq_strict`
     * capability, which signs each input by its `script_pub_key`: v2 with the
     * strict sighash, generic AuthScript v1 (`nc1p…` / `tnc1p…`, `5120<C>`, the
     * address of the same key older firmware used) with the v1 one. Older
     * firmware signs every input as v1, so v2 inputs are refused for it; strict
     * ECDSA v3 (`nq1r…`) prevouts are never PQ inputs. Outputs may pay to any
     * address type.
     */
    /** Phase-1 payload limits (docs §4). */
    const MAX_PQ_INPUTS = 4;
    const MAX_OUTPUTS = 16;
    /**
     * `ping` capability of firmware that signs strict PQ witness v2 inputs
     * (`pq1z…`) with the strict sighash, its PQ wallet address since 0.2.8.
     */
    const SIGN_TX_PQ_STRICT_CAPABILITY = "sign_tx_pq_strict";
    const DEFAULT_FEE_RATE = 1024;
    const TX_OVERHEAD = 10;
    /** Worst-case vbytes for a PQ AuthScript input (auth type + ~2421B sig + ~1313B pubkey). */
    const PQ_INPUT_VBYTES = 977;
    const DUST_THRESHOLD = 546n;
    /**
     * Throw if `sign_tx` cannot sign a prevout scriptPubKey: a strict ECDSA v3
     * program (OP_3) never, a strict PQ v2 one (OP_2) unless `strictPq` (firmware
     * with the `sign_tx_pq_strict` capability; older firmware signs every input as
     * v1, a signature the node refuses). Unknown or empty scripts pass (the device
     * checks what it can); the old check-free behaviour is kept for them.
     */
    function assertSignTxPrevoutScript(scriptPubKey, index, strictPq = false) {
        if (!scriptPubKey)
            return;
        const version = authScriptWitnessVersionOfScript(scriptPubKey);
        if (version === 3) {
            throw new Error(`Input #${index} spends a strict ECDSA witness v3 output (nq1r…); the NeuraiHW sign_tx flow signs PQ inputs only`);
        }
        if (version === 2 && !strictPq) {
            throw new Error(`Input #${index} spends a strict PQ witness v2 output (pq1z…), which this firmware signs as v1: update the NeuraiHW firmware`);
        }
    }
    function outputVbytes(script) {
        // value(8) + scriptLen varint(1 for <253) + script
        return 8 + 1 + script.length;
    }
    /**
     * Build an unsigned raw transaction spending PQ UTXOs, plus the per-input
     * metadata the device needs to sign it. Performs fee/change calculation.
     */
    function buildUnsignedPQTransaction(options) {
        const { utxos, outputs, changeAddress, feeRate = DEFAULT_FEE_RATE } = options;
        if (utxos.length === 0)
            throw new Error("No UTXOs provided");
        if (outputs.length === 0)
            throw new Error("No outputs provided");
        if (utxos.length > MAX_PQ_INPUTS) {
            throw new Error(`Too many PQ inputs (${utxos.length}); max ${MAX_PQ_INPUTS} in phase 1. Split the spend into multiple transactions.`);
        }
        if (outputs.length + 1 > MAX_OUTPUTS) {
            throw new Error(`Too many outputs (${outputs.length}); max ${MAX_OUTPUTS - 1} plus change in phase 1.`);
        }
        // The builder takes both PQ families; signPqRawTransaction checks the device can sign v2.
        utxos.forEach((utxo, index) => assertSignTxPrevoutScript(utxo.scriptPubKey, index, true));
        const tx = new Transaction();
        tx.version = options.version ?? 2;
        if (tx.version === 3) {
            throw new Error("Transaction version 3 (NIP-014 reference inputs) is not supported");
        }
        for (const utxo of utxos) {
            tx.addInput(bufferExports.Buffer.from(utxo.txid, "hex").reverse(), utxo.vout, 0xffffffff);
        }
        const outputScripts = outputs.map((o) => encodeDestinationScript(o.address));
        let outputsVbytes = 0;
        for (let i = 0; i < outputs.length; i += 1) {
            tx.addOutput(outputScripts[i], toRawAmount(outputs[i].value, "output.value"));
            outputsVbytes += outputVbytes(outputScripts[i]);
        }
        const inputAmounts = utxos.map(u => {
            toRawAmount(u.satoshis, "utxo.satoshis");
            // Asset quantities must never fund XNA outputs or fees. Their prevout value is zero.
            return toRawAmount(u.sighashAmount ?? u.satoshis, "prevout amount");
        });
        const totalInputValue = toRawAmount(inputAmounts.reduce((sum, value) => sum + value, 0n), "total inputs");
        const totalOutputValue = toRawAmount(outputs.reduce((sum, o) => sum + toRawAmount(o.value, "output.value"), 0n), "total outputs");
        const changeScript = encodeDestinationScript(changeAddress);
        const estimatedSize = TX_OVERHEAD +
            utxos.length * PQ_INPUT_VBYTES +
            outputsVbytes +
            outputVbytes(changeScript);
        const fee = estimateFee(estimatedSize, feeRate);
        const change = totalInputValue - totalOutputValue - fee;
        if (change < 0n) {
            throw new Error(`Insufficient funds: inputs=${totalInputValue}, outputs=${totalOutputValue}, fee=${fee}`);
        }
        if (change >= DUST_THRESHOLD) {
            tx.addOutput(changeScript, change);
        }
        const inputs = utxos.map((utxo, index) => ({
            index,
            amount: rawAmountForDevice(inputAmounts[index]),
            script_pub_key: utxo.scriptPubKey,
        }));
        return { rawTxHex: tx.toHex(), inputs };
    }
    /**
     * Extract and decode the AuthScript witness stack of a signed PQ input:
     *   [authType] [sig||hashType] [0x05||pubkey] [witnessScript]
     * (the same layout for generic v1 and strict PQ v2 inputs).
     */
    function extractPQWitness(signedTxHex, inputIndex = 0) {
        const tx = Transaction.fromHex(signedTxHex);
        const w = tx.ins[inputIndex]?.witness;
        if (!w || w.length < 4) {
            throw new Error(`Input #${inputIndex} has no AuthScript witness`);
        }
        const sigWithType = bufferExports.Buffer.from(w[1]);
        const serPub = bufferExports.Buffer.from(w[2]);
        return {
            authType: w[0][0],
            signature: bufferExports.Buffer.from(sigWithType.subarray(0, sigWithType.length - 1)),
            hashType: sigWithType[sigWithType.length - 1],
            pubkey: bufferExports.Buffer.from(serPub.subarray(1)), // strip 0x05 prefix
            witnessScript: bufferExports.Buffer.from(w[3]),
        };
    }
    /**
     * Parse the fully-signed transaction the device returns and compute its id.
     * The device is authoritative over the signed bytes (WYSIWYS); the host parses
     * to validate and to surface the txid.
     */
    function parseSignedPQTransaction(signedTxHex) {
        const tx = Transaction.fromHex(signedTxHex);
        return { txHex: signedTxHex, txId: tx.getId() };
    }

    /**
     * NeuraiESP32 — Main class for interacting with a NeuraiHW hardware wallet.
     *
     * Orchestrates:
     * - USB Serial connection via Web Serial API
     * - Device info, address, and BIP32 pubkey retrieval
     * - PSBT creation, signing, and finalization
     *
     * Usage:
     * ```ts
     * const device = new NeuraiESP32();
     * await device.connect();
     * const info = await device.getInfo();
     * const { address, pubkey } = await device.getAddress();
     * const result = await device.signTransaction({ utxos, outputs, changeAddress: address });
     * console.log(result.txHex); // ready to broadcast
     * await device.disconnect();
     * ```
     */
    /** Witness version of a v1 / v2 AuthScript address, or undefined. */
    function addressWitnessVersion(address) {
        if (!address)
            return undefined;
        try {
            const decoded = decodeAddress(address);
            return decoded.type === "pq" && decoded.witnessVersion !== 3 ? decoded.witnessVersion : undefined;
        }
        catch {
            return undefined;
        }
    }
    class NeuraiESP32 {
        /**
         * @param options Pass `{ transport }` to drive the device over a custom
         * transport (e.g. React Native / Android USB). Without it, the default Web
         * Serial transport is used and `baudRate`/`filters` configure it.
         */
        constructor(options) {
            this.deviceInfo = null;
            this.pingInfo = null;
            // DePIN session capability key: cached from depinSessionBegin and attached to
            // every session-scoped command. Persist it across restarts with
            // get/setDepinSessionKey (OS keystore only, never plain prefs or logs).
            this.depinSessionKey = null;
            // Family of that session (null: unknown, e.g. a restored key). A command that
            // carries the key is answered for the session's family, whatever family it
            // names, so the key only goes with a request for that same family.
            this.depinSessionFamily = null;
            this.serial = options?.transport ?? new SerialConnection(options);
        }
        static isSupported() {
            return SerialConnection.isSupported();
        }
        get connected() {
            return this.serial.connected;
        }
        get info() {
            return this.deviceInfo;
        }
        async connect() {
            this.pingInfo = null;
            await this.serial.open();
        }
        async disconnect() {
            this.deviceInfo = null;
            this.pingInfo = null;
            await this.serial.close();
        }
        /**
         * Detect the device without prompting the owner. `ping` (alias `device_info`)
         * answers immediately, requires NO on-device confirmation and returns nothing
         * that identifies the wallet (no fingerprint, address, pubkey or network) — so
         * it is safe to poll. Use this to enumerate/handshake a NeuraiHW device; use
         * {@link getInfo} (behind on-device approval) for the actual wallet data.
         *
         * Throws on firmware too old to know `ping` (it replies `Unknown action`);
         * callers that must support such firmware can catch and fall back to `getInfo`.
         */
        async ping() {
            this.pingInfo = null;
            // `ping` replies instantly (no user approval), so a short timeout is enough.
            const response = await this.serial.sendCommand({ action: "ping" }, 5000);
            this.assertSuccess(response);
            this.pingInfo = response;
            return this.pingInfo;
        }
        /**
         * Coarse device state: `ready` (keys derived, normal commands work),
         * `locked` (encrypted seed stored, PIN not entered yet — ask the user to
         * unlock on the device) or `unconfigured` (no seed stored — {@link setupSeed}
         * or the on-device wizard applies). Safe to poll; never prompts on the device.
         *
         * Current firmware answers `ping` in every state, so the state comes from a
         * second, gated command that never prompts: `depin_session_status` without a
         * key, which reveals nothing and changes nothing. Firmware that gated `ping`
         * itself is classified from the `ping` error. Firmware that does not know the
         * probe has already passed the gate when it answers `Unknown action`, so it is
         * `ready`.
         */
        async getDeviceState() {
            const pong = await this.serial.sendCommand({ action: "ping" }, 5000);
            if (pong.status === "error")
                return this.gateState(pong);
            const probe = await this.serial.sendCommand({ action: "depin_session_status", session_key: "" }, 5000);
            if (probe.status !== "error")
                return "ready";
            if (/^unknown action$/i.test(probe.message ?? ""))
                return "ready";
            return this.gateState(probe);
        }
        gateState(response) {
            const message = (response.message ?? "").toLowerCase();
            if (message.includes("locked"))
                return "locked";
            if (message.includes("not configured"))
                return "unconfigured";
            throw new Error(`Device error: ${response.message}`);
        }
        /**
         * Provision an UNCONFIGURED device with a host-held mnemonic (`setup_seed`).
         *
         * The firmware only accepts this while **no encrypted seed is stored** (first
         * boot, dev-fallback mode, or after a wipe + reboot); on a configured device
         * it errors without prompting. The owner must physically approve a summary on
         * the device (word count + network + key type — the words are NEVER shown)
         * within 60 s, and then creates the PIN **on the device**: the PIN never
         * travels over USB. The seed transits the host and the USB link in plaintext
         * by design (this host generated it) — on-device entry remains the more
         * private path.
         *
         * Resolves with `{ state: "pin_required" }` once the owner approves. The
         * protocol has no push events, so detect completion by polling — see
         * {@link waitUntilReady}. If the owner cancels the PIN entry afterwards, the
         * device stays unconfigured and `setupSeed` can simply be called again.
         */
        async setupSeed(options) {
            // Client-side pre-checks for fast feedback; the device re-validates
            // everything (including the BIP39 checksum) authoritatively.
            const words = options.mnemonic.trim().split(/\s+/).filter(Boolean);
            if (words.length !== 12 && words.length !== 24) {
                throw new Error("Mnemonic must be 12 or 24 words");
            }
            if (options.keyType !== "legacy" && options.keyType !== "ecdsa" && options.keyType !== "pq") {
                throw new Error("Key type must be 'legacy', 'ecdsa' or 'pq'");
            }
            if (options.keyType === "pq" && options.network !== "testnet") {
                throw new Error("PQ key type requires testnet");
            }
            if (options.keyType === "ecdsa" && options.network !== "testnet") {
                throw new Error("ECDSA key type requires testnet");
            }
            // 60 s on-device approval window + margin.
            const response = await this.serial.sendCommand({
                action: "setup_seed",
                mnemonic: words.join(" "),
                network: options.network,
                key_type: options.keyType,
            }, 70000);
            this.assertSuccess(response);
            return response;
        }
        /**
         * Poll {@link getDeviceState} until the device reports `ready` — i.e. the
         * owner finished creating the PIN after {@link setupSeed} (or unlocked the
         * device) and the keys are derived. Resolves with the final state; throws on
         * timeout.
         */
        async waitUntilReady(options) {
            const pollMs = options?.pollMs ?? 2000;
            const timeoutMs = options?.timeoutMs ?? 300000;
            const start = Date.now();
            for (;;) {
                const state = await this.getDeviceState();
                if (state === "ready")
                    return state;
                if (Date.now() - start > timeoutMs) {
                    throw new Error(`Timed out waiting for device (last state: ${state})`);
                }
                await new Promise((resolve) => setTimeout(resolve, pollMs));
            }
        }
        /**
         * Read the device's wallet info (network, key_type, master fingerprint, address,
         * pubkey). As of the consent-model firmware this REQUIRES on-device approval and
         * the device waits up to 30 s for it, so the timeout must accommodate that wait —
         * do not use `getInfo` merely to detect the device; use {@link ping} for that.
         */
        async getInfo() {
            const response = await this.serial.sendCommand({ action: "info" }, 35000);
            this.assertSuccess(response);
            const info = response;
            // Firmware built against uNeurai < 0.2.0 reports its AuthScript v1 address
            // as nq1p… / tnq1p…, which the node rejects; re-encode it as nc1p… /
            // tnc1p… (same scriptPubKey) so it can be used as a change address.
            if (typeof info.address === "string") {
                info.address = normalizeDeviceAuthScriptAddress(info.address);
            }
            this.deviceInfo = info;
            return this.deviceInfo;
        }
        /**
         * Retrieve the device's address (requires physical confirmation).
         *
         * The device exposes only the public key of its single address; this method
         * derives the corresponding Neurai address from that pubkey + the device mode
         * (legacy P2PKH, strict ECDSA witness v3 or PQ AuthScript) and fills it in,
         * so consumers always get a ready-to-use `address`. See
         * docs/pq-protocol-design.md §3.
         *
         * ECDSA mode: the address is the strict witness v3 form (`nq1r…` /
         * `tnq1r…`) of the m/84' key; `commitment` and `authDescriptor` are filled
         * in, and an address the device reports must match its pubkey.
         *
         * PQ mode: the firmware sends `auth_type` / `witness_script` (snake_case);
         * they are read into `authType` / `witnessScript` (camelCase is accepted
         * too). Current firmware reports `witness_version: 2`: the address is the
         * strict PQ v2 form (`pq1z…` / `tpq1z…`), the PQ wallet address of the
         * node. Firmware up to 0.2.7 reports no version and the generic AuthScript
         * v1 form (`nc1p…` / `tnc1p…`) of the same key. Without a reported version
         * it is taken from the reported address, and v1 otherwise. The address must
         * match the public key.
         */
        async getAddress() {
            const response = await this.serial.sendCommand({ action: "get_address" }, 35000);
            this.assertSuccess(response);
            const res = response;
            const keyType = res.type ??
                (res.path?.startsWith("m_pq")
                    ? "pq"
                    : res.path?.startsWith("m/84'")
                        ? "ecdsa"
                        : this.deviceInfo?.key_type ?? "legacy");
            const network = this.networkAxis(res.path);
            res.type = keyType;
            if (keyType === "pq") {
                const witnessScript = res.witnessScript ?? res.witness_script ?? DEFAULT_WITNESS_SCRIPT_HEX;
                const authType = res.authType ?? res.auth_type ?? 1;
                const reportedAddress = res.address ? normalizeDeviceAuthScriptAddress(res.address) : undefined;
                const reportedVersion = res.witnessVersion ?? res.witness_version ?? addressWitnessVersion(reportedAddress) ?? 1;
                if (authType !== 1) {
                    throw new Error(`Unsupported PQ auth type ${authType} reported by the device`);
                }
                if (reportedVersion !== 1 && reportedVersion !== 2) {
                    throw new Error(`Unsupported PQ witness version ${reportedVersion} reported by the device`);
                }
                const witnessVersion = reportedVersion;
                res.witnessScript = witnessScript;
                res.authType = authType;
                res.witnessVersion = witnessVersion;
                res.commitment = pqCommitment(res.pubkey, witnessScript, witnessVersion).toString("hex");
                res.authDescriptor = pqAuthDescriptor(res.pubkey).toString("hex");
                const derived = publicKeyToAddress(res.pubkey, { network, keyType, witnessScript, witnessVersion });
                if (reportedAddress && reportedAddress !== derived) {
                    throw new Error(`The device reported ${reportedAddress}, but its public key gives ${derived}`);
                }
                res.address = derived;
            }
            else if (keyType === "ecdsa") {
                const derived = publicKeyToAddress(res.pubkey, { network, keyType });
                if (res.address && res.address !== derived) {
                    throw new Error(`The device reported ${res.address}, but its public key gives ${derived}`);
                }
                res.address = derived;
                res.commitment = ecdsaCommitment(res.pubkey).toString("hex");
                res.authDescriptor = ecdsaAuthDescriptor(res.pubkey).toString("hex");
            }
            else {
                res.address =
                    res.address || publicKeyToAddress(res.pubkey, { network, keyType });
            }
            return res;
        }
        async getBip32Pubkey() {
            const response = await this.serial.sendCommand({ action: "get_bip32_pubkey" }, 35000);
            this.assertSuccess(response);
            return response;
        }
        async signMessage(message) {
            const response = await this.serial.sendCommand({ action: "sign_message", message }, 35000);
            this.assertSuccess(response);
            return response;
        }
        // ─── DePIN messaging (RPC 6, envelope format 3) ────────────────────────────
        // The device holds a dedicated DePIN identity (BIP44 account 100') and runs
        // the pool protocol itself: it signs RPC 6 requests, verifies the pinned
        // pool's replies and opens format-3 envelopes. These calls require the device
        // unlocked and firmware advertising the capabilities checked by
        // {@link getDepinSupport}. Every call except {@link getDepinIdentity} and
        // {@link depinSignDigest} also requires a session from
        // {@link depinSessionBegin}. For the complete flow use
        // `createDepinDeviceClient`.
        /**
         * Check that the firmware implements DePIN RPC 6 with format-3 envelopes and
         * return its decrypt limit. Uses the cached `ping` reply when available.
         * Throws {@link DepinDeviceError} `UNSUPPORTED_FIRMWARE` otherwise.
         */
        async getDepinSupport() {
            const ping = this.pingInfo ?? (await this.ping());
            const capabilities = ping.capabilities ?? [];
            const missing = DEPIN_REQUIRED_CAPABILITIES.filter((c) => !capabilities.includes(c));
            const maxDecryptBytes = ping.depin_max_decrypt_bytes;
            if (missing.length > 0 ||
                ping.depin_rpc_version !== 6 ||
                ping.depin_ecies_format !== 3 ||
                !Number.isSafeInteger(maxDecryptBytes) ||
                maxDecryptBytes <= 0) {
                throw new DepinDeviceError("UNSUPPORTED_FIRMWARE", "This firmware does not implement DePIN RPC 6 with format-3 envelopes" +
                    (missing.length ? ` (missing ${missing.join(", ")})` : ""));
            }
            return { maxDecryptBytes: maxDecryptBytes };
        }
        /**
         * Open a DePIN session on a channel token pinned to one pool. Prompts the
         * owner for one physical approval showing the token, address family, pool
         * root and pool key. While active, the device signs and opens DePIN traffic
         * for that channel without per-message prompts, bounded by an idle timeout,
         * a hard cap and a per-minute rate limit.
         */
        async depinSessionBegin(options) {
            await this.getDepinSupport();
            if (!/^(02|03)[0-9a-f]{64}$/.test(options.poolPubKey)) {
                throw new DepinDeviceError("INVALID_ARGUMENT", "poolPubKey must be a compressed public key in lowercase hex");
            }
            const command = {
                action: "depin_session_begin",
                token: options.token,
                pool_pubkey: options.poolPubKey,
                pool_root: options.poolRoot,
                address_type: options.addressType ?? "legacy",
            };
            if (options.ttlMinutes !== undefined)
                command.ttl_minutes = options.ttlMinutes;
            if (options.ratePerMin !== undefined)
                command.rate_per_min = options.ratePerMin;
            // Waits on a physical approval (up to ~30 s).
            const response = await this.serial.sendCommand(command, 35000);
            this.assertSuccess(response);
            const session = response;
            if (typeof session.session_key !== "string" || !/^[0-9a-f]{32}$/.test(session.session_key)) {
                throw new DepinDeviceError("UNSUPPORTED_FIRMWARE", "The device did not return a session capability key");
            }
            this.depinSessionKey = session.session_key;
            this.depinSessionFamily = session.address_type ?? command.address_type;
            return session;
        }
        /** The capability key cached from the last {@link depinSessionBegin} (or null). */
        getDepinSessionKey() {
            return this.depinSessionKey;
        }
        /**
         * Restore a capability key saved from a previous run (e.g. from the OS
         * keystore). Pair with {@link depinSessionStatus} to confirm it is valid.
         * Pass the session's family too: without it the key goes with requests of
         * any family, and the device answers them all for the session's.
         */
        setDepinSessionKey(key, addressType) {
            this.depinSessionKey = key;
            this.depinSessionFamily = key ? (addressType ?? null) : null;
        }
        depinSessionFields() {
            if (!this.depinSessionKey) {
                throw new DepinDeviceError("SESSION_REQUIRED", "Open a DePIN session with depinSessionBegin first");
            }
            return { session_key: this.depinSessionKey };
        }
        /**
         * The session key for a request of `addressType`: none when the session is
         * of another family. The device answers a request carrying the key for the
         * session's family, so a PQ wallet asking for `strict_pq` while a Legacy
         * session is open would get the Legacy identity back.
         */
        depinSessionKeyFor(addressType) {
            if (!this.depinSessionKey)
                return null;
            if (addressType && this.depinSessionFamily && addressType !== this.depinSessionFamily)
                return null;
            return this.depinSessionKey;
        }
        /**
         * Read the device's DePIN identity: address, compressed public key, network
         * genesis and BIP44 path. Inside a session of the same family (or with no
         * family named) it returns the session's identity without prompting;
         * otherwise the owner approves the reveal of `addressType` on the device.
         */
        async getDepinIdentity(options) {
            const command = { action: "get_depin_identity" };
            const sessionKey = this.depinSessionKeyFor(options?.addressType);
            if (sessionKey)
                command.session_key = sessionKey;
            else
                command.address_type = options?.addressType ?? "legacy";
            const response = await this.serial.sendCommand(command, 35000);
            this.assertSuccess(response);
            return response;
        }
        /**
         * Ask the device to build and sign an RPC 6 request. Send the returned
         * `params` to the node as JSON-RPC with the returned `id`, then pass the
         * complete JSON-RPC response to {@link depinOpenReply}. The device keeps one
         * request in flight.
         */
        async depinPrepareRpc(request) {
            const response = await this.serial.sendCommand({ action: "depin_prepare_rpc", request, ...this.depinSessionFields() }, 35000);
            this.assertSuccess(response);
            const prepared = response;
            if (!/^[0-9a-f]{64}$/.test(prepared.id) || !Array.isArray(prepared.params)) {
                throw new DepinDeviceError("DEVICE_PROTOCOL", "The device returned a malformed prepared request");
            }
            return prepared;
        }
        /**
         * Verify and open the node's JSON-RPC response to the request prepared last.
         * The device checks the id, the pinned pool signature and the request hash
         * before returning the body.
         */
        async depinOpenReply(reply) {
            const response = await this.serial.sendCommand({ action: "depin_open_reply", reply, ...this.depinSessionFields() }, 35000);
            this.assertSuccess(response);
            return response;
        }
        /**
         * Sign a format-3 DePIN message. The host encrypts the content for the
         * recipients; the device rebuilds the digest, which binds its network genesis
         * and these header fields, and signs it. `sender` must be the session address
         * and `token` the session channel.
         */
        async depinSign(params) {
            const response = await this.serial.sendCommand({
                action: "depin_sign",
                token: params.token,
                sender: params.sender,
                timestamp: params.timestamp,
                message_type: params.messageType,
                encrypted_payload_b64: await this.depinBinaryField(params.encryptedPayloadHex),
                ...this.depinSessionFields(),
            }, 35000);
            this.assertSuccess(response);
            return response;
        }
        /**
         * Open the format-3 envelope of a received message. The header fields must
         * be the ones the sender signed; the device derives the envelope context from
         * them. Fails with `not_for_us` when this identity is not a recipient or the
         * envelope does not authenticate.
         */
        async depinDecryptPayload(params) {
            const response = await this.serial.sendCommand({
                action: "depin_decrypt_payload",
                token: params.token,
                sender: params.sender,
                timestamp: params.timestamp,
                message_type: params.messageType,
                encrypted_payload_b64: await this.depinBinaryField(params.encryptedPayloadHex),
                ...this.depinSessionFields(),
            }, 35000);
            this.assertSuccess(response);
            return response;
        }
        /**
         * Open a complete serialized DePIN message addressed to this identity on the
         * session channel. The sender signature must be verified host-side.
         */
        async depinDecrypt(messageHex) {
            const response = await this.serial.sendCommand({
                action: "depin_decrypt",
                depin_message_b64: await this.depinBinaryField(messageHex),
                ...this.depinSessionFields(),
            }, 35000);
            this.assertSuccess(response);
            return response;
        }
        /** Encode binary input as Base64 after checking the device's size limit. */
        async depinBinaryField(hex) {
            const { maxDecryptBytes } = await this.getDepinSupport();
            if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) {
                throw new DepinDeviceError("INVALID_ARGUMENT", "DePIN binary input must be non-empty lowercase hex");
            }
            if (hex.length / 2 > maxDecryptBytes) {
                throw new DepinDeviceError("INVALID_ARGUMENT", `DePIN input is ${hex.length / 2} bytes; this device accepts at most ${maxDecryptBytes}`);
            }
            return bufferExports.Buffer.from(hex, "hex").toString("base64");
        }
        /**
         * Sign a 32-byte digest with the DePIN key (account 100'). The device ALWAYS
         * asks for an explicit physical confirmation: this signature can move the
         * DePIN address's XNA. Used to spend from the DePIN address, notably the
         * pubkey-reveal transaction that lets other members encrypt to this identity.
         * The host builds the transaction, computes each input's legacy sighash and
         * assembles the P2PKH scriptSig from `signature` (append the sighash-type
         * byte) and `pubkey`. Not session-gated.
         */
        async depinSignDigest(digestHex) {
            const response = await this.serial.sendCommand({ action: "depin_sign_digest", digest: digestHex }, 35000);
            this.assertSuccess(response);
            return response;
        }
        /**
         * End the current DePIN session. Only the holder of the capability key can
         * end it; the key is forgotten locally after the device confirms.
         */
        async depinSessionEnd() {
            if (!this.depinSessionKey)
                return;
            const response = await this.serial.sendCommand({ action: "depin_session_end", session_key: this.depinSessionKey }, 10000);
            this.assertSuccess(response);
            this.depinSessionKey = null;
            this.depinSessionFamily = null;
        }
        /**
         * Ask whether the cached (or restored) capability key still names a live
         * session. Clears the cached key when the session is gone.
         */
        async depinSessionStatus() {
            const response = await this.serial.sendCommand({ action: "depin_session_status", session_key: this.depinSessionKey ?? "" }, 10000);
            this.assertSuccess(response);
            const status = response;
            if (!status.active) {
                this.depinSessionKey = null;
                this.depinSessionFamily = null;
            }
            return status;
        }
        // ─── DePIN PQ mode (RPC 7, envelope format 4) ──────────────────────────────
        // The device keeps the identity's signing key and its receive/v1 ML-KEM-768
        // reception key; the host runs the pool transport with neurai-depin-msg. For
        // the complete flow use `createDepinDevicePqIdentity`, which turns these calls
        // into an identity the SDK's PQ flows accept.
        /**
         * Check that the firmware implements the DePIN PQ mode (RPC 7, format 4,
         * ML-KEM-768) and return its decoded-input limit. Throws
         * {@link DepinDeviceError} `UNSUPPORTED_FIRMWARE` otherwise.
         */
        async getDepinPqSupport() {
            const ping = this.pingInfo ?? (await this.ping());
            const capabilities = ping.capabilities ?? [];
            const missing = DEPIN_PQ_REQUIRED_CAPABILITIES.filter((c) => !capabilities.includes(c));
            const maxDecryptBytes = ping.depin_max_decrypt_bytes;
            if (missing.length > 0 ||
                ping.depin_pq_rpc_version !== 7 ||
                ping.depin_pq_message_format !== 4 ||
                ping.depin_kem_suite !== "ML-KEM-768" ||
                !Number.isSafeInteger(maxDecryptBytes) ||
                maxDecryptBytes <= 0) {
                throw new DepinDeviceError("UNSUPPORTED_FIRMWARE", "This firmware does not implement the DePIN PQ mode (RPC 7, format 4, ML-KEM-768)" +
                    (missing.length ? ` (missing ${missing.join(", ")})` : ""));
            }
            return { maxDecryptBytes: maxDecryptBytes };
        }
        /**
         * Open a DePIN session in the PQ mode on a channel token of a pool pinned by
         * its strict PQ address. Prompts the owner for one physical approval showing
         * the token, address family, pool root and pool address. While active, the
         * device signs requests and messages and opens envelopes of that channel
         * without per-operation prompts, bounded like a classic session.
         *
         * Deriving the reception key (and the ML-DSA key for `strict_pq`) takes a
         * few seconds before the prompt appears.
         */
        async depinPqSessionBegin(options) {
            await this.getDepinPqSupport();
            if (typeof options.poolAddress !== "string" || !options.poolAddress) {
                throw new DepinDeviceError("INVALID_ARGUMENT", "poolAddress is required");
            }
            const command = {
                action: "depin_session_begin",
                mode: "pq",
                token: options.token,
                pool_root: options.poolRoot,
                pool_address: options.poolAddress,
                address_type: options.addressType ?? "legacy",
            };
            if (options.ttlMinutes !== undefined)
                command.ttl_minutes = options.ttlMinutes;
            if (options.ratePerMin !== undefined)
                command.rate_per_min = options.ratePerMin;
            // Key derivation, then a physical approval (up to ~30 s).
            const response = await this.serial.sendCommand(command, 60000);
            this.assertSuccess(response);
            const session = response;
            if (typeof session.session_key !== "string" || !/^[0-9a-f]{32}$/.test(session.session_key)) {
                throw new DepinDeviceError("UNSUPPORTED_FIRMWARE", "The device did not return a session capability key");
            }
            if (session.mode !== "pq" || typeof session.address !== "string" || !session.address) {
                throw new DepinDeviceError("UNSUPPORTED_FIRMWARE", "The device did not open a PQ-mode session");
            }
            this.depinSessionKey = session.session_key;
            this.depinSessionFamily = session.address_type ?? command.address_type;
            return session;
        }
        /**
         * Read the receive/v1 ML-KEM-768 reception key of the DePIN identity: what
         * its NKEM registration publishes and what senders encrypt to. Inside a
         * session of the same family (or with no family named) it answers for the
         * session's family without prompting; otherwise the owner approves the
         * reveal of `addressType` on the device.
         */
        async getDepinKemKey(options) {
            const sessionKey = this.depinSessionKeyFor(options?.addressType);
            // The family applies when the device no longer knows the cached session.
            const command = {
                action: "get_depin_kem_key",
                address_type: options?.addressType ?? (sessionKey ? this.depinSessionFamily : null) ?? "legacy",
            };
            if (sessionKey)
                command.session_key = sessionKey;
            const response = await this.serial.sendCommand(command, 60000);
            this.assertSuccess(response);
            const key = response;
            if (!/^[0-9a-f]{2368}$/.test(key.kem_pubkey) ||
                !/^[0-9a-f]{64}$/.test(key.kem_key_id) ||
                !/^[0-9a-f]{42}([0-9a-f]{24})?$/.test(key.dest_id) ||
                !/^[0-9a-f]{64}$/.test(key.genesis) ||
                typeof key.address !== "string" ||
                !key.address) {
                throw new DepinDeviceError("DEVICE_PROTOCOL", "The device returned a malformed reception key");
            }
            return key;
        }
        /**
         * Sign an RPC 7 request. `request` is the inner object neurai-depin-msg
         * builds (`createDepinRpcRequestPQ`, still without a signature); the device
         * rebuilds the R7 preimage from it and signs only requests of its own
         * address, the session channel and the pinned pool. A `depinsubmitmsg`
         * request travels with its message as Base64 beside it, to fit the line.
         */
        async depinPqSignRequest(params) {
            const { method } = params;
            let request = params.request;
            const command = { action: "depin_pq_sign_request", method };
            if (method === "depinsubmitmsg") {
                const args = request.args;
                if (typeof args?.message !== "string") {
                    throw new DepinDeviceError("INVALID_ARGUMENT", "A depinsubmitmsg request carries its message in args.message");
                }
                command.message_b64 = await this.depinPqBinaryField(args.message);
                request = { ...request, args: {} };
            }
            command.request = request;
            const response = await this.serial.sendCommand({ ...command, ...this.depinSessionFields() }, 35000);
            this.assertSuccess(response);
            const signed = response;
            if (typeof signed.signature !== "string" || !/^[0-9a-f]{64}$/.test(signed.request_hash)) {
                throw new DepinDeviceError("DEVICE_PROTOCOL", "The device returned a malformed request signature");
            }
            return signed;
        }
        /**
         * Sign a format-4 message. The host builds the envelope with public keys
         * only; the device checks it is well formed, derives the context and digest
         * from these header fields and signs for the session address and channel.
         */
        async depinPqSignMessage(params) {
            const response = await this.serial.sendCommand({
                action: "depin_pq_sign_message",
                token: params.token,
                sender: params.sender,
                timestamp: params.timestamp,
                message_type: params.messageType,
                encrypted_payload_b64: await this.depinPqBinaryField(params.encryptedPayloadHex),
                ...this.depinSessionFields(),
            }, 35000);
            this.assertSuccess(response);
            const signed = response;
            if (typeof signed.signature !== "string" || !/^[0-9a-f]{64}$/.test(signed.message_hash)) {
                throw new DepinDeviceError("DEVICE_PROTOCOL", "The device returned a malformed message signature");
            }
            return signed;
        }
        /**
         * Open a format-4 envelope of the session channel with the identity's
         * reception key. The header fields must be the ones the sender signed.
         * Fails with `not_for_us` without an entry for this identity and with
         * `not_authentic` when the envelope does not authenticate.
         */
        async depinPqOpen(params) {
            const response = await this.serial.sendCommand({
                action: "depin_pq_open",
                token: params.token,
                sender: params.sender,
                timestamp: params.timestamp,
                message_type: params.messageType,
                encrypted_payload_b64: await this.depinPqBinaryField(params.encryptedPayloadHex),
                ...this.depinSessionFields(),
            }, 35000);
            this.assertSuccess(response);
            return response;
        }
        /**
         * Sign the NKEM registration of the identity's reception key (Neurai
         * doc/depin-pq-mode.md §4.1). `txHex` is the unsigned transaction: one input
         * spending plain XNA of the identity's address, output 0 back to the same
         * address, output 1 the value-0 NKEM script of this device's key.
         * `prevTxHex` is the transaction that input spends. The device checks the
         * whole template and ALWAYS asks for a physical approval showing the fee.
         * Inside a live session of the same family (or with no family named) it uses
         * the session's family, otherwise `addressType`.
         */
        async depinKemRegister(params) {
            const sessionKey = this.depinSessionKeyFor(params.addressType);
            // The family applies when the device no longer knows the cached session.
            const command = {
                action: "depin_kem_register",
                tx: params.txHex,
                prev_tx: params.prevTxHex,
                address_type: params.addressType ?? (sessionKey ? this.depinSessionFamily : null) ?? "legacy",
            };
            if (sessionKey)
                command.session_key = sessionKey;
            const response = await this.serial.sendCommand(command, 70000);
            this.assertSuccess(response);
            const signed = response;
            if (typeof signed.tx !== "string" || !/^[0-9a-f]{64}$/.test(signed.txid)) {
                throw new DepinDeviceError("DEVICE_PROTOCOL", "The device returned a malformed registration");
            }
            return signed;
        }
        /** Base64 of PQ-mode binary input, after checking the device's size limit. */
        async depinPqBinaryField(hex) {
            const { maxDecryptBytes } = await this.getDepinPqSupport();
            if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) {
                throw new DepinDeviceError("INVALID_ARGUMENT", "DePIN binary input must be non-empty lowercase hex");
            }
            if (hex.length / 2 > maxDecryptBytes) {
                throw new DepinDeviceError("TOO_LARGE", `DePIN input is ${hex.length / 2} bytes; this device accepts at most ${maxDecryptBytes}`);
            }
            return bufferExports.Buffer.from(hex, "hex").toString("base64");
        }
        /**
         * Sign a PSBT on the device. What its firmware cannot sign (version-3
         * transactions, version-3 previous transactions, covenant inputs) is
         * rejected here, before the device is involved: see `assertDeviceCanSignPSBT`.
         */
        async signPsbt(psbtBase64, display) {
            assertDeviceCanSignPSBT(psbtBase64, this.pingInfo?.capabilities);
            const response = await this.serial.sendCommandFinal({
                action: "sign_psbt",
                psbt: psbtBase64,
                ...(display ? { display: normalizeSigningDisplay(display) } : {}),
            }, 120000);
            this.assertSuccess(response);
            return response;
        }
        /**
         * Unified signing entry point. Routes by the device key type (legacy P2PKH
         * and strict ECDSA witness v3 via PSBT/`sign_psbt`, or PQ ML-DSA via a raw
         * transaction/`sign_tx`).
         * `keyType` can be forced; otherwise it is taken from `info().key_type`.
         * See docs/pq-protocol-design.md.
         */
        async signTransaction(options) {
            const keyType = options.keyType ?? this.deviceInfo?.key_type ?? "legacy";
            if (keyType === "pq") {
                return this.signPqTransaction({
                    utxos: options.utxos,
                    outputs: options.outputs,
                    changeAddress: options.changeAddress,
                    feeRate: options.feeRate,
                    display: options.display,
                });
            }
            const info = this.deviceInfo;
            const network = options.network ?? this.inferNetworkType(info);
            const pubkey = options.pubkey ?? info?.pubkey;
            const masterFingerprint = options.masterFingerprint ?? info?.master_fingerprint;
            const derivationPath = options.derivationPath ?? info?.path;
            const changeAddress = options.changeAddress ?? info?.address;
            if (!pubkey) {
                throw new Error("pubkey required. Call getInfo() first or provide it explicitly.");
            }
            if (!masterFingerprint) {
                throw new Error("masterFingerprint required. Call getInfo() first or provide it explicitly.");
            }
            if (!derivationPath) {
                throw new Error("derivationPath required. Call getInfo() first or provide it explicitly.");
            }
            if (!changeAddress) {
                throw new Error("changeAddress required. Call getInfo()/getAddress() first or provide it explicitly.");
            }
            const psbtBase64 = buildPSBT({
                network,
                utxos: options.utxos,
                outputs: options.outputs,
                changeAddress,
                pubkey,
                masterFingerprint,
                derivationPath,
                feeRate: options.feeRate,
            });
            const signResponse = await this.signPsbt(psbtBase64, options.display);
            const { txHex, txId } = finalizeSignedPSBT(psbtBase64, signResponse.psbt, network);
            return {
                signedPsbtBase64: signResponse.psbt,
                txHex,
                txId,
                signedInputs: signResponse.signed_inputs,
            };
        }
        /**
         * Sign a transaction that spends from the device's PQ (AuthScript) address.
         *
         * Builds an unsigned raw transaction (PSBT cannot carry ML-DSA-44 /
         * AuthScript inputs), sends it with per-input metadata via the `sign_tx` action, and
         * returns the fully-signed transaction the device produces. The timeout window
         * resets on each `processing` heartbeat (ML-DSA signing is slow).
         * Change defaults to the device's own single address.
         */
        async signPqTransaction(options) {
            const changeAddress = options.changeAddress ?? this.deviceInfo?.address;
            if (!changeAddress) {
                throw new Error("changeAddress required. Call getAddress() first or provide it explicitly.");
            }
            const { rawTxHex, inputs } = buildUnsignedPQTransaction({
                utxos: options.utxos,
                outputs: options.outputs,
                changeAddress,
                feeRate: options.feeRate,
            });
            return this.signPqRawTransaction({
                txHex: rawTxHex,
                inputs,
                display: options.display,
            });
        }
        /**
         * Sign an already-built unsigned raw transaction via the `sign_tx` action.
         * Use this when the host has its own transaction builder (e.g. the wallet
         * already created the exact tx the user reviewed) and only needs the device's
         * PQ signatures. `inputs` carries per-input metadata: the input index, the
         * prevout `amount` (0 for asset-wrapped inputs) and optionally the prevout
         * `script_pub_key` for verification.
         *
         * Firmware with the `sign_tx_pq_strict` capability signs each input by its
         * `script_pub_key`: strict PQ v2 (`pq1z…`, the device's address) or generic
         * AuthScript v1 (`nc1p…`, the address of the same key on firmware up to
         * 0.2.7). Inputs without `script_pub_key` are signed for the device's own
         * address. Strict PQ v2 inputs are rejected before anything is sent when
         * the firmware lacks the capability (it would sign them as v1), strict ECDSA
         * v3 inputs always, and version-3 transactions too.
         */
        async signPqRawTransaction(options) {
            const hasStrictPq = options.inputs.some((input) => !!input.script_pub_key && authScriptWitnessVersionOfScript(input.script_pub_key) === 2);
            const strictPq = hasStrictPq && (await this.signsStrictPqInputs());
            options.inputs.forEach((input) => assertSignTxPrevoutScript(input.script_pub_key, input.index, strictPq));
            const txVersion = bufferExports.Buffer.from(options.txHex.slice(0, 8), "hex");
            if (txVersion.length === 4 && txVersion.readInt32LE(0) === 3) {
                throw new Error("Transaction version 3 (NIP-014 reference inputs) is not supported");
            }
            const response = await this.serial.sendCommandHeartbeat({
                action: "sign_tx",
                tx: options.txHex,
                inputs: options.inputs.map(input => ({ ...input, amount: rawAmountForDevice(input.amount) })),
                ...(options.display ? { display: normalizeSigningDisplay(options.display) } : {}),
            }, 30000, 600000);
            this.assertSuccess(response);
            const signed = response;
            if (!signed.tx) {
                throw new Error("Device did not return a signed transaction");
            }
            const { txHex, txId } = parseSignedPQTransaction(signed.tx);
            return {
                txHex,
                txId,
                signedInputs: signed.signed_inputs,
            };
        }
        /**
         * Whether the firmware signs strict PQ witness v2 (`pq1z…`) inputs with the
         * strict sighash: it advertises {@link SIGN_TX_PQ_STRICT_CAPABILITY}.
         * Firmware up to 0.2.7 signs every PQ input as generic AuthScript v1, and
         * firmware too old to know `ping` gives `false`.
         */
        async signsStrictPqInputs() {
            if (this.pingInfo?.capabilities?.includes(SIGN_TX_PQ_STRICT_CAPABILITY))
                return true;
            try {
                const ping = await this.ping();
                return (ping.capabilities ?? []).includes(SIGN_TX_PQ_STRICT_CAPABILITY);
            }
            catch {
                return false;
            }
        }
        assertSuccess(response) {
            if (response.status === "error") {
                throw new Error(`Device error: ${response.message}`);
            }
        }
        /**
         * NetworkType for the PSBT flow from the device info: "Neurai" → `xna`,
         * "NeuraiTest" → `xna-test` (Legacy P2PKH; neurai-key 5 calls them
         * `xna-legacy` / `xna-legacy-test`). A network name containing "legacy"
         * selects the coin-type-0 networks (`xna-legacy`, key-5 `xna-old-legacy`).
         */
        inferNetworkType(info) {
            if (!info) {
                return "xna";
            }
            const name = (info.network ?? "").toLowerCase();
            const derivationPath = (info.path ?? "").trim();
            if (name.includes("legacy") && name.includes("test"))
                return "xna-legacy-test";
            if (name.includes("legacy"))
                return "xna-legacy";
            if (name.includes("test"))
                return "xna-test";
            if (info.coin_type === 1 || derivationPath.includes("/1'/"))
                return "xna-test";
            return "xna";
        }
        /**
         * Resolve the public `Network` axis (mainnet/testnet), preferring the device
         * info when present and otherwise inferring from a derivation path
         * (testnet coin type is 1, e.g. ".../1'/...").
         */
        networkAxis(path) {
            const info = this.deviceInfo;
            if (info?.network) {
                return info.network.toLowerCase().includes("test") ? "testnet" : "mainnet";
            }
            if (path && /\/1'\//.test(path))
                return "testnet";
            return "mainnet";
        }
    }

    /**
     * DePIN messaging through a NeuraiHW device (RPC 6, envelope format 3).
     *
     * The device runs the pool protocol: it signs every RPC 6 request, verifies
     * the pinned pool's signed replies and opens format-3 envelopes with its
     * DePIN key. This module only transports JSON-RPC between the device and the
     * node and uses `@neuraiproject/neurai-depin-msg` 5 or 6 for the public-key
     * work: recipient checks, content encryption and sender-signature verification.
     *
     * This client speaks the classic mode. A pool in the PQ mode (RPC 7, format 4,
     * ML-KEM-768) refuses RPC 6 and the client stops with `UNSUPPORTED_POOL_MODE`;
     * for those pools use `createDepinDevicePqIdentity` with the SDK's PQ flows.
     *
     * ```ts
     * import * as sdk from "@neuraiproject/neurai-depin-msg";
     * const client = await createDepinDeviceClient({
     *   device, sdk, rpc,
     *   token: "&POOL/CHANNEL", poolRoot: "&POOL", poolPubKey: "02…",
     * });
     * await client.sendGroupMessage("hello");
     * const page = await client.receive();
     * await client.end();
     * ```
     */
    // The device reads one JSON command per serial line, at most 48 KiB.
    const MAX_DEVICE_LINE_BYTES = 48 * 1024;
    const LINE_OVERHEAD_BYTES = 256;
    const textDecoder = new TextDecoder("utf-8", { fatal: true });
    function base64ToBytes(b64) {
        if (typeof b64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
            throw new DepinDeviceError("DEVICE_PROTOCOL", "The device returned malformed Base64");
        }
        return Uint8Array.from(bufferExports.Buffer.from(b64, "base64"));
    }
    function bytesToHex(bytes) {
        let hex = "";
        for (const byte of bytes)
            hex += byte.toString(16).padStart(2, "0");
        return hex;
    }
    /** Parse JSON and refuse integers that would lose precision. */
    function parseExactJson(text) {
        return JSON.parse(text, (_key, value) => {
            if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
                throw new DepinDeviceError("POOL_ERROR", "The pool reply contains an integer beyond 2^53");
            }
            return value;
        });
    }
    function decodeBody(plaintextB64) {
        let text;
        try {
            text = textDecoder.decode(base64ToBytes(plaintextB64));
        }
        catch (cause) {
            if (cause instanceof DepinDeviceError)
                throw cause;
            throw new DepinDeviceError("POOL_ERROR", "The pool reply body is not UTF-8", { cause });
        }
        let body;
        try {
            body = parseExactJson(text);
        }
        catch (cause) {
            if (cause instanceof DepinDeviceError)
                throw cause;
            throw new DepinDeviceError("POOL_ERROR", "The pool reply body is not JSON", { cause });
        }
        const error = body?.error;
        if (error !== undefined && error !== null) {
            throw new DepinDeviceError("POOL_ERROR", `The pool rejected the request: ${JSON.stringify(error)}`);
        }
        return body;
    }
    function isObject(value) {
        return typeof value === "object" && value !== null && !Array.isArray(value);
    }
    function supports(list, version) {
        return Array.isArray(list) && list.includes(version);
    }
    /**
     * Error for a node answer that is not a result. A pool in another mode names
     * the protocol it serves (Neurai doc/depin-pq-mode.md §6.1). The hint is
     * unsigned: it only explains why the client stops and is never followed.
     */
    function nodeError(error) {
        const data = isObject(error) && isObject(error.data) ? error.data : null;
        if (data?.depin_error === "unsupported_protocol" && data.expected_protocol !== 6) {
            const mode = typeof data.mode === "string" ? data.mode : "unknown";
            return new DepinDeviceError("UNSUPPORTED_POOL_MODE", `The pool serves DePIN protocol ${String(data.expected_protocol)} (${mode} mode); ` +
                "this client speaks protocol 6; use createDepinDevicePqIdentity for a PQ-mode pool");
        }
        return new DepinDeviceError("POOL_ERROR", `The node returned an error: ${JSON.stringify(error)}`);
    }
    async function createDepinDeviceClient(options) {
        const { device, sdk, rpc, token, poolRoot, poolPubKey } = options;
        if (sdk?.DEPIN_RPC_PROTOCOL !== 6) {
            throw new DepinDeviceError("INVALID_ARGUMENT", "createDepinDeviceClient needs @neuraiproject/neurai-depin-msg 5 or 6 (RPC 6)");
        }
        if (typeof rpc !== "function") {
            throw new DepinDeviceError("INVALID_ARGUMENT", "rpc must be a JSON-RPC transport function");
        }
        const clockOffsetMs = options.clockOffsetMs ?? 0;
        const nowMs = () => Date.now() + clockOffsetMs;
        await device.depinSessionBegin({
            token,
            poolPubKey,
            poolRoot,
            addressType: options.addressType,
            ttlMinutes: options.ttlMinutes,
            ratePerMin: options.ratePerMin,
        });
        // Serialize device calls: the firmware keeps a single request in flight.
        let queue = Promise.resolve();
        const exclusive = (task) => {
            const run = queue.then(task, task);
            queue = run.catch(() => undefined);
            return run;
        };
        const call = (request) => exclusive(async () => {
            const prepared = await device.depinPrepareRpc({
                ...request,
                timestamp_ms: nowMs(),
            });
            const answer = await rpc({ jsonrpc: "1.0", id: prepared.id, method: request.method, params: prepared.params });
            if (!isObject(answer) || (answer.id !== undefined && answer.id !== prepared.id)) {
                throw new DepinDeviceError("POOL_ERROR", "The node reply does not answer the prepared request");
            }
            if (answer.error !== null && answer.error !== undefined) {
                throw nodeError(answer.error);
            }
            if (!isObject(answer.result)) {
                throw new DepinDeviceError("POOL_ERROR", "The node reply has no RPC 6 result");
            }
            // The device expects a JSON-RPC envelope with its request id. A proxy
            // drops the envelope; the id is only a correlation field, so restore it.
            const reply = { result: answer.result, error: null, id: prepared.id };
            const replyBytes = new TextEncoder().encode(JSON.stringify(reply)).length;
            if (replyBytes + LINE_OVERHEAD_BYTES > MAX_DEVICE_LINE_BYTES) {
                throw new DepinDeviceError("TOO_LARGE", `The pool reply is ${replyBytes} bytes and does not fit the device line; request fewer rows`);
            }
            const opened = await device.depinOpenReply(reply);
            return decodeBody(opened.plaintext_b64);
        });
        try {
            const support = await device.getDepinSupport();
            const id = await device.getDepinIdentity();
            const network = id.network === "xna" ? "mainnet" : "test";
            if (!/^[0-9a-f]{64}$/.test(id.genesis) || !/^(02|03)[0-9a-f]{64}$/.test(id.pubkey)) {
                throw new DepinDeviceError("DEVICE_PROTOCOL", "The device returned a malformed DePIN identity");
            }
            const identity = Object.freeze({ address: id.address, publicKey: id.pubkey, genesis: id.genesis, network });
            const info = await call({ method: "depingetmsginfo" });
            if (!isObject(info) ||
                info.protocol !== 6 ||
                !supports(info.accepted_protocols, 6) ||
                !supports(info.ecies_formats, 3) ||
                info.token !== poolRoot ||
                info.depinpoolpkey !== poolPubKey ||
                info.network !== identity.genesis ||
                !Number.isInteger(info.maxrecipients) ||
                !Number.isInteger(info.maxmessagesize)) {
                throw new DepinDeviceError("POOL_ERROR", "The pool information does not match the pinned pool or protocol");
            }
            const pool = Object.freeze({
                token,
                poolRoot,
                poolPubKey,
                maxRecipients: info.maxrecipients,
                maxMessageSize: info.maxmessagesize,
                info,
            });
            const sdkNetwork = { network, expectedNetworkHash: identity.genesis };
            const send = async (type, content, to) => {
                if (typeof content !== "string" || content.length === 0) {
                    throw new DepinDeviceError("INVALID_ARGUMENT", "Message content is required");
                }
                const maxRecipients = Math.min(pool.maxRecipients, 50);
                const directory = await call({
                    method: "depingetancestorrecipients",
                    limit: to === undefined ? maxRecipients + 1 : 10000,
                });
                const resolution = await sdk.decodeDepinRecipients(directory, {
                    ...sdkNetwork,
                    token,
                    poolRoot,
                    maxRecipients,
                    senderPubKey: identity.publicKey,
                    senderAddress: identity.address,
                    selectedAddresses: to === undefined ? undefined : [to],
                });
                const timestamp = Math.floor(nowMs() / 1000);
                const header = { ...sdkNetwork, token, senderAddress: identity.address, timestamp, messageType: type };
                const preimage = await sdk.buildDepinPreimage({
                    ...header,
                    senderPubKey: identity.publicKey,
                    recipientPubKeys: resolution.recipientPubKeys,
                    message: content,
                    maxMessageBytes: pool.maxMessageSize,
                });
                const signed = await exclusive(() => device.depinSign({
                    token,
                    sender: identity.address,
                    timestamp,
                    messageType: preimage.messageTypeByte,
                    encryptedPayloadHex: preimage.encryptedPayloadHex,
                }));
                const built = await sdk.assembleDepinMessage({ ...header, encryptedPayloadHex: preimage.encryptedPayloadHex }, signed.signature);
                const parsed = await sdk.parseDepinMessage(built.hex, sdkNetwork);
                const check = await sdk.verifyDepinReceivedMessage(parsed, { ...sdkNetwork, senderPubKey: identity.publicKey });
                if (!check.signatureValid) {
                    throw new DepinDeviceError("DEVICE_MISMATCH", "The device signature does not verify for this identity");
                }
                const submitted = sdk.decodeSubmitResult(await call({ method: "depinsubmitmsg", message_hex: built.hex }));
                if (submitted.hash !== built.messageHash) {
                    throw new DepinDeviceError("POOL_ERROR", "The pool acknowledged a different message hash");
                }
                return { hash: built.messageHash, recipientCount: preimage.recipientCount };
            };
            const receive = async (receiveOptions = {}) => {
                const limit = receiveOptions.limit ?? 2;
                if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
                    throw new DepinDeviceError("INVALID_ARGUMENT", "limit must be an integer from 1 to 1000");
                }
                const previous = receiveOptions.cursor ?? null;
                const fromTimestamp = receiveOptions.fromTimestamp ?? previous?.from_timestamp ?? 0;
                const challenge = sdk.decodeChallengeResult(await call({ method: "depinchallenge" }), "receive").challenge;
                const body = await call({
                    method: "depinreceiveseq",
                    challenge,
                    limit,
                    from_timestamp: fromTimestamp,
                    ...(previous ? { cursor: previous } : {}),
                });
                if (!isObject(body) || !isObject(body.cursor) || typeof body.has_more !== "boolean" || !Array.isArray(body.messages)) {
                    throw new DepinDeviceError("POOL_ERROR", "The receive reply has no cursor or messages");
                }
                const cursor = body.cursor;
                if (typeof cursor.stream_id !== "string" ||
                    !Number.isSafeInteger(cursor.after_seq) ||
                    (previous && (cursor.stream_id !== previous.stream_id || cursor.after_seq < previous.after_seq))) {
                    throw new DepinDeviceError("POOL_ERROR", "The receive cursor changed stream or regressed");
                }
                let lastSequence = previous?.after_seq ?? 0;
                const messages = [];
                const seen = new Set();
                for (const row of body.messages) {
                    const sequence = isObject(row) ? row.sequence : undefined;
                    if (!Number.isSafeInteger(sequence) || sequence <= lastSequence || sequence > cursor.after_seq) {
                        throw new DepinDeviceError("POOL_ERROR", "Invalid message admission sequence");
                    }
                    lastSequence = sequence;
                    if (!isObject(row) || typeof row.sender_pubkey_hex !== "string" || !row.sender_pubkey_hex) {
                        throw new DepinDeviceError("POOL_ERROR", "RPC 6 messages must include sender_pubkey_hex");
                    }
                    messages.push(await openRow(row, sequence, seen));
                }
                return {
                    messages,
                    rejected: messages.filter((m) => !m.ok).length,
                    cursor: Object.freeze({ ...cursor }),
                    hasMore: body.has_more,
                };
            };
            const openRow = async (row, sequence, seen) => {
                let payloadHex = null;
                const verified = await sdk.validateAndDecryptDepinMessage(row, {
                    ...sdkNetwork,
                    requestedToken: token,
                    // Called only after the sender signature verified; the device opens it below.
                    openPayload: (bytes) => {
                        payloadHex = bytesToHex(bytes);
                        return null;
                    },
                });
                const header = verified.message;
                const result = {
                    ok: false,
                    reason: verified.reason,
                    hash: verified.hash,
                    sender: header?.sender ?? null,
                    timestamp: header?.timestamp ?? null,
                    messageType: header?.messageType === "private" || header?.messageType === "group" ? header.messageType : null,
                    sequence,
                    content: null,
                };
                if (!verified.ok || !header || payloadHex === null) {
                    result.reason ?? (result.reason = "sender signature did not verify");
                    return result;
                }
                if (verified.hash && seen.has(verified.hash)) {
                    result.reason = "duplicate message hash in page";
                    return result;
                }
                if (verified.hash)
                    seen.add(verified.hash);
                try {
                    const opened = await exclusive(() => device.depinDecryptPayload({
                        token: header.token,
                        sender: header.sender,
                        timestamp: header.timestamp,
                        messageType: header.messageType === "private" ? 1 : 2,
                        encryptedPayloadHex: payloadHex,
                    }));
                    result.content = textDecoder.decode(base64ToBytes(opened.plaintext_b64));
                    result.ok = true;
                    result.reason = null;
                }
                catch (error) {
                    result.reason = error?.message === "Device error: not_for_us"
                        ? "not addressed to this identity, or the envelope did not authenticate"
                        : `device could not open the message: ${error?.message ?? String(error)}`;
                }
                return result;
            };
            return Object.freeze({
                identity,
                pool,
                call,
                receive,
                sendGroupMessage: (content) => send("group", content),
                sendPrivateMessage: async (recipientAddress, content) => {
                    if (typeof recipientAddress !== "string" || !recipientAddress) {
                        throw new DepinDeviceError("INVALID_ARGUMENT", "recipientAddress is required");
                    }
                    return send("private", content, recipientAddress);
                },
                end: () => exclusive(() => device.depinSessionEnd()),
            });
        }
        catch (error) {
            await device.depinSessionEnd().catch(() => undefined);
            throw error;
        }
    }

    /**
     * AuthScript sighash, matching the firmware (uNeurai `Tx::sigHashAuthScript` /
     * `Tx::sigHashAuthScriptStrict`) and the node's `SignatureHash` exactly: a
     * BIP143-style preimage with extra bytes between `locktime` and `hashType`:
     *
     * - generic AuthScript (witness v1, `nc1p…`): `… locktime || authType || hashType`
     *   with the witnessScript as scriptCode (SIGVERSION_AUTHSCRIPT);
     * - strict families (witness v2 `pq1z…`, v3 `nq1r…`):
     *   `… locktime || witnessVersion || authType || hashType` with the fixed
     *   OP_TRUE witnessScript as scriptCode (SIGVERSION_AUTHSCRIPT_STRICT).
     *
     * A signature over one form never verifies for the other.
     *
     * Pure (no secret material). Used to independently recompute the message the
     * device signed, so a host can verify the returned signature.
     * See docs/pq-protocol-design.md §1 and uNeurai Transaction.cpp.
     */
    const SIGHASH_ALL = 0x01;
    const PQ_AUTH_TYPE = 0x01;
    const ECDSA_AUTH_TYPE = 0x02;
    /** authType bound to each strict witness version (node interpreter.h). */
    const STRICT_AUTH_TYPE = { 2: PQ_AUTH_TYPE, 3: ECDSA_AUTH_TYPE };
    function hash256(data) {
        return bufferExports.Buffer.from(hash256$2(data));
    }
    function encodeVarint(n) {
        if (n < 0xfd)
            return bufferExports.Buffer.from([n]);
        if (n <= 0xffff) {
            const b = bufferExports.Buffer.alloc(3);
            b[0] = 0xfd;
            b.writeUInt16LE(n, 1);
            return b;
        }
        const b = bufferExports.Buffer.alloc(5);
        b[0] = 0xfe;
        b.writeUInt32LE(n, 1);
        return b;
    }
    /** varint(len) || bytes */
    function varSlice(bytes) {
        return bufferExports.Buffer.concat([encodeVarint(bytes.length), bytes]);
    }
    function uint32LE(n) {
        const b = bufferExports.Buffer.alloc(4);
        b.writeUInt32LE(n >>> 0, 0);
        return b;
    }
    function uint64LE(n) {
        const b = bufferExports.Buffer.alloc(8);
        b.writeBigUInt64LE(n, 0);
        return b;
    }
    /**
     * Compute the 32-byte AuthScript sighash for an input. SIGHASH_ALL only
     * (phase 1): all prevouts/sequences/outputs are committed. Witness v1 by
     * default; pass `witnessVersion: 2 | 3` (or use {@link strictAuthScriptSighash})
     * for the strict families.
     *
     * Transactions with version 3 (NIP-014 reference inputs, which also enter the
     * preimage) are not supported and throw.
     */
    function pqAuthScriptSighash(options) {
        const tx = typeof options.tx === "string"
            ? Transaction.fromHex(options.tx)
            : options.tx;
        const witnessVersion = options.witnessVersion ?? 1;
        if (witnessVersion !== 1 && witnessVersion !== 2 && witnessVersion !== 3) {
            throw new Error(`Unsupported AuthScript witness version ${witnessVersion}`);
        }
        const strict = witnessVersion !== 1;
        const witnessScriptHex = options.witnessScript ?? "51";
        const authType = options.authType ?? (strict ? STRICT_AUTH_TYPE[witnessVersion] : PQ_AUTH_TYPE);
        if (strict) {
            if (authType !== STRICT_AUTH_TYPE[witnessVersion]) {
                throw new Error(`Witness v${witnessVersion} requires authType ${STRICT_AUTH_TYPE[witnessVersion]} (got ${authType})`);
            }
            if (witnessScriptHex.toLowerCase() !== "51") {
                throw new Error(`Witness v${witnessVersion} requires the OP_TRUE witnessScript ("51")`);
            }
        }
        const witnessScript = bufferExports.Buffer.from(witnessScriptHex, "hex");
        const sighashType = options.sighashType ?? SIGHASH_ALL;
        if (sighashType !== SIGHASH_ALL) {
            throw new Error(`Only SIGHASH_ALL is supported (got ${sighashType})`);
        }
        if (tx.version === 3) {
            throw new Error("Transaction version 3 (NIP-014 reference inputs) is not supported");
        }
        const amount = toRawAmount(options.amount, "prevout amount");
        const outpointOf = (i) => {
            const b = bufferExports.Buffer.alloc(36);
            bufferExports.Buffer.from(i.hash).copy(b, 0);
            b.writeUInt32LE(i.index >>> 0, 32);
            return b;
        };
        const hashPrevouts = hash256(bufferExports.Buffer.concat(tx.ins.map(outpointOf)));
        const hashSequence = hash256(bufferExports.Buffer.concat(tx.ins.map((i) => uint32LE(i.sequence))));
        const hashOutputs = hash256(bufferExports.Buffer.concat(tx.outs.map((o) => bufferExports.Buffer.concat([uint64LE(BigInt(o.value)), varSlice(bufferExports.Buffer.from(o.script))]))));
        const input = tx.ins[options.inputIndex];
        if (!input)
            throw new Error(`No input at index ${options.inputIndex}`);
        const preimage = bufferExports.Buffer.concat([
            (() => {
                const v = bufferExports.Buffer.alloc(4);
                v.writeInt32LE(tx.version, 0);
                return v;
            })(),
            hashPrevouts,
            hashSequence,
            outpointOf(input),
            varSlice(witnessScript),
            uint64LE(amount),
            uint32LE(input.sequence),
            hashOutputs,
            uint32LE(tx.locktime),
            // Strict families: the witness version bound to authType, then authType.
            strict ? bufferExports.Buffer.from([witnessVersion, authType]) : bufferExports.Buffer.from([authType]),
            uint32LE(sighashType),
        ]);
        return hash256(preimage);
    }
    /**
     * Sighash of a strict AuthScript input (node SIGVERSION_AUTHSCRIPT_STRICT):
     * the witness-v1 preimage with scriptCode OP_TRUE and
     * `witnessVersion || authType` before the hashType. The witness spending such
     * an input is exactly `[authType, sig||hashType, pubkey, 0x51]`.
     *
     * The NeuraiHW firmware signs witness v1 only today; this is for hosts that
     * verify or build strict spends (and for future firmware).
     */
    function strictAuthScriptSighash(options) {
        return pqAuthScriptSighash({
            tx: options.tx,
            inputIndex: options.inputIndex,
            amount: options.amount,
            sighashType: options.sighashType,
            witnessVersion: options.witnessVersion,
        });
    }

    const api = {
        NeuraiESP32,
        createDepinDeviceClient,
        DepinDeviceError,
        SerialConnection,
        assertDeviceCanSignPSBT,
        buildPSBT,
        buildPSBTFromRawTransaction,
        finalizePSBT,
        finalizeSignedPSBT,
        validatePSBT,
        buildAssetTransferDisplayMetadata,
        getNetwork,
        resolveNetwork,
        fromNeuraiKeyNetwork,
        getPQNetworkParams,
        AUTHSCRIPT_FAMILIES,
        neuraiMainnet,
        neuraiTestnet,
        neuraiLegacyMainnet,
        neuraiLegacyTestnet,
        neuraiPQMainnet,
        neuraiPQTestnet,
        neuraiPQStrictMainnet,
        neuraiPQStrictTestnet,
        // Address / AuthScript helpers
        isPQAddress,
        isWitnessAddress,
        getAddressFamily,
        decodeAddress,
        encodeDestinationScript,
        publicKeyToAddress,
        pqAddressFromPublicKey,
        ecdsaAddressFromPublicKey,
        authScriptCommitment,
        pqCommitment,
        ecdsaCommitment,
        pqAuthDescriptor,
        DEFAULT_WITNESS_SCRIPT_HEX,
        // PQ raw-transaction builder
        buildUnsignedPQTransaction,
        parseSignedPQTransaction,
        extractPQWitness,
        pqAuthScriptSighash,
        strictAuthScriptSighash,
        MAX_PQ_INPUTS,
        MAX_OUTPUTS,
    };
    globalThis.NeuraiSignESP32 = api;

    return api;

})();
