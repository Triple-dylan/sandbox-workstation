/**
 * Sending email: sign-in links for someone who lost their device, and the link that confirms an
 * address before it can be used to sign in. Resend is the real service; its key is read here, on
 * the server, and never reaches a browser. Without a key, a development server prints each email
 * to its log instead, and a production server has no mailer at all, so the email option is hidden.
 */

export type Email = { to: string; subject: string; text: string; html: string };

export type Mailer = {
  /** `resend`, or `log` for the development stand-in that prints instead of sending. */
  id: 'resend' | 'log';
  send(email: Email): Promise<void>;
};

const RESEND_URL = 'https://api.resend.com/emails';

/** Sends through Resend's HTTP API. `from` must be on a domain verified in Resend. */
export function resendMailer(apiKey: string, from: string, fetcher: typeof fetch = fetch): Mailer {
  return {
    id: 'resend',
    async send({ to, subject, text, html }) {
      const res = await fetcher(RESEND_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, text, html }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        // Resend's error says what is wrong (an unverified domain, a bad key) and never echoes the key.
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`Resend refused the email (${res.status}): ${detail}`);
      }
    },
  };
}

/** Development only: the email is printed to the server's log, where whoever runs it can open it. */
export const logMailer: Mailer = {
  id: 'log',
  async send({ to, subject, text }) {
    console.log(`\n[email, not sent: no RESEND_API_KEY] To: ${to}\nSubject: ${subject}\n${text}\n`);
  },
};

/**
 * The mailer this server uses: Resend when `RESEND_API_KEY` and `EMAIL_FROM` are both set; the log
 * in development; none in production, where an email that only reaches a log would lock people out.
 */
export function selectMailer(env: NodeJS.ProcessEnv): Mailer | null {
  const key = env.RESEND_API_KEY?.trim();
  const from = env.EMAIL_FROM?.trim();
  if (key && from) return resendMailer(key, from);
  if (key && !from) console.warn('RESEND_API_KEY is set but EMAIL_FROM is not; email is off.');
  return env.NODE_ENV === 'production' ? null : logMailer;
}

const escape = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function letter(lines: string[], link: string, button: string) {
  const text = `${lines.join('\n\n')}\n\n${link}\n`;
  const html = `<div style="font:15px/1.5 system-ui,sans-serif;color:#1a1a1a;max-width:480px">${lines
    .map((l) => `<p>${escape(l)}</p>`)
    .join(
      '',
    )}<p><a href="${escape(link)}" style="display:inline-block;padding:10px 16px;background:#1a1a1a;color:#fff;border-radius:8px;text-decoration:none">${escape(button)}</a></p><p style="color:#666;font-size:13px">Or open this link: ${escape(link)}</p></div>`;
  return { text, html };
}

export function signInEmail(to: string, link: string, minutes: number): Email {
  return {
    to,
    subject: 'Your Sandbox sign-in link',
    ...letter(
      [
        'Open this link to sign in to Sandbox.',
        `It works once, for ${minutes} minutes. If you did not ask for it, ignore this email; nobody can sign in without the link.`,
      ],
      link,
      'Sign in to Sandbox',
    ),
  };
}

export function confirmEmail(to: string, link: string, minutes: number): Email {
  return {
    to,
    subject: 'Confirm your email for Sandbox',
    ...letter(
      [
        'Open this link to use this address for signing in to Sandbox, for example if you lose your device.',
        `It works once, for ${minutes} minutes. If you did not ask for it, ignore this email.`,
      ],
      link,
      'Confirm this address',
    ),
  };
}
