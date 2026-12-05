import { Innertube, YTNodes } from "youtubei.js";
import { spawn } from "node:child_process";
import { google } from "googleapis";
import { Agent, setGlobalDispatcher } from "undici";

// YouTube may return large response headers; Undici defaults to 16 KiB.
// Raise the limit so public InnerTube chat startup does not fail on oversized headers.
setGlobalDispatcher(new Agent({ maxHeaderSize: 64 * 1024 }));
import { writeFile, rename, appendFile } from "node:fs/promises";

const VIDEO_ID = process.env.YT_VIDEO_ID || "FhD_vXt8MEM";
const ANALYTICS_URL = (process.env.ANALYTICS_URL || "https://kaxmok-analytics.kaxxmok.workers.dev").replace(/\/$/, "");
const PYTHON = process.env.PYTHON || "python";
const BG_COMMAND_FILE = "bg_command.txt";
const GAME_COMMAND_FILE = "game_command.txt";
const SONG_COMMAND_FILE = "song_command.txt";
let commandWriteQueue = Promise.resolve();
const PIN_FILE = "pinned_message.json";
const VINYL_ME_FILE = "vinyl_me.jsonl";
let activePinnedMessage = null;

function queueStreamCommand(filename, value, label, author) {
  const tempPath = filename + "." + process.pid + ".tmp";
  commandWriteQueue = commandWriteQueue
    .then(() => writeFile(tempPath, String(value) + "\n", "utf8"))
    .then(() => rename(tempPath, filename))
    .then(() => console.log(label + " requested by " + author))
    .catch(error => console.error("Could not queue " + label + ":", error.message));
}

let liveChat = null;
let python = null;
let stopping = false;
let receivedMessages = 0;
let workerAccepted = 0;
let bgWriteQueue = Promise.resolve();
let wordVoteQueue = Promise.resolve();
let youtubeApi = null;
let liveChatId = null;
let ownerChannelId = "";
let sendQueue = Promise.resolve();
let lastSendAt = 0;
const recentChatUsers = new Map(); // keyed by stable YouTube channel ID

function avatarUrl(author) {
  const thumbs = author?.thumbnails || [];
  return thumbs.length ? (thumbs[thumbs.length - 1].url || "") : "";
}

function parseJsonSecret(name) {
  const value = process.env[name];
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    console.warn(`${name} is not valid JSON; optional YouTube reply sending is disabled.`);
    return null;
  }
}

// Optional reply sender. It never blocks public incoming-chat reading.
async function initializeYouTubeSender() {
  const token = parseJsonSecret("YT_TOKEN_JSON");
  const client = parseJsonSecret("YT_CLIENT_SECRET_JSON");
  if (!token || !client) {
    console.log("Optional YouTube reply sender disabled; incoming chat and Worker commands remain enabled.");
    return;
  }

  const credentials = client.installed || client.web || client;
  if (!credentials.client_id || !credentials.client_secret) {
    console.warn("OAuth client JSON is missing client_id/client_secret; reply sender disabled.");
    return;
  }

  const oauth = new google.auth.OAuth2(
    credentials.client_id,
    credentials.client_secret,
    (credentials.redirect_uris || ["http://localhost"])[0]
  );
  oauth.setCredentials(token);
  youtubeApi = google.youtube({ version: "v3", auth: oauth });

  const broadcast = await youtubeApi.liveBroadcasts.list({
    part: ["snippet"],
    id: [VIDEO_ID]
  });
  const broadcastItem = broadcast.data.items?.[0];
  liveChatId = broadcastItem?.snippet?.liveChatId || null;
  ownerChannelId = broadcastItem?.snippet?.channelId || "";
  if (liveChatId) console.log("Authenticated YouTube Live Chat API is ready.");
  else console.warn("No active liveChatId found; authenticated chat polling is unavailable.");
}

