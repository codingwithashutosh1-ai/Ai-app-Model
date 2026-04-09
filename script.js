const chatArea = document.getElementById("chatArea");
const messageInput = document.getElementById("messageInput");
const sendBtn = document.getElementById("sendBtn");
const fileInput = document.getElementById("fileInput");
const youtubeInput = document.getElementById("youtubeInput");
const youtubeBtn = document.getElementById("youtubeBtn");
const dropzone = document.getElementById("dropzone");
const historyList = document.getElementById("historyList");
const insightsCard = document.getElementById("insightsCard");
const transcriptText = document.getElementById("transcriptText");
const notesText = document.getElementById("notesText");
const keyPointsList = document.getElementById("keyPointsList");
const themeSelect = document.getElementById("themeSelect");
const languageSelect = document.getElementById("languageSelect");
const animationToggle = document.getElementById("animationToggle");
const statusChip = document.getElementById("statusChip");
const logoutBtn = document.getElementById("logoutBtn");
const template = document.getElementById("messageTemplate");

/* 🔥 FIXED: Auto detect backend */
const API_BASE = window.location.origin.includes("localhost")
  ? "http://localhost:5000"
  : "";

const AUTH_TOKEN_KEY = "neon_ai_auth_token";
let animationsOn = true;
const history = [];
let currentTranscript = "";

function setStatus(text) {
  if (statusChip) statusChip.textContent = text;
}

function addMessage(role, content) {
  if (!template) return;
  const node = template.content.firstElementChild.cloneNode(true);
  const bubble = node.querySelector(".bubble-content");

  node.classList.add(role);
  bubble.textContent = content;

  chatArea.appendChild(node);
  chatArea.scrollTop = chatArea.scrollHeight;
}

function addHistoryItem(text) {
  history.unshift(text);
  historyList.innerHTML = "";
  history.slice(0, 8).forEach((entry) => {
    const item = document.createElement("div");
    item.className = "history-item";
    item.textContent = entry;
    historyList.appendChild(item);
  });
}

/* 🔥 SAFE FETCH (Backend optional) */
async function safeFetch(url, options = {}) {
  try {
    const res = await fetch(url, options);
    return await res.json();
  } catch (err) {
    console.warn("Backend not available:", err.message);
    return null;
  }
}

/* Upload File */
async function processFile(file) {
  addHistoryItem(file.name);
  addMessage("user", `Uploaded file: ${file.name}`);
  setStatus("Processing...");

  const form = new FormData();
  form.append("file", file);

  const result = await safeFetch(`${API_BASE}/api/upload`, {
    method: "POST",
    body: form,
  });

  if (!result) {
    addMessage("ai", "Backend not running. Please start server.");
    setStatus("Error");
    return;
  }

  addMessage("ai", "Processing complete.");
  setStatus("Ready");
}

/* YouTube */
async function processYoutube(url) {
  addHistoryItem(url);
  addMessage("user", `YouTube URL: ${url}`);
  setStatus("Processing...");

  const result = await safeFetch(`${API_BASE}/api/upload-url`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ youtubeUrl: url }),
  });

  if (!result) {
    addMessage("ai", "Backend not running. Please start server.");
    setStatus("Error");
    return;
  }

  addMessage("ai", "YouTube processed successfully.");
  setStatus("Ready");
}

/* Ask Question */
async function askQuestion() {
  const text = messageInput.value.trim();
  if (!text) return;

  addMessage("user", text);
  messageInput.value = "";

  const result = await safeFetch(`${API_BASE}/api/qa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: text }),
  });

  if (!result) {
    addMessage("ai", "Backend not running.");
    return;
  }

  addMessage("ai", result.answer || "No answer available.");
}

/* Events */
sendBtn.addEventListener("click", askQuestion);

messageInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") askQuestion();
});

fileInput.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (file) processFile(file);
});

youtubeBtn.addEventListener("click", () => {
  const url = youtubeInput.value.trim();
  if (url) processYoutube(url);
});

dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("dragover");
});

dropzone.addEventListener("dragleave", () => {
  dropzone.classList.remove("dragover");
});

dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
  const file = e.dataTransfer.files[0];
  if (file) processFile(file);
});

themeSelect.addEventListener("change", () => {
  document.body.className = `theme-${themeSelect.value}`;
});

animationToggle.addEventListener("change", () => {
  animationsOn = animationToggle.checked;
});

/* 🔥 SAFE INIT */
addMessage("ai", "Welcome. Upload media or paste a YouTube link to begin.");
setStatus("Ready");