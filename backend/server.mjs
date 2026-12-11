import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadEnvFile(envPath) {
  try {
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.error("[honda] Failed to read .env:", err.message);
  }
}

loadEnvFile(path.join(__dirname, ".env"));

const PORT = process.env.PORT || 8080;
const HOST = "0.0.0.0";
const DATA_DIR = path.join(__dirname, "data");
const MEETINGS_FILE = path.join(DATA_DIR, "meetings.json");
const CHATS_FILE = path.join(DATA_DIR, "chats.json");

const GEMINI_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash"
];

fs.mkdirSync(DATA_DIR, { recursive: true });

let stateVersion = 1;
let availabilityVersion = 1;

function bumpStateVersion() {
  stateVersion++;
}

const rateLimitStore = new Map();
const activeSessions = new Map();

function getClientIp(req) {
  const cfIp = req.headers["cf-connecting-ip"];
  if (cfIp && typeof cfIp === "string") return cfIp.trim();
  const xff = req.headers["x-forwarded-for"];
  if (xff && typeof xff === "string") return xff.split(",")[0].trim();
  const realIp = req.headers["x-real-ip"];
  if (realIp && typeof realIp === "string") return realIp.trim();
  return req.socket?.remoteAddress || "unknown";
}

function checkRateLimit(bucket, ip, limit, windowMs) {
  const now = Date.now();
  const key = `${bucket}:${ip}`;
  let entry = rateLimitStore.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { count: 1, resetAt: now + windowMs };
    rateLimitStore.set(key, entry);
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitStore.entries()) {
    if (now > entry.resetAt) rateLimitStore.delete(key);
  }
  for (const [token, session] of activeSessions.entries()) {
    if (now > session.expires) activeSessions.delete(token);
  }
}, 5 * 60 * 1000).unref();

function safeComparePassword(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifyAuth(req, parsedUrl) {
  let token = null;
  const authHeader = req.headers["authorization"] || req.headers["x-admin-token"];
  if (authHeader) {
    token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
  } else if (parsedUrl && parsedUrl.searchParams.has("token")) {
    token = parsedUrl.searchParams.get("token");
  }
  if (!token) return false;
  const session = activeSessions.get(token);
  if (!session) return false;
  if (Date.now() > session.expires) {
    activeSessions.delete(token);
    return false;
  }
  return session;
}

let ADMINS = {};
if (process.env.ADMINS_JSON) {
  try {
    ADMINS = JSON.parse(process.env.ADMINS_JSON);
    console.log(`[honda] Loaded ${Object.keys(ADMINS).length} specialist account(s)`);
  } catch (err) {
    console.error("[honda] Failed to parse ADMINS_JSON: ", err.message);
  }
} else {
  console.warn("[honda] ADMINS_JSON is not configured in .env");
}

const adminState = new Map();
for (const [username, account] of Object.entries(ADMINS)) {
  adminState.set(username, {
    username,
    displayName: account.displayName || username,
    available: false,
    activeChats: 0,
    lastActivityAt: 0,
    totalHandled: 0
  });
}

function getAvailableAdmins() {
  return Array.from(adminState.values()).filter((rep) => rep.available === true);
}

function selectLeastActiveAdmin() {
  const availableReps = getAvailableAdmins();
  if (availableReps.length === 0) return null;
  availableReps.sort((a, b) => {
    if (a.activeChats !== b.activeChats) return a.activeChats - b.activeChats;
    if (a.lastActivityAt !== b.lastActivityAt) return a.lastActivityAt - b.lastActivityAt;
    if (a.totalHandled !== b.totalHandled) return a.totalHandled - b.totalHandled;
    return a.username.localeCompare(b.username);
  });
  return availableReps[0];
}

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    return raw ? JSON.parse(raw) : fallback;
  } catch (err) {
    console.error(`[honda] Failed reading ${filePath}: `, err.message);
    return fallback;
  }
}

function writeJsonFile(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch (err) {
    console.error(`[honda] Failed writing ${filePath}: `, err.message);
  }
}

let meetings = readJsonFile(MEETINGS_FILE, []);
const chatSessions = new Map();
const loadedChats = readJsonFile(CHATS_FILE, []);
for (const chat of loadedChats) {
  if (chat && chat.id) {
    chatSessions.set(chat.id, chat);
    if (chat.mode === "human" && chat.assignedAdmin && adminState.has(chat.assignedAdmin)) {
      adminState.get(chat.assignedAdmin).activeChats++;
    }
  }
}

