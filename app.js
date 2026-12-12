/**
 * AI 비서실 대시보드 (ai-office-web)
 *
 * - 정적 파일만 씁니다. 비밀값은 없습니다(config.js 에는 GOOGLE_CLIENT_ID, RELAY_URL 만).
 * - 세션 토큰은 sessionStorage 에만 보관합니다.
 * - API 가 401 을 주면 로그아웃 화면으로 돌아갑니다.
 */
(function () {
  "use strict";

  var CFG = window.AI_OFFICE_CONFIG || {};
  var RELAY_URL = String(CFG.RELAY_URL || "").trim().replace(/\/+$/, "");
  var GOOGLE_CLIENT_ID = String(CFG.GOOGLE_CLIENT_ID || "").trim();

  var SESSION_KEY = "ai-office.session";
  var PREFS_KEY = "ai-office.prefs";
  var TARGET_KEY = "ai-office.target";

  var ANSWER_POLL_MS = 25000; // 비서실 지시: 25초 폴링
  var FEED_POLL_MS = 28000; // 에이전트 채팅방: 28초 동기화

  var AGENTS = {
    pickle: { key: "pickle", name: "피클AI", initial: "피", cls: "pickle" },
    muse: { key: "muse", name: "메타 뮤즈", initial: "뮤", cls: "muse" }
  };

  var state = {
    tab: "orders",
    target: "muse", // 비서실 지시 대상: muse | pickle
    mode: "single", // 채팅 입력: single | meeting
    turns: 4, // 회의 턴 수: 4 | 6 | 8
    feed: [],
    answers: [],
    seenAnswers: new Set(),
    hidden: new Set(),
    lastSync: null
  };

  var session = null;
  var answerTimer = null;
  var feedTimer = null;
  var toastTimer = null;
  var gsiTimer = null;
  var gsiTries = 0;

  // ── 작은 도우미 ─────────────────────────────────────────────

  function $(selector, root) {
    return (root || document).querySelector(selector);
  }

  function $$(selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function makeError(message, extra) {    var error = new Error(message);
    if (extra) {
      Object.keys(extra).forEach(function (key) {
        error[key] = extra[key];
      });
    }
    return error;
  }

  function isPlaceholder(value) {
    return !value || /YOUR[_-]/i.test(String(value));
  }

  function detailText(data) {
    if (!data) return "";
    if (typeof data.detail === "string") return data.detail;
    if (Array.isArray(data.detail)) {
      return data.detail
        .map(function (entry) {
          return entry && (entry.msg || entry.message) ? entry.msg || entry.message : "";
        })
        .filter(Boolean)
        .join(" ");
    }
    if (typeof data.message === "string") return data.message;
    return "";
  }

  function stripMeetingHeader(text) {
    return String(text || "")
      .replace(/^\s*\[자동 회의\s*\d+\s*\/\s*\d+\]\s*(?:주제\s*[:：]\s*)?/, "")
      .trim();
  }

  function formatTime(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    var now = new Date();
    var hh = String(date.getHours()).padStart(2, "0");
    var mm = String(date.getMinutes()).padStart(2, "0");
    if (date.toDateString() === now.toDateString()) return hh + ":" + mm;
    return date.getMonth() + 1 + "/" + date.getDate() + " " + hh + ":" + mm;
  }

  function agentForItem(item) {
    return item && item.source === "pickle" ? AGENTS.pickle : AGENTS.muse;
  }

  function toast(message) {
    var node = $("#toast");
    if (!node) return;
    node.textContent = message;
    node.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      node.hidden = true;
    }, 3600);
  }

  function handleError(error, options) {
    if (!error || error.status === 401) return; // 401 은 signOut 이 처리
    if (error.status === 429) {
      var wait = error.retryAfter ? error.retryAfter + "초" : "잠시";
      toast("요청이 잠깐 제한됐어요. " + wait + " 뒤에 다시 시도할게요.");
      return;
    }
    if (!options || !options.quiet) toast(error.message || "문제가 생겼어요.");
  }

  // ── 세션 ───────────────────────────────────────────────────

  function readSession() {
    try {
      var raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) {
        sessionStorage.removeItem(SESSION_KEY);
        return null;
      }
      if (parsed.expiresAt && Date.now() >= parsed.expiresAt) {
        sessionStorage.removeItem(SESSION_KEY);
        return null;
      }
      return parsed;
    } catch (error) {
      return null;
    }
  }

  function saveSession(next) {
    session = next;
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
    } catch (error) {
      /* 사생활 보호 모드 등에서 저장이 막힐 수 있다 — 메모리 세션으로 계속 */
    }
  }

  function setLoginError(message) {
    var node = $("#login-error");
    if (!node) return;
    node.textContent = message || "";
    node.hidden = !message;
  }

  // ── 로그인 (Google Identity Services) ──────────────────────

  function ensureGoogleButton() {
    if (isPlaceholder(GOOGLE_CLIENT_ID)) {
      setLoginError("config.js 에 GOOGLE_CLIENT_ID 를 넣어 주세요.");
      return;
    }
    if (window.google && window.google.accounts && window.google.accounts.id) {
      renderGoogleButton();
      return;
    }
    if (gsiTimer) return;
    gsiTries = 0;
    gsiTimer = setInterval(function () {
      gsiTries += 1;
      if (window.google && window.google.accounts && window.google.accounts.id) {
        clearInterval(gsiTimer);
        gsiTimer = null;
        renderGoogleButton();
      } else if (gsiTries > 40) {
        clearInterval(gsiTimer);
        gsiTimer = null;
        setLoginError("Google 로그인을 불러오지 못했어요. 네트워크를 확인하고 새로고침해 주세요.");
      }
    }, 250);
  }

  function renderGoogleButton() {
    var slot = $("#gsi-button");
    if (!slot) return;
    slot.innerHTML = "";
    window.google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      callback: onGoogleCredential,
      ux_mode: "popup",
      auto_select: false
    });
    window.google.accounts.id.renderButton(slot, {
      type: "standard",
      theme: "outline",
      size: "large",
      text: "signin_with",
      shape: "pill",
      logo_alignment: "left",
      width: 280
    });
  }

  function onGoogleCredential(response) {
    if (!response || !response.credential) {
      setLoginError("Google 로그인 응답이 비어 있어요. 다시 시도해 주세요.");
      return;
    }
    loginWithGoogle(response.credential);
  }

  async function loginWithGoogle(credential) {
    setLoginError("");
    try {
      var response = await fetch(RELAY_URL + "/api/auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id_token: credential })
      });
      var data = {};
      try {
        data = await response.json();
      } catch (error) {
        data = {};
      }
      if (!response.ok) {
        if (response.status === 429) {
          setLoginError("로그인 요청이 잠깐 제한됐어요. " + (response.headers.get("Retry-After") || "잠시") + "초 뒤에 다시 시도해 주세요.");
          return;
        }
        throw makeError(detailText(data) || "로그인하지 못했어요. (" + response.status + ")");
      }
      if (!data.session_token) throw makeError("세션 토큰을 받지 못했어요.");
      saveSession({
        token: data.session_token,
        email: data.email || "",
        expiresAt: data.expires_at ? Date.parse(data.expires_at) : Date.now() + 24 * 3600 * 1000
      });
      showApp();
    } catch (error) {
      if (error instanceof TypeError) {
        setLoginError("릴레이 서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
      } else {
        setLoginError(error.message || "로그인하지 못했어요.");
      }
    }
  }

  // ── 화면 전환 ──────────────────────────────────────────────

  function showLogin(message) {
    $("#login-view").hidden = false;
    $("#app-view").hidden = true;
    document.body.classList.remove("app-open");
    setLoginError(message || "");
    ensureGoogleButton();
  }

  function showApp() {
    $("#login-view").hidden = true;
    $("#app-view").hidden = false;
    document.body.classList.add("app-open");
    $("#me-email").textContent = session && session.email ? session.email : "";
    applyTargetUi();
    applyComposerCopy();
    switchTab(state.tab, { silent: true });
    startPolling();
    if (state.tab === "room") {
      pollFeed({ quiet: true });
    } else {
      pollAnswers({ quiet: true });
    }
  }

  function signOut(message) {
    stopPolling();
    session = null;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch (error) {
      /* noop */
    }
    state.feed = [];
    state.answers = [];
    state.seenAnswers = new Set();
    state.hidden = new Set();
    var feedNode = $("#feed");
    if (feedNode) {
      feedNode.innerHTML = "";
      feedNode.removeAttribute("data-rendered");
    }
    $("#answer-list").innerHTML = "";
    $("#answers-empty").hidden = false;
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try {
        window.google.accounts.id.disableAutoSelect();
      } catch (error) {
        /* noop */
      }
    }
    showLogin(message || "");
  }

  function switchTab(name, options) {
    state.tab = name === "room" ? "room" : "orders";
    $$(".tab").forEach(function (button) {
      var active = button.getAttribute("data-tab") === state.tab;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
    });
    $("#tab-orders").hidden = state.tab !== "orders";
    $("#tab-room").hidden = state.tab !== "room";
    if (!options || !options.silent) {
      if (state.tab === "room") pollFeed({ quiet: true });
      else pollAnswers({ quiet: true });
    }
  }

  // ── API ────────────────────────────────────────────────────

  async function api(path, options) {
    options = options || {};
    if (!session) throw makeError("로그인이 필요해요.", { status: 401 });

    var url = RELAY_URL + path;
    if (options.params) {
      var query = new URLSearchParams();
      Object.keys(options.params).forEach(function (key) {
        var value = options.params[key];
        if (value !== undefined && value !== null && value !== "") query.append(key, value);
      });
      var qs = query.toString();
      if (qs) url += "?" + qs;
    }

    var response;
    try {
      response = await fetch(url, {
        method: options.method || "GET",
        headers: Object.assign(
          { Authorization: "Bearer " + session.token },
          options.body ? { "Content-Type": "application/json" } : {}
        ),
        body: options.body ? JSON.stringify(options.body) : undefined
      });
    } catch (error) {
      throw makeError("릴레이 서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.", { network: true });
    }

    if (response.status === 401) {
      signOut("세션이 만료되었어요. 다시 로그인해 주세요.");
      throw makeError("로그인이 만료되었어요.", { status: 401 });
    }

    var data = {};
    try {
      data = await response.json();
    } catch (error) {
      data = {};
    }

    if (!response.ok) {
      var failure = makeError(detailText(data) || "요청을 처리하지 못했어요. (" + response.status + ")", {
        status: response.status
      });
      failure.retryAfter = response.headers.get("Retry-After");
      throw failure;
    }
    return data;
  }

  // ── 폴링 ───────────────────────────────────────────────────

  function startPolling() {
    stopPolling();
    answerTimer = setInterval(function () {
      if (!document.hidden && session && state.tab === "orders") pollAnswers({ quiet: true });
    }, ANSWER_POLL_MS);
    feedTimer = setInterval(function () {
      if (!document.hidden && session && state.tab === "room") pollFeed({ quiet: true });
    }, FEED_POLL_MS);
  }

  function stopPolling() {
    if (answerTimer) clearInterval(answerTimer);
    if (feedTimer) clearInterval(feedTimer);
    answerTimer = null;
    feedTimer = null;
  }

  async function pollAnswers(options) {
    if (!session) return;
    try {
      // 두 대상(뮤즈·피클)의 미확인 답변을 모두 가져와 각자 이름표로 보여 준다.
      var data = await api("/api/muse-chat/replies", { params: { unacked: "true", limit: 20 } });
      var fresh = (data.items || []).filter(function (item) {
        // 회의 턴은 채팅방에서 보여 주므로, '받은 답변'에는 1회 질문 답변만 쌓는다.
        return item && item.id && !item.meeting_id && !state.seenAnswers.has(item.id);
      });
      if (!fresh.length) return;
      fresh.sort(function (a, b) {
        return String(a.replied_at || "").localeCompare(String(b.replied_at || ""));
      });
      fresh.forEach(function (item) {
        state.seenAnswers.add(item.id);
        state.answers.unshift(item);
      });
      state.answers = state.answers.slice(0, 50); // 메모리 상한
      renderAnswers();
      // 화면에 띄우면 즉시 ack
      api("/api/muse-chat/ack", {
        method: "POST",
        body: { ids: fresh.map(function (item) { return item.id; }) }
      }).catch(function () {
        /* ack 실패는 다음 폴링에서 다시 시도된다 */
      });
      if (!options || !options.quiet) toast("새 답변이 도착했어요.");
    } catch (error) {
      handleError(error, { quiet: true });
    }
  }

  async function pollFeed(options) {
    if (!session) return;
    try {
      var data = await api("/api/agent-chat/feed", { params: { limit: 100 } });
      state.feed = (data.items || []).slice().sort(function (a, b) {
        return String(a.created_at || "").localeCompare(String(b.created_at || ""));
      });
      state.lastSync = new Date();
      var sync = $("#sync-status");
      if (sync) sync.textContent = "마지막 동기화 " + formatTime(state.lastSync.toISOString());
      renderFeed();
      if (options && options.loud) toast("새 대화를 불러왔어요.");
    } catch (error) {
      handleError(error, { quiet: true });
    }
  }

  // ── 렌더링: 받은 답변 ──────────────────────────────────────

  function renderAnswers() {
    var list = $("#answer-list");
    if (!list) return;
    list.innerHTML = "";
    $("#answers-empty").hidden = state.answers.length > 0;
    state.answers.slice(0, 30).forEach(function (item) {
      var agent = agentForItem(item);
      var card = el("li", "answer");

      var top = el("div", "answer-top");
      top.appendChild(el("span", "avatar avatar-" + agent.cls, agent.initial));
      top.appendChild(el("span", "answer-who", agent.name));
      top.appendChild(el("span", "answer-time", formatTime(item.replied_at || item.created_at)));
      card.appendChild(top);

      var question = stripMeetingHeader(item.message);
      if (question.length > 120) question = question.slice(0, 120) + "…";
      card.appendChild(el("p", "answer-q", "Q. " + question));
      card.appendChild(el("p", "answer-a", item.reply || ""));
      list.appendChild(card);
    });
  }

  // ── 렌더링: 채팅방 ─────────────────────────────────────────

  function renderFeed() {
    var feedEl = $("#feed");
    if (!feedEl) return;
    var items = state.feed.filter(function (item) {
      return !state.hidden.has(item.id);
    });
    var nearBottom = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 90;
    var firstRender = !feedEl.getAttribute("data-rendered");

    feedEl.innerHTML = "";
    if (!items.length) {
      var empty = el("div", "empty");
      if (state.feed.length) {
        empty.appendChild(document.createTextNode("완료된 대화를 접어 두었어요."));
        empty.appendChild(document.createElement("br"));
        empty.appendChild(document.createTextNode("‘되돌리기’를 누르면 다시 볼 수 있어요."));
      } else {
        empty.appendChild(document.createTextNode("아직 대화가 없어요."));
        empty.appendChild(document.createElement("br"));
        empty.appendChild(document.createTextNode("아래에서 💬 1회 질문을 보내거나 🤝 자동 회의를 시작해 보세요."));
      }
      feedEl.appendChild(empty);
    } else {
      items.forEach(function (item) {
        feedEl.appendChild(renderItem(item));
      });
    }

    feedEl.setAttribute("data-rendered", "1");
    if (nearBottom || firstRender) feedEl.scrollTop = feedEl.scrollHeight;
    updateRoomStatus();
    updateTidyButtons();
  }

  function renderItem(item) {
    var fragment = document.createDocumentFragment();
    var meetingLabel = item.meeting_id ? "회의 " + item.turn_index + "/" + item.max_turns : "";

    if ((item.turn_index || 1) >= 2) {
      // 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지로 접는다
      fragment.appendChild(relayBadge(item));
    } else {
      fragment.appendChild(userBubble(item, meetingLabel));
    }
    if (item.reply) fragment.appendChild(agentBubble(item, meetingLabel));
    return fragment;
  }

  function userBubble(item, meetingLabel) {
    var row = el("div", "msg msg-me");
    row.appendChild(el("span", "avatar avatar-me", "지"));

    var bubble = el("div", "bubble bubble-me");
    bubble.appendChild(el("p", "bubble-text", stripMeetingHeader(item.message) || item.message));

    var meta = el("div", "bubble-meta");
    meta.appendChild(document.createTextNode("나"));
    if (meetingLabel) meta.appendChild(el("span", "mini-badge", meetingLabel));
    meta.appendChild(el("span", "", formatTime(item.created_at)));
    bubble.appendChild(meta);

    row.appendChild(bubble);
    return row;
  }

  function agentBubble(item, meetingLabel) {
    var agent = agentForItem(item);
    var row = el("div", "msg");
    row.appendChild(el("span", "avatar avatar-" + agent.cls, agent.initial));

    var bubble = el("div", "bubble bubble-" + agent.cls);
    bubble.appendChild(el("div", "bubble-name", agent.name));
    bubble.appendChild(el("p", "bubble-text", item.reply || ""));

    var meta = el("div", "bubble-meta");
    if (meetingLabel) meta.appendChild(el("span", "mini-badge", meetingLabel));
    meta.appendChild(el("span", "", formatTime(item.replied_at || item.created_at)));
    bubble.appendChild(meta);

    row.appendChild(bubble);
    return row;
  }

  function relayBadge(item) {
    var agent = agentForItem(item);
    var wrap = el("div", "relay");
    var label =
      item.status === "pending"
        ? "🤝 회의 " + item.turn_index + "/" + item.max_turns + " · " + agent.name + "에게 전달 중"
        : "🤝 회의 " + item.turn_index + "/" + item.max_turns + " · " + agent.name + " 답변 도착";
    var badge = el("div", "relay-badge", label);
    badge.title = item.message || "";
    wrap.appendChild(badge);
    return wrap;
  }

  function updateRoomStatus() {
    var statusEl = $("#room-status");
    var textEl = $("#room-status-text");
    if (!statusEl || !textEl) return;
    var pending = state.feed.filter(function (item) {
      return item.status === "pending";
    }).length;
    if (pending > 0) {
      statusEl.classList.add("is-waiting");
      textEl.textContent = "다음 답변을 기다려요";
    } else {
      statusEl.classList.remove("is-waiting");
      textEl.textContent = state.feed.length ? "모든 답변을 받았어요" : "대화를 기다리고 있어요";
    }
  }

  function updateTidyButtons() {
    var tidyButton = $("#tidy-btn");
    var undoButton = $("#undo-btn");
    if (tidyButton) {
      tidyButton.disabled = !state.feed.some(function (item) {
        return item.status !== "pending";
      });
    }
    if (undoButton) undoButton.disabled = state.hidden.size === 0;
  }

  function tidyFeed() {
    var doneIds = state.feed
      .filter(function (item) {
        return item.status !== "pending";
      })
      .map(function (item) {
        return item.id;
      });
    if (!doneIds.length) {
      toast("정리할 완료 대화가 없어요.");
      return;
    }
    doneIds.forEach(function (id) {
      state.hidden.add(id);
    });
    renderFeed();
    toast("완료된 대화를 화면에서만 접었어요. ‘되돌리기’로 복구돼요.");
  }

  function undoFeed() {
    state.hidden.clear();
    renderFeed();
    toast("접었던 대화를 되돌렸어요.");
  }

  // ── 보내기 ─────────────────────────────────────────────────

  async function submitOrder(event) {
    event.preventDefault();
    var input = $("#order-input");
    var message = input.value.trim();
    if (!message) {
      input.focus();
      return;
    }
    var button = $("#order-form button[type='submit']");
    if (button) button.disabled = true;
    try {
      var source = state.target === "pickle" ? "pickle" : "web";
      await api("/api/muse-chat/send", {
        method: "POST",
        body: { message: message, source: source, meeting_turns: 1 }
      });
      input.value = "";
      toast(state.target === "pickle" ? "피클AI에게 전달했어요. 5분 안에 확인해요." : "메타 뮤즈에게 전달했어요. 60초 안에 확인해요.");
      setTimeout(function () {
        pollAnswers({ quiet: true });
      }, 4000);
      setTimeout(function () {
        pollAnswers({ quiet: true });
      }, 15000);
    } catch (error) {
      handleError(error);
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function submitChat(event) {
    event.preventDefault();
    var input = $("#chat-input");
    var message = input.value.trim();
    if (!message) {
      input.focus();
      return;
    }
    var button = $("#chat-form .btn-send");
    if (button) button.disabled = true;
    try {
      var body;
      if (state.mode === "meeting") {
        body = { message: message, meeting_turns: state.turns };
      } else {
        body = { message: message, meeting_turns: 1, source: "web" };
      }
      await api("/api/muse-chat/send", { method: "POST", body: body });
      input.value = "";
      resizeInput(input);
      toast(state.mode === "meeting" ? state.turns + "턴 자동 회의를 시작했어요." : "질문을 보냈어요.");
      setTimeout(function () {
        pollFeed({ quiet: true });
      }, 900);
      setTimeout(function () {
        pollFeed({ quiet: true });
      }, 6000);
    } catch (error) {
      handleError(error);
    } finally {
      if (button) button.disabled = false;
    }
  }

  // ── 환경 설정 반영 ─────────────────────────────────────────

  function loadPrefs() {
    try {
      var raw = sessionStorage.getItem(PREFS_KEY);
      if (raw) {
        var prefs = JSON.parse(raw) || {};
        if (prefs.mode === "meeting" || prefs.mode === "single") state.mode = prefs.mode;
        var turns = Number(prefs.turns);
        if (turns === 4 || turns === 6 || turns === 8) state.turns = turns;
      }
      var target = sessionStorage.getItem(TARGET_KEY);
      if (target === "pickle" || target === "muse") state.target = target;
    } catch (error) {
      /* 저장된 설정이 없으면 기본값 */
    }
  }

  function savePrefs() {
    try {
      sessionStorage.setItem(PREFS_KEY, JSON.stringify({ mode: state.mode, turns: state.turns }));
      sessionStorage.setItem(TARGET_KEY, state.target);
    } catch (error) {
      /* noop */
    }
  }

  function applyTargetUi() {
    $$("#target-pills .target-pill").forEach(function (button) {
      var active = button.getAttribute("data-target") === state.target;
      button.setAttribute("aria-checked", active ? "true" : "false");
    });
    var input = $("#order-input");
    if (state.target === "pickle") {
      if (input) input.placeholder = "피클AI에게 지시할 내용을 적어 주세요";
      $("#order-hint").textContent = "피클AI가 5분 안에 확인해요.";
    } else {
      if (input) input.placeholder = "메타 뮤즈에게 지시할 내용을 적어 주세요";
      $("#order-hint").textContent = "메타 뮤즈가 60초 안에 확인해요.";
    }
  }

  function applyComposerCopy() {
    var isMeeting = state.mode === "meeting";
    var pills = $("#turn-pills");
    if (pills) pills.hidden = !isMeeting;

    $$("#turn-pills button").forEach(function (button) {
      button.classList.toggle("is-active", Number(button.getAttribute("data-turns")) === state.turns);
    });
    $$(".mode-toggle button").forEach(function (button) {
      var active = button.getAttribute("data-mode") === state.mode;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });

    var input = $("#chat-input");
    var hint = $("#chat-hint");
    if (isMeeting) {
      if (input) input.placeholder = state.turns + "턴 회의 주제를 적어 주세요";
      if (hint)
        hint.textContent =
          "🤝 " + state.turns + "턴 자동 회의 · 지시 → 뮤즈 → 피클 순서로 번갈아 답해요. " + state.turns + "/" + state.turns + " 답변이 오면 끝나요.";
    } else {
      if (input) input.placeholder = "메타 뮤즈에게 한 번 물어볼 내용을 적어 주세요";
      if (hint)
        hint.textContent = "💬 1회 질문은 메타 뮤즈가 한 번 답해요. 피클AI에게 바로 지시하려면 ‘비서실 지시’ 탭을 쓰세요.";
    }
  }

  function setMode(mode) {
    state.mode = mode === "meeting" ? "meeting" : "single";
    savePrefs();
    applyComposerCopy();
  }

  function setTurns(turns) {
    var value = Number(turns);
    if (value !== 4 && value !== 6 && value !== 8) return;
    state.turns = value;
    savePrefs();
    applyComposerCopy();
  }

  // ── 입력창 ─────────────────────────────────────────────────

  function resizeInput(input) {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 132) + "px";
  }

  function bindEnterToSend(input, form) {
    if (!input || !form) return;
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (form.requestSubmit) form.requestSubmit();
        else form.dispatchEvent(new Event("submit", { cancelable: true }));
      }
    });
  }

  // ── 이벤트 ─────────────────────────────────────────────────

  function bindEvents() {
    $$(".tab").forEach(function (button) {
      button.addEventListener("click", function () {
        switchTab(button.getAttribute("data-tab"));
      });
    });

    $$("#target-pills .target-pill").forEach(function (button) {
      button.addEventListener("click", function () {
        var target = button.getAttribute("data-target");
        state.target = target === "pickle" ? "pickle" : "muse";
        savePrefs();
        applyTargetUi();
      });
    });

    $$(".mode-toggle button").forEach(function (button) {
      button.addEventListener("click", function () {
        setMode(button.getAttribute("data-mode"));
      });
    });

    $$("#turn-pills button").forEach(function (button) {
      button.addEventListener("click", function () {
        setTurns(button.getAttribute("data-turns"));
      });
    });

    $("#order-form").addEventListener("submit", submitOrder);
    $("#chat-form").addEventListener("submit", submitChat);
    $("#logout-btn").addEventListener("click", function () {
      signOut("로그아웃했어요.");
    });
    $("#answers-refresh").addEventListener("click", function () {
      pollAnswers({ quiet: false });
    });
    $("#tidy-btn").addEventListener("click", tidyFeed);
    $("#undo-btn").addEventListener("click", undoFeed);

    var orderInput = $("#order-input");
    if (orderInput) {
      orderInput.addEventListener("input", function () {
        resizeInput(orderInput);
      });
    }
    var chatInput = $("#chat-input");
    if (chatInput) {
      chatInput.addEventListener("input", function () {
        resizeInput(chatInput);
      });
    }
    bindEnterToSend(orderInput, $("#order-form"));
    bindEnterToSend(chatInput, $("#chat-form"));

    document.addEventListener("visibilitychange", function () {
      if (document.hidden || !session) return;
      if (state.tab === "room") pollFeed({ quiet: true });
      else pollAnswers({ quiet: true });
    });
  }

  // ── 시작 ───────────────────────────────────────────────────

  function boot() {
    loadPrefs();
    bindEvents();

    if (isPlaceholder(RELAY_URL)) {
      showLogin("");
      setLoginError("config.js 에 RELAY_URL(릴레이 서버 주소)을 넣어 주세요.");
      return;
    }

    var saved = readSession();
    if (saved) {
      session = saved;
      showApp();
    } else {
      showLogin("");
    }
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
