/* Gemini 4 Live voice chat — static GitHub Pages version, no build step.
 *
 * No server: the API key lives only in this browser's localStorage.
 * Voice calls open the Live WebSocket directly to Google with the key
 * as a query parameter. Typed messages go through the Live session
 * while a call is open, and through generateContent (REST, same key)
 * when no call is open. Audio in: 16 kHz PCM. Audio out: 24 kHz PCM.
 */
"use strict";

const WS_URL =
  "wss://generativelanguage.googleapis.com/ws/" +
  "google.ai.generativelanguage.v1beta.GenerativeService" +
  ".BidiGenerateContent";
const REST_BASE = "https://generativelanguage.googleapis.com/v1beta";
const SETTINGS_KEY = "gemini4live.settings.v1";
const API_KEY_STORAGE_KEY = "gemini4live.apiKey.v1";
const TEXT_MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
const LANG_NAMES = {
  "en": "英语",
  "zh-CN": "中文",
  "ja": "日语",
  "ko": "韩语",
  "es": "西班牙语",
  "fr": "法语",
  "de": "德语",
};

const $ = (id) => document.getElementById(id);
const els = {
  health: $("health"),
  apiKey: $("api-key"),
  saveKeyBtn: $("save-key-btn"),
  checkKeyBtn: $("check-key-btn"),
  clearKeyBtn: $("clear-key-btn"),
  tabChat: $("tab-chat"),
  tabTranslate: $("tab-translate"),
  voice: $("voice"),
  langField: $("lang-field"),
  targetLang: $("target-lang"),
  personaField: $("persona-field"),
  systemInstruction: $("system-instruction"),
  callBtn: $("call-btn"),
  testSoundBtn: $("test-sound-btn"),
  diag: $("diag"),
  timer: $("timer"),
  callState: $("call-state"),
  wave: $("wave"),
  transcript: $("transcript"),
  textInput: $("text-input"),
  sendBtn: $("send-btn"),
  exportBtn: $("export-btn"),
  clearBtn: $("clear-btn"),
};

let mode = "chat";
let ws = null;
let micStream = null;
let audioCtx = null; // 16 kHz capture context
let playCtx = null; // 24 kHz playback context
let processor = null;
let analyser = null;
let playQueue = []; // queued Int16Array chunks
let playing = false;
let nextPlayTime = 0;
let timerId = null;
let startedAt = null;
let waveRaf = null;
const log = []; // {role, text, time}

const settings = loadSettings();
applySettings();

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  } catch {
    return {};
  }
}
function saveSettings() {
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({
      voice: els.voice.value,
      targetLang: els.targetLang.value,
      systemInstruction: els.systemInstruction.value,
      mode,
    })
  );
}
function applySettings() {
  if (settings.voice) els.voice.value = settings.voice;
  if (settings.targetLang) els.targetLang.value = settings.targetLang;
  if (settings.systemInstruction)
    els.systemInstruction.value = settings.systemInstruction;
  if (settings.mode === "translate") setMode("translate");
}
[els.voice, els.targetLang, els.systemInstruction].forEach((el) =>
  el.addEventListener("change", saveSettings)
);

/* ---------- API key (localStorage only, never leaves the browser
   except to Google's own API endpoint) ---------- */
