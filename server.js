const express = require("express");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const app = express();
app.use(express.json({ limit: "10mb" }));

const PORT = process.env.PORT || 3000;
const GATEWAY_TOKEN = process.env.WA_GATEWAY_TOKEN || "";
const SESSIONS_DIR = path.join(__dirname, "sessions");

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

app.use((req, res, next) => {
  if (req.path === "/health") return next();
  if (!GATEWAY_TOKEN) return next();

  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (token !== GATEWAY_TOKEN) {
    return res.status(401).json({ ok: false, error: "غير مصرح بالوصول للبوابة." });
  }
  next();
});

const sockets = new Map();
const states = new Map();

function getSessionPath(userId) {
  const safeId = String(userId || "").replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(SESSIONS_DIR, `user_${safeId}`);
}

function cleanPhone(phone) {
  return String(phone || "").replace(/[^0-9]/g, "");
}

function toJid(phone) {
  const digits = cleanPhone(phone);
  return digits.endsWith("@s.whatsapp.net") ? digits : `${digits}@s.whatsapp.net`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function initSession(userId, phoneForPair = null) {
  const key = String(userId);
  const authDir = getSessionPath(key);
  fs.mkdirSync(authDir, { recursive: true });

  const currentState = states.get(key) || {
    status: "disconnected",
    phone: phoneForPair ? cleanPhone(phoneForPair) : "",
    pairingCode: null,
    lastError: null,
    updatedAt: new Date().toISOString()
  };

  if (phoneForPair) {
    currentState.phone = cleanPhone(phoneForPair);
  }
  currentState.status = "connecting";
  currentState.lastError = null;
  currentState.updatedAt = new Date().toISOString();
  states.set(key, currentState);

  const oldSock = sockets.get(key);
  if (oldSock) {
    try {
      oldSock.end(undefined);
    } catch (_) {}
    sockets.delete(key);
  }

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    auth: state,
    printQRInTerminal: false,
    browser: ["Chrome (Linux)", "Chrome", "120.0.0"]
  });

  sockets.set(key, sock);
  sock.ev.on("creds.update", saveCreds);

  const targetPhone = cleanPhone(phoneForPair || currentState.phone);
  if (!sock.authState.creds.registered && targetPhone) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(targetPhone);
        const formattedCode = code?.match(/.{1,4}/g)?.join("-") || code;
        states.set(key, {
          ...states.get(key),
          status: "pairing",
          phone: targetPhone,
          pairingCode: formattedCode,
          updatedAt: new Date().toISOString()
        });
      } catch (err) {
        states.set(key, {
          ...states.get(key),
          status: "error",
          lastError: err?.message || "تعذر توليد كود الربط.",
          updatedAt: new Date().toISOString()
        });
      }
    }, 1500);
  }

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;
    const prev = states.get(key) || {};

    if (connection === "open") {
      const connectedPhone = sock.user?.id ? sock.user.id.split(":")[0] : prev.phone || "";
      states.set(key, {
        status: "connected",
        phone: connectedPhone,
        pairingCode: null,
        lastError: null,
        updatedAt: new Date().toISOString()
      });
    } else if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;

      if (loggedOut) {
        fs.rmSync(authDir, { recursive: true, force: true });
        sockets.delete(key);
        states.set(key, {
          status: "disconnected",
          phone: "",
          pairingCode: null,
          lastError: "تم تسجيل الخروج من واتساب.",
          updatedAt: new Date().toISOString()
        });
      } else {
        states.set(key, {
          ...prev,
          status: "connecting",
          updatedAt: new Date().toISOString()
        });
        initSession(key, prev.phone || null).catch(() => {});
      }
    }
  });

  return sock;
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "wa-railway-gateway" });
});

app.post("/pair", async (req, res) => {
  try {
    const { userId, phone } = req.body || {};
    const cleaned = cleanPhone(phone);

    if (!userId || !cleaned || cleaned.length < 8) {
      return res.status(400).json({
        ok: false,
        error: "يجب إرسال userId ورقم هاتف صحيح بكود الدولة."
      });
    }

    await initSession(userId, cleaned);

    for (let i = 0; i < 12; i++) {
      const st = states.get(String(userId));
      if (st?.pairingCode || st?.status === "connected" || st?.status === "error") {
        break;
      }
      await sleep(500);
    }

    const st = states.get(String(userId)) || {};
    return res.json({
      ok: st.status !== "error",
      status: st.status || "connecting",
      phone: st.phone || cleaned,
      pairingCode: st.pairingCode || null,
      error: st.lastError || null
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || "خطأ أثناء بدء الربط." });
  }
});

app.get("/status/:userId", async (req, res) => {
  const key = String(req.params.userId || "");
  if (!key) {
    return res.status(400).json({ ok: false, error: "معرف المستخدم مطلوب." });
  }

  const authDir = getSessionPath(key);
  if (!sockets.has(key) && fs.existsSync(path.join(authDir, "creds.json"))) {
    initSession(key).catch(() => {});
  }

  const st = states.get(key) || {
    status: "disconnected",
    phone: "",
    pairingCode: null,
    lastError: null
  };

  return res.json({ ok: true, ...st });
});

app.post("/send", async (req, res) => {
  try {
    const { userId, numbers, message, imageUrl, delaySeconds = 4 } = req.body || {};
    const key = String(userId || "");

    if (!key || !Array.isArray(numbers) || numbers.length === 0 || (!message && !imageUrl)) {
      return res.status(400).json({
        ok: false,
        error: "بيانات الحملة غير مكتملة (userId، الأرقام، والرسالة أو الصورة)."
      });
    }

    let sock = sockets.get(key);
    const authDir = getSessionPath(key);
    if (!sock && fs.existsSync(path.join(authDir, "creds.json"))) {
      sock = await initSession(key);
      await sleep(2000);
    }

    const st = states.get(key);
    if (!sock || st?.status !== "connected") {
      return res.status(400).json({
        ok: false,
        error: "رقم الواتساب غير متصل حاليًا. اربط الرقم أولاً بكود الربط."
      });
    }

    const results = [];
    const safeDelayMs = Math.max(1, Number(delaySeconds) || 4) * 1000;

    for (let i = 0; i < numbers.length; i++) {
      const target = cleanPhone(numbers[i]);
      if (!target) continue;

      try {
        const jid = toJid(target);
        if (imageUrl) {
          await sock.sendMessage(jid, {
            image: { url: imageUrl },
            caption: message || ""
          });
        } else {
          await sock.sendMessage(jid, { text: message });
        }
        results.push({ phone: target, status: "sent" });
      } catch (sendErr) {
        results.push({
          phone: target,
          status: "failed",
          error: sendErr?.message || "فشل الإرسال"
        });
      }

      if (i < numbers.length - 1) {
        await sleep(safeDelayMs);
      }
    }

    const sentCount = results.filter((r) => r.status === "sent").length;
    return res.json({
      ok: true,
      sentCount,
      failedCount: results.length - sentCount,
      results
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || "خطأ أثناء إرسال الحملة." });
  }
});

app.listen(PORT, () => {
  console.log(`WA Railway Gateway running on port ${PORT}`);
});
