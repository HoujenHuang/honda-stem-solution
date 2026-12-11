const GATEWAY = "example.com";
const SESSION_STORAGE_KEY = "dealership_user_session_id";
const SYSTEM_PROMPT_KEY = "dealership_system_prompt";

function resolveApiBase(gateway) {
  if (gateway.startsWith("http://") || gateway.startsWith("https://")) {
    return gateway.replace(/\/+$/, "");
  }
  if (gateway.startsWith("localhost") || gateway.startsWith("127.0.0.1")) {
    return `http://${gateway}/honda`;
  }
  return `https://${gateway}/honda`;
}

const apiBase = resolveApiBase(GATEWAY);
let sessionId = localStorage.getItem(SESSION_STORAGE_KEY) || "";
let currentMode = "ai";
let sessionReady = false;
let isSending = false;
let lastChatVersion = 0;
let lastAvailVersion = 0;
let pollTimer = null;

const chatBox = document.getElementById("chatBox");
const chatForm = document.getElementById("chatForm");
const messageInput = document.getElementById("messageInput");
const sendBtn = document.getElementById("sendBtn");
const humanBtn = document.getElementById("humanBtn");
const endHumanBtn = document.getElementById("endHumanBtn");
const newChatBtn = document.getElementById("newChatBtn");
const modeBadge = document.getElementById("modeBadge");
const availabilityBadge = document.getElementById("availabilityBadge");
const errorBox = document.getElementById("errorBox");
const tonePreset = document.getElementById("tonePreset");
const systemPromptInput = document.getElementById("systemPromptInput");