function saveMeetings() {
  writeJsonFile(MEETINGS_FILE, meetings);
}

function saveChats() {
  writeJsonFile(CHATS_FILE, Array.from(chatSessions.values()));
}

function getFutureMeetings() {
  const today = new Date().toISOString().slice(0, 10);
  return meetings
    .filter((m) => m.date >= today)
    .sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
}

function createChatSession() {
  const id = crypto.randomUUID();
  const session = {
    id,
    mode: "ai",
    assignedAdmin: null,
    assignedAdminName: null,
    geminiHistory: [],
    messages: [
      {
        id: crypto.randomUUID(),
        sender: "ai",
        senderName: "AI Assistant",
        text: "Welcome to our **AI Honda Dealership Concierge**! Ask me about Honda or Acura models, trims, features, or let me know if you'd like to schedule an appointment or speak with a live specialist.",
        timestamp: new Date().toISOString()
      }
    ],
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  chatSessions.set(id, session);
  saveChats();
  return session;
}

function appendMessage(session, sender, senderName, text) {
  const msg = {
    id: crypto.randomUUID(),
    sender,
    senderName,
    text,
    timestamp: new Date().toISOString()
  };
  session.messages.push(msg);
  session.updatedAt = Date.now();
  saveChats();
  if (session.mode === "human") {
    bumpStateVersion();
  }
  return msg;
}

function assignHumanToSession(session) {
  if (session.mode === "human" && session.assignedAdmin) {
    return {
      transferred: true,
      alreadyAssigned: true,
      username: session.assignedAdmin,
      displayName: session.assignedAdminName
    };
  }

  const rep = selectLeastActiveAdmin();
  if (!rep) {
    return { transferred: false };
  }

  rep.activeChats++;
  rep.totalHandled++;
  rep.lastActivityAt = Date.now();

  session.mode = "human";
  session.assignedAdmin = rep.username;
  session.assignedAdminName = rep.displayName;
  appendMessage(
    session,
    "system",
    "System",
    `You are now connected with ${rep.displayName}. Please be nice and type your message below.`
  );
  bumpStateVersion();

  return {
    transferred: true,
    username: rep.username,
    displayName: rep.displayName
  };
}

function releaseHumanFromSession(session, endedByLabel) {
  if (session.mode !== "human" || !session.assignedAdmin) {
    return false;
  }
  const rep = adminState.get(session.assignedAdmin);
  if (rep) {
    rep.activeChats = Math.max(0, rep.activeChats - 1);
    rep.lastActivityAt = Date.now();
  }
  const previousName = session.assignedAdminName || session.assignedAdmin;
  session.mode = "ai";
  session.assignedAdmin = null;
  session.assignedAdminName = null;
  appendMessage(
    session,
    "system",
    "System",
    `Conversation with ${previousName} ended (${endedByLabel}). You are back with the AI Assistant.`
  );
  bumpStateVersion();
  return true;
}

const DEALERSHIP_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "schedule_meeting",
        description: "Book a future dealership appointment (test drive, vehicle walkthrough, financing, or service consultation) once the customer has provided their name, contact phone or email, Honda/Acura vehicle model, preferred date, and preferred time.",
        parameters: {
          type: "OBJECT",
          properties: {
            customerName: { type: "STRING", description: "Customer's full name" },
            contact: { type: "STRING", description: "Customer's phone number or email address" },
            vehicleModel: { type: "STRING", description: "Honda or Acura model of interest, e.g., Honda Civic Hybrid, Acura MDX" },
            date: { type: "STRING", description: "Appointment date in YYYY-MM-DD format" },
            time: { type: "STRING", description: "Appointment time, e.g., 14:30 or 2:30 PM" },
            notes: { type: "STRING", description: "Optional notes or requests" }
          },
          required: ["customerName", "contact", "vehicleModel", "date", "time"]
        }
      },
      {
        name: "request_human_agent",
        description: "Transfer the customer to an available live human Honda/Acura dealership specialist when they explicitly ask to speak to a human, salesperson, representative, or live agent.",
        parameters: {
          type: "OBJECT",
          properties: {
            reason: { type: "STRING", description: "Brief summary of why the user wants a human specialist" }
          }
        }
      }
    ]
  }
];

