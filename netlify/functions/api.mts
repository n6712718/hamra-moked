import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { createHmac, timingSafeEqual, randomInt } from "node:crypto";
import nodemailer from "nodemailer";

declare const Netlify: any;

const CATEGORIES = [
  "תאורת רחוב",
  "כבישים ומדרכות",
  "מים והשקיה",
  "חשמל",
  "גינון ועצים",
  "פסולת וניקיון",
  "ביטחון וגדר",
  "מבני ציבור וגני משחקים",
  "מפגע בטיחותי",
  "בעלי חיים ומזיקים",
  "אחר",
];
const MAX_PHOTO = 4_300_000;
const DEFAULT_NOTIFY = "hamra-m@smile.net.il,n6712717@gmail.com";
const REPLY_TO = "hamra-m@smile.net.il";
const STATUSES: Record<string, { label: string; line: string }> = {
  open: { label: "פתוחה", line: "הפנייה שלך פתוחה וממתינה לטיפול." },
  in_progress: { label: "בטיפול", line: "הפנייה שלך נמצאת כעת בטיפול." },
  forwarded: { label: "הועברה למועצה", line: "הפנייה שלך הועברה לטיפול המועצה." },
  deferred: { label: "נדחתה למועד מאוחר יותר", line: "הטיפול בפנייה שלך נדחה למועד מאוחר יותר." },
  done: { label: "טופלה", line: "התקלה שדיווחת עליה טופלה. תודה על הדיווח!" },
  closed: { label: "נסגרה ללא טיפול", line: "הפנייה שלך נסגרה ללא טיפול." },
};

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

type Mail = { to: string; subject: string; rows: [string, string][]; intro: string; attachments?: any[] };

// שולח מייל דרך SMTP (ברירת מחדל: Gmail). בלי SMTP_USER/SMTP_PASS לא נשלח דבר והאתר ממשיך לעבוד.
async function sendMail(mail: Mail): Promise<boolean> {
  const user = Netlify.env.get("SMTP_USER");
  const pass = Netlify.env.get("SMTP_PASS");
  if (!user || !pass || !mail.to) return false;
  try {
    const transport = nodemailer.createTransport({
      host: Netlify.env.get("SMTP_HOST") || "smtp.gmail.com",
      port: Number(Netlify.env.get("SMTP_PORT") || 465),
      secure: true,
      auth: { user, pass: pass.replace(/\s+/g, "") },
      connectionTimeout: 10000,
      socketTimeout: 15000,
    });
    const text = [mail.intro, "", ...mail.rows.map(([k, v]) => `${k}: ${v}`), "", "מושב חמרה – מוקד תקלות"].join("\n");
    const html =
      `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#2b1b14">` +
      `<p>${esc(mail.intro).replace(/\n/g, "<br>")}</p><table style="border-collapse:collapse">` +
      mail.rows.map(([k, v]) => `<tr><td style="padding:4px 0 4px 16px;font-weight:bold;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:4px 0">${esc(v).replace(/\n/g, "<br>")}</td></tr>`).join("") +
      `</table><p style="color:#5c4a3f">מושב חמרה – מוקד תקלות</p></div>`;
    await transport.sendMail({
      from: { name: "מושב חמרה – מוקד תקלות", address: user },
      to: mail.to,
      replyTo: REPLY_TO,
      subject: mail.subject,
      text,
      html,
      attachments: mail.attachments,
    });
    return true;
  } catch (err) {
    console.error("mail error", err);
    return false;
  }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const reports = () => getStore({ name: "reports", consistency: "strong" });
const photos = () => getStore({ name: "photos", consistency: "strong" });

function isAdmin(req: Request): boolean {
  const secret = Netlify.env.get("TOKEN_SECRET");
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const [exp, sig] = token.split(".");
  if (!secret || !exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  const good = createHmac("sha256", secret).update(exp).digest("hex");
  const a = Buffer.from(sig);
  const b = Buffer.from(good);
  return a.length === b.length && timingSafeEqual(a, b);
}

const clean = (v: unknown, max: number) =>
  String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max);

function newId(): string {
  const d = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jerusalem", year: "2-digit", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const part = (t: string) => d.find((p) => p.type === t)?.value ?? "00";
  return `H${part("year")}${part("month")}${part("day")}-${String(randomInt(0, 10000)).padStart(4, "0")}`;
}

async function createReport(req: Request) {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ error: "bad_form" }, 400);
  }
  // Honeypot: bots fill it, people never see it.
  if (clean(form.get("website"), 50)) return json({ ok: true, id: "H000000-0000" });

  const name = clean(form.get("name"), 80);
  const phone = clean(form.get("phone"), 20);
  const email = clean(form.get("email"), 120);
  const category = clean(form.get("category"), 40);
  const location = clean(form.get("location"), 300);
  const details = clean(form.get("details"), 2000);
  const lat = Number(form.get("lat"));
  const lng = Number(form.get("lng"));
  const photo = form.get("photo");

  if (category === "ביוב") return json({ error: "sewage" }, 400);
  if (!CATEGORIES.includes(category)) return json({ error: "category" }, 400);
  if (name.length < 2) return json({ error: "name" }, 400);
  if (!/^[\d+\-() ]{9,20}$/.test(phone)) return json({ error: "phone" }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "email" }, 400);
  if (location.length < 3) return json({ error: "location" }, 400);
  if (!photo || typeof photo === "string" || photo.size === 0) return json({ error: "photo" }, 400);
  if (!photo.type.startsWith("image/")) return json({ error: "photo_type" }, 400);
  if (photo.size > MAX_PHOTO) return json({ error: "photo_size" }, 413);

  const store = reports();
  let id = newId();
  for (let i = 0; i < 5 && (await store.getMetadata(id)) !== null; i++) id = newId();

  const photoData = await photo.arrayBuffer();
  await photos().set(id, photoData, { metadata: { type: photo.type } });
  const hasGps = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0);
  await store.setJSON(id, {
    id, name, phone, email, category, location, details,
    lat: hasGps ? lat : null,
    lng: hasGps ? lng : null,
    status: "open",
    createdAt: new Date().toISOString(),
    doneAt: null,
    note: "",
    history: [],
  });

  const map = hasGps ? `https://www.google.com/maps?q=${lat},${lng}` : "";
  const rows: [string, string][] = [["מספר פנייה", id], ["סיווג", category], ["מיקום", location]];
  if (map) rows.push(["מפה", map]);
  if (details) rows.push(["פירוט", details]);
  const origin = new URL(req.url).origin;
  await Promise.all([
    sendMail({
      to: Netlify.env.get("NOTIFY_TO") || DEFAULT_NOTIFY,
      subject: `תקלה חדשה בחמרה: ${category} (${id})`,
      intro: "התקבל דיווח חדש על תקלה במושב.",
      rows: [...rows, ["מדווח", name], ["טלפון", phone], ["מייל", email], ["ניהול", `${origin}/admin`]],
      attachments: [{ filename: `${id}.jpg`, content: Buffer.from(photoData), contentType: photo.type }],
    }),
    sendMail({
      to: email,
      subject: `הדיווח שלך התקבל – חמרה (${id})`,
      intro: `שלום ${name},\nהדיווח שלך התקבל אצל ועד המושב. נעדכן אותך במייל כשיהיה שינוי בטיפול.`,
      rows,
    }),
  ]);
  return json({ ok: true, id });
}

