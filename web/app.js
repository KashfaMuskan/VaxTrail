const schedule = [
  { id: "birth", label: "At birth", days: 0, vaccines: ["BCG", "OPV-0", "Hepatitis B"] },
  { id: "week6", label: "6 weeks", days: 42, vaccines: ["OPV-I", "Rota-I", "PCV-I", "Pentavalent-I"] },
  { id: "week10", label: "10 weeks", days: 70, vaccines: ["OPV-II", "Rota-II", "PCV-II", "Pentavalent-II"] },
  { id: "week14", label: "14 weeks", days: 98, vaccines: ["OPV-III", "IPV-I", "PCV-III", "Pentavalent-III"] },
  { id: "month9", label: "9 months", months: 9, vaccines: ["TCV", "MR-I", "IPV-II"] },
  { id: "month15", label: "15 months", months: 15, vaccines: ["MR-II"] }
];

const API = (window.VAXTRAIL_API_URL || "").replace(/\/$/, "");
const $ = (id) => document.getElementById(id);
const localKey = "vaxtrail-demo-v1";

const seed = {
  childId: "demo-amina-001",
  displayName: "Amina",
  dateOfBirth: "2026-10-27",
  parentEmail: "",
  workerEmail: "",
  demoOnly: true,
  scheduleVersion: "Pakistan EPI National Immunization Policy 2022",
  doses: schedule.map((d, i) => ({
    id: d.id,
    label: d.label,
    vaccines: d.vaccines,
    dueAt: milestoneDue("2026-10-27", d).toISOString(),
    status: i < 2 ? "complete" : "upcoming",
    ...(i < 2 ? { completedAt: new Date(Date.now() - i * 86400000).toISOString() } : {})
  })),
  _events: [
    {
      kind: "dose-recorded",
      title: "Birth milestone recorded",
      createdAt: new Date(Date.now() - 86400000 * 10).toISOString(),
      channel: "dashboard"
    },
    {
      kind: "dose-recorded",
      title: "6-week visit recorded",
      createdAt: new Date(Date.now() - 86400000 * 2).toISOString(),
      channel: "dashboard"
    }
  ]
};

let activeChild = null;
let childProfiles = [];
let recordingDose = false;
let poller = null;

const LOGIN_URL = (window.VAXTRAIL_LOGIN_URL || "").replace(/\/$/, "");
const CLIENT_ID = window.VAXTRAIL_CLIENT_ID || "";
const CALLBACK_URL = new URL("/", window.location.origin).href;
const PKCE_KEY = "vaxtrail-oauth-pkce";

let accessToken = "";
let authButton;
let doseAudioContext = null;

function prepareDoseSound() {
  const AudioContextType = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextType) return;

  if (!doseAudioContext) {
    doseAudioContext = new AudioContextType();
  }

  if (doseAudioContext.state === "suspended") {
    void doseAudioContext.resume().catch(() => {});
  }
}

function playDoseSound() {
  const context = doseAudioContext;
  if (!context || context.state !== "running") return;

  const notes = [
    { frequency: 659.25, delay: 0 },
    { frequency: 783.99, delay: 0.13 },
    { frequency: 1046.5, delay: 0.26 }
  ];

  for (const note of notes) {
    const oscillator = context.createOscillator();
    const volume = context.createGain();
    const start = context.currentTime + note.delay;

    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(note.frequency, start);

    volume.gain.setValueAtTime(0.0001, start);
    volume.gain.exponentialRampToValueAtTime(0.12, start + 0.02);
    volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.28);

    oscillator.connect(volume);
    volume.connect(context.destination);
    oscillator.start(start);
    oscillator.stop(start + 0.3);
  }
}

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function signIn() {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );

  sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state }));

  const url = new URL("/oauth2/authorize", LOGIN_URL);
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    scope: "openid",
    redirect_uri: CALLBACK_URL,
    state,
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: "S256"
  });

  window.location.assign(url.href);
}

async function finishSignIn() {
  const params = new URLSearchParams(window.location.search);

  if (!params.has("code") && !params.has("error")) return;

  history.replaceState(null, "", CALLBACK_URL);

  const pending = sessionStorage.getItem(PKCE_KEY);
  sessionStorage.removeItem(PKCE_KEY);

  if (params.has("error")) {
    throw new Error("Cognito sign-in was not completed.");
  }

  const { verifier, state } = JSON.parse(pending || "{}");

  if (!verifier || !state || state !== params.get("state") || !params.get("code")) {
    throw new Error("This sign-in attempt expired. Start sign-in again.");
  }

  const result = await fetch(new URL("/oauth2/token", LOGIN_URL), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code: params.get("code"),
      redirect_uri: CALLBACK_URL,
      code_verifier: verifier
    }),
    cache: "no-store",
    redirect: "error"
  });

  if (!result.ok) {
    throw new Error("Could not exchange the sign-in code. Try signing in again.");
  }

  const tokens = await result.json();

  if (typeof tokens.access_token !== "string" || !tokens.access_token) {
    throw new Error("Cognito did not return an access token.");
  }

  accessToken = tokens.access_token;
}

function signOut() {
  accessToken = "";
  clearInterval(poller);

  if ($("childDialog").open) {
    $("childDialog").close();
  }

  renderCloudEmpty("Sign in to view your records.");
  updateConnection("Signed out");

  const url = new URL("/logout", LOGIN_URL);
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    logout_uri: CALLBACK_URL
  });

  window.location.replace(url.href);
}

function updateConnection(label) {
  $("connectionText").textContent = label;
  document.querySelector(".connection").classList.toggle("live", Boolean(accessToken));

  // Keep Add Child clickable while signed out so it can explain the sign-in step.
  $("addChildButton").disabled = false;

  if (authButton) {
    authButton.textContent = accessToken ? "Sign out" : "Parent sign in";
  }
}