function sendReply(message) {
  if (!youtubeApi || !liveChatId || !message || stopping) return;
  sendQueue = sendQueue.then(async () => {
    const wait = Math.max(0, 1500 - (Date.now() - lastSendAt));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    await youtubeApi.liveChatMessages.insert({
      part: ["snippet"],
      requestBody: {
        snippet: {
          liveChatId,
          type: "textMessageEvent",
          textMessageDetails: { messageText: String(message).slice(0, 200) }
        }
      }
    });
    lastSendAt = Date.now();
    console.log("Posted Worker reply to YouTube live chat.");
  }).catch(error => console.error("Could not post Worker reply:", error.message));
  return sendQueue;
}

function queuePinnedMessage(value, label) {
  const tempPath = PIN_FILE + "." + process.pid + ".tmp";
  commandWriteQueue = commandWriteQueue
    .then(() => writeFile(tempPath, JSON.stringify(value) + "\n", "utf8"))
    .then(() => rename(tempPath, PIN_FILE))
    .then(() => console.log(label))
    .catch(error => console.error("Could not update pinned message:", error.message));
}

function handleIncomingMessage({ authorId, authorName, avatar, isModerator, text: message }) {
  if (!authorId || !message) return;
  const safeName = String(authorName || authorId).slice(0, 40);
  const currentUser = { id: String(authorId), name: safeName, avatar: avatar || "" };
  const trimmedMessage = String(message).trim();
  if (/^!me(?:\s|$)/i.test(trimmedMessage)) {
    const vinylEvent = { author_id: String(authorId), name: safeName, avatar_url: avatar || "", message: trimmedMessage, at: Date.now() };
    commandWriteQueue = commandWriteQueue
      .then(() => appendFile(VINYL_ME_FILE, JSON.stringify(vinylEvent) + "\n", "utf8"))
      .then(() => console.log("VINYL_ME_QUEUED " + safeName))
      .catch(error => console.error("Could not queue !me vinyl spotlight:", error.message));
  }
  const isPrivileged = Boolean(isModerator) || String(authorId) === ownerChannelId;
  const pinMatch = trimmedMessage.match(/^!pin\s+([\s\S]{1,180})$/i);
  if (pinMatch) {
    const pinText = pinMatch[1].trim().replace(/\s+/g, " ");
    if (pinText.length < 2 || /https?:\/\/|www\./i.test(pinText)) {
      console.log("PIN_REJECTED invalid or link-containing message from " + safeName);
    } else if (activePinnedMessage && activePinnedMessage.author_id !== String(authorId) && !isPrivileged) {
      console.log("PIN_REJECTED another viewer's message is already pinned; requester=" + safeName);
    } else {
      activePinnedMessage = { author_id: String(authorId), author: safeName, text: pinText.slice(0, 140), at: Date.now() };
      queuePinnedMessage(activePinnedMessage, "CHAT_PIN_SET by " + safeName);
    }
  } else if (/^!unpin$/i.test(trimmedMessage)) {
    if (!activePinnedMessage) {
      console.log("PIN_EMPTY unpin requested by " + safeName);
    } else if (activePinnedMessage.author_id === String(authorId) || isPrivileged) {
      activePinnedMessage = null;
      queuePinnedMessage(null, "CHAT_PIN_CLEARED by " + safeName);
    } else {
      console.log("UNPIN_REJECTED requester does not own the pinned message: " + safeName);
    }
  }
  recentChatUsers.set(currentUser.id, currentUser);
  if (recentChatUsers.size > 500) recentChatUsers.delete(recentChatUsers.keys().next().value);
  const interactionMatch = message.trim().match(/^!(slap|love|hate|miss|hug|kiss|dance|punch|bonk|laugh|cry|highfive)\s+(.{1,60})$/i);
  if (interactionMatch) {
    const actionName = interactionMatch[1].toLowerCase();
    const targetQuery = interactionMatch[2].trim().replace(/^@/, "");
    const normalize = value => String(value || "").toLocaleLowerCase().replace(/^@/, "").replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim();
    const wanted = normalize(targetQuery);
    const users = [...recentChatUsers.values()].filter(user => user.id !== currentUser.id);
    const exact = users.filter(user => normalize(user.name) === wanted);
    const partial = users.filter(user => normalize(user.name).startsWith(wanted));
    const target = exact.length === 1 ? exact[0] : exact.length === 0 && partial.length === 1 ? partial[0] : null;
    if (target) {
      const action = { command: actionName, from: currentUser, to: { ...target } };
      commandWriteQueue = commandWriteQueue.then(() => appendFile("viewer_actions.jsonl", JSON.stringify(action) + "\n", "utf8"))
        .then(() => console.log("VIEWER_ACTION_QUEUED " + actionName + " from=" + currentUser.name + " to=" + target.name))
        .catch(error => console.error("Could not queue viewer interaction:", error.message));
    } else {
      console.log("VIEWER_ACTION_TARGET_NOT_RESOLVED command=" + actionName + " target=" + targetQuery + " candidates=" + users.length);
    }
  }
  const gameMatch = message.trim().match(/^!game\s+(off|anagram|snake|snakeladder|detective)$/i);
  if (gameMatch) { const mode = gameMatch[1].toLowerCase().startsWith("snake") ? "snake" : gameMatch[1].toLowerCase(); queueStreamCommand(GAME_COMMAND_FILE, mode, "Game mode !game " + mode, authorName || authorId); }
  const trimmed = message.trim();
  const detectiveAnswer = trimmed.match(/^!answer\s+(.{1,60})$/i);
  const detectiveCommand = trimmed.match(/^!(clue|detective|nextcase)$/i);
  if (detectiveAnswer || detectiveCommand) {
    const command = detectiveAnswer ? "answer" : (detectiveCommand[1].toLowerCase() === "detective" ? "status" : detectiveCommand[1].toLowerCase());
    const action = { id: authorId, name: authorName || authorId, avatar: avatar || "", command, answer: detectiveAnswer ? detectiveAnswer[1].trim() : "", isModerator: Boolean(isModerator) };
    commandWriteQueue = commandWriteQueue.then(async () => {
      await appendFile("detective_actions.jsonl", JSON.stringify(action) + "\n", "utf8");
    }).catch(error => console.error("Could not queue Mystery Detective action:", error.message));
  }
  const snakeMatch = trimmed.match(/^!(join|leave|start|roll|players|restart)$/i);
  const snakeAction = snakeMatch ? snakeMatch[1].toLowerCase() : null;
  if (snakeAction) {
    const action = { id: authorId, name: authorName || authorId, avatar: avatar || "", command: snakeAction };
    commandWriteQueue = commandWriteQueue.then(async () => {
      await appendFile("snake_actions.jsonl", JSON.stringify(action) + "\n", "utf8");
    }).catch(error => console.error("Could not queue Snake & Ladder action:", error.message));
  }
  if (/^!next$/i.test(message.trim())) queueStreamCommand(SONG_COMMAND_FILE, "next", "!next song skip", authorName || authorId);
  const songMatch = message.trim().match(/^!song\s+(\d+)$/i);
  if (songMatch) queueStreamCommand(SONG_COMMAND_FILE, songMatch[1], "!song " + songMatch[1], authorName || authorId);
  const bgMatch = message.trim().match(/^!bg\s+(\d+)$/i);
  if (bgMatch) queueBackgroundChange(bgMatch[1], authorName || authorId);
  const gameAnswer = message.trim().match(/^([A-Za-z0-9][A-Za-z0-9 -]{0,59})$/);
  if (gameAnswer) {
    const vote = { id: authorId, name: authorName || authorId, word: gameAnswer[1].trim(), at: Date.now() };
    wordVoteQueue = wordVoteQueue.then(() => appendFile("word_messages.jsonl", JSON.stringify(vote) + "\n", "utf8"))
      .catch(error => console.error("Could not record direct word answer:", error.message));
  }
  if (ownerChannelId && authorId === ownerChannelId) return;
  const isPinCommand = /^!pin\s+/i.test(trimmed) || /^!unpin$/i.test(trimmed);
  const event = { author_id: authorId, author: authorName || authorId, avatar_url: avatar || "", is_moderator: Boolean(isModerator), text: isPinCommand ? "" : message };
  if (!python.stdin.write(JSON.stringify(event) + "\n")) console.warn("Analytics bridge is backpressured; Node is buffering chat events.");
  receivedMessages += 1;
  if (receivedMessages === 1 || receivedMessages % 10 === 0) console.log("Received " + receivedMessages + " viewer chat message(s); forwarding to Analytics Worker.");
}

