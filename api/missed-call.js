// Called by the ElevenLabs voice agent at the end of every missed call.
// - Texts Mario who called and their message.
// - Texts the caller the intake form, only if they're a potential client who agreed.
//
// URL to put in the ElevenLabs webhook tool:
//   https://onpoint-send.vercel.app/api/missed-call?key=YOUR_APP_PASSCODE
//
// Body (JSON) sent by the agent:
//   {
//     "first_name": "Sarah",
//     "phone": "+17325550148",
//     "message": "Calling about an inspection next week",
//     "send_form": true
//   }
//
// Uses the same environment variables as /api/send, plus optional:
//   MISSED_CALL_TEMPLATE - custom wording. Placeholders: {name}, {business}, {link}
//   NOTIFY_NUMBER        - Mario's cell. He gets a text with the caller's name, number and message.
//   NOTIFY_EMAIL         - Mario's email. He gets the same info here.
//   GMAIL_USER           - Gmail address the email is sent from.
//   GMAIL_APP_PASSWORD   - 16-letter Google app password for that Gmail (not the normal password).

const nodemailer = require("nodemailer");

const DEFAULT_TEMPLATE =
  "Hi {name}, thanks for calling {business}! Mario is on a job and will call you back shortly. " +
  "In the meantime, please fill out this quick form: {link} " +
  "Reply STOP to opt out.";

function toE164(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return null;
}

function prettyPhone(e164) {
  return e164 ? e164.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3") : "unknown number";
}

function toBool(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  return /^(true|yes|y|1)$/i.test(String(value).trim());
}

async function sendSms({ sid, token, from, to, body }) {
  const auth = Buffer.from(`${sid}:${token}`).toString("base64");
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: to, From: from, Body: body }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// Emails Mario the same info as the text. Never throws and gives up after 6 seconds,
// so an email problem can't stop the texts or hold up the call.
async function sendEmail({ user, pass, to, name, phone, message, formSent }) {
  const when = new Date().toLocaleString("en-US", {
    timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  const rows = [
    ["Name", name],
    ["Phone", prettyPhone(phone)],
    ["Message", message || "None left"],
    ["Form text", formSent ? "Sent to caller" : "Not sent"],
    ["Time", when],
  ];
  const cell = (label, value) =>
    label === "Phone" && phone ? `<a href="tel:${phone}">${escapeHtml(value)}</a>` : escapeHtml(value);
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:16px;color:#222">' +
    `<h2 style="margin:0 0 12px;font-size:20px">Missed call: ${escapeHtml(name)}</h2>` +
    '<table style="border-collapse:collapse;font-size:16px">' +
    rows.map(([k, v]) =>
      `<tr><td style="padding:6px 16px 6px 0;color:#666;vertical-align:top">${k}</td><td style="padding:6px 0">${cell(k, v)}</td></tr>`
    ).join("") +
    "</table></div>";

  let timer;
  try {
    const transport = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user: user.trim(), pass: pass.replace(/\s/g, "") },
    });
    await Promise.race([
      transport.sendMail({
        from: { name: "On Point Missed Calls", address: user.trim() },
        to: to.trim(),
        subject: `Missed call: ${name} ${prettyPhone(phone)}`,
        text: rows.map(([k, v]) => `${k}: ${v}`).join("\n"),
        html,
      }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), 6000); }),
    ]);
  } catch (err) {
    console.error("Email to Mario failed:", err && err.message);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, message: "Method not allowed" });
  }

  const {
    TWILIO_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN,
    TWILIO_FROM_NUMBER,
    FORM_LINK,
    BUSINESS_NAME,
    APP_PASSCODE,
    MISSED_CALL_TEMPLATE,
    NOTIFY_NUMBER,
    NOTIFY_EMAIL,
    GMAIL_USER,
    GMAIL_APP_PASSWORD,
  } = process.env;

  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER || !FORM_LINK || !APP_PASSCODE) {
    return res.status(500).json({ ok: false, message: "Server is missing settings." });
  }

  const key = (req.query && req.query.key) || req.headers["x-passcode"];
  if (key !== APP_PASSCODE) {
    return res.status(401).json({ ok: false, message: "Unauthorized." });
  }

  let body = req.body || {};
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = {}; }
  }

  const twilio = { sid: TWILIO_ACCOUNT_SID, token: TWILIO_AUTH_TOKEN, from: TWILIO_FROM_NUMBER };

  const rawName = String(body.first_name || body.name || "").trim();
  const firstName = rawName.split(/\s+/)[0] || "";
  const callerPhone = toE164(body.phone || body.phone_number);
  const callerMessage = String(body.message || "").trim().slice(0, 300);
  const sendForm = toBool(body.send_form, true);

  // 1) Text the caller the form (only potential clients who said yes).
  let formSent = false;
  let formError = null;

  if (sendForm) {
    if (!callerPhone) {
      formError = "bad_number";
    } else {
      const formText = (MISSED_CALL_TEMPLATE || DEFAULT_TEMPLATE)
        .replace(/\{name\}/g, firstName || "there")
        .replace(/\{business\}/g, BUSINESS_NAME || "us")
        .replace(/\{link\}/g, FORM_LINK);
      try {
        const result = await sendSms({ ...twilio, to: callerPhone, body: formText });
        formSent = result.ok;
        if (!result.ok) formError = "send_failed";
      } catch {
        formError = "send_failed";
      }
    }
  }

  // 2) Text and email Mario who called and why.
  const notices = [];
  if (NOTIFY_EMAIL && GMAIL_USER && GMAIL_APP_PASSWORD) {
    notices.push(sendEmail({
      user: GMAIL_USER,
      pass: GMAIL_APP_PASSWORD,
      to: NOTIFY_EMAIL,
      name: firstName || "Caller",
      phone: callerPhone,
      message: callerMessage,
      formSent,
    }));
  }
  const notifyTo = toE164(NOTIFY_NUMBER);
  if (notifyTo) {
    const who = `${firstName || "Caller"} ${prettyPhone(callerPhone)}`;
    const lines = [`Missed call: ${who}`];
    if (callerMessage) lines.push(`Message: "${callerMessage}"`);
    if (formSent) lines.push("Form text sent.");
    const notifyText = lines.join("\n");
    notices.push(sendSms({ ...twilio, to: notifyTo, body: notifyText }).catch(() => {}));
  }
  await Promise.all(notices);

  if (formError === "bad_number") {
    return res.status(200).json({
      ok: false,
      message: "That phone number didn't look right, so no form text was sent. Ask the caller to repeat their 10-digit number.",
    });
  }
  if (formError) {
    return res.status(200).json({
      ok: false,
      message: "The form text couldn't be sent, but Mario got their message. Let the caller know Mario will call them back.",
    });
  }

  return res.status(200).json({
    ok: true,
    message: formSent ? `Form text sent to ${firstName || "the caller"}, and Mario was notified.` : "Mario was notified.",
  });
};