function renderCloudEmpty(message) {
  activeChild = null;
  childProfiles = [];

  for (const id of ["childrenTotal", "completedCount", "followupCount", "queueTotal"]) {
    $(id).textContent = "0";
  }

  $("childName").textContent = "No child selected";
  $("childMeta").textContent = message;
  $("childStatus").textContent = "—";
  $("childStatus").className = "status-pill";
  $("dueDay").textContent = "—";
  $("dueMonth").textContent = "";
  $("doseLabel").textContent = "No milestone to show";
  $("vaccineNames").textContent = "";
  $("nextDoseName").textContent = "—";
  $("nextDueText").textContent = "—";

  if ($("completionProgress")) {
    $("completionProgress").textContent = message;
  }

  if ($("completionProgress")?.nextElementSibling) {
    $("completionProgress").nextElementSibling.querySelector("i").style.width = "0%";
  }

  $("timeline").style.setProperty("--progress", "0%");
  $("timeline").replaceChildren();

  for (const id of ["scheduleList", "activityList", "queueList"]) {
    $(id).textContent = message;
  }

  for (const id of ["recordButton", "cardButton", "runDemoButton"]) {
    $(id).disabled = true;
  }

  renderChildSwitcher();
  renderMilestoneBadges(0, 0);
}

function localLoadAll() {
  try {
    const saved = JSON.parse(localStorage.getItem(localKey));

    if (Array.isArray(saved)) {
      return saved.length ? saved : [structuredClone(seed)];
    }

    // Migrate the earlier single-child local demo without dropping its record.
    if (saved && Array.isArray(saved.doses)) {
      return [saved];
    }

    return [structuredClone(seed)];
  } catch {
    return [structuredClone(seed)];
  }
}

function localSave() {
  if (!API) {
    localStorage.setItem(localKey, JSON.stringify(childProfiles));
  }
}

function safeText(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[c]);
}

function asDate(value) {
  return new Date(value);
}

function formatDate(value, options = { day: "numeric", month: "short" }) {
  return asDate(value).toLocaleDateString("en-PK", options);
}

function addCalendarMonths(value, months) {
  const d = new Date(value);
  const day = d.getUTCDate();

  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);

  const last = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)
  ).getUTCDate();

  d.setUTCDate(Math.min(day, last));
  return d;
}

function milestoneDue(dob, milestone) {
  const base = new Date(`${dob}T00:00:00Z`);

  if (milestone.months !== undefined) {
    return addCalendarMonths(base, milestone.months);
  }

  base.setUTCDate(base.getUTCDate() + milestone.days);
  return base;
}

function ageLabel(dob) {
  const days = Math.max(
    0,
    Math.floor((Date.now() - new Date(`${dob}T00:00:00`).getTime()) / 86400000)
  );

  if (days < 30) {
    return `${days} days old`;
  }

  const months = Math.floor(days / 30.4375);

  if (months >= 1 && months < 12) {
    return `${months} ${months === 1 ? "month" : "months"} old`;
  }

  const weeks = Math.floor(days / 7);
  return `${weeks} weeks old`;
}

async function request(path, options = {}) {
  const token = accessToken;

  if (!token) {
    throw new Error("Sign in to continue.");
  }

  const headers = new Headers(options.headers || {});

  if (options.body != null) {
    headers.set("content-type", "application/json");
  }

  headers.set("authorization", "Bearer " + token);

  const response = await fetch(API + path, {
    ...options,
    headers,
    cache: "no-store",
    redirect: "error"
  });

  const data = await response.json().catch(() => ({}));

  if (token !== accessToken) {
    throw new Error("The sign-in session changed.");
  }

  if (response.status === 401) {
    accessToken = "";
    clearInterval(poller);
    renderCloudEmpty("Sign in to view your records.");
    updateConnection("Session expired");
    throw new Error("Sign in again to continue.");
  }

  if (!response.ok) {
    throw new Error(data.error || "Request failed (" + response.status + ")");
  }

  return data;
}