function getKey() {
  return (localStorage.getItem(API_KEY_STORAGE_KEY) || "").trim();
}
function refreshKeyStatus() {
  const key = getKey();
  if (key) {
    els.apiKey.value = key;
    els.health.textContent = "已填 Key · 点「开始通话」即可";
    els.health.className = "health health-ok";
  } else {
    els.apiKey.value = "";
    els.health.textContent = "请先填写 API Key";
    els.health.className = "health";
  }
}
els.saveKeyBtn.addEventListener("click", () => {
  const key = els.apiKey.value.trim();
  if (!key) {
    els.health.textContent = "Key 为空，请先粘贴你的 Gemini API Key";
    els.health.className = "health health-bad";
    return;
  }
  localStorage.setItem(API_KEY_STORAGE_KEY, key);
  refreshKeyStatus();
});
els.clearKeyBtn.addEventListener("click", () => {
  localStorage.removeItem(API_KEY_STORAGE_KEY);
  els.apiKey.value = "";
  refreshKeyStatus();
});
els.checkKeyBtn.addEventListener("click", async () => {
  const key = els.apiKey.value.trim() || getKey();
  if (!key) {
    els.health.textContent = "请先填写 API Key 再检查";
    els.health.className = "health health-bad";
    return;
  }
  localStorage.setItem(API_KEY_STORAGE_KEY, key);
  els.health.textContent = "正在检查 Key…";
  els.health.className = "health";
  try {
    const res = await fetch(
      REST_BASE + "/models/gemini-4-live?key=" + encodeURIComponent(key)
    );
    if (res.ok) {
      els.health.textContent = "Key 正常 · gemini-4-live 可达";
      els.health.className = "health health-ok";
    } else {
      const data = await res.json().catch(() => ({}));
      els.health.textContent =
        "Key 检查失败（" + res.status + "）：" +
        ((data.error && data.error.message) || "请确认 Key 是否正确");
      els.health.className = "health health-bad";
    }
  } catch (err) {
    els.health.textContent = "检查出错：" + err.message;
    els.health.className = "health health-bad";
  }
});
refreshKeyStatus();

/* ---------- mode ---------- */
function setMode(next) {
  mode = next;
  const isTranslate = next === "translate";
  els.tabChat.classList.toggle("active", !isTranslate);
  els.tabTranslate.classList.toggle("active", isTranslate);
  els.tabChat.setAttribute("aria-selected", String(!isTranslate));
  els.tabTranslate.setAttribute("aria-selected", String(isTranslate));
  els.langField.classList.toggle("hidden", !isTranslate);
  els.personaField.classList.toggle("hidden", isTranslate);
  saveSettings();
}
els.tabChat.addEventListener("click", () => setMode("chat"));
els.tabTranslate.addEventListener("click", () => setMode("translate"));

/* 通话中切换目标语言：翻译语种是在建会话时锁定的，改了就自动断开重连。 */
els.targetLang.addEventListener("change", () => {
  if (!ws || mode !== "translate") return;
  const name = els.targetLang.options[els.targetLang.selectedIndex].text;
  stopCall();
  setStatus("正在切换到" + name + "传译…");
  setTimeout(startCall, 300);
});

/* ---------- transcript ---------- */
function addBubble(role, text) {
  if (!text) return;
  const div = document.createElement("div");
  div.className = "bubble bubble-" + role;
  div.textContent = text;
  els.transcript.appendChild(div);
  els.transcript.scrollTop = els.transcript.scrollHeight;
  log.push({ role, text, time: new Date().toISOString() });
}
function setStatus(text) {
  els.callState.textContent = text;
}

/* ---------- 诊断 ---------- */
let sentChunks = 0, recvMsgs = 0, recvAudio = 0, setupOk = false, micLevel = 0, setupTimer = null, playedChunks = 0;
function updateDiag() {
  if (!els.diag) return;
  els.diag.textContent =
    "诊断：WS " + (ws ? ws.readyState : "无") +
    " · setup " + (setupOk ? "已确认" : "未确认") +
    " · 已发音频包 " + sentChunks +
    " · 收到消息 " + recvMsgs +
    " · 收到 AI 音频 " + recvAudio +
    " · 播放 " + (playCtx ? playCtx.state : "无") +
    " · 已播放 " + playedChunks +
    " · 麦克风音量 " + micLevel;
}

/* ---------- audio helpers ---------- */
/* 浏览器可能不按 16kHz 建采集 context（如给 48kHz），直接当 16kHz
   发过去声音会变尖、VAD 也认不出；先降采样到 16kHz 再发。 */
