# IVAC appointment helper

A local, user-controlled Patchright helper for the Bangladesh IVAC Appointment Management System. It opens a visible browser, can guide the booking flow after you sign in, and reports recognized booking stages, availability hints, and common errors found in visible page text.

## Setup

1. Install Node.js 20 or newer.
2. Run 
`
npm install
`
.
3. Edit 
`
credentials.json
`
 and enter your contact number and password as JSON strings. Keep this local file private; Git ignores it.
4. Run 
`
npx patchright install chromium
`
.
5. Optionally copy 
`
profile.example.json
`
 to 
`
profile.json
`
 and set values using the exact visible form labels as JSON keys.
6. Run 
`
npm start
`
.

For development, run `npm run dev`. Nodemon restarts the helper when source files change.

The browser profile is stored in 
`
user-data/
`
; both it and 
`
profile.json
`
 are excluded from Git. The 
`
credentials.json
`
 file stores your contact number and password in plain text and is also excluded from Git. Keep this local file private and delete it yourself when no longer needed.

## Several accounts at once

`credentials.json` can list several accounts by name instead of one:

```json
{
  "user1": { "contactNumber": "01XXXXXXXXX", "password": "..." },
  "user2": { "contactNumber": "01XXXXXXXXX", "password": "..." }
}
```

Put each account's Webfiles in its own folder, named exactly like the account: `doc_file/user1/01 ....pdf`, `doc_file/user2/01 ....pdf` (01 is that account's Primary, at most 4 PDFs).

`npm start` then checks which accounts have both a login and a document folder, and opens one separate window per account. Each window has its own browser, login, OTP, log (`logs/<name>/`) and browser profile (`user-data/<name>/`). Accounts with a missing folder or login are skipped with a message.

The windows start 20 seconds apart, because the portal answers many sign-ins at once with "too many requests" (HTTP 429). Change the gap with `IVAC_STAGGER_SECONDS`, for example `$env:IVAC_STAGGER_SECONDS=30; npm start` in PowerShell. Each Chrome window needs memory (roughly 300-500 MB), so 20 accounts need a computer with plenty of RAM.

The original single-account `credentials.json` (`contactNumber` and `password` at the top level, PDFs directly in `doc_file`) still works as before.

## When the portal is busy

The helper waits and retries instead of hammering the server:

- Error, blank, 502/503/504 or network pages are reloaded with growing pauses (5s, 10s, 20s ... up to 60s) for up to 15 minutes; "too many requests" waits 60-120s.
- After Sign In it waits up to 10 minutes. If nothing happens for 90s it clicks Sign In Now again (at most twice), never while an OTP has been sent.
- If the portal says the OTP was sent but stays on the Sign in page, the helper opens the OTP page directly.
- It waits up to 15 minutes for a late OTP and never resends one by itself; a rejected or expired OTP is reported so you can use Resend OTP.
- If an uploaded PDF does not appear, it reloads the page and reads the portal's applicant count before deciding, so a file is never uploaded twice.
- If the login expires mid-booking, it signs in again and continues from the step the portal saved.
- While the helper is open, saving `src/booking.js` reloads the booking code without closing the browser; press `r` to reload and continue.

## Use

- At startup, the helper clicks **Take Your Appointment** automatically. When it can uniquely identify the sign-in controls, it fills `contactNumber` and `password` from `credentials.json` and clicks **Sign In**. Complete Cloudflare/CAPTCHA and OTP directly in the browser. If the fields cannot be identified safely or the credentials are blank, complete sign-in in the browser yourself. Press Enter at the helper prompt after sign-in. The helper never asks you to type credentials or OTP into its console.
- If the IVAC **Important Notice**, **Visa Undertaking** advisory, or **Fraudulent Visa Appointment** advisory appears, the helper closes it using a close control identified within that notice. It does not click the notice's download button.
- After sign-in, the helper closes repeated notices, clicks **Take Your Appointment**, and clicks **Next Step** when the guide screen appears. In this project it loads numbered PDFs from `doc_file` automatically, using the `01` PDF as Primary and later numbers as Secondary applicants. It checks the 500 KB portal limit, adds the required applicant upload slots, uploads each PDF in order, and waits for the portal applicant count to match. It then clicks **Confirm All Information is Correct** and advances to centre selection. The portal says the Primary Webfile cannot be deleted or reuploaded after selection. If a file slot or applicant count cannot be identified safely, it stops for review in the browser.
- After Webfiles are confirmed, the helper selects an eligible centre/date when the portal exposes a unique accessible control, and asks you to choose when there are multiple options. If the portal layout prevents safe identification, it pauses for you to complete that step in the browser.
- Before the date submission, the helper displays the selected centre and date and asks for a final confirmation. It then proceeds to the payment page and stops. You complete payment yourself.
- Press `f` to optionally fill matching, visibly labeled fields and selects from `profile.json`. Confirm before filling, then review every field yourself. Password, OTP, CAPTCHA, card, and payment fields are never autofilled.
- Press `c` to inspect the currently displayed page. The helper reports a best-effort flow step, availability hint, and any recognized error. While it is open, the helper checks visible page text every 15 seconds and reports changes.
- Browser console errors, uncaught page errors, and failed network requests are printed in the helper terminal. Credential values and URL paths/query strings are redacted.
- Press `q` to close the browser.