async function fetchBackendStatus(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

function initPromptControls() {
  const savedPrompt = localStorage.getItem(SYSTEM_PROMPT_KEY) || "";
  systemPromptInput.value = savedPrompt;

  const matchingOption = Array.from(tonePreset.options).find((o) => o.value === savedPrompt);
  tonePreset.value = matchingOption ? savedPrompt : "custom";

  tonePreset.addEventListener("change", () => {
    if (tonePreset.value !== "custom") {
      systemPromptInput.value = tonePreset.value;
      localStorage.setItem(SYSTEM_PROMPT_KEY, tonePreset.value);
    }
  });

  systemPromptInput.addEventListener("input", () => {
    const val = systemPromptInput.value;
    localStorage.setItem(SYSTEM_PROMPT_KEY, val);
    const match = Array.from(tonePreset.options).find((o) => o.value === val);
    tonePreset.value = match ? val : "custom";
  });
}

function setError(msg) {
  errorBox.textContent = msg || "";
}

function smoothScrollToBottom() {
  chatBox.scrollTo({
    top: chatBox.scrollHeight,
    behavior: "smooth"
  });
}

function renderStatus(mode, assignedAdminName, humanAvailable) {
  const previousMode = currentMode;
  currentMode = mode;

  if (mode === "human") {
    modeBadge.textContent = `Specialist: ${assignedAdminName || "Human Agent"}`;
    modeBadge.className = "badge human";
    humanBtn.classList.add("hidden");
    endHumanBtn.classList.remove("hidden");
  } else {
    modeBadge.textContent = "Mode: AI";
    modeBadge.className = "badge ai";
    humanBtn.classList.remove("hidden");
    endHumanBtn.classList.add("hidden");
  }

  if (humanAvailable) {
    availabilityBadge.textContent = "Humans: Online";
    availabilityBadge.className = "badge human";
  } else {
    availabilityBadge.textContent = "Humans: Offline";
    availabilityBadge.className = "badge offline";
  }

  if (previousMode !== mode && sessionReady) {
    scheduleNextPoll();
  }
}

function buildMessageElement(msg, extraClass = "") {
  const wrapper = document.createElement("div");
  wrapper.className = `msg ${msg.sender}${extraClass ? " " + extraClass : ""}`;
  wrapper.dataset.msgId = msg.id;

  if (msg.sender !== "system") {
    const meta = document.createElement("div");
    meta.className = "msg-meta";
    meta.textContent = msg.senderName || msg.sender;
    wrapper.appendChild(meta);
  }

  const body = document.createElement("div");
  body.className = "msg-body";
  body.innerHTML = renderMarkdown(msg.text);
  wrapper.appendChild(body);
  return wrapper;
}

function syncMessages(messages, forceReset = false) {
  if (forceReset) {
    chatBox.innerHTML = "";
  }

  let added = false;
  for (const m of messages) {
    if (!chatBox.querySelector(`[data-msg-id="${CSS.escape(m.id)}"]`)) {
      chatBox.appendChild(buildMessageElement(m));
      added = true;
    }
  }

  if (added) {
    smoothScrollToBottom();
  }
}

async function initSession(forceNew = false) {
  setError("");
  sessionReady = false;
  modeBadge.textContent = "Connecting...";
  modeBadge.className = "badge ai";
  try {
    const res = await fetchBackendStatus(`${apiBase}/api/chat/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        sessionId: forceNew ? "" : sessionId,
        forceNew
      })
    }, 12000);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to start chat session");
    sessionId = data.sessionId;
    lastChatVersion = data.v || 0;
    lastAvailVersion = data.av || 0;
    sessionReady = true;
    localStorage.setItem(SESSION_STORAGE_KEY, sessionId);
    renderStatus(data.mode, data.assignedAdminName, data.humanAvailable);
    syncMessages(data.messages, true);
  } catch (err) {
    const errText = err.name === "AbortError" ? "Backend request timed out (check EC2 NGINX / home server)." : err.message;
    modeBadge.textContent = "Backend: Offline";
    modeBadge.className = "badge offline";
    availabilityBadge.textContent = "Humans: Unknown";
    availabilityBadge.className = "badge offline";
    setError(`Connection error: ${errText}`);
    chatBox.innerHTML = "";
    chatBox.appendChild(
      buildMessageElement({
          id: `conn-err-${Date.now()}`,
          sender: "ai",
          senderName: "System Status",
          text: `Error connecting to backend: ${errText}. Click **New Chat** to retry once the server is online.`
        },
        "error-msg"
      )
    );
  }
}

async function sendMessage(text) {
  if (!text || isSending) return;
  if (!sessionReady) {
    await initSession(false);
    if (!sessionReady) return;
  }

  isSending = true;
  sendBtn.disabled = true;
  setError("");

  const tempUserId = `temp-user-${Date.now()}`;
  const tempUserEl = buildMessageElement({
    id: tempUserId,
    sender: "user",
    senderName: "Customer",
    text
  });
  chatBox.appendChild(tempUserEl);

  let tempAiEl = null;
  if (currentMode === "ai") {
    const tempAiId = `temp-ai-${Date.now()}`;
    tempAiEl = buildMessageElement({
        id: tempAiId,
        sender: "ai",
        senderName: "AI Assistant",
        text: "Thinking..."
      },
      "thinking"
    );
    chatBox.appendChild(tempAiEl);
  }

  smoothScrollToBottom();

  try {
    const endpoint = currentMode === "human" ? "/api/chat/send" : "/api/chat/gemini";
    const payload = currentMode === "human" ? {
      sessionId,
      sender: "user",
      text
    } : {
      sessionId,
      message: text,
      systemInstruction: systemPromptInput.value.trim().slice(0, 400)
    };

    const res = await fetchBackendStatus(`${apiBase}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    }, 20000);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Message failed");

    lastChatVersion = data.v || lastChatVersion;
    lastAvailVersion = data.av || lastAvailVersion;

    tempUserEl.remove();
    if (tempAiEl) tempAiEl.remove();

    renderStatus(data.mode, data.assignedAdminName, data.humanAvailable ?? true);
    syncMessages(data.messages);
  } catch (err) {
    const errText = err.name === "AbortError" ? "Request timed out." : err.message;
    if (tempAiEl) {
      tempAiEl.classList.remove("thinking");
      tempAiEl.classList.add("error-msg");
      const bodyEl = tempAiEl.querySelector(".msg-body");
      if (bodyEl) {
        bodyEl.innerHTML = renderMarkdown(`Error: ${errText}`);
      }
      smoothScrollToBottom();
    } else {
      setError(errText);
    }
  } finally {
    isSending = false;
    sendBtn.disabled = false;
    messageInput.focus();
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/\u0000/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatMarkdown(escapedText) {
  let out = escapedText;
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="2"target="blank"rel="noopenernoreferrer">1</a>'
  );
  out = out.replace(/\*\*([^\n*]+(?:\*[^\n*]+)*)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/__([^\n_]+)__/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "1<em>2</em>");
  out = out.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "1<em>2</em>");
  return out;
}

