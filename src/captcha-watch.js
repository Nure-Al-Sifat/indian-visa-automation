// CAPTCHA watch: checks the open page every second for a Cloudflare /
// CAPTCHA check that still needs passing, and reports the moment it appears
// or clears (the panel's Done button follows this). The page journal is too
// slow for this: by default it looks only every 15 seconds.

// Runs inside the page. Returns { waiting }.
export function captchaStateInPage() {
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const tokenFields = [...document.querySelectorAll('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"], textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"]')];
  const solved = tokenFields.some((field) => field.value && field.value.trim());
  const widget = [...document.querySelectorAll('#cf-turnstile, .cf-turnstile, [data-sitekey], iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"]')]
    .some(visible);
  // A whole-page Cloudflare check ("Just a moment…", "Verify you are human").
  const challengePage = /just a moment|attention required/i.test(document.title)
    || Boolean(document.querySelector("#challenge-form, #challenge-stage, #cf-challenge-running"));
  return { waiting: challengePage || (widget && !solved) };
}

// The CAPTCHA's own frame says what it is doing (reading it does not touch
// it): "verifying" while Cloudflare checks by itself, "needs-click" when it
// shows the "Verify you are human" checkbox (or a failure), "none" when no
// challenge frame can be found.
const CHALLENGE_FRAME_PATTERN = /challenges.cloudflare.com|recaptcha|hcaptcha/i;
const CLICK_SELECTORS = ["input[type='checkbox']", "[role='checkbox']", ".ctp-checkbox-label", ".cb-lb", ".rc-anchor-checkbox"];
export async function challengeFrameState(page) {
  const frames = page.frames().filter((frame) => frame !== page.mainFrame() && CHALLENGE_FRAME_PATTERN.test(frame.url()));
  if (!frames.length) return "none";
  for (const frame of frames) {
    if (await frame.getByText(/verifying|checking (?:if|your)|just a moment|please wait/i).first().isVisible().catch(() => false)) return "verifying";
  }
  for (const frame of frames) {
    for (const selector of CLICK_SELECTORS) {
      if (await frame.locator(selector).first().isVisible().catch(() => false)) return "needs-click";
    }
    if (await frame.getByText(/verify you are human|i'?m not a robot|failed|refresh|expired/i).first().isVisible().catch(() => false)) return "needs-click";
  }
  // The frame is there but shows nothing to click yet: still working.
  return "verifying";
}

// Without a readable challenge frame, a check still waiting after this long
// is treated as needing the operator (the earlier rule, a little later).
const NO_FRAME_GRACE_MS = 8_000;

// getPage() -> the page to watch; send({ waiting, path }) on every change.
// "waiting" means the CAPTCHA needs a click now (not while it is verifying
// by itself). Returns a function that stops the watch.
export function startCaptchaWatch({ getPage, send, intervalMs = 1_000, now = () => Date.now() }) {
  let waiting = false;
  let busy = false;
  let unclearSince = null;
  // The first state is always sent, so the panel follows this watch (and not
  // its older guess from log lines) from the start.
  let reported = false;
  const withinLimit = (promise, fallback) => Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), 3_000)),
  ]);
  const check = async () => {
    if (busy) return;
    busy = true;
    try {
      const page = getPage();
      if (!page || page.isClosed()) return;
      const state = await withinLimit(page.evaluate(captchaStateInPage), null);
      if (!state) return;
      let needsClick = false;
      if (state.waiting) {
        const frameState = await withinLimit(challengeFrameState(page), "none");
        if (frameState === "needs-click") {
          needsClick = true;
          unclearSince = null;
        } else if (frameState === "verifying") {
          unclearSince = null;
        } else {
          unclearSince ??= now();
          needsClick = now() - unclearSince >= NO_FRAME_GRACE_MS;
        }
      } else {
        unclearSince = null;
      }
      if (reported && needsClick === waiting) return;
      reported = true;
      waiting = needsClick;
      let pagePath = "";
      try {
        pagePath = new URL(page.url()).pathname;
      } catch {}
      send({ waiting, path: pagePath });
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(check, intervalMs);
  timer.unref?.();
  void check();
  return () => clearInterval(timer);
}
