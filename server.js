
require("dotenv").config();

const express = require("express");
const http = require("http");
const cors = require("cors");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { AccessToken } = require("livekit-server-sdk");

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const ROOM = "seka-live-main";
const API_URL = "https://playful-parfait-45ac45.netlify.app";

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const LIVEKIT_URL = process.env.LIVEKIT_URL;
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;

app.use(cors({
  origin(origin, cb) {
    if (!origin || origin === API_URL) return cb(null, true);
    cb(new Error("Այս կայքի մուտքն արգելված է։"));
  },
  methods: ["GET", "POST", "DELETE"],
  allowedHeaders: ["Content-Type", "X-Seka-Session"]
}));

app.use(express.json({ limit: "20kb" }));

const io = new Server(server, {
  cors: {
    origin: API_URL,
    methods: ["GET", "POST"]
  }
});

// Այս տվյալները պահվում են սերվերի հիշողության մեջ։
const sessions = new Map();
const admins = new Set();
const bans = new Set();

let liveState = {
  live: false,
  hostName: "",
  startedAt: null
};

function cleanName(value) {
  return String(value || "")
    .trim()
    .replace(/[<>]/g, "")
    .slice(0, 24);
}

function getSession(req) {
  const id = String(req.headers["x-seka-session"] || "");
  const session = sessions.get(id);

  if (!session || session.expiresAt < Date.now()) return null;
  return session;
}

function isAdmin(role) {
  return role === "owner" || role === "admin";
}

function requireOwner(req, res) {
  const session = getSession(req);

  if (!session || session.role !== "owner") {
    res.status(403).json({
      error: "Միայն գլխավոր HOST-ը կարող է կատարել այս գործողությունը։"
    });
    return null;
  }

  return session;
}

function requireModerator(req, res) {
  const session = getSession(req);

  if (!session || !isAdmin(session.role)) {
    res.status(403).json({
      error: "Այս գործողությունն արգելված է։"
    });
    return null;
  }

  return session;
}

function socketsFor(userId) {
  return [...io.sockets.sockets.values()].filter(
    socket => socket.data.userId === userId
  );
}

function disconnectUser(userId, message) {
  for (const socket of socketsFor(userId)) {
    socket.emit("chat-system", { text: message });
    socket.disconnect(true);
  }
}

function participantsList() {
  const found = new Map();

  for (const socket of io.sockets.sockets.values()) {
    if (!socket.data.userId || !socket.data.sessionId) continue;

    const session = sessions.get(socket.data.sessionId);
    if (!session) continue;

    found.set(socket.data.userId, {
      userId: socket.data.userId,
      name: socket.data.name,
      role: session.role
    });
  }

  return [...found.values()];
}

function sendParticipants() {
  io.emit("participants-update", participantsList());
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "SEKA LIVE" });
});

app.get("/api/config", (_req, res) => {
  res.json({ livekitUrl: LIVEKIT_URL || "" });
});

// Մուտք և LiveKit token
app.post("/api/token", async (req, res) => {
  try {
    const name = cleanName(req.body?.name);
    const requestedRole = req.body?.role;
    const password = String(req.body?.adminPassword || "");
    const userId = String(req.body?.userId || "").trim().slice(0, 100);

    if (!name || !userId) {
      return res.status(400).json({
        error: "Անունը և օգտատիրոջ ID-ն պարտադիր են։"
      });
    }

    if (bans.has(userId)) {
      return res.status(403).json({
        error: "Քո մուտքն արգելափակված է։"
      });
    }

    if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
      return res.status(503).json({
        error: "LiveKit-ի կարգավորումները բացակայում են։"
      });
    }

    let role = "viewer";

    if (requestedRole === "host") {
      if (!ADMIN_PASSWORD || password !== ADMIN_PASSWORD) {
        return res.status(403).json({
          error: "HOST-ի գաղտնաբառը սխալ է։"
        });
      }

      // HOST-ի գաղտնաբառը հաստատում է գլխավոր ադմինի մուտքը։
      role = "owner";
    } else if (requestedRole === "viewer") {
      if (admins.has(userId)) role = "admin";
    } else {
      return res.status(400).json({
        error: "Մուտքի տեսակը սխալ է։"
      });
    }

    const identity = `${role}-${crypto.randomUUID()}`;

    const token = new AccessToken(
      LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET,
      { identity, name, ttl: "2h" }
    );

    token.addGrant({
      roomJoin: true,
      room: ROOM,
      canPublish: role === "owner",
      canSubscribe: true,
      canPublishData: role === "owner"
    });

    const sessionId = crypto.randomBytes(32).toString("hex");

    sessions.set(sessionId, {
      userId,
      name,
      role,
      expiresAt: Date.now() + 2 * 60 * 60 * 1000
    });

    res.json({
      token: await token.toJwt(),
      room: ROOM,
      identity,
      sessionId,
      userId,
      role
    });
  } catch (error) {
    console.error("Token error:", error);
    res.status(500).json({
      error: "Չհաջողվեց միանալ սերվերին։"
    });
  }
});

// LIVE-ում գտնվող մարդկանց ցանկ
app.get("/api/participants", (req, res) => {
  const session = getSession(req);

  if (!session || !isAdmin(session.role)) {
    return res.status(403).json({
      error: "Միայն HOST-ը կամ ադմինը կարող է տեսնել մասնակիցների ցանկը։"
    });
  }

  res.json({ participants: participantsList() });
});