async function pollAuthenticatedLiveChat() {
  let pageToken;
  console.log("AUTHENTICATED CHAT READER CONNECTED: polling liveChatId for " + VIDEO_ID + ".");
  while (!stopping) {
    const response = await youtubeApi.liveChatMessages.list({ liveChatId, part: ["snippet", "authorDetails"], pageToken });
    pageToken = response.data.nextPageToken || pageToken;
    for (const item of response.data.items || []) {
      const snippet = item.snippet || {};
      if (snippet.type !== "textMessageEvent") continue;
      const author = item.authorDetails || {};
      handleIncomingMessage({ authorId: author.channelId, authorName: author.displayName, avatar: author.profileImageUrl, isModerator: author.isChatModerator || author.isChatOwner, text: snippet.textMessageDetails?.messageText || "" });
    }
    const waitMs = Math.max(1000, Number(response.data.pollingIntervalMillis) || 5000);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
}
function queueBackgroundChange(number, author) {
  const tempPath = `${BG_COMMAND_FILE}.${process.pid}.tmp`;
  bgWriteQueue = bgWriteQueue
    .then(() => writeFile(tempPath, String(number) + "\n", "utf8"))
    .then(() => rename(tempPath, BG_COMMAND_FILE))
    .then(() => console.log(`Background change requested: !bg ${number} by ${author}`))
    .catch(error => console.error("Could not send background command to stream:", error.message));
}

async function main() {
  console.log(`Starting public YouTube chat reader for video ${VIDEO_ID}.`);
  try {
    const savedPin = JSON.parse(await readFile(PIN_FILE, "utf8"));
    if (savedPin && typeof savedPin.text === "string" && savedPin.text.trim()) activePinnedMessage = savedPin;
  } catch { /* no saved pin yet */ }

  if (!process.env.ANALYTICS_INGEST_TOKEN) {
    throw new Error("Missing ANALYTICS_INGEST_TOKEN GitHub Actions secret.");
  }

  python = spawn(PYTHON, ["-u", "analytics.py"], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, ANALYTICS_URL }
  });
  python.on("error", error => console.error("Could not start analytics.py:", error.message));
  python.stdin.on("error", error => {
    if (!stopping) console.error("Analytics bridge input error:", error.message);
  });
  python.on("exit", code => {
    if (!stopping) console.error("analytics.py exited unexpectedly with code", code);
  });

  let output = "";
  python.stdout.setEncoding("utf8");
  python.stdout.on("data", chunk => {
    output += chunk;
    const lines = output.split("\n");
    output = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === "reply") {
          console.log(`Worker reply for ${event.author || "viewer"}: ${event.text || ""}`);
          void sendReply(event.text);
        } else if (event.type === "ingested") {
          workerAccepted += 1;
          if (workerAccepted === 1 || workerAccepted % 10 === 0) {
            console.log(`Analytics Worker accepted ${workerAccepted} chat message(s).`);
          }
        } else if (event.type === "error") {
          console.error("Analytics bridge:", event.error);
        }
      } catch {
        console.error("Unrecognized analytics bridge output:", line);
      }
    }
  });

  // Prefer the official authenticated Live Chat API when OAuth credentials are configured.
  await initializeYouTubeSender().catch(error => console.error("Authenticated chat setup failed; trying public fallback:", error.message));
  // Public InnerTube chat is the primary incoming reader. OAuth is optional
  // and is used only for sending replies, so API polling failures cannot block chat.
  // Use the same public InnerTube flow that was present in run #10.
  // Do not call applyFilter(): youtubei.js 13.4.0 throws before initial chat info exists.
  let innertube;
  let info;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      console.log('Initializing YouTube public chat session (attempt ' + attempt + '/4)...');
      innertube = await Innertube.create();
      info = await innertube.getInfo(VIDEO_ID);
      break;
    } catch (error) {
      if (attempt === 4) throw error;
      const delay = attempt * 5000;
      console.error('YouTube session initialization failed: ' + (error?.cause?.code || error?.code || error.message) + '. Retrying in ' + (delay / 1000) + 's.');
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  ownerChannelId = info.basic_info?.channel_id || ownerChannelId;
  liveChat = info.getLiveChat();
  if (!liveChat) {
    throw new Error("No live-chat continuation returned. Confirm the stream is live and chat is enabled.");
  }
  console.log("Loaded video info and live-chat continuation using the public InnerTube session.");

  let chatUpdates = 0;
  let lastChatMessageAt = Date.now();
  const handleChatUpdate = payload => {
    chatUpdates++;
    const actions = Array.isArray(payload) ? payload
      : Array.isArray(payload?.actions) ? payload.actions
      : [payload];
    for (const action of actions) {
      try {
        let item = null;
        if (action?.is && typeof YTNodes.AddChatItemAction === "function" && action.is(YTNodes.AddChatItemAction)) {
          item = action.as(YTNodes.AddChatItemAction).item;
        }
        // youtubei.js versions can wrap actions differently; accept the
        // equivalent plain item shape as well.
        if (!item) item = action?.item || action?.action?.item || null;
        if (!item) continue;
        const type = String(item.type || item.constructor?.type || "");
        if (type && !/LiveChatTextMessage|LiveChatPaidMessage|LiveChatMembershipItem/.test(type)) continue;
        const message = item.message?.toString?.() || item.message || item.text?.toString?.() || "";
        const author = item.author || item.author_details || {};
        const authorId = author.id || author.channel_id || "";
        if (!authorId || !String(message).trim()) continue;
        lastChatMessageAt = Date.now();
        handleIncomingMessage({
          authorId,
          authorName: author.name?.toString?.() || author.display_name || "",
          avatar: avatarUrl(author),
          isModerator: Boolean(author.is_moderator || author.is_owner || author.is_chat_moderator),
          text: String(message)
        });
      } catch (error) {
        console.error("Chat event handling error:", error?.stack || error);
      }
    }
  };
  liveChat.on("chat-update", handleChatUpdate);
  liveChat.on("error", error => console.error("YouTube live chat polling error:", error?.stack || error));
  liveChat.on("end", () => {
    if (!stopping) {
      console.error("YouTube live chat ended unexpectedly; exiting so supervisor can reconnect.");
      process.exit(1);
    }
  });
  await liveChat.start();
  console.log(`PUBLIC CHAT READER CONNECTED: video=${VIDEO_ID}, forwarding messages to ${ANALYTICS_URL}/api/ingest.`);
  const chatHeartbeat = setInterval(() => {
    const quietSeconds = Math.floor((Date.now() - lastChatMessageAt) / 1000);
    console.log(`CHAT HEARTBEAT: update-events=${chatUpdates}, viewer-messages=${receivedMessages}, worker-accepted=${workerAccepted}, seconds-since-message=${quietSeconds}.`);
  }, 30000);

  // OAuth sender was initialized above when credentials were available.

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(chatHeartbeat);
    console.log("Stopping YouTube chat reader...");
    try { liveChat?.stop(); } catch {}
    try { python?.stdin.end(); } catch {}
    try { python?.kill("SIGTERM"); } catch {}
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch(error => {
  console.error("CHAT READER ERROR:", error);
  try { liveChat?.stop(); } catch {}
  try { python?.stdin.end(); } catch {}
  try { python?.kill("SIGTERM"); } catch {}
  process.exit(1);
});
