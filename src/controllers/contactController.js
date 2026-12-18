import ContactSubmission from '../models/ContactSubmission.js';
import { sendMail, contactRecipient } from '../services/mailer.js';

// Contact Us form: the message is saved (Admin > Contacts) and emailed to the sales team (CONTACT_TO, default
// sales@devnectar.in) with the sender's address as Reply-To, so sales can answer straight from their inbox.

const TOPICS = {
  general: 'General Inquiry',
  printer: 'Thermal Printer Setup',
  template: 'Custom Receipt Template',
  pricing: 'Pricing & Subscription',
  other: 'Other Support'
};
const LIMITS = { name: 100, email: 254, message: 5000 };

const str = (v) => (typeof v === 'string' ? v : '').trim();
const oneLine = (v) => v.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ');
const escapeHtml = (v) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const contactEmail = ({ name, email, phone, topicLabel, message, signedIn }) => {
  const rows = [
    ['Name', name],
    ['Email', email],
    ['Phone', phone || 'Not given'],
    ['Topic', topicLabel],
    ['Signed in', signedIn ? 'Yes' : 'No']
  ];
  const text = [
    'New message from the BillQT Contact Us form',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    'Message:',
    message,
    '',
    `Reply to this email to answer ${name} directly.`
  ].join('\n');
  const cell = 'padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:14px;';
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#0f172a;max-width:640px">
  <h2 style="margin:0 0 12px;font-size:18px;color:#0369a1">New message from the BillQT Contact Us form</h2>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;border:1px solid #e2e8f0;border-radius:8px">
    ${rows.map(([k, v]) => `<tr><td style="${cell}width:110px;color:#64748b;font-weight:bold">${k}</td><td style="${cell}">${escapeHtml(String(v))}</td></tr>`).join('')}
  </table>
  <h3 style="margin:18px 0 6px;font-size:15px">Message</h3>
  <div style="white-space:pre-wrap;font-size:14px;line-height:1.5;padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px">${escapeHtml(message)}</div>
  <p style="margin-top:14px;font-size:12px;color:#64748b">Reply to this email to answer ${escapeHtml(name)} directly.</p>
</div>`;
  return { text, html };
};

export const createContactSubmission = async (req, res, next) => {
  try {
    const body = req.body || {};
    const name = oneLine(str(body.name));
    const email = str(body.email).toLowerCase();
    const phone = str(body.phone);
    const message = str(body.message);
    const topic = Object.prototype.hasOwnProperty.call(TOPICS, str(body.topic)) ? str(body.topic) : 'general';

    if (!name) {
      return res.status(400).json({ detail: 'Name is required' });
    }
    if (name.length > LIMITS.name) {
      return res.status(400).json({ detail: `Name must be at most ${LIMITS.name} characters` });
    }

    if (!email) {
      return res.status(400).json({ detail: 'Email address is required' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (email.length > LIMITS.email || !emailRegex.test(email)) {
      return res.status(400).json({ detail: 'Please enter a valid email address (e.g. name@example.com)' });
    }

    if (phone) {
      const phoneDigits = phone.replace(/\D/g, '');
      const isValid10Digit = phoneDigits.length === 10 || (phoneDigits.length === 12 && phoneDigits.startsWith('91'));
      if (!isValid10Digit) {
        return res.status(400).json({ detail: 'Please enter a valid 10-digit mobile number' });
      }
    }

    if (!message) {
      return res.status(400).json({ detail: 'Message is required' });
    }
    if (message.length > LIMITS.message) {
      return res.status(400).json({ detail: `Message must be at most ${LIMITS.message} characters` });
    }

    // saved first, so the message is never lost even if the email cannot go out
    const submission = await ContactSubmission.create({
      user_id: req.user?.id || null,
      name,
      email,
      phone,
      topic,
      message
    });

    const topicLabel = TOPICS[topic];
    const { text, html } = contactEmail({ name, email, phone, topicLabel, message, signedIn: Boolean(req.user?.id) });
    try {
      await sendMail({
        to: contactRecipient(),
        subject: `BillQT Contact: ${topicLabel} from ${name}`.slice(0, 200),
        text,
        html,
        replyTo: { name, address: email }
      });
    } catch (mailErr) {
      console.error('❌ Contact form email failed:', mailErr.code || '', mailErr.message);
      return res.status(502).json({
        code: 'CONTACT_EMAIL_FAILED',
        detail: 'We could not send your message right now. Please try again in a few minutes, or reach us on WhatsApp.'
      });
    }

    res.status(201).json({
      message: 'Your message has been sent',
      submission
    });
  } catch (err) {
    next(err);
  }
};

export const getContactSubmissions = async (req, res, next) => {
  try {
    const submissions = await ContactSubmission.findAll();
    res.json(submissions);
  } catch (err) {
    next(err);
  }
};
