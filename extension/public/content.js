
(() => {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();

  const isShown = (node) => {
    const r = node.getBoundingClientRect();
    const s = getComputedStyle(node);
    return r.width > 0 && r.height > 0 &&
      s.display !== "none" && s.visibility !== "hidden";
  };

  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    if (isShown(el)) return true;
    // Styled quizzes often hide the real <input>; accept it if its label is visible.
    if (el.tagName === "INPUT") {
      const label = el.labels?.[0] || el.closest("label");
      return !!label && isShown(label);
    }
    return false;
  };

  const selector =
    'input[type="radio"], [role="radio"], input[type="checkbox"], [role="checkbox"]';

  // Free-text answer fields (paragraph / short answer questions).
  const textSelector =
    'textarea, input[type="text"], input:not([type]), [contenteditable=""], [contenteditable="true"], [role="textbox"]';

  const normalize = (s) =>
    clean(s).replace(/^([A-H])\s*[.)\-:]\s*/i, "").trim();

  function labelText(el) {
    const label = el.labels?.[0] || el.closest("label");

    return clean(
      label?.innerText ||
      el.getAttribute("aria-label") ||
      el.parentElement?.innerText ||
      ""
    );
  }

  function isHeading(text) {
    return /^(question|questions|detected options|options|answer choices|instructions?)[:：]?$/i.test(text);
  }

  // Text that sits near a question but is not the question itself.
  const NOISE =
    /^(required|\*|select one|choose one|choose all that apply|select all that apply|clear selection|your answer|type your answer.*|\(?\d+(\.\d+)?\s*(points?|pts?|marks?)\)?|question\s*\d+(\s*(of|\/)\s*\d+)?)$/i;

  const precedes = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  function commonAncestor(els) {
    let node = els[0].parentElement;
    while (node && !els.every((e) => node.contains(e))) node = node.parentElement;
    return node || document.body;
  }

  function stripNumber(text) {
    return text.replace(/^\s*(?:q(?:uestion)?\.?\s*)?\d{1,3}\s*[.)\-:]\s+/i, "").trim();
  }

  // The question is the text that comes just BEFORE the first answer control and is not
  // itself an answer option. We widen the search one level at a time so a heading placed
  // above the options box is still found.
  function findQuestionText(anchors, allOptionTexts) {
    const first = anchors[0];

    // An explicit <label> on a text field is usually the question.
    if (anchors.length === 1 && first.labels?.[0]) {
      const t = clean(first.labels[0].innerText);
      if (t.length >= 12 && !NOISE.test(t)) return stripNumber(t);
    }

    let scope = commonAncestor(anchors);

    for (let depth = 0; scope && depth < 8; depth++, scope = scope.parentElement) {
      let found = [];

      for (const el of scope.querySelectorAll(
        'legend,h1,h2,h3,h4,h5,h6,p,div,span,li,td,label,strong,b,[role="heading"]'
      )) {
        if (!precedes(el, first)) continue;
        if (el.contains(first) || el.querySelector(selector + "," + textSelector)) continue;
        if (el.closest("#answerflow-suggestion")) continue;
        if (!isShown(el)) continue;

        const text = clean(el.innerText);
        if (text.length < 6 || text.length > 1000) continue;
        if (isHeading(text) || NOISE.test(text)) continue;
        if (text.length < 20 && /^(next|previous|back|submit|finish|continue|skip|clear)\b/i.test(text)) continue;

        const lower = text.toLowerCase();
        if (allOptionTexts.has(lower) || allOptionTexts.has(normalize(text).toLowerCase())) continue;
        if (text.length < 120 && /^[A-H]\s*[.)\-:]\s+\S/i.test(text)) continue; // looks like "A) Venus"

        found.push({ el, text });
      }

      // Keep only the innermost element when a parent just repeats its child's text.
      found = found.filter((a) => !found.some((b) => b !== a && a.el.contains(b.el)));

      if (found.length) {
        const recent = found.slice(-4);
        const pick = [...recent].reverse().find((f) => f.text.includes("?")) || recent[recent.length - 1];
        return stripNumber(pick.text);
      }
    }
    return "";
  }

  // Backup for questions written as bare text inside the options container.
  function questionFromLines(root, allOptionTexts) {
    const lines = (root.innerText || "").split(/\n+/).map(clean).filter(Boolean);
    const firstOption = lines.findIndex((l) =>
      allOptionTexts.has(l.toLowerCase()) || allOptionTexts.has(normalize(l).toLowerCase())
    );
    const before = firstOption > 0 ? lines.slice(0, firstOption) : [];
    return stripNumber(
      [...before].reverse().find((l) => l.length >= 6 && !isHeading(l) && !NOISE.test(l)) || ""
    );
  }

  function isSearchLike(el) {
    const meta = [
      el.getAttribute("aria-label"), el.name, el.placeholder, el.type, el.id,
      el.getAttribute("role"), el.getAttribute("autocomplete")
    ].join(" ").toLowerCase();
    return /search|combobox|e-?mail|password|phone|username|captcha|\bq\b|\burl\b/.test(meta) ||
      !!el.closest('form[role="search"],[role="search"]');
  }

  const isChecked = (c) => c.checked || c.getAttribute("aria-checked") === "true";
  const textOf = (el) => ("value" in el && el.tagName !== "DIV" ? el.value : el.innerText) || "";
  const pageTop = (el) => el.getBoundingClientRect().top + window.scrollY;

  // Collects every question on the page: multiple-choice groups and free-text fields.
  function collectCandidates() {
    const controls = [...document.querySelectorAll(selector)].filter(visible);

    // Every option text on the page, so an option is never mistaken for a question.
    const allOptionTexts = new Set();
    for (const c of controls) {
      const t = labelText(c).toLowerCase();
      if (t) { allOptionTexts.add(t); allOptionTexts.add(normalize(t).toLowerCase()); }
    }

    const candidates = [];

    // ---- multiple choice ----
    const groups = new Map();

    for (const control of controls) {
      let root = control.closest(
        'fieldset,[role="radiogroup"],[data-question],.question,.quiz-question'
      );

      if (!root) {
        let node = control.parentElement;

        for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
          const count = [...node.querySelectorAll(selector)].filter(visible).length;

          if (count >= 2 && count <= 10) {
            root = node;
            break;
          }
        }
      }

      if (!root) continue;

      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(control);
    }

    for (const [root, group] of groups) {
      const unique = [...new Set(group)];
      if (unique.length < 2 || unique.length > 10) continue;

      const rawOptions = unique.map(labelText);
      if (rawOptions.some((x) => !x)) continue;

      const options = rawOptions.map(normalize);
      const question =
        findQuestionText(unique, allOptionTexts) || questionFromLines(root, allOptionTexts);

      // Never accept an option as the question.
      if (!question || allOptionTexts.has(question.toLowerCase())) continue;

      candidates.push({
        kind: "choice",
        question,
        options,
        controls: unique,
        answered: unique.some(isChecked),
        top: pageTop(unique[0])
      });
    }

    // ---- paragraph / short-answer text fields ----
    for (const field of document.querySelectorAll(textSelector)) {
      if (!visible(field) || isSearchLike(field)) continue;
      if (field.closest("#answerflow-suggestion")) continue;
      if (field.tagName === "INPUT" && field.readOnly) continue;

      const question = findQuestionText([field], allOptionTexts);
      if (question.length < 12) continue;

      candidates.push({
        kind: "text",
        question,
        options: [],
        field,
        answered: clean(textOf(field)).length > 0,
        top: pageTop(field)
      });
    }

    // Unanswered first, then top-to-bottom.
    candidates.sort((a, b) => (a.answered - b.answered) || (a.top - b.top));
    return candidates;
  }

  function detectQuestion(onlyUnanswered = false) {
    const candidates = collectCandidates();

    if (!candidates.length) {
      return {
        question: "",
        options: [],
        reason:
          "No question found. The page needs clickable options (radio buttons / checkboxes) or a text box with a visible question."
      };
    }

    const best = candidates[0];

    if (onlyUnanswered && best.answered) {
      return {
        question: "",
        options: [],
        allAnswered: true,
        reason: "All questions on this page are answered."
      };
    }

    (best.controls?.[0] || best.field)?.scrollIntoView?.({ block: "center" });

    return { question: best.question, options: best.options, kind: best.kind };
  }

  // Finds the candidate the background script is working on (same question text).
  function candidateFor(question, kind) {
    const list = collectCandidates().filter((c) => !kind || c.kind === kind);
    return (
      list.find((c) => c.question === question) ||
      list.find((c) => !c.answered) ||
      null
    );
  }

  function findAnswerControl(answer, options, scope) {
    const raw = clean(answer);

    // Only treat it as an option letter when followed by . ) : - (so "A triangle..." is not read as option A).
    const letter = raw.match(/^(?:option\s+)?([A-H])(?:[.):-]|$)/i)?.[1]?.toUpperCase();

    const answerText = normalize(raw).toLowerCase();

    const controls = scope?.length ? scope : [...document.querySelectorAll(selector)].filter(visible);

    const candidates = controls.map((el) => ({
      el,
      text: normalize(labelText(el)).toLowerCase()
    }));

    if (letter && options?.length) {
      const index = letter.charCodeAt(0) - 65;
      const target = normalize(options[index] || "").toLowerCase();

      const match = candidates.find((x) => x.text === target);

      if (match) return match.el;
    }

    return candidates.find((x) =>
      x.text === answerText ||
      (answerText && x.text.includes(answerText))
    )?.el || null;
  }

  function selectAnswer(answer, options, question) {
    // Search only inside this question's own options, so "True/False" on question 2
    // never clicks the options of question 1.
    const cand = question ? candidateFor(question, "choice") : null;
    const control = findAnswerControl(answer, options, cand?.controls);

    if (!control) {
      return {
        ok: false,
        reason: "Could not match the AI answer to a visible option."
      };
    }

    const label = control.labels?.[0] || control.closest("label");

    (label || control).click();

    if (control.type === "radio" || control.type === "checkbox") {
      control.checked = true;
      control.dispatchEvent(new Event("input", { bubbles: true }));
      control.dispatchEvent(new Event("change", { bubbles: true }));
    }

    return {
      ok: true,
      selected: labelText(control)
    };
  }

  function fillText(answer, question) {
    const cand = candidateFor(question, "text");
    const field = cand?.field;

    if (!field) {
      return { ok: false, reason: "Could not find the text box for this question." };
    }

    const value = String(answer || "").trim();
    field.focus();

    if (field.tagName === "TEXTAREA" || field.tagName === "INPUT") {
      // Use the native setter so React/Angular/Google Forms notice the change.
      const proto = field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      field.textContent = value;
      field.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
    }

    return { ok: true, selected: value.slice(0, 80) };
  }

  function findNextButton() {
    const elements = [
      ...document.querySelectorAll(
        'button,input[type="button"],input[type="submit"],[role="button"],a'
      )
    ].filter(visible);

    return elements.find((el) => {
      const text = clean(
        el.innerText || el.value || el.getAttribute("aria-label") || ""
      ).toLowerCase().replace(/[\s→›»>▶➔➜]+$/u, ""); // allow "Next →", "Next ›", "Next »"

      return /^(next|next question|next page|continue|save\s*&\s*next)$/.test(text) &&
        !el.disabled &&
        el.getAttribute("aria-disabled") !== "true";
    }) || null;
  }

  function clickNext() {
    const button = findNextButton();

    if (!button) {
      return {
        ok: false,
        final: true,
        reason: "No enabled Next button found. Manual review required."
      };
    }

    button.click();
    return { ok: true };
  }

  function showSuggestion(text) {
    document.getElementById("answerflow-suggestion")?.remove();
    const box = document.createElement("div");
    box.id = "answerflow-suggestion";
    box.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:340px;padding:12px 14px;" +
      "background:#141414;color:#ececec;border:1px solid #3a3a3a;border-radius:10px;" +
      "font:13px/1.5 system-ui,sans-serif;white-space:pre-wrap;box-shadow:0 6px 24px rgba(0,0,0,.35);cursor:pointer";
    box.textContent = text.trim() + "\n\n(click to dismiss)";
    box.addEventListener("click", () => box.remove());
    document.body.appendChild(box);
    setTimeout(() => box.remove(), 30000);
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "ANSWERFLOW_SHOW_SUGGESTION") {
      showSuggestion(String(msg.answer || ""));
      sendResponse({ ok: true });
      return;
    }

    if (msg?.type === "ANSWERFLOW_DETECT") {
      sendResponse(detectQuestion(!!msg.onlyUnanswered));
      return;
    }

    if (msg?.type === "ANSWERFLOW_SELECT") {
      sendResponse(selectAnswer(msg.answer, msg.options || [], msg.question));
      return;
    }

    if (msg?.type === "ANSWERFLOW_FILL") {
      sendResponse(fillText(msg.answer, msg.question));
      return;
    }

    if (msg?.type === "ANSWERFLOW_NEXT") {
      sendResponse(clickNext());
      return;
    }
  });
})();