function downsampleTo16k(input) {
  const rate = audioCtx ? audioCtx.sampleRate : 16000;
  if (rate === 16000) return input;
  const ratio = rate / 16000;
  const len = Math.floor(input.length / ratio);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) out[i] = input[Math.floor(i * ratio)];
  return out;
}
function floatToPcm16(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}
function base64FromBytes(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + chunk)
    );
  }
  return btoa(binary);
}
function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function pcmBytesToAudioBuffer(bytes) {
  const data = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  const buf = playCtx.createBuffer(1, data.length, 24000);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) ch[i] = data[i] / 32768;
  return buf;
}
function playChunk(bytes) {
  playQueue.push(bytes);
  if (!playing) drainQueue();
}
function drainQueue() {
  if (!playQueue.length) {
    playing = false;
    return;
  }
  playing = true;
  const bytes = playQueue.shift();
  const buf = pcmBytesToAudioBuffer(bytes);
  const src = playCtx.createBufferSource();
  src.buffer = buf;
  src.connect(playCtx.destination);
  const when = Math.max(nextPlayTime, playCtx.currentTime);
  src.start(when);
  playedChunks++;
  nextPlayTime = when + buf.duration;
  src.onended = drainQueue;
}
function clearPlayback() {
  playQueue = [];
  playing = false;
  nextPlayTime = playCtx ? playCtx.currentTime : 0;
}

/* ---------- waveform ---------- */
function drawWave() {
  const canvas = els.wave;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#e8eef7";
  ctx.fillRect(0, 0, w, h);
  if (!analyser) {
    waveRaf = requestAnimationFrame(drawWave);
    return;
  }
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  micLevel = Math.round(Math.sqrt(sum / data.length) * 100);
  ctx.strokeStyle = "#1a73e8";
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let x = 0; x < w; x++) {
    const i = Math.floor((x / w) * data.length);
    const y = ((data[i] - 128) / 128) * (h / 2 - 4) + h / 2;
    x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();
  waveRaf = requestAnimationFrame(drawWave);
}

