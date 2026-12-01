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

// getPage() -> the page to watch; send({ waiting, path }) on every change.
// Returns a function that stops the watch.
export function startCaptchaWatch({ getPage, send, intervalMs = 1_000 }) {
  let waiting = false;
  let busy = false;
  const check = async () => {
    if (busy) return;
    busy = true;
    try {
      const page = getPage();
      if (!page || page.isClosed()) return;
      const state = await page.evaluate(captchaStateInPage).catch(() => null);
      if (!state || state.waiting === waiting) return;
      waiting = state.waiting;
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
