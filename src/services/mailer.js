import nodemailer from 'nodemailer';

// Outgoing email over SMTP. Everything comes from environment variables (never from the app):
//   SMTP_HOST, SMTP_PORT (default 587), SMTP_SECURE ("true" for port 465), SMTP_USER, SMTP_PASS,
//   MAIL_FROM (default: SMTP_USER), CONTACT_TO or MAIL_TO (default: sales@devnectar.in)

const env = (name) => String(process.env[name] || '').trim();

export const isMailConfigured = () => Boolean(env('SMTP_HOST') && env('SMTP_USER') && env('SMTP_PASS'));

let transporter = null;
const getTransporter = () => {
    if (transporter) return transporter;
    const port = Number(env('SMTP_PORT')) || 587;
    const secure = env('SMTP_SECURE') ? /^(1|true|yes)$/i.test(env('SMTP_SECURE')) : port === 465;
    transporter = nodemailer.createTransport({
        host: env('SMTP_HOST'),
        port,
        secure,
        // Google shows App Passwords in groups ("abcd efgh ijkl mnop"); the spaces are not part of the password
        auth: {
            user: env('SMTP_USER'),
            pass: /(^|\.)gmail\.com$|googlemail\.com$/i.test(env('SMTP_HOST')) ? env('SMTP_PASS').replace(/\s+/g, '') : env('SMTP_PASS')
        },
        // a slow mail server must not hold the request open for minutes
        connectionTimeout: 15000,
        greetingTimeout: 10000,
        socketTimeout: 20000
    });
    return transporter;
};

/** send one email; throws when SMTP is not set up or the server refuses it */
export const sendMail = async ({ to, subject, text, html, replyTo }) => {
    if (!isMailConfigured()) {
        throw Object.assign(new Error('Email (SMTP) is not configured on the server.'), { code: 'MAIL_NOT_CONFIGURED' });
    }
    const from = env('MAIL_FROM') || env('SMTP_USER');
    return getTransporter().sendMail({ from, to, subject, text, html, replyTo });
};

// where Contact Us messages go: CONTACT_TO, or MAIL_TO, else the sales inbox
export const contactRecipient = () => env('CONTACT_TO') || env('MAIL_TO') || 'sales@devnectar.in';