function ensureDashboardExtras() {
  const style = document.createElement("style");

  style.textContent = `
    .vt-family-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:-10px 0 14px;padding:11px 13px;background:#fff;border:1px solid #e8eee8;border-radius:12px;box-shadow:0 5px 18px rgba(27,58,49,.04)}
    .vt-family-bar label{display:flex;align-items:center;gap:9px;color:#73817c;font-size:11px;font-weight:700}
    .vt-family-bar select{min-width:170px;max-width:260px;padding:8px 30px 8px 10px;border:1px solid #dfe8e1;border-radius:8px;background:#f9fbf8;color:#183632;font-size:12px;font-weight:600;font-family:inherit}
    .vt-family-count{color:#92a099;font-size:10px;margin-right:auto}
    .vt-family-add{border:1px solid #cfe3d5;border-radius:8px;background:#eff7f1;color:#286b59;padding:8px 11px;font-size:10px;font-weight:700}
    .vt-family-add:hover{background:#e3f1e7;transform:translateY(-1px)}
    .vt-progress-note{display:block;margin-top:7px!important;color:#75857c!important;font-size:10px!important}
    .vt-progress-track{height:5px;margin-top:9px;max-width:86%;overflow:hidden;border-radius:9px;background:#edf1ed}
    .vt-progress-track i{display:block;width:0;height:100%;border-radius:inherit;background:linear-gradient(90deg,#70ae8c,#d6aa55);transition:width 900ms cubic-bezier(.2,.7,.25,1)}
    .vt-badges{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:13px 2px 0}
    .vt-badge{display:inline-flex;align-items:center;gap:6px;padding:6px 9px;border:1px solid #e8ece8;border-radius:30px;background:#f7f8f5;color:#a2aaa5;font-size:9px;font-weight:700;transition:transform .2s,background .2s,border-color .2s}
    .vt-badge.is-earned{background:#fff5df;border-color:#f0dfb6;color:#9a702b}
    .vt-badge.is-earned:hover{transform:translateY(-2px)}
    .vt-signin-copy{padding:28px;text-align:center}
    .vt-signin-icon{display:grid;place-items:center;width:48px;height:48px;margin:0 auto 13px;border-radius:15px;background:#e7f3eb;color:#286b59;font-size:23px}
    .vt-signin-copy h2{margin:0 0 8px;font-size:21px}
    .vt-signin-copy p{margin:0 auto 19px;max-width:360px;color:#798780;font-size:12px;line-height:1.6}
    .vt-signin-actions{display:flex;justify-content:center;gap:9px}
    .vt-signin-actions button{border:0;border-radius:8px;padding:10px 15px;font-size:11px;font-weight:700}
    .vt-signin-go{background:#286b59;color:#fff}.vt-signin-cancel{background:#f1f4f0;color:#64736c}
    @media(max-width:760px){.vt-family-bar{gap:8px;margin-top:-5px}.vt-family-bar label{width:100%;justify-content:space-between}.vt-family-bar select{flex:1;min-width:0}.vt-family-count{margin-right:0}.vt-family-add{margin-left:auto}.vt-progress-track{max-width:100%}}
    @media(prefers-reduced-motion:no-preference){
      .vt-dashboard-ready .summary-card{animation:vt-enter .55s cubic-bezier(.2,.7,.25,1) both}
      .vt-dashboard-ready .summary-card:nth-child(2){animation-delay:70ms}
      .vt-dashboard-ready .summary-card:nth-child(3){animation-delay:140ms}
      .vt-dashboard-ready .child-card{animation:vt-enter .65s 120ms cubic-bezier(.2,.7,.25,1) both}
      .vt-dashboard-ready .panel{animation:vt-enter .65s 220ms cubic-bezier(.2,.7,.25,1) both}
      .vt-child-switch{animation:vt-child-switch .36s cubic-bezier(.2,.7,.25,1)}
      @keyframes vt-enter{from{opacity:0;transform:translateY(13px)}to{opacity:1;transform:translateY(0)}}
      @keyframes vt-child-switch{50%{opacity:.55;transform:translateY(4px) scale(.995)}}
    }
  `;

  document.head.append(style);

  const childCard = $("childCard");

  if (!$("childSelector")) {
    childCard.insertAdjacentHTML("beforebegin", `
      <div class="vt-family-bar" id="familyBar">
        <label for="childSelector">Viewing child
          <select id="childSelector" aria-label="Choose a child"></select>
        </label>
        <span class="vt-family-count" id="familyCount"></span>
        <button class="vt-family-add" id="addAnotherChildButton" type="button">＋ Add another child</button>
      </div>
    `);
  }

  if (!$("milestoneBadges")) {
    $("timeline").insertAdjacentHTML(
      "afterend",
      '<div class="vt-badges" id="milestoneBadges" aria-live="polite"></div>'
    );
  }

  if (!$("completionProgress")) {
    const completedCard = $("completedCount").closest(".summary-card");
    const note = document.createElement("small");
    note.id = "completionProgress";
    note.className = "vt-progress-note";

    const track = document.createElement("div");
    track.className = "vt-progress-track";
    track.setAttribute("aria-label", "Milestone completion progress");
    track.innerHTML = "<i></i>";

    completedCard.append(note, track);
  }

  if (!$("signinPromptDialog")) {
    document.body.insertAdjacentHTML("beforeend", `
      <dialog id="signinPromptDialog">
        <div class="vt-signin-copy">
          <span class="vt-signin-icon" aria-hidden="true">♙</span>
          <h2>Sign in as a parent first</h2>
          <p>Your children's profiles are saved to your parent account. Sign in to view or add a child.</p>
          <div class="vt-signin-actions">
            <button class="vt-signin-cancel" id="signinPromptCancel" type="button">Not now</button>
            <button class="vt-signin-go" id="signinPromptGo" type="button">Parent sign in</button>
          </div>
        </div>
      </dialog>
    `);
  }

  $("childSelector").addEventListener("change", () => {
    const selected = childProfiles.find(
      (child) => child.childId === $("childSelector").value
    );

    if (!selected) return;

    activeChild = selected;

    const card = $("childCard");
    card.classList.remove("vt-child-switch");
    void card.offsetWidth;
    card.classList.add("vt-child-switch");

    updateSummary();

    if (API) {
      void refreshCloud();
    }
  });

  $("addAnotherChildButton").addEventListener("click", openAddChild);

  $("signinPromptCancel").addEventListener("click", () =>
    $("signinPromptDialog").close()
  );

  $("signinPromptGo").addEventListener("click", async () => {
    $("signinPromptDialog").close();

    if (!LOGIN_URL || !CLIENT_ID) {
      showToast(
        "Sign-in unavailable",
        "Cognito is not configured for this website yet."
      );
      return;
    }

    try {
      await signIn();
    } catch (error) {
      showToast("Sign-in unavailable", error.message);
    }
  });

  requestAnimationFrame(() =>
    document.body.classList.add("vt-dashboard-ready")
  );
}

function renderChildSwitcher() {
  const bar = $("familyBar");
  const selector = $("childSelector");

  if (!bar || !selector) return;

  bar.hidden = childProfiles.length === 0;

  selector.innerHTML = childProfiles.map((child) =>
    `<option value="${safeText(child.childId)}">${safeText(child.displayName)}</option>`
  ).join("");

  if (activeChild) {
    selector.value = activeChild.childId;
  }

  $("familyCount").textContent =
    `${childProfiles.length} ${childProfiles.length === 1 ? "child" : "children"} in your family`;

  $("addAnotherChildButton").textContent = childProfiles.length
    ? "＋ Add another child"
    : "＋ Add a child";

  $("addChildButton").innerHTML = childProfiles.length
    ? "<span>＋</span> Add another child"
    : "<span>＋</span> Add a child";
}

function renderMilestoneBadges(done, total) {
  const container = $("milestoneBadges");
  if (!container) return;

  const badges = [
    { at: 1, icon: "✦", label: "First milestone" },
    { at: Math.ceil(total / 2), icon: "★", label: "Halfway there" },
    { at: total, icon: "🏆", label: "Trail complete" }
  ];

  const unique = badges.filter((badge, index, all) =>
    total > 0 && all.findIndex((item) => item.at === badge.at) === index
  );

  container.innerHTML = unique.map((badge) => {
    const earned = done >= badge.at;

    return `<span class="vt-badge ${earned ? "is-earned" : ""}" title="${earned ? "Unlocked" : `${badge.at} milestones needed`}">${badge.icon} ${badge.label}</span>`;
  }).join("");
}

function openAddChild() {
  if (API && !accessToken) {
    openAnimatedDialog($("signinPromptDialog"));
    return;
  }

  const title = $("childForm").querySelector("h2");
  const submit = $("childForm").querySelector("button.primary-button");

  title.textContent = childProfiles.length ? "Add another child" : "Add a child";

  submit.innerHTML = childProfiles.length
    ? "Add child to my family <span>→</span>"
    : "Create demo profile <span>→</span>";

  openAnimatedDialog($("childDialog"));
}

