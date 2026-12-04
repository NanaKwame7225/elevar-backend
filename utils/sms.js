const fetch = require('node-fetch');

const MNOTIFY_API_KEY = process.env.MNOTIFY_API_KEY || '';
const MNOTIFY_SENDER_ID = process.env.MNOTIFY_SENDER_ID || 'ElevarMA'; // register/approve this sender ID with Mnotify (max 11 chars)

/**
 * Send an SMS via Mnotify quick endpoint.
 * @param {string|string[]} recipients - phone number(s), Ghana format e.g. 0557366229
 * @param {string} message
 */
async function sendSMS(recipients, message) {
  if (!MNOTIFY_API_KEY) {
    console.warn('[sms] MNOTIFY_API_KEY not set - skipping SMS send.');
    return { skipped: true };
  }

  const recipientList = Array.isArray(recipients) ? recipients : [recipients];

  try {
    const response = await fetch(`https://api.mnotify.com/api/sms/quick?key=${MNOTIFY_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: recipientList,
        sender: MNOTIFY_SENDER_ID,
        message
      })
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('[sms] Mnotify request failed with status:', response.status);
      return { error: 'SMS provider rejected the request' };
    }
    return data;
  } catch (err) {
    console.error('[sms] Failed to send SMS:', err.message);
    return { error: err.message };
  }
}

// Pre-built message templates used across the app
const templates = {
  registrationReceived: (name) =>
    `Hi ${name}, welcome to Elevar Music Academy! Your registration is received and pending approval. We'll text you once you're approved.`,

  accountApproved: (name, level, instrument) =>
    `Hi ${name}, you're approved at Elevar Music Academy! Level: ${level}, Instrument: ${instrument}. Log in to access your courses.`,

  newCourseUploaded: (title, instrument, level) =>
    `Elevar Music Academy: New course material "${title}" is now available for ${instrument} - ${level}.`,

  examGraded: (name, examTitle, percentage) =>
    `Hi ${name}, your exam "${examTitle}" has been graded. Score: ${percentage}%. Log in to view details.`
};

module.exports = { sendSMS, templates };
