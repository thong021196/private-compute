/** CLI for deploy/setup.sh: sends one email to $ADMIN_EMAIL, because without working email nobody can sign in. */
import { env } from './lib/env';
import { createSmtpTransport } from './services/mailer';

const lines = [
  `compute.kong.ltd is running at ${process.env.APP_URL}. Email works.`,
  `compute.kong.ltd đang chạy tại ${process.env.APP_URL}. Gửi email được.`,
];

createSmtpTransport()
  .then(async (transport) => {
    await transport.sendMail({
      from: env.mailFrom,
      to: process.env.ADMIN_EMAIL ?? '',
      subject: 'compute.kong.ltd: email works / Gửi email được',
      text: lines.join('\n'),
      html: lines.map((l) => `<p>${l}</p>`).join(''),
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    transport.close();
  })
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