function upcomingDose() {
  return activeChild?.doses.find((dose) => dose.status !== "complete") || null;
}

function updateSummary() {
  const done = activeChild.doses.filter((dose) => dose.status === "complete").length;
  const next = upcomingDose();

  $("childrenTotal").textContent = String(childProfiles.length || 1);
  $("completedCount").innerHTML =
    `${done} <small>/ ${activeChild.doses.length}</small>`;

  const remaining = Math.max(0, activeChild.doses.length - done);

  $("completionProgress").textContent = remaining
    ? `${done} of ${activeChild.doses.length} recorded · ${remaining} to go for ${activeChild.displayName}`
    : `All ${activeChild.doses.length} milestones recorded for ${activeChild.displayName}!`;

  $("completionProgress").nextElementSibling.querySelector("i").style.width =
    `${activeChild.doses.length ? Math.round(done / activeChild.doses.length * 100) : 0}%`;

  renderMilestoneBadges(done, activeChild.doses.length);
  renderChildSwitcher();

  $("childName").textContent = activeChild.displayName;

  const avatar = $("childCard").querySelector(".child-avatar");

  if (avatar) {
    avatar.textContent = (activeChild.displayName || "D")
      .trim()
      .charAt(0)
      .toUpperCase();
  }

  $("childMeta").innerHTML =
    `${safeText(ageLabel(activeChild.dateOfBirth))} <span>•</span> Fictional demo profile`;

  $("childStatus").textContent =
    next && new Date(next.dueAt) < new Date() ? "Needs review" : "On track";

  $("childStatus").className =
    `status-pill ${next && new Date(next.dueAt) < new Date() ? "due-pill" : "ok-pill"}`;

  $("recordButton").disabled =
    recordingDose || Boolean(activeChild._cloudMissing) || !next;

  $("cardButton").disabled = Boolean(activeChild._cloudMissing);

  if (activeChild._cloudMissing) {
    $("runDemoButton").disabled = true;
    $("runDemoButton").innerHTML =
      "<span>＋</span> Add a demo profile to run AWS";
  }

  if (next) {
    const d = asDate(next.dueAt);

    $("dueDay").textContent =
      d.toLocaleDateString("en-PK", { day: "numeric" });

    $("dueMonth").textContent =
      d.toLocaleDateString("en-PK", { month: "short" }).toUpperCase();

    $("doseLabel").textContent = `${next.label} milestone`;
    $("vaccineNames").textContent = next.vaccines.join(" · ");
    $("nextDoseName").textContent =
      `${next.label} · ${next.vaccines.slice(0, 2).join(", ")}`;

    const days = Math.ceil((d - new Date()) / 86400000);

    $("nextDueText").textContent =
      days < 0
        ? "Needs review"
        : days === 0
          ? "Today"
          : `In ${days} day${days === 1 ? "" : "s"}`;
  } else {
    $("nextDueText").textContent = "All recorded";
    $("nextDoseName").textContent = "No upcoming milestone";
    $("doseLabel").textContent = "All starter milestones recorded";
    $("vaccineNames").textContent =
      "Check with your health worker for any additional doses.";
    $("recordButton").disabled = true;
  }

  const timeline = $("timeline");

  timeline.innerHTML = activeChild.doses.map((dose) =>
    `<span title="${safeText(dose.label)}" class="${
      dose.status === "complete"
        ? "complete"
        : dose.id === next?.id
          ? "current"
          : ""
    }"></span>`
  ).join("");

  if (!recordingDose) {
    timeline.style.setProperty(
      "--progress",
      timelineTarget(timeline, activeChild.doses, next) + "%"
    );
  }

  renderSchedule();
  renderActivity();
  renderQueue();
}

function renderSchedule() {
  $("scheduleList").innerHTML = activeChild.doses.map((dose) =>
    `<article class="schedule-row">
      <div class="schedule-age">${safeText(dose.label)}</div>
      <div class="schedule-vax">
        ${dose.vaccines.map((v) => `<span class="vax-chip">${safeText(v)}</span>`).join("")}
      </div>
      <div class="schedule-state">
        ${dose.status === "complete"
          ? "✓ Recorded"
          : `Due ${formatDate(dose.dueAt, { day: "numeric", month: "short", year: "numeric" })}`}
      </div>
    </article>`
  ).join("");
}

function renderActivity() {
  const items = [...(activeChild._events || [])]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 5);

  $("activityList").innerHTML = items.length
    ? items.map((e) =>
        `<div class="activity-item">
          <span class="activity-symbol ${safeText(e.kind)}">
            ${e.kind === "escalation" ? "↗" : e.kind === "reminder" ? "◷" : "✓"}
          </span>
          <div class="activity-copy">
            <b>${safeText(e.title)}</b>
            <small>
              ${formatDate(e.createdAt, {
                day: "numeric",
                month: "short",
                hour: "numeric",
                minute: "2-digit"
              })}
              · ${safeText(e.channel || "dashboard")}
            </small>
          </div>
        </div>`
      ).join("")
    : `<div class="empty-queue">No activity yet.</div>`;
}

function renderQueue() {
  const escalations = (activeChild._events || [])
    .filter((e) => e.kind === "escalation");

  $("followupCount").textContent = String(escalations.length);
  $("queueTotal").textContent = String(escalations.length);

  $("queueList").innerHTML = escalations.length
    ? escalations.map((e) =>
        `<div class="queue-card">
          <div class="child-avatar">${safeText(activeChild.displayName[0] || "D")}</div>
          <div>
            <b>${safeText(activeChild.displayName)} · follow-up</b>
            <p>
              ${safeText(e.title)} · ${formatDate(e.createdAt, {
                day: "numeric",
                month: "short",
                hour: "numeric",
                minute: "2-digit"
              })}
            </p>
          </div>
          <span class="status-pill due-pill">Needs contact</span>
        </div>`
      ).join("")
    : `<div class="empty-queue">
        <b>All clear for now</b>
        No demo follow-ups are waiting. Run the reminder demo to see the escalation path.
      </div>`;
}

function setStep(id, kind, time) {
  const row = $(id);

  row.classList.remove("current");
  row.classList.add(kind);
  row.querySelector("time").textContent = time;

  if (kind === "finished") {
    row.querySelector(".step-dot").textContent = "✓";
  }
}

