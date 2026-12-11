const GATEWAY = "example.com";
const TOKEN_KEY = "dealership_admin_token";
const meetingForm = document.getElementById("meetingForm");
const meetingEditId = document.getElementById("meetingEditId");
const meetingCustomer = document.getElementById("meetingCustomer");
const meetingContact = document.getElementById("meetingContact");
const meetingVehicle = document.getElementById("meetingVehicle");
const meetingDate = document.getElementById("meetingDate");
const meetingTime = document.getElementById("meetingTime");
const meetingNotes = document.getElementById("meetingNotes");
const meetingSaveBtn = document.getElementById("meetingSaveBtn");
const meetingCancelEditBtn = document.getElementById("meetingCancelEditBtn");

const THEME_KEY = "dealership_theme";

function resolveApiBase(gateway) {
  if (gateway.startsWith("http://") || gateway.startsWith("https://")) {
    return gateway.replace(/\/+$/, "");
  }
  if (gateway.startsWith("localhost") || gateway.startsWith("127.0.0.1")) {
    return `http://${gateway}/honda`;
  }
  return `https://${gateway}/honda`;
}

const gatewayParam = new URLSearchParams(window.location.search).get("gateway");
const apiBase = resolveApiBase(gatewayParam || GATEWAY);

let authToken = sessionStorage.getItem(TOKEN_KEY) || "";
let pollTimer = null;
let lastDashboardVersion = 0;
let lastMeetingsSignature = "";
let activeChatCount = 0;
let isFetchingDashboard = false;

const connBadge = document.getElementById("connBadge");
const loginView = document.getElementById("loginView");
const dashboardView = document.getElementById("dashboardView");
const adminHeaderBadges = document.getElementById("adminHeaderBadges");
const adminNameBadge = document.getElementById("adminNameBadge");
const activeChatsBadge = document.getElementById("activeChatsBadge");
const loginForm = document.getElementById("loginForm");
const loginBtn = document.getElementById("loginBtn");
const usernameInput = document.getElementById("usernameInput");
const passwordInput = document.getElementById("passwordInput");
const loginError = document.getElementById("loginError");
const dashError = document.getElementById("dashError");
const availabilityBtn = document.getElementById("availabilityBtn");
const refreshBtn = document.getElementById("refreshBtn");
const logoutBtn = document.getElementById("logoutBtn");
const themeBtn = document.getElementById("themeBtn");
const chatsContainer = document.getElementById("chatsContainer");
const meetingsBody = document.getElementById("meetingsBody");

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

async function fetchBackendStatus(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error("Backend request timed out. Check server to see what’s up");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonSafe(url, options = {}, timeoutMs = 12000) {
  const res = await fetchBackendStatus(url, options, timeoutMs);
  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch (_) {
    throw new Error(`Backend HTTP ${res.status} (non-JSON response — check EC2 NGINX / home server).`);
  }
  return {
    res,
    data
  };
}

function setConnStatus(online, label) {
  connBadge.textContent = label || (online ? "Backend: Online" : "Backend: Offline");
  connBadge.className = online ? "badge human" : "badge offline";
}

function stopPolling() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function scheduleNextPoll() {
  stopPolling();
  if (!authToken || document.hidden) return;
  const intervalMs = activeChatCount > 0 ? 3000 : 8000;
  pollTimer = setTimeout(async () => {
    await fetchDashboard(false);
    scheduleNextPoll();
  }, intervalMs);
}

function showLogin(msg = "") {
  authToken = "";
  lastDashboardVersion = 0;
  lastMeetingsSignature = "";
  activeChatCount = 0;
  localStorage.removeItem(TOKEN_KEY);
  stopPolling();
  loginView.classList.remove("hidden");
  dashboardView.classList.add("hidden");
  adminHeaderBadges.classList.add("hidden");
  loginError.textContent = msg;
}

async function syncAdminPresence(online, closeActiveChats = false, keepalive = false) {
  if (!authToken) return;
  try {
    const res = await fetch(`${apiBase}/api/admin/presence`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({
        online,
        closeActiveChats
      }),
      keepalive
    });
    if (res.status === 401 && online) {
      showLogin("Session expired. Please sign in again.");
    }
  } catch (_) {}
}

async function showDashboard() {
  loginView.classList.add("hidden");
  dashboardView.classList.remove("hidden");
  adminHeaderBadges.classList.remove("hidden");
  await syncAdminPresence(true, true);
  await fetchDashboard(true);
  scheduleNextPoll();
}