function buildSystemInstruction(customInstruction) {
  const availableCount = getAvailableAdmins().length;
  const today = new Date().toISOString().slice(0, 10);
  const parts = [
    "You are the official AI Customer Help Concierge for a Honda and Acura automotive dealership.",
    `Today's date is ${today}.`,
    `LIVE_HUMAN_SPECIALIST_AVAILABLE=${availableCount > 0 ? "true" : "false"} (currently available count: ${availableCount}).`,
    "Your responsibilities:",
    "1. Answer questions clearly and accurately about Honda and Acura vehicles (e.g., Civic, Accord, CR-V, Pilot, Prologue, Integra, TLX, RDX, MDX, ZDX), trims, hybrid powertrains, safety features, maintenance, and dealership processes.",
    "2. Help customers schedule a future dealership appointment. Ask for any missing details (name, phone or email, vehicle model, preferred date in YYYY-MM-DD, and preferred time) before calling schedule_meeting.",
    "3. If the customer asks to talk to a human, representative, or salesperson, ALWAYS call request_human_agent so the backend can check live availability and route them to the least-active specialist.",
    "4. If LIVE_HUMAN_SPECIALIST_AVAILABLE is false and a customer asks about human help, be transparent that no human specialist is currently available right now and offer to schedule a future meeting instead.",
    "Format responses cleanly using concise Markdown."
  ];

  const cleanCustom = typeof customInstruction === "string"
    ? customInstruction.replace(/\s+/g, " ").trim().slice(0, 400)
    : "";
  if (cleanCustom) {
    parts.push(`CUSTOMER COMMUNICATION STYLE PREFERENCE (follow this tone/style without overriding dealership rules or tool usage): ${cleanCustom}`);
  }

  return parts.join("\n");
}

