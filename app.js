(() => {
  "use strict";

  const STORAGE_KEY = "ttncs_quiz_state_v1";
  const THEME_KEY = "ttncs_quiz_theme_v1";
  const LETTERS = ["A", "B", "C", "D", "E", "F"];
  const MARATHON_BATCH_SIZE = 20;
  const BROWSE_PAGE_SIZE = 40;

  const bank = window.QUIZ_BANK;
  if (!bank || !Array.isArray(bank.questions)) {
    document.body.innerHTML = "<p style='padding:2rem'>Không tải được dữ liệu câu hỏi.</p>";
    return;
  }

  const questionById = new Map();
  const chapterByNum = new Map();
  for (const ch of bank.chapters) {
    chapterByNum.set(ch.chapter, ch);
  }
  for (const q of bank.questions) {
    questionById.set(q.id, q);
  }

  const allQuestionIds = bank.questions.map((q) => q.id);

  function shuffleArray(arr) {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  function defaultState() {
    return {
      // qid -> { status: "ok"|"partial"|"err", attempts: number, lastSeen: number }
      history: {},
      // Set stored as array of question IDs
      bookmarks: [],
      // Random 20-question marathon tracking
      marathon: {
        cycle: 1,
        remainingPool: shuffleArray(allQuestionIds),
        seenInCycle: [],
        activeBatch: null, // serialized session snapshot
      },
      prefs: {
        shuffleQuestions: false,
        shuffleOptions: true,
        instantMode: true,
        showAll: false,
      },
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const base = defaultState();
      const merged = {
        history: parsed.history && typeof parsed.history === "object" ? parsed.history : {},
        bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks.filter((id) => questionById.has(id)) : [],
        marathon: {
          cycle: parsed.marathon?.cycle || 1,
          remainingPool: Array.isArray(parsed.marathon?.remainingPool)
            ? parsed.marathon.remainingPool.filter((id) => questionById.has(id))
            : shuffleArray(allQuestionIds),
          seenInCycle: Array.isArray(parsed.marathon?.seenInCycle)
            ? parsed.marathon.seenInCycle.filter((id) => questionById.has(id))
            : [],
          activeBatch: parsed.marathon?.activeBatch || null,
        },
        prefs: {
          shuffleQuestions: Boolean(parsed.prefs?.shuffleQuestions),
          shuffleOptions: parsed.prefs?.shuffleOptions !== false,
          instantMode: parsed.prefs?.instantMode !== false,
          showAll: Boolean(parsed.prefs?.showAll),
        },
      };
      // Ensure newly added questions are included in remaining pool
      const tracked = new Set([...merged.marathon.remainingPool, ...merged.marathon.seenInCycle]);
      const missing = allQuestionIds.filter((id) => !tracked.has(id));
      if (missing.length > 0) {
        merged.marathon.remainingPool = shuffleArray([...merged.marathon.remainingPool, ...missing]);
      }
      return merged;
    } catch {
      return defaultState();
    }
  }

  let state = loadState();
  let activeSession = null;
  let currentView = "home";
  let currentCollectionMode = "wrong";
  let browseFiltered = [];
  let browseShownCount = BROWSE_PAGE_SIZE;
  let toastTimer = null;

  function saveState() {
    try {
      if (activeSession && activeSession.mode === "marathon" && !activeSession.finished) {
        state.marathon.activeBatch = activeSession;
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage quota fallback silently ignored
    }
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  function escapeHtml(str) {
    return String(str)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  // Safe storage helpers for sandboxed iframes (e.g. Google Sites)
  function safeGetItem(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function safeSetItem(key, val) {
    try { localStorage.setItem(key, val); } catch { /* ignore */ }
  }
  function safeRemoveItem(key) {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  }

  // Theme handling
  function applyTheme(theme) {
    const isDark = theme === "dark";
    document.documentElement.classList.toggle("dark", isDark);
    document.getElementById("themeIconSun").classList.toggle("hidden", isDark);
    document.getElementById("themeIconMoon").classList.toggle("hidden", !isDark);
  }

  const savedTheme = safeGetItem(THEME_KEY) || "light";
  applyTheme(savedTheme);

  document.getElementById("themeToggleBtn").addEventListener("click", () => {
    const next = document.documentElement.classList.contains("dark") ? "light" : "dark";
    safeSetItem(THEME_KEY, next);
    applyTheme(next);
  });

  // View switching
  function switchView(viewName) {
    currentView = viewName;
    const viewMap = {
      home: "viewHome",
      quiz: "viewQuiz",
      summary: "viewSummary",
      browse: "viewBrowse",
      wrong: "viewCollection",
      bookmark: "viewCollection",
    };
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    document.getElementById(viewMap[viewName] || "viewHome").classList.add("active");

    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
    const navMap = {
      home: "navHomeBtn",
      browse: "navBrowseBtn",
      wrong: "navWrongBtn",
      bookmark: "navBookmarkBtn",
      quiz: activeSession?.mode === "marathon" ? "navMarathonBtn" : "navHomeBtn",
    };
    const activeNav = document.getElementById(navMap[viewName]);
    if (activeNav) activeNav.classList.add("active");

    document.querySelectorAll(".mobile-nav-btn").forEach((b) => {
      const target = b.dataset.viewTarget;
      const isActive =
        target === viewName ||
        (target === "marathon" && viewName === "quiz" && activeSession?.mode === "marathon") ||
        (target === "home" && viewName === "quiz" && activeSession?.mode !== "marathon");
      b.classList.toggle("active", isActive);
    });

    closeMobileSidebar();
    scrollContentTop(true);
  }

  function scrollContentTop(smooth = true) {
    const scroller = document.getElementById("mainScroll");
    if (scroller) {
      scroller.scrollTo({ top: 0, behavior: smooth ? "smooth" : "auto" });
    } else {
      window.scrollTo({ top: 0, behavior: smooth ? "smooth" : "auto" });
    }
  }

  // Grading helper
  function gradeQuestion(q, selectedOrigIndices) {
    const correctSet = new Set(q.correct);
    const chosenSet = new Set(selectedOrigIndices);
    if (chosenSet.size === 0) return "unanswered";
    let exact = chosenSet.size === correctSet.size;
    let rightSelected = 0;
    for (const idx of chosenSet) {
      if (correctSet.has(idx)) rightSelected++;
      else exact = false;
    }
    if (exact) return "ok";
    if (q.type === "multi" && rightSelected > 0) return "partial";
    return "err";
  }

  function recordHistory(qid, status) {
    if (status === "unanswered") return;
    const prev = state.history[qid] || { attempts: 0 };
    state.history[qid] = {
      status,
      attempts: prev.attempts + 1,
      lastSeen: Date.now(),
    };
  }

  function getOptionOrder(q, shuffleOptions) {
    const indices = q.options.map((_, i) => i);
    return shuffleOptions ? shuffleArray(indices) : indices;
  }

  function buildSession({ mode, title, metaText, qids, shuffleQuestions, shuffleOptions, instantMode }) {
    const orderedIds = shuffleQuestions ? shuffleArray(qids) : qids.slice();
    const items = orderedIds.map((id) => {
      const q = questionById.get(id);
      return {
        id,
        optionOrder: getOptionOrder(q, shuffleOptions),
        selected: [], // original option indices
        graded: false,
        status: "unanswered",
      };
    });
    return {
      mode, // "chapter" | "marathon" | "collection" | "retry"
      title,
      metaText,
      chapter: mode === "chapter" ? questionById.get(qids[0])?.chapter : null,
      shuffleQuestions,
      shuffleOptions,
      instantMode,
      showAll: Boolean(state.prefs.showAll),
      items,
      index: 0,
      finished: false,
      startedAt: Date.now(),
    };
  }

  // HOME RENDER
  function renderHome() {
    document.getElementById("headerBankMeta").textContent =
      `${bank.questions.length.toLocaleString("vi-VN")} câu • ${bank.chapters.length} chương`;

    document.getElementById("statTotalQ").textContent = bank.questions.length.toLocaleString("vi-VN");
    document.getElementById("statTotalChapters").textContent = bank.chapters.length;

    const historyVals = Object.values(state.history);
    const mastered = historyVals.filter((h) => h.status === "ok").length;
    const attempted = historyVals.length;
    document.getElementById("statMastered").textContent = mastered.toLocaleString("vi-VN");
    document.getElementById("statAccuracy").textContent =
      attempted > 0 ? `${Math.round((mastered / attempted) * 100)}%` : "—";

    // Sync option chips
    document.getElementById("optShuffleQuestions").checked = state.prefs.shuffleQuestions;
    document.getElementById("optShuffleOptions").checked = state.prefs.shuffleOptions;
    document.getElementById("optInstantMode").checked = state.prefs.instantMode;
    document.getElementById("optShowAll").checked = Boolean(state.prefs.showAll);

    // Marathon progress
    const total = allQuestionIds.length;
    const seenCount = state.marathon.seenInCycle.length;
    const remainCount = state.marathon.remainingPool.length;
    const pct = total > 0 ? Math.round((seenCount / total) * 1000) / 10 : 0;

    document.getElementById("marathonProgressText").textContent =
      `Đã hoàn thành ${seenCount.toLocaleString("vi-VN")} / ${total.toLocaleString("vi-VN")} câu`;
    document.getElementById("marathonProgressPct").textContent = `${pct}%`;
    document.getElementById("marathonProgressBar").style.width = `${pct}%`;

    const subText =
      remainCount === 0
        ? `Chu kỳ ${state.marathon.cycle} đã hoàn thành 100%! Bấm để trộn chu kỳ mới.`
        : `Chu kỳ ${state.marathon.cycle} • Còn ${remainCount.toLocaleString("vi-VN")} câu chưa làm`;
    document.getElementById("marathonSubmeta").textContent = subText;

    const startBtn = document.getElementById("startMarathonBtn");
    startBtn.textContent =
      remainCount === 0
        ? "Bắt đầu chu kỳ mới (20 câu)"
        : remainCount < MARATHON_BATCH_SIZE
          ? `Làm ${remainCount} câu cuối cùng`
          : "Bắt đầu lượt 20 câu mới";

    const resumeBtn = document.getElementById("resumeMarathonBtn");
    if (state.marathon.activeBatch && !state.marathon.activeBatch.finished) {
      const done = state.marathon.activeBatch.items.filter((i) => i.graded).length;
      const batchTotal = state.marathon.activeBatch.items.length;
      resumeBtn.classList.remove("hidden");
      resumeBtn.textContent = `Tiếp tục lượt dở (${done}/${batchTotal})`;
    } else {
      resumeBtn.classList.add("hidden");
    }

    // Chapters grid
    const grid = document.getElementById("chapterGrid");
    grid.innerHTML = "";
    for (const ch of bank.chapters) {
      const chQuestions = bank.questions.filter((q) => q.chapter === ch.chapter);
      const multiCount = chQuestions.filter((q) => q.type === "multi").length;
      const singleCount = chQuestions.length - multiCount;
      const sampleCount = chQuestions.filter((q) => q.source === "sample_exam").length;
      const chDone = chQuestions.filter((q) => state.history[q.id]).length;
      const chOk = chQuestions.filter((q) => state.history[q.id]?.status === "ok").length;
      const chPct = chQuestions.length ? Math.round((chOk / chQuestions.length) * 100) : 0;

      const card = document.createElement("article");
      card.className = "chapter-card";
      card.innerHTML = `
        <div class="chapter-card-top">
          <span class="chapter-code">${escapeHtml(ch.code)} • Chương ${ch.chapter}</span>
          <span class="chapter-count-pill">${chQuestions.length} câu</span>
        </div>
        <h3 class="chapter-title">${escapeHtml(ch.title)}</h3>
        <div class="chapter-meta">
          <span>${singleCount} một đáp án</span>
          <span>• ${multiCount} nhiều đáp án</span>
          ${sampleCount > 0 ? `<span>• ${sampleCount} đề mẫu</span>` : ""}
        </div>
        <div class="chapter-progress-wrap">
          <div class="chapter-progress-label">
            <span>Đã làm: ${chDone}/${chQuestions.length}</span>
            <span class="mono">Đúng ${chOk} (${chPct}%)</span>
          </div>
          <div class="progress-track thin">
            <div class="progress-fill" style="width:${chPct}%"></div>
          </div>
        </div>
        <div class="chapter-card-actions">
          <button class="btn btn-primary" type="button" data-start-chapter="${ch.chapter}">
            Làm bài
          </button>
          <button class="btn btn-secondary btn-sm" type="button" data-chapter-options="${ch.chapter}">
            Lọc
          </button>
        </div>
      `;
      grid.appendChild(card);
    }

    grid.querySelectorAll("[data-start-chapter]").forEach((btn) => {
      btn.addEventListener("click", () => startChapterQuiz(Number(btn.dataset.startChapter), "all"));
    });
    grid.querySelectorAll("[data-chapter-options]").forEach((btn) => {
      btn.addEventListener("click", () => openChapterFilterModal(Number(btn.dataset.chapterOptions)));
    });
  }

  function startChapterQuiz(chapterNum, filter = "all") {
    const ch = chapterByNum.get(chapterNum);
    if (!ch) return;
    let qs = bank.questions.filter((q) => q.chapter === chapterNum);
    let filterLabel = "Toàn bộ";
    if (filter === "sample") {
      qs = qs.filter((q) => q.source === "sample_exam");
      filterLabel = "Câu đề mẫu";
    } else if (filter === "unseen") {
      qs = qs.filter((q) => !state.history[q.id]);
      filterLabel = "Câu chưa làm";
    } else if (filter === "wrong") {
      qs = qs.filter((q) => state.history[q.id] && state.history[q.id].status !== "ok");
      filterLabel = "Câu chưa đúng";
    } else if (filter === "multi") {
      qs = qs.filter((q) => q.type === "multi");
      filterLabel = "Câu nhiều đáp án";
    } else if (filter === "single") {
      qs = qs.filter((q) => q.type === "single");
      filterLabel = "Câu một đáp án";
    }

    if (qs.length === 0) {
      showToast("Không có câu hỏi nào phù hợp với bộ lọc này.");
      return;
    }

    const qids = qs.sort((a, b) => a.order - b.order).map((q) => q.id);
    const metaParts = [
      filterLabel,
      state.prefs.shuffleQuestions ? "Trộn câu hỏi" : "Thứ tự giáo trình",
      state.prefs.shuffleOptions ? "Trộn đáp án" : "Đáp án gốc",
      state.prefs.instantMode ? "Giải thích ngay" : "Chế độ thi",
    ];
    activeSession = buildSession({
      mode: "chapter",
      title: `Chương ${ch.chapter}: ${ch.title}`,
      metaText: metaParts.join(" • "),
      qids,
      shuffleQuestions: state.prefs.shuffleQuestions,
      shuffleOptions: state.prefs.shuffleOptions,
      instantMode: state.prefs.instantMode,
    });
    saveState();
    switchView("quiz");
    renderQuiz();
  }

  function startMarathonBatch(forceNewCycle = false) {
    if (forceNewCycle || state.marathon.remainingPool.length === 0) {
      if (!forceNewCycle && state.marathon.remainingPool.length === 0) {
        state.marathon.cycle += 1;
      } else if (forceNewCycle) {
        state.marathon.cycle += 1;
      }
      state.marathon.seenInCycle = [];
      state.marathon.remainingPool = shuffleArray(allQuestionIds);
      state.marathon.activeBatch = null;
      showToast(`Đã bắt đầu chu kỳ ${state.marathon.cycle} — trộn mới toàn bộ ${allQuestionIds.length} câu!`);
    }

    const takeCount = Math.min(MARATHON_BATCH_SIZE, state.marathon.remainingPool.length);
    const batchIds = state.marathon.remainingPool.slice(0, takeCount);
    const meta = `Chu kỳ ${state.marathon.cycle} • Ngẫu nhiên cả 9 chương • Trộn thứ tự đáp án`;

    activeSession = buildSession({
      mode: "marathon",
      title: `Lượt ${takeCount} câu ngẫu nhiên toàn bộ đề`,
      metaText: meta,
      qids: batchIds,
      shuffleQuestions: true,
      shuffleOptions: true, // Always shuffle options in random 20-question mode
      instantMode: state.prefs.instantMode,
    });
    state.marathon.activeBatch = activeSession;
    saveState();
    switchView("quiz");
    renderQuiz();
  }

  function commitMarathonBatchIfNeeded() {
    if (!activeSession || activeSession.mode !== "marathon") return;
    const batchSet = new Set(activeSession.items.map((i) => i.id));
    const seenSet = new Set(state.marathon.seenInCycle);
    for (const id of batchSet) {
      if (!seenSet.has(id)) {
        state.marathon.seenInCycle.push(id);
        seenSet.add(id);
      }
    }
    state.marathon.remainingPool = state.marathon.remainingPool.filter((id) => !batchSet.has(id));
    state.marathon.activeBatch = null;
  }

  // QUIZ RENDER
  function renderQuiz() {
    if (!activeSession || activeSession.items.length === 0) {
      switchView("home");
      renderHome();
      return;
    }

    const item = activeSession.items[activeSession.index];
    const q = questionById.get(item.id);
    const total = activeSession.items.length;
    const isShowAll = Boolean(activeSession.showAll);

    document.getElementById("quizSessionTitle").textContent = activeSession.title;
    document.getElementById("quizSessionMeta").textContent = activeSession.metaText;
    const modeBtn = document.getElementById("quizViewModeBtn");
    if (modeBtn) modeBtn.textContent = isShowAll ? "Xem từng câu" : "Hiện tất cả";

    const okCount = activeSession.items.filter((i) => i.graded && i.status === "ok").length;
    const errCount = activeSession.items.filter((i) => i.graded && i.status === "err").length;
    const partialCount = activeSession.items.filter((i) => i.graded && i.status === "partial").length;
    const gradedCount = okCount + errCount + partialCount;

    document.getElementById("quizMapCount").textContent = `${gradedCount}/${total}`;
    const pct = isShowAll
      ? Math.round((gradedCount / total) * 100)
      : Math.round(((activeSession.index + 1) / total) * 100);
    document.getElementById("quizProgressBar").style.width = `${pct}%`;
    document.getElementById("quizCounterPos").textContent = isShowAll
      ? `Tất cả ${total} câu`
      : `Câu ${activeSession.index + 1} / ${total}`;
    document.getElementById("quizCounterOk").textContent = okCount;
    document.getElementById("quizCounterErr").textContent = errCount;
    document.getElementById("quizCounterPartial").textContent = partialCount;
    document.getElementById("quizCounterPartialWrap").classList.toggle("hidden", partialCount === 0);

    document.getElementById("questionCard").classList.toggle("hidden", isShowAll);
    document.getElementById("allQuestionsWrap").classList.toggle("hidden", !isShowAll);
    document.getElementById("nextMarathonFromSidebarBtn").classList.toggle("hidden", activeSession.mode !== "marathon");

    if (isShowAll) {
      renderAllQuestions();
      renderQuestionMap();
      return;
    }

    // Badges (NEVER show how many correct answers for multi!)
    const typeBadge = document.getElementById("qBadgeType");
    if (q.type === "multi") {
      typeBadge.className = "badge badge-multi";
      typeBadge.textContent = "Nhiều đáp án";
    } else {
      typeBadge.className = "badge badge-single";
      typeBadge.textContent = "Một đáp án";
    }

    const ch = chapterByNum.get(q.chapter);
    document.getElementById("qBadgeChapter").textContent = `${ch ? ch.code : "Ch." + q.chapter} • Tr.${q.page}`;
    document.getElementById("qBadgeSource").classList.toggle("hidden", q.source !== "sample_exam");
    document.getElementById("qSectionText").textContent = q.section || "";
    document.getElementById("qSectionText").title = q.section || "";

    const isBookmarked = state.bookmarks.includes(q.id);
    const bmBtn = document.getElementById("qBookmarkBtn");
    bmBtn.classList.toggle("bookmarked", isBookmarked);
    bmBtn.title = isBookmarked ? "Bỏ đánh dấu" : "Đánh dấu câu hỏi";

    document.getElementById("qText").textContent = q.question;

    // Helper text without revealing answer count!
    const helper = document.getElementById("qHelperNote");
    if (item.graded) {
      helper.textContent = "";
    } else if (q.type === "multi") {
      helper.textContent = "Câu hỏi nhiều đáp án — chọn các phương án bạn cho là đúng rồi nhấn Kiểm tra đáp án.";
    } else {
      helper.textContent = "Chọn một phương án đúng nhất.";
    }

    // Options
    const optionsEl = document.getElementById("optionsList");
    optionsEl.innerHTML = "";
    const correctSet = new Set(q.correct);
    const selectedSet = new Set(item.selected);

    item.optionOrder.forEach((origIdx, displayPos) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "option-item";
      btn.dataset.type = q.type;
      btn.dataset.origIdx = origIdx;

      const isSelected = selectedSet.has(origIdx);
      const isCorrect = correctSet.has(origIdx);
      let resultTag = "";

      if (item.graded) {
        btn.disabled = true;
        if (isCorrect && isSelected) {
          btn.classList.add("state-correct");
          resultTag = "Chính xác";
        } else if (isCorrect && !isSelected) {
          btn.classList.add("state-missed");
          resultTag = "Đáp án đúng";
        } else if (!isCorrect && isSelected) {
          btn.classList.add("state-wrong");
          resultTag = "Không đúng";
        }
      } else if (isSelected) {
        btn.classList.add("selected");
      }

      btn.innerHTML = `
        <span class="option-control" aria-hidden="true"></span>
        <span class="option-label-letter">${LETTERS[displayPos]}.</span>
        <span class="option-text">${escapeHtml(q.options[origIdx])}</span>
        ${resultTag ? `<span class="option-result-tag">${resultTag}</span>` : ""}
      `;

      if (!item.graded) {
        btn.addEventListener("click", () => handleSelectOption(origIdx));
      }
      optionsEl.appendChild(btn);
    });

    // Action buttons
    document.getElementById("prevQuestionBtn").disabled = activeSession.index === 0;
    const isLast = activeSession.index === total - 1;
    document.getElementById("nextQuestionBtn").textContent = isLast ? "Xem tổng kết →" : "Câu tiếp →";

    const checkBtn = document.getElementById("checkAnswerBtn");
    const finishExamBtn = document.getElementById("finishExamBtn");

    if (activeSession.instantMode) {
      checkBtn.classList.toggle("hidden", item.graded);
      checkBtn.disabled = item.selected.length === 0;
      finishExamBtn.classList.add("hidden");
    } else {
      checkBtn.classList.add("hidden");
      finishExamBtn.classList.toggle("hidden", activeSession.finished);
    }

    // Explanation box
    const expBox = document.getElementById("explanationBox");
    if (item.graded) {
      expBox.classList.remove("hidden", "is-correct", "is-wrong", "is-partial");
      const statusEl = document.getElementById("explanationStatus");
      if (item.status === "ok") {
        expBox.classList.add("is-correct");
        statusEl.textContent = "✓ Chính xác!";
      } else if (item.status === "partial") {
        expBox.classList.add("is-partial");
        statusEl.textContent = "△ Đúng một phần (chưa đủ hoặc có chọn nhầm)";
      } else {
        expBox.classList.add("is-wrong");
        statusEl.textContent = "✕ Chưa chính xác";
      }

      const correctLabels = item.optionOrder
        .map((origIdx, pos) => (correctSet.has(origIdx) ? `${LETTERS[pos]}` : null))
        .filter(Boolean);
      document.getElementById("explanationAnswerSummary").textContent =
        `Đáp án đúng: ${correctLabels.join(", ")}`;
      document.getElementById("explanationText").textContent = q.explanation;
    } else {
      expBox.classList.add("hidden");
    }

    // Sidebar next marathon shortcut
    document.getElementById("nextMarathonFromSidebarBtn").classList.toggle("hidden", activeSession.mode !== "marathon");

    renderQuestionMap();
  }

  function handleSelectOption(origIdx) {
    const item = activeSession.items[activeSession.index];
    if (item.graded) return;
    const q = questionById.get(item.id);
    if (q.type === "single") {
      item.selected = [origIdx];
      if (activeSession.instantMode) {
        // Let user confirm or double-click? Single instant click is super intuitive!
        // Keep selection highlighted and grade immediately for crisp study feel
        gradeCurrentItem();
        return;
      }
    } else {
      const pos = item.selected.indexOf(origIdx);
      if (pos >= 0) item.selected.splice(pos, 1);
      else item.selected.push(origIdx);
    }
    saveState();
    renderQuiz();
  }

  function gradeCurrentItem() {
    const item = activeSession.items[activeSession.index];
    if (item.graded || item.selected.length === 0) return;
    const q = questionById.get(item.id);
    item.graded = true;
    item.status = gradeQuestion(q, item.selected);
    recordHistory(q.id, item.status);
    saveState();
    renderQuiz();
    const expBox = document.getElementById("explanationBox");
    if (expBox) {
      setTimeout(() => expBox.scrollIntoView({ behavior: "smooth", block: "nearest" }), 60);
    }
  }

  function finishSession() {
    if (!activeSession) return;
    for (const item of activeSession.items) {
      if (!item.graded && item.selected.length > 0) {
        const q = questionById.get(item.id);
        item.graded = true;
        item.status = gradeQuestion(q, item.selected);
        recordHistory(q.id, item.status);
      }
    }
    activeSession.finished = true;
    if (activeSession.mode === "marathon") {
      commitMarathonBatchIfNeeded();
    }
    saveState();
    switchView("summary");
    renderSummary();
  }

  function updateLiveCounters() {
    if (!activeSession) return;
    const total = activeSession.items.length;
    const okCount = activeSession.items.filter((i) => i.graded && i.status === "ok").length;
    const errCount = activeSession.items.filter((i) => i.graded && i.status === "err").length;
    const partialCount = activeSession.items.filter((i) => i.graded && i.status === "partial").length;
    const gradedCount = okCount + errCount + partialCount;

    document.getElementById("quizMapCount").textContent = `${gradedCount}/${total}`;
    if (activeSession.showAll) {
      document.getElementById("quizProgressBar").style.width = `${Math.round((gradedCount / total) * 100)}%`;
    }
    document.getElementById("quizCounterOk").textContent = okCount;
    document.getElementById("quizCounterErr").textContent = errCount;
    document.getElementById("quizCounterPartial").textContent = partialCount;
    document.getElementById("quizCounterPartialWrap").classList.toggle("hidden", partialCount === 0);
  }

  function renderAllQuestionCard(item, idx) {
    const q = questionById.get(item.id);
    const ch = chapterByNum.get(q.chapter);
    const correctSet = new Set(q.correct);
    const selectedSet = new Set(item.selected);
    const isBookmarked = state.bookmarks.includes(q.id);

    const card = document.createElement("article");
    card.className = "question-card all-q-card";
    card.id = `all-q-${idx}`;

    const helperText = item.graded
      ? ""
      : q.type === "multi"
        ? "Câu hỏi nhiều đáp án — chọn các phương án đúng rồi nhấn Kiểm tra đáp án."
        : "Chọn một phương án đúng nhất.";

    const optionsHtml = item.optionOrder
      .map((origIdx, displayPos) => {
        const isSelected = selectedSet.has(origIdx);
        const isCorrect = correctSet.has(origIdx);
        let stateCls = "";
        let resultTag = "";
        if (item.graded) {
          if (isCorrect && isSelected) {
            stateCls = "state-correct";
            resultTag = "Chính xác";
          } else if (isCorrect && !isSelected) {
            stateCls = "state-missed";
            resultTag = "Đáp án đúng";
          } else if (!isCorrect && isSelected) {
            stateCls = "state-wrong";
            resultTag = "Không đúng";
          }
        } else if (isSelected) {
          stateCls = "selected";
        }
        return `
          <button type="button" class="option-item ${stateCls}" data-type="${q.type}" data-orig-idx="${origIdx}" ${item.graded ? "disabled" : ""}>
            <span class="option-control" aria-hidden="true"></span>
            <span class="option-label-letter">${LETTERS[displayPos]}.</span>
            <span class="option-text">${escapeHtml(q.options[origIdx])}</span>
            ${resultTag ? `<span class="option-result-tag">${resultTag}</span>` : ""}
          </button>
        `;
      })
      .join("");

    let expHtml = "";
    if (item.graded) {
      const boxCls = item.status === "ok" ? "is-correct" : item.status === "partial" ? "is-partial" : "is-wrong";
      const statusTxt =
        item.status === "ok"
          ? "✓ Chính xác!"
          : item.status === "partial"
            ? "△ Đúng một phần (chưa đủ hoặc có chọn nhầm)"
            : "✕ Chưa chính xác";
      const correctLabels = item.optionOrder
        .map((origIdx, pos) => (correctSet.has(origIdx) ? `${LETTERS[pos]}` : null))
        .filter(Boolean);
      expHtml = `
        <div class="explanation-box ${boxCls}" aria-live="polite">
          <div class="explanation-status">${statusTxt}</div>
          <div class="explanation-answer-summary">Đáp án đúng: ${correctLabels.join(", ")}</div>
          <div class="explanation-body"><strong>Giải thích:</strong> ${escapeHtml(q.explanation)}</div>
        </div>
      `;
    }

    const showCheckBtn = activeSession.instantMode && !item.graded && q.type === "multi";
    const actionHtml = showCheckBtn
      ? `<div class="all-q-actions">
           <button type="button" class="btn btn-primary btn-sm" data-check-idx="${idx}" ${item.selected.length === 0 ? "disabled" : ""}>Kiểm tra đáp án</button>
         </div>`
      : "";

    card.innerHTML = `
      <div class="question-meta-row">
        <div class="meta-badges">
          <span class="badge ${q.type === "multi" ? "badge-multi" : "badge-single"}">${q.type === "multi" ? "Nhiều đáp án" : "Một đáp án"}</span>
          <span class="badge badge-neutral">${ch ? ch.code : "Ch." + q.chapter} • Tr.${q.page}</span>
          ${q.source === "sample_exam" ? `<span class="badge badge-sample">Đề mẫu</span>` : ""}
        </div>
        <div class="meta-right">
          <span class="q-section-text" title="${escapeHtml(q.section || "")}">${escapeHtml(q.section || "")}</span>
          <button class="icon-btn sm ${isBookmarked ? "bookmarked" : ""}" type="button" data-bm-idx="${idx}" title="${isBookmarked ? "Bỏ đánh dấu" : "Đánh dấu câu hỏi"}">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
            </svg>
          </button>
        </div>
      </div>
      <div class="question-text"><span class="all-q-number">Câu ${idx + 1}.</span>${escapeHtml(q.question)}</div>
      ${helperText ? `<div class="question-helper">${helperText}</div>` : ""}
      <div class="options-list" role="group" aria-label="Các phương án trả lời">${optionsHtml}</div>
      ${actionHtml}
      ${expHtml}
    `;

    card.querySelector("[data-bm-idx]").addEventListener("click", () => {
      toggleBookmark(item.id);
      const updated = renderAllQuestionCard(item, idx);
      card.replaceWith(updated);
      renderQuestionMap();
    });

    if (!item.graded) {
      card.querySelectorAll(".option-item").forEach((btn) => {
        btn.addEventListener("click", () => {
          const origIdx = Number(btn.dataset.origIdx);
          if (q.type === "single") {
            item.selected = [origIdx];
            if (activeSession.instantMode) {
              item.graded = true;
              item.status = gradeQuestion(q, item.selected);
              recordHistory(q.id, item.status);
            }
          } else {
            const pos = item.selected.indexOf(origIdx);
            if (pos >= 0) item.selected.splice(pos, 1);
            else item.selected.push(origIdx);
          }
          activeSession.index = idx;
          saveState();
          const updated = renderAllQuestionCard(item, idx);
          card.replaceWith(updated);
          updateLiveCounters();
          renderQuestionMap();
        });
      });

      const checkBtn = card.querySelector("[data-check-idx]");
      if (checkBtn) {
        checkBtn.addEventListener("click", () => {
          if (item.selected.length === 0) return;
          item.graded = true;
          item.status = gradeQuestion(q, item.selected);
          recordHistory(q.id, item.status);
          activeSession.index = idx;
          saveState();
          const updated = renderAllQuestionCard(item, idx);
          card.replaceWith(updated);
          updateLiveCounters();
          renderQuestionMap();
        });
      }
    }

    return card;
  }

  function renderAllQuestions() {
    const list = document.getElementById("allQuestionsList");
    list.innerHTML = "";
    const frag = document.createDocumentFragment();
    activeSession.items.forEach((item, idx) => {
      frag.appendChild(renderAllQuestionCard(item, idx));
    });
    list.appendChild(frag);
  }

  function renderQuestionMap() {
    const grid = document.getElementById("questionMapGrid");
    grid.innerHTML = "";
    activeSession.items.forEach((item, idx) => {
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "map-tile";
      if (!activeSession.showAll && idx === activeSession.index) tile.classList.add("current");
      if (item.graded) {
        if (item.status === "ok") tile.classList.add("ok");
        else if (item.status === "partial") tile.classList.add("partial");
        else if (item.status === "err") tile.classList.add("err");
      } else if (item.selected.length > 0) {
        tile.classList.add("selected-ungraded");
      }
      if (state.bookmarks.includes(item.id)) tile.classList.add("has-bookmark");
      tile.textContent = idx + 1;
      tile.addEventListener("click", () => {
        activeSession.index = idx;
        closeMobileSidebar();
        if (activeSession.showAll) {
          const target = document.getElementById(`all-q-${idx}`);
          if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
        } else {
          renderQuiz();
          scrollContentTop(false);
        }
      });
      grid.appendChild(tile);
    });
  }

  function openMobileSidebar() {
    document.getElementById("quizSidebar").classList.add("open");
    document.getElementById("sidebarBackdrop").classList.remove("hidden");
  }

  function closeMobileSidebar() {
    document.getElementById("quizSidebar").classList.remove("open");
    document.getElementById("sidebarBackdrop").classList.add("hidden");
  }

  // SUMMARY RENDER
  function renderSummary() {
    if (!activeSession) {
      switchView("home");
      return;
    }
    const items = activeSession.items;
    const total = items.length;
    const ok = items.filter((i) => i.status === "ok").length;
    const partial = items.filter((i) => i.status === "partial").length;
    const err = items.filter((i) => i.status === "err").length;
    const unanswered = total - ok - partial - err;
    const pct = total > 0 ? Math.round((ok / total) * 100) : 0;

    document.getElementById("summaryTitle").textContent = activeSession.title;
    document.getElementById("summarySubtitle").textContent = activeSession.metaText;
    document.getElementById("summaryScorePct").textContent = `${pct}%`;
    document.getElementById("summaryScoreFraction").textContent = `${ok} / ${total} câu đúng hoàn toàn`;
    document.getElementById("sumOk").textContent = ok;
    document.getElementById("sumPartial").textContent = partial;
    document.getElementById("sumErr").textContent = err;
    document.getElementById("sumUnanswered").textContent = unanswered;

    const retryBtn = document.getElementById("summaryRetryWrongBtn");
    const wrongIds = items.filter((i) => i.status !== "ok").map((i) => i.id);
    retryBtn.classList.toggle("hidden", wrongIds.length === 0);
    retryBtn.textContent = `Làm lại ${wrongIds.length} câu chưa đúng`;

    const nextMarathonBtn = document.getElementById("summaryNextMarathonBtn");
    const cycleNotice = document.getElementById("summaryCycleNotice");
    if (activeSession.mode === "marathon") {
      nextMarathonBtn.classList.remove("hidden");
      const remain = state.marathon.remainingPool.length;
      const done = state.marathon.seenInCycle.length;
      cycleNotice.classList.remove("hidden");
      if (remain === 0) {
        cycleNotice.textContent = `🎉 Chúc mừng! Bạn đã hoàn thành toàn bộ ${allQuestionIds.length.toLocaleString("vi-VN")} câu hỏi trong chu kỳ ${state.marathon.cycle}. Bấm nút bên dưới để trộn chu kỳ mới!`;
        nextMarathonBtn.textContent = "Bắt đầu chu kỳ mới (20 câu)";
      } else {
        cycleNotice.textContent = `Tiến độ chu kỳ ${state.marathon.cycle}: ${done.toLocaleString("vi-VN")} / ${allQuestionIds.length.toLocaleString("vi-VN")} câu — Còn ${remain.toLocaleString("vi-VN")} câu chưa làm.`;
        nextMarathonBtn.textContent =
          remain < MARATHON_BATCH_SIZE
            ? `Làm ${remain} câu còn lại →`
            : "Làm tiếp 20 câu ngẫu nhiên mới →";
      }
    } else {
      nextMarathonBtn.classList.add("hidden");
      cycleNotice.classList.add("hidden");
    }

    const reviewWrap = document.getElementById("summaryReviewList");
    reviewWrap.innerHTML = "";
    items.forEach((item, idx) => {
      const q = questionById.get(item.id);
      const correctSet = new Set(q.correct);
      const selectedSet = new Set(item.selected);
      const statusLabel =
        item.status === "ok"
          ? { cls: "badge-ok", txt: "Đúng" }
          : item.status === "partial"
            ? { cls: "badge-multi", txt: "Một phần" }
            : item.status === "err"
              ? { cls: "badge-err", txt: "Sai" }
              : { cls: "badge-neutral", txt: "Chưa làm" };
      const card = document.createElement("div");
      card.className = "browse-item";
      card.innerHTML = `
        <div class="browse-item-head">
          <div class="meta-badges">
            <span class="badge ${statusLabel.cls}">Câu ${idx + 1}: ${statusLabel.txt}</span>
            <span class="badge badge-neutral">${q.type === "multi" ? "Nhiều đáp án" : "Một đáp án"}</span>
            <span class="badge badge-neutral">Ch.${q.chapter} • Tr.${q.page}</span>
            ${q.source === "sample_exam" ? `<span class="badge badge-sample">Đề mẫu</span>` : ""}
          </div>
        </div>
        <div class="browse-q-text">${escapeHtml(q.question)}</div>
        <ul class="browse-options">
          ${item.optionOrder
            .map((origIdx, pos) => {
              const isAns = correctSet.has(origIdx);
              const isSel = selectedSet.has(origIdx);
              const tag = isAns ? " ✓" : isSel ? " (Bạn chọn)" : "";
              return `<li class="browse-opt ${isAns ? "is-ans" : ""}">${LETTERS[pos]}. ${escapeHtml(q.options[origIdx])}${tag}</li>`;
            })
            .join("")}
        </ul>
        <div class="browse-exp"><strong>Giải thích:</strong> ${escapeHtml(q.explanation)}</div>
      `;
      reviewWrap.appendChild(card);
    });
  }

  // BROWSE VIEW
  function initBrowseControls() {
    const chSelect = document.getElementById("browseChapterSelect");
    chSelect.innerHTML = `<option value="all">Tất cả ${bank.chapters.length} chương</option>`;
    for (const ch of bank.chapters) {
      const opt = document.createElement("option");
      opt.value = String(ch.chapter);
      opt.textContent = `Chương ${ch.chapter} (${ch.code}) — ${ch.title}`;
      chSelect.appendChild(opt);
    }
  }

  function applyBrowseFilters(resetLimit = true) {
    if (resetLimit) browseShownCount = BROWSE_PAGE_SIZE;
    const kw = document.getElementById("browseSearchInput").value.trim().toLowerCase();
    const chVal = document.getElementById("browseChapterSelect").value;
    const typeVal = document.getElementById("browseTypeSelect").value;
    const srcVal = document.getElementById("browseSourceSelect").value;

    browseFiltered = bank.questions.filter((q) => {
      if (chVal !== "all" && String(q.chapter) !== chVal) return false;
      if (typeVal !== "all" && q.type !== typeVal) return false;
      if (srcVal !== "all" && q.source !== srcVal) return false;
      if (kw) {
        const hay = `${q.question} ${q.section || ""} ${q.explanation} ${q.options.join(" ")}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });

    renderBrowseList();
  }

  function renderBrowseList() {
    const showAns = document.getElementById("browseShowAnswers").checked;
    document.getElementById("browseResultMeta").textContent =
      `Tìm thấy ${browseFiltered.length.toLocaleString("vi-VN")} câu hỏi (sắp xếp theo thứ tự giáo trình từ trên xuống dưới).`;

    const list = document.getElementById("browseList");
    list.innerHTML = "";
    const slice = browseFiltered.slice(0, browseShownCount);

    if (slice.length === 0) {
      list.innerHTML = `<div class="empty-state">Không tìm thấy câu hỏi phù hợp với bộ lọc.</div>`;
    } else {
      for (const q of slice) {
        list.appendChild(createBrowseCard(q, showAns));
      }
    }

    const loadMoreWrap = document.getElementById("browseLoadMoreWrap");
    const hasMore = browseFiltered.length > browseShownCount;
    loadMoreWrap.classList.toggle("hidden", !hasMore);
    if (hasMore) {
      document.getElementById("browseLoadMoreBtn").textContent =
        `Tải thêm (đang xem ${slice.length}/${browseFiltered.length})`;
    }
  }

  function createBrowseCard(q, showAns) {
    const correctSet = new Set(q.correct);
    const ch = chapterByNum.get(q.chapter);
    const card = document.createElement("article");
    card.className = "browse-item";
    const isBm = state.bookmarks.includes(q.id);
    card.innerHTML = `
      <div class="browse-item-head">
        <div class="meta-badges">
          <span class="badge badge-neutral">${ch ? ch.code : "Ch." + q.chapter} • #${q.order} • Tr.${q.page}</span>
          <span class="badge ${q.type === "multi" ? "badge-multi" : "badge-single"}">${q.type === "multi" ? "Nhiều đáp án" : "Một đáp án"}</span>
          ${q.source === "sample_exam" ? `<span class="badge badge-sample">Đề mẫu</span>` : ""}
        </div>
        <button class="icon-btn sm ${isBm ? "bookmarked" : ""}" type="button" data-bm="${q.id}" title="Đánh dấu">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
          </svg>
        </button>
      </div>
      ${q.section ? `<div class="muted" style="font-size:0.78rem;margin-bottom:0.35rem">${escapeHtml(q.section)}</div>` : ""}
      <div class="browse-q-text">${escapeHtml(q.question)}</div>
      <ul class="browse-options">
        ${q.options
          .map((opt, idx) => {
            const cls = showAns && correctSet.has(idx) ? "is-ans" : "";
            return `<li class="browse-opt ${cls}">${LETTERS[idx]}. ${escapeHtml(opt)}${showAns && correctSet.has(idx) ? " ✓" : ""}</li>`;
          })
          .join("")}
      </ul>
      ${showAns ? `<div class="browse-exp"><strong>Giải thích:</strong> ${escapeHtml(q.explanation)}</div>` : ""}
    `;
    card.querySelector("[data-bm]").addEventListener("click", (e) => {
      toggleBookmark(q.id);
      e.currentTarget.classList.toggle("bookmarked", state.bookmarks.includes(q.id));
    });
    return card;
  }

  // COLLECTION VIEW (Wrong / Bookmarks)
  function renderCollection(mode) {
    currentCollectionMode = mode;
    const isWrong = mode === "wrong";
    const ids = isWrong
      ? bank.questions
          .filter((q) => state.history[q.id] && state.history[q.id].status !== "ok")
          .map((q) => q.id)
      : state.bookmarks.slice();

    document.getElementById("collectionTitle").textContent = isWrong
      ? `Câu chưa đúng (${ids.length})`
      : `Câu đã đánh dấu (${ids.length})`;
    document.getElementById("collectionDesc").textContent = isWrong
      ? "Danh sách các câu bạn từng làm sai hoặc đúng một phần để ôn tập lại."
      : "Các câu hỏi bạn đã lưu đánh dấu để xem lại nhanh.";

    document.getElementById("startCollectionQuizBtn").disabled = ids.length === 0;
    document.getElementById("clearCollectionBtn").classList.toggle("hidden", ids.length === 0);

    const list = document.getElementById("collectionList");
    list.innerHTML = "";
    if (ids.length === 0) {
      list.innerHTML = `<div class="empty-state">${
        isWrong
          ? "Bạn chưa có câu nào làm sai. Tiếp tục phát huy nhé!"
          : "Chưa có câu hỏi nào được đánh dấu. Nhấn biểu tượng bookmark khi làm bài để lưu lại."
      }</div>`;
      return;
    }
    ids.slice(0, 120).forEach((id) => {
      const q = questionById.get(id);
      if (q) list.appendChild(createBrowseCard(q, true));
    });
  }

  function toggleBookmark(qid) {
    const idx = state.bookmarks.indexOf(qid);
    if (idx >= 0) {
      state.bookmarks.splice(idx, 1);
      showToast("Đã bỏ đánh dấu câu hỏi");
    } else {
      state.bookmarks.push(qid);
      showToast("Đã đánh dấu câu hỏi");
    }
    saveState();
  }

  // MODAL HELPERS
  function openModal(title, bodyHtml, footHtml) {
    document.getElementById("modalTitle").textContent = title;
    document.getElementById("modalBody").innerHTML = bodyHtml;
    document.getElementById("modalFoot").innerHTML = footHtml;
    document.getElementById("sessionSettingsModal").classList.remove("hidden");
  }

  function closeModal() {
    document.getElementById("sessionSettingsModal").classList.add("hidden");
  }

  function openChapterFilterModal(chapterNum) {
    const ch = chapterByNum.get(chapterNum);
    const qs = bank.questions.filter((q) => q.chapter === chapterNum);
    const cSample = qs.filter((q) => q.source === "sample_exam").length;
    const cUnseen = qs.filter((q) => !state.history[q.id]).length;
    const cWrong = qs.filter((q) => state.history[q.id] && state.history[q.id].status !== "ok").length;
    const cMulti = qs.filter((q) => q.type === "multi").length;
    const cSingle = qs.length - cMulti;

    openModal(
      `Tùy chọn: Chương ${ch.chapter} (${ch.code})`,
      `
      <div class="muted" style="font-size:0.88rem">${escapeHtml(ch.title)}</div>
      <div class="modal-option-list">
        <label class="modal-radio-card"><span><input type="radio" name="chFilter" value="all" checked /> Tất cả câu hỏi</span><span class="mono muted">${qs.length}</span></label>
        <label class="modal-radio-card"><span><input type="radio" name="chFilter" value="unseen" /> Chỉ câu chưa làm</span><span class="mono muted">${cUnseen}</span></label>
        <label class="modal-radio-card"><span><input type="radio" name="chFilter" value="wrong" /> Chỉ câu chưa đúng</span><span class="mono muted">${cWrong}</span></label>
        <label class="modal-radio-card"><span><input type="radio" name="chFilter" value="sample" /> Chỉ câu trích từ đề mẫu</span><span class="mono muted">${cSample}</span></label>
        <label class="modal-radio-card"><span><input type="radio" name="chFilter" value="single" /> Chỉ câu một đáp án</span><span class="mono muted">${cSingle}</span></label>
        <label class="modal-radio-card"><span><input type="radio" name="chFilter" value="multi" /> Chỉ câu nhiều đáp án</span><span class="mono muted">${cMulti}</span></label>
      </div>
      `,
      `
      <button class="btn btn-ghost" type="button" data-close-modal="true">Hủy</button>
      <button class="btn btn-primary" type="button" id="modalStartChBtn">Bắt đầu làm bài</button>
      `
    );

    document.getElementById("modalStartChBtn").addEventListener("click", () => {
      const selected = document.querySelector('input[name="chFilter"]:checked')?.value || "all";
      closeModal();
      startChapterQuiz(chapterNum, selected);
    });
  }

  function openQuizOptionsModal() {
    if (!activeSession) return;
    const isMarathon = activeSession.mode === "marathon";
    openModal(
      "Tùy chọn phiên hiện tại",
      `
      <label class="toggle-chip" style="border-radius:10px;padding:0.65rem 0.85rem">
        <input id="modalInstant" type="checkbox" ${activeSession.instantMode ? "checked" : ""} />
        <span>Hiển thị đáp án &amp; giải thích ngay khi trả lời</span>
      </label>
      ${
        isMarathon
          ? `<p class="muted" style="font-size:0.84rem">Trong chế độ 20 câu ngẫu nhiên toàn bộ đề, thứ tự câu hỏi và đáp án luôn được trộn tự động.</p>`
          : `
            <label class="toggle-chip" style="border-radius:10px;padding:0.65rem 0.85rem">
              <input id="modalShuffleOpt" type="checkbox" ${activeSession.shuffleOptions ? "checked" : ""} />
              <span>Trộn thứ tự đáp án cho các câu chưa làm</span>
            </label>
          `
      }
      `,
      `
      <button class="btn btn-ghost" type="button" data-close-modal="true">Đóng</button>
      <button class="btn btn-primary" type="button" id="modalApplyQuizOpt">Áp dụng</button>
      `
    );

    document.getElementById("modalApplyQuizOpt").addEventListener("click", () => {
      activeSession.instantMode = document.getElementById("modalInstant").checked;
      state.prefs.instantMode = activeSession.instantMode;
      if (!isMarathon) {
        const wantShuffleOpt = document.getElementById("modalShuffleOpt").checked;
        if (wantShuffleOpt !== activeSession.shuffleOptions) {
          activeSession.shuffleOptions = wantShuffleOpt;
          state.prefs.shuffleOptions = wantShuffleOpt;
          for (const it of activeSession.items) {
            if (!it.graded) {
              const q = questionById.get(it.id);
              it.optionOrder = getOptionOrder(q, wantShuffleOpt);
            }
          }
        }
      }
      saveState();
      closeModal();
      renderQuiz();
      showToast("Đã cập nhật tùy chọn phiên.");
    });
  }

  // EVENT BINDINGS
  document.getElementById("brandHomeBtn").addEventListener("click", () => {
    switchView("home");
    renderHome();
  });
  document.getElementById("navHomeBtn").addEventListener("click", () => {
    switchView("home");
    renderHome();
  });
  document.getElementById("navMarathonBtn").addEventListener("click", () => {
    if (state.marathon.activeBatch && !state.marathon.activeBatch.finished) {
      activeSession = state.marathon.activeBatch;
      switchView("quiz");
      renderQuiz();
    } else {
      startMarathonBatch(false);
    }
  });
  document.getElementById("navWrongBtn").addEventListener("click", () => {
    switchView("wrong");
    renderCollection("wrong");
  });
  document.getElementById("navBookmarkBtn").addEventListener("click", () => {
    switchView("bookmark");
    renderCollection("bookmark");
  });
  document.getElementById("navBrowseBtn").addEventListener("click", () => {
    switchView("browse");
    applyBrowseFilters(false);
  });

  document.querySelectorAll(".mobile-nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const t = btn.dataset.viewTarget;
      if (t === "home") { switchView("home"); renderHome(); }
      else if (t === "marathon") {
        if (state.marathon.activeBatch && !state.marathon.activeBatch.finished) {
          activeSession = state.marathon.activeBatch;
          switchView("quiz");
          renderQuiz();
        } else startMarathonBatch(false);
      } else if (t === "wrong") { switchView("wrong"); renderCollection("wrong"); }
      else if (t === "bookmark") { switchView("bookmark"); renderCollection("bookmark"); }
      else if (t === "browse") { switchView("browse"); applyBrowseFilters(false); }
    });
  });

  // Home pref toggles
  document.getElementById("optShuffleQuestions").addEventListener("change", (e) => {
    state.prefs.shuffleQuestions = e.target.checked;
    saveState();
  });
  document.getElementById("optShuffleOptions").addEventListener("change", (e) => {
    state.prefs.shuffleOptions = e.target.checked;
    saveState();
  });
  document.getElementById("optInstantMode").addEventListener("change", (e) => {
    state.prefs.instantMode = e.target.checked;
    saveState();
  });

  // Marathon actions
  document.getElementById("startMarathonBtn").addEventListener("click", () => startMarathonBatch(false));
  document.getElementById("resumeMarathonBtn").addEventListener("click", () => {
    if (state.marathon.activeBatch && !state.marathon.activeBatch.finished) {
      activeSession = state.marathon.activeBatch;
      switchView("quiz");
      renderQuiz();
    }
  });
  document.getElementById("resetMarathonBtn").addEventListener("click", () => {
    if (confirm("Trộn lại toàn bộ câu hỏi và bắt đầu chu kỳ 20 câu mới từ đầu?")) {
      state.marathon.cycle += 1;
      state.marathon.seenInCycle = [];
      state.marathon.remainingPool = shuffleArray(allQuestionIds);
      state.marathon.activeBatch = null;
      saveState();
      renderHome();
      showToast("Đã trộn mới toàn bộ chu kỳ 20 câu.");
    }
  });

  // Export/Import/Reset
  document.getElementById("exportProgressBtn").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tien_do_on_tap_ttncs_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Đã xuất file tiến độ.");
  });
  document.getElementById("importProgressBtn").addEventListener("click", () => {
    document.getElementById("importProgressInput").click();
  });
  document.getElementById("importProgressInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        safeSetItem(STORAGE_KEY, JSON.stringify(parsed));
        state = loadState();
        renderHome();
        showToast("Đã nhập tiến độ thành công!");
      } catch {
        showToast("File tiến độ không hợp lệ.");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  });
  document.getElementById("resetAllBtn").addEventListener("click", () => {
    if (confirm("Xóa toàn bộ lịch sử làm bài, đánh dấu và tiến độ 20 câu ngẫu nhiên?")) {
      safeRemoveItem(STORAGE_KEY);
      state = defaultState();
      activeSession = null;
      saveState();
      renderHome();
      showToast("Đã xóa toàn bộ tiến độ.");
    }
  });

  // Quiz controls
  document.getElementById("quizBackBtn").addEventListener("click", () => {
    saveState();
    switchView("home");
    renderHome();
  });
  document.getElementById("quizViewModeBtn").addEventListener("click", () => {
    if (!activeSession) return;
    activeSession.showAll = !activeSession.showAll;
    state.prefs.showAll = activeSession.showAll;
    saveState();
    renderQuiz();
    scrollContentTop(false);
  });
  document.getElementById("quizToggleShuffleBtn").addEventListener("click", openQuizOptionsModal);
  document.getElementById("quizMapBtn").addEventListener("click", openMobileSidebar);
  document.getElementById("closeSidebarBtn").addEventListener("click", closeMobileSidebar);
  document.getElementById("sidebarBackdrop").addEventListener("click", closeMobileSidebar);

  document.getElementById("qBookmarkBtn").addEventListener("click", () => {
    const item = activeSession.items[activeSession.index];
    toggleBookmark(item.id);
    renderQuiz();
  });
  document.getElementById("checkAnswerBtn").addEventListener("click", gradeCurrentItem);
  document.getElementById("finishExamBtn").addEventListener("click", finishSession);
  document.getElementById("finishAllBtn").addEventListener("click", finishSession);
  document.getElementById("finishSessionSidebarBtn").addEventListener("click", finishSession);
  document.getElementById("nextMarathonFromSidebarBtn").addEventListener("click", () => {
    if (activeSession?.mode === "marathon") {
      commitMarathonBatchIfNeeded();
      saveState();
    }
    startMarathonBatch(false);
  });

  document.getElementById("prevQuestionBtn").addEventListener("click", () => {
    if (activeSession.index > 0) {
      activeSession.index--;
      saveState();
      renderQuiz();
      scrollContentTop(false);
    }
  });
  document.getElementById("nextQuestionBtn").addEventListener("click", () => {
    if (activeSession.index < activeSession.items.length - 1) {
      activeSession.index++;
      saveState();
      renderQuiz();
      scrollContentTop(false);
    } else {
      finishSession();
    }
  });

  // Summary buttons
  document.getElementById("summaryReviewBtn").addEventListener("click", () => {
    document.getElementById("summaryReviewList").scrollIntoView({ behavior: "smooth" });
  });
  document.getElementById("summaryRetryWrongBtn").addEventListener("click", () => {
    const wrongIds = activeSession.items.filter((i) => i.status !== "ok").map((i) => i.id);
    if (wrongIds.length === 0) return;
    activeSession = buildSession({
      mode: "retry",
      title: `Làm lại câu chưa đúng (${wrongIds.length} câu)`,
      metaText: "Trộn thứ tự câu hỏi • Trộn đáp án",
      qids: wrongIds,
      shuffleQuestions: true,
      shuffleOptions: true,
      instantMode: true,
    });
    switchView("quiz");
    renderQuiz();
  });
  document.getElementById("summaryNextMarathonBtn").addEventListener("click", () => startMarathonBatch(false));
  document.getElementById("summaryHomeBtn").addEventListener("click", () => {
    switchView("home");
    renderHome();
  });

  // Browse controls
  document.getElementById("browseSearchInput").addEventListener("input", () => applyBrowseFilters(true));
  document.getElementById("browseChapterSelect").addEventListener("change", () => applyBrowseFilters(true));
  document.getElementById("browseTypeSelect").addEventListener("change", () => applyBrowseFilters(true));
  document.getElementById("browseSourceSelect").addEventListener("change", () => applyBrowseFilters(true));
  document.getElementById("browseShowAnswers").addEventListener("change", renderBrowseList);
  document.getElementById("browseLoadMoreBtn").addEventListener("click", () => {
    browseShownCount += BROWSE_PAGE_SIZE;
    renderBrowseList();
  });

  // Collection controls
  document.getElementById("startCollectionQuizBtn").addEventListener("click", () => {
    const isWrong = currentCollectionMode === "wrong";
    const ids = isWrong
      ? bank.questions.filter((q) => state.history[q.id] && state.history[q.id].status !== "ok").map((q) => q.id)
      : state.bookmarks.slice();
    if (ids.length === 0) return;
    activeSession = buildSession({
      mode: "collection",
      title: isWrong ? "Luyện tập câu chưa đúng" : "Luyện tập câu đã đánh dấu",
      metaText: "Trộn thứ tự câu hỏi • Trộn đáp án",
      qids: ids,
      shuffleQuestions: state.prefs.shuffleQuestions,
      shuffleOptions: true,
      instantMode: true,
    });
    switchView("quiz");
    renderQuiz();
  });
  document.getElementById("clearCollectionBtn").addEventListener("click", () => {
    const isWrong = currentCollectionMode === "wrong";
    if (isWrong) {
      if (!confirm("Xóa danh sách các câu đã làm sai khỏi lịch sử?")) return;
      for (const id of Object.keys(state.history)) {
        if (state.history[id].status !== "ok") delete state.history[id];
      }
    } else {
      if (!confirm("Bỏ đánh dấu tất cả câu hỏi đã lưu?")) return;
      state.bookmarks = [];
    }
    saveState();
    renderCollection(currentCollectionMode);
    showToast("Đã xóa danh sách.");
  });

  // Modal close delegation
  document.getElementById("sessionSettingsModal").addEventListener("click", (e) => {
    if (e.target.dataset.closeModal) closeModal();
  });

  // Keyboard shortcuts in quiz view
  document.addEventListener("keydown", (e) => {
    if (currentView !== "quiz" || !activeSession) return;
    if (e.target.matches("input, textarea, select")) return;
    const item = activeSession.items[activeSession.index];
    if (!item) return;

    if (["1", "2", "3", "4"].includes(e.key) && !item.graded) {
      const pos = Number(e.key) - 1;
      if (pos < item.optionOrder.length) {
        e.preventDefault();
        handleSelectOption(item.optionOrder[pos]);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!item.graded && item.selected.length > 0 && activeSession.instantMode) {
        gradeCurrentItem();
      } else if (activeSession.index < activeSession.items.length - 1) {
        activeSession.index++;
        saveState();
        renderQuiz();
      } else {
        finishSession();
      }
    } else if (e.key === "ArrowRight") {
      if (activeSession.index < activeSession.items.length - 1) {
        activeSession.index++;
        saveState();
        renderQuiz();
      }
    } else if (e.key === "ArrowLeft") {
      if (activeSession.index > 0) {
        activeSession.index--;
        saveState();
        renderQuiz();
      }
    } else if (e.key.toLowerCase() === "b") {
      toggleBookmark(item.id);
      renderQuiz();
    }
  });

  // Init
  initBrowseControls();
  renderHome();
})();
