import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "npm:pdf-lib@1.17.1";
import QRCode from "npm:qrcode@1.5.4";
import { admin } from "./common.ts";

type Ticket = {
  id: string;
  code: string;
  holder_name: string | null;
  tier_id: string | null;
  events: { title: string; starts_at: string; venue: string; town: string } | null;
};

type TicketItem = { tier_id: string | null; detail: string | null; unit_price_kes: number };

const pdfText = (value: unknown) => String(value ?? "")
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/[’‘]/g, "'")
  .replace(/[“”]/g, '"')
  .replace(/[–—]/g, "-")
  .replace(/[^\x20-\x7E]/g, "?");

const htmlText = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]!));

function drawWrapped(page: PDFPage, value: unknown, x: number, y: number, maxWidth: number, font: PDFFont, size: number) {
  const words = pdfText(value).split(/\s+/).filter(Boolean);
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && font.widthOfTextAtSize(next, size) > maxWidth) {
      page.drawText(line, { x, y, size, font, color: rgb(0.12, 0.12, 0.14) });
      y -= size + 5;
      line = word;
    } else {
      line = next;
    }
  }
  if (line) {
    page.drawText(line, { x, y, size, font, color: rgb(0.12, 0.12, 0.14) });
    y -= size + 5;
  }
  return y;
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

const wrapBase64 = (value: string) => value.match(/.{1,76}/g)?.join("\r\n") ?? "";