function resetSteps() {
  [["reminderStep", "2", "Next"], ["checkStep", "3", "Queued"], ["escalationStep", "4", "Queued"]]
    .forEach(([id, number, time]) => {
      const row = $(id);
      row.className = "workflow-step";
      row.querySelector(".step-dot").textContent = number;
      row.querySelector("time").textContent = time;
    });

  $("reminderStep").classList.add("current");
}

function addLocalEvent(kind, title) {
  activeChild._events = activeChild._events || [];
  activeChild._events.unshift({
    kind,
    title,
    createdAt: new Date().toISOString(),
    channel: "dashboard demo"
  });

  localSave();
  updateSummary();
}

let toastTimer;

function animateFeedback(element, keyframes, duration) {
  if (!element || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return;
  }

  for (const animation of element.getAnimations()) {
    if (animation.id === "vaxtrail-feedback") {
      animation.cancel();
    }
  }

  const animation = element.animate(keyframes, {
    duration,
    easing: "cubic-bezier(.2, .75, .3, 1)"
  });

  animation.id = "vaxtrail-feedback";
}

function popFeedback(element, amount = 1.12) {
  animateFeedback(element, [
    { scale: 1 },
    { scale: amount, offset: 0.45 },
    { scale: 1 }
  ], 420);
}

function openAnimatedDialog(dialog) {
  if (!dialog.open) {
    dialog.showModal();
  }

  animateFeedback(dialog, [
    { opacity: 0, scale: 0.96, translate: "0 8px" },
    { opacity: 1, scale: 1, translate: "0 0" }
  ], 260);
}

function showToast(title, message) {
  $("toastTitle").textContent = title;
  $("toastMessage").textContent = message;

  const dialog = $("toastDialog");
  clearTimeout(toastTimer);
  openAnimatedDialog(dialog);

  toastTimer = setTimeout(() => {
    if (dialog.open) {
      dialog.close();
    }
  }, 3200);
}

function showCardLoading(cardTab) {
  const doc = cardTab.document;

  doc.title = "Loading vaccination card";
  doc.body.style.cssText =
    "min-height:100vh;margin:0;display:grid;place-items:center;" +
    "background:#eef7f3;color:#1f5f54;font:600 16px system-ui,sans-serif";

  const status = doc.createElement("div");
  status.setAttribute("role", "status");
  status.style.cssText =
    "display:flex;align-items:center;gap:12px;padding:18px 24px;" +
    "border:1px solid #b9d7ce;border-radius:14px;background:white";

  const indicator = doc.createElement("span");
  indicator.setAttribute("aria-hidden", "true");
  indicator.style.cssText =
    "width:12px;height:12px;border-radius:50%;background:#31836e";

  status.append(indicator, doc.createTextNode("Loading vaccination card…"));
  doc.body.replaceChildren(status);

  animateFeedback(status, [
    { opacity: 0, scale: 0.94 },
    { opacity: 1, scale: 1 }
  ], 250);

  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    indicator.animate([
      { opacity: 1, scale: 1 },
      { opacity: 0.4, scale: 0.76 },
      { opacity: 1, scale: 1 }
    ], { duration: 900, iterations: Infinity });
  }
}

const motionPreference = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function timelineTarget(timeline, doses, next) {
  const index = next ? doses.indexOf(next) : doses.length - 1;
  const dot = timeline.children[index];
  const bounds = timeline.getBoundingClientRect();

  if (dot && bounds.width > 0) {
    const dotBounds = dot.getBoundingClientRect();
    const percent =
      (dotBounds.left + dotBounds.width / 2 - bounds.left) /
      bounds.width *
      100;

    return Math.max(0, Math.min(100, percent));
  }

  return index / Math.max(1, doses.length - 1) * 100;
}

function trailSparkle() {
  const sparkle = document.createElement("span");

  sparkle.setAttribute("aria-hidden", "true");
  sparkle.textContent = "✦";
  sparkle.style.cssText =
    "position:fixed;z-index:1000;pointer-events:none;color:#ffda79;" +
    "font:700 23px/1 system-ui;text-shadow:0 0 5px #9b651d,0 0 13px #ffcf58;" +
    "transform:translate(-50%,-50%)";

  document.body.append(sparkle);
  return sparkle;
}

async function celebrateRecordedDose(startPercent) {
  const timeline = $("timeline");
  const childId = activeChild.childId;
  const destination = timelineTarget(
    timeline,
    activeChild.doses,
    upcomingDose()
  );
  const currentDot =
    timeline.querySelector(".current") || timeline.lastElementChild;

  if (
    !motionPreference() &&
    !document.hidden &&
    currentDot?.getBoundingClientRect().width &&
    startPercent < destination
  ) {
    const sparkle = trailSparkle();
    timeline.style.setProperty("--progress", startPercent + "%");

    try {
      await new Promise((resolve) => {
        const startTime = performance.now();

        function advance(time) {
          if (
            activeChild?.childId !== childId ||
            document.hidden ||
            motionPreference()
          ) {
            resolve();
            return;
          }

          const progress = Math.min(1, (time - startTime) / 1250);
          const eased = progress * progress * (3 - 2 * progress);
          const percent = startPercent + (destination - startPercent) * eased;

          timeline.style.setProperty("--progress", percent + "%");

          const bounds = timeline.getBoundingClientRect();
          const dot = currentDot.getBoundingClientRect();

          sparkle.style.left =
            (bounds.left + bounds.width * percent / 100) + "px";
          sparkle.style.top = (dot.top + dot.height / 2) + "px";
          sparkle.style.opacity =
            String(0.72 + 0.28 * Math.cos(progress * 24) ** 2);

          if (progress < 1) {
            requestAnimationFrame(advance);
          } else {
            resolve();
          }
        }

        requestAnimationFrame(advance);
      });
    } finally {
      sparkle.remove();
    }
  }

  if (activeChild?.childId !== childId) {
    return;
  }

  timeline.style.setProperty("--progress", destination + "%");
  popFeedback($("completedCount"), 1.14);
  popFeedback(currentDot, 1.35);

  const message = upcomingDose()
    ? "The next milestone is now visible in your care plan."
    : "All milestones in this demo care plan are recorded.";

  showToast("✓ Dose recorded!", message);

  if (!motionPreference()) {
    const title = $("toastTitle");

    animateFeedback(title, [
      { scale: 0.88, opacity: 0.6 },
      { scale: 1.08, offset: 0.58 },
      { scale: 1, opacity: 1 }
    ], 430);

    const colors = [
      "#218a73",
      "#bd8124",
      "#5ba792",
      "#cda44d",
      "#218a73",
      "#bd8124"
    ];

    const burst = document.createElement("span");
    burst.setAttribute("aria-hidden", "true");
    burst.style.cssText = "position:absolute;inset:0;pointer-events:none";

    $("toastDialog").append(burst);

    for (const [index, color] of colors.entries()) {
      const particle = document.createElement("span");
      particle.textContent = "✦";
      particle.style.cssText =
        "position:absolute;left:50%;top:40%;font-size:17px;color:" + color;

      burst.append(particle);

      const angle = index * Math.PI / 3;
      const x = Math.round(Math.cos(angle) * 85);
      const y = Math.round(Math.sin(angle) * 38);

      particle.animate([
        { opacity: 0, transform: "translate(-50%,-50%) scale(.3)" },
        { opacity: 1, offset: 0.30 },
        {
          opacity: 0,
          transform: "translate(" + x + "px," + y + "px) scale(.65)"
        }
      ], {
        duration: 675,
        easing: "ease-out",
        fill: "both"
      });
    }

    setTimeout(() => burst.remove(), 710);
  }
}

