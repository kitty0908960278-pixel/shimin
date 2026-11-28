// ==========================================
// 多人連線：讀書室（邀請碼加入）＋即時查看朋友的專注狀態
// ==========================================
import { getApp } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js";
import {
    getFirestore, doc, collection, getDoc, setDoc, updateDoc, deleteDoc,
    onSnapshot, writeBatch, serverTimestamp, deleteField
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

// auth.js 已經初始化 Firebase，這裡直接沿用
const app = getApp();
const auth = getAuth(app);
const db = getFirestore(app);

const $ = (id) => document.getElementById(id);
const OFFLINE_AFTER = 5 * 60 * 1000;      // 超過 5 分鐘沒有回報就顯示離線
const HEARTBEAT_EVERY = 2 * 60 * 1000;    // 每 2 分鐘回報一次「我還在」
const SHARE_TASK_KEY = "tomodoro_share_task";
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 拿掉容易看錯的 0/O、1/I/L

let currentUser = null;
let myRooms = {};            // { roomId: { name } }
let currentRoomId = null;
let currentRoom = null;      // { name, inviteCode, ownerUid }
let members = [];
let unsubscribeMembers = null;
let tickTimer = null;
let heartbeatTimer = null;
let pushTimer = null;
let pendingInviteCode = new URLSearchParams(location.search).get("room");
let serverOffset = 0;        // 伺服器時間 - 這台裝置的時間（用來校正每台裝置時鐘不一樣的問題）
let cleanedRooms = new Set();

// 每個分頁有自己的編號（存在 sessionStorage，每個分頁各自一份）
// 同一個帳號開好幾個分頁或好幾台裝置時，各自寫自己的那一格，不會互相覆蓋
const DEVICE_KEY = "tomodoro_tab_id";
const DEVICE_ID = (() => {
    let id = sessionStorage.getItem(DEVICE_KEY);
    if (!id) {
        id = "t" + Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => n.toString(36)).join("").slice(0, 12);
        sessionStorage.setItem(DEVICE_KEY, id);
    }
    return id;
})();

// ---------- 小工具 ----------
function goToPage(pageId) {
    const navItem = [...document.querySelectorAll(".nav-item")]
        .find((item) => (item.getAttribute("onclick") || "").includes(`'${pageId}'`));
    if (navItem) navItem.click();
    else window.switchPage(pageId);
}