function renderAvailability(me) {
  adminNameBadge.textContent = me.displayName || me.username;
  activeChatsBadge.textContent = `Active Chats: ${me.activeChats}`;
  if (me.available) {
    availabilityBtn.textContent = "Status: AVAILABLE (Click to Go Unavailable)";
    availabilityBtn.className = "available-on";
  } else {
    availabilityBtn.textContent = "Status: UNAVAILABLE (Click to Go Available)";
    availabilityBtn.className = "available-off";
  }
}

function resetMeetingForm() {
  meetingEditId.value = "";
  meetingForm.reset();
  meetingSaveBtn.textContent = "Add Meeting";
  meetingCancelEditBtn.classList.add("hidden");
}

function startEditMeeting(m) {
  meetingEditId.value = m.id;
  meetingCustomer.value = m.customerName;
  meetingContact.value = m.contact;
  meetingVehicle.value = m.vehicleModel;
  meetingDate.value = m.date;
  meetingTime.value = m.time;
  meetingNotes.value = m.notes || "";
  meetingSaveBtn.textContent = `Save #${m.id}`;
  meetingCancelEditBtn.classList.remove("hidden");
  meetingCustomer.focus();
}

function renderMeetings(meetings) {
  const sig = JSON.stringify(meetings);
  if (sig === lastMeetingsSignature) return;
  lastMeetingsSignature = sig;

  meetingsBody.innerHTML = "";
  if (!meetings.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 9;
    cell.textContent = "No future meetings scheduled.";
    row.appendChild(cell);
    meetingsBody.appendChild(row);
    return;
  }

  for (const m of meetings) {
    const row = document.createElement("tr");
    const fields = [m.id, m.date, m.time, m.customerName, m.contact, m.vehicleModel, m.notes || "-", m.status];
    for (const val of fields) {
      const td = document.createElement("td");
      td.textContent = val;
      row.appendChild(td);
    }

    const actionTd = document.createElement("td");

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "secondary";
    editBtn.textContent = "Edit";
    editBtn.style.marginRight = "6px";
    editBtn.addEventListener("click", () => startEditMeeting(m));

    const completeBtn = document.createElement("button");
    completeBtn.type = "button";
    completeBtn.textContent = "Complete";
    completeBtn.style.marginRight = "6px";
    completeBtn.addEventListener("click", () => updateMeetingStatus(m.id, "completed", completeBtn));

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "danger";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => updateMeetingStatus(m.id, "cancelled", cancelBtn));

    actionTd.appendChild(editBtn);
    actionTd.appendChild(completeBtn);
    actionTd.appendChild(cancelBtn);
    row.appendChild(actionTd);
    meetingsBody.appendChild(row);
  }
}

function createMessageElement(m) {
  const msgDiv = document.createElement("div");
  msgDiv.className = `msg ${m.sender}`;
  msgDiv.dataset.msgId = m.id;
  if (m.sender !== "system") {
    const meta = document.createElement("div");
    meta.className = "msg-meta";
    meta.textContent = m.senderName || m.sender;
    msgDiv.appendChild(meta);
  }
  const body = document.createElement("div");
  body.className = "msg-body";
  body.innerHTML = renderMarkdown(m.text);
  msgDiv.appendChild(body);
  return msgDiv;
}

function createChatCard(chat) {
  const card = document.createElement("div");
  card.className = "chat-card";
  card.dataset.chatId = chat.id;

  const title = document.createElement("h3");
  title.style.marginTop = "0";
  title.textContent = `Customer Session: ${chat.id.slice(0, 8)}`;
  card.appendChild(title);

  const box = document.createElement("div");
  box.className = "chat-box";
  card.appendChild(box);

  const form = document.createElement("form");
  form.className = "controls";

  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "Type something smart...";
  input.required = true;

  const sendBtn = document.createElement("button");
  sendBtn.type = "submit";
  sendBtn.textContent = "Send Reply";

  const endBtn = document.createElement("button");
  endBtn.type = "button";
  endBtn.className = "danger";
  endBtn.textContent = "End Conversation";
  endBtn.addEventListener("click", () => endAdminChat(chat.id, endBtn));

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    await sendAdminReply(chat.id, text, box, input, sendBtn);
    input.focus();
  });

  form.appendChild(input);
  form.appendChild(sendBtn);
  form.appendChild(endBtn);
  card.appendChild(form);
  return card;
}