async function refreshCloud() {
  if (!API || !accessToken || !activeChild || recordingDose) {
    return;
  }

  const childId = activeChild.childId;

  try {
    const [childResult, eventResult] = await Promise.all([
      request("/children/" + encodeURIComponent(childId)),
      request("/children/" + encodeURIComponent(childId) + "/events")
    ]);

    if (recordingDose || activeChild?.childId !== childId) {
      return;
    }

    activeChild = {
      ...childResult.child,
      _events: eventResult.events || []
    };

    childProfiles = childProfiles.map((child) =>
      child.childId === childId ? activeChild : child
    );

    updateSummary();
  } catch (error) {
    console.error(error.message);
  }
}

async function load() {
  if (!API) {
    $("connectionText").textContent = "Local demo";
    childProfiles = localLoadAll();
    activeChild = childProfiles[0];
    updateSummary();
    return;
  }

  renderCloudEmpty("Sign in to view your records.");
  updateConnection("Sign-in required");

  if (!LOGIN_URL || !CLIENT_ID) {
    updateConnection("Cognito configuration missing");
    return;
  }

  authButton = document.createElement("button");
  authButton.type = "button";
  authButton.textContent = "Parent sign in";
  document.querySelector(".connection")
    .insertAdjacentElement("afterend", authButton);

  authButton.addEventListener("click", async () => {
    authButton.disabled = true;

    try {
      if (accessToken) {
        signOut();
      } else {
        await signIn();
      }
    } catch (error) {
      showToast("Sign-in unavailable", error.message);
      authButton.disabled = false;
    }
  });

  try {
    await finishSignIn();

    if (!accessToken) {
      return;
    }

    updateConnection("AWS connected");

    const data = await request("/children");

    if (data.children?.length) {
      childProfiles = data.children;
      activeChild = childProfiles[0];
      activeChild._events = [];
      updateSummary();

      $("runDemoButton").disabled = false;
      await refreshCloud();
    } else {
      renderCloudEmpty(
        "No child records yet. Add a fictional demo profile to start."
      );
    }

    if (accessToken) {
      poller = setInterval(refreshCloud, 2500);
    }
  } catch (error) {
    showToast("Could not load VaxTrail", error.message);
  }
}

function openView(name) {
  document.querySelectorAll(".view").forEach((view) =>
    view.classList.remove("active")
  );

  document.querySelectorAll(".nav-item").forEach((view) =>
    view.classList.toggle("active", view.dataset.view === name)
  );

  $(`${name}View`).classList.add("active");

  $("crumb").textContent =
    name === "overview"
      ? "Overview"
      : name === "schedule"
        ? "Vaccine schedule"
        : "Follow-up queue";

  window.scrollTo({ top: 0, behavior: "smooth" });
}

document.querySelectorAll(".nav-item").forEach((button) =>
  button.addEventListener("click", () => openView(button.dataset.view))
);

document.querySelectorAll("[data-open]").forEach((button) =>
  button.addEventListener("click", () => openView(button.dataset.open))
);

ensureDashboardExtras();

$("addChildButton").addEventListener("click", openAddChild);

$("dismissBanner").addEventListener("click", () =>
  document.querySelector(".demo-banner").remove()
);

$("toastClose").addEventListener("click", () =>
  $("toastDialog").close()
);

$("bellButton").addEventListener("click", () =>
  openView("followup")
);

$("childForm").addEventListener("submit", async (event) => {
  event.preventDefault();

  const formElement = event.currentTarget;
  const form = new FormData(formElement);

  const data = {
    displayName: form.get("displayName"),
    dateOfBirth: form.get("dateOfBirth"),
    parentEmail: form.get("parentEmail"),
    workerEmail: form.get("workerEmail"),
    demoConsent: form.get("demoConsent") === "on"
  };

  try {
    if (API) {
      const result = await request("/children", {
        method: "POST",
        body: JSON.stringify(data)
      });

      activeChild = result.child;
      activeChild._events = [];

      childProfiles = [
        activeChild,
        ...childProfiles.filter((child) => child.childId !== activeChild.childId)
      ];
    } else {
      activeChild = {
        childId: `local-${crypto.randomUUID()}`,
        displayName: data.displayName,
        dateOfBirth: data.dateOfBirth,
        demoOnly: true,
        _events: [],
        doses: schedule.map((dose) => ({
          id: dose.id,
          label: dose.label,
          vaccines: dose.vaccines,
          dueAt: milestoneDue(data.dateOfBirth, dose).toISOString(),
          status: "upcoming"
        }))
      };

      childProfiles = [activeChild, ...childProfiles];
      localSave();
    }

    activeChild._cloudMissing = false;

    $("childDialog").close();
    formElement.reset();
    updateSummary();

    popFeedback($("childName"), 1.07);

    $("runDemoButton").disabled = false;
    $("runDemoButton").innerHTML =
      "<span>▶</span> Run live reminder demo";

    showToast(
      "Demo profile created",
      "Your vaccination milestone trail is ready."
    );
  } catch (error) {
    showToast("Could not add profile", error.message);
  }
});

