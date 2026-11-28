
import express from "express";
import pino from "pino";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  getContentType
} from "@whiskeysockets/baileys";

import fs from "node:fs";

const app = express();
const PORT = process.env.PORT || 3000;

const BACKEND_URL = (
  process.env.MGD_BACKEND_URL ||
  "https://mgd-arena-intelligence.onrender.com"
).replace(/\/+$/, "");

const PHONE_NUMBER = (
  process.env.WHATSAPP_PHONE_NUMBER || ""
).replace(/\D/g, "");

const AUTH_DIR =
  process.env.BAILEYS_AUTH_DIR || "./auth_info_baileys";

const GROUP_ALLOWLIST = (
  process.env.MGD_GROUP_ALLOWLIST || ""
)
  .split(",")
  .map(value => value.trim())
  .filter(Boolean);

const logger = pino({ level: "silent" });

let socket = null;
let reconnectTimer = null;
let starting = false;

const groupCooldown = new Map();
const senderCooldown = new Map();

app.get("/", (req, res) => {
  res.json({
    service: "MGD WhatsApp Bridge",
    status: "running",
    whatsapp: socket ? "initialized" : "starting",
    backend: BACKEND_URL,
    mode: "command-only"
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "mgd-whatsapp-bridge",
    whatsapp: socket ? "initialized" : "starting"
  });
});

function extractMessageText(message) {
  if (!message) return "";

  let content = message;

  while (
    content.ephemeralMessage ||
    content.viewOnceMessage ||
    content.viewOnceMessageV2
  ) {
    content =
      content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message;
  }

  const type = getContentType(content);

  if (!type) return "";

  const item = content[type];

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    item?.text ||
    item?.caption ||
    ""
  ).trim();
}

function wasTriggered(text) {
  return (
    /^!mgd(?:\s|$)/i.test(text) ||
    /@mgd\b/i.test(text)
  );
}

function cleanPrompt(text) {
  return text
    .replace(/^!mgd\s*/i, "")
    .replace(/@mgd\s*/ig, "")
    .trim();
}

function parseSSE(raw) {
  const blocks = raw.split(/\r?\n\r?\n/);

  for (const block of blocks) {
    const lines = block.split(/\r?\n/);

    let eventName = "";
    const dataLines = [];

    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      }

      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }

    if (!dataLines.length) continue;

    const data = dataLines.join("\n");

    if (eventName === "done") {
      return JSON.parse(data);
    }

    if (eventName === "error") {
      const error = JSON.parse(data);
      throw new Error(
        error.message || "Erro no backend MGD AI"
      );
    }
  }

  return null;
}

async function askMGDAI(message) {
  const response = await fetch(`${BACKEND_URL}/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message,
      history: []
    }),
    signal: AbortSignal.timeout(90000)
  });

  if (!response.ok) {
    throw new Error(
      `Backend respondeu HTTP ${response.status}`
    );
  }

  const raw = await response.text();
  const result = parseSSE(raw);

  if (!result?.reply) {
    throw new Error(
      "O backend não devolveu uma resposta válida."
    );
  }

  return result.reply;
}

async function handleGroupMessage(msg) {
  const jid = msg.key.remoteJid;

  if (!jid || !jid.endsWith("@g.us")) return;
  if (msg.key.fromMe) return;

  const text = extractMessageText(msg.message);

  if (!text) return;

  // Modo de descoberta: não responde a ninguém.
  if (GROUP_ALLOWLIST.length === 0) {
    console.log("[GROUP_DISCOVERY]", jid);
    return;
  }

  // Só participa nos grupos autorizados.
  if (!GROUP_ALLOWLIST.includes(jid)) return;

  // Só responde a comandos ou menções.
  if (!wasTriggered(text)) return;

  const prompt = cleanPrompt(text);

  if (!prompt) {
    await socket.sendMessage(jid, {
      text: "Estou aqui! 🔥 O que precisas?"
    });
    return;
  }

  const sender = msg.key.participant || "unknown";
  const now = Date.now();

  const lastGroup = groupCooldown.get(jid) || 0;
  const lastSender = senderCooldown.get(sender) || 0;

  if (now - lastGroup < 8000) return;
  if (now - lastSender < 15000) return;

  groupCooldown.set(jid, now);
  senderCooldown.set(sender, now);

  console.log("[MGD AI] Pergunta:", prompt);

  try {
    const reply = await askMGDAI(prompt);

    if (socket) {
      await socket.sendMessage(jid, {
        text: reply
      });

      console.log("[MGD AI] Resposta enviada.");
    }
  } catch (error) {
    console.error("[MGD AI ERROR]", error.message);

    if (socket) {
      await socket.sendMessage(jid, {
        text: "Tive um problema ao responder. Tenta novamente daqui a pouco. 🔧"
      });
    }
  }
}

async function startWhatsApp() {
  if (starting) return;

  starting = true;

  try {
    fs.mkdirSync(AUTH_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    socket = makeWASocket({
      auth: state,
      logger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    socket.ev.on("creds.update", saveCreds);

    socket.ev.on("connection.update", async update => {
      const { connection, lastDisconnect } = update;

      if (connection === "open") {
        console.log("--------------------------------");
        console.log("[MGD WHATSAPP] CONECTADO!");
        console.log("--------------------------------");
      }

      if (connection === "close") {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        console.log(
          "[WHATSAPP] Ligação fechada:",
          statusCode
        );

        socket = null;

        if (statusCode === DisconnectReason.loggedOut) {
          console.error(
            "[WHATSAPP] Sessão terminada. Será necessário emparelhar novamente."
          );
          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startWhatsApp();
          }, 5000);
        }
      }
    });

    socket.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        try {
          await handleGroupMessage(msg);
        } catch (error) {
          console.error(
            "[MESSAGE ERROR]",
            error.message
          );
        }
      }
    });

    // Emparelhamento por código numérico.
    if (!state.creds.registered) {
      if (!PHONE_NUMBER) {
        console.log(
          "[PAIRING] Falta configurar WHATSAPP_PHONE_NUMBER."
        );
      } else {
        setTimeout(async () => {
          try {
            if (!state.creds.registered && socket) {
              const code =
                await socket.requestPairingCode(PHONE_NUMBER);

              console.log("--------------------------------");
              console.log("[MGD PAIRING CODE]", code);
              console.log("Introduz o código no WhatsApp.");
              console.log("--------------------------------");
            }
          } catch (error) {
            console.error(
              "[PAIRING ERROR]",
              error.message
            );
          }
        }, 5000);
      }
    }

  } catch (error) {
    console.error(
      "[START ERROR]",
      error.message
    );

    socket = null;

    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startWhatsApp();
      }, 10000);
    }
  } finally {
    starting = false;
  }
}

app.listen(PORT, () => {
  console.log(
    `[MGD BRIDGE] Servidor ativo na porta ${PORT}`
  );

  startWhatsApp();
});