function getLocalDateKey(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatClock(ms) {
    const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
    return `${String(Math.floor(totalSeconds / 60)).padStart(2, "0")}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

function formatHoursMinutes(ms) {
    const totalMinutes = Math.floor(Math.max(0, ms) / 60000);
    return `${Math.floor(totalMinutes / 60)}:${String(totalMinutes % 60).padStart(2, "0")}`;
}

function toMillis(value) {
    if (!value) return 0;
    if (typeof value === "number") return value;
    if (value.toMillis) return value.toMillis();
    return new Date(value).getTime();
}

function makeInviteCode() {
    let code = "";
    const random = crypto.getRandomValues(new Uint32Array(6));
    random.forEach((n) => { code += CODE_CHARS[n % CODE_CHARS.length]; });
    return code;
}

function showMessage(text, isError = false) {
    const el = $("rooms-message");
    el.textContent = text;
    el.classList.toggle("is-error", isError);
}

function toast(text) {
    const el = $("room-toast");
    el.textContent = text;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { el.textContent = ""; }, 2500);
}

function friendlyError(error) {
    const code = error && error.code ? error.code : "";
    if (code === "permission-denied") return "沒有權限，請確認 Firestore 規則已更新。";
    if (code === "unavailable") return "連線不穩定，請稍後再試。";
    return "發生錯誤，請稍後再試。";
}

// ---------- 我的公開狀態 ----------
function isSharingTask() {
    return localStorage.getItem(SHARE_TASK_KEY) === "true";
}

function myProfile() {
    const profile = window.tomodoroProfile || {};
    return {
        nickname: profile.nickname || (currentUser && currentUser.displayName) || "Tomodoro 使用者",
        photo: profile.photo || (currentUser && currentUser.photoURL) || ""
    };
}

// 這台裝置的狀態
// 不存「幾點結束」，改存「還剩多久」＋伺服器時間（lastSeen），
// 朋友那邊用伺服器時間換算，就不會受到各自電腦時鐘不準的影響
// 記住這個分頁「最後一次操作」的時間（開始、暫停、切換專注／休息、重置）
// 定時回報不算操作，所以這個時間只有在狀態真的改變時才會更新
let lastStatusKey = "";
let statusChangedAt = Date.now();

function myDeviceEntry(statusOverride) {
    const timer = window.getTimerState ? window.getTimerState() : { status: "idle", todayFocusMs: 0 };
    const now = Date.now();
    const status = statusOverride || timer.status;
    let remainingMs = null;
    if ((status === "focusing" || status === "break") && timer.phaseEndsAt) remainingMs = Math.max(0, timer.phaseEndsAt - now);
    else if (status === "paused") remainingMs = timer.remainingMs || null;

    const statusKey = `${status}|${timer.phaseEndsAt || ""}|${status === "paused" ? timer.remainingMs : ""}`;
    if (statusKey !== lastStatusKey && status !== "offline") {
        lastStatusKey = statusKey;
        statusChangedAt = now;
    }
    return {
        changedAgoMs: now - statusChangedAt,
        status,
        remainingMs,
        taskName: isSharingTask() ? (timer.taskName || "") : "",
        todayFocusMs: timer.todayFocusMs || 0,
        todayKey: getLocalDateKey(),
        statusUpdatedAt: now,
        lastSeen: serverTimestamp()
    };
}

function myMemberFields(statusOverride) {
    return {
        ...myProfile(),
        lastSeen: serverTimestamp(),
        devices: { [DEVICE_ID]: myDeviceEntry(statusOverride) }
    };
}

// 把我的最新狀態寫到每一個我加入的讀書室（只寫自己這台裝置的那一格）
async function pushMyStatus(statusOverride) {
    clearTimeout(pushTimer);
    pushTimer = null;
    if (!currentUser) return;
    const fields = myMemberFields(typeof statusOverride === "string" ? statusOverride : undefined);
    await Promise.all(Object.keys(myRooms).map((roomId) =>
        setDoc(doc(db, "rooms", roomId, "members", currentUser.uid), fields, { merge: true })
            .catch((error) => console.warn("更新讀書室狀態失敗", roomId, error))
    ));
}

function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushMyStatus, 400);
}

window.addEventListener("tomodoro:timer", () => schedulePush());
window.addEventListener("tomodoro:user", () => schedulePush());
window.addEventListener("pagehide", () => {
    if (currentUser && Object.keys(myRooms).length) pushMyStatus("offline");
});
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    renderMembers();   // 切回來時馬上重畫，不要讓畫面停在背景時最後一次的數字
    if (currentUser) pushMyStatus();
    // 註：切到背景時不送「離線」，手機關螢幕讀書時才不會被誤判
});

// ---------- 登入狀態 ----------
onAuthStateChanged(auth, async (user) => {
    currentUser = user;
    closeRoom();
    clearInterval(heartbeatTimer);
    $("rooms-login-hint").hidden = !!user;
    $("rooms-lobby").hidden = !user;
    $("room-view").hidden = true;

    if (!user) {
        myRooms = {};
        if (pendingInviteCode) goToPage("page-rooms");
        return;
    }

    try {
        const snap = await getDoc(doc(db, "users", user.uid));
        myRooms = (snap.exists() && snap.data().rooms) || {};
    } catch (error) {
        console.error(error);
        myRooms = {};
    }
    renderRoomList();
    pushMyStatus();
    heartbeatTimer = setInterval(() => pushMyStatus(), HEARTBEAT_EVERY);

    // 從邀請連結進來：自動帶入邀請碼
    if (pendingInviteCode) {
        $("room-code-input").value = pendingInviteCode.toUpperCase();
        pendingInviteCode = null;
        history.replaceState(null, "", location.pathname);
        goToPage("page-rooms");
        showMessage("已帶入朋友的邀請碼，按「加入」就能進入讀書室。");
    }
});

$("rooms-go-login-btn").addEventListener("click", () => goToPage("page-profile"));

// ---------- 讀書室列表 ----------
function renderRoomList() {
    const list = $("rooms-list");
    list.innerHTML = "";
    const entries = Object.entries(myRooms).sort((a, b) => (b[1].joinedAt || 0) - (a[1].joinedAt || 0));
    if (entries.length === 0) {
        const empty = document.createElement("p");
        empty.className = "rooms-empty";
        empty.textContent = "還沒有加入任何讀書室，建立一個或輸入朋友的邀請碼吧！";
        list.appendChild(empty);
        return;
    }
    entries.forEach(([roomId, info]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "room-list-item";
        const icon = document.createElement("span");
        icon.className = "room-list-icon";
        icon.innerHTML = '<i class="fa-solid fa-book-open"></i>';
        const name = document.createElement("span");
        name.className = "room-list-name";
        name.textContent = info.name || "讀書室";
        const arrow = document.createElement("i");
        arrow.className = "fa-solid fa-chevron-right room-list-arrow";
        button.append(icon, name, arrow);
        button.addEventListener("click", () => openRoom(roomId));
        list.appendChild(button);
    });
}

async function rememberRoom(roomId, name) {
    myRooms[roomId] = { name, joinedAt: Date.now() };
    await setDoc(doc(db, "users", currentUser.uid), { rooms: { [roomId]: myRooms[roomId] } }, { merge: true });
    renderRoomList();
}

// 建立讀書室
$("room-create-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentUser) return;
    const name = $("room-name-input").value.trim();
    if (!name) return;
    showMessage("建立中…");

    for (let attempt = 0; attempt < 3; attempt++) {
        const roomRef = doc(collection(db, "rooms"));
        const code = makeInviteCode();
        try {
            const batch = writeBatch(db);
            batch.set(roomRef, { name, ownerUid: currentUser.uid, inviteCode: code, createdAt: serverTimestamp() });
            batch.set(doc(db, "inviteCodes", code), { roomId: roomRef.id, ownerUid: currentUser.uid });
            batch.set(doc(db, "rooms", roomRef.id, "members", currentUser.uid), {
                ...myMemberFields(), inviteCode: code, joinedAt: serverTimestamp()
            });
            await batch.commit();
            await rememberRoom(roomRef.id, name);
            $("room-name-input").value = "";
            showMessage("");
            openRoom(roomRef.id);
            return;
        } catch (error) {
            // 邀請碼剛好重複時會被規則擋下，換一組再試
            if (attempt === 2) {
                console.error(error);
                showMessage(friendlyError(error), true);
            }
        }
    }
});

// 用邀請碼加入
$("room-code-input").addEventListener("input", (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
});

$("room-join-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentUser) return;
    const code = $("room-code-input").value.trim().toUpperCase();
    if (code.length !== 6) {
        showMessage("邀請碼是 6 個英文或數字。", true);
        return;
    }
    showMessage("加入中…");
    try {
        const codeSnap = await getDoc(doc(db, "inviteCodes", code));
        if (!codeSnap.exists()) {
            showMessage("找不到這個邀請碼，請再確認一次。", true);
            return;
        }
        const roomId = codeSnap.data().roomId;
        if (!myRooms[roomId]) {
            await setDoc(doc(db, "rooms", roomId, "members", currentUser.uid), {
                ...myMemberFields(), inviteCode: code, joinedAt: serverTimestamp()
            });
            const roomSnap = await getDoc(doc(db, "rooms", roomId));
            await rememberRoom(roomId, roomSnap.exists() ? roomSnap.data().name : "讀書室");
        }
        $("room-code-input").value = "";
        showMessage("");
        openRoom(roomId);
    } catch (error) {
        console.error(error);
        showMessage(friendlyError(error), true);
    }
});

// ---------- 讀書室內 ----------
async function openRoom(roomId) {
    closeRoom();
    currentRoomId = roomId;
    $("rooms-lobby").hidden = true;
    $("room-view").hidden = false;
    $("room-name").textContent = (myRooms[roomId] && myRooms[roomId].name) || "讀書室";
    $("room-code").textContent = "";
    $("room-member-count").textContent = "";
    $("room-members").innerHTML = "";
    $("share-task-toggle").checked = isSharingTask();

    try {
        const roomSnap = await getDoc(doc(db, "rooms", roomId));
        if (!roomSnap.exists()) throw new Error("room-missing");
        currentRoom = roomSnap.data();
        $("room-name").textContent = currentRoom.name;
        $("room-code").textContent = currentRoom.inviteCode;
    } catch (error) {
        console.error(error);
        backToLobby("這個讀書室已經不存在，或你已經不是成員了。");
        return;
    }

    // 監聽成員：任何人狀態一改變，這裡就會收到最新資料
    unsubscribeMembers = onSnapshot(
        collection(db, "rooms", roomId, "members"),
        (snap) => {
            members = snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
            updateServerOffset();
            cleanOldDevices(roomId);
            renderMembers();
        },
        (error) => {
            console.error(error);
            backToLobby("無法讀取這個讀書室。");
        }
    );
    tickTimer = setInterval(renderMembers, 1000);
}

function closeRoom() {
    if (unsubscribeMembers) unsubscribeMembers();
    unsubscribeMembers = null;
    clearInterval(tickTimer);
    tickTimer = null;
    currentRoomId = null;
    currentRoom = null;
    members = [];
}

function backToLobby(message = "") {
    closeRoom();
    $("room-view").hidden = true;
    $("rooms-lobby").hidden = !currentUser;
    renderRoomList();
    showMessage(message, !!message);
}

$("room-back-btn").addEventListener("click", () => backToLobby());

$("room-copy-btn").addEventListener("click", async () => {
    if (!currentRoom) return;
    const link = `${location.origin}${location.pathname}?room=${currentRoom.inviteCode}`;
    try {
        await navigator.clipboard.writeText(link);
        toast("已複製邀請連結");
    } catch {
        prompt("複製這個連結傳給朋友：", link);
    }
});

$("share-task-toggle").addEventListener("change", (e) => {
    localStorage.setItem(SHARE_TASK_KEY, String(e.target.checked));
    pushMyStatus();
    toast(e.target.checked ? "朋友會看到你的任務名稱" : "已隱藏任務名稱");
});

$("room-leave-btn").addEventListener("click", async () => {
    if (!currentUser || !currentRoomId) return;
    if (!confirm("確定要離開這個讀書室嗎？之後可以再用邀請碼加入。")) return;
    const roomId = currentRoomId;
    try {
        await deleteDoc(doc(db, "rooms", roomId, "members", currentUser.uid));
        await updateDoc(doc(db, "users", currentUser.uid), { [`rooms.${roomId}`]: deleteField() });
        delete myRooms[roomId];
        backToLobby();
        showMessage("已離開讀書室。");
    } catch (error) {
        console.error(error);
        toast(friendlyError(error));
    }
});

// ---------- 時間校正 ----------
// 從「我自己剛寫入的資料」算出：伺服器時間 - 我的時間
function updateServerOffset() {
    const me = currentUser && members.find((m) => m.uid === currentUser.uid);
    const entry = me && me.devices && me.devices[DEVICE_ID];
    const server = entry && toMillis(entry.lastSeen);
    if (server && entry.statusUpdatedAt) serverOffset = server - entry.statusUpdatedAt;
}

// 刪掉自己已經關掉的分頁紀錄（離線超過 10 分鐘，或超過 2 天沒消息）
function cleanOldDevices(roomId) {
    if (cleanedRooms.has(roomId) || !currentUser) return;
    const me = members.find((m) => m.uid === currentUser.uid);
    if (!me || !me.devices) return;
    cleanedRooms.add(roomId);
    const old = Object.entries(me.devices)
        .filter(([id, d]) => {
            if (id === DEVICE_ID) return false;
            const age = Date.now() + serverOffset - (toMillis(d.lastSeen) || 0);
            return (d.status === "offline" && age > 10 * 60 * 1000) || age > 2 * 24 * 60 * 60 * 1000;
        })
        .map(([id]) => id);
    if (old.length === 0) return;
    const updates = {};
    old.forEach((id) => { updates[`devices.${id}`] = deleteField(); });
    updateDoc(doc(db, "rooms", roomId, "members", currentUser.uid), updates).catch(() => {});
}

// ---------- 判斷每個人現在的狀態 ----------
// 規則（所有時間都換算成伺服器時間來比）：
// - 主動關掉網站：會送出 offline，馬上顯示離線
// - 專注中／休息中：以這一段的結束時間為準（手機關螢幕時程式會暫停、不會回報），
//   結束時間過了 5 分鐘還沒有新消息才算離線
// - 閒置／暫停：超過 5 分鐘沒有回報就算離線
// - 同一個人開好幾台裝置：取「最活躍」的那台（專注中 > 休息中 > 暫停中 > 閒置 > 離線）
const STATUS_TEXT = {
    focusing: "專注中",
    break: "休息中",
    paused: "暫停中",
    idle: "閒置",
    offline: "離線"
};
const STATUS_ORDER = { focusing: 0, break: 1, paused: 2, idle: 3, offline: 4 };

function getDevices(member) {
    if (member.devices) return Object.entries(member.devices).map(([id, d]) => ({ ...d, id }));
    // 舊版資料（還沒有分裝置）
    const remainingMs = member.phaseEndsAt ? member.phaseEndsAt - (member.statusUpdatedAt || 0) : member.remainingMs;
    return [{ ...member, remainingMs }];
}

function getDeviceInfo(device, serverNow) {
    const writtenAt = toMillis(device.lastSeen) || ((device.statusUpdatedAt || 0) + serverOffset);
    let status = device.status || "idle";
    const endsAt = (status === "focusing" || status === "break") && device.remainingMs != null
        ? writtenAt + device.remainingMs
        : null;

    const deadline = Math.max(writtenAt + OFFLINE_AFTER, endsAt ? endsAt + OFFLINE_AFTER : 0);
    if (status === "offline" || serverNow > deadline) status = "offline";

    let clock = "";
    if (status === "focusing" || status === "break") clock = formatClock((endsAt || serverNow) - serverNow);
    else if (status === "paused" && device.remainingMs) clock = formatClock(device.remainingMs);

    let today = device.todayKey === getLocalDateKey() ? (device.todayFocusMs || 0) : 0;
    if (status === "focusing" && endsAt) today += Math.max(0, Math.min(serverNow, endsAt) - writtenAt);

    // 最後操作時間（換算成伺服器時間）；舊版資料沒有這個欄位，就用回報時間代替
    const changedAt = writtenAt - (device.changedAgoMs || 0);
    return { status, clock, today, taskName: device.taskName || "", changedAt, id: device.id || "" };
}

function getLiveInfo(member, serverNow) {
    const infos = getDevices(member).map((d) => getDeviceInfo(d, serverNow));
    if (infos.length === 0) return { status: "offline", clock: "", today: 0, taskName: "" };
    // 同一個帳號有好幾個分頁時：
    // 1. 正在計時的（專注／休息／暫停）優先於閒置，閒置優先於離線
    // 2. 同一級裡，選「最後操作」的那個分頁（最後按開始／暫停／重置的）
    //    → 新瀏覽器按下開始，就會蓋過已經關掉、但來不及送出離線的舊瀏覽器
    // 3. 再用分頁編號固定順序，避免畫面跳動
    const level = (status) => (status === "offline" ? 2 : status === "idle" ? 1 : 0);
    infos.sort((a, b) =>
        (level(a.status) - level(b.status))
        || (b.changedAt - a.changedAt)
        || a.id.localeCompare(b.id));
    const best = infos[0];
    return { ...best, today: Math.max(...infos.map((i) => i.today)) };
}

// ---------- 成員卡片 ----------
function renderMembers() {
    const container = $("room-members");
    if (!currentRoomId) return;
    const serverNow = Date.now() + serverOffset;
    const list = members
        .map((m) => ({ ...m, live: getLiveInfo(m, serverNow) }))
        .sort((a, b) => (STATUS_ORDER[a.live.status] - STATUS_ORDER[b.live.status]) || (b.live.today - a.live.today));

    const onlineCount = list.filter((m) => m.live.status !== "offline").length;
    const focusingCount = list.filter((m) => m.live.status === "focusing").length;
    $("room-member-count").textContent = `${list.length} 位成員 · ${onlineCount} 人在線 · ${focusingCount} 人專注中`;

    container.innerHTML = "";
    list.forEach((member) => {
        const card = document.createElement("div");
        card.className = `member-card status-${member.live.status}`;
        if (currentUser && member.uid === currentUser.uid) card.classList.add("is-me");

        const avatar = document.createElement("div");
        avatar.className = "member-avatar";
        if (member.photo) {
            const img = document.createElement("img");
            img.src = member.photo;
            img.alt = "";
            img.referrerPolicy = "no-referrer";
            avatar.appendChild(img);
        } else {
            avatar.textContent = (member.nickname || "?").slice(0, 1);
        }
        const dot = document.createElement("span");
        dot.className = "member-dot";
        avatar.appendChild(dot);

        const name = document.createElement("div");
        name.className = "member-name";
        name.textContent = member.nickname || "朋友";
        if (card.classList.contains("is-me")) {
            const me = document.createElement("span");
            me.className = "member-me";
            me.textContent = "（你）";
            name.appendChild(me);
        }

        const badge = document.createElement("span");
        badge.className = "member-status";
        badge.textContent = STATUS_TEXT[member.live.status] || "閒置";

        const clock = document.createElement("div");
        clock.className = "member-clock";
        clock.textContent = member.live.clock || "--:--";

        const task = document.createElement("div");
        task.className = "member-task";
        task.textContent = member.live.taskName ? `📖 ${member.live.taskName}` : "";

        const today = document.createElement("div");
        today.className = "member-today";
        today.textContent = `今日 ${formatHoursMinutes(member.live.today)}`;

        card.append(avatar, name, badge, clock, task, today);
        container.appendChild(card);
    });
}