$("recordButton").addEventListener("click", async () => {
  const dose = upcomingDose();

  if (!activeChild || !dose || recordingDose) {
    return;
  }

  prepareDoseSound();

  const button = $("recordButton");
  const startPercent =
    parseFloat($("timeline").style.getPropertyValue("--progress")) || 0;

  recordingDose = true;
  button.disabled = true;

  try {
    if (API) {
      const childId = encodeURIComponent(activeChild.childId);
      const doseId = encodeURIComponent(dose.id);
      const previousEvents = activeChild._events || [];

      const result = await request(
        "/children/" + childId + "/doses/" + doseId + "/complete",
        {
          method: "POST",
          body: "{}"
        }
      );

      activeChild = { ...result.child, _events: previousEvents };

      childProfiles = childProfiles.map((child) =>
        child.childId === activeChild.childId ? activeChild : child
      );
    } else {
      dose.status = "complete";
      dose.completedAt = new Date().toISOString();

      activeChild._events = activeChild._events || [];
      activeChild._events.unshift({
        kind: "dose-recorded",
        title: dose.label + " milestone recorded",
        createdAt: dose.completedAt,
        channel: "dashboard demo"
      });

      localSave();
    }

    playDoseSound();
    updateSummary();
    await celebrateRecordedDose(startPercent);
  } catch (error) {
    showToast("Could not record dose", error.message);
  } finally {
    recordingDose = false;
    button.disabled = !activeChild || !upcomingDose();
    void refreshCloud();
  }
});

$("cardButton").addEventListener("click", async () => {
  const child = activeChild;

  if (!child) {
    return;
  }

  const cardTab = window.open("about:blank", "_blank");

  if (!cardTab) {
    showToast("Popup blocked", "Allow popups for this site and try again.");
    return;
  }

  cardTab.opener = null;

  try {
    if (API) {
      showCardLoading(cardTab);

      const { url } = await request(
        "/children/" + encodeURIComponent(child.childId) + "/card"
      );

      const pdfUrl = new URL(url);

      if (pdfUrl.protocol !== "https:") {
        throw new Error("Invalid card URL.");
      }

      cardTab.location.replace(pdfUrl.href);
      return;
    }

    const doc = cardTab.document;
    doc.title = "VaxTrail vaccination card";

    const heading = doc.createElement("h1");
    heading.textContent = "VaxTrail · Vaccination Record";

    const profile = doc.createElement("p");
    profile.textContent =
      "Fictional demo profile: " +
      child.displayName +
      " · Date of birth: " +
      child.dateOfBirth;

    const list = doc.createElement("ul");

    for (const dose of child.doses) {
      const item = doc.createElement("li");
      const status = dose.status === "complete" ? "Recorded" : "Upcoming";

      item.textContent =
        dose.label + " — " + status + " — " + formatDate(dose.dueAt);

      list.append(item);
    }

    const note = doc.createElement("p");
    note.textContent =
      "Demo only. Confirm the applicable schedule with a qualified health worker.";

    doc.body.replaceChildren(heading, profile, list, note);
    cardTab.print();
  } catch (error) {
    cardTab.close();
    showToast("Card unavailable", error.message);
  }
});