// Ադմինների ցանկ՝ միայն գլխավոր HOST-ի համար
app.get("/api/admins", (req, res) => {
  if (!requireOwner(req, res)) return;
  res.json({ admins: [...admins] });
});

// Մասնակցին ադմին նշանակել՝ միայն գլխավոր HOST-ը
app.post("/api/admins", (req, res) => {
  if (!requireOwner(req, res)) return;

  const userId = String(req.body?.userId || "").trim();

  if (!userId || bans.has(userId)) {
    return res.status(400).json({
      error: "Մասնակցի տվյալները սխալ են։"
    });
  }

  const participant = participantsList().find(
    person => person.userId === userId
  );

  if (!participant) {
    return res.status(404).json({
      error: "Այս մասնակիցը հիմա LIVE-ում չէ։"
    });
  }

  admins.add(userId);

  for (const [id, session] of sessions) {
    if (session.userId === userId) {
      session.role = "admin";
    }
  }

  for (const socket of socketsFor(userId)) {
    socket.data.role = "admin";
    socket.emit("role-updated", { role: "admin" });
  }

  sendParticipants();
  res.json({ ok: true });
});

// Ադմինին հեռացնել՝ միայն գլխավոր HOST-ը
app.delete("/api/admins/:userId", (req, res) => {
  if (!requireOwner(req, res)) return;

  const userId = String(req.params.userId || "");

  if (!admins.has(userId)) {
    return res.status(404).json({
      error: "Այս մարդը ադմինների ցանկում չէ։"
    });
  }

  admins.delete(userId);

  for (const [id, session] of sessions) {
    if (session.userId === userId) {
      session.role = "viewer";
    }
  }

  for (const socket of socketsFor(userId)) {
    socket.data.role = "viewer";
    socket.emit("role-updated", { role: "viewer" });
  }

  sendParticipants();
  res.json({ ok: true });
});

// LIVE-ից ժամանակավոր հեռացնել
app.post("/api/kick", (req, res) => {
  const moderator = requireModerator(req, res);
  if (!moderator) return;

  const userId = String(req.body?.userId || "").trim();

  if (!userId || userId === moderator.userId || admins.has(userId)) {
    return res.status(403).json({
      error: "Այս մասնակցին հեռացնել հնարավոր չէ։"
    });
  }

  const target = participantsList().find(
    person => person.userId === userId
  );

  if (!target || target.role !== "viewer") {
    return res.status(404).json({
      error: "Մասնակիցը չի գտնվել։"
    });
  }

  disconnectUser(userId, "Դու հեռացվել ես LIVE-ից։");
  sendParticipants();

  res.json({ ok: true });
});

// Մասնակցին արգելափակել
app.post("/api/ban", (req, res) => {
  const moderator = requireModerator(req, res);
  if (!moderator) return;

  const userId = String(req.body?.userId || "").trim();

  if (!userId || userId === moderator.userId || admins.has(userId)) {
    return res.status(403).json({
      error: "Այս մասնակցին արգելափակել հնարավոր չէ։"
    });
  }

  const target = participantsList().find(
    person => person.userId === userId
  );

  if (!target || target.role !== "viewer") {
    return res.status(404).json({
      error: "Մասնակիցը չի գտնվել։"
    });
  }

  bans.add(userId);
  disconnectUser(userId, "Քո մուտքը SEKA LIVE արգելափակվել է։");
  sendParticipants();

  res.json({ ok: true });
});

// Socket.IO
io.on("connection", socket => {
  socket.emit("live-state", liveState);

  socket.on("authenticate-session", sessionId => {
    const id = String(sessionId || "");
    const session = sessions.get(id);

    if (!session || session.expiresAt < Date.now()) {
      socket.emit("auth-error", "Մուտքի ժամկետն ավարտվել է։");
      return;
    }

    socket.data.sessionId = id;
    socket.data.userId = session.userId;
    socket.data.name = session.name;
    socket.data.role = session.role;

    socket.emit("session-ready", {
      role: session.role,
      userId: session.userId
    });

    sendParticipants();
  });

  socket.on("join-chat", () => {
    if (!socket.data.sessionId) return;

    socket.emit("chat-system", {
      text: `Բարի գալուստ, ${socket.data.name}։`
    });

    socket.broadcast.emit("chat-system", {
      text: `${socket.data.name}-ը միացավ չաթին։`
    });

    sendParticipants();
  });

  socket.on("chat-message", rawText => {
    if (!socket.data.sessionId) return;

    const message = String(rawText || "").trim().slice(0, 500);
    if (!message) return;

    io.emit("chat-message", {
      name: socket.data.name,
      text: message,
      time: new Date().toLocaleTimeString("hy-AM", {
        hour: "2-digit",
        minute: "2-digit"
      })
    });
  });

  socket.on("host-live-state", payload => {
    const session = sessions.get(socket.data.sessionId);

    if (!session || session.role !== "owner") return;

    liveState = {
      live: !!payload?.live,
      hostName: socket.data.name || "",
      startedAt: payload?.live
        ? (liveState.startedAt || Date.now())
        : null
    };

    io.emit("live-state", liveState);
  });

  socket.on("disconnect", () => {
    if (socket.data.role === "owner" && liveState.live) {
      liveState = {
        live: false,
        hostName: "",
        startedAt: null
      };

      io.emit("live-state", liveState);
    }

    sendParticipants();
  });
});

server.listen(PORT, () => {
  console.log(`SEKA LIVE running on port ${PORT}`);
});