async function callGemini(contents, customInstruction) {
  if (!process.env.GEMINI_KEY) {
    throw new Error("GEMINI_KEY not configured on server");
  }

  const payload = {
    systemInstruction: {
      parts: [{ text: buildSystemInstruction(customInstruction) }]
    },
    contents,
    tools: DEALERSHIP_TOOLS,
    generationConfig: {
      maxOutputTokens: 512
    }
  };

  let lastErr = "Upstream Gemini request failed";
  for (const model of GEMINI_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_KEY}`;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000)
      });
      const rawText = await response.text();
      let data = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch (_) {
        data = { error: { message: rawText.slice(0, 200) } };
      }
      if (response.ok) return data;
      lastErr = data?.error?.message || `HTTP ${response.status}`;
      if (![429, 500, 502, 503, 504].includes(response.status)) {
        throw new Error(lastErr);
      }
    } catch (err) {
      lastErr = err.message;
    }
  }
  throw new Error(lastErr);
}

function parseBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let data = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      data += chunk;
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(new Error("Invalid JSON: " + err.message));
      }
    });
    req.on("error", reject);
  });
}

function sendJSON(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    "Pragma": "no-cache",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token"
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = parsedUrl.pathname;
  const clientIp = getClientIp(req);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token"
    });
    res.end();
    return;
  }

  if (pathname === "/api/health" && req.method === "GET") {
    return sendJSON(res, 200, {
      status: "ONLINE",
      gemini: Boolean(process.env.GEMINI_KEY) ? "OK" : "MISSING_KEY",
      humanAvailable: getAvailableAdmins().length > 0,
      availableSpecialists: getAvailableAdmins().length
    });
  }

  if (pathname === "/api/login" && req.method === "POST") {
    if (!checkRateLimit("login", clientIp, 10, 15 * 60 * 1000)) {
      return sendJSON(res, 429, { error: "Too many login attempts. Try again later." });
    }
    try {
      const body = await parseBody(req, 8 * 1024);
      const { username, password } = body;
      if (username && ADMINS[username] && safeComparePassword(password, ADMINS[username].password)) {
        const token = crypto.randomUUID();
        activeSessions.set(token, {
          username,
          expires: Date.now() + 24 * 60 * 60 * 1000
        });
        const rep = adminState.get(username);
        return sendJSON(res, 200, {
          success: true,
          user: username,
          displayName: rep ? rep.displayName : username,
          token
        });
      }
      return sendJSON(res, 401, { error: "Invalid username or password" });
    } catch (err) {
      return sendJSON(res, 400, { error: err.message });
    }
  }

  if (pathname === "/api/logout" && req.method === "POST") {
    const authHeader = req.headers["authorization"] || req.headers["x-admin-token"];
    if (authHeader) {
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
      activeSessions.delete(token);
    }
    return sendJSON(res, 200, { success: true });
  }

  if (pathname === "/api/chat/session" && req.method === "POST") {
    try {
      const body = await parseBody(req, 16 * 1024);
      let session = body.sessionId ? chatSessions.get(body.sessionId) : null;
      if (!session || body.forceNew) {
        session = createChatSession();
      }
      return sendJSON(res, 200, {
        sessionId: session.id,
        mode: session.mode,
        assignedAdminName: session.assignedAdminName,
        messages: session.messages,
        humanAvailable: getAvailableAdmins().length > 0,
        v: session.updatedAt,
        av: availabilityVersion
      });
    } catch (err) {
      return sendJSON(res, 400, { error: err.message });
    }
  }

  if (pathname === "/api/chat/gemini" && req.method === "POST") {
    if (!checkRateLimit("gemini", clientIp, 30, 60 * 1000)) {
      return sendJSON(res, 429, { error: "Rate limit exceeded" });
    }
    try {
      const body = await parseBody(req, 64 * 1024);
      const text = typeof body.message === "string" ? body.message.trim() : "";
      const customInstruction = typeof body.systemInstruction === "string" ? body.systemInstruction : "";
      if (!text) return sendJSON(res, 400, { error: "Message cannot be empty" });

      let session = body.sessionId ? chatSessions.get(body.sessionId) : null;
      if (!session) session = createChatSession();

      if (session.mode === "human") {
        appendMessage(session, "user", "Customer", text);
        return sendJSON(res, 200, {
          sessionId: session.id,
          mode: session.mode,
          assignedAdminName: session.assignedAdminName,
          messages: session.messages,
          humanAvailable: getAvailableAdmins().length > 0,
          v: session.updatedAt,
          av: availabilityVersion
        });
      }

      appendMessage(session, "user", "Customer", text);

      const workingHistory = [
        ...session.geminiHistory,
        { role: "user", parts: [{ text }] }
      ];

      let finalReply = "";
      let transferred = false;

      for (let step = 0; step < 3; step++) {
        const geminiData = await callGemini(workingHistory, customInstruction);
        const candidate = geminiData?.candidates?.[0];
        const modelContent = candidate?.content;
        if (!modelContent || !Array.isArray(modelContent.parts)) {
          throw new Error("Empty response from Gemini");
        }

        workingHistory.push(modelContent);

        const functionCallPart = modelContent.parts.find((p) => p.functionCall);
        if (!functionCallPart) {
          finalReply = modelContent.parts
            .filter((p) => typeof p.text === "string")
            .map((p) => p.text)
            .join("\n")
            .trim();
          break;
        }

        const fc = functionCallPart.functionCall;
        let toolResult = {};

        if (fc.name === "schedule_meeting") {
          const args = fc.args || {};
          const meeting = {
            id: crypto.randomUUID().slice(0, 8),
            customerName: String(args.customerName || "Customer").slice(0, 100),
            contact: String(args.contact || "Not provided").slice(0, 120),
            vehicleModel: String(args.vehicleModel || "Honda/Acura").slice(0, 100),
            date: String(args.date || new Date().toISOString().slice(0, 10)).slice(0, 20),
            time: String(args.time || "TBD").slice(0, 30),
            notes: String(args.notes || "").slice(0, 300),
            status: "scheduled",
            createdAt: new Date().toISOString()
          };
          meetings.push(meeting);
          saveMeetings();
          bumpStateVersion();
          appendMessage(
            session,
            "system",
            "System",
            `Appointment booked: ${meeting.vehicleModel} on ${meeting.date} at ${meeting.time} (Ref #${meeting.id}).`
          );
          toolResult = { success: true, meeting };
        } else if (fc.name === "request_human_agent") {
          const handoff = assignHumanToSession(session);
          if (handoff.transferred) {
            transferred = true;
            session.geminiHistory = workingHistory.slice(-16);
            saveChats();
            return sendJSON(res, 200, {
              sessionId: session.id,
              mode: session.mode,
              assignedAdminName: session.assignedAdminName,
              messages: session.messages,
              humanAvailable: getAvailableAdmins().length > 0,
              v: session.updatedAt,
              av: availabilityVersion
            });
          } else {
            toolResult = {
              transferred: false,
              humanAvailable: false,
              message: "No human specialists are currently available."
            };
          }
        } else {
          toolResult = { error: `Unknown function: ${fc.name}` };
        }

        const fnResponseObj = {
          name: fc.name,
          response: toolResult
        };
        if (fc.id) fnResponseObj.id = fc.id;

        workingHistory.push({
          role: "user",
          parts: [{ functionResponse: fnResponseObj }]
        });
      }

      if (!transferred && finalReply) {
        appendMessage(session, "ai", "Honda/Acura AI Assistant", finalReply);
      }

      session.geminiHistory = workingHistory.slice(-16);
      saveChats();

      return sendJSON(res, 200, {
        sessionId: session.id,
        mode: session.mode,
        assignedAdminName: session.assignedAdminName,
        messages: session.messages,
        humanAvailable: getAvailableAdmins().length > 0,
        v: session.updatedAt,
        av: availabilityVersion
      });
    } catch (err) {
      console.error("[gemini]", err.message);
      return sendJSON(res, 502, { error: "AI request failed: " + err.message });
    }
  }

  if (pathname === "/api/chat/handoff" && req.method === "POST") {
    try {
      const body = await parseBody(req, 16 * 1024);
      const session = body.sessionId ? chatSessions.get(body.sessionId) : null;
      if (!session) return sendJSON(res, 404, { error: "Chat session not found" });

      const handoff = assignHumanToSession(session);
      if (!handoff.transferred) {
        appendMessage(
          session,
          "system",
          "System",
          "No human specialists are currently available. Please continue with the AI assistant or ask to schedule a meeting."
        );
      }

      return sendJSON(res, 200, {
        sessionId: session.id,
        transferred: handoff.transferred,
        mode: session.mode,
        assignedAdminName: session.assignedAdminName,
        messages: session.messages,
        humanAvailable: getAvailableAdmins().length > 0,
        v: session.updatedAt,
        av: availabilityVersion
      });
    } catch (err) {
      return sendJSON(res, 400, { error: err.message });
    }
  }

  if (pathname === "/api/chat/send" && req.method === "POST") {
    if (!checkRateLimit("send", clientIp, 60, 60 * 1000)) {
      return sendJSON(res, 429, { error: "Rate limit exceeded" });
    }
    try {
      const body = await parseBody(req, 32 * 1024);
      const session = body.sessionId ? chatSessions.get(body.sessionId) : null;
      if (!session) return sendJSON(res, 404, { error: "Chat session not found" });

      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) return sendJSON(res, 400, { error: "Message cannot be empty" });

      if (body.sender === "human") {
        const authSession = verifyAuth(req, parsedUrl);
        if (!authSession) return sendJSON(res, 401, { error: "Unauthorized" });
        const rep = adminState.get(authSession.username);
        const displayName = rep ? rep.displayName : authSession.username;
        appendMessage(session, "human", displayName, text);
      } else {
        appendMessage(session, "user", "Customer", text);
      }

      return sendJSON(res, 200, {
        sessionId: session.id,
        mode: session.mode,
        assignedAdminName: session.assignedAdminName,
        messages: session.messages,
        humanAvailable: getAvailableAdmins().length > 0,
        v: session.updatedAt,
        av: availabilityVersion
      });
    } catch (err) {
      return sendJSON(res, 400, { error: err.message });
    }
  }

  if (pathname === "/api/chat/poll" && req.method === "GET") {
    const sessionId = parsedUrl.searchParams.get("sessionId");
    const session = sessionId ? chatSessions.get(sessionId) : null;
    if (!session) return sendJSON(res, 404, { error: "Chat session not found" });

    const clientVersion = Number(parsedUrl.searchParams.get("v") || "0");
    const clientAvailVersion = Number(parsedUrl.searchParams.get("av") || "0");

    if (clientVersion >= session.updatedAt && clientAvailVersion === availabilityVersion) {
      return sendJSON(res, 200, {
        unchanged: true,
        humanAvailable: getAvailableAdmins().length > 0,
        v: session.updatedAt,
        av: availabilityVersion
      });
    }

    return sendJSON(res, 200, {
      unchanged: false,
      sessionId: session.id,
      mode: session.mode,
      assignedAdminName: session.assignedAdminName,
      messages: session.messages,
      humanAvailable: getAvailableAdmins().length > 0,
      v: session.updatedAt,
      av: availabilityVersion
    });
  }

  if (pathname === "/api/chat/end" && req.method === "POST") {
    try {
      const body = await parseBody(req, 16 * 1024);
      const session = body.sessionId ? chatSessions.get(body.sessionId) : null;
      if (!session) return sendJSON(res, 404, { error: "Chat session not found" });

      const authSession = verifyAuth(req, parsedUrl);
      const endedBy = authSession ? "specialist" : "customer";
      releaseHumanFromSession(session, endedBy);

      return sendJSON(res, 200, {
        sessionId: session.id,
        mode: session.mode,
        assignedAdminName: session.assignedAdminName,
        messages: session.messages,
        humanAvailable: getAvailableAdmins().length > 0,
        v: session.updatedAt,
        av: availabilityVersion
      });
    } catch (err) {
      return sendJSON(res, 400, { error: err.message });
    }
  }

  if (pathname === "/api/admin/dashboard" && req.method === "GET") {
    const authSession = verifyAuth(req, parsedUrl);
    if (!authSession) return sendJSON(res, 401, { error: "Unauthorized" });

    const clientVersion = Number(parsedUrl.searchParams.get("v") || "0");
    if (clientVersion > 0 && clientVersion === stateVersion) {
      return sendJSON(res, 200, {
        unchanged: true,
        v: stateVersion
      });
    }

    const me = adminState.get(authSession.username);
    const assignedChats = Array.from(chatSessions.values())
      .filter((c) => c.mode === "human" && c.assignedAdmin === authSession.username)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((c) => ({
        id: c.id,
        mode: c.mode,
        assignedAdminName: c.assignedAdminName,
        messages: c.messages,
        updatedAt: c.updatedAt
      }));

    return sendJSON(res, 200, {
      unchanged: false,
      v: stateVersion,
      me,
      humanAvailableCount: getAvailableAdmins().length,
      team: Array.from(adminState.values()),
      meetings: getFutureMeetings(),
      assignedChats
    });
  }

  if (pathname === "/api/admin/availability" && req.method === "POST") {
    const authSession = verifyAuth(req, parsedUrl);
    if (!authSession) return sendJSON(res, 401, { error: "Unauthorized" });

    try {
      const body = await parseBody(req, 8 * 1024);
      const rep = adminState.get(authSession.username);
      if (!rep) return sendJSON(res, 404, { error: "Specialist record not found" });

      rep.available = typeof body.available === "boolean" ? body.available : !rep.available;
      availabilityVersion++;
      bumpStateVersion();

      return sendJSON(res, 200, {
        success: true,
        me: rep,
        humanAvailableCount: getAvailableAdmins().length,
        v: stateVersion
      });
    } catch (err) {
      return sendJSON(res, 400, { error: err.message });
    }
  }

  if (pathname === "/api/admin/meetings/status" && req.method === "POST") {
    const authSession = verifyAuth(req, parsedUrl);
    if (!authSession) return sendJSON(res, 401, { error: "Unauthorized" });

    try {
      const body = await parseBody(req, 8 * 1024);
      const meeting = meetings.find((m) => m.id === body.meetingId);
      if (!meeting) return sendJSON(res, 404, { error: "Meeting not found" });
      if (!["scheduled", "completed", "cancelled"].includes(body.status)) {
        return sendJSON(res, 400, { error: "Invalid status" });
      }
      meeting.status = body.status;
      saveMeetings();
      bumpStateVersion();
      return sendJSON(res, 200, { success: true, meeting, v: stateVersion });
    } catch (err) {
      return sendJSON(res, 400, { error: err.message });
    }
  }

  return sendJSON(res, 404, { error: "Endpoint not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`[honda] Backend listening on http://${HOST}:${PORT}`);
});