$("runDemoButton").addEventListener("click", async () => {
  if (!activeChild) {
    return;
  }

  const button = $("runDemoButton");

  button.disabled = true;
  button.textContent = "Starting reminder workflow…";
  resetSteps();

  if (API) {
    try {
      await request(`/children/${activeChild.childId}/demo`, {
        method: "POST",
        body: "{}"
      });

      button.innerHTML = "<span>◷</span> Workflow running in AWS";

      setTimeout(() => setStep("reminderStep", "finished", "Sent"), 4500);

      setTimeout(() => {
        setStep("checkStep", "finished", "Unconfirmed");
        $("escalationStep").classList.add("current");
      }, 11500);

      setTimeout(() => {
        setStep("escalationStep", "finished", "Escalated");
        button.innerHTML = "<span>✓</span> Run demo again";
        button.disabled = !activeChild;
        refreshCloud();
      }, 23000);
    } catch (error) {
      showToast("Could not start workflow", error.message);
      button.innerHTML = "<span>▶</span> Run live reminder demo";
      button.disabled = !activeChild;
    }
  } else {
    setTimeout(() => {
      addLocalEvent("reminder", "Parent reminder sent for the upcoming milestone");
      setStep("reminderStep", "finished", "Sent");
      $("checkStep").classList.add("current");
    }, 1200);

    setTimeout(() => {
      setStep("checkStep", "finished", "Unconfirmed");
      $("escalationStep").classList.add("current");
    }, 3500);

    setTimeout(() => {
      addLocalEvent("escalation", "Health-worker follow-up requested");
      setStep("escalationStep", "finished", "Escalated");
      button.innerHTML = "<span>✓</span> Run demo again";
      button.disabled = false;
    }, 6000);
  }
});
function setupThemeToggle() {
  const themeStyle = document.createElement("style");
  themeStyle.textContent = `
    .vt-theme-toggle{width:34px;height:34px;display:grid;place-items:center;border:1px solid #dfe8e1;border-radius:10px;background:#fff;color:#286b59;font-size:17px;transition:transform .2s,background .2s}
    .vt-theme-toggle:hover{transform:rotate(-10deg) scale(1.06)}
    :root[data-vt-theme="dark"]{--ink:#e5eee8;--muted:#a7b4ac;--line:#35463d;--paper:#111a16;--green:#72c2a0;--mint:#20382e;--lilac:#302b48;--peach:#3a2b23;--shadow:0 14px 40px rgba(0,0,0,.22);color-scheme:dark}
    :root[data-vt-theme="dark"] body{background:#111a16;color:#e5eee8}
    :root[data-vt-theme="dark"] .sidebar,:root[data-vt-theme="dark"] .topbar{background:#17231d;border-color:#2c3b33}
    :root[data-vt-theme="dark"] .brand,:root[data-vt-theme="dark"] .breadcrumb b,:root[data-vt-theme="dark"] h1,:root[data-vt-theme="dark"] h2,:root[data-vt-theme="dark"] h3{color:#e5eee8}
    :root[data-vt-theme="dark"] .summary-card.white,:root[data-vt-theme="dark"] .child-card,:root[data-vt-theme="dark"] .panel,:root[data-vt-theme="dark"] .help-card,:root[data-vt-theme="dark"] .queue-toolbar,:root[data-vt-theme="dark"] .queue-card,:root[data-vt-theme="dark"] .schedule-row,:root[data-vt-theme="dark"] .empty-queue,:root[data-vt-theme="dark"] .vt-family-bar{background:#1a2821;border-color:#304238;color:#e5eee8}
    :root[data-vt-theme="dark"] .summary-card.cream{background:#29271e;border-color:#423d2b}
    :root[data-vt-theme="dark"] .demo-banner,:root[data-vt-theme="dark"] .source-note{background:#302a1d;border-color:#51462b;color:#e2d5ae}
    :root[data-vt-theme="dark"] .lead,:root[data-vt-theme="dark"] .panel-copy,:root[data-vt-theme="dark"] .child-main p,:root[data-vt-theme="dark"] .dose-detail>span,:root[data-vt-theme="dark"] .activity-copy small,:root[data-vt-theme="dark"] .empty-queue,:root[data-vt-theme="dark"] footer,:root[data-vt-theme="dark"] .queue-card p{color:#a6b4ac}
    :root[data-vt-theme="dark"] .child-divider,:root[data-vt-theme="dark"] .activity-item,:root[data-vt-theme="dark"] .timeline-wrap{border-color:#304238}
    :root[data-vt-theme="dark"] .outline-button,:root[data-vt-theme="dark"] .vt-family-bar select,:root[data-vt-theme="dark"] #childForm label input:not([type=checkbox]){background:#142019;border-color:#3a4d42;color:#e5eee8}
    :root[data-vt-theme="dark"] .soft-button,:root[data-vt-theme="dark"] .demo-button,:root[data-vt-theme="dark"] .vt-family-add{background:#20382e;border-color:#365646;color:#a9dfc2}
    :root[data-vt-theme="dark"] .timeline,:root[data-vt-theme="dark"] .mini-progress,:root[data-vt-theme="dark"] .vt-progress-track{background:#34453b}
    :root[data-vt-theme="dark"] .timeline span{background:#1a2821;border-color:#607166}
    :root[data-vt-theme="dark"] .timeline span.complete{background:#69ad88;border-color:#69ad88}
    :root[data-vt-theme="dark"] .timeline span.current{background:#403821;border-color:#d6a34e}
    :root[data-vt-theme="dark"] .workflow-step b,:root[data-vt-theme="dark"] .activity-copy b,:root[data-vt-theme="dark"] .schedule-age,:root[data-vt-theme="dark"] .queue-stat strong{color:#dce9e1}
    :root[data-vt-theme="dark"] .workflow-step small,:root[data-vt-theme="dark"] .workflow-step time,:root[data-vt-theme="dark"] .schedule-state{color:#9eada4}
    :root[data-vt-theme="dark"] dialog{background:#1a2821;color:#e5eee8}
    :root[data-vt-theme="dark"] .toast-content p,:root[data-vt-theme="dark"] #childForm>p,:root[data-vt-theme="dark"] #childForm label small{color:#a6b4ac}
    :root[data-vt-theme="dark"] .vt-badge{background:#202c25;border-color:#3a4b40;color:#a5b2aa}
    :root[data-vt-theme="dark"] .vt-badge.is-earned{background:#3a321f;border-color:#66532a;color:#f0d58d}
    :root[data-vt-theme="dark"] .vt-theme-toggle{background:#26362d;border-color:#43594b;color:#ffe29a}
    :root[data-vt-theme="dark"] .top-avatar{background:#342f4a;color:#d2c7ff}
    :root[data-vt-theme="dark"] .date-tile{background:#302c48;color:#d2c7ff}
    :root[data-vt-theme="dark"] .vax-chip{background:#26362d;color:#c0cec5}
    :root[data-vt-theme="dark"] .activity-symbol{background:#26382e;color:#9bd2ae}
    :root[data-vt-theme="dark"] .activity-symbol.reminder{background:#302c48;color:#c9bfff}
    :root[data-vt-theme="dark"] .activity-symbol.escalation{background:#402e24;color:#edb18b}
    :root[data-vt-theme="dark"] .nav-item{color:#afbeb5}
    :root[data-vt-theme="dark"] .nav-item.active{background:#24463a;color:#c2efd5}
    :root[data-vt-theme="dark"] .text-button,:root[data-vt-theme="dark"] .activity-link,:root[data-vt-theme="dark"] .help-card a,:root[data-vt-theme="dark"] footer a{color:#83cba6}
    :root[data-vt-theme="dark"] :is(.schedule-row,.activity-item,.queue-card):hover{background-color:#24372e!important;box-shadow:0 8px 20px rgba(0,0,0,.3)}
    :root[data-vt-theme="dark"] .activity-item:hover .activity-copy b{color:#f3f8f4}
    :root[data-vt-theme="dark"] .activity-item:hover .activity-copy small{color:#c1d0c7}
    :root[data-vt-theme="dark"] .connection,:root[data-vt-theme="dark"] .breadcrumb{color:#afbeb5}
  `;

  document.head.append(themeStyle);

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.id = "themeToggle";
  toggle.className = "vt-theme-toggle";
  toggle.setAttribute("aria-pressed", "false");
  toggle.title = "Switch to dark theme";
  toggle.setAttribute("aria-label", "Switch to dark theme");
  document.querySelector(".top-actions").insertBefore(toggle, $("bellButton"));

  function applyTheme(theme) {
    const dark = theme === "dark";
    document.documentElement.dataset.vtTheme = dark ? "dark" : "light";
    toggle.textContent = dark ? "☀" : "☾";
    toggle.title = dark ? "Switch to light theme" : "Switch to dark theme";
    toggle.setAttribute("aria-label", toggle.title);
    toggle.setAttribute("aria-pressed", String(dark));
    localStorage.setItem("vaxtrail-theme", dark ? "dark" : "light");
  }

  applyTheme(localStorage.getItem("vaxtrail-theme") || "light");

  toggle.addEventListener("click", () => {
    applyTheme(
      document.documentElement.dataset.vtTheme === "dark" ? "light" : "dark"
    );
  });
}

setupThemeToggle();
load();