import nodemailer from "nodemailer";
import type { Config } from "../server/config";

export type Mailer = (message: { to: string; subject: string; text: string }) => Promise<void>;

export function createMailer(config: Config): Mailer {
  if (config.EMAIL_PROVIDER === "console") {
    // Development only (config refuses this in production): nothing is sent.
    return async ({ to, subject, text }) => console.log(`\n--- EMAIL NOT SENT (console mode) ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n---\n`);
  }
  if (config.EMAIL_PROVIDER === "smtp") {
    // Any SMTP server, for example Gmail with an app password. Port 465 uses TLS from the start.
    const transport = nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_PORT === 465,
      auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    return async ({ to, subject, text }) => {
      await transport.sendMail({ from: config.EMAIL_FROM || config.SMTP_USER, to, subject, text });
    };
  }
  return async ({ to, subject, text }) => {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${config.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: config.EMAIL_FROM, to, subject, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Email provider returned ${response.status}`);
  };
}