/* ---------- live call ---------- */
function setupMessage() {
  if (mode === "translate") {
    return {
      setup: {
        model: "models/gemini-4-live-translate",
        generationConfig: {
          responseModalities: ["AUDIO"],
          translationConfig: {
            targetLanguageCode: els.targetLang.value,
            echoTargetLanguage: false,
          },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    };
  }
  const instruction = els.systemInstruction.value.trim();
  return {
    setup: {
      model: "models/gemini-4-live",
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: els.voice.value },
          },
        },
      },
      ...(instruction
        ? { systemInstruction: { parts: [{ text: instruction }] } }
        : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
}

function startCall() {
  const key = getKey();
  if (!key) {
    setStatus("请先填写并保存 API Key");
    els.apiKey.focus();
    return;
  }
  // 必须在点击手势里创建并恢复播放用的 AudioContext，否则手机浏览器
  // 会让它一直处于 suspended，AI 的语音到了也放不出声。
  if (!playCtx) playCtx = new AudioContext({ sampleRate: 24000 });
  if (playCtx.state === "suspended") playCtx.resume().catch(() => {});
  sentChunks = 0; recvMsgs = 0; recvAudio = 0; setupOk = false; micLevel = 0; playedChunks = 0;
  updateDiag();
  els.callBtn.disabled = true;
  setStatus("正在连接…");
  connectWs(key);
}

function connectWs(key) {
  ws = new WebSocket(WS_URL + "?key=" + encodeURIComponent(key));
  ws.onopen = async () => {
    ws.send(JSON.stringify(setupMessage()));
    // 10 秒收不到 setupComplete 就明说，别让用户干等：多半是 Key 没 Live
    // 权限，或移动网络把服务器回包拦了。
    setupTimer = setTimeout(() => {
      if (!setupOk) {
        setStatus("服务器 10 秒未确认 setup：请点「检查」验 Key，或换 WiFi 再试");
      }
    }, 10000);
    try {
      await startMic();
    } catch (err) {
      setStatus("麦克风不可用：" + err.message);
      stopCall();
      return;
    }
    setStatus(mode === "translate" ? "传译中 · 请说话" : "通话中 · 请说话");
    els.callBtn.textContent = "结束通话";
    els.callBtn.disabled = false;
    startedAt = Date.now();
    timerId = setInterval(() => {
      const s = Math.floor((Date.now() - startedAt) / 1000);
      els.timer.textContent =
        String(Math.floor(s / 60)).padStart(2, "0") +
        ":" +
        String(s % 60).padStart(2, "0");
      if (s >= 14 * 60 + 30) setStatus("即将达到 15 分钟上限");
      // 手机息屏/切后台后音频通道会被挂起，麦克风就停了、模型再也不回话。
      // 每秒检查一次并唤醒。
      if (audioCtx && audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      if (playCtx && playCtx.state === "suspended") playCtx.resume().catch(() => {});
    }, 1000);
  };
  // Gemini Live 发的是二进制帧：浏览器里收到的是 Blob，直接 JSON.parse
  // 会抛错被静默丢掉——这就是之前“收到消息 0”的原因。先解成文本再解析。
  ws.onmessage = async (event) => {
    let text;
    if (typeof event.data === "string") text = event.data;
    else if (event.data instanceof Blob) text = await event.data.text();
    else if (event.data instanceof ArrayBuffer)
      text = new TextDecoder().decode(event.data);
    else return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    recvMsgs++;
    if (msg.setupComplete) {
      setupOk = true;
      if (setupTimer) { clearTimeout(setupTimer); setupTimer = null; }
      updateDiag();
      setStatus(mode === "translate" ? "传译中 · 请说话" : "通话中 · 请说话");
      return;
    }
    if (msg.error) {
      updateDiag();
      setStatus("服务器返回错误：" + (msg.error.message || JSON.stringify(msg.error)));
      return;
    }
    const content = msg.serverContent;
    if (!content) {
      updateDiag();
      return;
    }
    if (content.modelTurn && content.modelTurn.parts) {
      for (const part of content.modelTurn.parts) {
        if (part.inlineData && part.inlineData.data) {
          recvAudio++;
          if (!playCtx) playCtx = new AudioContext({ sampleRate: 24000 });
          if (playCtx.state === "suspended") playCtx.resume().catch(() => {});
          playChunk(base64ToBytes(part.inlineData.data));
          setStatus("AI 正在说话…");
        }
      }
    }
    if (content.inputTranscription && content.inputTranscription.text) {
      addBubble("user", content.inputTranscription.text);
    }
    if (content.outputTranscription && content.outputTranscription.text) {
      addBubble("ai", content.outputTranscription.text);
    }
    if (content.interrupted) clearPlayback();
    if (content.turnComplete)
      setStatus(mode === "translate" ? "传译中 · 请说话" : "通话中 · 请说话");
    updateDiag();
  };
  ws.onerror = () => {
    setStatus("连接出错：请检查 Key 与网络后重试");
    updateDiag();
  };
  ws.onclose = (event) => {
    if (els.callBtn.textContent === "结束通话") {
      stopCall();
      setStatus(
        "连接已关闭" + (event && event.code ? "（" + event.code + "）" : "") + "，请重试"
      );
    }
  };
}

async function startMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("当前浏览器不支持麦克风，请用 Chrome 打开本页");
  }
  /* 安卓 Chrome 上开回声消除会强制走通话音频通路，声音改走听筒、
     拿在手里就听不到。关掉它，让输出留在扬声器上。 */
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true },
  });
  audioCtx = new AudioContext({ sampleRate: 16000 });
  playCtx = playCtx || new AudioContext({ sampleRate: 24000 });
  // 恢复两个 context：手机上它们可能仍是 suspended，恢复了才有声音进出。
  await audioCtx.resume().catch(() => {});
  await playCtx.resume().catch(() => {});
  const source = audioCtx.createMediaStreamSource(micStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  processor = audioCtx.createScriptProcessor(4096, 1, 1);
  source.connect(processor);
  // 经过零增益节点而不是直接连 destination，避免麦克风声音从扬声器出来啸叫。
  const mute = audioCtx.createGain();
  mute.gain.value = 0;
  processor.connect(mute);
  mute.connect(audioCtx.destination);
  processor.onaudioprocess = (e) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || !setupOk) return;
    sentChunks++;
    if (sentChunks % 20 === 0) updateDiag();
    const pcm = floatToPcm16(downsampleTo16k(e.inputBuffer.getChannelData(0)));
    ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            data: base64FromBytes(new Uint8Array(pcm.buffer)),
            mimeType: "audio/pcm;rate=16000",
          },
        },
      })
    );
  };
  drawWave();
}