async function listReports() {
  const store = reports();
  const { blobs } = await store.list();
  const all = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
  const items = all.filter(Boolean).sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return json({ reports: items });
}

async function setStatus(req: Request, id: string) {
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  if (!Object.hasOwn(STATUSES, body.status)) return json({ error: "status" }, 400);
  const note = clean(body.note, 1000);
  const store = reports();
  const report: any = await store.get(id, { type: "json" });
  if (!report) return json({ error: "not_found" }, 404);
  const now = new Date().toISOString();
  report.status = body.status;
  report.note = note;
  report.doneAt = body.status === "done" || body.status === "closed" ? now : null;
  report.history = [...(report.history ?? []), { at: now, status: body.status, note }].slice(-30);
  await store.setJSON(id, report);

  const st = STATUSES[body.status];
  const rows: [string, string][] = [["מספר פנייה", id], ["סיווג", report.category], ["מיקום", report.location], ["סטטוס", st.label]];
  if (note) rows.push(["הודעה מהוועד", note]);
  const mailed = body.notify === false ? false : await sendMail({
    to: report.email,
    subject: `עדכון לפנייה ${id} – ${st.label} | חמרה`,
    intro: `שלום ${report.name},\n${st.line}`,
    rows,
  });
  return json({ ok: true, report, mailed });
}

async function getPhoto(id: string) {
  const entry = await photos().getWithMetadata(id, { type: "arrayBuffer" });
  if (entry === null) return new Response("Not found", { status: 404 });
  const type = String((entry.metadata as any)?.type ?? "image/jpeg");
  return new Response(entry.data, {
    headers: {
      "content-type": type.startsWith("image/") ? type : "image/jpeg",
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}

export default async (req: Request, context: Context) => {
  const url = new URL(req.url);
  const id = context.params?.id ?? "";
  try {
    if (url.pathname === "/api/reports" && req.method === "POST") return await createReport(req);
    if (!isAdmin(req)) return json({ error: "unauthorized" }, 401);
    if (url.pathname === "/api/reports" && req.method === "GET") return await listReports();
    if (id && !/^H\d{6}-\d{4}$/.test(id)) return json({ error: "bad_id" }, 400);
    if (url.pathname.startsWith("/api/reports/") && req.method === "PATCH") return await setStatus(req, id);
    if (url.pathname.startsWith("/api/photo/") && req.method === "GET") return await getPhoto(id);
    return json({ error: "not_found" }, 404);
  } catch (err) {
    console.error("api error", err);
    return json({ error: "server_error" }, 500);
  }
};

export const config: Config = {
  path: ["/api/reports", "/api/reports/:id", "/api/photo/:id"],
};