function syncChats(chats) {
  activeChatCount = chats.length;

  if (!chats.length) {
    chatsContainer.innerHTML = "No active customer chats assigned to you.";
    return;
  }

  if (!chatsContainer.querySelector(".chat-card")) {
    chatsContainer.innerHTML = "";
  }

  const incomingIds = new Set(chats.map((c) => c.id));
  for (const existingCard of Array.from(chatsContainer.querySelectorAll(".chat-card"))) {
    if (!incomingIds.has(existingCard.dataset.chatId)) {
      existingCard.remove();
    }
  }

  for (const chat of chats) {
    let card = chatsContainer.querySelector(`.chat-card[data-chat-id="${CSS.escape(chat.id)}"]`);
    let isNewCard = false;
    if (!card) {
      card = createChatCard(chat);
      chatsContainer.appendChild(card);
      isNewCard = true;
    }

    const box = card.querySelector(".chat-box");
    let appended = false;

    for (const m of chat.messages) {
      if (!box.querySelector(`[data-msg-id="${CSS.escape(m.id)}"]`)) {
        box.appendChild(createMessageElement(m));
        appended = true;
      }
    }

    if (isNewCard) {
      box.scrollTop = box.scrollHeight;
    } else if (appended) {
      box.scrollTo({
        top: box.scrollHeight,
        behavior: "smooth"
      });
    }
  }
}

async function checkBackendHealth() {
  try {
    const {
      res,
      data
    } = await fetchJsonSafe(`${apiBase}/api/health`, {}, 8000);
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    setConnStatus(true, "Backend: Online");
  } catch (err) {
    setConnStatus(false, "Backend: Offline");
    if (!authToken) {
      loginError.textContent = err.message;
    }
  }
}

async function fetchDashboard(forceFull = false) {
  if (!authToken || isFetchingDashboard) return;
  isFetchingDashboard = true;
  try {
    const versionParam = forceFull ? 0 : lastDashboardVersion;
    const {
      res,
      data
    } = await fetchJsonSafe(
      `${apiBase}/api/admin/dashboard?v=${versionParam}`, {
        headers: {
          Authorization: `Bearer ${authToken}`
        }
      },
      12000
    );
    if (res.status === 401) {
      showLogin("Session expired. Please sign in again.");
      return;
    }
    if (!res.ok) throw new Error(data.error || "Dashboard fetch failed");

    setConnStatus(true, "Backend: Online");
    dashError.textContent = "";

    if (data.unchanged) {
      return;
    }

    lastDashboardVersion = data.v || 0;
    renderAvailability(data.me);
    renderMeetings(data.meetings);
    syncChats(data.assignedChats);
  } catch (err) {
    setConnStatus(false, "Backend: Offline");
    dashError.textContent = err.message;
  } finally {
    isFetchingDashboard = false;
  }
}

async function toggleAvailability() {
  dashError.textContent = "";
  availabilityBtn.disabled = true;
  try {
    const {
      res,
      data
    } = await fetchJsonSafe(
      `${apiBase}/api/admin/availability`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({})
      },
      10000
    );
    if (res.status === 401) {
      showLogin("Session expired. Please sign in again.");
      return;
    }
    if (!res.ok) throw new Error(data.error || "Failed to update availability");
    setConnStatus(true, "Backend: Online");
    renderAvailability(data.me);
    lastDashboardVersion = data.v || lastDashboardVersion;
  } catch (err) {
    setConnStatus(false, "Backend: Offline");
    dashError.textContent = err.message;
  } finally {
    availabilityBtn.disabled = false;
  }
}