## Visual inspection and manual control

- **OS-level manual control:** when the VPS noVNC screen is available, open **Interactive Live Screen** to move the mouse, click at screen coordinates, and use the keyboard directly in Chrome. These are user-operated controls; the helper does not send coordinate clicks or keystrokes from OCR results.
- **Dashboard browser control without VNC:** select an account's **Capture** button to show its Patchright page screenshot in the dashboard. A red **CAPTCHA HERE** marker points to a recognized CAPTCHA checkbox. **Enable Click Mode** lets your own click on the screenshot send a click to the matching browser viewport coordinate. The text and key controls send only the text/key you choose. The code does not click or solve CAPTCHA challenges.
- **Local Windows controls:** `npm run vision -- help` lists CLI commands for desktop screenshots, coordinate-based mouse clicks, text entry, and keypresses. For example, `npm run vision -- click 640 420` clicks the current Windows desktop at `(640, 420)`; `npm run vision -- type "example"` types into the focused control. Keep the intended window focused before using input commands.
- **Computer vision / OCR:** **Live Peek** captures the current browser screenshot. Select **Read Screen (OCR)** to extract visible English text and each line's bounding-box coordinates in screenshot pixels. Results are temporary in the open panel and are not added to booking logs or saved as files.
- **OpenCV template matching:** in the **Vision & OS Bot** panel, use **Capture Screen**, enter a screenshot template PNG path, and select **Find (OpenCV)** to search the desktop image and return the match location. The CLI also provides `find` and `ocr` commands for saved images.
- The first OCR request may need network access to fetch Tesseract.js's English model. OCR processing runs in the local runner; it does not upload the screenshot to an OCR service.
- OCR only reads text and may misread small or image-only controls. The CAPTCHA marker checks for a visible checkbox inside known provider frames, or estimates its position from the standard “Verify you are human” text layout; it may miss unfamiliar layouts. It never chooses or performs an action. Review the screenshot; use the dashboard's manual controls or noVNC when needed.

The helper fills the contact number and password from `credentials.json` only when it can identify the sign-in form safely. It never enters OTP, solves CAPTCHA, reloads the page, handles queues, or makes payments. It does not access undocumented APIs. Its text and control matching can miss changed, hidden, or image-only portal elements; verify the live page yourself, especially when the helper asks you to complete a step manually.

The Visa Undertaking advisory says the prescribed form must be completed and uploaded with the online visa application in the NIC Visa Application Portal. Closing that advisory only dismisses the notice; it does not complete or upload the undertaking form.

## Official booking flow

The official IVAC FAQ describes this sequence:

1. Sign in to the Appointment Management System.
2. Select **Take Your Appointment**. If the Webfile guide appears, select **Next Step**.
3. Upload the original, unaltered Primary Webfile. Upload Secondary Webfiles if applicable.
4. Select an eligible IVAC Centre. The portal derives eligible centre options from the Mission in the Primary Webfile.
5. Select an available future appointment date from the calendar. Same-day appointments are not allowed.
6. Proceed to payment and complete it within the booking session.
7. After successful payment and slot confirmation, check the booking details and download the invoice.

The FAQ allows one Primary Applicant plus up to three Secondary Applicants (four Webfiles total). Webfiles must be no more than 30 days old and must correspond to the applicants in the booking. The full process, including payment, has a 15-minute limit. The FAQ says next-two-week slots are released on Thursday or the last working day of the week, subject to availability; booking hours are Sunday-Thursday, 12:00-17:00, and Saturday, 10:00-12:00 Bangladesh time.

## Common problems the helper can recognize

- Account details do not match the Primary Webfile.
- Webfile older than 30 days.
- Incomplete consent.
- CAPTCHA or verification failure.
- Slot unavailable or fully booked.
- Payment failure.
- Booking session expiry or common form/upload validation messages.

These messages are matched from visible page text and may not cover every portal error. If details in the online application are incorrect, the FAQ says to generate a fresh application and Webfile; do not alter the Webfile. Profile editing is restricted after Primary Webfile upload, and DOB cannot be changed after upload. If the 15-minute session expires, the held slot is released and booking must restart. If a slot is not secured, uploaded Webfiles are deleted and must be uploaded again. If payment succeeds but a slot is not confirmed, the FAQ says no invoice is generated and the amount is refunded through the standard reconciliation process.

Successful appointments cannot be cancelled or rescheduled according to the FAQ. Confirm the applicant group, centre, date, and payment details on the portal before you complete the booking.

## Official reference

[IVAC Bangladesh Appointment Management System FAQ](https://www.ivacbd.com/faq/appointment-management-system) (version effective 16 August 2026).

## Validation

Run `npm test` for the local safety and text-detection tests.