function base64Url(value: Uint8Array) {
  return base64(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function buildTicketPdf(tickets: Ticket[], items: TicketItem[], siteUrl: string) {
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  for (let i = 0; i < tickets.length; i++) {
    const ticket = tickets[i];
    const item = items.find((entry) => entry.tier_id === ticket.tier_id);
    if (!item) throw new Error(`No order item was found for ticket ${ticket.code}`);

    const page = pdf.addPage([595, 842]);
    page.drawRectangle({ x: 28, y: 28, width: 539, height: 786, borderColor: rgb(0.85, 0.25, 0.12), borderWidth: 1.5 });
    page.drawText("UNSEEN KENYA", { x: 48, y: 775, size: 12, font: bold, color: rgb(0.85, 0.25, 0.12) });
    page.drawText("EVENT TICKET", { x: 48, y: 738, size: 24, font: bold, color: rgb(0.08, 0.08, 0.09) });
    page.drawText(`Ticket ${i + 1} of ${tickets.length}`, { x: 48, y: 715, size: 10, font: regular, color: rgb(0.35, 0.35, 0.38) });

    let y = drawWrapped(page, ticket.events?.title || "Event", 48, 675, 300, bold, 17) - 12;
    const date = ticket.events?.starts_at
      ? new Intl.DateTimeFormat("en-KE", { timeZone: "Africa/Nairobi", dateStyle: "full", timeStyle: "short" }).format(new Date(ticket.events.starts_at))
      : "Date to be confirmed";
    const fields = [
      ["Ticket holder", ticket.holder_name || "Guest"],
      ["Ticket type", item.detail || "Admission"],
      ["Price", `KES ${item.unit_price_kes.toLocaleString("en-KE")}`],
      ["Date and time", date],
      ["Venue", [ticket.events?.venue, ticket.events?.town].filter(Boolean).join(", ") || "Venue to be confirmed"],
      ["Ticket code", ticket.code],
    ];
    for (const [label, value] of fields) {
      page.drawText(label.toUpperCase(), { x: 48, y, size: 8, font: bold, color: rgb(0.45, 0.45, 0.48) });
      y -= 15;
      y = drawWrapped(page, value, 48, y, 300, label === "Ticket code" ? bold : regular, 12) - 10;
    }

    const qrUrl = `${siteUrl}/#ticket-${encodeURIComponent(ticket.id)}`;
    const qrData = await QRCode.toDataURL(qrUrl, { margin: 1, width: 240 });
    const qrBytes = Uint8Array.from(atob(qrData.split(",")[1]), (char) => char.charCodeAt(0));
    const qrImage = await pdf.embedPng(qrBytes);
    page.drawImage(qrImage, { x: 376, y: 535, width: 160, height: 160 });
    page.drawText("Scan to verify ticket", { x: 386, y: 518, size: 9, font: regular, color: rgb(0.35, 0.35, 0.38) });
    page.drawText("Present this ticket to the event host for check-in.", { x: 48, y: 66, size: 9, font: regular, color: rgb(0.35, 0.35, 0.38) });
  }

  return base64(await pdf.save());
}

async function gmailAccessToken() {
  const clientId = Deno.env.get("GMAIL_CLIENT_ID");
  const clientSecret = Deno.env.get("GMAIL_CLIENT_SECRET");
  const refreshToken = Deno.env.get("GMAIL_REFRESH_TOKEN");
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Gmail OAuth secrets are not fully configured");
  }

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const result = await response.json();
  if (!response.ok || typeof result.access_token !== "string") {
    throw new Error(`Gmail OAuth token request failed (${response.status}): ${JSON.stringify(result).slice(0, 500)}`);
  }
  return result.access_token as string;
}

async function sendGmailMessage(from: string, to: string, subject: string, html: string, attachment: string) {
  if (/[\r\n]/.test(from) || /[\r\n]/.test(to)) throw new Error("Invalid email header");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) throw new Error("GMAIL_SENDER_EMAIL must be a valid Gmail address");

  const boundary = `unseen-${crypto.randomUUID()}`;
  const message = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(base64(new TextEncoder().encode(html))),
    `--${boundary}`,
    'Content-Type: application/pdf; name="unseen-kenya-tickets.pdf"',
    "Content-Transfer-Encoding: base64",
    'Content-Disposition: attachment; filename="unseen-kenya-tickets.pdf"',
    "",
    wrapBase64(attachment),
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const accessToken = await gmailAccessToken();
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ raw: base64Url(new TextEncoder().encode(message)) }),
  });
  if (!response.ok) {
    throw new Error(`Gmail send request failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
  }
}

export async function sendTicketEmail(db: ReturnType<typeof admin>, reference: string) {
  const from = Deno.env.get("GMAIL_SENDER_EMAIL");
  const siteUrl = (Deno.env.get("SITE_URL") ?? "").replace(/\/+$/, "");
  if (!from) throw new Error("GMAIL_SENDER_EMAIL is not set");
  if (!siteUrl) throw new Error("SITE_URL is not set");

  const { data: order, error: orderError } = await db.from("orders")
    .select("id,reference,name,email,status")
    .eq("reference", reference)
    .maybeSingle();
  if (orderError) throw new Error(`Could not load ticket order: ${orderError.message}`);
  if (!order || order.status !== "paid") throw new Error("Ticket email requires a paid order");

  const [{ data: tickets, error: ticketError }, { data: items, error: itemError }] = await Promise.all([
    db.from("tickets")
      .select("id,code,holder_name,tier_id,events(title,starts_at,venue,town)")
      .eq("order_id", order.id),
    db.from("order_items")
      .select("tier_id,detail,unit_price_kes")
      .eq("order_id", order.id)
      .eq("kind", "ticket"),
  ]);
  if (ticketError) throw new Error(`Could not load tickets: ${ticketError.message}`);
  if (itemError) throw new Error(`Could not load ticket prices: ${itemError.message}`);
  if (!tickets?.length) return false;

  const { data: claimed, error: claimError } = await db.rpc("claim_ticket_email", { p_order_id: order.id });
  if (claimError) throw new Error(`Could not claim ticket email: ${claimError.message}`);
  if (!claimed) return false;

  try {
    const attachment = await buildTicketPdf(tickets as Ticket[], (items ?? []) as TicketItem[], siteUrl);
    const eventName = tickets[0].events?.title || "your event";
    await sendGmailMessage(
      from,
      order.email,
      `Your Unseen Kenya ticket${tickets.length > 1 ? "s" : ""}`,
      `<p>Hello ${htmlText(order.name)},</p><p>Your payment is confirmed. Your ticket${tickets.length > 1 ? "s are" : " is"} attached as a PDF, with a QR code for each ticket.</p><p>Keep the PDF and present the ticket QR code to the event host for check-in.</p><p>Event: ${htmlText(eventName)}</p><p>— Unseen Kenya</p>`,
      attachment,
    );

    const { error: saveError } = await db.from("ticket_email_deliveries")
      .update({ status: "sent", sent_at: new Date().toISOString(), last_error: null })
      .eq("order_id", order.id);
    if (saveError) throw new Error(`Email sent but delivery status could not be saved: ${saveError.message}`);
    return true;
  } catch (e) {
    const message = (e as Error).message || "Ticket email failed";
    const { error: saveError } = await db.from("ticket_email_deliveries")
      .update({ status: "failed", last_error: message.slice(0, 1000) })
      .eq("order_id", order.id);
    if (saveError) console.error("ticket email status update", saveError);
    throw e;
  }
}