async function sendAdminReply(sessionId, text, box, inputEl, sendBtn) {
  dashError.textContent = "";
  if (sendBtn) sendBtn.disabled = true;

  const tempId = `temp-human-${Date.now()}`;
  const tempEl = createMessageElement({
    id: tempId,
    sender: "human",
    senderName: adminNameBadge.textContent || "Specialist",
    text
  });
  if (box) {
    box.appendChild(tempEl);
    box.scrollTo({
      top: box.scrollHeight,
      behavior: "smooth"
    });
  }

  try {
    const {
      res,
      data
    } = await fetchJsonSafe(
      `${apiBase}/api/chat/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({
          sessionId,
          sender: "human",
          text
        })
      },
      12000
    );
    if (res.status === 401) {
      showLogin("Session expired. Please sign in again.");
      return;
    }
    if (!res.ok) throw new Error(data.error || "Failed to send reply");
    tempEl.remove();
    setConnStatus(true, "Backend: Online");
    await fetchDashboard(true);
  } catch (err) {
    tempEl.remove();
    if (inputEl && !inputEl.value) {
      inputEl.value = text;
    }
    dashError.textContent = `Send failed: ${err.message}`;
  } finally {
    if (sendBtn) sendBtn.disabled = false;
  }
}

async function endAdminChat(sessionId, btnEl) {
  if (!window.confirm("End this conversation with the customer? They will be returned to the AI assistant.")) {
    return;
  }
  dashError.textContent = "";
  if (btnEl) btnEl.disabled = true;
  try {
    const {
      res,
      data
    } = await fetchJsonSafe(
      `${apiBase}/api/chat/end`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({
          sessionId
        })
      },
      10000
    );
    if (res.status === 401) {
      showLogin("Session expired. Please sign in again.");
      return;
    }
    if (!res.ok) throw new Error(data.error || "Failed to end chat");
    await fetchDashboard(true);
  } catch (err) {
    dashError.textContent = err.message;
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function updateMeetingStatus(meetingId, status, btnEl) {
  const actionLabel = status === "completed" ? "complete" : "cancel";
  if (!window.confirm(`Warning: This will ${actionLabel} meeting #${meetingId} and permanently remove it from scheduled meetings. Continue?`)) {
    return;
  }
  dashError.textContent = "";
  if (btnEl) btnEl.disabled = true;
  try {
    const {
      res,
      data
    } = await fetchJsonSafe(
      `${apiBase}/api/admin/meetings/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({
          meetingId,
          status
        })
      },
      10000
    );
    if (res.status === 401) {
      showLogin("Session expired. Please sign in again.");
      return;
    }
    if (!res.ok) throw new Error(data.error || "Failed to update meeting");
    if (meetingEditId.value === meetingId) resetMeetingForm();
    await fetchDashboard(true);
  } catch (err) {
    dashError.textContent = err.message;
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

meetingForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  dashError.textContent = "";
  meetingSaveBtn.disabled = true;
  const editId = meetingEditId.value.trim();
  const endpoint = editId ? "/api/admin/meetings/update" : "/api/admin/meetings";
  const payload = {
    ...(editId ? {
      meetingId: editId
    } : {}),
    customerName: meetingCustomer.value.trim(),
    contact: meetingContact.value.trim(),
    vehicleModel: meetingVehicle.value.trim(),
    date: meetingDate.value,
    time: meetingTime.value.trim(),
    notes: meetingNotes.value.trim()
  };

  try {
    const {
      res,
      data
    } = await fetchJsonSafe(
      `${apiBase}${endpoint}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify(payload)
      },
      10000
    );
    if (res.status === 401) {
      showLogin("Session expired. Please sign in again.");
      return;
    }
    if (!res.ok) throw new Error(data.error || "Failed to save meeting");
    resetMeetingForm();
    await fetchDashboard(true);
  } catch (err) {
    dashError.textContent = err.message;
  } finally {
    meetingSaveBtn.disabled = false;
  }
});

meetingCancelEditBtn.addEventListener("click", resetMeetingForm);

window.addEventListener("pagehide", () => {
  if (authToken) {
    syncAdminPresence(false, true, true);
  }
});

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.textContent = "";
  loginBtn.disabled = true;
  try {
    const {
      res,
      data
    } = await fetchJsonSafe(
      `${apiBase}/api/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          username: usernameInput.value.trim(),
          password: passwordInput.value
        })
      },
      12000
    );
    if (!res.ok) throw new Error(data.error || "Login failed");
    setConnStatus(true, "Backend: Online");
    authToken = data.token;
    localStorage.setItem(TOKEN_KEY, authToken);
    passwordInput.value = "";
    await showDashboard();
  } catch (err) {
    loginError.textContent = err.message;
  } finally {
    loginBtn.disabled = false;
  }
});

logoutBtn.addEventListener("click", async () => {
  await syncAdminPresence(false, true, false);
  try {
    await fetchWithTimeout(
      `${apiBase}/api/logout`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`
        }
      },
      5000
    );
  } catch (_) {}
  showLogin();
});

(async () => {
  await checkBackendHealth();
  if (authToken) {
    showDashboard();
  } else {
    showLogin();
  }
})();
