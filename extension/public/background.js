
let stopRequested = false;
let running = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function sendProgress(tabId, payload) {
  // Stored (not messaged) so the popup can show it even if it was closed and reopened.
  chrome.storage.session.set({ answerflowProgress: payload }).catch(() => {});
}


async function pageMessage(tabId, message) {
  const send = () =>
    Promise.race([
      chrome.tabs.sendMessage(tabId, message),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Page response timed out. Refresh the page.")),
          5000
        )
      )
    ]);

  try {
    return await send();
  } catch (error) {
    const connectionError =
      /receiving end does not exist|could not establish connection/i.test(
        error.message || ""
      );

    if (!connectionError) {
      throw error;
    }

    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"]
      });

      await sleep(300);

      return await send();
    } catch (injectionError) {
      throw new Error(
        "Could not load content.js into this tab. Open a normal website, refresh it, and try again. " +
        (injectionError.message || "")
      );
    }
  }
}


async function askAI(question, options, provider, answerType) {
  const controller = new AbortController();

  // The backend may retry and switch to a fallback model (up to ~75s), so wait longer than that.
  const timeout = setTimeout(() => controller.abort(), 100000);

  try {
    const response = await fetch(
      "http://localhost:4000/api/ai/answer",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question,
          options,
          provider,
          answerType
        }),
        signal: controller.signal
      }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(data.message || data.error || `AI error ${response.status}`);
    }

    if (!data.answer) {
      throw new Error("AI did not return an answer.");
    }

    return data;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("AI request timed out after 100 seconds.");
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function runWorkflow({ tabId, provider = "auto", answerType = "long" }) {
  if (running) throw new Error("Automation is already running.");

  running = true;
  stopRequested = false;

  let completed = 0;
  let lastKey = "";
  let nextClicksWithoutAnswer = 0;

  try {
    for (let step = 1; step <= 150; step++) {
      if (stopRequested) break;

      sendProgress(tabId, {
        status: "running",
        message: `Looking for the next unanswered question...`,
        completed
      });

      const detected = await pageMessage(tabId, {
        type: "ANSWERFLOW_DETECT",
        onlyUnanswered: true
      });

      // Nothing left to answer on this page: go to the next page, or finish.
      if (!detected?.question) {
        // After answering at least one question, "nothing found" just means the quiz is over.
        if (!detected?.allAnswered && completed > 0) {
          sendProgress(tabId, {
            status: "finished",
            message: `Done. ${completed} question(s) answered. Review your answers before submitting.`,
            completed
          });
          return;
        }

        if (!detected?.allAnswered) {
          sendProgress(tabId, {
            status: "stopped",
            message: detected?.reason || "No question detected on this page.",
            completed
          });
          return;
        }

        const next = await pageMessage(tabId, { type: "ANSWERFLOW_NEXT" });

        if (!next?.ok || ++nextClicksWithoutAnswer > 3) {
          sendProgress(tabId, {
            status: "finished",
            message: `All questions answered (${completed}). Review your answers before submitting.`,
            completed
          });
          return;
        }

        await sleep(1200);
        continue;
      }

      nextClicksWithoutAnswer = 0;

      // Stop if the same question comes back (answer did not register), instead of looping.
      const key = detected.question + "|" + (detected.options || []).join("|");
      if (key === lastKey) {
        sendProgress(tabId, {
          status: "stopped",
          message: "The same question came back after answering. Review the page manually.",
          completed
        });
        return;
      }
      lastKey = key;

      const isText = detected.kind === "text";
      // Text boxes always get a written answer; the popup's Short/Long choice picks the length.
      const format = isText ? (answerType === "short" ? "short" : "long") : "mcq";

      sendProgress(tabId, {
        status: "running",
        message: `${isText ? "Writing answer for" : "Asking AI about"}: ${detected.question.slice(0, 60)}`,
        completed
      });

      const data = await askAI(detected.question, detected.options || [], provider, format);

      if (stopRequested) break;

      const result = await pageMessage(
        tabId,
        isText
          ? { type: "ANSWERFLOW_FILL", answer: data.answer, question: detected.question }
          : { type: "ANSWERFLOW_SELECT", answer: data.answer, options: detected.options, question: detected.question }
      );

      if (!result?.ok) {
        sendProgress(tabId, {
          status: "stopped",
          message: result?.reason || "Answer selection failed.",
          completed
        });
        return;
      }

      completed++;

      sendProgress(tabId, {
        status: "running",
        message: `Question answered. Checking for more...`,
        completed
      });

      await sleep(700);
    }

    sendProgress(tabId, {
      status: "paused",
      message: "Automation stopped. Review the current page.",
      completed
    });

  } catch (error) {
    sendProgress(tabId, {
      status: "error",
      message: error.message || "Automation failed.",
      completed
    });
  } finally {
    running = false;
    stopRequested = false;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  console.info("AnswerFlow AI installed");
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "ANSWERFLOW_START") {
    if (!Number.isInteger(msg.tabId)) {
      sendResponse({ ok: false, error: "No active tab found." });
      return;
    }

    if (running) {
      sendResponse({ ok: false, error: "Automation is already running." });
      return;
    }

    runWorkflow({
      tabId: msg.tabId,
      provider: msg.provider,
      answerType: msg.answerType
    });

    sendResponse({ ok: true });
    return;
  }

  if (msg?.type === "ANSWERFLOW_STATUS") {
    sendResponse({ ok: true, running });
    return;
  }

  if (msg?.type === "ANSWERFLOW_STOP") {
    stopRequested = true;
    sendResponse({ ok: true });
    return;
  }
});