function stopMic() {
  if (processor) {
    processor.disconnect();
    processor.onaudioprocess = null;
    processor = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  analyser = null;
  if (waveRaf) cancelAnimationFrame(waveRaf);
  waveRaf = null;
  const ctx = els.wave.getContext("2d");
  ctx.clearRect(0, 0, els.wave.width, els.wave.height);
}

function stopCall() {
  if (setupTimer) { clearTimeout(setupTimer); setupTimer = null; }
  if (ws) {
    // 先拆掉旧连接的回调，避免它稍后触发关闭事件、误停新通话。
    ws.onclose = null;
    ws.onerror = null;
    ws.onmessage = null;
    ws.close();
    ws = null;
  }
  stopMic();
  clearPlayback();
  if (timerId) {
    clearInterval(timerId);
    timerId = null;
  }
  els.timer.textContent = "00:00";
  els.callBtn.textContent = "开始通话";
  els.callBtn.disabled = false;
  setStatus("未连接");
}

els.callBtn.addEventListener("click", () => {
  if (ws) stopCall();
  else startCall();
});

/* 从后台切回页面时，把挂起的音频通道唤醒。 */
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !ws) return;
  if (audioCtx && audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  if (playCtx && playCtx.state === "suspended") playCtx.resume().catch(() => {});
});

/* 测试声音：不打电话，先放一声提示音，确认手机能出声。 */
if (els.testSoundBtn) {
  els.testSoundBtn.addEventListener("click", () => {
    if (!playCtx) playCtx = new AudioContext({ sampleRate: 24000 });
    playCtx.resume().catch(() => {});
    const dur = 0.5;
    const buf = playCtx.createBuffer(1, playCtx.sampleRate * dur, playCtx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < ch.length; i++) {
      ch[i] = Math.sin(2 * Math.PI * 880 * (i / playCtx.sampleRate)) * 0.3;
    }
    const src = playCtx.createBufferSource();
    src.buffer = buf;
    src.connect(playCtx.destination);
    src.start();
    setStatus("已播放测试音 · 能听到说明手机出声正常，问题在通话链路");
  });
}

/* ---------- typed messages ----------
 * In a call: send as text through the Live session (no server).
 * Not in a call: generateContent over REST with the same stored key
 * (gemini-4-live itself does not support generateContent, so use the
 * text models with fallback). Translate mode asks for a translation. */
async function generateTextRest(prompt) {
  const key = getKey();
  let lastError = "";
  for (const model of TEXT_MODELS) {
    try {
      const res = await fetch(
        REST_BASE + "/models/" + model + ":generateContent?key=" +
          encodeURIComponent(key),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
          }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error((data.error && data.error.message) || res.status);
      const parts = data.candidates && data.candidates[0] &&
        data.candidates[0].content && data.candidates[0].content.parts;
      const text = (parts || []).map((p) => p.text || "").join("");
      if (text) return text;
      throw new Error("空回复");
    } catch (err) {
      lastError = err.message;
    }
  }
  throw new Error(lastError || "文字模型调用失败");
}

async function sendText(text) {
  const message = (text || els.textInput.value).trim();
  if (!message) return;
  els.textInput.value = "";
  addBubble("user", message);
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: message }] }],
          turnComplete: true,
        },
      })
    );
    return;
  }
  if (!getKey()) {
    addBubble("ai", "请先填写并保存 API Key，再打字发送。");
    return;
  }
  try {
    const prompt =
      mode === "translate"
        ? "请把下面这句话翻译成" +
          (LANG_NAMES[els.targetLang.value] || els.targetLang.value) +
          "，只输出译文，不要解释：\n" + message
        : message;
    addBubble("ai", await generateTextRest(prompt));
  } catch (err) {
    addBubble("ai", "发送失败：" + err.message);
  }
}
els.sendBtn.addEventListener("click", () => sendText());
els.textInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendText();
});
document.querySelectorAll("[data-topic]").forEach((btn) =>
  btn.addEventListener("click", () => sendText(btn.dataset.topic))
);

/* ---------- export / clear ---------- */
els.exportBtn.addEventListener("click", () => {
  if (!log.length) return;
  const text = log
    .map((m) => `[${m.time}] ${m.role === "user" ? "我" : "Gemini"}: ${m.text}`)
    .join("\n");
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "gemini-4-live-chat.txt";
  a.click();
  URL.revokeObjectURL(a.href);
});
els.clearBtn.addEventListener("click", () => {
  els.transcript.innerHTML = "";
  log.length = 0;
});