function renderMarkdown(rawText) {
  const placeholders = [];
  let text = escapeHtml(rawText);

  text = text.replace(/```(?:[a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_, code) => {
    const idx = placeholders.length;
    placeholders.push(`<pre><code>${code.replace(/\n$/, "")}</code></pre>`);
    return `\u0000BLOCK_${idx}\u0000`;
  });

  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = placeholders.length;
    placeholders.push(`<code>${code}</code>`);
    return `\u0000INLINE_${idx}\u0000`;
  });

  const lines = text.split(/\r?\n/);
  const htmlParts = [];
  let inUl = false;
  let inOl = false;
  let paragraphLines = [];

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      htmlParts.push(`<p>${paragraphLines.map(formatMarkdown).join("<br>")}</p>`);
      paragraphLines = [];
    }
  };

  const closeLists = () => {
    if (inUl) {
      htmlParts.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      htmlParts.push("</ol>");
      inOl = false;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const blockMatch = trimmed.match(/^\u0000BLOCK_(\d+)\u0000$/);
    if (blockMatch) {
      flushParagraph();
      closeLists();
      htmlParts.push(placeholders[Number(blockMatch[1])]);
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      closeLists();
      const level = headingMatch[1].length;
      htmlParts.push(`<h${level}>${formatMarkdown(headingMatch[2])}</h${level}>`);
      continue;
    }

    const ulMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (ulMatch) {
      flushParagraph();
      if (inOl) {
        htmlParts.push("</ol>");
        inOl = false;
      }
      if (!inUl) {
        htmlParts.push("<ul>");
        inUl = true;
      }
      htmlParts.push(`<li>${formatMarkdown(ulMatch[1])}</li>`);
      continue;
    }

    const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
    if (olMatch) {
      flushParagraph();
      if (inUl) {
        htmlParts.push("</ul>");
        inUl = false;
      }
      if (!inOl) {
        htmlParts.push("<ol>");
        inOl = true;
      }
      htmlParts.push(`<li>${formatMarkdown(olMatch[1])}</li>`);
      continue;
    }

    if (trimmed === "") {
      flushParagraph();
      closeLists();
      continue;
    }

    closeLists();
    paragraphLines.push(line);
  }

  flushParagraph();
  closeLists();

  let finalHtml = htmlParts.join("");
  finalHtml = finalHtml.replace(/\u0000(?:BLOCK|INLINE)_(\d+)\u0000/g, (_, idx) => {
    return placeholders[Number(idx)] || "";
  });

  return finalHtml;
}

async function requestHumanHandoff() {
  if (!sessionReady) return;
  setError("");
  humanBtn.disabled = true;
  try {
    const res = await fetchBackendStatus(`${apiBase}/api/chat/handoff`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        sessionId
      })
    }, 10000);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Handoff request failed");
    lastChatVersion = data.v || lastChatVersion;
    lastAvailVersion = data.av || lastAvailVersion;
    renderStatus(data.mode, data.assignedAdminName, data.humanAvailable);
    syncMessages(data.messages);
  } catch (err) {
    setError(err.message);
  } finally {
    humanBtn.disabled = false;
  }
}

async function endHumanChat() {
  if (!sessionReady) return;
  if (!window.confirm("End your chat with the human specialist and return to the AI assistant?")) {
    return;
  }
  setError("");
  try {
    const res = await fetchWithTimeout(`${apiBase}/api/chat/end`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        sessionId
      })
    }, 10000);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to end human chat");
    lastChatVersion = data.v || lastChatVersion;
    lastAvailVersion = data.av || lastAvailVersion;
    renderStatus(data.mode, data.assignedAdminName, data.humanAvailable);
    syncMessages(data.messages);
  } catch (err) {
    setError(err.message);
  }
}

async function pollUpdates() {
  if (!sessionReady || !sessionId || !apiBase || document.hidden || isSending) return;
  try {
    const url = `${apiBase}/api/chat/poll?sessionId=${encodeURIComponent(sessionId)}&v=${lastChatVersion}&av=${lastAvailVersion}`;
    const res = await fetchBackendStatus(url, {}, 8000);
    if (!res.ok) return;
    const data = await res.json();
    if (data.unchanged) {
      return;
    }
    lastChatVersion = data.v || lastChatVersion;
    lastAvailVersion = data.av || lastAvailVersion;
    renderStatus(data.mode, data.assignedAdminName, data.humanAvailable);
    syncMessages(data.messages);
  } catch (_) {}
}

function scheduleNextPoll() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!sessionReady || document.hidden) return;
  const intervalMs = currentMode === "human" ? 3500 : 45000;
  pollTimer = setTimeout(async () => {
    await pollUpdates();
    scheduleNextPoll();
  }, intervalMs);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  } else if (sessionReady) {
    pollUpdates().then(scheduleNextPoll);
  }
});

chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = messageInput.value.trim();
  if (!text) return;
  messageInput.value = "";
  sendMessage(text);
});

humanBtn.addEventListener("click", requestHumanHandoff);
endHumanBtn.addEventListener("click", endHumanChat);
newChatBtn.addEventListener("click", async () => {
  if (!window.confirm("Start a new chat? Your current conversation will be cleared.")) {
    return;
  }
  await initSession(true);
  scheduleNextPoll();
});

(async () => {
  initPromptControls();
  await initSession(false);
  scheduleNextPoll();
})();
