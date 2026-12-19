// Emails Mario the completed Inspection Request Form, plus what the client said
// on their missed call. Used by submit-form.js. (The leading "_" keeps Vercel from
// turning this file into its own web address.)
//
// Environment variables used:
//   NOTIFY_EMAIL       - Mario's email
//   GMAIL_USER         - Gmail address the email is sent from
//   GMAIL_APP_PASSWORD - Google app password for that Gmail

const nodemailer = require("nodemailer");

const EASTERN = { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function withTimeout(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Finds this client's most recent missed call by looking back through the
// "Missed call" texts already sent to Mario. Returns null if there isn't one.
async function findMissedCall({ sid, token, from, to, phone }) {
  try {
    const p = phone.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");
    const query = new URLSearchParams({ To: to, From: from, PageSize: "200" });
    const auth = Buffer.from(`${sid}:${token}`).toString("base64");
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json?${query}`, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return null;
    const { messages = [] } = await r.json();
    const hit = messages.find((m) => {
      const firstLine = String(m.body || "").split("\n")[0];
      return firstLine.includes("Missed call: ") && firstLine.includes(p);
    });
    if (!hit) return null;
    const said = String(hit.body).match(/\nMessage: "([\s\S]*?)"(?:\nForm text sent\.|\s*$)/);
    const date = new Date(hit.date_sent || hit.date_created);
    return {
      message: said ? said[1] : "",
      when: isNaN(date) ? "" : date.toLocaleString("en-US", EASTERN),
    };
  } catch (err) {
    console.error("Missed call lookup failed:", err && err.message);
    return null;
  }
}

// sections: [["Title", [["Label", "value"], ...]], ...]
// Returns true if the email was accepted. Never throws.
async function sendFormEmail({ clientName, clientEmail, propertyLabel, sections }) {
  const { NOTIFY_EMAIL, GMAIL_USER, GMAIL_APP_PASSWORD } = process.env;
  if (!NOTIFY_EMAIL || !GMAIL_USER || !GMAIL_APP_PASSWORD) return false;

  const value = (v) => {
    const text = escapeHtml(v || "-");
    const d = String(v || "").replace(/\D/g, "");
    if (/^\d{3}-\d{3}-\d{4}$/.test(v)) return `<a href="tel:+1${d}">${text}</a>`;
    if (/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v)) return `<a href="mailto:${text}">${text}</a>`;
    return text;
  };
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:16px;color:#222;max-width:600px">' +
    '<h2 style="margin:0 0 4px;font-size:20px">New inspection request</h2>' +
    sections.map(([title, rows]) =>
      `<h3 style="margin:20px 0 4px;font-size:16px;border-bottom:1px solid #ddd;padding-bottom:4px">${escapeHtml(title)}</h3>` +
      '<table style="border-collapse:collapse;font-size:16px">' +
      rows.map(([k, v]) =>
        `<tr><td style="padding:5px 16px 5px 0;color:#666;vertical-align:top;white-space:nowrap">${escapeHtml(k)}</td><td style="padding:5px 0">${value(v)}</td></tr>`
      ).join("") + "</table>"
    ).join("") + "</div>";
  const text = sections
    .map(([title, rows]) => [title.toUpperCase(), ...rows.map(([k, v]) => `${k}: ${v || "-"}`)].join("\n"))
    .join("\n\n");

  try {
    const user = GMAIL_USER.trim();
    const transport = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user, pass: GMAIL_APP_PASSWORD.replace(/\s/g, "") },
    });
    const mail = {
      from: { name: "On Point Inspection Requests", address: user },
      to: NOTIFY_EMAIL.trim(),
      subject: `New inspection request: ${clientName}${propertyLabel ? ` - ${propertyLabel}` : ""}`,
      text,
      html,
    };
    // Hitting Reply goes to the client, not to the sending account.
    if (/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(clientEmail)) {
      mail.replyTo = { name: clientName, address: clientEmail };
    }
    await withTimeout(transport.sendMail(mail), 6000);
    return true;
  } catch (err) {
    console.error("Form email to Mario failed:", err && err.message);
    return false;
  }
}

module.exports = { findMissedCall, sendFormEmail };
